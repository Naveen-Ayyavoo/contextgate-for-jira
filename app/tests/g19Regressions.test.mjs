import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLEANUP_SCOPE,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import { createKvsStore, INDEX_BY_ISSUE } from '../src/remediation/kvsStore.js';
import {
  clearProjectRequestsService,
  getProjectHubDataService
} from '../src/remediation/projectHubService.js';
import {
  buildProjectHubNotices,
  parseClearRequestsResponse
} from '../src/frontend/projectHubModel.js';
import { createResolverHandlers } from '../src/resolvers/index.js';
import { createLogger } from '../src/security/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

function createFakeStore() {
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
          for (const op of ops) {
            const bucket = getBucket(op.entityCfg.entityName);
            const current = bucket.get(op.key);
            if (!evaluateFilter(current, op.entityCfg.conditions)) {
              const err = new Error('CONDITIONAL_CHECK_FAILED');
              err.code = 'CONDITIONAL_CHECK_FAILED';
              throw err;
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
  accountId = 'acct-non-admin',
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

test('G19 Repro: non-admin Project Hub response with 1 hidden tracked request is indistinguishable from an empty project (no scannedCount or filteredOutCount)', async () => {
  const hiddenStore = createFakeStore();
  await hiddenStore.createRequestIfAbsentOrReopen({
    issueId: '47661',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  const emptyStore = createFakeStore();

  const nonAdminJiraClient = {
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
    async searchJql() {
      return { status: 200, ok: true, body: { issues: [], isLast: true } };
    },
    async getIssueProject() {
      return { status: 403, ok: false, body: {} };
    }
  };

  const withHidden = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-non-admin' }),
    asUserJiraClient: nonAdminJiraClient,
    kvsStore: hiddenStore
  });

  const withEmpty = await getProjectHubDataService({
    req: makeProjectReq({ accountId: 'acct-non-admin' }),
    asUserJiraClient: nonAdminJiraClient,
    kvsStore: emptyStore
  });

  assert.deepEqual(withHidden.openRequests, []);
  assert.equal('scannedCount' in withHidden.scanMeta, false, 'scanMeta MUST NOT expose scannedCount');
  assert.equal('filteredOutCount' in withHidden.scanMeta, false, 'scanMeta MUST NOT expose filteredOutCount');
  assert.equal('scannedCount' in withHidden, false);
  assert.equal('filteredOutCount' in withHidden, false);
  assert.deepEqual(
    withHidden,
    withEmpty,
    'Non-admin Project Hub DTO with 1 inaccessible tracked request MUST be indistinguishable from an empty project'
  );
});

test('G19 Cleanup Summary: clearProjectRequests MUST NOT disclose exact skipped/hidden record counts for inaccessible issues', async () => {
  const hiddenStore = createFakeStore();
  await hiddenStore.createRequestIfAbsentOrReopen({
    issueId: '47661',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  const emptyStore = createFakeStore();

  const adminJiraClient = {
    async getMyPermissions() {
      return {
        status: 200,
        ok: true,
        body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } }
      };
    },
    async searchJql() {
      return { status: 200, ok: true, body: { issues: [], isLast: true } };
    },
    async getIssueProject() {
      return { status: 403, ok: false, body: {} };
    }
  };

  const cleanHidden = await clearProjectRequestsService({
    req: makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } }),
    asUserJiraClient: adminJiraClient,
    kvsStore: hiddenStore
  });

  const cleanEmpty = await clearProjectRequestsService({
    req: makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } }),
    asUserJiraClient: adminJiraClient,
    kvsStore: emptyStore
  });

  assert.equal('skippedUnverifiedCount' in cleanHidden, false, 'Cleanup DTO MUST NOT disclose exact skippedUnverifiedCount');
  assert.equal(cleanHidden.deletedCount, 0);
  assert.equal(cleanHidden.migratedMovedCount, 0);
  assert.equal(cleanHidden.verificationFailed, false);
  assert.deepEqual(
    cleanHidden,
    cleanEmpty,
    'Cleanup response on project with only inaccessible issue MUST be indistinguishable from empty project'
  );

  // Explicit verification error (500/timeout/malformed) IS surfaced via verificationFailed=true
  const cleanErr = await clearProjectRequestsService({
    req: makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } }),
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
      },
      async searchJql() {
        return { status: 500, ok: false, body: { message: 'Jira error' } };
      }
    },
    kvsStore: hiddenStore
  });
  assert.equal(cleanErr.verificationFailed, true, 'Transient verification error must surface verificationFailed=true');
  assert.equal(cleanErr.deletedCount, 0);
});

