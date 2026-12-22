import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ENTITY_NAME,
  ERASED_REQUESTER_SENTINEL,
  HARD_RETENTION_SECONDS,
  INDEX_BY_ASSIGNEE,
  INDEX_BY_KEY,
  INDEX_BY_REQUESTER,
  PRIVACY_CHECKPOINT_KEY,
  PRIVACY_LEASE_KEY,
  PRIVACY_STATE_ENTITY,
  createKvsStore
} from '../src/remediation/kvsStore.js';
import { createLogger } from '../src/security/logger.js';
import {
  DEFAULT_CYCLE_PERIOD_DAYS,
  MAX_BACKFILL_WRITES_PER_RUN,
  MAX_SWEEP_PAGES_PER_RUN,
  REPORT_BATCH_LIMIT,
  SWEEP_ACC_KEY,
  USER_BULK_BATCH_LIMIT,
  buildPrivacyAccountKey,
  parseCyclePeriodDays,
  parseRetryAfterMs,
  runPrivacySyncService
} from '../src/privacy/syncService.js';

const BASE_MS = Date.parse('2026-12-20T00:00:00.000Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

class FakeFilter {
  constructor() {
    this.clauses = [];
  }
  and(field, clause) {
    this.clauses.push({ field, clause });
    return this;
  }
}

const FakeFilterConditions = {
  notExists: () => ({ condition: 'NOT_EXISTS', values: [true] }),
  equalTo: (value) => ({ condition: 'EQUAL_TO', values: [value] })
};

const FakeWhereConditions = {
  beginsWith: (value) => ({ condition: 'BEGINS_WITH', values: [value] })
};

const FakeMetadataField = {
  EXPIRE_TIME: 'EXPIRE_TIME'
};

const FakeSort = { ASC: 'ASC', DESC: 'DESC' };

function makeCondError(code = 'CONDITIONAL_CHECK_FAILED') {
  const err = new Error(`Condition check failed: ${code}`);
  err.code = code;
  return err;
}

function evalFilter(record, filter) {
  if (!filter || !filter.clauses?.length) return true;
  for (const { field, clause } of filter.clauses) {
    if (clause.condition === 'NOT_EXISTS') {
      if (record !== undefined && record[field] !== undefined) return false;
    } else if (clause.condition === 'EQUAL_TO') {
      if (record === undefined || record[field] !== clause.values[0]) return false;
    }
  }
  return true;
}

function makeHeaders(map = {}) {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    get: (name) => (lower.has(String(name).toLowerCase()) ? lower.get(String(name).toLowerCase()) : null)
  };
}

function makeJsonResponse(status, body, headersMap = {}) {
  const ok = status >= 200 && status < 300;
  return {
    status,
    ok,
    headers: makeHeaders(headersMap),
    async text() {
      if (body === undefined || body === null) return '';
      return typeof body === 'string' ? body : JSON.stringify(body);
    }
  };
}

function createFakePrivacyKvs({ nowRef, beforeCommit } = {}) {
  const buckets = new Map();
  const plain = new Map();
  const expireTimes = new Map();
  const lastWriteOptions = new Map();
  const getEntity = (name) => {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  };
  const expKey = (name, key) => `${name || 'PLAIN'}::${key}`;

  const client = {
    _buckets: buckets,
    _plain: plain,
    _expireTimes: expireTimes,
    _lastWriteOptions: lastWriteOptions,
    async get(key) {
      const val = plain.get(key);
      return val === undefined ? undefined : structuredClone(val);
    },
    async set(key, value, opts) {
      plain.set(key, structuredClone(value));
      lastWriteOptions.set(expKey('', key), opts);
    },
    async delete(key) {
      plain.delete(key);
      expireTimes.delete(expKey('', key));
    },
    async getSecret() {
      return undefined;
    },
    async setSecret() {},
    entity(entityName) {
      const bucket = getEntity(entityName);
      return {
        async get(key, opts) {
          const val = bucket.get(key);
          if (val === undefined) return undefined;
          const cloned = structuredClone(val);
          if (opts?.metadataFields?.includes(FakeMetadataField.EXPIRE_TIME)) {
            const expireTime = expireTimes.get(expKey(entityName, key));
            return {
              key,
              value: cloned,
              ...(expireTime !== undefined ? { expireTime } : {})
            };
          }
          return cloned;
        },
        async set(key, value, opts) {
          bucket.set(key, structuredClone(value));
          lastWriteOptions.set(expKey(entityName, key), opts);
          if (opts?.ttl?.unit === 'SECONDS') {
            expireTimes.set(
              expKey(entityName, key),
              new Date(nowRef.ms + opts.ttl.value * 1000).toISOString()
            );
          } else {
            expireTimes.delete(expKey(entityName, key));
          }
        },
        async delete(key) {
          bucket.delete(key);
          expireTimes.delete(expKey(entityName, key));
        },
        query(qOpts) {
          let idx = null;
          let part = [];
          let range = null;
          let sortDir = FakeSort.DESC;
          let lim = 50;
          let cur = null;
          const b = {
            index(name, opts = {}) {
              idx = name;
              part = opts.partition || [];
              return b;
            },
            where(cond) {
              range = cond;
              return b;
            },
            sort(dir) {
              sortDir = dir;
              return b;
            },
            limit(n) {
              lim = n;
              return b;
            },
            cursor(c) {
              cur = c;
              return b;
            },
            async getMany() {
              let rows = [...bucket.entries()].map(([key, value]) => ({
                key,
                value: structuredClone(value),
                ...(qOpts?.metadataFields?.includes(FakeMetadataField.EXPIRE_TIME) &&
                expireTimes.get(expKey(entityName, key)) !== undefined
                  ? { expireTime: expireTimes.get(expKey(entityName, key)) }
                  : {})
              }));

              if (idx === 'by-issue') {
                rows = rows.filter((r) => r.value.issueId === part[0]);
              } else if (idx === 'by-project') {
                rows = rows.filter((r) => r.value.projectId === part[0]);
              } else if (idx === INDEX_BY_REQUESTER) {
                rows = rows.filter((r) => r.value.requesterAccountId === part[0]);
              } else if (idx === INDEX_BY_ASSIGNEE) {
                rows = rows.filter((r) => r.value.targetAssigneeAccountId === part[0]);
              } else if (idx === INDEX_BY_KEY && range?.condition === 'BEGINS_WITH') {
                rows = rows.filter((r) => r.key.startsWith(range.values[0]));
              }

              rows.sort((a, bRow) => {
                const cmp =
                  idx === INDEX_BY_KEY
                    ? a.key.localeCompare(bRow.key)
                    : String(a.value.updatedAt || '').localeCompare(String(bRow.value.updatedAt || ''));
                return sortDir === FakeSort.DESC ? -cmp : cmp;
              });

              const start = cur ? Number(cur) : 0;
              const slice = rows.slice(start, start + lim);
              const nextCursor = start + lim < rows.length ? String(start + lim) : undefined;
              return { results: slice, nextCursor };
            }
          };
          return b;
        }
      };
    },
    transact() {
      const ops = [];
      const tx = {
        check(key, entity) {
          ops.push({ type: 'check', key, entity });
          return tx;
        },
        set(key, value, entity, options) {
          ops.push({ type: 'set', key, value, entity, options });
          return tx;
        },
        delete(key, entity) {
          ops.push({ type: 'delete', key, entity });
          return tx;
        },
        async execute() {
          if (typeof beforeCommit === 'function') {
            await beforeCommit(ops, client);
          }
          for (const op of ops) {
            if (!op.entity?.entityName) continue;
            const bucket = getEntity(op.entity.entityName);
            const cur = bucket.get(op.key);
            if (!evalFilter(cur, op.entity.conditions)) {
              throw makeCondError();
            }
          }
          for (const op of ops) {
            if (op.type === 'check') continue;
            const eName = op.entity?.entityName;
            const ek = expKey(eName, op.key);
            if (!eName) {
              if (op.type === 'delete') {
                plain.delete(op.key);
                expireTimes.delete(ek);
              } else if (op.type === 'set') {
                plain.set(op.key, structuredClone(op.value));
                lastWriteOptions.set(ek, op.options);
                if (op.options?.ttl?.unit === 'SECONDS') {
                  expireTimes.set(
                    ek,
                    new Date(nowRef.ms + op.options.ttl.value * 1000).toISOString()
                  );
                }
              }
            } else {
              const bucket = getEntity(eName);
              if (op.type === 'delete') {
                bucket.delete(op.key);
                expireTimes.delete(ek);
              } else if (op.type === 'set') {
                bucket.set(op.key, structuredClone(op.value));
                lastWriteOptions.set(ek, op.options);
                if (op.options?.ttl?.unit === 'SECONDS') {
                  expireTimes.set(
                    ek,
                    new Date(nowRef.ms + op.options.ttl.value * 1000).toISOString()
                  );
                } else {
                  expireTimes.delete(ek);
                }
              }
            }
          }
        }
      };
      return tx;
    }
  };
  return client;
}

