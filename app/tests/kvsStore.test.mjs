import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ENTITY_NAME,
  INDEX_BY_ISSUE,
  ACTION_REF_SECRET_KEY,
  buildSlotKey,
  createKvsStore
} from '../src/remediation/kvsStore.js';

/**
 * In-memory deterministic fake matching @forge/kvs@2.1.5 TransactionBuilder,
 * Filter/FilterConditions, EntityQueryBuilder, and Secret policy semantics.
 */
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

const FakeSort = { ASC: 'ASC', DESC: 'DESC' };

function makeConditionError(code = 'CONDITION_NOT_MET') {
  const err = new Error(`Transaction failed: ${code}`);
  err.code = code;
  return err;
}

function makeUnprocessableEntityError(field) {
  const err = new Error('Request cannot be processed due to one or more semantic errors');
  err.name = 'ForgeKvsError';
  err.code = 'UNPROCESSABLE_ENTITY';
  err.status = 422;
  err.context = { field, reason: 'String attribute must not be empty or whitespace-only' };
  return err;
}

function validateForgeEntityValue(value) {
  for (const [k, v] of Object.entries(value || {})) {
    if (typeof v === 'string' && v.trim().length === 0) {
      throw makeUnprocessableEntityError(k);
    }
  }
}

function evaluateFilter(record, filter) {
  if (!filter || !filter.clauses || filter.clauses.length === 0) return true;
  for (const { field, clause } of filter.clauses) {
    if (clause.condition === 'NOT_EXISTS') {
      if (record !== undefined && record[field] !== undefined) return false;
    } else if (clause.condition === 'EQUAL_TO') {
      if (record === undefined || record[field] !== clause.values[0]) return false;
    } else {
      throw new Error(`Unsupported test condition: ${clause.condition}`);
    }
  }
  return true;
}

function createFakeKvsClient({ beforeTransactHook } = {}) {
  const entities = new Map();
  const secrets = new Map();
  let transactCount = 0;

  function getBucket(name) {
    if (!entities.has(name)) entities.set(name, new Map());
    return entities.get(name);
  }

  return {
    _entities: entities,
    _secrets: secrets,
    getTransactCount: () => transactCount,
    async getSecret(key) {
      return secrets.get(key);
    },
    async setSecret(key, value, options = {}) {
      if (options.keyPolicy === 'FAIL_IF_EXISTS' && secrets.has(key)) {
        throw makeConditionError('KEY_ALREADY_EXISTS');
      }
      secrets.set(key, value);
    },
    entity(entityName) {
      const bucket = getBucket(entityName);
      return {
        async get(key) {
          const val = bucket.get(key);
          return val ? structuredClone(val) : undefined;
        },
        query() {
          let indexName = null;
          let partition = [];
          let sortDir = FakeSort.ASC;
          let limitVal = 20;
          let cursorVal = null;
          const builder = {
            index(name, opts = {}) {
              indexName = name;
              partition = opts.partition || [];
              return builder;
            },
            sort(dir) {
              sortDir = dir;
              return builder;
            },
            limit(n) {
              limitVal = n;
              return builder;
            },
            cursor(c) {
              cursorVal = c;
              return builder;
            },
            async getMany() {
              const all = [...bucket.entries()].map(([key, value]) => ({
                key,
                value: structuredClone(value)
              }));
              const partField = indexName === INDEX_BY_ISSUE ? 'issueId' : 'projectId';
              const filtered = all.filter((entry) => entry.value[partField] === partition[0]);
              filtered.sort((a, b) => {
                const cmp = String(a.value.updatedAt).localeCompare(String(b.value.updatedAt));
                return sortDir === FakeSort.DESC ? -cmp : cmp;
              });
              const offset = cursorVal ? Number.parseInt(cursorVal, 10) : 0;
              const page = filtered.slice(offset, offset + limitVal);
              const nextOffset = offset + page.length;
              return {
                results: page,
                nextCursor: nextOffset < filtered.length ? String(nextOffset) : undefined
              };
            }
          };
          return builder;
        }
      };
    },
    transact() {
      const ops = [];
      const builder = {
        set(key, value, entityCfg) {
          ops.push({ type: 'set', key, value: structuredClone(value), entityCfg });
          return builder;
        },
        delete(key, entityCfg) {
          ops.push({ type: 'delete', key, entityCfg });
          return builder;
        },
        async execute() {
          transactCount += 1;
          if (beforeTransactHook) {
            await beforeTransactHook({ ops, entities, secrets, transactCount });
          }
          // Validate Forge Custom Entity non-empty string constraints before conditions
          for (const op of ops) {
            if (op.type === 'set' && op.entityCfg?.entityName) {
              validateForgeEntityValue(op.value);
            }
          }
          // Check all conditions atomically before applying any op
          for (const op of ops) {
            const bucket = getBucket(op.entityCfg.entityName);
            const current = bucket.get(op.key);
            if (!evaluateFilter(current, op.entityCfg.conditions)) {
              throw makeConditionError('CONDITION_NOT_MET');
            }
          }
          for (const op of ops) {
            const bucket = getBucket(op.entityCfg.entityName);
            if (op.type === 'set') {
              bucket.set(op.key, op.value);
            } else if (op.type === 'delete') {
              bucket.delete(op.key);
            }
          }
        }
      };
      return builder;
    }
  };
}

