import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLEANUP_SCOPE,
  COMMENT_STATE,
  ERROR_CODE,
  OVERALL_READINESS_STATUS,
  REQUEST_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import { createKvsStore, INDEX_BY_ISSUE } from '../src/remediation/kvsStore.js';
import {
  clearProjectRequestsService,
  getProjectHubDataService
} from '../src/remediation/projectHubService.js';
import {
  getLiveVerificationGuide,
  getSimulatedScenarios
} from '../src/demo/simulator.js';
import {
  buildProjectHubNotices,
  buildSafeIssueBrowseUrl,
  formatHubRequestForDisplay,
  parseClearRequestsResponse,
  parseProjectHubResponse
} from '../src/frontend/projectHubModel.js';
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
  let queryCount = 0;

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
              queryCount += 1;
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
          if (onTransact) await onTransact(ops, bucketGetter);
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
      const bucketGetter = (name) => getBucket(name);
      return builder;
    }
  };

  const store = createKvsStore({
    kvsClient: fakeClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    SortEnum: FakeSort,
    randomUuid: () => `req-${++idSeq}`,
    nowFn: () => new Date(BASE_NOW_MS + ++tsSeq * 1000).toISOString()
  });

  return { store, getQueryCount: () => queryCount };
}

function makeProjectReq({
  accountId = 'acct-user',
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

test('Inc 9: getProjectHubData enforces trusted project context, BROWSE_PROJECTS auth gate, viewer-scoped JQL revalidation, and neutral zero-leak summaries', async () => {
  const { store, getQueryCount } = createFakeStore();

  // Seed 3 OPEN requests in Project 10000:
  // - issue 10058 (visible in Project 10000 -> shown)
  // - issue 10059 (moved to Project 20000 -> filtered out)
  // - issue 47661 (hidden by Issue Security Level from caller -> filtered out)
  await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  await store.createRequestIfAbsentOrReopen({
    issueId: '10059',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.JIRA_ISSUE,
    resourceId: '99999',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  await store.createRequestIfAbsentOrReopen({
    issueId: '47661',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161538',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  // 1. Unauthorized caller lacking BROWSE_PROJECTS fails closed BEFORE any KVS query
  const queriesBefore = getQueryCount();
  await assert.rejects(
    () =>
      getProjectHubDataService({
        req: makeProjectReq({ accountId: 'acct-unauth' }),
        asUserJiraClient: {
          async getMyPermissions() {
            return {
              status: 200,
              ok: true,
              body: {
                permissions: {
                  BROWSE_PROJECTS: { havePermission: false },
                  ADMINISTER_PROJECTS: { havePermission: false }
                }
              }
            };
          }
        },
        kvsStore: store
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );
  assert.equal(getQueryCount(), queriesBefore, 'Unauthorized caller must not trigger KVS query');

  // 2. Forged payload keys rejected with 400 BAD_REQUEST
  for (const badPayload of [
    { projectId: '20000' },
    { issueId: '10058' },
    { confirm: true },
    { cursor: 12345 }
  ]) {
    await assert.rejects(
      () =>
        getProjectHubDataService({
          req: makeProjectReq({ payload: badPayload }),
          asUserJiraClient: {
            async getMyPermissions() {
              return { status: 200, ok: true, body: { permissions: { BROWSE_PROJECTS: { havePermission: true } } } };
            }
          },
          kvsStore: store
        }),
      (err) => err.httpStatus === 400 && err.code === ERROR_CODE.BAD_REQUEST
    );
  }

  // 3. Authorized standard user sees ONLY issue 10058, with neutral labels and ZERO restricted resourceId leakage
  let capturedJql = null;
  const hubRes = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-standard' }),
    asUserJiraClient: {
      async getMyPermissions() {
        return {
          status: 200,
          ok: true,
          body: {
            permissions: {
              BROWSE_PROJECTS: { havePermission: true },
              ADMINISTER_PROJECTS: { havePermission: false }
            }
          }
        };
      },
      async searchJql(payload) {
        capturedJql = payload.jql;
        // Jira asUser() returns ONLY issue 10058 in project 10000 (10059 moved, 47661 hidden by security level)
        return {
          status: 200,
          ok: true,
          body: {
            issues: [
              {
                id: '10058',
                key: 'MOBL-58',
                fields: { project: { id: '10000' } }
              }
            ]
          }
        };
      },
      async getIssueProject(issueId) {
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
                      attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537/Spec` }
                    }
                  ]
                }
              }
            }
          };
        }
        return { status: 404, ok: false, body: {} };
      }
    },
    asUserConfluenceClient: {
      async getPage(pageId) {
        return { status: 200, ok: true, body: { id: pageId, title: 'Spec' } };
      }
    },
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 5000
  });

  assert.match(capturedJql, /^id in \(\d+(?:,\d+)*\) AND project = 10000$/);
  assert.equal(hubRes.isProjectAdmin, false);
  assert.equal(hubRes.scopeNotice, 'TRACKED_REQUESTS_MANAGEMENT_VIEW');
  assert.equal(hubRes.siteBaseUrl, `https://${SITE_HOST}`);
  assert.equal(hubRes.openRequests.length, 1);
  assert.equal(hubRes.openRequests[0].issueKey, 'MOBL-58');
  assert.equal(hubRes.openRequests[0].resourceTypeLabel, 'Confluence Page');
  assert.equal('filteredOutCount' in hubRes.scanMeta, false);
  assert.equal('scannedCount' in hubRes.scanMeta, false);
  assert.equal(hubRes.scanMeta.revalidationFailed, false);
  assert.ok(hubRes.simulatedScenarios.length >= 5);
  assert.ok(hubRes.liveGuide.steps.length >= 4);

  // Zero leakage of raw resourceId 4161537, 99999, 4161538, or hidden issue IDs in openRequests
  const openJson = JSON.stringify(hubRes.openRequests);
  assert.doesNotMatch(openJson, /4161537|4161538|99999|10059|47661/);

  // 4. Fail-closed on search/jql 500 error: returns 0 openRequests and explicit revalidationFailed=true
  const failRes = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-standard' }),
    asUserJiraClient: {
      async getMyPermissions() {
        return {
          status: 200,
          ok: true,
          body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } }
        };
      },
      async searchJql() {
        return { status: 500, ok: false, body: { message: 'Jira error' } };
      }
    },
    kvsStore: store
  });
  assert.equal(failRes.openRequests.length, 0);
  assert.equal(failRes.scanMeta.revalidationFailed, true);
  assert.equal(failRes.scanMeta.partial, true);
});

test('Inc 9: getProjectHubData performs lossless cursor pagination across 25 OPEN records without dropping items', async () => {
  const { store } = createFakeStore();
  const seededIds = [];
  for (let i = 1; i <= 25; i += 1) {
    const issueId = String(20000 + i);
    seededIds.push(issueId);
    await store.createRequestIfAbsentOrReopen({
      issueId,
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(50000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });
  }

  const client = {
    async getMyPermissions() {
      return {
        status: 200,
        ok: true,
        body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: true } } }
      };
    },
    async searchJql(payload) {
      const m = payload.jql.match(/id in \(([^)]+)\)/);
      const ids = m ? m[1].split(',') : [];
      return {
        status: 200,
        ok: true,
        body: {
          issues: ids.map((id) => ({
            id,
            key: `MOBL-${id}`,
            fields: { project: { id: '10000' } }
          }))
        }
      };
    },
    async getIssueProject(issueId) {
      const idx = Number(issueId) - 20000;
      return {
        status: 200,
        ok: true,
        body: {
          id: issueId,
          key: `MOBL-${issueId}`,
          fields: {
            project: { id: '10000' },
            issuelinks: [],
            description: {
              type: 'doc',
              content: [
                {
                  type: 'inlineCard',
                  attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/${50000 + idx}/Doc` }
                }
              ]
            }
          }
        }
      };
    }
  };
  const confClient = {
    async getPage(pageId) {
      return { status: 200, ok: true, body: { id: pageId, title: `Doc ${pageId}` } };
    }
  };

  const page1 = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-admin' }),
    asUserJiraClient: client,
    asUserConfluenceClient: confClient,
    kvsStore: store
  });
  assert.equal(page1.openRequests.length, 20);
  assert.equal(page1.hasMore, true);
  assert.ok(page1.nextCursor);

  const page2 = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-admin', payload: { cursor: page1.nextCursor } }),
    asUserJiraClient: client,
    asUserConfluenceClient: confClient,
    kvsStore: store
  });
  assert.equal(page2.openRequests.length, 5);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);

  const allReqIds = new Set([
    ...page1.openRequests.map((r) => r.requestId),
    ...page2.openRequests.map((r) => r.requestId)
  ]);
  assert.equal(allReqIds.size, 25, 'Cursor pagination must return all 25 OPEN requests with zero drops or duplicates');
});

test('Inc 9: clearProjectRequests enforces ADMINISTER_PROJECTS 403, confirm=true, moved-issue migration, hidden-issue safety (never treats hidden as deleted), CAS conflicts, and zero comment DELETEs', async () => {
  let deleteCommentCalled = false;
  let forceConflictOnce = true;

  const { store } = createFakeStore({
    onTransact: async (ops, getBucket) => {
      // Simulate a concurrent version bump on issue 10062 to verify conflictCount handling
      if (forceConflictOnce && ops.some((o) => o.type === 'delete')) {
        const bucket = getBucket('access-request');
        const targetOp = ops.find((o) => bucket.get(o.key)?.issueId === '10062');
        if (targetOp) {
          forceConflictOnce = false;
          const cur = bucket.get(targetOp.key);
          bucket.set(targetOp.key, { ...cur, version: cur.version + 1 });
        }
      }
    }
  });

  // Seed 4 records in Project 10000:
  // - 10058: confirmed in Project 10000 -> deleted
  // - 10059: confirmed moved to Project 20000 -> migrated (NOT deleted!)
  // - 47661: hidden from BOTH asUser() and asApp() (security-restricted or deleted) -> SKIPPED conservatively!
  // - 10062: confirmed in Project 10000 -> CAS conflict on delete -> counted in conflictCount
  const rSame = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const rMoved = await store.createRequestIfAbsentOrReopen({
    issueId: '10059',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161538',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const rHidden = await store.createRequestIfAbsentOrReopen({
    issueId: '47661',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.JIRA_ISSUE,
    resourceId: '47662',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const rConflict = await store.createRequestIfAbsentOrReopen({
    issueId: '10062',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161539',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  // 1. Non-admin caller (Gate S2 automated check) -> 403 FORBIDDEN, zero searchJql/KVS mutations
  let searchCalledForNonAdmin = false;
  await assert.rejects(
    () =>
      clearProjectRequestsService({
        req: makeProjectReq({ accountId: 'acct-non-admin', payload: { confirm: true } }),
        asUserJiraClient: {
          async getMyPermissions() {
            return {
              status: 200,
              ok: true,
              body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } }
            };
          },
          async searchJql() {
            searchCalledForNonAdmin = true;
            return { status: 200, ok: true, body: { issues: [] } };
          }
        },
        kvsStore: store
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );
  assert.equal(searchCalledForNonAdmin, false, 'Non-admin cleanup MUST abort before any searchJql/KVS call');

  // 2. Missing / non-true confirm -> 400 BAD_REQUEST
  for (const badPayload of [{}, { confirm: false }, { confirm: 'true' }, { confirm: true, projectId: '20000' }]) {
    await assert.rejects(
      () =>
        clearProjectRequestsService({
          req: makeProjectReq({ accountId: 'acct-admin', payload: badPayload }),
          asUserJiraClient: {
            async getMyPermissions() {
              return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
            }
          },
          asAppJiraClient: {},
          kvsStore: store
        }),
      (err) => err.httpStatus === 400 && err.code === ERROR_CODE.BAD_REQUEST
    );
  }

  // 3. Authorized Project Admin executes KVS-only cleanup
  const cleanupRes = await clearProjectRequestsService({
    req: makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } }),
    asUserJiraClient: {
      async getMyPermissions() {
        return {
          status: 200,
          ok: true,
          body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } }
        };
      },
      async searchJql() {
        // Admin sees 10058, 10059 (moved to 20000, authorized viewer), and 10062 in candidate discovery; 47661 hidden
        return {
          status: 200,
          ok: true,
          body: {
            issues: [
              { id: '10058', fields: { project: { id: '10000' } } },
              { id: '10059', fields: { project: { id: '20000' } } },
              { id: '10062', fields: { project: { id: '10000' } } }
            ]
          }
        };
      },
      async getIssueProject(issueId) {
        if (issueId === '10058') return { status: 200, ok: true, body: { id: '10058', fields: { project: { id: '10000' } } } };
        if (issueId === '10059') return { status: 200, ok: true, body: { id: '10059', fields: { project: { id: '20000' } } } };
        if (issueId === '10062') return { status: 200, ok: true, body: { id: '10062', fields: { project: { id: '10000' } } } };
        return { status: 403, ok: false, body: {} };
      },
      async deleteComment() {
        deleteCommentCalled = true;
      }
    },
    kvsStore: store
  });

  assert.equal(deleteCommentCalled, false, 'Cleanup MUST NEVER delete Jira comments');
  assert.equal(cleanupRes.cleanupScope, CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED);
  assert.equal(cleanupRes.deletedCount, 1);
  assert.equal(cleanupRes.migratedMovedCount, 1);
  assert.equal('skippedUnverifiedCount' in cleanupRes, false);
  assert.equal(cleanupRes.verificationFailed, false);
  assert.equal(cleanupRes.conflictCount, 1);

  // Verify KVS end state
  assert.equal(await store.getRequestBySlot(rSame.slotKey), undefined, 'Confirmed current-project record deleted');
  const movedAfter = await store.getRequestBySlot(rMoved.slotKey);
  assert.equal(movedAfter.projectId, '20000', 'Moved issue record migrated to Project 20000, NOT deleted');
  const hiddenAfter = await store.getRequestBySlot(rHidden.slotKey);
  assert.ok(hiddenAfter, 'Hidden/unverified issue record MUST NOT be deleted as assumed deleted');
  assert.equal(hiddenAfter.projectId, '10000');
  assert.ok(await store.getRequestBySlot(rConflict.slotKey), 'CAS-conflicted record preserved cleanly');
});

test('Inc 9: simulator cleanly separates Simulated Preview from live data and UI view-model fails closed', () => {
  const scenarios = getSimulatedScenarios();
  assert.equal(scenarios.length, 5);
  for (const sc of scenarios) {
    assert.equal(sc.isSimulated, true);
    assert.equal(sc.dataOrigin, 'SIMULATED_PREVIEW');
    assert.ok(Object.values(OVERALL_READINESS_STATUS).includes(sc.overallStatus));
    assert.ok(sc.title && sc.summary);
  }
  const guide = getLiveVerificationGuide();
  assert.equal(guide.isGuide, true);
  assert.ok(guide.steps.length >= 4);

  // Safe Jira issue browse URL builder rejects unsafe hosts/keys
  assert.equal(
    buildSafeIssueBrowseUrl(`https://${SITE_HOST}`, 'MOBL-58'),
    `https://${SITE_HOST}/browse/MOBL-58`
  );
  assert.equal(buildSafeIssueBrowseUrl('http://insecure.atlassian.net', 'MOBL-58'), null);
  assert.equal(buildSafeIssueBrowseUrl(`https://${SITE_HOST}`, '../evil'), null);
  assert.equal(buildSafeIssueBrowseUrl('javascript:alert(1)', 'MOBL-58'), null);
  assert.equal(buildSafeIssueBrowseUrl('not-a-url', 'MOBL-58'), null);

  // parseProjectHubResponse fails closed on malformed/incomplete/error payloads
  assert.equal(parseProjectHubResponse(null).kind, 'ERROR');
  assert.equal(parseProjectHubResponse({ isProjectAdmin: true }).kind, 'ERROR');
  assert.equal(
    parseProjectHubResponse({ ok: false, error: { httpStatus: 403, code: ERROR_CODE.FORBIDDEN, message: 'Denied' } }).kind,
    'ERROR'
  );
  const loaded = parseProjectHubResponse({
    isProjectAdmin: false,
    projectId: '10000',
    projectKey: 'MOBL',
    scopeNotice: 'TRACKED_REQUESTS_MANAGEMENT_VIEW',
    siteBaseUrl: `https://${SITE_HOST}`,
    openRequests: [],
    nextCursor: '20',
    hasMore: true,
    scanMeta: {
      revalidationFailed: true,
      budgetLimited: true,
      partial: true
    },
    simulatedScenarios: scenarios,
    liveGuide: guide
  });
  assert.equal(loaded.kind, 'LOADED');

  const notices = buildProjectHubNotices(loaded.data);
  const noticeKeys = notices.map((n) => n.key);
  assert.ok(noticeKeys.includes('revalidation_failed'));
  assert.ok(noticeKeys.includes('budget_limited'));
  assert.equal(noticeKeys.includes('filtered_records'), false);
  assert.ok(noticeKeys.includes('more_pages'));

  const formattedRow = formatHubRequestForDisplay(
    {
      requestId: 'req-1',
      issueKey: 'MOBL-58',
      resourceTypeLabel: 'Confluence Page',
      status: REQUEST_STATUS.OPEN,
      commentState: COMMENT_STATE.POSTED,
      createdAt: '2026-12-19T09:00:00.000Z',
      updatedAt: '2026-12-19T09:05:00.000Z'
    },
    `https://${SITE_HOST}`
  );
  assert.equal(formattedRow.safeIssueHref, `https://${SITE_HOST}/browse/MOBL-58`);
  assert.equal(formattedRow.statusDisplay.label, 'Open Request');

  const clearOk = parseClearRequestsResponse({
    deletedCount: 2,
    migratedMovedCount: 1,
    conflictCount: 1,
    verificationFailed: false,
    hasMore: true,
    nextCursor: '20',
    cleanupScope: CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED
  });
  assert.equal(clearOk.kind, 'OK');
  assert.equal(clearOk.appearance, 'warning');
  assert.match(clearOk.message, /Jira comments were preserved/i);
  assert.match(clearOk.message, /Additional records remain/i);

  assert.equal(parseClearRequestsResponse(null).kind, 'ERROR');
  assert.equal(parseClearRequestsResponse({ cleanupScope: 'WRONG' }).kind, 'ERROR');

  const clear403 = parseClearRequestsResponse({
    ok: false,
    error: { httpStatus: 403, code: ERROR_CODE.FORBIDDEN, message: 'Admin required.' }
  });
  assert.equal(clear403.kind, 'ERROR');
  assert.equal(clear403.appearance, 'error');
});

test('Inc 9: createResolverHandlers wires getProjectHubData and clearProjectRequests with budget bounds and safe error normalization', async () => {
  const { store } = createFakeStore();
  await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  const fakeApi = {
    asUser: () => ({
      async requestJira(url, opts = {}) {
        const s = String(url);
        if (s.includes('/mypermissions')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify({
                permissions: {
                  BROWSE_PROJECTS: { havePermission: true },
                  ADMINISTER_PROJECTS: { havePermission: false }
                }
              })
          };
        }
        if (opts.method === 'POST' && s.includes('/search/jql')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify({
                issues: [{ id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } }]
              })
          };
        }
        if (s.includes('/rest/api/3/issue/10058?fields=project')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify({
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
                        attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537/Spec` }
                      }
                    ]
                  }
                }
              })
          };
        }
        return { status: 404, ok: false, text: async () => '{}' };
      },
      async requestConfluence(url) {
        if (String(url).includes('/wiki/api/v2/pages/4161537')) {
          return {
            status: 200,
            ok: true,
            text: async () => JSON.stringify({ id: '4161537', title: 'Spec' })
          };
        }
        return { status: 404, ok: false, text: async () => '{}' };
      }
    }),
    asApp: () => ({
      async requestJira() {
        return { status: 200, ok: true, text: async () => JSON.stringify({ issues: [] }) };
      }
    })
  };

  const handlers = createResolverHandlers({
    apiClient: fakeApi,
    routeTag: (s, ...v) => s.reduce((a, x, i) => a + x + (v[i] ?? ''), ''),
    kvsStore: store,
    log: { info() {}, warn() {}, error() {} },
    nowFn: () => BASE_NOW_MS
  });

  const hub = await handlers.getProjectHubData(makeProjectReq({ accountId: 'acct-user' }));
  assert.equal(hub.openRequests.length, 1);
  assert.equal(hub.openRequests[0].issueKey, 'MOBL-58');
  assert.equal(hub.isProjectAdmin, false);

  // Non-admin clearProjectRequests returns normalized 403 error
  const denied = await handlers.clearProjectRequests(
    makeProjectReq({ accountId: 'acct-user', payload: { confirm: true } })
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.error.httpStatus, 403);
  assert.equal(denied.error.code, ERROR_CODE.FORBIDDEN);

  // Tight budget stops cleanup batch cleanly without throwing
  let clock = BASE_NOW_MS;
  const tightCtrl = createBudgetController({
    startedAt: clock,
    softDeadlineMs: 1000,
    nowFn: () => clock
  });
  const budgetRes = await clearProjectRequestsService({
    req: makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } }),
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
      },
      async searchJql() {
        clock += 500; // leaves 500ms < MIN_RECONCILE_REMAINING_MS
        return { status: 200, ok: true, body: { issues: [{ id: '10058', fields: { project: { id: '10000' } } }] } };
      }
    },
    asAppJiraClient: {},
    kvsStore: store,
    budgetController: tightCtrl,
    nowFn: () => clock
  });
  assert.equal(budgetRes.budgetLimited, true);
  assert.equal(budgetRes.deletedCount, 0);
  assert.equal(budgetRes.cleanupScope, CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED);
});

test('Inc 9 Review Hardening (MEDIUM-1 ABA, MEDIUM-2 hidden same-project & transient asUser, Code MEDIUM-2 JQL nextPageToken, Code MEDIUM-3 scan=0 abort, LOW-1 fields lock)', async () => {
  // 1. MEDIUM-1: ABA version-reuse race MUST NOT delete a freshly recreated cross-project record at version=1
  let abaTriggered = false;
  const { store: abaStore } = createFakeStore({
    onTransact: async (ops, getBucket) => {
      if (!abaTriggered && ops.some((o) => o.type === 'delete')) {
        abaTriggered = true;
        const bucket = getBucket('access-request');
        const target = ops[0];
        const orig = bucket.get(target.key);
        // Simulate delete + issue moved to Project 20000 + fresh request recreated at version=1 with new requestId
        bucket.set(target.key, {
          ...orig,
          requestId: 'req-fresh-project-b',
          projectId: '20000',
          version: 1
        });
      }
    }
  });
  const seededAba = await abaStore.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const abaRes = await clearProjectRequestsService({
    req: makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } }),
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
      },
      async searchJql() {
        return { status: 200, ok: true, body: { issues: [{ id: '10058', fields: { project: { id: '10000' } } }] } };
      },
      async getIssueProject(issueId) {
        return { status: 200, ok: true, body: { id: issueId, fields: { project: { id: '10000' } } } };
      }
    },
    kvsStore: abaStore
  });
  assert.equal(abaRes.deletedCount, 0);
  assert.equal(abaRes.conflictCount, 1);
  const survived = await abaStore.getRequestBySlot(seededAba.slotKey);
  assert.equal(survived.requestId, 'req-fresh-project-b', 'ABA race MUST NOT delete recreated Project B record');
  assert.equal(survived.projectId, '20000');

  // 2. Hidden same-project issue (omitted by asUser()) is conservatively deferred, never deleted
  const { store: hiddenStore } = createFakeStore();
  const secHidden = await hiddenStore.createRequestIfAbsentOrReopen({
    issueId: '47661',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const hiddenClean = await clearProjectRequestsService({
    req: makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } }),
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
      },
      async searchJql() {
        return { status: 200, ok: true, body: { issues: [] } };
      }
    },
    kvsStore: hiddenStore
  });
  assert.equal(hiddenClean.deletedCount, 0);
  assert.equal('skippedUnverifiedCount' in hiddenClean, false);
  assert.equal(hiddenClean.verificationFailed, false);
  assert.ok(await hiddenStore.getRequestBySlot(secHidden.slotKey), 'Security-hidden same-project record must be skipped');

  // 3. Transient asUser() searchJql 500 error fails closed with verificationFailed=true and 0 deletes
  const errClean = await clearProjectRequestsService({
    req: makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } }),
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
      },
      async searchJql() {
        return { status: 500, ok: false, body: { message: 'Transient error' } };
      }
    },
    kvsStore: hiddenStore
  });
  assert.equal(errClean.deletedCount, 0);
  assert.equal(errClean.verificationFailed, true);

  // 4. Code MEDIUM-2: Multi-page POST /rest/api/3/search/jql (isLast=false + nextPageToken)
  const { store: jqlStore } = createFakeStore();
  await jqlStore.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  await jqlStore.createRequestIfAbsentOrReopen({
    issueId: '10059',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161538',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  let jqlPages = 0;
  const pagedHub = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-user' }),
    asUserJiraClient: {
      async getMyPermissions() {
        return {
          status: 200,
          ok: true,
          body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } }
        };
      },
      async searchJql(payload) {
        jqlPages += 1;
        if (!payload.nextPageToken) {
          return {
            status: 200,
            ok: true,
            body: {
              issues: [{ id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } }],
              isLast: false,
              nextPageToken: 'tok-2'
            }
          };
        }
        return {
          status: 200,
          ok: true,
          body: {
            issues: [{ id: '10059', key: 'MOBL-59', fields: { project: { id: '10000' } } }],
            isLast: true
          }
        };
      },
      async getIssueProject(issueId) {
        const pageId = issueId === '10058' ? '4161537' : '4161538';
        return {
          status: 200,
          ok: true,
          body: {
            id: issueId,
            key: `MOBL-${issueId.slice(-2)}`,
            fields: {
              project: { id: '10000' },
              issuelinks: [],
              description: {
                type: 'doc',
                content: [
                  {
                    type: 'inlineCard',
                    attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/${pageId}/Doc` }
                  }
                ]
              }
            }
          }
        };
      }
    },
    asUserConfluenceClient: {
      async getPage(pageId) {
        return { status: 200, ok: true, body: { id: pageId, title: 'Doc' } };
      }
    },
    kvsStore: jqlStore
  });
  assert.equal(jqlPages, 2, 'Must follow Jira search/jql nextPageToken');
  assert.equal(pagedHub.openRequests.length, 2);

  // 5. Code MEDIUM-3: scan === 0 budget abort MUST NOT echo caller input cursor as nextCursor
  let hubClock = BASE_NOW_MS;
  const tightHubCtrl = createBudgetController({
    startedAt: hubClock,
    softDeadlineMs: 2000,
    nowFn: () => hubClock
  });
  const abortHub = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-user', payload: { cursor: '20' } }),
    asUserJiraClient: {
      async getMyPermissions() {
        hubClock += 1000; // leaves 1000ms <= 1500ms MIN_RECONCILE_REMAINING_MS before scan 0
        return {
          status: 200,
          ok: true,
          body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } }
        };
      }
    },
    kvsStore: jqlStore,
    budgetController: tightHubCtrl,
    nowFn: () => hubClock
  });
  assert.equal(abortHub.scanMeta.budgetLimited, true);
  assert.equal(abortHub.hasMore, false);
  assert.equal(abortHub.nextCursor, null, 'scan === 0 budget abort must NOT echo input cursor');

  // 6. Resolver integration: getServerInfo fallback + authorized admin clearProjectRequests with direct ?fields=project lookup (zero asApp calls)
  let asAppCalledInCleanup = false;
  const adminHandlers = createResolverHandlers({
    apiClient: {
      asUser: () => ({
        async requestJira(url, opts = {}) {
          const s = String(url);
          if (s.includes('/mypermissions')) {
            return {
              status: 200,
              ok: true,
              text: async () =>
                JSON.stringify({
                  permissions: {
                    BROWSE_PROJECTS: { havePermission: true },
                    ADMINISTER_PROJECTS: { havePermission: true }
                  }
                })
            };
          }
          if (s.includes('/serverInfo')) {
            return {
              status: 200,
              ok: true,
              text: async () => JSON.stringify({ baseUrl: `https://${SITE_HOST}` })
            };
          }
          if (opts.method === 'POST' && s.includes('/search/jql')) {
            return {
              status: 200,
              ok: true,
              text: async () =>
                JSON.stringify({
                  issues: [
                    { id: '10058', fields: { project: { id: '10000' } } },
                    { id: '10059', fields: { project: { id: '20000' } } }
                  ]
                })
            };
          }
          if (s.includes('/rest/api/3/issue/10058?fields=project')) {
            return {
              status: 200,
              ok: true,
              text: async () =>
                JSON.stringify({ id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } })
            };
          }
          if (s.includes('/rest/api/3/issue/10059?fields=project')) {
            return {
              status: 200,
              ok: true,
              text: async () =>
                JSON.stringify({ id: '10059', key: 'OTHER-59', fields: { project: { id: '20000' } } })
            };
          }
          return { status: 404, ok: false, text: async () => '{}' };
        }
      }),
      asApp: () => ({
        async requestJira() {
          asAppCalledInCleanup = true;
          return { status: 200, ok: true, text: async () => JSON.stringify({ issues: [] }) };
        }
      })
    },
    routeTag: (s, ...v) => s.reduce((a, x, i) => a + x + (v[i] ?? ''), ''),
    kvsStore: jqlStore,
    log: { info() {}, warn() {}, error() {} },
    nowFn: () => BASE_NOW_MS
  });

  // getProjectHubData without context.siteUrl resolves siteBaseUrl via serverInfo fallback
  const noSiteReq = {
    context: { accountId: 'acct-admin', cloudId: 'cloud-1', extension: { project: { id: '10000', key: 'MOBL' } } },
    payload: {}
  };
  const fallbackHub = await adminHandlers.getProjectHubData(noSiteReq);
  assert.equal(fallbackHub.siteBaseUrl, `https://${SITE_HOST}`);

  // Authorized admin cleanup succeeds, deletes 10058, migrates 10059, and makes ZERO asApp calls
  const adminClean = await adminHandlers.clearProjectRequests(
    makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } })
  );
  assert.equal(adminClean.deletedCount, 1);
  assert.equal(adminClean.migratedMovedCount, 1);
  assert.equal(asAppCalledInCleanup, false);

  // Empty batch cleanup returns zero counts cleanly
  const emptyClean = await adminHandlers.clearProjectRequests(
    makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } })
  );
  assert.equal(emptyClean.deletedCount, 0);
  assert.equal(emptyClean.migratedMovedCount, 0);
});
