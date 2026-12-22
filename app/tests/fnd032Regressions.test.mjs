import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  Filter,
  FilterConditions,
  MetadataField,
  Sort,
  WhereConditions
} from '@forge/kvs';
import {
  ENTITY_NAME,
  INDEX_BY_ASSIGNEE,
  INDEX_BY_KEY,
  INDEX_BY_REQUESTER,
  PRIVACY_ACCOUNT_KEY_PREFIX,
  createKvsStore
} from '../src/remediation/kvsStore.js';
import {
  buildPrivacyAccountKey,
  runPrivacySyncService
} from '../src/privacy/syncService.js';

const require = createRequire(import.meta.url);
const { KvsImpl } = require('@forge/kvs/out/kvs.js');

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

function createHarness({ nowMs = BASE_MS, onPlainQuery } = {}) {
  const nowRef = { ms: nowMs };
  const buckets = new Map();
  const plain = new Map();
  const expireTimes = new Map();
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
    async get(key, options) {
      const exp = expireTimes.get(expKey(null, key));
      if (exp !== undefined && Date.parse(exp) <= nowRef.ms) {
        plain.delete(key);
        expireTimes.delete(expKey(null, key));
        return undefined;
      }
      const val = plain.get(key);
      if (val === undefined) return undefined;
      const cloned = structuredClone(val);
      if (options?.metadataFields?.includes('EXPIRE_TIME')) {
        return { key, value: cloned, expireTime: exp };
      }
      return cloned;
    },
    async set(key, value, options) {
      plain.set(key, structuredClone(value));
      if (options?.ttl?.value) {
        const secs = options.ttl.unit === 'DAYS' ? options.ttl.value * 86_400 : options.ttl.value;
        expireTimes.set(expKey(null, key), new Date(nowRef.ms + secs * 1000).toISOString());
      } else {
        expireTimes.delete(expKey(null, key));
      }
    },
    async delete(key) {
      plain.delete(key);
      expireTimes.delete(expKey(null, key));
    },
    query(options = {}) {
      // Simulate real @forge/kvs KvsQueryBuilder mutating options in place
      const state = options;
      const builder = {
        where(prop, cond) {
          state.where = [{ property: prop, ...cond }];
          return builder;
        },
        limit(n) {
          if (n > 20) throw new Error(`Forge KVS plain query limit cannot exceed 20 (got ${n})`);
          state.limit = n;
          return builder;
        },
        cursor(c) {
          state.cursor = c;
          return builder;
        },
        async getMany() {
          const prefix = state.where?.[0]?.values?.[0] || '';
          const limit = state.limit ?? 20;
          const cursor = state.cursor || null;
          if (onPlainQuery) await onPlainQuery({ prefix, cursor, nowRef });
          let keys = Array.from(plain.keys())
            .filter((k) => {
              if (!k.startsWith(prefix)) return false;
              const exp = expireTimes.get(expKey(null, k));
              if (exp !== undefined && Date.parse(exp) <= nowRef.ms) {
                plain.delete(k);
                expireTimes.delete(expKey(null, k));
                return false;
              }
              return true;
            })
            .sort((a, b) => a.localeCompare(b));
          if (cursor) {
            // Keyset-style ephemeral cursor (survives deletion of earlier items cleanly)
            keys = keys.filter((k) => k > cursor);
          }
          const slice = keys.slice(0, limit);
          const hasMore = keys.length > limit;
          return {
            results: slice.map((k) => ({
              key: k,
              value: structuredClone(plain.get(k)),
              ...(state.metadataFields?.includes('EXPIRE_TIME')
                ? { expireTime: expireTimes.get(expKey(null, k)) }
                : {})
            })),
            nextCursor: hasMore ? slice[slice.length - 1] : undefined
          };
        }
      };
      return builder;
    },
    entity(entityName) {
      const bucket = getBucket(entityName);
      return {
        async get(key, options) {
          const val = bucket.get(key);
          if (val === undefined) return undefined;
          const cloned = structuredClone(val);
          if (options?.metadataFields?.includes('EXPIRE_TIME')) {
            return { key, value: cloned, expireTime: expireTimes.get(expKey(entityName, key)) };
          }
          return cloned;
        },
        async set(key, value, options) {
          bucket.set(key, structuredClone(value));
          if (options?.ttl?.value) {
            const secs = options.ttl.unit === 'DAYS' ? options.ttl.value * 86_400 : options.ttl.value;
            expireTimes.set(expKey(entityName, key), new Date(nowRef.ms + secs * 1000).toISOString());
          }
        },
        async delete(key) {
          bucket.delete(key);
          expireTimes.delete(expKey(entityName, key));
        },
        query(options = {}) {
          const includeExpire = Boolean(options?.metadataFields?.includes('EXPIRE_TIME'));
          return {
            index(idx, opts = {}) {
              let prefix = '';
              let limit = 50;
              let cursor = null;
              const q = {
                where(cond) {
                  prefix = cond?.values?.[0] || '';
                  return q;
                },
                sort() {
                  return q;
                },
                limit(n) {
                  limit = n;
                  return q;
                },
                cursor(c) {
                  cursor = c;
                  return q;
                },
                async getMany() {
                  // Guard against real SDK mutation bug leaking plain-KVS where/cursor into entity query
                  if ('where' in options || 'cursor' in options) {
                    throw new Error(`Poisoned entity query options detected: ${JSON.stringify(options)}`);
                  }
                  const part = opts.partition?.[0];
                  let rows = [];
                  for (const [k, v] of bucket.entries()) {
                    if (idx === INDEX_BY_KEY) {
                      if (!k.startsWith(prefix)) continue;
                    } else if (idx === INDEX_BY_ASSIGNEE) {
                      if (v.targetAssigneeAccountId !== part) continue;
                    } else if (idx === INDEX_BY_REQUESTER) {
                      if (v.requesterAccountId !== part) continue;
                    }
                    rows.push({
                      key: k,
                      value: structuredClone(v),
                      ...(includeExpire ? { expireTime: expireTimes.get(expKey(entityName, k)) } : {})
                    });
                  }
                  rows.sort((a, b) => a.key.localeCompare(b.key));
                  const offset = cursor ? Number(cursor) : 0;
                  const slice = rows.slice(offset, offset + limit);
                  const nextOffset = offset + slice.length;
                  return {
                    results: slice,
                    nextCursor: nextOffset < rows.length ? String(nextOffset) : undefined
                  };
                }
              };
              return q;
            }
          };
        }
      };
    },
    transact() {
      const checks = [];
      const sets = [];
      const deletes = [];
      const tx = {
        check(key, opts = {}) {
          checks.push({ key, entityName: opts.entityName || null, conditions: opts.conditions });
          return tx;
        },
        set(key, value, entity, options) {
          sets.push({ key, value, entityName: entity?.entityName || null, options });
          return tx;
        },
        delete(key, entity) {
          deletes.push({ key, entityName: entity?.entityName || null });
          return tx;
        },
        async execute() {
          for (const c of checks) {
            const store = c.entityName ? getBucket(c.entityName) : plain;
            if (!evalFilter(store.get(c.key), c.conditions)) {
              throw makeCondError();
            }
          }
          for (const s of sets) {
            const store = s.entityName ? getBucket(s.entityName) : plain;
            store.set(s.key, structuredClone(s.value));
            if (s.options?.ttl?.value) {
              const secs =
                s.options.ttl.unit === 'DAYS' ? s.options.ttl.value * 86_400 : s.options.ttl.value;
              expireTimes.set(
                expKey(s.entityName, s.key),
                new Date(nowRef.ms + secs * 1000).toISOString()
              );
            } else {
              expireTimes.delete(expKey(s.entityName, s.key));
            }
          }
          for (const d of deletes) {
            const store = d.entityName ? getBucket(d.entityName) : plain;
            store.delete(d.key);
            expireTimes.delete(expKey(d.entityName, d.key));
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
    nowFn: () => new Date(nowRef.ms).toISOString()
  });

  async function seedRequest({
    slotKey,
    targetAssigneeAccountId,
    requesterAccountId,
    createdAt,
    status = 'OPEN'
  }) {
    const key = slotKey || `slot:${String(++seq).padStart(5, '0')}`;
    const cIso = createdAt || new Date(nowRef.ms).toISOString();
    const rec = {
      requestId: `rid-${++seq}`,
      issueId: '10058',
      projectId: '10000',
      resourceType: 'confluence_page',
      resourceId: '4161537',
      targetAssigneeAccountId,
      requesterAccountId,
      status,
      supersededReason: 'NONE',
      version: 1,
      commentState: 'POSTED',
      jiraCommentId: 'NONE',
      createdAt: cIso,
      updatedAt: cIso,
      resolvedAt: 'NONE'
    };
    const remSec = Math.max(1, Math.floor((Date.parse(cIso) + 90 * DAY_MS - nowRef.ms) / 1000));
    await kvsClient.entity(ENTITY_NAME).set(key, rec, { ttl: { value: remSec, unit: 'SECONDS' } });
    return { slotKey: key, record: rec };
  }

  async function seedWatermark(accountId, { ttlDays = 30, nextReportDueAt = null } = {}) {
    const key = buildPrivacyAccountKey(accountId);
    await kvsClient.set(
      key,
      {
        lastReportedAt: new Date(nowRef.ms).toISOString(),
        nextReportDueAt: nextReportDueAt || new Date(nowRef.ms + 7 * DAY_MS).toISOString(),
        lastRefreshedAt: null
      },
      { ttl: { value: ttlDays * 86_400, unit: 'SECONDS' } }
    );
    return key;
  }

  const logs = [];
  const log = {
    info: (e) => logs.push({ level: 'info', ...e }),
    warn: (e) => logs.push({ level: 'warn', ...e }),
    error: (e) => logs.push({ level: 'error', ...e })
  };

  return { nowRef, kvsClient, kvsStore, seedRequest, seedWatermark, logs, log };
}

// ---------------------------------------------------------------------------
// FND-032 #1: Real @forge/kvs SDK KvsQueryBuilder options mutation regression
// ---------------------------------------------------------------------------
test('FND-032 #1: real @forge/kvs KvsImpl never mutates shared metadata options across plain and entity queries', async () => {
  const capturedCalls = [];
  const fakeStorageApi = {
    async query(body) {
      capturedCalls.push({ op: 'query', body: structuredClone(body) });
      return {
        results: [{ key: `${PRIVACY_ACCOUNT_KEY_PREFIX}acct-1`, value: { lastReportedAt: '2026-01-01T00:00:00.000Z' } }],
        nextCursor: 'plain-cursor-page-2'
      };
    },
    async queryEntity(body) {
      capturedCalls.push({ op: 'queryEntity', body: structuredClone(body) });
      return { results: [], nextCursor: undefined };
    },
    async getEntity(body) {
      capturedCalls.push({ op: 'getEntity', body: structuredClone(body) });
      return undefined;
    },
    async get(body) {
      capturedCalls.push({ op: 'get', body: structuredClone(body) });
      return undefined;
    }
  };

  const realKvs = new KvsImpl(fakeStorageApi);
  const store = createKvsStore({
    kvsClient: realKvs,
    FilterClass: Filter,
    FilterConditionsObj: FilterConditions,
    WhereConditionsObj: WhereConditions,
    MetadataFieldEnum: MetadataField,
    SortEnum: Sort
  });

  // Page 1 + Page 2 (with cursor) on plain KVS
  await store.queryPrivacyAccountKeysPaginated({ limit: 20 });
  await store.queryPrivacyAccountKeysPaginated({ limit: 20, cursor: 'plain-cursor-page-2' });

  // Subsequent entity queries, gets, and fresh plain query without cursor MUST NOT inherit where/limit/cursor
  await store.queryByAssignee({ accountId: 'acct-1', limit: 50 });
  await store.queryByRequester({ accountId: 'acct-1', limit: 50 });
  await store.getRequestEntryBySlot('slot:test-1');
  await store.getPrivacyAccountEntry('acct-1');
  await store.queryPrivacyAccountKeysPaginated({ limit: 20 });

  const entityCalls = capturedCalls.filter((c) => c.op === 'queryEntity');
  assert.equal(entityCalls.length, 2);
  for (const call of entityCalls) {
    assert.equal('where' in call.body, false, 'Entity query must NEVER inherit plain-KVS where clause');
    assert.equal(call.body.cursor, undefined, 'Entity query must NEVER inherit plain-KVS cursor');
    assert.deepEqual(call.body.options, { metadataFields: [MetadataField.EXPIRE_TIME] });
  }

  const getEntityCall = capturedCalls.find((c) => c.op === 'getEntity');
  assert.deepEqual(getEntityCall.body.options, { metadataFields: [MetadataField.EXPIRE_TIME] });

  const getPlainCall = capturedCalls.find((c) => c.op === 'get');
  assert.deepEqual(getPlainCall.body.options, { metadataFields: [MetadataField.EXPIRE_TIME] });

  const plainQueries = capturedCalls.filter((c) => c.op === 'query');
  assert.equal(plainQueries.length, 3);
  assert.equal(plainQueries[2].body.after, undefined, 'Subsequent plain query without cursor must NOT inherit stale cursor');
});

// ---------------------------------------------------------------------------
// FND-032 #2A: Deferred pendingRefreshes account remains eligible for scheduled
//              /app/report-accounts reporting and authoritative closed erasure
// ---------------------------------------------------------------------------
test('FND-032 #2A: deferred pendingRefreshes account is re-reported on schedule and authoritatively erased when closed', async () => {
  const h = createHarness({ nowMs: BASE_MS });
  const createdIso = new Date(BASE_MS).toISOString();
  await h.seedRequest({
    slotKey: 'slot:def-close',
    targetAssigneeAccountId: 'acct-deferred-close',
    requesterAccountId: 'acct-keep',
    createdAt: createdIso
  });

  // Day 1: /app/report-accounts returns status:'updated'; user/bulk omits account -> deferred (0 erasures)
  const reportedCalls = [];
  const resDay1 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async (accounts) => {
      reportedCalls.push({ day: 1, accounts: structuredClone(accounts) });
      return makeJsonResponse(200, {
        accounts: [{ accountId: 'acct-deferred-close', status: 'updated' }]
      }, { 'Cycle-Period': '7' });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fnd032-2a-day1'
  });

  assert.equal(resDay1.status, 'OK');
  assert.equal(resDay1.metrics.erasedCount, 0, 'Omitted user/bulk row must NOT trigger accidental erasure');
  assert.ok(await h.kvsClient.entity(ENTITY_NAME).get('slot:def-close'), 'Request must stay intact after omission');

  // Day 8 (+7d cycle): account has closed in Atlassian; scheduled reporting MUST include acct-deferred-close
  h.nowRef.ms = BASE_MS + 7 * DAY_MS;
  const resDay8 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async (accounts) => {
      reportedCalls.push({ day: 8, accounts: structuredClone(accounts) });
      const closed = accounts
        .filter((a) => a.accountId === 'acct-deferred-close')
        .map((a) => ({ accountId: a.accountId, status: 'closed' }));
      return makeJsonResponse(200, { accounts: closed }, { 'Cycle-Period': '7' });
    },
    getUsersBulkFn: async () => makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fnd032-2a-day8'
  });

  assert.equal(resDay8.status, 'OK');
  const day8Call = reportedCalls.find((c) => c.day === 8);
  assert.ok(day8Call, 'Scheduled Day 8 report must run');
  assert.ok(
    day8Call.accounts.some((a) => a.accountId === 'acct-deferred-close' && a.updatedAt === createdIso),
    'Deferred pendingRefreshes account MUST remain eligible for scheduled /app/report-accounts with oldest createdAt'
  );
  assert.equal(resDay8.metrics.erasedCount, 1, 'Authoritative status:closed must erase the record');
  assert.equal(await h.kvsClient.entity(ENTITY_NAME).get('slot:def-close'), undefined);
  assert.equal(h.kvsClient._plain.get(buildPrivacyAccountKey('acct-deferred-close')), undefined);

  const cpDay8 = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(
    JSON.stringify(cpDay8.payload).includes('acct-deferred-close'),
    false,
    'Closed accountId must not remain in checkpoint or refreshDeferredUntil'
  );

  // Day 9: subsequent run must NEVER resurrect the erased accountId
  h.nowRef.ms = BASE_MS + 8 * DAY_MS;
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fnd032-2a-day9'
  });
  assert.equal(h.kvsClient._plain.get(buildPrivacyAccountKey('acct-deferred-close')), undefined);
  const cpDay9 = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(JSON.stringify(cpDay9.payload).includes('acct-deferred-close'), false);
});

