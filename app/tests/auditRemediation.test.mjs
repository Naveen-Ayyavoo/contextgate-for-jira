import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONTACT_CONFIDENCE,
  CONTACT_KIND,
  CONTACT_ROLE_BASIS,
  ITEM_VERIFICATION_STATUS,
  REQUEST_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import {
  ENTITY_NAME,
  HARD_RETENTION_SECONDS,
  INDEX_BY_ASSIGNEE,
  INDEX_BY_ISSUE,
  INDEX_BY_KEY,
  INDEX_BY_PROJECT,
  INDEX_BY_REQUESTER,
  PRIVACY_ACCOUNT_KEY_PREFIX,
  PRIVACY_CHECKPOINT_KEY,
  PRIVACY_STATE_ENTITY,
  createKvsStore
} from '../src/remediation/kvsStore.js';
import {
  buildPrivacyAccountKey,
  runPrivacySyncService
} from '../src/privacy/syncService.js';
import {
  createForgeClients
} from '../src/resolvers/index.js';
import { evaluateIssueReadinessPipeline } from '../src/resolvers/pipeline.js';
import {
  clearProjectRequestsService,
  getProjectHubDataService
} from '../src/remediation/projectHubService.js';
import { projectReadinessItem } from '../src/security/projector.js';
import { getSimulatedScenarios } from '../src/demo/simulator.js';
import { createLogger } from '../src/security/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(APP_ROOT, '..');
const SITE_HOST = 'example-site.atlassian.net';
const TEST_SECRET = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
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

const FakeMetadataField = { EXPIRE_TIME: 'EXPIRE_TIME' };
const FakeSort = { ASC: 'ASC', DESC: 'DESC' };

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

function makeCondError(code = 'CONDITIONAL_CHECK_FAILED') {
  const err = new Error(`Condition check failed: ${code}`);
  err.code = code;
  return err;
}

function makeHeaders(map = {}) {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    get: (name) => (lower.has(String(name).toLowerCase()) ? lower.get(String(name).toLowerCase()) : null)
  };
}

function makeJsonResponse(status, body, headersMap = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: makeHeaders(headersMap),
    async text() {
      if (body === undefined || body === null) return '';
      return typeof body === 'string' ? body : JSON.stringify(body);
    }
  };
}

/**
 * Realistic Forge KVS fake that enforces:
 * - Plain KVS query() limit <= 20 (matching Forge KVS basic list query constraint)
 * - Plain KVS EXPIRE_TIME metadata and realistic async-lag / logical expiration
 * - Cross-entity and plain+entity transactions
 * - Optional latency/hook injection for concurrency & bounded-budget verification
 */
