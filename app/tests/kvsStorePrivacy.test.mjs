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
  computeRemainingTtlSeconds,
  createKvsStore,
  isRecordExpired,
  isValidReportableAccountId
} from '../src/remediation/kvsStore.js';

const BASE_MS = Date.parse('2026-12-01T00:00:00.000Z');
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

function createFakeTransactionalKvs({ nowRef, beforeCommit } = {}) {
  const buckets = new Map();
  const expireTimes = new Map();
  const lastWriteOptions = new Map();
  const getEntity = (name) => {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  };
  const expKey = (name, key) => `${name}::${key}`;

  const client = {
    _buckets: buckets,
    _expireTimes: expireTimes,
    _lastWriteOptions: lastWriteOptions,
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
          // Atomic validation phase across all entities BEFORE mutating anything
          for (const op of ops) {
            const bucket = getEntity(op.entity.entityName);
            const cur = bucket.get(op.key);
            if (!evalFilter(cur, op.entity.conditions)) {
              throw makeCondError();
            }
          }
          // Commit phase
          for (const op of ops) {
            if (op.type === 'check') continue;
            const bucket = getEntity(op.entity.entityName);
            const ek = expKey(op.entity.entityName, op.key);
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
      };
      return tx;
    }
  };
  return client;
}

function makeStore({ nowRef = { ms: BASE_MS }, beforeCommit, seqStart = 0 } = {}) {
  let seq = seqStart;
  const kvsClient = createFakeTransactionalKvs({ nowRef, beforeCommit });
  const store = createKvsStore({
    kvsClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    WhereConditionsObj: FakeWhereConditions,
    MetadataFieldEnum: FakeMetadataField,
    SortEnum: FakeSort,
    randomUuid: () => `req-${++seq}`,
    nowFn: () => new Date(nowRef.ms).toISOString()
  });
  return { store, kvsClient, nowRef };
}

test('Step 2: unknown and ERASED_USER accountId guards block persistence and reporting', async () => {
  assert.equal(isValidReportableAccountId('unknown'), false);
  assert.equal(isValidReportableAccountId('UNKNOWN'), false);
  assert.equal(isValidReportableAccountId(' Unknown '), false);
  assert.equal(isValidReportableAccountId(ERASED_REQUESTER_SENTINEL), false);
  assert.equal(isValidReportableAccountId(''), false);
  assert.equal(isValidReportableAccountId('acct-user-1'), true);

  const { store, kvsClient } = makeStore();
  for (const bad of ['unknown', 'UNKNOWN', ERASED_REQUESTER_SENTINEL]) {
    await assert.rejects(
      () =>
        store.createRequestIfAbsentOrReopen({
          issueId: '100',
          projectId: '200',
          resourceType: 'confluence_page',
          resourceId: '300',
          targetAssigneeAccountId: bad,
          requesterAccountId: 'acct-req',
          postComment: false
        }),
      TypeError
    );
    await assert.rejects(
      () =>
        store.createRequestIfAbsentOrReopen({
          issueId: '100',
          projectId: '200',
          resourceType: 'confluence_page',
          resourceId: '300',
          targetAssigneeAccountId: 'acct-asg',
          requesterAccountId: bad,
          postComment: false
        }),
      TypeError
    );
  }
  assert.equal(kvsClient._buckets.size, 0, 'Rejected invalid accountIds must write zero KVS rows');
});

