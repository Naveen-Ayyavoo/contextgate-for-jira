import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DISCOVERY_STATUS,
  ERROR_CODE,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  REQUEST_STATUS,
  RESOURCE_TYPE,
  SUPERSEDED_REASON
} from '../src/contracts/constants.js';
import { createKvsStore, INDEX_BY_ISSUE } from '../src/remediation/kvsStore.js';
import {
  cancelAccessRequestService,
  createAccessRequestService,
  reconcileAndProjectIssueRequests
} from '../src/remediation/service.js';
import { signActionRef } from '../src/security/actionRef.js';
import { createBudgetController } from '../src/verification/httpClient.js';
import { evaluateIssueReadinessPipeline } from '../src/resolvers/pipeline.js';
import {
  buildRequestReconciliationNotice,
  formatAccessRequestForDisplay
} from '../src/frontend/issuePanelModel.js';

const SITE_HOST = 'example-site.atlassian.net';
const TEST_SECRET = 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2';
const BASE_NOW_MS = 1_766_100_000_000;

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

function createFakeStore({ onQuery, onTransact } = {}) {
  const entities = new Map();
  const secrets = new Map([['sys:action-ref-key', TEST_SECRET]]);
  let idSeq = 0;
  let tsSeq = 0;
  let queryCalls = 0;
  let transactCalls = 0;

  function getBucket(name) {
    if (!entities.has(name)) entities.set(name, new Map());
    return entities.get(name);
  }

  const fakeClient = {
    async getSecret(key) {
      return secrets.get(key);
    },
    async setSecret(key, value) {
      secrets.set(key, value);
    },
    entity(entityName) {
      const bucket = getBucket(entityName);
      return {
        async get(key) {
          const v = bucket.get(key);
          return v ? structuredClone(v) : undefined;
        },
        query() {
          let indexName = null;
          let partition = [];
          let sortDir = FakeSort.DESC;
          let limitVal = 50;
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
              queryCalls += 1;
              if (onQuery) await onQuery(queryCalls);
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
          transactCalls += 1;
          if (onTransact) await onTransact(transactCalls, ops);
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

  const store = createKvsStore({
    kvsClient: fakeClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    SortEnum: FakeSort,
    randomUuid: () => `req-${++idSeq}`,
    nowFn: () => new Date(BASE_NOW_MS + ++tsSeq * 1000).toISOString()
  });

  return {
    store,
    getQueryCalls: () => queryCalls,
    getTransactCalls: () => transactCalls
  };
}

function makeIssue(overrides = {}) {
  return {
    id: '10058',
    key: 'MOBL-58',
    fields: {
      project: { id: '10000' },
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      reporter: { accountId: 'acct-reporter', displayName: 'Reporter' },
      description: null,
      issuelinks: [],
      ...overrides
    }
  };
}

function makeReq(accountId = 'acct-viewer', payload = {}) {
  return {
    context: {
      accountId,
      siteUrl: `https://${SITE_HOST}`,
      extension: { issue: { id: '10058', key: 'MOBL-58' }, project: { id: '10000' } }
    },
    payload
  };
}

test('G16: non-assignee OPEN Confluence request is preserved when a different viewer OR original requester cannot discover originating comment (viewer-scoped COMPLETE)', async () => {
  const { store } = createFakeStore();
  // Non-assignee assignor created OPEN request for Confluence page 4161537
  const seed = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  const makeEmptyJiraClients = () => ({
    asUserJiraClient: {
      async getIssue() {
        return { status: 200, ok: true, body: makeIssue() };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        // Originating comment hidden from viewer by Jira visibility rules -> viewer sees 0 comments
        return { status: 200, ok: true, body: { total: 0, comments: [] } };
      },
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } };
      }
    },
    asAppJiraClient: {
      async checkBulkPermissions() {
        return {
          status: 200,
          ok: true,
          body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [10058] }] }
        };
      }
    },
    asUserConfluenceClient: {},
    asAppConfluenceClient: {}
  });

  // 1. Different non-assignee viewer opens issue -> viewer-scoped discoveryStatus is COMPLETE, page absent
  const otherViewerRes = await evaluateIssueReadinessPipeline({
    req: makeReq('acct-other-viewer'),
    ...makeEmptyJiraClients(),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 5000
  });
  assert.equal(otherViewerRes.discoveryStatus, DISCOVERY_STATUS.COMPLETE);
  assert.equal(
    (await store.getRequestBySlot(seed.slotKey)).status,
    REQUEST_STATUS.OPEN,
    'G16: Different viewer omitting link MUST NOT supersede OPEN request'
  );
  // AUD-006: Hidden linked-resource request MUST NOT be disclosed in openRequests to non-discovering viewer
  assert.equal(otherViewerRes.openRequests.length, 0);

  // 2. Original requester loses comment visibility -> STILL preserves OPEN conservatively in KVS without bypass disclosure
  const origRequesterRes = await evaluateIssueReadinessPipeline({
    req: makeReq('acct-assignor'),
    ...makeEmptyJiraClients(),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 6000
  });
  assert.equal(
    (await store.getRequestBySlot(seed.slotKey)).status,
    REQUEST_STATUS.OPEN,
    'G16: Original requester losing comment visibility MUST NOT supersede OPEN request'
  );
  assert.equal(origRequesterRes.openRequests.length, 0);

  // UI display helper still formats linkNotInViewerDiscovery notice cleanly if supplied
  const formatted = formatAccessRequestForDisplay({
    requestId: seed.record.requestId,
    version: 1,
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    displayTitle: 'Restricted Confluence Page',
    redacted: true,
    status: REQUEST_STATUS.OPEN,
    linkNotInViewerDiscovery: true,
    canCancel: true
  });
  assert.ok(formatted.absenceNotice, 'UI model must surface explicit uncertainty guidance when link is absent from viewer discovery');
  assert.match(formatted.absenceNotice, /kept open|removed|restricted/i);

  // 3. Creating a NEW request for a genuinely removed link still fails closed with 409 LINK_REMOVED
  const ref = signActionRef(
    {
      viewerAccountId: 'acct-assignor',
      issueId: '10058',
      targetAssigneeAccountId: 'acct-assignee',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '4161537'
    },
    TEST_SECRET,
    { nowMs: BASE_NOW_MS }
  );
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq('acct-assignor', { actionRef: ref, postComment: false }),
        ...makeEmptyJiraClients(),
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 7000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.LINK_REMOVED
  );

  // 4. Manual cancellation, reassignment supersession, and verified resolution remain intact
  const cancelRes = await cancelAccessRequestService({
    req: makeReq('acct-assignor', { requestId: seed.record.requestId, expectedVersion: 1 }),
    ...makeEmptyJiraClients(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 8000
  });
  assert.equal(cancelRes.cancelled, true);
  assert.equal((await store.getRequestBySlot(seed.slotKey)).status, REQUEST_STATUS.CANCELLED);

  // Reopen and verify reassignment still supersedes ASSIGNEE_CHANGED
  const reopened = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const reassignClients = makeEmptyJiraClients();
  reassignClients.asUserJiraClient.getIssue = async () => ({
    status: 200,
    ok: true,
    body: makeIssue({ assignee: { accountId: 'acct-someone-else', displayName: 'New Assignee' } })
  });
  await evaluateIssueReadinessPipeline({
    req: makeReq('acct-assignor'),
    ...reassignClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 9000
  });
  const afterReassign = await store.getRequestBySlot(reopened.slotKey);
  assert.equal(afterReassign.status, REQUEST_STATUS.SUPERSEDED);
  assert.equal(afterReassign.supersededReason, SUPERSEDED_REASON.ASSIGNEE_CHANGED);
});