function createRealisticKvsHarness({
  nowMs = BASE_MS,
  onPlainGet,
  onPlainQuery,
  beforeCommit
} = {}) {
  const nowRef = { ms: nowMs };
  const buckets = new Map();
  const plain = new Map();
  const expireTimes = new Map();
  const secrets = new Map([['sys:action-ref-key', TEST_SECRET]]);
  let seq = 0;

  const getBucket = (name) => {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  };
  const expKey = (entityName, key) => `${entityName || 'PLAIN'}::${key}`;

  const kvsClient = {
    _buckets: buckets,
    _plain: plain,
    _expireTimes: expireTimes,
    async getSecret(key) {
      return secrets.get(key);
    },
    async setSecret(key, value) {
      secrets.set(key, value);
    },
    async get(key, opts) {
      if (typeof onPlainGet === 'function') await onPlainGet(key, nowRef);
      const val = plain.get(key);
      if (val === undefined) return undefined;
      const cloned = structuredClone(val);
      if (opts?.metadataFields?.includes(FakeMetadataField.EXPIRE_TIME)) {
        const expireTime = expireTimes.get(expKey('', key));
        return {
          key,
          value: cloned,
          ...(expireTime !== undefined ? { expireTime } : {})
        };
      }
      return cloned;
    },
    async set(key, value, opts) {
      plain.set(key, structuredClone(value));
      if (opts?.ttl?.unit === 'SECONDS') {
        expireTimes.set(expKey('', key), new Date(nowRef.ms + opts.ttl.value * 1000).toISOString());
      } else {
        expireTimes.delete(expKey('', key));
      }
    },
    async delete(key) {
      plain.delete(key);
      expireTimes.delete(expKey('', key));
    },
    query(qOpts) {
      let prefix = '';
      let lim = 10;
      let cur = null;
      const b = {
        where(_prop, cond) {
          if (cond?.condition === 'BEGINS_WITH') prefix = cond.values[0];
          return b;
        },
        limit(n) {
          if (n > 20) {
            const err = new Error('LIST_QUERY_LIMIT_EXCEEDED: plain KVS limit must be <= 20');
            err.code = 'LIST_QUERY_LIMIT_EXCEEDED';
            throw err;
          }
          lim = n;
          return b;
        },
        cursor(c) {
          cur = c;
          return b;
        },
        async getMany() {
          if (typeof onPlainQuery === 'function') await onPlainQuery(prefix, cur, nowRef);
          let rows = [...plain.entries()]
            .filter(([k]) => !prefix || k.startsWith(prefix))
            .map(([key, value]) => ({
              key,
              value: structuredClone(value),
              ...(qOpts?.metadataFields?.includes(FakeMetadataField.EXPIRE_TIME) &&
              expireTimes.get(expKey('', key)) !== undefined
                ? { expireTime: expireTimes.get(expKey('', key)) }
                : {})
            }));
          rows.sort((a, bRow) => a.key.localeCompare(bRow.key));
          const start = cur ? Number(cur) : 0;
          const slice = rows.slice(start, start + lim);
          const nextCursor = start + lim < rows.length ? String(start + lim) : undefined;
          return { results: slice, nextCursor };
        }
      };
      return b;
    },
    entity(entityName) {
      const bucket = getBucket(entityName);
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
              if (idx === INDEX_BY_ISSUE) {
                rows = rows.filter((r) => r.value.issueId === part[0]);
              } else if (idx === INDEX_BY_PROJECT) {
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
            await beforeCommit(ops, kvsClient, nowRef);
          }
          for (const op of ops) {
            if (!op.entity?.entityName) continue;
            const cur = getBucket(op.entity.entityName).get(op.key);
            if (!evalFilter(cur, op.entity.conditions)) {
              throw makeCondError();
            }
          }
          for (const op of ops) {
            if (op.type === 'check') continue;
            const eName = op.entity?.entityName || '';
            const ek = expKey(eName, op.key);
            if (!eName) {
              if (op.type === 'delete') {
                plain.delete(op.key);
                expireTimes.delete(ek);
              } else {
                plain.set(op.key, structuredClone(op.value));
                if (op.options?.ttl?.unit === 'SECONDS') {
                  expireTimes.set(ek, new Date(nowRef.ms + op.options.ttl.value * 1000).toISOString());
                } else {
                  expireTimes.delete(ek);
                }
              }
            } else {
              const bucket = getBucket(eName);
              if (op.type === 'delete') {
                bucket.delete(op.key);
                expireTimes.delete(ek);
              } else {
                bucket.set(op.key, structuredClone(op.value));
                if (op.options?.ttl?.unit === 'SECONDS') {
                  expireTimes.set(ek, new Date(nowRef.ms + op.options.ttl.value * 1000).toISOString());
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

  const kvsStore = createKvsStore({
    kvsClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    WhereConditionsObj: FakeWhereConditions,
    MetadataFieldEnum: FakeMetadataField,
    SortEnum: FakeSort,
    randomUuid: () => `req-adv-${++seq}`,
    nowFn: () => nowRef.ms
  });

  const logs = [];
  const log = createLogger({
    sink: {
      info: (l) => logs.push(JSON.parse(l)),
      warn: (l) => logs.push(JSON.parse(l)),
      error: (l) => logs.push(JSON.parse(l))
    },
    nowFn: () => new Date(nowRef.ms).toISOString()
  });

  async function seedRequest({
    slotKey,
    issueId = '1001',
    projectId = '100',
    resourceType = RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId = '55501',
    targetAssigneeAccountId = 'acct-asg',
    requesterAccountId = 'acct-req',
    status = REQUEST_STATUS.OPEN,
    createdAt = new Date(nowRef.ms).toISOString(),
    updatedAt = createdAt,
    version = 1
  }) {
    const key = slotKey || `slot:adv-${++seq}`;
    const createdMs = Date.parse(createdAt);
    const expireIso = new Date(createdMs + HARD_RETENTION_SECONDS * 1000).toISOString();
    const row = {
      requestId: `req-seed-${++seq}`,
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
      createdAt,
      updatedAt,
      resolvedAt: 'NONE'
    };
    getBucket(ENTITY_NAME).set(key, row);
    expireTimes.set(expKey(ENTITY_NAME, key), expireIso);
    return { slotKey: key, record: row, expireIso };
  }

  async function seedCheckpoint(payload, { version = 1, erasureEpoch = 0 } = {}) {
    getBucket(PRIVACY_STATE_ENTITY).set(PRIVACY_CHECKPOINT_KEY, {
      recordType: 'CHECKPOINT',
      runId: 'NONE',
      expiresAt: 'NONE',
      erasureEpoch,
      version,
      payloadJson: JSON.stringify(payload)
    });
  }

  return { nowRef, kvsClient, kvsStore, logs, log, seedRequest, seedCheckpoint, expKey };
}

// Case 1: Day-88 report followed by Day-90 request expiry
test('Adversarial #1 (AUD-001): Day-88 report caps watermark TTL to Day-90 expiry and Day-91 sweep purges orphaned watermark', async () => {
  const h = createRealisticKvsHarness({ nowMs: BASE_MS });
  const day0Iso = new Date(BASE_MS).toISOString();
  const day90Ms = BASE_MS + 90 * DAY_MS;

  await h.seedRequest({
    slotKey: 'slot:day0',
    targetAssigneeAccountId: 'acct-day88',
    requesterAccountId: 'acct-day88',
    createdAt: day0Iso
  });

  // Day 88: report runs
  h.nowRef.ms = BASE_MS + 88 * DAY_MS;
  const r88 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'run-day88'
  });
  assert.equal(r88.status, 'OK');

  const privKey = buildPrivacyAccountKey('acct-day88');
  const privExpireIso = h.kvsClient._expireTimes.get(`PLAIN::${privKey}`);
  assert.ok(privExpireIso, 'Watermark must have an explicit expireTime');
  assert.ok(
    Date.parse(privExpireIso) <= day90Ms + 1000,
    `Watermark TTL must be capped to underlying request Day-90 expiry (${new Date(day90Ms).toISOString()}), got ${privExpireIso}`
  );

  // Day 91: access-request expired -> next complete sweep MUST delete orphaned priv:acct:*
  h.nowRef.ms = BASE_MS + 91 * DAY_MS;
  const r91 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'run-day91'
  });
  assert.equal(r91.status, 'OK');
  assert.equal(
    h.kvsClient._plain.get(privKey),
    undefined,
    'Orphaned priv:acct:<accountId> must be purged once no active requests remain'
  );
});

// Case 2: Orphaned watermark after Project Admin clearProjectRequests cleanup
test('Adversarial #2 (AUD-001): Orphaned watermark after project cleanup is discovered and removed on next complete sweep', async () => {
  const h = createRealisticKvsHarness({ nowMs: BASE_MS });
  await h.seedRequest({
    slotKey: 'slot:proj1-req',
    issueId: '1001',
    projectId: '100',
    targetAssigneeAccountId: 'acct-cleaned',
    requesterAccountId: 'acct-cleaned'
  });

  // Initial sync creates priv:acct:acct-cleaned
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'run-before-clean'
  });
  const privKey = buildPrivacyAccountKey('acct-cleaned');
  assert.ok(h.kvsClient._plain.get(privKey));

  // Project Admin runs clearProjectRequests deleting the only record for acct-cleaned
  const cleanRes = await clearProjectRequestsService({
    req: {
      context: { accountId: 'acct-admin', extension: { project: { id: '100', key: 'PRJ' } } },
      payload: { confirm: true }
    },
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
      },
      async searchJql() {
        return { status: 200, ok: true, body: { isLast: true, issues: [{ id: '1001', fields: { project: { id: '100' } } }] } };
      },
      async getIssueProject() {
        return { status: 200, ok: true, body: { id: '1001', key: 'PRJ-1', fields: { project: { id: '100' } } } };
      }
    },
    kvsStore: h.kvsStore,
    nowFn: () => h.nowRef.ms
  });
  assert.equal(cleanRes.deletedCount, 1);

  // Next daily sweep purges orphaned priv:acct:acct-cleaned
  h.nowRef.ms += DAY_MS;
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'run-after-clean'
  });
  assert.equal(
    h.kvsClient._plain.get(privKey),
    undefined,
    'Orphaned watermark left after clearProjectRequests must be removed on next complete sweep'
  );
});