function makeHarness({ nowRef = { ms: BASE_MS }, beforeCommit } = {}) {
  let seq = 0;
  let uuidSeq = 0;
  const kvsClient = createFakePrivacyKvs({ nowRef, beforeCommit });
  const kvsStore = createKvsStore({
    kvsClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    WhereConditionsObj: FakeWhereConditions,
    MetadataFieldEnum: FakeMetadataField,
    SortEnum: FakeSort,
    randomUuid: () => `req-${++seq}`,
    nowFn: () => new Date(nowRef.ms).toISOString()
  });

  const logs = [];
  const sink = {
    info: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    error: (line) => logs.push(line)
  };
  const log = createLogger({ sink, nowFn: () => new Date(nowRef.ms).toISOString() });

  const seedRequest = async ({
    slotKey,
    issueId = '100',
    projectId = '200',
    resourceType = 'confluence_page',
    resourceId = '300',
    targetAssigneeAccountId,
    requesterAccountId,
    status = 'OPEN',
    createdAt,
    updatedAt,
    expireTime,
    version = 1,
    requestId
  }) => {
    const key = slotKey || `slot:${String(++seq).padStart(4, '0')}`;
    const cIso = createdAt || new Date(nowRef.ms).toISOString();
    const uIso = updatedAt || cIso;
    const rec = {
      requestId: requestId || `rid-${seq}`,
      issueId,
      projectId,
      resourceType,
      resourceId,
      targetAssigneeAccountId,
      requesterAccountId,
      status,
      supersededReason: 'NONE',
      version,
      commentState: 'NOT_REQUESTED',
      jiraCommentId: 'NONE',
      createdAt: cIso,
      updatedAt: uIso,
      resolvedAt: status === 'REVERIFIED_RESOLVED' ? uIso : 'NONE'
    };
    await kvsClient.entity(ENTITY_NAME).set(key, rec);
    if (expireTime !== undefined) {
      if (expireTime === null) {
        kvsClient._expireTimes.delete(`${ENTITY_NAME}::${key}`);
      } else {
        kvsClient._expireTimes.set(`${ENTITY_NAME}::${key}`, expireTime);
      }
    } else {
      kvsClient._expireTimes.set(
        `${ENTITY_NAME}::${key}`,
        new Date(Date.parse(cIso) + HARD_RETENTION_SECONDS * 1000).toISOString()
      );
    }
    return { slotKey: key, record: rec };
  };

  const seedCheckpoint = async (payload, { version = 1, erasureEpoch = 0 } = {}) => {
    await kvsClient.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_CHECKPOINT_KEY, {
      recordType: 'CHECKPOINT',
      runId: 'NONE',
      expiresAt: 'NONE',
      erasureEpoch,
      version,
      payloadJson: JSON.stringify(payload)
    });
  };

  return {
    kvsClient,
    kvsStore,
    nowRef,
    logs,
    log,
    seedRequest,
    seedCheckpoint,
    nextRunId: () => `run-${++uuidSeq}`
  };
}

function assertZeroPiiLogs(logs, sensitiveTokens) {
  const combined = logs.join('\n');
  for (const token of sensitiveTokens) {
    assert.equal(
      combined.includes(token),
      false,
      `Log output leaked sensitive value "${token}": ${combined}`
    );
  }
}

test('Step 4: Cycle-Period and Retry-After header parsing clamps and defaults safely', () => {
  assert.equal(parseCyclePeriodDays(makeHeaders({}), 7), DEFAULT_CYCLE_PERIOD_DAYS);
  assert.equal(parseCyclePeriodDays(makeHeaders({ 'cycle-period': '14' }), 7), 14);
  assert.equal(parseCyclePeriodDays(makeHeaders({ 'Cycle-Period': '0' }), 7), 1);
  assert.equal(parseCyclePeriodDays(makeHeaders({ 'Cycle-Period': '90' }), 7), 30);
  assert.equal(parseCyclePeriodDays(makeHeaders({ 'Cycle-Period': 'invalid' }), 7), 7);
  assert.equal(parseCyclePeriodDays(makeHeaders({ 'Cycle-Period': '-5' }), 7), 7);

  assert.equal(parseRetryAfterMs(makeHeaders({}), BASE_MS), 24 * HOUR_MS);
  assert.equal(parseRetryAfterMs(makeHeaders({ 'retry-after': '120' }), BASE_MS), 120_000);
  assert.equal(parseRetryAfterMs(makeHeaders({ 'Retry-After': '0' }), BASE_MS), 1_000);
  const futureHttpDate = new Date(BASE_MS + 2 * HOUR_MS).toUTCString();
  assert.equal(parseRetryAfterMs(makeHeaders({ 'retry-after': futureHttpDate }), BASE_MS), 2 * HOUR_MS);
  assert.equal(parseRetryAfterMs(makeHeaders({ 'retry-after': 'not-a-date' }), BASE_MS), 24 * HOUR_MS);
});

