import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLEANUP_SCOPE,
  COMMENT_STATE,
  ERROR_CODE,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  REDACTED_LABELS,
  REQUEST_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import { createKvsStore, INDEX_BY_ISSUE } from '../src/remediation/kvsStore.js';
import { createResolverHandlers } from '../src/resolvers/index.js';
import { ALLOWED_LOG_KEYS, createLogger } from '../src/security/logger.js';

const SITE_HOST = 'e2e-synthetic.atlassian.net';
const BASE_NOW_MS = 1_766_200_000_000;
const RESTRICTED_PAGE_ID = '4161537';
const RESTRICTED_PAGE_TITLE = 'Executive Launch Secrets';
const RESTRICTED_COMMENT_ID = '9001';
const SECRET_PAGE_URL = `https://${SITE_HOST}/wiki/spaces/SEC/pages/${RESTRICTED_PAGE_ID}/Executive-Launch-Secrets`;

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

function createFakeKvsStore() {
  const entities = new Map();
  let secretValue = undefined;
  let idSeq = 0;
  let tsSeq = 0;

  const getBucket = (name) => {
    if (!entities.has(name)) entities.set(name, new Map());
    return entities.get(name);
  };

  const client = {
    async getSecret() {
      return secretValue;
    },
    async setSecret(_k, v) {
      secretValue = v;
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
              const field = indexName === INDEX_BY_ISSUE ? 'issueId' : 'projectId';
              const filtered = all.filter((e) => e.value[field] === partition[0]);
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
        check(key, cfg) {
          ops.push({ type: 'check', key, cfg });
          return builder;
        },
        set(key, value, cfg) {
          ops.push({ type: 'set', key, value: structuredClone(value), cfg });
          return builder;
        },
        delete(key, cfg) {
          ops.push({ type: 'delete', key, cfg });
          return builder;
        },
        async execute() {
          for (const op of ops) {
            const bucket = getBucket(op.cfg.entityName);
            const current = bucket.get(op.key);
            if (!evaluateFilter(current, op.cfg.conditions)) {
              const err = new Error('CONDITIONAL_CHECK_FAILED');
              err.code = 'CONDITIONAL_CHECK_FAILED';
              throw err;
            }
          }
          for (const op of ops) {
            if (op.type === 'check') continue;
            const bucket = getBucket(op.cfg.entityName);
            if (op.type === 'set') bucket.set(op.key, op.value);
            else bucket.delete(op.key);
          }
        }
      };
      return builder;
    }
  };

  return {
    getRawRecords: () => [...getBucket('access-request').values()].map((r) => structuredClone(r)),
    store: createKvsStore({
      kvsClient: client,
      FilterClass: FakeFilter,
      FilterConditionsObj: FakeFilterConditions,
      SortEnum: FakeSort,
      randomUuid: () => `req-e2e-${++idSeq}`,
      nowFn: () => new Date(BASE_NOW_MS + ++tsSeq * 1000).toISOString()
    })
  };
}

function makeJsonRes(body, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body)
  };
}

function assertCleanLogs(logLines, forbiddenFragments = []) {
  assert.ok(logLines.length > 0, 'Expected structured logs to be emitted');
  for (const line of logLines) {
    const parsed = JSON.parse(line);
    for (const key of Object.keys(parsed)) {
      assert.ok(ALLOWED_LOG_KEYS.has(key), `Unexpected log key: ${key}`);
    }
    assert.doesNotMatch(
      line,
      /https?:\/\/|atlassian\.net|Executive Launch|Executive-Launch|scannedCount|filteredOutCount|skippedUnverifiedCount|acct-/i,
      `Log leaked sensitive content: ${line}`
    );
    for (const frag of forbiddenFragments) {
      assert.ok(!line.includes(frag), `Log leaked forbidden fragment "${frag}"`);
    }
  }
}

const routeTag = (strings, ...values) =>
  strings.reduce((acc, s, i) => acc + s + (values[i] ?? ''), '');