// Case 3: Shared account across multiple projects & different request lifetimes
test('Adversarial #3 (AUD-001): Shared account across multiple projects uses min(createdAt) for report and max(expiry) for watermark TTL, re-capping when newer project is cleaned', async () => {
  const h = createRealisticKvsHarness({ nowMs: BASE_MS + 40 * DAY_MS });
  const day0Iso = new Date(BASE_MS).toISOString(); // expires Day 90
  const day40Iso = new Date(BASE_MS + 40 * DAY_MS).toISOString(); // expires Day 130

  const rProj1 = await h.seedRequest({
    slotKey: 'slot:shared-p1',
    issueId: '1001',
    projectId: '100',
    targetAssigneeAccountId: 'acct-shared',
    requesterAccountId: 'acct-shared',
    createdAt: day0Iso
  });
  const rProj2 = await h.seedRequest({
    slotKey: 'slot:shared-p2',
    issueId: '2002',
    projectId: '200',
    targetAssigneeAccountId: 'acct-shared',
    requesterAccountId: 'acct-shared',
    createdAt: day40Iso
  });

  const reported = [];
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async (batch) => {
      reported.push(...batch);
      return makeJsonResponse(204, null);
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'shared-run-1'
  });

  assert.deepEqual(reported, [{ accountId: 'acct-shared', updatedAt: day0Iso }]);
  const privKey = buildPrivacyAccountKey('acct-shared');
  const expBoth = Date.parse(h.kvsClient._expireTimes.get(`PLAIN::${privKey}`));
  assert.ok(
    Math.abs(expBoth - (BASE_MS + 130 * DAY_MS)) <= 2000,
    'Watermark TTL must match max expiry across both projects (Day 130)'
  );

  // Delete Project 2's longer-lived request -> Project 1 (expires Day 90) remains active
  await h.kvsClient.entity(ENTITY_NAME).delete(rProj2.slotKey);
  assert.ok(await h.kvsClient.entity(ENTITY_NAME).get(rProj1.slotKey));

  h.nowRef.ms += DAY_MS;
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'shared-run-2'
  });

  assert.ok(h.kvsClient._plain.get(privKey), 'Watermark must be preserved while Project 1 request is active');
  const expReCapped = Date.parse(h.kvsClient._expireTimes.get(`PLAIN::${privKey}`));
  assert.ok(
    expReCapped <= BASE_MS + 90 * DAY_MS + 2000,
    `Watermark TTL must re-cap down to remaining Project 1 expiry (Day 90), got ${new Date(expReCapped).toISOString()}`
  );
});

// Case 4: Stale dueQueue / pendingAckChunk attempting to report or recreate expired watermark
test('Adversarial #4 (AUD-004): Stale dueQueue and pendingAckChunk are pruned when requests expired, never reporting or recreating expired watermarks', async () => {
  const h = createRealisticKvsHarness({ nowMs: BASE_MS + 95 * DAY_MS });
  const day0Iso = new Date(BASE_MS).toISOString();

  // Expired request still physically present inside 48h lag
  await h.seedRequest({
    slotKey: 'slot:expired-stale',
    targetAssigneeAccountId: 'acct-stale-q',
    requesterAccountId: 'acct-stale-ack',
    createdAt: day0Iso
  });

  await h.seedCheckpoint({
    phase: 'REPORTING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: ['acct-stale-ref'],
    pendingAckChunk: [{ accountId: 'acct-stale-ack', reportedAt: new Date(BASE_MS + 89 * DAY_MS).toISOString() }],
    dueQueue: [{ accountId: 'acct-stale-q', updatedAt: day0Iso }]
  });

  const reported = [];
  let bulkCalls = 0;
  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async (batch) => {
      reported.push(...batch);
      return makeJsonResponse(204, null);
    },
    getUsersBulkFn: async () => {
      bulkCalls += 1;
      return makeJsonResponse(200, { isLast: true, values: [] });
    },
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'stale-queue-run'
  });

  assert.equal(res.status, 'OK');
  assert.equal(reported.length, 0, 'Expired dueQueue entries must be pruned before reporting');
  assert.equal(bulkCalls, 0, 'Expired pendingRefreshes entries must be pruned before calling user/bulk');
  assert.equal(h.kvsClient._plain.get(buildPrivacyAccountKey('acct-stale-ack')), undefined);
  assert.equal(h.kvsClient._plain.get(buildPrivacyAccountKey('acct-stale-q')), undefined);
  assert.equal(h.kvsClient._plain.get(buildPrivacyAccountKey('acct-stale-ref')), undefined);
  const cp = await h.kvsStore.getPrivacyCheckpoint();
  assert.deepEqual(cp.payload.dueQueue, []);
  assert.deepEqual(cp.payload.pendingAckChunk, []);
  assert.deepEqual(cp.payload.pendingRefreshes, []);
});