test('Step 2: uniform 90-day hard cap TTL helpers compute exact remaining seconds and strict expiry', () => {
  const createdIso = new Date(BASE_MS).toISOString();
  assert.equal(HARD_RETENTION_SECONDS, 7_776_000);
  assert.equal(computeRemainingTtlSeconds(createdIso, BASE_MS), 7_776_000);
  assert.equal(computeRemainingTtlSeconds(createdIso, BASE_MS + 10_500), 7_775_989);
  assert.equal(computeRemainingTtlSeconds(createdIso, BASE_MS + 90 * DAY_MS - 1_500), 1);
  assert.equal(computeRemainingTtlSeconds(createdIso, BASE_MS + 90 * DAY_MS), null);
  assert.equal(computeRemainingTtlSeconds(createdIso, BASE_MS + 91 * DAY_MS), null);
  assert.equal(computeRemainingTtlSeconds('not-a-date', BASE_MS), null);

  assert.equal(
    isRecordExpired(
      { value: { createdAt: createdIso }, expireTime: new Date(BASE_MS + 1000).toISOString() },
      BASE_MS
    ),
    false
  );
  assert.equal(
    isRecordExpired(
      { value: { createdAt: createdIso }, expireTime: new Date(BASE_MS - 1).toISOString() },
      BASE_MS
    ),
    true
  );
  assert.equal(isRecordExpired({ value: { createdAt: createdIso } }, BASE_MS + 90 * DAY_MS), true);
  assert.equal(
    isRecordExpired({ value: { createdAt: createdIso } }, BASE_MS + 89 * DAY_MS),
    false
  );
});

test('Step 2: uniform 90d TTL on create, exact remaining seconds on all updates, and expired write refusal', async () => {
  const { store, kvsClient, nowRef } = makeStore();

  const created = await store.createRequestIfAbsentOrReopen({
    issueId: '101',
    projectId: '201',
    resourceType: 'confluence_page',
    resourceId: '301',
    targetAssigneeAccountId: 'asg-1',
    requesterAccountId: 'req-1',
    postComment: true
  });
  assert.equal(created.created, true);
  const ek = `${ENTITY_NAME}::${created.slotKey}`;
  assert.deepEqual(kvsClient._lastWriteOptions.get(ek), {
    ttl: { value: 7_776_000, unit: 'SECONDS' }
  });

  // Advance 10 days + 37.5 seconds -> remaining seconds must be floored exact 7776000 - 864038 = 6911962
  nowRef.ms = BASE_MS + 10 * DAY_MS + 37_500;
  const expectedRem = 7_776_000 - (10 * 86_400 + 38);

  const cmt = await store.updateRequestCommentState({
    slotKey: created.slotKey,
    expectedVersion: created.record.version,
    expectedRequestId: created.record.requestId,
    commentState: 'POSTED',
    jiraCommentId: '555'
  });
  assert.equal(cmt.updated, true);
  assert.deepEqual(kvsClient._lastWriteOptions.get(ek), {
    ttl: { value: expectedRem, unit: 'SECONDS' }
  });

  nowRef.ms += 15_000;
  const mig = await store.migrateRequestProject({
    slotKey: created.slotKey,
    expectedVersion: cmt.record.version,
    expectedRequestId: cmt.record.requestId,
    expectedProjectId: '201',
    newProjectId: '202'
  });
  assert.equal(mig.migrated, true);
  assert.deepEqual(kvsClient._lastWriteOptions.get(ek), {
    ttl: { value: expectedRem - 15, unit: 'SECONDS' }
  });

  // Uniform 90-day hard cap applies to terminal states too (NO 30-day split)
  nowRef.ms += 5_000;
  const term = await store.transitionRequestStatus({
    slotKey: created.slotKey,
    expectedVersion: mig.record.version,
    expectedStatus: 'OPEN',
    expectedRequestId: mig.record.requestId,
    nextStatus: 'REVERIFIED_RESOLVED'
  });
  assert.equal(term.transitioned, true);
  assert.deepEqual(kvsClient._lastWriteOptions.get(ek), {
    ttl: { value: expectedRem - 20, unit: 'SECONDS' }
  });

  // Advance past 90d hard cap -> non-reopen writes refuse extension with expired: true
  nowRef.ms = BASE_MS + 90 * DAY_MS + 1_000;
  const refused = await store.migrateRequestProject({
    slotKey: created.slotKey,
    expectedVersion: term.record.version,
    expectedRequestId: term.record.requestId,
    expectedProjectId: '202',
    newProjectId: '203'
  });
  assert.equal(refused.migrated, false);
  assert.equal(refused.expired, true);
});