// ---------------------------------------------------------------------------
// FND-032 #2B: Permanently omitted Jira user avoids daily retry churn, still
//              reports on cyclePeriodDays, and prunes cleanly on 90d expiry
// ---------------------------------------------------------------------------
test('FND-032 #2B: permanently omitted Jira user prevents daily user/bulk churn while preserving scheduled reporting and 90d expiry cleanup', async () => {
  const h = createHarness({ nowMs: BASE_MS });
  const createdIso = new Date(BASE_MS).toISOString();
  await h.seedRequest({
    slotKey: 'slot:perm-omit',
    targetAssigneeAccountId: 'acct-perm-omitted',
    requesterAccountId: 'acct-perm-omitted',
    createdAt: createdIso
  });

  let bulkCalls = 0;
  let reportCalls = 0;

  const runOnDay = async (day) => {
    h.nowRef.ms = BASE_MS + day * DAY_MS;
    return runPrivacySyncService({
      kvsStore: h.kvsStore,
      reportAccountsFn: async (accounts) => {
        reportCalls += 1;
        return makeJsonResponse(
          200,
          { accounts: accounts.map((a) => ({ accountId: a.accountId, status: 'updated' })) },
          { 'Cycle-Period': '7' }
        );
      },
      getUsersBulkFn: async () => {
        bulkCalls += 1;
        return makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] });
      },
      log: h.log,
      nowFn: () => h.nowRef.ms,
      runId: `fnd032-2b-day-${day}`
    });
  };

  // Day 0: initial report -> status:'updated' -> 1 user/bulk attempt -> deferred
  await runOnDay(0);
  assert.equal(reportCalls, 1);
  assert.equal(bulkCalls, 1);

  // Days 1..6: daily runs MUST NOT hammer user/bulk or /app/report-accounts (zero churn)
  for (let day = 1; day <= 6; day += 1) {
    const r = await runOnDay(day);
    assert.equal(r.metrics.erasedCount, 0);
  }
  assert.equal(bulkCalls, 1, 'Days 1..6 must NOT cause daily user/bulk retry churn for omitted user');
  assert.equal(reportCalls, 1, 'Days 1..6 must NOT spam /app/report-accounts before cyclePeriodDays');
  assert.ok(await h.kvsClient.entity(ENTITY_NAME).get('slot:perm-omit'), 'No accidental erasure');

  // Day 7 (+cyclePeriodDays): scheduled reporting + bounded single refresh check run again
  await runOnDay(7);
  assert.equal(reportCalls, 2, 'Day 7 must resume scheduled /app/report-accounts reporting');
  assert.equal(bulkCalls, 2, 'Day 7 performs at most one bounded user/bulk check per cycle');

  // Day 91 (> 90d expiry): expired account is pruned cleanly from checkpoint queues & watermark
  h.nowRef.ms = BASE_MS + 91 * DAY_MS;
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fnd032-2b-day-91'
  });
  const cp91 = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(JSON.stringify(cp91.payload).includes('acct-perm-omitted'), false, 'Expired omitted account must be pruned from checkpoint');
  assert.equal(h.kvsClient._plain.get(buildPrivacyAccountKey('acct-perm-omitted')), undefined, 'Expired watermark must be absent');
});