// Case 5: Closed account appearing across multiple storage surfaces
test('Adversarial #5 (AUD-001/004): Authoritative closed account is purged across access-request, priv:acct, pendingRefreshes, pendingAckChunk, and dueQueue', async () => {
  const h = createRealisticKvsHarness({ nowMs: BASE_MS + 10 * DAY_MS });
  const createdIso = new Date(BASE_MS).toISOString();

  await h.seedRequest({
    slotKey: 'slot:multi-asg',
    targetAssigneeAccountId: 'acct-closed-all',
    requesterAccountId: 'acct-keep',
    createdAt: createdIso
  });
  await h.seedRequest({
    slotKey: 'slot:multi-req',
    targetAssigneeAccountId: 'acct-keep',
    requesterAccountId: 'acct-closed-all',
    status: REQUEST_STATUS.OPEN,
    createdAt: createdIso
  });
  await h.kvsClient.set(buildPrivacyAccountKey('acct-closed-all'), {
    lastReportedAt: createdIso,
    nextReportDueAt: new Date(BASE_MS + 7 * DAY_MS).toISOString(),
    lastRefreshedAt: null
  });
  await h.seedCheckpoint({
    phase: 'REPORTING',
    cyclePeriodDays: 7,
    pendingErasures: ['acct-closed-all'],
    pendingRefreshes: ['acct-closed-all'],
    pendingAckChunk: [{ accountId: 'acct-closed-all', reportedAt: createdIso }],
    dueQueue: [{ accountId: 'acct-closed-all', updatedAt: createdIso }]
  });

  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'closed-multi-surface'
  });

  assert.equal(res.status, 'OK');
  assert.equal(await h.kvsClient.entity(ENTITY_NAME).get('slot:multi-asg'), undefined);
  assert.equal((await h.kvsClient.entity(ENTITY_NAME).get('slot:multi-req')).requesterAccountId, 'ERASED_USER');
  assert.equal(h.kvsClient._plain.get(buildPrivacyAccountKey('acct-closed-all')), undefined);
  const cp = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(JSON.stringify(cp.payload).includes('acct-closed-all'), false, 'Closed accountId must not remain in any checkpoint queue');
});

// Case 6: Concurrent request creation during orphan watermark cleanup
test('Adversarial #6 (AUD-001): Concurrent request creation during sweep prevents orphan cleanup from deleting a newly active account watermark', async () => {
  let injected = false;
  const h = createRealisticKvsHarness({
    nowMs: BASE_MS + 5 * DAY_MS,
    onPlainQuery: async (prefix) => {
      if (!injected && prefix === PRIVACY_ACCOUNT_KEY_PREFIX) {
        injected = true;
        // Simulate concurrent createAccessRequest inserting a live record right before orphan deletion
        await h.seedRequest({
          slotKey: 'slot:concurrent-new',
          targetAssigneeAccountId: 'acct-concurrent',
          requesterAccountId: 'acct-concurrent',
          createdAt: new Date(BASE_MS + 5 * DAY_MS).toISOString()
        });
      }
    }
  });

  // Pre-existing watermark for acct-concurrent (not yet in access-request when sweep scanned page 1)
  const privKey = buildPrivacyAccountKey('acct-concurrent');
  await h.kvsClient.set(
    privKey,
    {
      lastReportedAt: new Date(BASE_MS).toISOString(),
      nextReportDueAt: new Date(BASE_MS + 7 * DAY_MS).toISOString(),
      lastRefreshedAt: null
    },
    { ttl: { value: 10 * 86_400, unit: 'SECONDS' } }
  );

  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'concurrent-orphan-run'
  });

  assert.equal(res.status, 'OK');
  assert.ok(injected, 'Concurrent creation hook must have fired');
  assert.ok(
    h.kvsClient._plain.get(privKey),
    'Orphan cleanup must re-verify live indexes and NEVER delete watermark for concurrently created active request'
  );
});

// Case 7: Incomplete storage scan must NOT delete valid account watermarks
test('Adversarial #7 (AUD-001): Incomplete sweep (PARTIAL_SWEEP) must NEVER delete valid priv:acct:* watermarks', async () => {
  const h = createRealisticKvsHarness({ nowMs: BASE_MS });

  // Seed 2,050 rows so Run 1 stops at MAX_SWEEP_PAGES_PER_RUN (20 pages = 2,000 rows -> PARTIAL_SWEEP)
  for (let i = 1; i <= 2049; i += 1) {
    await h.seedRequest({
      slotKey: `slot:${String(i).padStart(5, '0')}`,
      targetAssigneeAccountId: 'acct-p1',
      requesterAccountId: 'acct-p1'
    });
  }
  await h.seedRequest({
    slotKey: 'slot:02050',
    targetAssigneeAccountId: 'acct-on-page-21',
    requesterAccountId: 'acct-on-page-21'
  });
  const page21PrivKey = buildPrivacyAccountKey('acct-on-page-21');
  await h.kvsClient.set(page21PrivKey, {
    lastReportedAt: new Date(BASE_MS).toISOString(),
    nextReportDueAt: new Date(BASE_MS + 7 * DAY_MS).toISOString(),
    lastRefreshedAt: null
  });

  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'incomplete-scan-run'
  });

  assert.equal(res.status, 'PARTIAL_SWEEP');
  assert.ok(
    h.kvsClient._plain.get(page21PrivKey),
    'Incomplete sweep must NEVER delete watermarks for accounts not yet scanned'
  );
});

