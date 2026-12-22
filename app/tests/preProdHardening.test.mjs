import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLEANUP_SCOPE,
  COMMENT_STATE,
  DISCOVERY_STATUS,
  ERROR_CODE,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  REDACTED_LABELS,
  REQUEST_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import { createKvsStore, INDEX_BY_ISSUE } from '../src/remediation/kvsStore.js';
import {
  clearProjectRequestsService
} from '../src/remediation/projectHubService.js';
import {
  createAccessRequestService
} from '../src/remediation/service.js';
import { evaluateIssueReadinessPipeline } from '../src/resolvers/pipeline.js';
import { signActionRef } from '../src/security/actionRef.js';
import { createBudgetController } from '../src/verification/httpClient.js';
import {
  formatAccessRequestForDisplay,
  formatResourceForDisplay,
  parseResolverResponse
} from '../src/frontend/issuePanelModel.js';

const SITE_HOST = 'example-site.atlassian.net';
const TEST_SECRET = 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2';
const BASE_NOW_MS = 1_766_300_000_000;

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

/**
 * Representative keyset-cursor in-memory KVS fake modeled after DynamoDB-backed
 * Forge Custom Entity Store (`LastEvaluatedKey` composite `(updatedAt, key)` cursor),
 * avoiding offset-cursor drift when records are deleted between batches.
 */
function createKeysetFakeStore() {
  const entities = new Map();
  const secrets = new Map([['sys:action-ref-key', TEST_SECRET]]);
  let idSeq = 0;
  let tsSeq = 0;

  function getBucket(name) {
    if (!entities.has(name)) entities.set(name, new Map());
    return entities.get(name);
  }

  function compareEntriesDesc(a, b) {
    const tCmp = String(b.value.updatedAt).localeCompare(String(a.value.updatedAt));
    if (tCmp !== 0) return tCmp;
    return String(b.key).localeCompare(String(a.key));
  }

  function encodeKeysetCursor(entry) {
    return Buffer.from(
      JSON.stringify({ updatedAt: entry.value.updatedAt, key: entry.key }),
      'utf8'
    ).toString('base64url');
  }

  function decodeKeysetCursor(token) {
    return JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  }

  const client = {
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
              let filtered = all.filter((e) => e.value[partField] === partition[0]);
              filtered.sort((a, b) =>
                sortDir === FakeSort.DESC ? compareEntriesDesc(a, b) : -compareEntriesDesc(a, b)
              );

              if (cursorVal) {
                const anchor = decodeKeysetCursor(cursorVal);
                const anchorEntry = { key: anchor.key, value: { updatedAt: anchor.updatedAt } };
                filtered = filtered.filter((entry) =>
                  sortDir === FakeSort.DESC
                    ? compareEntriesDesc(anchorEntry, entry) < 0
                    : compareEntriesDesc(anchorEntry, entry) > 0
                );
              }

              const page = filtered.slice(0, limitVal);
              const hasMore = filtered.length > limitVal;
              return {
                results: page,
                nextCursor: hasMore && page.length > 0 ? encodeKeysetCursor(page[page.length - 1]) : undefined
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
        check(key, entityCfg) {
          ops.push({ type: 'check', key, entityCfg });
          return builder;
        },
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
            const bucket = getBucket(op.cfg?.entityName || op.entityCfg.entityName);
            const current = bucket.get(op.key);
            if (!evaluateFilter(current, (op.cfg || op.entityCfg).conditions)) {
              throw makeConditionError();
            }
          }
          for (const op of ops) {
            if (op.type === 'check') continue;
            const bucket = getBucket(op.cfg?.entityName || op.entityCfg.entityName);
            if (op.type === 'set') bucket.set(op.key, op.value);
            else bucket.delete(op.key);
          }
        }
      };
      return builder;
    }
  };

  const store = createKvsStore({
    kvsClient: client,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    SortEnum: FakeSort,
    randomUuid: () => `req-hard-${++idSeq}`,
    nowFn: () => new Date(BASE_NOW_MS + ++tsSeq * 1000).toISOString()
  });

  return {
    store,
    getBucket: () => getBucket('access-request')
  };
}