// ---------------------------------------------------------------------------
// FND-032 #3A: >200 watermarks (220 active + 15 orphans sorting after #200)
//              cleaned without persisting KVS pagination cursors
// ---------------------------------------------------------------------------
test('FND-032 #3A: orphan cleanup reaches and deletes orphans beyond 200 active watermarks without persisting KVS cursors', async () => {
  const h = createHarness({ nowMs: BASE_MS });

  // Seed 220 active accounts (lexicographically first) + watermarks
  for (let i = 1; i <= 220; i += 1) {
    const id = `acct-${String(i).padStart(4, '0')}`;
    await h.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: id,
      requesterAccountId: id
    });
    await h.seedWatermark(id, { ttlDays: 60 });
  }

  // Seed 15 orphaned watermarks sorting AFTER key #220
  const orphanIds = [];
  for (let j = 1; j <= 15; j += 1) {
    const id = `zzz-orphan-${String(j).padStart(2, '0')}`;
    orphanIds.push(id);
    await h.seedWatermark(id, { ttlDays: 60 });
  }

  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fnd032-3a-over200'
  });

  assert.equal(res.status, 'OK');
  assert.equal(res.metrics.orphanCleanupComplete, true, 'Full bounded orphan scan must complete over 235 keys');
  assert.equal(res.metrics.orphanDeletedCount, 15, 'All 15 orphans beyond key #200 must be deleted');
  for (const id of orphanIds) {
    assert.equal(h.kvsClient._plain.get(buildPrivacyAccountKey(id)), undefined, `Orphan ${id} must be deleted`);
  }
  for (let i = 1; i <= 220; i += 1) {
    const id = `acct-${String(i).padStart(4, '0')}`;
    assert.ok(h.kvsClient._plain.get(buildPrivacyAccountKey(id)), `Active watermark ${id} must be preserved`);
  }
  const cp = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal('orphanCursor' in cp.payload, false, 'Must NEVER persist KVS pagination cursors in checkpoint');
  assert.equal(cp.payload.orphanCleanupPending, false);
});