test('Inc 10 E2E: full Jira + Confluence lifecycle across all 5 resolvers (detect -> request -> non-admin fail-closed & 403 -> grant -> re-verify -> hub -> cleanup)', async () => {
  const { store, getRawRecords } = createFakeKvsStore();
  const logLines = [];
  const log = createLogger({ sink: { info: (l) => logLines.push(l), warn: (l) => logLines.push(l), error: (l) => logLines.push(l) } });

  const state = {
    currentCaller: 'acct-admin-assignor',
    assigneeId: 'acct-assignee',
    assigneeHasPageAccess: false,
    nonAdminCanReadPage: false,
    nonAdminCanBrowseIssue: true,
    comments: [],
    asAppCalls: []
  };

  const apiClient = {
    asUser: () => ({
      async requestJira(url, opts = {}) {
        const s = String(url);
        const caller = state.currentCaller;
        const isAdmin = caller === 'acct-admin-assignor';

        if (s.includes('/mypermissions')) {
          return makeJsonRes({
            permissions: {
              BROWSE_PROJECTS: { havePermission: true },
              ADMINISTER_PROJECTS: { havePermission: isAdmin }
            }
          });
        }
        if (s.includes('/serverInfo')) {
          return makeJsonRes({ baseUrl: `https://${SITE_HOST}` });
        }
        if (s.includes('/remotelink')) {
          return makeJsonRes([
            {
              globalId: `appId=abc&pageId=${RESTRICTED_PAGE_ID}`,
              object: { url: SECRET_PAGE_URL, title: RESTRICTED_PAGE_TITLE }
            }
          ]);
        }
        if (s.includes('/comment') && opts.method === 'POST') {
          const parsed = JSON.parse(opts.body);
          state.comments.push(parsed.body);
          return makeJsonRes({ id: `c-${state.comments.length}` }, 201);
        }
        if (s.includes('/comment')) {
          return makeJsonRes({ comments: [], total: 0, startAt: 0, maxResults: 50 });
        }
        if (opts.method === 'POST' && s.includes('/search/jql')) {
          if (!isAdmin && !state.nonAdminCanBrowseIssue) {
            return makeJsonRes({ issues: [], isLast: true });
          }
          return makeJsonRes({
            issues: [{ id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } }],
            isLast: true
          });
        }
        if (s.includes('/rest/api/3/issue/10058?fields=project')) {
          if (!isAdmin && !state.nonAdminCanBrowseIssue) {
            return makeJsonRes({ errorMessages: ['Forbidden'] }, 403);
          }
          return makeJsonRes({ id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } });
        }
        if (s.includes('/rest/api/3/issue/10058')) {
          if (!isAdmin && !state.nonAdminCanBrowseIssue) {
            return makeJsonRes({ errorMessages: ['Forbidden'] }, 403);
          }
          return makeJsonRes({
            id: '10058',
            key: 'MOBL-58',
            fields: {
              summary: 'Synthetic Handoff Issue',
              description: null,
              issuelinks: [],
              assignee: { accountId: state.assigneeId, displayName: 'Assignee' },
              reporter: { accountId: 'acct-admin-assignor', displayName: 'Assignor' },
              project: { id: '10000', key: 'MOBL' },
              security: null
            }
          });
        }
        return makeJsonRes({}, 404);
      },
      async requestConfluence(url) {
        const s = String(url);
        if (s.includes(`/wiki/api/v2/pages/${RESTRICTED_PAGE_ID}`)) {
          if (state.currentCaller === 'acct-non-admin' && !state.nonAdminCanReadPage) {
            return makeJsonRes({ message: 'Forbidden' }, 403);
          }
          return makeJsonRes({
            id: RESTRICTED_PAGE_ID,
            title: RESTRICTED_PAGE_TITLE,
            spaceId: 'space-1',
            ownerId: 'acct-page-owner'
          });
        }
        if (s.includes('/spaces/space-1/permissions')) {
          return makeJsonRes({ results: [] });
        }
        return makeJsonRes({}, 404);
      }
    }),
    asApp: () => ({
      async requestJira(url, opts = {}) {
        state.asAppCalls.push({ product: 'jira', url: String(url) });
        if (String(url).includes('/permissions/check')) {
          const parsed = JSON.parse(opts.body);
          const ids = parsed.projectPermissions?.[0]?.issues || [];
          return makeJsonRes({
            projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: ids }]
          });
        }
        if (String(url).includes('/rest/api/3/user/bulk')) {
          const parsedUrl = new URL(`https://${SITE_HOST}${String(url)}`);
          const ids = parsedUrl.searchParams.getAll('accountId');
          return makeJsonRes({
            values: ids.map((id) => ({ accountId: id, active: true }))
          });
        }
        throw new Error(`Unexpected asApp Jira call: ${String(url)}`);
      },
      async requestConfluence(url) {
        state.asAppCalls.push({ product: 'confluence', url: String(url) });
        if (String(url).includes('/permission/check')) {
          // Simulates decoupled ADR-002 check on human-only restricted page 4161537
          return makeJsonRes({
            hasPermission: state.assigneeHasPageAccess,
            errors: state.assigneeHasPageAccess
              ? []
              : [{ message: { key: 'content.permission.check.user.no.content.permission' } }]
          });
        }
        throw new Error(`Unexpected asApp Confluence call: ${String(url)}`);
      }
    })
  };

  const handlers = createResolverHandlers({
    apiClient,
    routeTag,
    kvsStore: store,
    log,
    nowFn: () => BASE_NOW_MS
  });

  const issueReq = (accountId, payload = {}) => ({
    context: {
      accountId,
      siteUrl: `https://${SITE_HOST}`,
      extension: { issue: { id: '10058', key: 'MOBL-58' }, project: { id: '10000', key: 'MOBL' } }
    },
    payload
  });
  const projectReq = (accountId, payload = {}) => ({
    context: {
      accountId,
      siteUrl: `https://${SITE_HOST}`,
      extension: { project: { id: '10000', key: 'MOBL' } }
    },
    payload
  });

  // 1. Assignor detects human-only restricted page 4161537 -> ACTION_REQUIRED with opaque actionRef
  state.currentCaller = 'acct-admin-assignor';
  const eval1 = await handlers.evaluateIssueReadiness(issueReq('acct-admin-assignor'));
  assert.equal(eval1.overallStatus, OVERALL_READINESS_STATUS.ACTION_REQUIRED);
  assert.equal(eval1.items[0].status, ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED);
  assert.ok(eval1.items[0].actionRef);

  // 2. Assignor submits access request with neutral Jira comment
  const created = await handlers.createAccessRequest(
    issueReq('acct-admin-assignor', { actionRef: eval1.items[0].actionRef, postComment: true })
  );
  assert.equal(created.created, true);
  assert.equal(created.commentState, COMMENT_STATE.POSTED);
  assert.equal(state.comments.length, 1);
  const commentText = JSON.stringify(state.comments[0]);
  assert.doesNotMatch(commentText, /Executive Launch|4161537|wiki\/spaces/i);

  // Verify KVS stores zero sensitive metadata
  const rawKvs = JSON.stringify(getRawRecords());
  assert.doesNotMatch(rawKvs, /Executive Launch|wiki\/spaces|space-1|9001/i);

  // 3. Admin Project Hub shows neutral row with zero raw page ID / title / hidden counts
  const adminHub = await handlers.getProjectHubData(projectReq('acct-admin-assignor'));
  assert.equal(adminHub.openRequests.length, 1);
  assert.equal(adminHub.openRequests[0].issueKey, 'MOBL-58');
  assert.equal(adminHub.openRequests[0].resourceTypeLabel, 'Confluence Page');
  assert.doesNotMatch(JSON.stringify(adminHub.openRequests), /Executive Launch|4161537/);
  assert.equal('scannedCount' in adminHub.scanMeta, false);
  assert.equal('filteredOutCount' in adminHub.scanMeta, false);

  // 4. Non-admin viewer lacking page read access -> UNVERIFIABLE_VIEWER_RESTRICTED, 0 asApp calls, redacted, canCancel=false
  state.currentCaller = 'acct-non-admin';
  const asAppCountBefore = state.asAppCalls.length;
  const nonAdminEval = await handlers.evaluateIssueReadiness(issueReq('acct-non-admin'));
  assert.equal(nonAdminEval.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal(nonAdminEval.items[0].status, ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED);
  assert.equal(nonAdminEval.items[0].redacted, true);
  assert.equal(nonAdminEval.items[0].displayTitle, REDACTED_LABELS.CONFLUENCE_PAGE);
  assert.equal(nonAdminEval.items[0].canonicalUrl, null);
  // AUD-006: Unauthorized non-admin viewer lacking page read access MUST NOT receive hidden request metadata
  assert.equal(nonAdminEval.openRequests.length, 0);
  assert.equal(nonAdminEval.requestReconciliation.scannedCount, 0);
  assert.equal(
    state.asAppCalls.slice(asAppCountBefore).filter((c) => c.product === 'confluence').length,
    0,
    'Non-admin lacking page access must trigger 0 asApp Confluence calls'
  );

  // 5. Non-admin Project Hub when issue is hidden by Issue Security Level -> empty & zero count disclosure
  state.nonAdminCanBrowseIssue = false;
  const hiddenHub = await handlers.getProjectHubData(projectReq('acct-non-admin'));
  assert.deepEqual(hiddenHub.openRequests, []);
  assert.equal('scannedCount' in hiddenHub.scanMeta, false);
  assert.equal('filteredOutCount' in hiddenHub.scanMeta, false);

  // 6. Non-admin clearProjectRequests -> normalized 403 FORBIDDEN, 0 KVS deletes, 0 asApp calls
  const asAppBeforeDenied = state.asAppCalls.length;
  const denied = await handlers.clearProjectRequests(projectReq('acct-non-admin', { confirm: true }));
  assert.equal(denied.ok, false);
  assert.equal(denied.error.httpStatus, 403);
  assert.equal(denied.error.code, ERROR_CODE.FORBIDDEN);
  assert.equal(getRawRecords().length, 1);
  assert.equal(state.asAppCalls.length, asAppBeforeDenied);

  // 7. Manual grant -> Assignor re-verifies -> REVERIFIED_RESOLVED + READY
  state.currentCaller = 'acct-admin-assignor';
  state.assigneeHasPageAccess = true;
  const eval2 = await handlers.evaluateIssueReadiness(issueReq('acct-admin-assignor'));
  assert.equal(eval2.overallStatus, OVERALL_READINESS_STATUS.READY);
  assert.equal(eval2.openRequests[0].status, REQUEST_STATUS.REVERIFIED_RESOLVED);

  // 8. Admin cleanup deletes KVS record, preserves Jira comment, Project Hub becomes empty
  const hubAfterResolve = await handlers.getProjectHubData(projectReq('acct-admin-assignor'));
  assert.deepEqual(hubAfterResolve.openRequests, []);

  const cleaned = await handlers.clearProjectRequests(projectReq('acct-admin-assignor', { confirm: true }));
  assert.equal(cleaned.cleanupScope, CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED);
  assert.equal(cleaned.deletedCount, 1);
  assert.equal(getRawRecords().length, 0);
  assert.equal(state.comments.length, 1, 'Jira comment must survive KVS-only cleanup');

  assertCleanLogs(logLines, [RESTRICTED_PAGE_ID, RESTRICTED_PAGE_TITLE, RESTRICTED_COMMENT_ID]);
});