function makeIssue(overrides = {}) {
  return {
    id: '10058',
    key: 'MOBL-58',
    fields: {
      summary: 'Handoff issue',
      description: null,
      issuelinks: [],
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      reporter: { accountId: 'acct-assignor', displayName: 'Assignor' },
      project: { id: '10000', key: 'MOBL' },
      security: null,
      ...overrides
    }
  };
}

function makeIssueReq(accountId = 'acct-assignor', payload = {}) {
  return {
    context: {
      accountId,
      siteUrl: `https://${SITE_HOST}`,
      extension: { issue: { id: '10058', key: 'MOBL-58' }, project: { id: '10000', key: 'MOBL' } }
    },
    payload
  };
}

function makeProjectReq(accountId = 'acct-admin', payload = {}) {
  return {
    context: {
      accountId,
      siteUrl: `https://${SITE_HOST}`,
      extension: { project: { id: '10000', key: 'MOBL' } }
    },
    payload
  };
}

function makePipelineClients({
  issue = makeIssue(),
  remoteLinks = [
    {
      globalId: 'appId=a&pageId=4161537',
      object: { url: `https://${SITE_HOST}/wiki/spaces/SEC/pages/4161537/Secret-Spec` }
    }
  ],
  commentsTotal = 0,
  viewerPageStatus = 200,
  assigneePermStatus = 200,
  assigneeHasAccess = false,
  allowedJiraIssues = [10058],
  postCommentHandler = null,
  isProjectAdmin = false
} = {}) {
  let postCommentCalls = 0;

  return {
    stats: () => ({ postCommentCalls }),
    asUserJiraClient: {
      async getIssue() {
        return { status: 200, ok: true, body: issue };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: remoteLinks };
      },
      async getCommentsPage() {
        return {
          status: 200,
          ok: true,
          body: { comments: [], total: commentsTotal, startAt: 0, maxResults: 50 }
        };
      },
      async getMyPermissions() {
        return {
          status: 200,
          ok: true,
          body: {
            permissions: {
              BROWSE_PROJECTS: { havePermission: true },
              ADMINISTER_PROJECTS: { havePermission: isProjectAdmin }
            }
          }
        };
      },
      async postComment(issueId, adfBody) {
        postCommentCalls += 1;
        if (postCommentHandler) {
          return postCommentHandler(issueId, adfBody);
        }
        return { status: 201, ok: true, body: { id: `c-${postCommentCalls}` } };
      }
    },
    asAppJiraClient: {
      async checkBulkPermissions() {
        return {
          status: 200,
          ok: true,
          body: {
            projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: allowedJiraIssues }]
          }
        };
      },
      async getUsersBulk(accountIds) {
        return {
          status: 200,
          ok: true,
          body: {
            values: (accountIds || []).map((id) => ({ accountId: id, active: true }))
          }
        };
      }
    },
    asUserConfluenceClient: {
      async getPage(pageId) {
        if (viewerPageStatus !== 200) {
          return { status: viewerPageStatus, ok: false, body: { message: 'Forbidden' } };
        }
        return {
          status: 200,
          ok: true,
          body: {
            id: String(pageId),
            title: 'Secret Architecture Spec',
            spaceId: 'sp-1',
            ownerId: 'acct-owner'
          }
        };
      },
      async checkPermission() {
        if (assigneePermStatus !== 200) {
          return {
            status: assigneePermStatus,
            ok: false,
            body: { message: 'Error or Not Found' }
          };
        }
        return {
          status: 200,
          ok: true,
          body: {
            hasPermission: assigneeHasAccess,
            errors: assigneeHasAccess
              ? []
              : [{ message: { key: 'content.permission.check.user.no.content.permission' } }]
          }
        };
      },
      async getSpacePermissions() {
        return { status: 200, ok: true, body: { results: [] } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        if (assigneePermStatus !== 200) {
          return {
            status: assigneePermStatus,
            ok: false,
            body: { message: 'Upstream failure' }
          };
        }
        return {
          status: 200,
          ok: true,
          body: {
            hasPermission: assigneeHasAccess,
            errors: assigneeHasAccess
              ? []
              : [{ message: { key: 'content.permission.check.user.no.content.permission' } }]
          }
        };
      }
    }
  };
}