function makeStore(fakeClient, overrides = {}) {
  let idSeq = 0;
  let tsSeq = 0;
  return createKvsStore({
    kvsClient: fakeClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    SortEnum: FakeSort,
    randomUuid: () => `req-uuid-${++idSeq}`,
    randomBytesFn: () => Buffer.from('a'.repeat(64), 'hex'),
    nowFn: () => `2026-12-18T12:00:${String(++tsSeq).padStart(2, '0')}.000Z`,
    ...overrides
  });
}

test('buildSlotKey produces deterministic 69-char SHA-256 key and rejects invalid inputs', () => {
  const k1 = buildSlotKey({
    issueId: '10023',
    resourceType: 'confluence_page',
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee-1'
  });
  const k2 = buildSlotKey({
    issueId: '10023',
    resourceType: 'confluence_page',
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee-1'
  });
  const k3 = buildSlotKey({
    issueId: '10023',
    resourceType: 'confluence_page',
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee-2'
  });

  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.match(k1, /^slot:[0-9a-f]{64}$/);
  assert.equal(k1.length, 69);

  assert.throws(
    () => buildSlotKey({ issueId: '', resourceType: 'confluence_page', resourceId: '1', targetAssigneeAccountId: 'u' }),
    TypeError
  );
});

test('createRequestIfAbsentOrReopen creates OPEN v1 record with zero sensitive metadata and deduplicates repeats', async () => {
  const fake = createFakeKvsClient();
  const store = makeStore(fake);

  const first = await store.createRequestIfAbsentOrReopen({
    issueId: '10023',
    projectId: '10000',
    resourceType: 'confluence_page',
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: true
  });

  assert.equal(first.created, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.record.status, 'OPEN');
  assert.equal(first.record.version, 1);
  assert.equal(first.record.commentState, 'PENDING_POST');
  assert.equal(first.record.requestId, 'req-uuid-1');

  // Data minimization check (G2): zero title/summary/note/url/sources stored
  const stored = fake._entities.get(ENTITY_NAME).get(first.slotKey);
  for (const forbidden of ['title', 'displayTitle', 'summary', 'body', 'note', 'url', 'canonicalUrl', 'sources']) {
    assert.equal(forbidden in stored, false, `KVS must never store ${forbidden}`);
  }

  // Second call on OPEN slot returns duplicate without running a transaction
  const txBefore = fake.getTransactCount();
  const second = await store.createRequestIfAbsentOrReopen({
    issueId: '10023',
    projectId: '10000',
    resourceType: 'confluence_page',
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-other',
    postComment: true
  });

  assert.equal(second.created, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.record.requestId, first.record.requestId);
  assert.equal(fake.getTransactCount(), txBefore);
});