// ---------------------------------------------------------------------------
// FND-032 #3B: Interrupted orphan cleanup never claims completion, persists no
//              KVS cursor, protects concurrent creation, and finishes on rerun
// ---------------------------------------------------------------------------
test('FND-032 #3B: interrupted orphan cleanup reports PARTIAL_CLEANUP (no false complete), protects concurrent creation beyond #200, and completes on next run', async () => {
  let plainQueryCount = 0;
  let concurrentInjected = false;
  let simulateInterrupt = true;

  const h = createHarness({
    nowMs: BASE_MS,
    onPlainQuery: async ({ prefix, nowRef }) => {
      if (prefix !== PRIVACY_ACCOUNT_KEY_PREFIX) return;
      plainQueryCount += 1;
      // On Run 1, exhaust soft budget after page 3 (60 keys) to force interrupted orphan scan
      if (simulateInterrupt && plainQueryCount >= 3) {
        nowRef.ms += 80_000;
      }
      // On Run 2, inject a concurrent request for zzz-concurrent-01 right before reaching page 11
      if (!simulateInterrupt && !concurrentInjected && plainQueryCount >= 11) {
        concurrentInjected = true;
        await h.seedRequest({
          slotKey: 'slot:concurrent-over200',
          targetAssigneeAccountId: 'zzz-concurrent-01',
          requesterAccountId: 'zzz-concurrent-01',
          createdAt: new Date(nowRef.ms).toISOString()
        });
      }
    }
  });

  for (let i = 1; i <= 210; i += 1) {
    const id = `acct-${String(i).padStart(4, '0')}`;
    await h.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: id,
      requesterAccountId: id
    });
    await h.seedWatermark(id, { ttlDays: 60 });
  }
  await h.seedWatermark('zzz-concurrent-01', { ttlDays: 60 });
  await h.seedWatermark('zzz-orphan-tail', { ttlDays: 60 });

  // Run 1: interrupted by budget mid-orphan-scan
  const res1 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fnd032-3b-run1'
  });

  assert.equal(res1.status, 'PARTIAL_CLEANUP', 'Interrupted orphan cleanup must NOT declare OK/complete');
  assert.equal(res1.metrics.orphanCleanupComplete, false);
  const cp1 = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(cp1.payload.orphanCleanupPending, true);
  assert.equal('orphanCursor' in cp1.payload, false, 'Must NEVER persist KVS pagination cursors');
  assert.ok(h.kvsClient._plain.get(buildPrivacyAccountKey('zzz-orphan-tail')), 'Tail orphan still pending after Run 1');

  // Run 2 (next day, fresh budget): finishes full scan, preserves concurrently created account, deletes true tail orphan
  simulateInterrupt = false;
  plainQueryCount = 0;
  h.nowRef.ms = BASE_MS + DAY_MS;

  const res2 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fnd032-3b-run2'
  });

  assert.equal(res2.status, 'OK');
  assert.equal(res2.metrics.orphanCleanupComplete, true);
  assert.equal(concurrentInjected, true);
  assert.ok(
    h.kvsClient._plain.get(buildPrivacyAccountKey('zzz-concurrent-01')),
    'Concurrently created active account beyond #200 must NEVER be deleted'
  );
  assert.equal(
    h.kvsClient._plain.get(buildPrivacyAccountKey('zzz-orphan-tail')),
    undefined,
    'True orphan beyond #200 must be deleted once scan completes'
  );
  const cp2 = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal(cp2.payload.orphanCleanupPending, false);
});