// Case 8: Paginated bulk-user response must NOT erase active users & must pass maxResults/startAt
test('Adversarial #8 (AUD-002): Paginated GET /rest/api/3/user/bulk never erases active users and configures explicit startAt/maxResults', async () => {
  // 8A: Verify createForgeClients passes startAt & maxResults
  const capturedUrls = [];
  const fakeApi = {
    asUser: () => ({ requestJira: async () => ({ status: 200, ok: true, text: async () => '{}' }) }),
    asApp: () => ({
      requestJira: async (url) => {
        capturedUrls.push(String(url));
        return makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 1, isLast: true, values: [{ accountId: 'acct-1', active: true }] });
      }
    })
  };
  const clients = createForgeClients(fakeApi, (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''));
  await clients.asAppJiraClient.getUsersBulk(['acct-1']);
  assert.match(capturedUrls[0], /maxResults=50/, 'asAppJiraClient.getUsersBulk must explicitly configure maxResults');
  assert.match(capturedUrls[0], /startAt=0/, 'asAppJiraClient.getUsersBulk must explicitly configure startAt');

  // 8B: Paginated response (isLast: false, 10 of 15 returned on page 1, remaining 5 on page 2) refreshes all 15 with 0 erasures
  const h = createRealisticKvsHarness({ nowMs: BASE_MS });
  const ids = Array.from({ length: 15 }, (_, i) => `acct-pag-${i + 1}`);
  for (const id of ids) {
    await h.seedRequest({ slotKey: `slot:${id}`, targetAssigneeAccountId: id, requesterAccountId: id });
  }
  await h.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: ids,
    pendingAckChunk: [],
    dueQueue: []
  });

  const seenStartAts = [];
  const rPag = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async (batch, { startAt = 0 } = {}) => {
      seenStartAts.push(startAt);
      if (startAt === 0) {
        return makeJsonResponse(200, {
          startAt: 0,
          maxResults: 10,
          total: 15,
          isLast: false,
          values: batch.slice(0, 10).map((accountId) => ({ accountId, active: true }))
        });
      }
      return makeJsonResponse(200, {
        startAt: 10,
        maxResults: 10,
        total: 15,
        isLast: true,
        values: batch.slice(10).map((accountId) => ({ accountId, active: true }))
      });
    },
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'paginated-ok'
  });

  assert.equal(rPag.metrics.erasedCount, 0, 'Paginated user/bulk must NEVER erase active users');
  assert.equal(rPag.metrics.refreshedCount, 15, 'Bounded pagination must refresh all 15 active users');
  assert.deepEqual(seenStartAts, [0, 10]);

  // 8C: Always-incomplete pagination (isLast: false beyond page cap) defers safely with 0 erasures
  const hInc = createRealisticKvsHarness({ nowMs: BASE_MS });
  for (const id of ids) {
    await hInc.seedRequest({ slotKey: `slot:${id}`, targetAssigneeAccountId: id, requesterAccountId: id });
  }
  await hInc.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: ids,
    pendingAckChunk: [],
    dueQueue: []
  });
  const rInc = await runPrivacySyncService({
    kvsStore: hInc.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async (batch) =>
      makeJsonResponse(200, {
        startAt: 0,
        maxResults: 10,
        total: 15,
        isLast: false,
        values: batch.slice(0, 10).map((accountId) => ({ accountId, active: true }))
      }),
    log: hInc.log,
    nowFn: () => hInc.nowRef.ms,
    runId: 'paginated-stuck'
  });
  assert.equal(rInc.metrics.erasedCount, 0, 'Incomplete paginated response must NEVER erase active users');
  assert.equal(
    (await hInc.kvsStore.getPrivacyCheckpoint()).payload.pendingRefreshes.length,
    15,
    'Incomplete paginated batch must remain deferred in pendingRefreshes'
  );
  assert.ok(await hInc.kvsClient.entity(ENTITY_NAME).get('slot:acct-pag-15'));
});

// Case 9: Singleton and multi-account HTTP 404 + inactive Jira account (active:false) must NOT cause unsupported erasure
test('Adversarial #9 (AUD-002): Singleton HTTP 404, batch HTTP 404, omitted row, and active:false NEVER trigger erasure', async () => {
  // 9A: Singleton 404
  const hSingle = createRealisticKvsHarness({ nowMs: BASE_MS });
  await hSingle.seedRequest({ slotKey: 'slot:s404', targetAssigneeAccountId: 'acct-s404', requesterAccountId: 'acct-s404' });
  await hSingle.seedCheckpoint({ phase: 'SWEEPING', cyclePeriodDays: 7, pendingErasures: [], pendingRefreshes: ['acct-s404'], pendingAckChunk: [], dueQueue: [] });
  const rSingle = await runPrivacySyncService({
    kvsStore: hSingle.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(404, { errorMessages: ['Not found'] }),
    log: hSingle.log,
    nowFn: () => hSingle.nowRef.ms,
    runId: 'single-404'
  });
  assert.equal(rSingle.metrics.erasedCount, 0, 'Singleton HTTP 404 must NOT trigger erasure');
  assert.ok(await hSingle.kvsClient.entity(ENTITY_NAME).get('slot:s404'));
  assert.deepEqual((await hSingle.kvsStore.getPrivacyCheckpoint()).payload.pendingRefreshes, ['acct-s404']);

  // 9B: Multi-account batch 404
  const hBatch = createRealisticKvsHarness({ nowMs: BASE_MS });
  const batchIds = ['acct-b1', 'acct-b2', 'acct-b3'];
  for (const id of batchIds) {
    await hBatch.seedRequest({ slotKey: `slot:${id}`, targetAssigneeAccountId: id, requesterAccountId: id });
  }
  await hBatch.seedCheckpoint({ phase: 'SWEEPING', cyclePeriodDays: 7, pendingErasures: [], pendingRefreshes: batchIds, pendingAckChunk: [], dueQueue: [] });
  const rBatch = await runPrivacySyncService({
    kvsStore: hBatch.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(404, { errorMessages: ['Not found'] }),
    log: hBatch.log,
    nowFn: () => hBatch.nowRef.ms,
    runId: 'batch-404'
  });
  assert.equal(rBatch.metrics.erasedCount, 0, 'Multi-account HTTP 404 must NOT mass-erase accounts');
  for (const id of batchIds) {
    assert.ok(await hBatch.kvsClient.entity(ENTITY_NAME).get(`slot:${id}`));
  }

  // 9C: Omitted row + inactive Jira account (active: false) distinguished from globally closed Atlassian account
  const hMixed = createRealisticKvsHarness({ nowMs: BASE_MS });
  await hMixed.seedRequest({ slotKey: 'slot:omitted', targetAssigneeAccountId: 'acct-omitted', requesterAccountId: 'acct-omitted' });
  await hMixed.seedRequest({ slotKey: 'slot:inactive', targetAssigneeAccountId: 'acct-inactive', requesterAccountId: 'acct-inactive' });
  await hMixed.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: ['acct-omitted', 'acct-inactive'],
    pendingAckChunk: [],
    dueQueue: []
  });
  const rMixed = await runPrivacySyncService({
    kvsStore: hMixed.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () =>
      makeJsonResponse(200, {
        startAt: 0,
        maxResults: 50,
        total: 1,
        isLast: true,
        values: [{ accountId: 'acct-inactive', active: false }]
      }),
    log: hMixed.log,
    nowFn: () => hMixed.nowRef.ms,
    runId: 'mixed-inactive-omitted'
  });
  assert.equal(rMixed.metrics.erasedCount, 0, 'Neither omitted row nor Jira active:false may trigger closed-account erasure');
  assert.ok(await hMixed.kvsClient.entity(ENTITY_NAME).get('slot:omitted'));
  assert.ok(await hMixed.kvsClient.entity(ENTITY_NAME).get('slot:inactive'));
  // Omitted row stays deferred; inactive Jira account is refreshed/acknowledged without erasure so future authoritative closed report still catches it
  assert.deepEqual((await hMixed.kvsStore.getPrivacyCheckpoint()).payload.pendingRefreshes, ['acct-omitted']);
  assert.deepEqual((await hMixed.kvsStore.getPrivacyCheckpoint()).payload.pendingErasures, []);
});