test('G16: restricted comment visibility and partial discovery preserve OPEN without supersession', async () => {
  const { store } = createFakeStore();
  const seed = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  // Viewer sees restricted-only comment -> discoveryStatus is PARTIAL; OPEN stays untouched
  const res = await evaluateIssueReadinessPipeline({
    req: makeReq('acct-assignor'),
    asUserJiraClient: {
      async getIssue() {
        return { status: 200, ok: true, body: makeIssue() };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return {
          status: 200,
          ok: true,
          body: {
            total: 1,
            comments: [
              {
                id: '9001',
                visibility: { type: 'role', value: 'Administrators' },
                body: {
                  type: 'doc',
                  content: [
                    {
                      type: 'inlineCard',
                      attrs: { url: `https://${SITE_HOST}/wiki/spaces/SEC/pages/4161537/Spec` }
                    }
                  ]
                }
              }
            ]
          }
        };
      },
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } };
      }
    },
    asAppJiraClient: {
      async checkBulkPermissions() {
        return {
          status: 200,
          ok: true,
          body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [10058] }] }
        };
      }
    },
    asUserConfluenceClient: {},
    asAppConfluenceClient: {},
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 10_000
  });

  assert.equal(res.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
  assert.equal(res.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal((await store.getRequestBySlot(seed.slotKey)).status, REQUEST_STATUS.OPEN);
  // AUD-006: Non-assignee cannot verify restricted-comment-only page, so openRequests omits it
  assert.equal(res.openRequests.length, 0);
});