test('concurrent createRequestIfAbsentOrReopen race admits exactly ONE winner via notExists condition', async () => {
  const fake = createFakeKvsClient();
  const store = makeStore(fake);

  // Both callers read empty slot concurrently before either executes transact()
  const params = {
    issueId: '10023',
    projectId: '10000',
    resourceType: 'confluence_page',
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: true
  };
  const [r1, r2] = await Promise.all([
    store.createRequestIfAbsentOrReopen(params),
    store.createRequestIfAbsentOrReopen(params)
  ]);

  const winners = [r1, r2].filter((r) => r.created);
  const losers = [r1, r2].filter((r) => r.duplicate);
  assert.equal(winners.length, 1, 'Exactly one concurrent creator must win');
  assert.equal(losers.length, 1, 'Loser must receive duplicate=true');
  assert.equal(losers[0].record.requestId, winners[0].record.requestId);
  assert.equal(fake.getTransactCount(), 2, 'Both callers entered transact and second rolled back on notExists');
});

test('transitionRequestStatus enforces optimistic version + OPEN status guard and allows terminal reopen', async () => {
  const fake = createFakeKvsClient();
  const store = makeStore(fake);

  const created = await store.createRequestIfAbsentOrReopen({
    issueId: '10023',
    projectId: '10000',
    resourceType: 'jira_issue',
    resourceId: '47661',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  assert.equal(created.record.commentState, 'NOT_REQUESTED');

  // Update comment state increments version to 2
  const commentUpd = await store.updateRequestCommentState({
    slotKey: created.slotKey,
    expectedVersion: 1,
    commentState: 'UNCERTAIN_TIMEOUT'
  });
  assert.equal(commentUpd.updated, true);
  assert.equal(commentUpd.record.version, 2);
  assert.equal(commentUpd.record.commentState, 'UNCERTAIN_TIMEOUT');

  // Stale transition with version 1 fails cleanly with conflict=true
  const staleCancel = await store.transitionRequestStatus({
    slotKey: created.slotKey,
    expectedVersion: 1,
    nextStatus: 'CANCELLED'
  });
  assert.equal(staleCancel.transitioned, false);
  assert.equal(staleCancel.conflict, true);
  assert.equal(staleCancel.record.version, 2);

  // Valid transition to REVERIFIED_RESOLVED succeeds (version 3)
  const resolved = await store.transitionRequestStatus({
    slotKey: created.slotKey,
    expectedVersion: 2,
    nextStatus: 'REVERIFIED_RESOLVED'
  });
  assert.equal(resolved.transitioned, true);
  assert.equal(resolved.record.status, 'REVERIFIED_RESOLVED');
  assert.equal(resolved.record.version, 3);
  assert.ok(resolved.record.resolvedAt);

  // Reopening terminal slot increments version to 4 with fresh requestId
  const reopened = await store.createRequestIfAbsentOrReopen({
    issueId: '10023',
    projectId: '10000',
    resourceType: 'jira_issue',
    resourceId: '47661',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: true
  });
  assert.equal(reopened.created, true);
  assert.equal(reopened.record.version, 4);
  assert.equal(reopened.record.status, 'OPEN');
  assert.notEqual(reopened.record.requestId, created.record.requestId);
});

test('queryByProjectPaginated paginates cursor-based results and migrateRequestProject moves issue cleanly between projects', async () => {
  const fake = createFakeKvsClient();
  const store = makeStore(fake);

  const createdSlots = [];
  for (let i = 1; i <= 25; i += 1) {
    const res = await store.createRequestIfAbsentOrReopen({
      issueId: String(20000 + i),
      projectId: '10001',
      resourceType: 'confluence_page',
      resourceId: String(5000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });
    createdSlots.push(res);
  }

  // Page 1 (limit 20)
  const p1 = await store.queryByProjectPaginated({ projectId: '10001', limit: 20 });
  assert.equal(p1.items.length, 20);
  assert.equal(p1.hasMore, true);
  assert.ok(p1.nextCursor);

  // Page 2 (remaining 5)
  const p2 = await store.queryByProjectPaginated({
    projectId: '10001',
    limit: 20,
    cursor: p1.nextCursor
  });
  assert.equal(p2.items.length, 5);
  assert.equal(p2.hasMore, false);
  assert.equal(p2.nextCursor, null);

  // Migrate first issue from Project 10001 -> Project 10002
  const firstSlot = createdSlots[0];
  const migrated = await store.migrateRequestProject({
    slotKey: firstSlot.slotKey,
    expectedVersion: firstSlot.record.version,
    newProjectId: '10002'
  });
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.record.projectId, '10002');
  assert.equal(migrated.record.version, 2);

  // Verify isolation: Project 10001 now has 24 records; Project 10002 has 1 record
  const afterA1 = await store.queryByProjectPaginated({ projectId: '10001', limit: 100 });
  const afterB = await store.queryByProjectPaginated({ projectId: '10002', limit: 20 });
  assert.equal(afterA1.items.length, 24);
  assert.equal(afterB.items.length, 1);
  assert.equal(afterB.items[0].value.issueId, firstSlot.record.issueId);

  // Conditional delete removes record only on matching version
  const badDel = await store.deleteRequestRecord({ slotKey: firstSlot.slotKey, expectedVersion: 1 });
  assert.equal(badDel.deleted, false);
  assert.equal(badDel.conflict, true);

  const okDel = await store.deleteRequestRecord({ slotKey: firstSlot.slotKey, expectedVersion: 2 });
  assert.equal(okDel.deleted, true);
  assert.equal(await store.getRequestBySlot(firstSlot.slotKey), undefined);
});

test('getOrCreateActionRefSecret uses FAIL_IF_EXISTS policy and returns single secret under concurrent bootstrap', async () => {
  const fake = createFakeKvsClient();
  let call = 0;
  const store = makeStore(fake, {
    randomBytesFn: () => Buffer.from(String(++call).padStart(64, 'a'), 'hex')
  });

  const [s1, s2] = await Promise.all([
    store.getOrCreateActionRefSecret(),
    store.getOrCreateActionRefSecret()
  ]);
  assert.equal(s1, s2);
  assert.equal(s1.length, 64);
  assert.equal(await fake.getSecret(ACTION_REF_SECRET_KEY), s1);
});

test('queryByIssue returns issue-partitioned records and handles edge cases cleanly', async () => {
  const fake = createFakeKvsClient();
  const store = makeStore(fake);

  const a = await store.createRequestIfAbsentOrReopen({
    issueId: '30001',
    projectId: '10001',
    resourceType: 'confluence_page',
    resourceId: '111',
    targetAssigneeAccountId: 'acct-a',
    requesterAccountId: 'acct-r',
    postComment: false
  });
  await store.createRequestIfAbsentOrReopen({
    issueId: '30002',
    projectId: '10001',
    resourceType: 'confluence_page',
    resourceId: '222',
    targetAssigneeAccountId: 'acct-a',
    requesterAccountId: 'acct-r',
    postComment: false
  });

  const q = await store.queryByIssue({ issueId: '30001', limit: 50 });
  assert.equal(q.items.length, 1);
  assert.equal(q.items[0].key, a.slotKey);
  assert.equal(q.hasMore, false);

  // Unchanged project migration returns unchanged=true
  const sameProj = await store.migrateRequestProject({
    slotKey: a.slotKey,
    expectedVersion: 1,
    newProjectId: '10001'
  });
  assert.equal(sameProj.migrated, false);
  assert.equal(sameProj.unchanged, true);

  // Missing slot returns notFound=true cleanly
  const missing = await store.transitionRequestStatus({
    slotKey: 'slot:' + '0'.repeat(64),
    expectedVersion: 1,
    nextStatus: 'CANCELLED'
  });
  assert.equal(missing.notFound, true);
  assert.equal(missing.transitioned, false);
});

test('unexpected non-condition storage errors propagate rather than being swallowed as duplicates', async () => {
  const failingClient = {
    entity: () => ({ get: async () => undefined }),
    transact: () => ({
      set() { return this; },
      delete() { return this; },
      async execute() {
        const err = new Error('Internal Server Error');
        err.status = 500;
        throw err;
      }
    }),
    getSecret: async () => undefined,
    setSecret: async () => {
      const err = new Error('Service Unavailable');
      err.status = 503;
      throw err;
    }
  };
  const store = makeStore(failingClient);

  await assert.rejects(
    () => store.createRequestIfAbsentOrReopen({
      issueId: '1',
      projectId: '2',
      resourceType: 'jira_issue',
      resourceId: '3',
      targetAssigneeAccountId: 'u1',
      requesterAccountId: 'u2',
      postComment: false
    }),
    /Internal Server Error/
  );
  await assert.rejects(() => store.getOrCreateActionRefSecret(), /Service Unavailable/);
});