test('F-1: historical REVERIFIED_RESOLVED record never displays as Verified Resolved after permission revocation or unknown status, preserves KVS history, allows fresh request, and redacts safely', async () => {
  const { store } = createKeysetFakeStore();

  // Step 1: Blocked -> create OPEN request -> grant access -> Re-verify transitions to REVERIFIED_RESOLVED
  const initialEval = await evaluateIssueReadinessPipeline({
    req: makeIssueReq('acct-assignor'),
    ...makePipelineClients({ assigneeHasAccess: false }),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS
  });
  assert.equal(initialEval.overallStatus, OVERALL_READINESS_STATUS.ACTION_REQUIRED);
  const firstRef = initialEval.items[0].actionRef;
  assert.ok(firstRef);

  const created = await createAccessRequestService({
    req: makeIssueReq('acct-assignor', { actionRef: firstRef, postComment: false }),
    ...makePipelineClients({ assigneeHasAccess: false }),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 1000
  });
  assert.equal(created.created, true);

  // Grant access & re-verify -> REVERIFIED_RESOLVED visible while still CONFIRMED_ACCESSIBLE
  const resolvedEval = await evaluateIssueReadinessPipeline({
    req: makeIssueReq('acct-assignor'),
    ...makePipelineClients({ assigneeHasAccess: true }),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 2000
  });
  assert.equal(resolvedEval.overallStatus, OVERALL_READINESS_STATUS.READY);
  assert.equal(resolvedEval.openRequests.length, 1);
  assert.equal(resolvedEval.openRequests[0].status, REQUEST_STATUS.REVERIFIED_RESOLVED);
  assert.equal(resolvedEval.openRequests[0].displayTitle, 'Secret Architecture Spec');

  // Case A: Accessible -> resolved -> still accessible (subsequent run keeps REVERIFIED_RESOLVED visible)
  const stillAccessibleEval = await evaluateIssueReadinessPipeline({
    req: makeIssueReq('acct-assignor'),
    ...makePipelineClients({ assigneeHasAccess: true }),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 3000
  });
  assert.equal(stillAccessibleEval.overallStatus, OVERALL_READINESS_STATUS.READY);
  assert.equal(stillAccessibleEval.openRequests.length, 1);
  assert.equal(stillAccessibleEval.openRequests[0].status, REQUEST_STATUS.REVERIFIED_RESOLVED);

  // Case B: Accessible -> resolved -> RESTRICTED (permission revoked!)
  const revokedEval = await evaluateIssueReadinessPipeline({
    req: makeIssueReq('acct-assignor'),
    ...makePipelineClients({ assigneeHasAccess: false }),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 4000
  });
  assert.equal(revokedEval.overallStatus, OVERALL_READINESS_STATUS.ACTION_REQUIRED);
  assert.equal(revokedEval.items[0].status, ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED);
  assert.ok(revokedEval.items[0].actionRef, 'Revoked resource must provide fresh actionRef');
  assert.equal(
    revokedEval.openRequests.length,
    0,
    'F-1: Stale REVERIFIED_RESOLVED must NOT be surfaced when live check returns CONFIRMED_RESTRICTED'
  );

  // Request history must remain intact in Forge KVS (not deleted or overwritten)
  const storedAfterRevoke = await store.queryByIssue({ issueId: '10058' });
  assert.equal(storedAfterRevoke.items.length, 1);
  assert.equal(storedAfterRevoke.items[0].value.status, REQUEST_STATUS.REVERIFIED_RESOLVED);
  assert.equal(storedAfterRevoke.items[0].value.version, 2);

  // Case C: Accessible -> resolved -> UNKNOWN (upstream 500 error & viewer restricted)
  const errorEval = await evaluateIssueReadinessPipeline({
    req: makeIssueReq('acct-assignor'),
    ...makePipelineClients({ assigneePermStatus: 500 }),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 5000
  });
  assert.equal(errorEval.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal(
    errorEval.openRequests.length,
    0,
    'F-1: Stale REVERIFIED_RESOLVED must NOT be surfaced when live verification fails (unknown access)'
  );

  // Case D: Stale UI & resource redaction for unauthorized viewer & assignee self-check after revocation
  const viewerRestrictedEval = await evaluateIssueReadinessPipeline({
    req: makeIssueReq('acct-non-admin-viewer'),
    ...makePipelineClients({ viewerPageStatus: 403, assigneeHasAccess: false }),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 6000
  });
  assert.equal(viewerRestrictedEval.items[0].status, ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED);
  assert.equal(viewerRestrictedEval.items[0].redacted, true);
  assert.equal(formatResourceForDisplay(viewerRestrictedEval.items[0]).title, REDACTED_LABELS.CONFLUENCE_PAGE);
  assert.equal(
    viewerRestrictedEval.openRequests.length,
    0,
    'F-1: Unauthorized viewer must NOT see stale REVERIFIED_RESOLVED card after revocation'
  );

  const assigneeRevokedEval = await evaluateIssueReadinessPipeline({
    req: makeIssueReq('acct-assignee'),
    ...makePipelineClients({ assigneeHasAccess: false }),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 7000
  });
  assert.equal(assigneeRevokedEval.overallStatus, OVERALL_READINESS_STATUS.ACTION_REQUIRED);
  assert.equal(assigneeRevokedEval.items[0].redacted, true);
  assert.equal(assigneeRevokedEval.items[0].displayTitle, REDACTED_LABELS.CONFLUENCE_PAGE);
  assert.ok(assigneeRevokedEval.items[0].actionRef);
  assert.equal(
    assigneeRevokedEval.openRequests.length,
    0,
    'F-1: Assignee self-check must NOT see stale REVERIFIED_RESOLVED card after revocation'
  );

  // Case E: Fresh access request following revocation succeeds cleanly (reopens slot v2 -> v3 OPEN)
  const freshAfterRevoke = await createAccessRequestService({
    req: makeIssueReq('acct-assignee', {
      actionRef: assigneeRevokedEval.items[0].actionRef,
      postComment: false
    }),
    ...makePipelineClients({ assigneeHasAccess: false }),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 8000
  });
  assert.equal(freshAfterRevoke.created, true);
  assert.equal(freshAfterRevoke.duplicate, false);
  assert.equal(freshAfterRevoke.request.status, REQUEST_STATUS.OPEN);
  assert.equal(freshAfterRevoke.request.version, 3);
  assert.equal(freshAfterRevoke.request.redacted, true);
  assert.equal(freshAfterRevoke.request.displayTitle, REDACTED_LABELS.CONFLUENCE_PAGE);
  assert.equal(formatAccessRequestForDisplay(freshAfterRevoke.request).title, REDACTED_LABELS.CONFLUENCE_PAGE);
});

test('F-2: createAccessRequestService and reconcileAndProjectIssueRequests enforce consistent M-2 policy under PARTIAL discovery without producing READY', async () => {
  const { store } = createKeysetFakeStore();
  const seed = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  const confRef = signActionRef(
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

  // 1. Confluence page CONFIRMED_ACCESSIBLE under PARTIAL discovery (120 comments):
  // createAccessRequest throws 409 ALREADY_ACCESSIBLE, posts 0 comments, and preserves OPEN (consistent with M-2!)
  const partialClients = makePipelineClients({ assigneeHasAccess: true, commentsTotal: 120 });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeIssueReq('acct-assignor', { actionRef: confRef, postComment: true }),
        ...partialClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.ALREADY_ACCESSIBLE
  );
  assert.equal(partialClients.stats().postCommentCalls, 0);
  assert.equal(
    (await store.getRequestBySlot(seed.slotKey)).status,
    REQUEST_STATUS.OPEN,
    'F-2: createAccessRequest under PARTIAL discovery must NOT bypass M-2 to auto-resolve OPEN slot'
  );

  // Confirm evaluateIssueReadiness under PARTIAL discovery NEVER yields READY and keeps OPEN consistent with M-2
  const partialEval = await evaluateIssueReadinessPipeline({
    req: makeIssueReq('acct-assignor'),
    ...makePipelineClients({ assigneeHasAccess: true, commentsTotal: 120 }),
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 2000
  });
  assert.equal(partialEval.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
  assert.notEqual(partialEval.overallStatus, OVERALL_READINESS_STATUS.READY);
  assert.equal(partialEval.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal((await store.getRequestBySlot(seed.slotKey)).status, REQUEST_STATUS.OPEN);

  // 2. Primary Jira issue ALREADY_ACCESSIBLE during createAccessRequest (does not run full issue discovery):
  // throws 409 ALREADY_ACCESSIBLE and defers slot resolution to M-2-gated evaluateIssueReadiness
  const primarySeed = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.PRIMARY_JIRA_ISSUE,
    resourceId: '10058',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const primaryRef = signActionRef(
    {
      viewerAccountId: 'acct-assignor',
      issueId: '10058',
      targetAssigneeAccountId: 'acct-assignee',
      resourceType: RESOURCE_TYPE.PRIMARY_JIRA_ISSUE,
      resourceId: '10058'
    },
    TEST_SECRET,
    { nowMs: BASE_NOW_MS }
  );
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeIssueReq('acct-assignor', { actionRef: primaryRef, postComment: false }),
        ...makePipelineClients({ allowedJiraIssues: [10058] }),
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 3000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.ALREADY_ACCESSIBLE
  );
  assert.equal(
    (await store.getRequestBySlot(primarySeed.slotKey)).status,
    REQUEST_STATUS.OPEN,
    'F-2: Primary Jira createAccessRequest must not bypass M-2 without full discovery completeness'
  );

  // 3. Under COMPLETE discovery, Confluence createAccessRequest on CONFIRMED_ACCESSIBLE still auto-resolves OPEN -> REVERIFIED_RESOLVED
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeIssueReq('acct-assignor', { actionRef: confRef, postComment: false }),
        ...makePipelineClients({ assigneeHasAccess: true, commentsTotal: 0 }),
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 4000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.ALREADY_ACCESSIBLE
  );
  assert.equal(
    (await store.getRequestBySlot(seed.slotKey)).status,
    REQUEST_STATUS.REVERIFIED_RESOLVED,
    'Under COMPLETE discovery, Confluence ALREADY_ACCESSIBLE resolves OPEN slot cleanly'
  );
});

test('F-3: updateRequestCommentState enforces expectedRequestId CAS to prevent delete-and-recreate-at-v1 ABA corruption', async () => {
  // 1. Direct kvsStore unit test for expectedRequestId mismatch at version 1
  const { store } = createKeysetFakeStore();
  const reqA = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: true
  });
  assert.equal(reqA.record.version, 1);

  // Admin cleanup deletes reqA, then another caller creates replacement reqB at version 1 with NOT_REQUESTED
  await store.deleteRequestRecord({
    slotKey: reqA.slotKey,
    expectedVersion: 1,
    expectedRequestId: reqA.record.requestId,
    expectedProjectId: '10000'
  });
  const reqB = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-other',
    postComment: false
  });
  assert.equal(reqB.record.version, 1);
  assert.notEqual(reqB.record.requestId, reqA.record.requestId);

  const staleUpdate = await store.updateRequestCommentState({
    slotKey: reqA.slotKey,
    expectedVersion: 1,
    expectedRequestId: reqA.record.requestId,
    commentState: COMMENT_STATE.POSTED,
    jiraCommentId: 'comment-from-A'
  });
  assert.equal(staleUpdate.updated, false, 'F-3: Must reject commentState update for mismatched requestId at version 1');
  assert.equal(staleUpdate.conflict, true);

  const preservedB = await store.getRequestBySlot(reqB.slotKey);
  assert.equal(preservedB.requestId, reqB.record.requestId);
  assert.equal(preservedB.commentState, COMMENT_STATE.NOT_REQUESTED);
  assert.equal(preservedB.jiraCommentId, '');

  // 2. End-to-end service ABA race reproduction during in-flight POST /comment
  const { store: raceStore } = createKeysetFakeStore();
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

  let replacementId = null;
  let slotKeyCaptured = null;
  const raceClients = makePipelineClients({
    assigneeHasAccess: false,
    postCommentHandler: async () => {
      // Simulate Project Admin deleting v1 record and a fresh request recreating slot at v1 while POST /comment is in flight
      const existing = await raceStore.queryByIssue({ issueId: '10058' });
      const orig = existing.items[0];
      slotKeyCaptured = orig.key;
      await raceStore.deleteRequestRecord({
        slotKey: orig.key,
        expectedVersion: 1,
        expectedRequestId: orig.value.requestId,
        expectedProjectId: '10000'
      });
      const replacement = await raceStore.createRequestIfAbsentOrReopen({
        issueId: '10058',
        projectId: '10000',
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: '4161537',
        targetAssigneeAccountId: 'acct-assignee',
        requesterAccountId: 'acct-other-user',
        postComment: false
      });
      replacementId = replacement.record.requestId;
      return { status: 201, ok: true, body: { id: 'delayed-comment-999' } };
    }
  });

  await createAccessRequestService({
    req: makeIssueReq('acct-assignor', { actionRef: ref, postComment: true }),
    ...raceClients,
    kvsStore: raceStore,
    nowFn: () => BASE_NOW_MS + 1000
  });

  const storedAfterRace = await raceStore.getRequestBySlot(slotKeyCaptured);
  assert.equal(storedAfterRace.requestId, replacementId);
  assert.equal(
    storedAfterRace.commentState,
    COMMENT_STATE.NOT_REQUESTED,
    'F-3: Delayed comment POST from deleted request must NEVER overwrite replacement request commentState'
  );
  assert.equal(storedAfterRace.jiraCommentId, '');
});