test('Step 2: strict logical expiry filters reads and expired-but-unswept slot reopens via version+requestId CAS', async () => {
  const { store, kvsClient, nowRef } = makeStore();

  const first = await store.createRequestIfAbsentOrReopen({
    issueId: '102',
    projectId: '202',
    resourceType: 'confluence_page',
    resourceId: '302',
    targetAssigneeAccountId: 'asg-2',
    requesterAccountId: 'req-2',
    postComment: false
  });

  // Simulate Forge 48h async TTL sweep lag: key still physically in KVS past expireTime
  nowRef.ms = BASE_MS + 90 * DAY_MS + 60_000;

  assert.equal(await store.getRequestBySlot(first.slotKey), undefined);
  assert.equal((await store.queryByIssue({ issueId: '102' })).items.length, 0);
  assert.equal((await store.queryByProjectPaginated({ projectId: '202' })).items.length, 0);
  assert.equal((await store.queryByRequester({ accountId: 'req-2' })).items.length, 0);
  assert.equal((await store.queryByAssignee({ accountId: 'asg-2' })).items.length, 0);

  // includeExpired: true still surfaces row for cleanup/migration scanners
  const rawScan = await store.queryByKeyPaginated({ prefix: 'slot:', includeExpired: true });
  assert.equal(rawScan.items.length, 1);
  assert.equal(rawScan.items[0].isExpired, true);

  // Reopen overwrites using version + requestId CAS (NOT notExists) with fresh 90d TTL
  const reopened = await store.createRequestIfAbsentOrReopen({
    issueId: '102',
    projectId: '202',
    resourceType: 'confluence_page',
    resourceId: '302',
    targetAssigneeAccountId: 'asg-2',
    requesterAccountId: 'req-3',
    postComment: false
  });
  assert.equal(reopened.created, true);
  assert.equal(reopened.record.version, 2);
  assert.notEqual(reopened.record.requestId, first.record.requestId);
  assert.equal(reopened.record.createdAt, new Date(nowRef.ms).toISOString());
  assert.deepEqual(kvsClient._lastWriteOptions.get(`${ENTITY_NAME}::${first.slotKey}`), {
    ttl: { value: 7_776_000, unit: 'SECONDS' }
  });
});

test('Step 2: cross-entity erasureEpoch check succeeds on match and rolls back atomically on mismatch', async () => {
  const { store, kvsClient } = makeStore();

  // Seed checkpoint at erasureEpoch: 5
  await kvsClient.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_CHECKPOINT_KEY, {
    recordType: 'CHECKPOINT',
    runId: 'NONE',
    expiresAt: 'NONE',
    erasureEpoch: 5,
    version: 1,
    payloadJson: '{"pendingErasures":["closed-user"]}'
  });

  // Wrong epoch -> atomic rollback, zero row written in access-request
  const failed = await store.createRequestIfAbsentOrReopen({
    issueId: '103',
    projectId: '203',
    resourceType: 'confluence_page',
    resourceId: '303',
    targetAssigneeAccountId: 'asg-3',
    requesterAccountId: 'req-3',
    postComment: false,
    expectedErasureEpoch: 4
  });
  assert.equal(failed.created, false);
  assert.equal(failed.conflict, true);
  assert.equal(await store.getRequestBySlot(failed.slotKey), undefined);

  // Matching epoch -> atomic commit succeeds
  const ok = await store.createRequestIfAbsentOrReopen({
    issueId: '103',
    projectId: '203',
    resourceType: 'confluence_page',
    resourceId: '303',
    targetAssigneeAccountId: 'asg-3',
    requesterAccountId: 'req-3',
    postComment: false,
    expectedErasureEpoch: 5
  });
  assert.equal(ok.created, true);
  assert.equal((await store.getRequestBySlot(ok.slotKey)).requestId, ok.record.requestId);
});