test('Step 4: duplicate concurrent invocation returns SKIPPED_LOCKED and stale finally cannot release winner lease', async () => {
  const h = makeHarness();
  await h.kvsStore.acquirePrivacyLease({ runId: 'live-owner', leaseDurationMs: 60_000 });

  let reportCalls = 0;
  const skipped = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => {
      reportCalls += 1;
      return makeJsonResponse(200, { accounts: [] });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'duplicate-run'
  });
  assert.equal(skipped.status, 'SKIPPED_LOCKED');
  assert.equal(reportCalls, 0);
  assert.equal(
    (await h.kvsClient.entity(PRIVACY_STATE_ENTITY).get(PRIVACY_LEASE_KEY)).runId,
    'live-owner'
  );

  // Stale worker loses lease right before checkpoint write -> fails without releasing winner's lease
  const h2 = makeHarness({
    beforeCommit: async (ops, client) => {
      if (ops.some((o) => o.key === PRIVACY_CHECKPOINT_KEY)) {
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_LEASE_KEY, {
          recordType: 'LEASE',
          runId: 'new-winner',
          expiresAt: new Date(BASE_MS + 120_000).toISOString(),
          erasureEpoch: 0,
          version: 9,
          payloadJson: '{}'
        });
      }
    }
  });
  await h2.seedRequest({
    targetAssigneeAccountId: 'acct-a',
    requesterAccountId: 'acct-b'
  });
  const res = await runPrivacySyncService({
    kvsStore: h2.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h2.log,
    nowFn: () => h2.nowRef.ms,
    runId: 'stale-run'
  });
  assert.equal(res.status, 'LEASE_LOST');
  assert.equal(
    (await h2.kvsClient.entity(PRIVACY_STATE_ENTITY).get(PRIVACY_LEASE_KEY)).runId,
    'new-winner'
  );
});

test('Step 4: lease ownership fences EVERY destructive worker mutation (delete, scrub, backfill, priv:acct, sweep:acc)', async () => {
  // 1. Delete fenced during erasure
  let stolenDelete = false;
  const hDel = makeHarness({
    beforeCommit: async (ops, client) => {
      if (!stolenDelete && ops.some((o) => o.type === 'delete' && o.entity?.entityName === ENTITY_NAME)) {
        stolenDelete = true;
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_LEASE_KEY, {
          recordType: 'LEASE',
          runId: 'takeover-del',
          expiresAt: new Date(BASE_MS + 120_000).toISOString(),
          erasureEpoch: 0,
          version: 2,
          payloadJson: '{}'
        });
      }
    }
  });
  const rowDel = await hDel.seedRequest({
    targetAssigneeAccountId: 'acct-closed-del',
    requesterAccountId: 'acct-req-1'
  });
  await hDel.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: ['acct-closed-del'],
    pendingRefreshes: [],
    pendingAckChunk: [],
    dueQueue: []
  });
  const resDel = await runPrivacySyncService({
    kvsStore: hDel.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: hDel.log,
    nowFn: () => hDel.nowRef.ms,
    runId: 'worker-del'
  });
  assert.equal(resDel.status, 'LEASE_LOST');
  assert.ok(
    await hDel.kvsClient.entity(ENTITY_NAME).get(rowDel.slotKey),
    'Stale worker must NOT delete access-request after lease loss'
  );

  // 2. Scrub fenced during OPEN requester erasure
  let stolenScrub = false;
  const hScrub = makeHarness({
    beforeCommit: async (ops, client) => {
      if (!stolenScrub && ops.some((o) => o.type === 'set' && o.entity?.entityName === ENTITY_NAME)) {
        stolenScrub = true;
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_LEASE_KEY, {
          recordType: 'LEASE',
          runId: 'takeover-scrub',
          expiresAt: new Date(BASE_MS + 120_000).toISOString(),
          erasureEpoch: 0,
          version: 2,
          payloadJson: '{}'
        });
      }
    }
  });
  const rowScrub = await hScrub.seedRequest({
    targetAssigneeAccountId: 'acct-active-asg',
    requesterAccountId: 'acct-closed-req',
    status: 'OPEN'
  });
  await hScrub.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: ['acct-closed-req'],
    pendingRefreshes: [],
    pendingAckChunk: [],
    dueQueue: []
  });
  const resScrub = await runPrivacySyncService({
    kvsStore: hScrub.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: hScrub.log,
    nowFn: () => hScrub.nowRef.ms,
    runId: 'worker-scrub'
  });
  assert.equal(resScrub.status, 'LEASE_LOST');
  assert.equal(
    (await hScrub.kvsClient.entity(ENTITY_NAME).get(rowScrub.slotKey)).requesterAccountId,
    'acct-closed-req',
    'Stale worker must NOT scrub access-request after lease loss'
  );

  // 3. Legacy TTL backfill fenced during sweep
  let stolenBf = false;
  const hBf = makeHarness({
    beforeCommit: async (ops, client) => {
      if (!stolenBf && ops.some((o) => o.type === 'set' && o.entity?.entityName === ENTITY_NAME)) {
        stolenBf = true;
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_LEASE_KEY, {
          recordType: 'LEASE',
          runId: 'takeover-bf',
          expiresAt: new Date(BASE_MS + 120_000).toISOString(),
          erasureEpoch: 0,
          version: 2,
          payloadJson: '{}'
        });
      }
    }
  });
  const rowBf = await hBf.seedRequest({
    targetAssigneeAccountId: 'acct-asg-bf',
    requesterAccountId: 'acct-req-bf',
    createdAt: new Date(BASE_MS - 10 * DAY_MS).toISOString(),
    expireTime: null
  });
  const resBf = await runPrivacySyncService({
    kvsStore: hBf.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: hBf.log,
    nowFn: () => hBf.nowRef.ms,
    runId: 'worker-bf'
  });
  assert.equal(resBf.status, 'LEASE_LOST');
  assert.equal(
    (await hBf.kvsClient.entity(ENTITY_NAME).get(rowBf.slotKey)).version,
    1,
    'Stale worker must NOT backfill legacy record after lease loss'
  );

  // 4. priv:acct:* delete fenced during closed erasure cleanup
  let stolenPrivDel = false;
  const hPriv = makeHarness({
    beforeCommit: async (ops, client) => {
      if (
        !stolenPrivDel &&
        ops.some((o) => o.type === 'delete' && !o.entity?.entityName && o.key.startsWith('priv:acct:'))
      ) {
        stolenPrivDel = true;
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_LEASE_KEY, {
          recordType: 'LEASE',
          runId: 'takeover-priv',
          expiresAt: new Date(BASE_MS + 120_000).toISOString(),
          erasureEpoch: 0,
          version: 2,
          payloadJson: '{}'
        });
      }
    }
  });
  const privKey = buildPrivacyAccountKey('acct-closed-priv');
  await hPriv.kvsClient.set(privKey, { lastReportedAt: new Date(BASE_MS - DAY_MS).toISOString() });
  await hPriv.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: ['acct-closed-priv'],
    pendingRefreshes: [],
    pendingAckChunk: [],
    dueQueue: []
  });
  const resPriv = await runPrivacySyncService({
    kvsStore: hPriv.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: hPriv.log,
    nowFn: () => hPriv.nowRef.ms,
    runId: 'worker-priv'
  });
  assert.equal(resPriv.status, 'LEASE_LOST');
  assert.ok(
    await hPriv.kvsClient.get(privKey),
    'Stale worker must NOT delete priv:acct:* after lease loss'
  );
});