test('G17: 251 stored records surface explicit truncation metadata to UI and never claim complete request coverage', async () => {
  const { store, getQueryCalls } = createFakeStore();
  // Seed 251 synthetic records on issue 10058
  for (let i = 1; i <= 251; i += 1) {
    await store.createRequestIfAbsentOrReopen({
      issueId: '10058',
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(700000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });
  }

  const res = await evaluateIssueReadinessPipeline({
    req: makeReq('acct-assignor'),
    asUserJiraClient: {
      async getIssue() {
        return { status: 200, ok: true, body: makeIssue() };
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
        return {
          status: 200,
          ok: true,
          body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [10058] }] }
        };
      }
    },
    asUserConfluenceClient: {},
    asAppConfluenceClient: {},
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 300_000
  });

  assert.equal(getQueryCalls(), 5, 'Should scan bounded 5 pages (250 records)');
  assert.ok(res.requestReconciliation, 'IssueReadinessResponse must include requestReconciliation metadata');
  assert.equal(res.requestReconciliation.complete, false);
  assert.equal(res.requestReconciliation.truncated, true);
  // AUD-006: Undiscovered/hidden records are omitted and raw KVS count is never exposed
  assert.equal(res.requestReconciliation.scannedCount, 0);
  assert.equal(res.openRequests.length, 0);

  // UI notice helper surfaces explicit partial request-tracking warning without leaking raw hidden counts
  const notice = buildRequestReconciliationNotice(res.requestReconciliation);
  assert.ok(notice, 'UI must render warning notice when request reconciliation is truncated');
  assert.equal(notice.appearance, 'warning');
  assert.match(notice.message, /bounded limit|truncated|partial/i);
  assert.doesNotMatch(notice.message, /250/);
});