test('G19 UI Notices, Cleanup Copy, and Structured Logs leak zero hidden/filtered/scanned counts while preserving incomplete-scan and pagination notices', async () => {
  // 1. buildProjectHubNotices never emits filtered_records notice even if stale field passed
  const notices = buildProjectHubNotices({
    hasMore: true,
    nextCursor: 'opaque-cursor-2',
    scanMeta: {
      filteredOutCount: 3,
      scannedCount: 20,
      revalidationFailed: true,
      budgetLimited: true,
      partial: true
    }
  });
  const keys = notices.map((n) => n.key);
  assert.equal(keys.includes('filtered_records'), false, 'UI MUST NOT emit filtered_records notice');
  assert.ok(keys.includes('revalidation_failed'), 'Explicit fail-closed notice must be preserved');
  assert.ok(keys.includes('budget_limited'), 'Explicit budget-limited notice must be preserved');
  assert.ok(keys.includes('more_pages'), 'Legitimate pagination notice must be preserved');
  for (const n of notices) {
    assert.doesNotMatch(n.message, /\b\d+\s+tracked request/i);
  }

  // 2. parseClearRequestsResponse uses neutral scope-aware copy and surfaces verificationFailed cleanly
  const cleanBannerOk = parseClearRequestsResponse({
    deletedCount: 1,
    migratedMovedCount: 0,
    conflictCount: 0,
    verificationFailed: false,
    budgetLimited: false,
    hasMore: false,
    nextCursor: null,
    cleanupScope: CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED
  });
  assert.equal(cleanBannerOk.kind, 'OK');
  assert.equal(cleanBannerOk.appearance, 'success');
  assert.doesNotMatch(cleanBannerOk.message, /Skipped\s+\d+/i);
  assert.match(cleanBannerOk.message, /outside your current Jira visibility|preserved unchanged/i);

  const cleanBannerErr = parseClearRequestsResponse({
    deletedCount: 0,
    migratedMovedCount: 0,
    conflictCount: 0,
    verificationFailed: true,
    budgetLimited: false,
    hasMore: false,
    nextCursor: null,
    cleanupScope: CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED
  });
  assert.equal(cleanBannerErr.appearance, 'warning');
  assert.match(cleanBannerErr.message, /could not be verified|preserved/i);

  // 3. Static scan of projectHub.jsx and projectHubModel.js confirms zero scannedCount, filteredOutCount, or skippedUnverifiedCount rendering
  const projectHubSource = fs.readFileSync(
    path.resolve(__dirname, '../src/frontend/projectHub.jsx'),
    'utf8'
  );
  const projectHubModelSource = fs.readFileSync(
    path.resolve(__dirname, '../src/frontend/projectHubModel.js'),
    'utf8'
  );
  assert.doesNotMatch(projectHubSource, /scannedCount/, 'projectHub.jsx MUST NOT render scannedCount');
  assert.doesNotMatch(projectHubSource, /filteredOutCount/, 'projectHub.jsx MUST NOT render filteredOutCount');
  assert.doesNotMatch(projectHubSource, /skippedUnverifiedCount/, 'projectHub.jsx MUST NOT render skippedUnverifiedCount');
  assert.doesNotMatch(projectHubModelSource, /scannedCount|filteredOutCount|skippedUnverifiedCount/, 'projectHubModel.js MUST NOT reference removed hidden-count fields');

  // 4. Structured logs for Project Hub resolvers emit zero hidden/scanned/filtered counts
  const store = createFakeStore();
  await store.createRequestIfAbsentOrReopen({
    issueId: '47661',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const capturedLogs = [];
  const log = createLogger({
    sink: {
      info: (line) => capturedLogs.push(line),
      warn: (line) => capturedLogs.push(line),
      error: (line) => capturedLogs.push(line)
    }
  });
  const handlers = createResolverHandlers({
    apiClient: {
      asUser: () => ({
        async requestJira(url) {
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
          if (s.includes('/search/jql')) {
            return { status: 200, ok: true, text: async () => JSON.stringify({ issues: [], isLast: true }) };
          }
          return { status: 403, ok: false, text: async () => '{}' };
        }
      }),
      asApp: () => ({
        async requestJira() {
          throw new Error('Must not call asApp()');
        }
      })
    },
    routeTag: (s, ...v) => s.reduce((a, x, i) => a + x + (v[i] ?? ''), ''),
    kvsStore: store,
    log,
    nowFn: () => BASE_NOW_MS
  });

  await handlers.getProjectHubData(makeProjectReq({ accountId: 'acct-admin' }));
  await handlers.clearProjectRequests(makeProjectReq({ accountId: 'acct-admin', payload: { confirm: true } }));

  assert.equal(capturedLogs.length, 2);
  for (const line of capturedLogs) {
    assert.doesNotMatch(line, /scannedCount|filteredOutCount|skippedUnverifiedCount|47661|4161537/i);
  }
});