test('Step 4: cross-page min(createdAt) aggregation barrier ignores updatedAt inflation and excludes unknown/ERASED_USER', async () => {
  const h = makeHarness();
  const jan = '2026-10-01T00:00:00.000Z';
  const nov = '2026-11-15T00:00:00.000Z';
  const dec = '2026-12-19T00:00:00.000Z';

  // Seed 2,150 rows so sweep spans > MAX_SWEEP_PAGES_PER_RUN (20 pages = 2,000 rows)
  // Place NEWER record for acct-cross on page 1 (slot:00001) with inflated updatedAt
  await h.seedRequest({
    slotKey: 'slot:00001',
    targetAssigneeAccountId: 'acct-cross',
    requesterAccountId: ERASED_REQUESTER_SENTINEL,
    createdAt: nov,
    updatedAt: dec
  });
  // Place 'unknown' sentinel record
  await h.seedRequest({
    slotKey: 'slot:00002',
    targetAssigneeAccountId: 'acct-cross',
    requesterAccountId: 'unknown',
    createdAt: nov,
    updatedAt: dec
  });
  for (let i = 3; i <= 2049; i += 1) {
    await h.seedRequest({
      slotKey: `slot:${String(i).padStart(5, '0')}`,
      targetAssigneeAccountId: 'acct-filler',
      requesterAccountId: 'acct-filler',
      createdAt: dec,
      updatedAt: dec
    });
  }
  // Place OLDER record for acct-cross on page 21 (slot:02050)
  await h.seedRequest({
    slotKey: 'slot:02050',
    targetAssigneeAccountId: 'acct-cross',
    requesterAccountId: 'acct-filler',
    createdAt: jan,
    updatedAt: dec
  });

  const reportedBatches = [];
  const reportFn = async (accounts) => {
    reportedBatches.push(accounts);
    return makeJsonResponse(200, { accounts: [] }, { 'Cycle-Period': '7' });
  };

  // Run 1: hits MAX_SWEEP_PAGES_PER_RUN (20) -> MUST NOT report yet!
  const run1 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: reportFn,
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'sweep-run-1'
  });
  assert.equal(run1.status, 'PARTIAL_SWEEP');
  assert.equal(run1.metrics.scannedPages, MAX_SWEEP_PAGES_PER_RUN);
  assert.equal(reportedBatches.length, 0, 'Zero report POSTs allowed before full sweep completes');

  // Run 2: completes page 21 -> reports min(createdAt) = jan (NOT nov, NOT dec) and excludes unknown/ERASED_USER
  const run2 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: reportFn,
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'sweep-run-2'
  });
  assert.equal(run2.status, 'OK');
  assert.equal(reportedBatches.length, 1);
  const byId = new Map(reportedBatches[0].map((a) => [a.accountId, a.updatedAt]));
  assert.equal(byId.get('acct-cross'), jan);
  assert.equal(byId.get('acct-filler'), jan, 'acct-filler also appeared as requester on the Oct 1 row');
  assert.equal(byId.has('unknown'), false);
  assert.equal(byId.has(ERASED_REQUESTER_SENTINEL), false);
  assert.equal(await h.kvsClient.get(SWEEP_ACC_KEY), undefined, 'sweep:acc cleared after completion');

  assertZeroPiiLogs(h.logs, ['acct-cross', 'acct-filler', 'slot:00001', 'sweep-run-1', 'sweep-run-2']);
});