test('G17: serial KVS reconciliation is bounded by remaining invocation budget and prioritizes active OPEN records', async () => {
  let clock = BASE_NOW_MS;
  const { store, getTransactCalls } = createFakeStore({
    onTransact: async () => {
      // Simulate each KVS write taking 500ms
      clock += 500;
    }
  });

  // Seed 4 terminal CANCELLED records (moved project 10000 -> 20000, needing only low-priority projectId heal)
  // AND 4 active OPEN records (needing high-priority REVERIFIED_RESOLVED transition)
  const openSlots = [];
  for (let i = 1; i <= 4; i += 1) {
    const c = await store.createRequestIfAbsentOrReopen({
      issueId: '10058',
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(800000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });
    await store.transitionRequestStatus({
      slotKey: c.slotKey,
      expectedVersion: 1,
      nextStatus: REQUEST_STATUS.CANCELLED
    });
  }
  for (let i = 1; i <= 4; i += 1) {
    const o = await store.createRequestIfAbsentOrReopen({
      issueId: '10058',
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(900000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });
    openSlots.push(o.slotKey);
  }

  // Reset clock to simulate 3,000ms total remaining before soft deadline (min safety margin 1,500ms -> ~3 KVS writes allowed)
  const txBefore = getTransactCalls();
  const budgetController = createBudgetController({
    startedAt: clock,
    softDeadlineMs: 3000,
    nowFn: () => clock
  });

  const result = await reconcileAndProjectIssueRequests({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10058',
      issueKey: 'MOBL-58',
      projectId: '20000', // triggers projectId migration too
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      viewerIsAssignee: false
    },
    discovery: {
      confluencePages: [1, 2, 3, 4].map((i) => ({ resourceId: String(900000 + i) })),
      linkedJiraIssues: []
    },
    verification: {
      primaryIssueAccess: { status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE },
      items: [1, 2, 3, 4].map((i) => ({
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: String(900000 + i),
        status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
        viewerAuthorized: true,
        redacted: false,
        displayTitle: `Spec ${i}`
      }))
    },
    discoveryStatus: DISCOVERY_STATUS.COMPLETE,
    kvsStore: store,
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } };
      }
    },
    budgetController,
    nowIso: new Date(clock).toISOString()
  });

  const kvsWritesExecuted = getTransactCalls() - txBefore;
  assert.ok(kvsWritesExecuted <= 4, `KVS reconciliation must stop within deadline budget (executed ${kvsWritesExecuted})`);
  assert.equal(result.requestReconciliation.budgetLimited, true);
  assert.equal(result.requestReconciliation.complete, false);
  assert.ok(result.requestReconciliation.skippedReconciliationCount > 0);
  // All 4 active OPEN/resolved requests must still be surfaced (never silently discarded!)
  assert.equal(result.openRequests.length, 4);
  // At least one active OPEN slot was prioritized and resolved before budget ran out
  const resolvedCount = result.openRequests.filter(
    (r) => r.status === REQUEST_STATUS.REVERIFIED_RESOLVED
  ).length;
  assert.ok(resolvedCount >= 1, 'Active OPEN requests must be prioritized over terminal records');

  const notice = buildRequestReconciliationNotice(result.requestReconciliation);
  assert.ok(notice);
  assert.match(notice.message, /budget|incomplete|re-verify/i);

  // Code MEDIUM-4: Two-pass reconciliation completes ALL OPEN status transitions BEFORE opportunistic projectId migrations
  const { store: passStore } = createFakeStore();
  for (let i = 1; i <= 10; i += 1) {
    await passStore.createRequestIfAbsentOrReopen({
      issueId: '10058',
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(950000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-assignor',
      postComment: false
    });
  }
  const passRes = await reconcileAndProjectIssueRequests({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10058',
      issueKey: 'MOBL-58',
      projectId: '20000', // moved project -> also wants 10 migrations
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      viewerIsAssignee: false
    },
    discovery: {
      confluencePages: Array.from({ length: 10 }, (_, idx) => ({ resourceId: String(950001 + idx) })),
      linkedJiraIssues: []
    },
    verification: {
      primaryIssueAccess: { status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE },
      items: Array.from({ length: 10 }, (_, idx) => ({
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: String(950001 + idx),
        status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
        viewerAuthorized: true,
        redacted: false,
        displayTitle: `Doc ${idx + 1}`
      }))
    },
    discoveryStatus: DISCOVERY_STATUS.COMPLETE,
    kvsStore: passStore,
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } };
      }
    },
    maxReconciliationWrites: 10, // exact cap for 10 OPEN transitions (0 budget left for migrations)
    nowIso: new Date(clock).toISOString()
  });
  assert.equal(
    passRes.openRequests.filter((r) => r.status === REQUEST_STATUS.REVERIFIED_RESOLVED).length,
    10,
    'Pass 1 must complete all 10 OPEN status transitions before spending budget on opportunistic projectId migrations'
  );
  assert.equal(passRes.requestReconciliation.budgetLimited, true);
  assert.equal(passRes.requestReconciliation.skippedReconciliationCount, 10);

  // Code LOW-1: Zero-record budget abort notice omits misleading "(0 records scanned)" cap text
  const zeroBudgetNotice = buildRequestReconciliationNotice({
    complete: false,
    truncated: true,
    budgetLimited: true,
    scannedCount: 0,
    reconciledOpsCount: 0,
    skippedReconciliationCount: 0
  });
  assert.doesNotMatch(zeroBudgetNotice.message, /0 records scanned/i);
});