// Case 10: Missing or malformed active field
test('Adversarial #10 (AUD-005): Missing or malformed active field in user/bulk defers without refreshing or erasing', async () => {
  const h = createRealisticKvsHarness({ nowMs: BASE_MS });
  await h.seedRequest({ slotKey: 'slot:no-act', targetAssigneeAccountId: 'acct-no-active', requesterAccountId: 'acct-no-active' });
  await h.seedRequest({ slotKey: 'slot:str-act', targetAssigneeAccountId: 'acct-str-active', requesterAccountId: 'acct-str-active' });
  await h.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: ['acct-no-active', 'acct-str-active'],
    pendingAckChunk: [],
    dueQueue: []
  });

  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () =>
      makeJsonResponse(200, {
        startAt: 0,
        maxResults: 50,
        total: 2,
        isLast: true,
        values: [
          { accountId: 'acct-no-active' },
          { accountId: 'acct-str-active', active: 'true' }
        ]
      }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'missing-active-run'
  });

  assert.equal(res.metrics.refreshedCount, 0, 'Missing/non-boolean active must NOT coerce to refreshed');
  assert.equal(res.metrics.erasedCount, 0, 'Missing/non-boolean active must NOT trigger erasure');
  assert.deepEqual(
    (await h.kvsStore.getPrivacyCheckpoint()).payload.pendingRefreshes,
    ['acct-no-active', 'acct-str-active']
  );
  assert.equal(h.kvsClient._plain.get(buildPrivacyAccountKey('acct-no-active')), undefined);
});

// Case 11: Duplicate, unexpected, and incomplete user response rows
test('Adversarial #11 (AUD-002/005): Conflicting duplicates, unexpected rows, and malformed rows fail closed without erasing', async () => {
  const h = createRealisticKvsHarness({ nowMs: BASE_MS });
  await h.seedRequest({ slotKey: 'slot:dup', targetAssigneeAccountId: 'acct-dup', requesterAccountId: 'acct-dup' });
  await h.seedRequest({ slotKey: 'slot:unrel', targetAssigneeAccountId: 'acct-unrel', requesterAccountId: 'acct-unrel' });
  await h.seedCheckpoint({
    phase: 'SWEEPING',
    cyclePeriodDays: 7,
    pendingErasures: [],
    pendingRefreshes: ['acct-dup'],
    pendingAckChunk: [],
    dueQueue: []
  });

  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () =>
      makeJsonResponse(200, {
        startAt: 0,
        maxResults: 50,
        total: 3,
        isLast: true,
        values: [
          { accountId: 'acct-dup', active: true },
          { accountId: 'acct-dup', active: false },
          { accountId: 'acct-unrel', active: false }
        ]
      }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'dup-unrel-run'
  });

  assert.equal(res.metrics.refreshedCount, 0);
  assert.equal(res.metrics.erasedCount, 0);
  assert.ok(await h.kvsClient.entity(ENTITY_NAME).get('slot:dup'));
  assert.ok(await h.kvsClient.entity(ENTITY_NAME).get('slot:unrel'));
  assert.deepEqual((await h.kvsStore.getPrivacyCheckpoint()).payload.pendingRefreshes, ['acct-dup']);
});