test('Step 4: sequential batches <=90, Cycle-Period honored, and 429+Retry-After halts reporting while keeping erasures unblocked', async () => {
  const h = makeHarness();
  for (let i = 1; i <= 200; i += 1) {
    const id = `acct-u-${String(i).padStart(3, '0')}`;
    await h.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: id,
      requesterAccountId: id,
      createdAt: '2026-12-01T00:00:00.000Z'
    });
  }

  let active = 0;
  let peakActive = 0;
  const chunkSizes = [];
  let postCall = 0;
  const res1 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async (batch) => {
      postCall += 1;
      active += 1;
      peakActive = Math.max(peakActive, active);
      chunkSizes.push(batch.length);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      if (postCall === 1) {
        return makeJsonResponse(
          200,
          { accounts: [{ accountId: batch[0].accountId, status: 'closed' }] },
          { 'Cycle-Period': '10' }
        );
      }
      if (postCall === 2) {
        return makeJsonResponse(429, { error: 'rate limited' }, { 'Retry-After': '7200' });
      }
      return makeJsonResponse(200, { accounts: [] });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'rate-limit-run'
  });

  assert.equal(peakActive, 1, 'Reporting batches must execute strictly sequentially');
  assert.deepEqual(chunkSizes, [REPORT_BATCH_LIMIT, REPORT_BATCH_LIMIT]);
  assert.equal(res1.status, 'RATE_LIMITED');
  assert.equal(res1.metrics.erasedCount, 1, 'Closed account from chunk 1 drained in Phase 5');

  const cp = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(cp.payload.cyclePeriodDays, 10);
  assert.equal(cp.payload.dueQueue.length, 110, 'Chunks 2 and 3 remain in dueQueue');
  assert.equal(cp.payload.reportRetryAfterUntil, new Date(BASE_MS + 7200_000).toISOString());

  // Seed another pending erasure while STILL inside 429 Retry-After window
  const closedDuringBackoff = await h.seedRequest({
    slotKey: 'slot:backoff-closed',
    targetAssigneeAccountId: 'acct-backoff-closed',
    requesterAccountId: 'acct-req-safe'
  });
  await h.seedCheckpoint(
    {
      ...cp.payload,
      pendingErasures: ['acct-backoff-closed']
    },
    { version: cp.version, erasureEpoch: cp.erasureEpoch + 1 }
  );

  let backoffReportCalls = 0;
  h.nowRef.ms = BASE_MS + 10_000; // still in 2h Retry-After backoff
  const res2 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => {
      backoffReportCalls += 1;
      return makeJsonResponse(200, { accounts: [] });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'during-backoff-run'
  });
  assert.equal(backoffReportCalls, 0, 'Must not call /app/report-accounts during Retry-After backoff');
  assert.equal(res2.metrics.erasedCount, 1, 'Erasures MUST drain even during Retry-After backoff');
  assert.equal(await h.kvsClient.entity(ENTITY_NAME).get(closedDuringBackoff.slotKey), undefined);

  // Advance past Retry-After window -> remaining 110 accounts report in [90, 20]
  h.nowRef.ms = BASE_MS + 7200_000 + 1_000;
  const resumedSizes = [];
  const res3 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async (batch) => {
      resumedSizes.push(batch.length);
      return makeJsonResponse(204, null);
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'after-backoff-run'
  });
  assert.equal(res3.status, 'OK');
  assert.deepEqual(resumedSizes, [90, 20]);

  // Immediate re-run before nextReportDueAt (10d Cycle-Period) sends ZERO report calls
  let earlyCalls = 0;
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => {
      earlyCalls += 1;
      return makeJsonResponse(204, null);
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'before-due-run'
  });
  assert.equal(earlyCalls, 0, 'Accounts must not be re-reported before nextReportDueAt');
});

test('Step 4: crash recovery — crash after HTTP 200 before checkpoint re-reports safely; pendingAckChunk avoids double-reporting', async () => {
  // Crash A: after HTTP 200 before checkpoint write
  const hA = makeHarness();
  await hA.seedRequest({
    slotKey: 'slot:crash-a',
    targetAssigneeAccountId: 'acct-crash-a',
    requesterAccountId: 'acct-crash-a',
    createdAt: '2026-12-01T00:00:00.000Z'
  });
  await hA.seedCheckpoint({
    phase: 'REPORTING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: [],
    pendingAckChunk: [],
    dueQueue: [{ accountId: 'acct-crash-a', updatedAt: '2026-12-01T00:00:00.000Z' }]
  });
  // Simulate crash: throw inside checkpoint save right after report 200 (one-shot)
  let crashedOnce = false;
  const hACrash = makeHarness({
    beforeCommit: async (ops) => {
      if (!crashedOnce && ops.some((o) => o.key === PRIVACY_CHECKPOINT_KEY)) {
        crashedOnce = true;
        throw new Error('SIMULATED_CRASH_BEFORE_CHECKPOINT');
      }
    }
  });
  await hACrash.seedRequest({
    slotKey: 'slot:crash-a',
    targetAssigneeAccountId: 'acct-crash-a',
    requesterAccountId: 'acct-crash-a',
    createdAt: '2026-12-01T00:00:00.000Z'
  });
  await hACrash.seedCheckpoint({
    phase: 'REPORTING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: [],
    pendingAckChunk: [],
    dueQueue: [{ accountId: 'acct-crash-a', updatedAt: '2026-12-01T00:00:00.000Z' }]
  });
  await assert.rejects(() =>
    runPrivacySyncService({
      kvsStore: hACrash.kvsStore,
      reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
      getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
      log: hACrash.log,
      nowFn: () => hACrash.nowRef.ms,
      runId: 'crash-a-1'
    })
  );
  // Recovery run re-reports same unchanged account with original createdAt
  const reReported = [];
  const recA = await runPrivacySyncService({
    kvsStore: hACrash.kvsStore,
    reportAccountsFn: async (batch) => {
      reReported.push(...batch);
      return makeJsonResponse(200, { accounts: [] });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: hACrash.log,
    nowFn: () => hACrash.nowRef.ms,
    runId: 'crash-a-2'
  });
  assert.equal(recA.status, 'OK');
  assert.deepEqual(reReported, [{ accountId: 'acct-crash-a', updatedAt: '2026-12-01T00:00:00.000Z' }]);

  // Crash B: checkpoint already recorded pendingAckChunk before priv:acct:* flush
  const hB = makeHarness();
  await hB.seedRequest({
    slotKey: 'slot:crash-b',
    targetAssigneeAccountId: 'acct-crash-b',
    requesterAccountId: 'acct-crash-b',
    createdAt: '2026-12-01T00:00:00.000Z'
  });
  await hB.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: [],
    pendingAckChunk: [{ accountId: 'acct-crash-b', reportedAt: new Date(BASE_MS).toISOString() }],
    dueQueue: []
  });
  let reportCallsB = 0;
  const recB = await runPrivacySyncService({
    kvsStore: hB.kvsStore,
    reportAccountsFn: async () => {
      reportCallsB += 1;
      return makeJsonResponse(200, { accounts: [] });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: hB.log,
    nowFn: () => hB.nowRef.ms,
    runId: 'crash-b-recover'
  });
  assert.equal(recB.status, 'OK');
  assert.equal(reportCallsB, 0, 'Flushed pendingAckChunk prevents double-reporting unchanged account');
  const acked = await hB.kvsClient.get(buildPrivacyAccountKey('acct-crash-b'));
  assert.equal(acked.lastReportedAt, new Date(BASE_MS).toISOString());
  assert.equal(acked.nextReportDueAt, new Date(BASE_MS + 7 * DAY_MS).toISOString());
});

