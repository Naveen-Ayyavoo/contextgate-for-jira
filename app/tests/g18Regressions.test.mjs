import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUDGETS,
  CLEANUP_SCOPE,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import { createKvsStore, INDEX_BY_ISSUE } from '../src/remediation/kvsStore.js';
import {
  clearProjectRequestsService,
  getProjectHubDataService
} from '../src/remediation/projectHubService.js';
import { createResolverHandlers } from '../src/resolvers/index.js';
import { createBudgetController } from '../src/verification/httpClient.js';

const SITE_HOST = 'example-site.atlassian.net';
const BASE_NOW_MS = 1_766_200_000_000;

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

function makeConditionError(code = 'CONDITIONAL_CHECK_FAILED') {
  const err = new Error(`Transaction failed: ${code}`);
  err.code = code;
  return err;
}

function evaluateFilter(record, filter) {
  if (!filter || !filter.clauses || filter.clauses.length === 0) return true;
  for (const { field, clause } of filter.clauses) {
    if (clause.condition === 'NOT_EXISTS') {
      if (record !== undefined && record[field] !== undefined) return false;
    } else if (clause.condition === 'EQUAL_TO') {
      if (record === undefined || record[field] !== clause.values[0]) return false;
    }
  }
  return true;
}

function createFakeStore({ onTransact } = {}) {
  const entities = new Map();
  let idSeq = 0;
  let tsSeq = 0;

  function getBucket(name) {
    if (!entities.has(name)) entities.set(name, new Map());
    return entities.get(name);
  }

  const fakeClient = {
    async getSecret() {
      return undefined;
    },
    async setSecret() {},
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
          let sortDir = FakeSort.DESC;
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
              const filtered = all.filter((e) => e.value[partField] === partition[0]);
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
          if (onTransact) await onTransact(ops, (name) => getBucket(name));
          for (const op of ops) {
            const bucket = getBucket(op.entityCfg.entityName);
            const current = bucket.get(op.key);
            if (!evaluateFilter(current, op.entityCfg.conditions)) {
              throw makeConditionError();
            }
          }
          for (const op of ops) {
            const bucket = getBucket(op.entityCfg.entityName);
            if (op.type === 'set') bucket.set(op.key, op.value);
            else bucket.delete(op.key);
          }
        }
      };
      return builder;
    }
  };

  return createKvsStore({
    kvsClient: fakeClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    SortEnum: FakeSort,
    randomUuid: () => `req-${++idSeq}`,
    nowFn: () => new Date(BASE_NOW_MS + ++tsSeq * 1000).toISOString()
  });
}

function makeProjectReq({
  accountId = 'acct-admin',
  projectId = '10000',
  projectKey = 'MOBL',
  payload = {}
} = {}) {
  return {
    context: {
      accountId,
      siteUrl: `https://${SITE_HOST}`,
      extension: {
        project: { id: projectId, key: projectKey }
      }
    },
    payload
  };
}

test('G18 Repro: stale JQL returning Project A while direct asUser lookup returns Project B MUST NOT delete; performs direct lookup and migrates to Project B', async () => {
  const store = createFakeStore();
  const seeded = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  let directCalls = 0;

  const res = await clearProjectRequestsService({
    req: makeProjectReq({ projectId: '10000', payload: { confirm: true } }),
    asUserJiraClient: {
      async getMyPermissions() {
        return {
          status: 200,
          ok: true,
          body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } }
        };
      },
      async searchJql() {
        // Stale JQL search index still claims issue 10058 belongs to Project A (10000)
        return {
          status: 200,
          ok: true,
          body: {
            issues: [{ id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } }],
            isLast: true
          }
        };
      },
      async getIssueProject(issueId) {
        directCalls += 1;
        assert.equal(issueId, '10058');
        // Fresh direct Jira lookup reveals issue 10058 actually moved to Project B (20000)
        return {
          status: 200,
          ok: true,
          body: {
            id: '10058',
            key: 'PROJB-12',
            fields: { project: { id: '20000' } }
          }
        };
      }
    },
    kvsStore: store
  });

  assert.equal(directCalls, 1, 'Cleanup MUST perform fresh asUser() direct issue lookup');
  assert.equal(res.deletedCount, 0, 'MUST NOT delete record moved to Project B');
  assert.equal(res.migratedMovedCount, 1, 'MUST safely migrate viewer-authorized moved issue to Project B');
  assert.equal(res.verificationFailed, false);

  const stored = await store.getRequestBySlot(seeded.slotKey);
  assert.ok(stored, 'Project B record must still exist in KVS');
  assert.equal(stored.projectId, '20000', 'KVS record must be migrated to Project B');
});