// Case 12: Low-privilege viewer probing hidden request metadata (Issue Panel + Project Hub)
test('Adversarial #12 (AUD-006): Low-privilege viewer (and unauthorized admin/assignee) sees ZERO hidden linked-resource requests or raw counts in Issue Panel and Project Hub', async () => {
  const h = createRealisticKvsHarness({ nowMs: BASE_MS });

  // Seed OPEN requests on issue 1001:
  // 1) Security-restricted linked Jira issue 2002 (hidden from low-priv viewer & non-authorized admin)
  // 2) Restricted Confluence page 55501 (viewer lacks Confluence read permission)
  // 3) Restricted-comment-only Confluence page 55502 (comment hidden from viewer)
  await h.seedRequest({
    slotKey: 'slot:hidden-jira',
    issueId: '1001',
    projectId: '100',
    resourceType: RESOURCE_TYPE.JIRA_ISSUE,
    resourceId: '2002',
    targetAssigneeAccountId: 'acct-asg',
    requesterAccountId: 'acct-mgr'
  });
  await h.seedRequest({
    slotKey: 'slot:hidden-conf-perm',
    issueId: '1001',
    projectId: '100',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '55501',
    targetAssigneeAccountId: 'acct-asg',
    requesterAccountId: 'acct-mgr'
  });
  await h.seedRequest({
    slotKey: 'slot:hidden-conf-cmt',
    issueId: '1001',
    projectId: '100',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '55502',
    targetAssigneeAccountId: 'acct-asg',
    requesterAccountId: 'acct-mgr'
  });

  const descWith55501 = {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'inlineCard',
            attrs: { url: `https://${SITE_HOST}/wiki/spaces/SEC/pages/55501/Secret` }
          }
        ]
      }
    ]
  };

  // 12A: Issue Panel for low-privilege viewer (can browse 1001, sees link to 55501 in desc, denied 55501 in Confluence, Jira hides 2002 & restricted comment 55502)
  const panelRes = await evaluateIssueReadinessPipeline({
    req: {
      context: {
        accountId: 'acct-lowpriv',
        siteUrl: `https://${SITE_HOST}`,
        extension: { issue: { id: '1001', key: 'PRJ-1' }, project: { id: '100' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getIssue() {
        return {
          status: 200,
          ok: true,
          body: {
            id: '1001',
            key: 'PRJ-1',
            fields: {
              project: { id: '100' },
              assignee: { accountId: 'acct-asg', displayName: 'Asg', active: true },
              reporter: { accountId: 'acct-rep', displayName: 'Rep' },
              description: descWith55501,
              issuelinks: [] // 2002 hidden by Jira Issue Security Level
            }
          }
        };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return { status: 200, ok: true, body: { total: 0, comments: [] } };
      },
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } };
      }
    },
    asAppJiraClient: {
      async checkBulkPermissions() {
        return { status: 200, ok: true, body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [1001] }] } };
      }
    },
    asUserConfluenceClient: {
      async getPage() {
        return { status: 403, ok: false, body: { message: 'Forbidden' } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        throw new Error('asApp Confluence check MUST NOT run when viewer is denied');
      }
    },
    getActionRefSecret: () => h.kvsStore.getOrCreateActionRefSecret(),
    kvsStore: h.kvsStore,
    nowFn: () => h.nowRef.ms
  });

  assert.equal(panelRes.openRequests.length, 0, 'Low-privilege viewer must receive ZERO hidden linked-resource requests in Issue Panel');
  assert.equal(
    panelRes.requestReconciliation.scannedCount,
    0,
    'requestReconciliation.scannedCount must NOT leak raw count of hidden KVS records'
  );
  // All 3 KVS records must still be conservatively retained OPEN (G16 preserved!)
  assert.equal((await h.kvsStore.getRequestBySlot('slot:hidden-jira')).status, REQUEST_STATUS.OPEN);
  assert.equal((await h.kvsStore.getRequestBySlot('slot:hidden-conf-perm')).status, REQUEST_STATUS.OPEN);
  assert.equal((await h.kvsStore.getRequestBySlot('slot:hidden-conf-cmt')).status, REQUEST_STATUS.OPEN);

  // 12B: Project Hub for low-privilege viewer (and even a Project Admin lacking Confluence/linked-issue visibility)
  for (const [callerId, isAdmin] of [
    ['acct-lowpriv', false],
    ['acct-proj-admin-no-conf', true]
  ]) {
    const hubRes = await getProjectHubDataService({
      req: {
        context: {
          accountId: callerId,
          siteUrl: `https://${SITE_HOST}`,
          extension: { project: { id: '100', key: 'PRJ' } }
        },
        payload: {}
      },
      asUserJiraClient: {
        async getMyPermissions() {
          return {
            status: 200,
            ok: true,
            body: {
              permissions: {
                BROWSE_PROJECTS: { havePermission: true },
                ADMINISTER_PROJECTS: { havePermission: isAdmin }
              }
            }
          };
        },
        async searchJql() {
          return { status: 200, ok: true, body: { isLast: true, issues: [{ id: '1001', fields: { project: { id: '100' } } }] } };
        },
        async getIssueProject() {
          return {
            status: 200,
            ok: true,
            body: {
              id: '1001',
              key: 'PRJ-1',
              fields: {
                project: { id: '100' },
                issuelinks: [],
                description: descWith55501
              }
            }
          };
        },
        async getRemoteLinks() {
          return { status: 200, ok: true, body: [] };
        },
        async getCommentsPage() {
          return { status: 200, ok: true, body: { total: 0, comments: [] } };
        }
      },
      asUserConfluenceClient: {
        async getPage() {
          return { status: 403, ok: false, body: { message: 'Forbidden' } };
        },
        async checkPermission() {
          return { status: 403, ok: false, body: { message: 'Forbidden' } };
        }
      },
      kvsStore: h.kvsStore,
      nowFn: () => h.nowRef.ms
    });

    assert.equal(
      hubRes.openRequests.length,
      0,
      `Project Hub must hide unauthorized linked-resource requests for ${callerId} (no admin bypass)`
    );
  }

  // 12C: Authorized viewer (can read 55501 in Confluence & sees linked issue 2002) DOES see authorized requests in Project Hub
  const authHubRes = await getProjectHubDataService({
    req: {
      context: {
        accountId: 'acct-mgr',
        siteUrl: `https://${SITE_HOST}`,
        extension: { project: { id: '100', key: 'PRJ' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } } };
      },
      async searchJql() {
        return { status: 200, ok: true, body: { isLast: true, issues: [{ id: '1001', fields: { project: { id: '100' } } }] } };
      },
      async getIssueProject() {
        return {
          status: 200,
          ok: true,
          body: {
            id: '1001',
            key: 'PRJ-1',
            fields: {
              project: { id: '100' },
              issuelinks: [{ outwardIssue: { id: '2002', key: 'SEC-2', fields: { summary: 'Visible Linked' } } }],
              description: descWith55501
            }
          }
        };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return { status: 200, ok: true, body: { total: 0, comments: [] } };
      }
    },
    asUserConfluenceClient: {
      async getPage(pageId) {
        if (pageId === '55501') {
          return { status: 200, ok: true, body: { id: '55501', title: 'Secret' } };
        }
        return { status: 404, ok: false, body: {} };
      }
    },
    kvsStore: h.kvsStore,
    nowFn: () => h.nowRef.ms
  });
  assert.equal(authHubRes.openRequests.length, 2, 'Authorized viewer sees 2002 + 55501 (not hidden comment 55502)');

  // 12D: Assignee sees own blocked Confluence page 55501 (link visible in description) via asUser self-check,
  // but STILL sees ZERO hidden linked issue 2002 and ZERO hidden restricted-comment page 55502
  const assigneeHubRes = await getProjectHubDataService({
    req: {
      context: {
        accountId: 'acct-asg',
        siteUrl: `https://${SITE_HOST}`,
        extension: { project: { id: '100', key: 'PRJ' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } } };
      },
      async searchJql() {
        return { status: 200, ok: true, body: { isLast: true, issues: [{ id: '1001', fields: { project: { id: '100' } } }] } };
      },
      async getIssueProject() {
        return {
          status: 200,
          ok: true,
          body: {
            id: '1001',
            key: 'PRJ-1',
            fields: {
              project: { id: '100' },
              issuelinks: [],
              description: descWith55501,
              assignee: { accountId: 'acct-asg' }
            }
          }
        };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return { status: 200, ok: true, body: { total: 0, comments: [] } };
      }
    },
    asUserConfluenceClient: {
      async checkPermission(pageId) {
        if (pageId === '55501') {
          return { status: 200, ok: true, body: { hasPermission: false, errors: [{ message: { key: 'no.permission' } }] } };
        }
        return { status: 404, ok: false, body: {} };
      }
    },
    kvsStore: h.kvsStore,
    nowFn: () => h.nowRef.ms
  });
  assert.equal(assigneeHubRes.openRequests.length, 1, 'Assignee sees only visible-link self-blocked 55501 (not hidden 2002 or 55502)');
});