test('Step 4: status=updated handles safe refresh outcomes (found -> refresh w/o PII, omitted/404/500 -> defer with 0 erasures) and chunks <=50', async () => {
  const h = makeHarness();
  const ids = Array.from({ length: 55 }, (_, idx) => `acct-upd-${String(idx + 1).padStart(2, '0')}`);
  for (const id of ids) {
    await h.seedRequest({
      slotKey: `slot:${id}`,
      targetAssigneeAccountId: id,
      requesterAccountId: 'acct-keep'
    });
  }
  await h.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: ids,
    pendingAckChunk: [],
    dueQueue: []
  });

  const bulkSizes = [];
  const res1 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async (batch) => {
      bulkSizes.push(batch.length);
      if (bulkSizes.length === 1) {
        // Return first 49 with active:true + profile PII (must discard profile PII!); omit #50 -> defer (never erase!)
        return makeJsonResponse(200, {
          startAt: 0,
          maxResults: 50,
          total: 49,
          isLast: true,
          values: batch.slice(0, 49).map((accountId) => ({
            accountId,
            active: true,
            displayName: 'Should Never Persist',
            emailAddress: 'never@example.test'
          }))
        });
      }
      // Second chunk returns 500 -> stay in pendingRefreshes
      return makeJsonResponse(500, { error: 'boom' });
    },
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'upd-run-1'
  });

  assert.deepEqual(bulkSizes, [USER_BULK_BATCH_LIMIT, 5]);
  const priv1 = await h.kvsClient.get(buildPrivacyAccountKey('acct-upd-01'));
  assert.equal(priv1.lastRefreshedAt, new Date(BASE_MS).toISOString());
  assert.equal('displayName' in priv1, false);
  assert.equal('emailAddress' in priv1, false);
  // AUD-002: Omitted #50 must NOT be erased (deferred safely until authoritative closed status)
  assert.ok(await h.kvsClient.entity(ENTITY_NAME).get('slot:acct-upd-50'));
  assert.equal(res1.metrics.refreshedCount, 49);
  assert.equal(res1.metrics.erasedCount, 0);

  const cp1 = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(cp1.payload.pendingRefreshes.length, 6, 'Omitted #50 + 500 batch remain queued for retry');

  // Next run: HTTP 404 on remaining 6 -> AUD-002 MUST NOT trigger unsupported erasure
  const res2 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => makeJsonResponse(404, { error: 'not found' }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'upd-run-2'
  });
  assert.equal(res2.metrics.erasedCount, 0);
  assert.ok(await h.kvsClient.entity(ENTITY_NAME).get('slot:acct-upd-55'));
  assert.equal((await h.kvsStore.getPrivacyCheckpoint()).payload.pendingRefreshes.length, 6);
});

test('Step 4: closed-account erasure cleans expired-but-physically-present records, scrubs OPEN requester with exact TTL, deletes terminal requester, and cleans priv:acct', async () => {
  const h = makeHarness();
  const expiredIso = new Date(BASE_MS - 91 * DAY_MS).toISOString();
  const expiredAtIso = new Date(BASE_MS - DAY_MS).toISOString();
  const openCreatedIso = new Date(BASE_MS - 20 * DAY_MS).toISOString();

  // Assignee open + expired-but-physically-present -> BOTH deleted
  const asgOpen = await h.seedRequest({
    slotKey: 'slot:asg-open',
    targetAssigneeAccountId: 'acct-closed',
    requesterAccountId: 'acct-other-1',
    status: 'OPEN',
    createdAt: openCreatedIso
  });
  const asgExpired = await h.seedRequest({
    slotKey: 'slot:asg-expired',
    targetAssigneeAccountId: 'acct-closed',
    requesterAccountId: 'acct-other-2',
    status: 'OPEN',
    createdAt: expiredIso,
    expireTime: expiredAtIso
  });
  // Requester OPEN unexpired -> SCRUBBED to ERASED_USER with exact remaining seconds TTL (70d)
  const reqOpen = await h.seedRequest({
    slotKey: 'slot:req-open',
    targetAssigneeAccountId: 'acct-active',
    requesterAccountId: 'acct-closed',
    status: 'OPEN',
    createdAt: openCreatedIso
  });
  // Requester terminal -> DELETED
  const reqTerm = await h.seedRequest({
    slotKey: 'slot:req-term',
    targetAssigneeAccountId: 'acct-active',
    requesterAccountId: 'acct-closed',
    status: 'REVERIFIED_RESOLVED',
    createdAt: openCreatedIso
  });
  // Requester OPEN expired-but-physically-present -> DELETED (cannot scrub expired)
  const reqExpired = await h.seedRequest({
    slotKey: 'slot:req-expired',
    targetAssigneeAccountId: 'acct-active',
    requesterAccountId: 'acct-closed',
    status: 'OPEN',
    createdAt: expiredIso,
    expireTime: expiredAtIso
  });
  const privKey = buildPrivacyAccountKey('acct-closed');
  await h.kvsClient.set(privKey, {
    lastReportedAt: openCreatedIso,
    nextReportDueAt: new Date(BASE_MS + DAY_MS).toISOString(),
    lastRefreshedAt: null
  });

  await h.seedCheckpoint(
    {
      phase: 'SWEEPING',
      cyclePeriodDays: 7,
      pendingErasures: ['acct-closed'],
      pendingRefreshes: [],
      pendingAckChunk: [],
      dueQueue: []
    },
    { version: 1, erasureEpoch: 3 }
  );

  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'erasure-run'
  });

  assert.equal(res.status, 'OK');
  assert.equal(await h.kvsClient.entity(ENTITY_NAME).get(asgOpen.slotKey), undefined);
  assert.equal(await h.kvsClient.entity(ENTITY_NAME).get(asgExpired.slotKey), undefined);
  assert.equal(await h.kvsClient.entity(ENTITY_NAME).get(reqTerm.slotKey), undefined);
  assert.equal(await h.kvsClient.entity(ENTITY_NAME).get(reqExpired.slotKey), undefined);

  const scrubbed = await h.kvsClient.entity(ENTITY_NAME).get(reqOpen.slotKey);
  assert.equal(scrubbed.requesterAccountId, ERASED_REQUESTER_SENTINEL);
  assert.deepEqual(h.kvsClient._lastWriteOptions.get(`${ENTITY_NAME}::${reqOpen.slotKey}`), {
    ttl: { value: 70 * 86_400, unit: 'SECONDS' }
  });
  assert.equal(await h.kvsClient.get(privKey), undefined, 'priv:acct deleted after erasure');

  const cp = await h.kvsStore.getPrivacyCheckpoint();
  assert.deepEqual(cp.payload.pendingErasures, []);
  assert.equal(cp.erasureEpoch, 4, 'erasureEpoch incremented on completed erasure');
  assertZeroPiiLogs(h.logs, ['acct-closed', 'acct-active', 'slot:req-open']);
});