test('G18 Cleanup fail-closed: direct asUser lookup returning 403, 404, malformed body, mismatched ID, 500, or timeout NEVER deletes records', async () => {
  const cases = [
    { name: '403 Forbidden', expectVerificationFailed: false, res: { status: 403, ok: false, body: { errorMessages: ['Forbidden'] } } },
    { name: '404 Not Found', expectVerificationFailed: false, res: { status: 404, ok: false, body: { errorMessages: ['Not Found'] } } },
    { name: 'malformed missing project', expectVerificationFailed: true, res: { status: 200, ok: true, body: { id: '10058', fields: {} } } },
    { name: 'malformed mismatched issue ID', expectVerificationFailed: true, res: { status: 200, ok: true, body: { id: '99999', fields: { project: { id: '10000' } } } } },
    { name: 'malformed non-numeric project ID', expectVerificationFailed: true, res: { status: 200, ok: true, body: { id: '10058', fields: { project: { id: 'abc' } } } } },
    { name: '500 Server Error', expectVerificationFailed: true, res: { status: 500, ok: false, body: { message: 'Internal Error' } } },
    { name: 'Timeout rejection', expectVerificationFailed: true, throwTimeout: true }
  ];

  for (const tc of cases) {
    const store = createFakeStore();
    const seeded = await store.createRequestIfAbsentOrReopen({
      issueId: '10058',
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '4161537',
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });

    let directCalls = 0;
    const res = await clearProjectRequestsService({
      req: makeProjectReq({ projectId: '10000', payload: { confirm: true } }),
      asUserJiraClient: {
        async getMyPermissions() {
          return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
        },
        async searchJql() {
          return {
            status: 200,
            ok: true,
            body: { issues: [{ id: '10058', fields: { project: { id: '10000' } } }], isLast: true }
          };
        },
        async getIssueProject() {
          directCalls += 1;
          if (tc.throwTimeout) {
            const err = new Error('Timed out');
            err.name = 'TimeoutError';
            throw err;
          }
          return tc.res;
        }
      },
      kvsStore: store,
      budgetController: createBudgetController({
        startedAt: BASE_NOW_MS,
        nowFn: () => BASE_NOW_MS,
        sleepFn: async () => {}
      })
    });

    assert.ok(directCalls >= 1, `${tc.name}: direct lookup must run`);
    assert.equal(res.deletedCount, 0, `${tc.name}: MUST fail closed and never delete`);
    assert.equal(res.migratedMovedCount, 0, `${tc.name}: MUST not migrate`);
    assert.equal(
      res.verificationFailed,
      tc.expectVerificationFailed,
      `${tc.name}: verificationFailed must distinguish 403/404 from API/malformed/timeout errors`
    );
    assert.ok(await store.getRequestBySlot(seeded.slotKey), `${tc.name}: KVS record must be preserved`);
  }
});