// Case 13: No unnecessary third-party Account IDs in frontend payloads
test('Adversarial #13 (AUD-010): Frontend ReadinessItem DTO strips third-party suggestedContact.accountId while preserving guidanceText', () => {
  const projected = projectReadinessItem({
    item: {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '55501',
      displayTitle: 'Architecture Spec',
      canonicalUrl: `https://${SITE_HOST}/wiki/spaces/ENG/pages/55501`,
      sources: ['description:inlineCard'],
      status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
      verificationSource: 'confluence_permission_check_asApp',
      reasonKey: 'content.permission.check.user.no.content.permission',
      viewerAuthorized: true,
      redacted: false,
      suggestedContact: {
        contactKind: CONTACT_KIND.INDIVIDUAL_USER,
        accountId: 'acct-third-party-owner',
        roleBasis: CONTACT_ROLE_BASIS.CONFLUENCE_PAGE_OWNER,
        contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
        jiraIssueAccessVerified: false,
        guidanceText: 'Suggested contact: Confluence page owner.'
      }
    },
    context: {
      viewerAccountId: 'acct-viewer',
      issueId: '1001',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-asg', displayName: 'Asg', active: true }
    },
    secret: TEST_SECRET,
    nowMs: BASE_MS
  });

  assert.ok(projected.suggestedContact);
  assert.equal('accountId' in projected.suggestedContact, false, 'Unused third-party accountId must be omitted from frontend suggestedContact DTO');
  assert.equal(JSON.stringify(projected).includes('acct-third-party-owner'), false);
  assert.equal(projected.suggestedContact.guidanceText, 'Suggested contact: Confluence page owner.');
});

// Case 14: Bounded execution under injected storage latency and interrupted sweeps
test('Adversarial #14 (AUD-003): Sweep barrier watermark lookups and pendingAckChunk flush respect soft budget under injected KVS latency', async () => {
  const h = createRealisticKvsHarness({
    nowMs: BASE_MS,
    onPlainGet: async (_key, nowRef) => {
      // Simulate 500ms latency per plain KVS read
      nowRef.ms += 500;
    }
  });

  for (let i = 1; i <= 40; i += 1) {
    const id = `acct-lat-${i}`;
    await h.seedRequest({
      slotKey: `slot:lat-${String(i).padStart(3, '0')}`,
      targetAssigneeAccountId: id,
      requesterAccountId: id
    });
  }

  // Soft budget 20s, MIN_ERASURE_BUDGET_MS = 15s -> only 5s usable (~10 reads max)
  const startedAt = h.nowRef.ms;
  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'latency-bounded-run',
    softBudgetMs: 20_000
  });

  const elapsed = h.nowRef.ms - startedAt;
  assert.equal(res.status, 'PARTIAL_SWEEP', 'Sweep barrier must yield PARTIAL_SWEEP when latency exhausts soft budget');
  assert.ok(
    elapsed < 12_000,
    `Must stop cleanly before soft budget exhaustion (elapsed ${elapsed}ms)`
  );
});

// Case 15: Scope-count and public-policy consistency
test('Adversarial #15 (AUD-009): Simulated preview and PRIVACY.md match manifest scope count and eliminate stale claims', () => {
  const manifest = fs.readFileSync(path.join(APP_ROOT, 'manifest.yml'), 'utf8');
  const scopesMatch = manifest.match(/scopes:\s*\r?\n((?:\s*-\s*[^\r\n]+\r?\n?)+)/);
  const declaredScopes = scopesMatch[1]
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('-'));

  const scenariosJson = JSON.stringify(getSimulatedScenarios());
  assert.doesNotMatch(
    scenariosJson,
    /\bexact 8 least-privilege scopes\b/i,
    'Simulated preview must not contain stale 8-scope claim'
  );
  assert.match(
    scenariosJson,
    new RegExp(`exact ${declaredScopes.length} least-privilege scopes`, 'i'),
    'Simulated preview must match exact declared manifest scope count'
  );

  const privacyMd = fs.readFileSync(path.join(REPO_ROOT, 'PRIVACY.md'), 'utf8');
  assert.match(privacyMd, new RegExp(`\\*\\*${declaredScopes.length} least-privilege`, 'i'));
  assert.doesNotMatch(
    privacyMd,
    /omitted\/`active: false`\/`404` accounts to erasure/i,
    'PRIVACY.md must not claim omitted/active:false/404 user/bulk responses trigger closed-account erasure'
  );
});