test('Inc 10 E2E: Jira-only site (CONFLUENCE_NOT_CONNECTED) degrades gracefully with NEEDS_VERIFICATION and zero asApp Confluence calls', async () => {
  const { store } = createFakeKvsStore();
  const logLines = [];
  const log = createLogger({ sink: { info: (l) => logLines.push(l), warn: (l) => logLines.push(l), error: (l) => logLines.push(l) } });
  let asAppConfluenceCalls = 0;

  const apiClient = {
    asUser: () => ({
      async requestJira(url) {
        const s = String(url);
        if (s.includes('/remotelink')) {
          return makeJsonRes([
            {
              globalId: `appId=abc&pageId=${RESTRICTED_PAGE_ID}`,
              object: { url: SECRET_PAGE_URL, title: RESTRICTED_PAGE_TITLE }
            }
          ]);
        }
        if (s.includes('/comment')) {
          return makeJsonRes({ comments: [], total: 0, startAt: 0, maxResults: 50 });
        }
        if (s.includes('/rest/api/3/issue/10058')) {
          return makeJsonRes({
            id: '10058',
            key: 'MOBL-58',
            fields: {
              summary: 'Jira-only issue',
              description: null,
              issuelinks: [
                {
                  id: 'l-1',
                  outwardIssue: {
                    id: '10059',
                    key: 'MOBL-59',
                    fields: { summary: 'Linked Jira Issue' }
                  }
                }
              ],
              assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
              reporter: { accountId: 'acct-assignor', displayName: 'Assignor' },
              project: { id: '10000', key: 'MOBL' },
              security: null
            }
          });
        }
        return makeJsonRes({}, 404);
      },
      async requestConfluence() {
        throw new Error('App is not installed on Confluence site');
      }
    }),
    asApp: () => ({
      async requestJira(url, opts = {}) {
        if (String(url).includes('/permissions/check')) {
          const parsed = JSON.parse(opts.body);
          const ids = parsed.projectPermissions?.[0]?.issues || [];
          return makeJsonRes({
            projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: ids }]
          });
        }
        if (String(url).includes('/rest/api/3/user/bulk')) {
          const parsedUrl = new URL(`https://${SITE_HOST}${String(url)}`);
          const ids = parsedUrl.searchParams.getAll('accountId');
          return makeJsonRes({
            values: ids.map((id) => ({ accountId: id, active: true }))
          });
        }
        throw new Error('Unexpected asApp Jira call');
      },
      async requestConfluence() {
        asAppConfluenceCalls += 1;
        throw new Error('Must not call asApp Confluence when disconnected');
      }
    })
  };

  const handlers = createResolverHandlers({
    apiClient,
    routeTag,
    kvsStore: store,
    log,
    nowFn: () => BASE_NOW_MS
  });

  const res = await handlers.evaluateIssueReadiness({
    context: {
      accountId: 'acct-assignor',
      siteUrl: `https://${SITE_HOST}`,
      extension: { issue: { id: '10058', key: 'MOBL-58' }, project: { id: '10000', key: 'MOBL' } }
    },
    payload: {}
  });

  assert.equal(res.confluenceConnected, false);
  assert.equal(res.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal(res.primaryIssueAccess.status, ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE);
  const confItem = res.items.find((i) => i.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE);
  assert.equal(confItem.status, ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED);
  assert.equal(asAppConfluenceCalls, 0);
  assertCleanLogs(logLines, [RESTRICTED_PAGE_ID, RESTRICTED_PAGE_TITLE]);
});