test('F-5: frontend parseResolverResponse enforces backend READY invariants (non-empty internal items, restricted-only links, remoteLinksFetched)', () => {
  const baseValidReady = {
    checkedAt: '2026-12-19T18:00:00.000Z',
    claimScope: 'DISCOVERED_SAME_SITE_LINKED_CONTEXT',
    issueKey: 'PROJ-1',
    assignee: { accountId: 'acct-1', displayName: 'Alex' },
    viewerIsAssignee: false,
    overallStatus: OVERALL_READINESS_STATUS.READY,
    discoveryStatus: DISCOVERY_STATUS.COMPLETE,
    confluenceConnected: true,
    primaryIssueAccess: { status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE },
    coverage: {
      discoveredInternalCount: 1,
      verifiedAccessibleCount: 1,
      remoteLinksFetched: true,
      commentsTruncated: false,
      truncatedLinks: false,
      adfTruncated: false,
      restrictedOnlyLinksCount: 0,
      deadlineReached: false
    },
    items: [
      {
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: '4161537',
        status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
        redacted: false,
        displayTitle: 'Spec'
      }
    ]
  };

  assert.equal(parseResolverResponse(baseValidReady).kind, 'LOADED');

  // 1. READY with empty items array -> ERROR
  assert.equal(
    parseResolverResponse({ ...baseValidReady, items: [] }).kind,
    'ERROR',
    'F-5: READY with empty items must fail closed'
  );

  // 2. READY with only EXTERNAL_HOST items (0 internal items) -> ERROR
  assert.equal(
    parseResolverResponse({
      ...baseValidReady,
      items: [
        {
          resourceType: RESOURCE_TYPE.EXTERNAL,
          status: ITEM_VERIFICATION_STATUS.EXTERNAL_HOST,
          redacted: false,
          displayTitle: 'External Link (example.com)'
        }
      ]
    }).kind,
    'ERROR',
    'F-5: READY with only EXTERNAL_HOST items must fail closed'
  );

  // 3. READY for non-assignee with restrictedOnlyLinksCount > 0 -> ERROR
  assert.equal(
    parseResolverResponse({
      ...baseValidReady,
      viewerIsAssignee: false,
      coverage: { ...baseValidReady.coverage, restrictedOnlyLinksCount: 1 }
    }).kind,
    'ERROR',
    'F-5: Non-assignee READY with restrictedOnlyLinksCount > 0 must fail closed'
  );

  // 4. READY for assignee self-check with restrictedOnlyLinksCount > 0 -> LOADED (matches aggregator.js)
  assert.equal(
    parseResolverResponse({
      ...baseValidReady,
      viewerIsAssignee: true,
      coverage: { ...baseValidReady.coverage, restrictedOnlyLinksCount: 1 }
    }).kind,
    'LOADED'
  );

  // 5. READY with omitted remoteLinksFetched -> ERROR
  const missingRemoteLinksFlag = {
    ...baseValidReady,
    coverage: { ...baseValidReady.coverage }
  };
  delete missingRemoteLinksFlag.coverage.remoteLinksFetched;
  assert.equal(
    parseResolverResponse(missingRemoteLinksFlag).kind,
    'ERROR',
    'F-5: READY without explicit remoteLinksFetched === true must fail closed'
  );

  // 6. READY with contradictory non-accessible internal item -> ERROR
  assert.equal(
    parseResolverResponse({
      ...baseValidReady,
      items: [
        ...baseValidReady.items,
        {
          resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
          resourceId: '4161538',
          status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT,
          redacted: true,
          displayTitle: REDACTED_LABELS.CONFLUENCE_PAGE
        }
      ]
    }).kind,
    'ERROR'
  );
});