test('Step 2: requester scrubbing updates OPEN only, preserves remaining TTL, and blocks terminal/expired records', async () => {
  const { store, kvsClient, nowRef } = makeStore();
  const created = await store.createRequestIfAbsentOrReopen({
    issueId: '104',
    projectId: '204',
    resourceType: 'confluence_page',
    resourceId: '304',
    targetAssigneeAccountId: 'asg-4',
    requesterAccountId: 'req-closed',
    postComment: false
  });

  nowRef.ms = BASE_MS + 20 * DAY_MS;
  const scrub = await store.scrubErasedRequester({
    slotKey: created.slotKey,
    expectedVersion: created.record.version,
    expectedRequestId: created.record.requestId
  });
  assert.equal(scrub.scrubbed, true);
  assert.equal(scrub.record.requesterAccountId, ERASED_REQUESTER_SENTINEL);
  assert.equal(scrub.record.version, 2);
  assert.deepEqual(kvsClient._lastWriteOptions.get(`${ENTITY_NAME}::${created.slotKey}`), {
    ttl: { value: 70 * 86_400, unit: 'SECONDS' }
  });

  // Idempotent second call
  const again = await store.scrubErasedRequester({
    slotKey: created.slotKey,
    expectedVersion: scrub.record.version,
    expectedRequestId: scrub.record.requestId
  });
  assert.equal(again.alreadyScrubbed, true);

  // Terminal record refuses scrub (caller deletes terminal records instead)
  const term = await store.transitionRequestStatus({
    slotKey: created.slotKey,
    expectedVersion: scrub.record.version,
    expectedStatus: 'OPEN',
    expectedRequestId: scrub.record.requestId,
    nextStatus: 'CANCELLED'
  });
  const termScrub = await store.scrubErasedRequester({
    slotKey: created.slotKey,
    expectedVersion: term.record.version,
    expectedRequestId: term.record.requestId
  });
  assert.equal(termScrub.scrubbed, false);
  assert.equal(termScrub.conflict, true);
});

test('Step 2: legacy TTL backfill sets remaining seconds, preserves updatedAt, deletes >=90d, and skips existing TTL', async () => {
  const { store, kvsClient, nowRef } = makeStore();

  // Seed legacy record aged 10 days WITHOUT expireTime
  const tenDaysAgo = new Date(BASE_MS - 10 * DAY_MS).toISOString();
  await kvsClient.entity(ENTITY_NAME).set('slot:legacy-fresh', {
    requestId: 'leg-1',
    issueId: '105',
    projectId: '205',
    resourceType: 'confluence_page',
    resourceId: '305',
    targetAssigneeAccountId: 'asg-5',
    requesterAccountId: 'req-5',
    status: 'OPEN',
    supersededReason: 'NONE',
    version: 1,
    commentState: 'NOT_REQUESTED',
    jiraCommentId: 'NONE',
    createdAt: tenDaysAgo,
    updatedAt: tenDaysAgo,
    resolvedAt: 'NONE'
  });

  const bf = await store.backfillRequestTtl({
    slotKey: 'slot:legacy-fresh',
    expectedVersion: 1,
    expectedRequestId: 'leg-1'
  });
  assert.equal(bf.action, 'BACKFILLED');
  assert.equal(bf.ttlSeconds, 80 * 86_400);
  assert.equal(bf.record.updatedAt, tenDaysAgo, 'Backfill must not alter updatedAt sort order');

  // Repeating skips already-TTL record
  const bf2 = await store.backfillRequestTtl({
    slotKey: 'slot:legacy-fresh',
    expectedVersion: bf.record.version,
    expectedRequestId: 'leg-1'
  });
  assert.equal(bf2.action, 'ALREADY_HAS_TTL');

  // Seed legacy record aged 95 days WITHOUT expireTime -> deleted
  const oldIso = new Date(BASE_MS - 95 * DAY_MS).toISOString();
  await kvsClient.entity(ENTITY_NAME).set('slot:legacy-old', {
    requestId: 'leg-2',
    issueId: '106',
    projectId: '206',
    resourceType: 'confluence_page',
    resourceId: '306',
    targetAssigneeAccountId: 'asg-6',
    requesterAccountId: 'req-6',
    status: 'OPEN',
    supersededReason: 'NONE',
    version: 1,
    commentState: 'NOT_REQUESTED',
    jiraCommentId: 'NONE',
    createdAt: oldIso,
    updatedAt: oldIso,
    resolvedAt: 'NONE'
  });

  const del = await store.backfillRequestTtl({
    slotKey: 'slot:legacy-old',
    expectedVersion: 1,
    expectedRequestId: 'leg-2'
  });
  assert.equal(del.action, 'DELETED_EXPIRED');
  assert.equal(await kvsClient.entity(ENTITY_NAME).get('slot:legacy-old'), undefined);
  assert.ok(nowRef.ms === BASE_MS);
});