test('Inc 10 E2E: moved issue with stale JQL is excluded by Project A Hub, migrated (not deleted) by Project A cleanup, and visible in Project B Hub', async () => {
  const { store } = createFakeKvsStore();
  const logLines = [];
  const log = createLogger({ sink: { info: (l) => logLines.push(l), warn: (l) => logLines.push(l), error: (l) => logLines.push(l) } });

  await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: RESTRICTED_PAGE_ID,
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-admin',
    postComment: false
  });

  let asAppCalls = 0;
  const apiClient = {
    asUser: () => ({
      async requestJira(url, opts = {}) {
        const s = String(url);
        if (s.includes('/mypermissions')) {
          return makeJsonRes({
            permissions: {
              BROWSE_PROJECTS: { havePermission: true },
              ADMINISTER_PROJECTS: { havePermission: true }
            }
          });
        }
        if (opts.method === 'POST' && s.includes('/search/jql')) {
          // Simulate stale JQL index returning issue 10058 in Project A (10000) even after move to Project B (20000)
          const body = JSON.parse(opts.body);
          if (body.jql.includes('project = 10000') || !body.jql.includes('project =')) {
            return makeJsonRes({
              issues: [{ id: '10058', key: 'MOBL-58', fields: { project: { id: '10000' } } }],
              isLast: true
            });
          }
          return makeJsonRes({
            issues: [{ id: '10058', key: 'PROJB-12', fields: { project: { id: '20000' } } }],
            isLast: true
          });
        }
        if (s.includes('/rest/api/3/issue/10058?fields=project')) {
          // Authoritative fresh lookup reports Project B (20000) with linked Confluence page in description
          return makeJsonRes({
            id: '10058',
            key: 'PROJB-12',
            fields: {
              project: { id: '20000' },
              issuelinks: [],
              description: {
                type: 'doc',
                content: [{ type: 'inlineCard', attrs: { url: SECRET_PAGE_URL } }]
              }
            }
          });
        }
        return makeJsonRes({}, 404);
      },
      async requestConfluence(url) {
        if (String(url).includes(`/wiki/api/v2/pages/${RESTRICTED_PAGE_ID}`)) {
          return makeJsonRes({ id: RESTRICTED_PAGE_ID, title: RESTRICTED_PAGE_TITLE });
        }
        return makeJsonRes({}, 404);
      }
    }),
    asApp: () => ({
      async requestJira() {
        asAppCalls += 1;
        throw new Error('Zero asApp calls allowed in Project Hub / cleanup');
      }
    })
  };

  const handlers = createResolverHandlers({
    apiClient,
    routeTag,
    kvsStore: store,
    log,
    nowFn: () => BASE_NOW_MS
  });

  const projAReq = (payload = {}) => ({
    context: { accountId: 'acct-admin', siteUrl: `https://${SITE_HOST}`, extension: { project: { id: '10000', key: 'MOBL' } } },
    payload
  });
  const projBReq = (payload = {}) => ({
    context: { accountId: 'acct-admin', siteUrl: `https://${SITE_HOST}`, extension: { project: { id: '20000', key: 'PROJB' } } },
    payload
  });

  const hubA = await handlers.getProjectHubData(projAReq());
  assert.deepEqual(hubA.openRequests, [], 'Moved issue must be excluded from Project A despite stale JQL');

  const cleanA = await handlers.clearProjectRequests(projAReq({ confirm: true }));
  assert.equal(cleanA.deletedCount, 0);
  assert.equal(cleanA.migratedMovedCount, 1);
  assert.equal(asAppCalls, 0);

  const hubB = await handlers.getProjectHubData(projBReq());
  assert.equal(hubB.openRequests.length, 1);
  assert.equal(hubB.openRequests[0].issueKey, 'PROJB-12');
  assertCleanLogs(logLines, [RESTRICTED_PAGE_ID]);
});