test('Pagination Nuance: clearProjectRequests across multiple keyset-cursor KVS pages deletes/migrates/skips safely with zero skipped records and zero infinite loops', async () => {
  // Scenario 1: 25 deletable records across 2 batches (20 + 5) using keyset (LastEvaluatedKey) cursor
  const { store: s1, getBucket: b1 } = createKeysetFakeStore();
  for (let i = 1; i <= 25; i += 1) {
    await s1.createRequestIfAbsentOrReopen({
      issueId: String(30000 + i),
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(60000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-admin',
      postComment: false
    });
  }

  const makeCleanupJira = ({ movedIds = new Set(), hiddenIds = new Set(), failOnId = null } = {}) => ({
    async getMyPermissions() {
      return {
        status: 200,
        ok: true,
        body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } }
      };
    },
    async searchJql(payload) {
      const m = payload.jql.match(/id in \(([^)]+)\)/);
      const ids = m ? m[1].split(',') : [];
      return {
        status: 200,
        ok: true,
        body: {
          issues: ids
            .filter((id) => !hiddenIds.has(id))
            .map((id) => ({
              id,
              fields: { project: { id: movedIds.has(id) ? '20000' : '10000' } }
            })),
          isLast: true
        }
      };
    },
    async getIssueProject(issueId) {
      if (failOnId && issueId === failOnId) {
        return { status: 500, ok: false, body: { message: 'Transient error' } };
      }
      if (hiddenIds.has(issueId)) {
        return { status: 403, ok: false, body: { message: 'Forbidden' } };
      }
      return {
        status: 200,
        ok: true,
        body: { id: issueId, fields: { project: { id: movedIds.has(issueId) ? '20000' : '10000' } } }
      };
    }
  });

  const batch1 = await clearProjectRequestsService({
    req: makeProjectReq('acct-admin', { confirm: true }),
    asUserJiraClient: makeCleanupJira(),
    kvsStore: s1
  });
  assert.equal(batch1.cleanupScope, CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED);
  assert.equal(batch1.deletedCount, 20);
  assert.equal(batch1.hasMore, true);
  assert.ok(batch1.nextCursor);

  const batch2 = await clearProjectRequestsService({
    req: makeProjectReq('acct-admin', { confirm: true, cursor: batch1.nextCursor }),
    asUserJiraClient: makeCleanupJira(),
    kvsStore: s1
  });
  assert.equal(batch2.deletedCount, 5, 'Keyset cursor after Batch 1 deletions must reach all 5 remaining records');
  assert.equal(batch2.hasMore, false);
  assert.equal(batch2.nextCursor, null);
  assert.equal(b1().size, 0);

  // Scenario 2: 20 hidden records in Batch 1 (newest) + 5 deletable in Batch 2 (oldest) -> zero infinite loop, zero unsafe deletes
  const { store: s2, getBucket: b2 } = createKeysetFakeStore();
  const hiddenSet = new Set();
  const movedSet = new Set(['40001']);
  // Seed oldest 5 deletable/moved first, then 20 newer hidden records so DESC sort places all 20 hidden on Page 1
  for (let i = 1; i <= 5; i += 1) {
    await s2.createRequestIfAbsentOrReopen({
      issueId: String(40000 + i),
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(70000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-admin',
      postComment: false
    });
  }
  for (let i = 6; i <= 25; i += 1) {
    const hid = String(40000 + i);
    hiddenSet.add(hid);
    await s2.createRequestIfAbsentOrReopen({
      issueId: hid,
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(70000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-admin',
      postComment: false
    });
  }

  const mixB1 = await clearProjectRequestsService({
    req: makeProjectReq('acct-admin', { confirm: true }),
    asUserJiraClient: makeCleanupJira({ hiddenIds: hiddenSet, movedIds: movedSet }),
    kvsStore: s2
  });
  assert.equal(mixB1.deletedCount, 0);
  assert.equal(mixB1.migratedMovedCount, 0);
  assert.equal(mixB1.hasMore, true);
  assert.ok(mixB1.nextCursor);

  const mixB2 = await clearProjectRequestsService({
    req: makeProjectReq('acct-admin', { confirm: true, cursor: mixB1.nextCursor }),
    asUserJiraClient: makeCleanupJira({ hiddenIds: hiddenSet, movedIds: movedSet }),
    kvsStore: s2
  });
  assert.equal(mixB2.deletedCount, 4);
  assert.equal(mixB2.migratedMovedCount, 1);
  assert.equal(mixB2.hasMore, false);
  assert.equal(mixB2.nextCursor, null);
  assert.equal(b2().size, 21, '20 hidden records preserved + 1 moved record migrated to project 20000');

  // Scenario 3: Batch 2 hits transient verificationFailed -> holds Batch 2 keyset cursor so retry completes cleanly
  const { store: s3, getBucket: b3 } = createKeysetFakeStore();
  for (let i = 1; i <= 25; i += 1) {
    await s3.createRequestIfAbsentOrReopen({
      issueId: String(50000 + i),
      projectId: '10000',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: String(80000 + i),
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-admin',
      postComment: false
    });
  }
  const failB1 = await clearProjectRequestsService({
    req: makeProjectReq('acct-admin', { confirm: true }),
    asUserJiraClient: makeCleanupJira(),
    kvsStore: s3
  });
  assert.equal(failB1.deletedCount, 20);
  assert.ok(failB1.nextCursor);

  const failB2 = await clearProjectRequestsService({
    req: makeProjectReq('acct-admin', { confirm: true, cursor: failB1.nextCursor }),
    asUserJiraClient: makeCleanupJira({ failOnId: '50001' }),
    kvsStore: s3,
    budgetController: createBudgetController({ startedAt: BASE_NOW_MS, nowFn: () => BASE_NOW_MS })
  });
  assert.equal(failB2.deletedCount, 4);
  assert.equal(failB2.verificationFailed, true);
  assert.equal(failB2.hasMore, true);
  assert.equal(failB2.nextCursor, failB1.nextCursor, 'Must hold Batch 2 starting cursor on verificationFailed');

  const retryB2 = await clearProjectRequestsService({
    req: makeProjectReq('acct-admin', { confirm: true, cursor: failB2.nextCursor }),
    asUserJiraClient: makeCleanupJira(),
    kvsStore: s3
  });
  assert.equal(retryB2.deletedCount, 1);
  assert.equal(retryB2.verificationFailed, false);
  assert.equal(retryB2.hasMore, false);
  assert.equal(retryB2.nextCursor, null);
  assert.equal(b3().size, 0);
});