test('G18 Read Path: stale JQL returning moved or newly-restricted issue MUST NOT be returned when fresh asUser direct lookup denies or reports another project', async () => {
  const store = createFakeStore();
  // Seed 3 issues:
  // - 10058: JQL says Project A, direct says Project A -> RETURNED with fresh key
  // - 10059: JQL says Project A (stale), direct says Project B -> OMITTED
  // - 47661: JQL says Project A (stale), direct says 403 (new Issue Security Level) -> OMITTED
  for (const id of ['10058', '10059', '47661']) {
    await store.createRequestIfAbsentOrReopen({
      issueId: id,
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: `41615${id.slice(-2)}`,
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });
  }

  const directLookups = [];
  const hubRes = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-viewer', projectId: '10000' }),
    asUserJiraClient: {
      async getMyPermissions() {
        return {
          status: 200,
          ok: true,
          body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } }
        };
      },
      async searchJql() {
        // Stale JQL returns ALL 3 as belonging to Project 10000
        return {
          status: 200,
          ok: true,
          body: {
            issues: [
              { id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } },
              { id: '10059', key: 'MOBL-59', fields: { project: { id: '10000' } } },
              { id: '47661', key: 'MOBL-61', fields: { project: { id: '10000' } } }
            ],
            isLast: true
          }
        };
      },
      async getIssueProject(issueId) {
        directLookups.push(issueId);
        if (issueId === '10058') {
          return {
            status: 200,
            ok: true,
            body: {
              id: '10058',
              key: 'MOBL-58',
              fields: {
                project: { id: '10000' },
                issuelinks: [],
                description: {
                  type: 'doc',
                  content: [
                    {
                      type: 'inlineCard',
                      attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161558/Spec` }
                    }
                  ]
                }
              }
            }
          };
        }
        if (issueId === '10059') {
          return { status: 200, ok: true, body: { id: '10059', key: 'OTHER-9', fields: { project: { id: '20000' } } } };
        }
        return { status: 403, ok: false, body: { errorMessages: ['Restricted by security level'] } };
      }
    },
    asUserConfluenceClient: {
      async getPage(pageId) {
        return { status: 200, ok: true, body: { id: pageId, title: 'Spec' } };
      }
    },
    kvsStore: store
  });

  assert.equal(directLookups.length, 3, 'Read path must freshly verify every JQL candidate via direct asUser lookup');
  assert.equal(hubRes.openRequests.length, 1, 'Only confirmed current-project & viewer-authorized issue may be returned');
  assert.equal(hubRes.openRequests[0].issueKey, 'MOBL-58');
  assert.equal(hubRes.scanMeta.revalidationFailed, false);

  // Read path direct lookup returning malformed response or 500 fails closed with revalidationFailed=true & openRequests=[]
  const failHub = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-viewer', projectId: '10000' }),
    asUserJiraClient: {
      async getMyPermissions() {
        return {
          status: 200,
          ok: true,
          body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } }
        };
      },
      async searchJql() {
        return {
          status: 200,
          ok: true,
          body: { issues: [{ id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } }], isLast: true }
        };
      },
      async getIssueProject() {
        return { status: 200, ok: true, body: { id: '99999', key: 'WRONG-1', fields: { project: { id: '10000' } } } };
      }
    },
    kvsStore: store
  });

  assert.equal(failHub.openRequests.length, 0, 'Malformed direct lookup MUST fail closed');
  assert.equal(failHub.scanMeta.revalidationFailed, true);
  assert.equal(failHub.scanMeta.partial, true);
});

test('G18 Budget & Resolver Wiring: CLEANUP_BATCH_SIZE fits REST call budget with direct lookups, enforces concurrency <= 4, and uses minimal ?fields=project', async () => {
  assert.ok(
    BUDGETS.CLEANUP_BATCH_SIZE <= 25,
    `CLEANUP_BATCH_SIZE (${BUDGETS.CLEANUP_BATCH_SIZE}) must be bounded so 1 perm + JQL + direct lookups fit within MAX_REST_CALLS (${BUDGETS.MAX_REST_CALLS})`
  );

  const store = createFakeStore();
  // Seed 25 records for 25 unique issues -> batch 1 must process at most CLEANUP_BATCH_SIZE and respect maxConcurrency
  for (let i = 1; i <= 25; i += 1) {
    await store.createRequestIfAbsentOrReopen({
      issueId: String(30000 + i),
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(70000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });
  }

  const seenUrls = [];
  let inFlight = 0;
  let peakInFlight = 0;

  const handlers = createResolverHandlers({
    apiClient: {
      asUser: () => ({
        async requestJira(url, opts = {}) {
          const s = String(url);
          seenUrls.push(s);
          if (s.includes('/mypermissions')) {
            return {
              status: 200,
              ok: true,
              text: async () => JSON.stringify({ permissions: { ADMINISTER_PROJECTS: { havePermission: true } } })
            };
          }
          if (opts.method === 'POST' && s.includes('/search/jql')) {
            const parsed = JSON.parse(opts.body);
            const m = parsed.jql.match(/id in \(([^)]+)\)/);
            const ids = m ? m[1].split(',') : [];
            return {
              status: 200,
              ok: true,
              text: async () =>
                JSON.stringify({
                  issues: ids.map((id) => ({ id, key: `MOBL-${id}`, fields: { project: { id: '10000' } } })),
                  isLast: true
                })
            };
          }
          const issueMatch = s.match(/\/rest\/api\/3\/issue\/(\d+)\?fields=project$/);
          if (issueMatch) {
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 5));
            inFlight -= 1;
            const id = issueMatch[1];
            return {
              status: 200,
              ok: true,
              text: async () => JSON.stringify({ id, key: `MOBL-${id}`, fields: { project: { id: '10000' } } })
            };
          }
          return { status: 404, ok: false, text: async () => '{}' };
        }
      }),
      asApp: () => ({
        async requestJira() {
          throw new Error('clearProjectRequests must never call asApp()');
        }
      })
    },
    routeTag: (s, ...v) => s.reduce((a, x, i) => a + x + (v[i] ?? ''), ''),
    kvsStore: store,
    log: { info() {}, warn() {}, error() {} },
    nowFn: () => BASE_NOW_MS
  });

  const clean1 = await handlers.clearProjectRequests(
    makeProjectReq({ projectId: '10000', payload: { confirm: true } })
  );
  assert.equal(clean1.cleanupScope, CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED);
  assert.equal(clean1.deletedCount, BUDGETS.CLEANUP_BATCH_SIZE);
  assert.equal(clean1.hasMore, true);
  assert.ok(peakInFlight >= 1 && peakInFlight <= BUDGETS.MAX_CONCURRENCY, `Peak concurrency ${peakInFlight} must be <= ${BUDGETS.MAX_CONCURRENCY}`);
  const directUrls = seenUrls.filter((u) => /\/rest\/api\/3\/issue\/\d+\?fields=project$/.test(u));
  assert.equal(directUrls.length, BUDGETS.CLEANUP_BATCH_SIZE, 'Each unique issue must use minimal ?fields=project endpoint');

  // Batch 2 continuation cleans the remaining 5 records cleanly
  const clean2 = await handlers.clearProjectRequests(
    makeProjectReq({ projectId: '10000', payload: { confirm: true } })
  );
  assert.equal(clean2.deletedCount, 5);
  assert.equal(clean2.hasMore, false);
});

test('G18 Hardening: deduplicates direct lookups across shared issueId, fails closed on direct budget exhaustion & repeated JQL tokens, and holds cursor on verificationFailed', async () => {
  // 1. Two KVS records sharing one issueId -> exactly 1 direct lookup call, both records deleted
  const dedupStore = createFakeStore();
  await dedupStore.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  await dedupStore.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161538',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  let dedupDirectCalls = 0;
  const dedupRes = await clearProjectRequestsService({
    req: makeProjectReq({ projectId: '10000', payload: { confirm: true } }),
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
      },
      async searchJql() {
        return { status: 200, ok: true, body: { issues: [{ id: '10058', fields: { project: { id: '10000' } } }], isLast: true } };
      },
      async getIssueProject() {
        dedupDirectCalls += 1;
        return { status: 200, ok: true, body: { id: '10058', fields: { project: { id: '10000' } } } };
      }
    },
    kvsStore: dedupStore
  });
  assert.equal(dedupDirectCalls, 1, 'Duplicate issueIds in batch must reuse a single direct lookup');
  assert.equal(dedupRes.deletedCount, 2);

  // 2. Read-path direct lookup budget exhaustion fails closed with budgetLimited=true, openRequests=[], nextCursor=null
  const budgetStore = createFakeStore();
  await budgetStore.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  let clock = BASE_NOW_MS;
  const tightCtrl = createBudgetController({
    startedAt: clock,
    softDeadlineMs: 3000,
    nowFn: () => clock
  });
  const budgetHub = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-viewer', projectId: '10000' }),
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } } };
      },
      async searchJql() {
        clock += 2000; // leaves 1000ms <= MIN_RECONCILE_REMAINING_MS before direct lookup
        return { status: 200, ok: true, body: { issues: [{ id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } }], isLast: true } };
      },
      async getIssueProject() {
        throw new Error('Should not dispatch direct lookup past budget threshold');
      }
    },
    kvsStore: budgetStore,
    budgetController: tightCtrl,
    nowFn: () => clock
  });
  assert.equal(budgetHub.openRequests.length, 0);
  assert.equal(budgetHub.scanMeta.budgetLimited, true);
  assert.equal(budgetHub.scanMeta.revalidationFailed, false);
  assert.equal(budgetHub.scanMeta.partial, true);
  assert.equal(budgetHub.nextCursor, null);

  // 3. Repeated identical JQL nextPageToken (or missing isLast with token) fails closed cleanly
  let tokenLoopCalls = 0;
  const loopHub = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-viewer', projectId: '10000' }),
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } } };
      },
      async searchJql() {
        tokenLoopCalls += 1;
        // Missing isLast with repeating nextPageToken must detect cycle and fail closed after 2 calls
        return { status: 200, ok: true, body: { issues: [], nextPageToken: 'stuck-token' } };
      }
    },
    kvsStore: budgetStore
  });
  assert.equal(tokenLoopCalls, 2, 'Repeated identical nextPageToken must fail closed immediately');
  assert.equal(loopHub.openRequests.length, 0);
  assert.equal(loopHub.scanMeta.revalidationFailed, true);

  // 4. Cleanup verificationFailed holds current cursor instead of skipping past unverified batch
  const holdStore = createFakeStore();
  for (let i = 1; i <= 25; i += 1) {
    await holdStore.createRequestIfAbsentOrReopen({
      issueId: String(40000 + i),
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(80000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });
  }
  const heldClean = await clearProjectRequestsService({
    req: makeProjectReq({ projectId: '10000', payload: { confirm: true, cursor: '5' } }),
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
      },
      async searchJql() {
        return { status: 500, ok: false, body: { message: 'Jira outage' } };
      }
    },
    kvsStore: holdStore
  });
  assert.equal(heldClean.verificationFailed, true);
  assert.equal(heldClean.nextCursor, '5', 'verificationFailed must hold caller cursor instead of advancing past unverified batch');
});