test('Step 4: malformed or unexpected API responses fail closed and NEVER erase unrelated accounts', async () => {
  const h = makeHarness();
  const safeRow = await h.seedRequest({
    slotKey: 'slot:unrelated',
    targetAssigneeAccountId: 'acct-unrelated',
    requesterAccountId: 'acct-unrelated'
  });
  const targetRow = await h.seedRequest({
    slotKey: 'slot:submitted',
    targetAssigneeAccountId: 'acct-submitted',
    requesterAccountId: 'acct-submitted'
  });

  const badBodies = [
    { accounts: 'not-an-array' },
    { unexpected: [] },
    { accounts: [{ accountId: 'acct-unrelated', status: 'closed' }] }, // NOT submitted!
    { accounts: [{ accountId: 'acct-submitted', status: 'deleted_mystery' }] },
    {
      accounts: [
        { accountId: 'acct-submitted', status: 'closed' },
        { accountId: 'acct-submitted', status: 'updated' }
      ]
    }
  ];

  for (const body of badBodies) {
    await h.seedCheckpoint(
      {
        phase: 'REPORTING',
        cyclePeriodDays: 7,
        pendingErasures: [],
        pendingRefreshes: [],
        pendingAckChunk: [],
        dueQueue: [{ accountId: 'acct-submitted', updatedAt: new Date(BASE_MS).toISOString() }]
      },
      { version: (await h.kvsStore.getPrivacyCheckpoint()).version + 1 || 1, erasureEpoch: 0 }
    );
    const res = await runPrivacySyncService({
      kvsStore: h.kvsStore,
      reportAccountsFn: async () => makeJsonResponse(200, body),
      getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
      log: h.log,
      nowFn: () => h.nowRef.ms,
      runId: 'malformed-run'
    });
    assert.equal(res.status, 'MALFORMED_RESPONSE');
    assert.ok(await h.kvsClient.entity(ENTITY_NAME).get(safeRow.slotKey), 'Unrelated account preserved');
    assert.ok(await h.kvsClient.entity(ENTITY_NAME).get(targetRow.slotKey), 'Submitted account preserved on malformed response');
    const cp = await h.kvsStore.getPrivacyCheckpoint();
    assert.deepEqual(cp.payload.pendingErasures, []);
    assert.equal(cp.payload.dueQueue.length, 1);
  }
});

test('Step 4: legacy 90-day retention migration caps backfill writes per run, deletes >=90d, and skips expired from sweep', async () => {
  const h = makeHarness();
  const tenDaysAgo = new Date(BASE_MS - 10 * DAY_MS).toISOString();
  const ninetyFiveDaysAgo = new Date(BASE_MS - 95 * DAY_MS).toISOString();

  for (let i = 1; i <= MAX_BACKFILL_WRITES_PER_RUN + 5; i += 1) {
    await h.seedRequest({
      slotKey: `slot:leg-${String(i).padStart(3, '0')}`,
      targetAssigneeAccountId: `acct-leg-${i}`,
      requesterAccountId: `acct-leg-${i}`,
      createdAt: i === 1 ? ninetyFiveDaysAgo : tenDaysAgo,
      expireTime: null
    });
  }

  const reported = [];
  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async (batch) => {
      reported.push(...batch);
      return makeJsonResponse(200, { accounts: [] });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'legacy-run'
  });

  assert.equal(res.status, 'OK');
  assert.equal(res.metrics.deletedExpiredCount, 1);
  assert.equal(res.metrics.backfilledCount, MAX_BACKFILL_WRITES_PER_RUN - 1);
  assert.equal(await h.kvsClient.entity(ENTITY_NAME).get('slot:leg-001'), undefined);
  assert.equal(
    reported.some((r) => r.accountId === 'acct-leg-1'),
    false,
    'Expired legacy record must never be reported'
  );
  const backfilled = await h.kvsClient.entity(ENTITY_NAME).get('slot:leg-002');
  assert.equal(backfilled.updatedAt, tenDaysAgo, 'Backfill preserves updatedAt sort order');
  assert.deepEqual(h.kvsClient._lastWriteOptions.get(`${ENTITY_NAME}::slot:leg-002`), {
    ttl: { value: 80 * 86_400, unit: 'SECONDS' }
  });
});

test('Step 4: corrupt checkpoint JSON fails closed without clearing pendingErasures', async () => {
  const h = makeHarness();
  await h.kvsClient.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_CHECKPOINT_KEY, {
    recordType: 'CHECKPOINT',
    runId: 'NONE',
    expiresAt: 'NONE',
    erasureEpoch: 2,
    version: 3,
    payloadJson: '{not-valid-json'
  });
  let reportCalls = 0;
  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => {
      reportCalls += 1;
      return makeJsonResponse(200, { accounts: [] });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'corrupt-cp-run'
  });
  assert.equal(res.status, 'CHECKPOINT_CORRUPT');
  assert.equal(reportCalls, 0);
});

test('Step 4: CAS conflict during erasure retries up to 3x and leaves account in pendingErasures if exhausted', async () => {
  let deleteAttempts = 0;
  const h = makeHarness({
    beforeCommit: async (ops) => {
      if (ops.some((o) => o.type === 'delete' && o.entity?.entityName === ENTITY_NAME)) {
        deleteAttempts += 1;
        throw makeCondError('CONDITIONAL_CHECK_FAILED');
      }
    }
  });
  const row = await h.seedRequest({
    slotKey: 'slot:cas-stuck',
    targetAssigneeAccountId: 'acct-cas-stuck',
    requesterAccountId: 'acct-safe'
  });
  await h.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: ['acct-cas-stuck'],
    pendingRefreshes: [],
    pendingAckChunk: [],
    dueQueue: []
  });

  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'cas-retry-run'
  });

  assert.equal(deleteAttempts, 3);
  assert.equal(res.status, 'OK');
  assert.ok(await h.kvsClient.entity(ENTITY_NAME).get(row.slotKey));
  assert.deepEqual((await h.kvsStore.getPrivacyCheckpoint()).payload.pendingErasures, ['acct-cas-stuck']);
});