test('Step 2: atomic lease ownership, stale-lease takeover race, wrong-owner release, and fenced checkpoint writes', async () => {
  const { store, kvsClient, nowRef } = makeStore();

  // Absent lease race: run-1 acquires first; concurrent run-2 fails
  const a1 = await store.acquirePrivacyLease({ runId: 'run-1', leaseDurationMs: 60_000 });
  assert.equal(a1.acquired, true);
  const a2 = await store.acquirePrivacyLease({ runId: 'run-2', leaseDurationMs: 60_000 });
  assert.equal(a2.acquired, false);
  assert.equal(a2.reason, 'LOCKED');

  // Initial fenced checkpoint save by run-1 succeeds
  const cp1 = await store.savePrivacyCheckpointFenced({
    runId: 'run-1',
    expectedVersion: 0,
    erasureEpoch: 1,
    payload: { pendingErasures: ['u-1'] }
  });
  assert.equal(cp1.saved, true);
  assert.equal(cp1.version, 1);

  const epochState = await store.getPrivacyEpochState();
  assert.equal(epochState.exists, true);
  assert.equal(epochState.erasureEpoch, 1);
  assert.deepEqual(epochState.pendingErasures, ['u-1']);

  // Advance past lease expiry; simulate run-2 taking over lease atomically
  nowRef.ms = BASE_MS + 61_000;
  const takeover = await store.acquirePrivacyLease({ runId: 'run-2', leaseDurationMs: 60_000 });
  assert.equal(takeover.acquired, true);

  // Stale run-1 tries fenced checkpoint write -> MUST fail without clobbering
  const staleSave = await store.savePrivacyCheckpointFenced({
    runId: 'run-1',
    expectedVersion: 1,
    erasureEpoch: 99,
    payload: { pendingErasures: [] }
  });
  assert.equal(staleSave.saved, false);
  assert.equal(staleSave.conflict, true);
  assert.equal((await store.getPrivacyCheckpoint()).erasureEpoch, 1);

  // Stale run-1 finally release -> MUST NOT delete run-2's live lease
  const staleRel = await store.releasePrivacyLease({ runId: 'run-1' });
  assert.equal(staleRel.released, false);
  assert.equal(staleRel.conflict, true);
  assert.equal((await kvsClient.entity(PRIVACY_STATE_ENTITY).get(PRIVACY_LEASE_KEY)).runId, 'run-2');

  // Owner run-2 releases cleanly
  const ownRel = await store.releasePrivacyLease({ runId: 'run-2' });
  assert.equal(ownRel.released, true);
  assert.equal(await kvsClient.entity(PRIVACY_STATE_ENTITY).get(PRIVACY_LEASE_KEY), undefined);
});

test('Step 2: stale-lease concurrent takeover allows strictly one winner', async () => {
  let raced = false;
  const nowRef = { ms: BASE_MS };
  let winnerStore;
  const { store } = makeStore({
    nowRef,
    beforeCommit: async (ops, client) => {
      if (
        !raced &&
        ops.some((o) => o.key === PRIVACY_LEASE_KEY && o.value?.runId === 'loser-run')
      ) {
        raced = true;
        // Inject winning takeover immediately before loser commits
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_LEASE_KEY, {
          recordType: 'LEASE',
          runId: 'winner-run',
          expiresAt: new Date(nowRef.ms + 120_000).toISOString(),
          erasureEpoch: 0,
          version: 1,
          payloadJson: '{}'
        });
      }
    }
  });
  winnerStore = store;

  // Seed expired lease
  const first = await winnerStore.acquirePrivacyLease({ runId: 'old-run', leaseDurationMs: 1_000 });
  assert.equal(first.acquired, true);
  nowRef.ms = BASE_MS + 5_000;

  // Loser reads expired 'old-run', then winner overwrites before loser's CAS commit
  const lose = await winnerStore.acquirePrivacyLease({ runId: 'loser-run', leaseDurationMs: 60_000 });
  assert.equal(lose.acquired, false);
  assert.equal(lose.reason, 'CONFLICT');
});