test('Step 4: sweep:acc write/delete fenced by lease ownership, corrupt sweep:acc restarts safely, and 503 missing Retry-After defaults 24h', async () => {
  // 1. sweep:acc write fenced on lease loss
  let stolenSweep = false;
  const hSweep = makeHarness({
    beforeCommit: async (ops, client) => {
      if (!stolenSweep && ops.some((o) => o.type === 'set' && !o.entity?.entityName && o.key === SWEEP_ACC_KEY)) {
        stolenSweep = true;
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_LEASE_KEY, {
          recordType: 'LEASE',
          runId: 'takeover-sweep',
          expiresAt: new Date(BASE_MS + 120_000).toISOString(),
          erasureEpoch: 0,
          version: 2,
          payloadJson: '{}'
        });
      }
    }
  });
  for (let i = 1; i <= 105; i += 1) {
    await hSweep.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: `acct-s-${i}`,
      requesterAccountId: `acct-s-${i}`
    });
  }
  const resSweep = await runPrivacySyncService({
    kvsStore: hSweep.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: hSweep.log,
    nowFn: () => hSweep.nowRef.ms,
    runId: 'worker-sweep'
  });
  assert.equal(resSweep.status, 'LEASE_LOST');
  assert.equal(await hSweep.kvsClient.get(SWEEP_ACC_KEY), undefined);

  // 2. Corrupt sweep:acc restarts sweep from null and still collects page 1 oldest createdAt
  const hCorrupt = makeHarness();
  const oct = '2026-10-05T00:00:00.000Z';
  await hCorrupt.seedRequest({
    slotKey: 'slot:c-001',
    targetAssigneeAccountId: 'acct-c-1',
    requesterAccountId: 'acct-c-1',
    createdAt: oct
  });
  await hCorrupt.kvsClient.set(SWEEP_ACC_KEY, { 'acct-c-1': 'not-a-timestamp' });
  await hCorrupt.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: [],
    pendingAckChunk: [],
    dueQueue: [],
    scanCursor: 'stale-cursor'
  });
  const reportedCorrupt = [];
  const resCorrupt = await runPrivacySyncService({
    kvsStore: hCorrupt.kvsStore,
    reportAccountsFn: async (batch) => {
      reportedCorrupt.push(...batch);
      return makeJsonResponse(200, { accounts: [] });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: hCorrupt.log,
    nowFn: () => hCorrupt.nowRef.ms,
    runId: 'corrupt-sweep-run'
  });
  assert.equal(resCorrupt.status, 'OK');
  assert.deepEqual(reportedCorrupt, [{ accountId: 'acct-c-1', updatedAt: oct }]);

  // 3. HTTP 503 with missing Retry-After defaults to 24h backoff
  const h503 = makeHarness();
  await h503.seedRequest({
    slotKey: 'slot:503',
    targetAssigneeAccountId: 'acct-503',
    requesterAccountId: 'acct-503'
  });
  const res503 = await runPrivacySyncService({
    kvsStore: h503.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(503, { error: 'unavailable' }, {}),
    getUsersBulkFn: async () => makeJsonResponse(200, { values: [] }),
    log: h503.log,
    nowFn: () => h503.nowRef.ms,
    runId: 'run-503'
  });
  assert.equal(res503.status, 'RATE_LIMITED');
  assert.equal(
    (await h503.kvsStore.getPrivacyCheckpoint()).payload.reportRetryAfterUntil,
    new Date(BASE_MS + 24 * HOUR_MS).toISOString()
  );

  // 4. user/bulk returning unrelated account + non-boolean active never erases unrelated account
  const hUnrel = makeHarness();
  const safeRow = await hUnrel.seedRequest({
    slotKey: 'slot:safe-other',
    targetAssigneeAccountId: 'acct-safe-other',
    requesterAccountId: 'acct-safe-other'
  });
  const badActiveRow = await hUnrel.seedRequest({
    slotKey: 'slot:bad-active',
    targetAssigneeAccountId: 'acct-bad-active',
    requesterAccountId: 'acct-bad-active'
  });
  await hUnrel.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: ['acct-bad-active'],
    pendingAckChunk: [],
    dueQueue: []
  });
  await runPrivacySyncService({
    kvsStore: hUnrel.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () =>
      makeJsonResponse(200, {
        values: [
          { accountId: 'acct-safe-other', active: false },
          { accountId: 'acct-bad-active', active: 'maybe' }
        ]
      }),
    log: hUnrel.log,
    nowFn: () => hUnrel.nowRef.ms,
    runId: 'run-unrelated-bulk'
  });
  assert.ok(await hUnrel.kvsClient.entity(ENTITY_NAME).get(safeRow.slotKey));
  assert.ok(await hUnrel.kvsClient.entity(ENTITY_NAME).get(badActiveRow.slotKey));
  assert.deepEqual(
    (await hUnrel.kvsStore.getPrivacyCheckpoint()).payload.pendingRefreshes,
    ['acct-bad-active']
  );
});

test('AC-12P-4: status=updated 429+Retry-After sets refreshRetryAfterUntil, skips during backoff, and resumes cleanly', async () => {
  const h = makeHarness();
  await h.seedRequest({
    slotKey: 'slot:upd-429',
    targetAssigneeAccountId: 'acct-upd-429',
    requesterAccountId: 'acct-safe-429'
  });
  await h.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: ['acct-upd-429'],
    pendingAckChunk: [],
    dueQueue: []
  });

  // First run: /user/bulk returns 429 with Retry-After: 3600
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () =>
      makeJsonResponse(429, { error: 'rate limited' }, { 'Retry-After': '3600' }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'upd-429-1'
  });
  const cpAfter429 = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(
    cpAfter429.payload.refreshRetryAfterUntil,
    new Date(BASE_MS + 3_600_000).toISOString()
  );
  assert.deepEqual(cpAfter429.payload.pendingRefreshes, ['acct-upd-429']);
  assert.equal(await h.kvsClient.get(buildPrivacyAccountKey('acct-upd-429')), undefined);

  // Second run inside backoff: MUST NOT call getUsersBulkFn
  let callsDuringBackoff = 0;
  h.nowRef.ms = BASE_MS + 60_000;
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () => {
      callsDuringBackoff += 1;
      return makeJsonResponse(200, { values: [{ accountId: 'acct-upd-429', active: true }] });
    },
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'upd-429-2'
  });
  assert.equal(callsDuringBackoff, 0);

  // Third run after backoff expires: refreshes and clears refreshRetryAfterUntil
  h.nowRef.ms = BASE_MS + 3_600_000 + 1_000;
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(200, { accounts: [] }),
    getUsersBulkFn: async () =>
      makeJsonResponse(200, { values: [{ accountId: 'acct-upd-429', active: true }] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'upd-429-3'
  });
  const cpAfterResume = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(cpAfterResume.payload.refreshRetryAfterUntil, null);
  assert.deepEqual(cpAfterResume.payload.pendingRefreshes, []);
  const refreshedState = await h.kvsClient.get(buildPrivacyAccountKey('acct-upd-429'));
  assert.equal(refreshedState.lastRefreshedAt, new Date(h.nowRef.ms).toISOString());
});
