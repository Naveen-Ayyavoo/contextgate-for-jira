import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMMENT_STATE,
  DISCOVERY_STATUS,
  ERROR_CODE,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  REDACTED_LABELS,
  REQUEST_STATUS,
  RESOURCE_TYPE,
  SUPERSEDED_REASON
} from '../src/contracts/constants.js';
import { createKvsStore, ENTITY_NAME, INDEX_BY_ISSUE } from '../src/remediation/kvsStore.js';
import { signActionRef } from '../src/security/actionRef.js';
import { createResolverHandlers } from '../src/resolvers/index.js';
import { evaluateIssueReadinessPipeline } from '../src/resolvers/pipeline.js';
import {
  cancelAccessRequestService,
  createAccessRequestService,
  reconcileAndProjectIssueRequests
} from '../src/remediation/service.js';

const SITE_HOST = 'example-site.atlassian.net';
const TEST_SECRET = 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2';
const BASE_NOW_MS = 1_766_100_000_000;

/**
 * Deterministic in-memory fake matching @forge/kvs@2.1.5 Custom Entity + conditional transact().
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

function createFakeKvsStore({
  secret = TEST_SECRET,
  failNextCommentUpdate = false,
  beforeTransactHook = null
} = {}) {
  const entities = new Map();
  const secrets = new Map([[ 'sys:action-ref-key', secret ]]);
  let idSeq = 0;
  let tsSeq = 0;
  let commentUpdateFailRemaining = failNextCommentUpdate ? 1 : 0;

  function getBucket(name) {
    if (!entities.has(name)) entities.set(name, new Map());
    return entities.get(name);
  }

  const fakeClient = {
    _entities: entities,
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
          if (beforeTransactHook) {
            await beforeTransactHook({ ops });
          }
          for (const op of ops) {
            if (op.type === 'check') continue;
            if (
              commentUpdateFailRemaining > 0 &&
              op.type === 'set' &&
              op.value.commentState &&
              op.value.commentState !== COMMENT_STATE.PENDING_POST &&
              op.value.commentState !== COMMENT_STATE.NOT_REQUESTED
            ) {
              commentUpdateFailRemaining -= 1;
              const err = new Error('Simulated transient KVS failure');
              err.status = 503;
              throw err;
            }
            for (const [k, v] of Object.entries(op.value || {})) {
              if (typeof v === 'string' && v.trim().length === 0) {
                const err = new Error(`Empty property ${k}`);
                err.status = 422;
                throw err;
              }
            }
          }
          for (const op of ops) {
            const bucket = getBucket(op.entityCfg.entityName);
            const current = bucket.get(op.key);
            if (!evaluateFilter(current, op.entityCfg.conditions)) {
              throw makeConditionError('CONDITIONAL_CHECK_FAILED');
            }
          }
          for (const op of ops) {
            if (op.type === 'check') continue;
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

  const store = createKvsStore({
    kvsClient: fakeClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    SortEnum: FakeSort,
    randomUuid: () => `req-${++idSeq}`,
    nowFn: () => new Date(BASE_NOW_MS + ++tsSeq * 1000).toISOString()
  });

  return { store, fakeClient };
}

function makeIssueBody({
  issueId = '10058',
  issueKey = 'MOBL-58',
  projectId = '10000',
  assignee = { accountId: 'acct-assignee', displayName: 'Standard Assignee' },
  reporter = { accountId: 'acct-reporter', displayName: 'Issue Reporter' },
  description = null,
  issuelinks = []
} = {}) {
  return {
    id: issueId,
    key: issueKey,
    fields: {
      project: { id: projectId },
      assignee,
      reporter,
      description,
      issuelinks
    }
  };
}

function makeReq({
  accountId = 'acct-assignor',
  issueId = '10058',
  projectId = '10000',
  payload = {}
} = {}) {
  return {
    context: {
      accountId,
      siteUrl: `https://${SITE_HOST}`,
      extension: {
        issue: { id: issueId, key: 'MOBL-58' },
        project: { id: projectId }
      }
    },
    payload
  };
}

function createMockClients({
  issue = makeIssueBody(),
  remoteLinks = [
    {
      object: {
        url: `https://${SITE_HOST}/wiki/spaces/SEC/pages/4161537/Top-Secret-Auth-Spec`
      }
    }
  ],
  comments = [],
  remoteLinksStatus = 200,
  commentsTotal = null,
  issueStatus = 200,
  isProjectAdmin = false,
  allowedJiraIssues = [10058],
  confluenceViewerPageStatus = 200,
  confluenceViewerPageBody = {
    id: '4161537',
    title: 'Top Secret Auth Spec',
    spaceId: 'space-sec',
    ownerId: 'acct-page-owner'
  },
  confluencePermHasAccess = false,
  confluencePermStatus = 200,
  confluencePermErrorType = null,
  postCommentHandler = null
} = {}) {
  let postCommentCalls = 0;
  let lastCommentBody = null;
  let asAppConfluenceCalls = 0;
  let asAppJiraCalls = 0;

  const asUserJiraClient = {
    async getIssue() {
      return { status: issueStatus, ok: issueStatus === 200, body: issueStatus === 200 ? issue : { message: 'Forbidden' } };
    },
    async getRemoteLinks() {
      return { status: remoteLinksStatus, ok: remoteLinksStatus === 200, body: remoteLinksStatus === 200 ? remoteLinks : {} };
    },
    async getCommentsPage() {
      return {
        status: 200,
        ok: true,
        body: { total: commentsTotal ?? comments.length, comments }
      };
    },
    async getMyPermissions() {
      return {
        status: 200,
        ok: true,
        body: { permissions: { ADMINISTER_PROJECTS: { havePermission: isProjectAdmin } } }
      };
    },
    async postComment(issueId, adfBody, opts) {
      postCommentCalls += 1;
      lastCommentBody = adfBody;
      if (postCommentHandler) {
        return postCommentHandler(issueId, adfBody, opts);
      }
      return { status: 201, ok: true, body: { id: `cmt-${postCommentCalls}` } };
    }
  };

  const asAppJiraClient = {
    async checkBulkPermissions() {
      asAppJiraCalls += 1;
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
  };

  const asUserConfluenceClient = {
    async getPage(pageId) {
      return {
        status: confluenceViewerPageStatus,
        ok: confluenceViewerPageStatus === 200,
        body:
          confluenceViewerPageStatus === 200
            ? { ...confluenceViewerPageBody, id: String(pageId) }
            : { message: 'Not Found' }
      };
    },
    async checkPermission() {
      if (confluencePermErrorType === 'THROW_TIMEOUT') {
        const err = new Error('Timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      return {
        status: confluencePermStatus,
        ok: confluencePermStatus === 200,
        body:
          confluencePermStatus === 200
            ? {
                hasPermission: confluencePermHasAccess,
                errors: confluencePermHasAccess
                  ? []
                  : [{ message: { key: 'content.permission.check.user.no.content.permission' } }]
              }
            : { message: 'Error' }
      };
    },
    async getSpacePermissions() {
      return { status: 200, ok: true, body: { results: [] } };
    }
  };

  const asAppConfluenceClient = {
    async checkPermission() {
      asAppConfluenceCalls += 1;
      if (confluencePermErrorType === 'THROW_TIMEOUT') {
        const err = new Error('Timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      return {
        status: confluencePermStatus,
        ok: confluencePermStatus === 200,
        body:
          confluencePermStatus === 200
            ? {
                hasPermission: confluencePermHasAccess,
                errors: confluencePermHasAccess
                  ? []
                  : [{ message: { key: 'content.permission.check.user.no.content.permission' } }]
              }
            : { message: 'Error' }
      };
    }
  };

  return {
    asUserJiraClient,
    asAppJiraClient,
    asUserConfluenceClient,
    asAppConfluenceClient,
    stats: () => ({
      postCommentCalls,
      lastCommentBody,
      asAppConfluenceCalls,
      asAppJiraCalls
    })
  };
}

test('Inc 8: authorized request creation persists OPEN KVS record, posts audience-safe neutral Jira comment, and never leaks metadata or unverified mentions', async () => {
  const { store, fakeClient } = createFakeKvsStore();
  const clients = createMockClients();

  const evalRes = await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignor' }),
    ...clients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS
  });

  assert.equal(evalRes.overallStatus, OVERALL_READINESS_STATUS.ACTION_REQUIRED);
  const blockedItem = evalRes.items[0];
  assert.ok(blockedItem.actionRef, 'Blocked eligible Confluence page must receive opaque actionRef');

  const createRes = await createAccessRequestService({
    req: makeReq({
      accountId: 'acct-assignor',
      payload: { actionRef: blockedItem.actionRef, postComment: true }
    }),
    ...clients,
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 5000
  });

  assert.equal(createRes.created, true);
  assert.equal(createRes.duplicate, false);
  assert.equal(createRes.commentState, COMMENT_STATE.POSTED);
  assert.equal(createRes.request.status, REQUEST_STATUS.OPEN);
  assert.equal(createRes.request.version, 2); // v1 create + v2 commentState=POSTED
  assert.equal(createRes.request.displayTitle, 'Top Secret Auth Spec');
  assert.equal(createRes.request.redacted, false);
  assert.equal(createRes.request.canCancel, true);
  assert.equal(createRes.request.notificationDeliveryVerified, false);

  // Neutral Jira comment audit: zero title, URL/slug, pageId, spaceId, error key, or unverified owner mention
  const { postCommentCalls, lastCommentBody } = clients.stats();
  assert.equal(postCommentCalls, 1);
  const commentJson = JSON.stringify(lastCommentBody);
  assert.match(commentJson, /acct-assignee/);
  assert.match(commentJson, new RegExp(createRes.request.requestId));
  assert.doesNotMatch(
    commentJson,
    /Top Secret Auth Spec|Top-Secret-Auth-Spec|4161537|space-sec|acct-page-owner|acct-reporter|no\.content\.permission/i
  );

  // KVS minimization check: zero titles/URLs/notes stored
  const storedValues = [...fakeClient._entities.get(ENTITY_NAME).values()];
  assert.equal(storedValues.length, 1);
  assert.doesNotMatch(JSON.stringify(storedValues[0]), /Top Secret Auth Spec|Top-Secret-Auth-Spec|space-sec/i);
});

test('Inc 8: unauthorized callers, forged payloads, tampered/replayed actionRefs, and lost viewer access fail closed', async () => {
  const { store } = createFakeKvsStore();
  const validRef = signActionRef(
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

  // 1. Unauthorized caller (asUser issue GET 403) -> 403, 0 asApp/KVS calls
  const unauthClients = createMockClients({ issueStatus: 403 });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: validRef, postComment: false } }),
        ...unauthClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );
  assert.equal(unauthClients.stats().asAppConfluenceCalls, 0);

  // 2. Forged client-supplied resourceId / targetAccountId / note -> 400 BAD_REQUEST
  const normalClients = createMockClients();
  for (const badPayload of [
    { actionRef: validRef, postComment: false, resourceId: '99999' },
    { actionRef: validRef, postComment: false, targetAccountId: 'acct-victim' },
    { actionRef: validRef, postComment: false, note: 'Secret pasted note' },
    { actionRef: validRef, postComment: 'yes' },
    { actionRef: '', postComment: false }
  ]) {
    await assert.rejects(
      () =>
        createAccessRequestService({
          req: makeReq({ accountId: 'acct-assignor', payload: badPayload }),
          ...normalClients,
          kvsStore: store,
          nowFn: () => BASE_NOW_MS + 1000
        }),
      (err) => err.httpStatus === 400 && err.code === ERROR_CODE.BAD_REQUEST
    );
  }

  // 3. Tampered actionRef -> 403 FORBIDDEN
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: `${validRef}x`, postComment: false } }),
        ...normalClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );

  // 4. Replayed by another viewer -> 403 FORBIDDEN
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-other-user', payload: { actionRef: validRef, postComment: false } }),
        ...normalClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );

  // 5. Replayed on another issue -> 403 FORBIDDEN
  const otherIssueClients = createMockClients({
    issue: makeIssueBody({ issueId: '10099', issueKey: 'MOBL-99' })
  });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', issueId: '10099', payload: { actionRef: validRef, postComment: false } }),
        ...otherIssueClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );

  // 6. Non-assignee viewer lost Confluence page read access before mutation -> 403 FORBIDDEN, 0 asApp calls
  const lostAccessClients = createMockClients({ confluenceViewerPageStatus: 403 });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: validRef, postComment: true } }),
        ...lostAccessClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );
  assert.equal(lostAccessClients.stats().asAppConfluenceCalls, 0);
  assert.equal(lostAccessClients.stats().postCommentCalls, 0);
});

test('Inc 8: concurrent duplicate submissions produce exactly one winner and at most one Jira comment POST', async () => {
  const { store } = createFakeKvsStore();
  const clients = createMockClients();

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

  const req = makeReq({
    accountId: 'acct-assignor',
    payload: { actionRef: ref, postComment: true }
  });

  const [r1, r2] = await Promise.all([
    createAccessRequestService({ req, ...clients, kvsStore: store, nowFn: () => BASE_NOW_MS + 1000 }),
    createAccessRequestService({ req, ...clients, kvsStore: store, nowFn: () => BASE_NOW_MS + 1000 })
  ]);

  const created = [r1, r2].filter((r) => r.created);
  const duplicates = [r1, r2].filter((r) => r.duplicate);
  assert.equal(created.length, 1, 'Exactly one concurrent submitter must win');
  assert.equal(duplicates.length, 1, 'Race loser must receive duplicate=true');
  assert.equal(duplicates[0].request.requestId, created[0].request.requestId);
  assert.equal(clients.stats().postCommentCalls, 1, 'Race loser MUST NOT post a duplicate Jira comment');
});

test('Inc 8: expired actionRef, reassignment, link removal, and already-accessible resources fail with deterministic 409 codes', async () => {
  const { store } = createFakeKvsStore();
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

  // 1. Expired actionRef (> 15 minutes) -> 409 STALE_ACTION
  const clients = createMockClients();
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: ref, postComment: false } }),
        ...clients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 16 * 60 * 1000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.STALE_ACTION
  );

  // 2. Reassignment before submission -> 409 ASSIGNEE_CHANGED
  const reassignedClients = createMockClients({
    issue: makeIssueBody({ assignee: { accountId: 'acct-new-assignee', displayName: 'New Assignee' } })
  });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: ref, postComment: false } }),
        ...reassignedClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.ASSIGNEE_CHANGED
  );

  // 3. Link removed before submission -> 409 LINK_REMOVED
  const unlinkedClients = createMockClients({ remoteLinks: [] });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: ref, postComment: false } }),
        ...unlinkedClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.LINK_REMOVED
  );

  // 4. Already accessible before submission -> auto-resolves any OPEN slot and throws 409 ALREADY_ACCESSIBLE
  const openSeed = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const accessibleClients = createMockClients({ confluencePermHasAccess: true });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: ref, postComment: true } }),
        ...accessibleClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 2000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.ALREADY_ACCESSIBLE
  );
  assert.equal(accessibleClients.stats().postCommentCalls, 0);
  const resolvedSlot = await store.getRequestBySlot(openSeed.slotKey);
  assert.equal(resolvedSlot.status, REQUEST_STATUS.REVERIFIED_RESOLVED);
});

test('Inc 8: cancelAccessRequest enforces requester/Project-Admin authorization, live project isolation, cross-issue isolation, and version conflicts', async () => {
  const { store } = createFakeKvsStore();
  const seed = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  // 1. Different non-admin user CANNOT cancel -> 403 FORBIDDEN
  const nonAdminClients = createMockClients({ isProjectAdmin: false });
  await assert.rejects(
    () =>
      cancelAccessRequestService({
        req: makeReq({
          accountId: 'acct-bystander',
          payload: { requestId: seed.record.requestId, expectedVersion: 1 }
        }),
        ...nonAdminClients,
        kvsStore: store
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );

  // 2. Cross-issue cancel attempt -> 404 NOT_FOUND
  const otherIssueClients = createMockClients({
    issue: makeIssueBody({ issueId: '10099', issueKey: 'MOBL-99' })
  });
  await assert.rejects(
    () =>
      cancelAccessRequestService({
        req: makeReq({
          accountId: 'acct-assignor',
          issueId: '10099',
          payload: { requestId: seed.record.requestId, expectedVersion: 1 }
        }),
        ...otherIssueClients,
        kvsStore: store
      }),
    (err) => err.httpStatus === 404 && err.code === ERROR_CODE.NOT_FOUND
  );

  // 3. Stale expectedVersion -> 409 STATE_CONFLICT
  await assert.rejects(
    () =>
      cancelAccessRequestService({
        req: makeReq({
          accountId: 'acct-assignor',
          payload: { requestId: seed.record.requestId, expectedVersion: 99 }
        }),
        ...nonAdminClients,
        kvsStore: store
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.STATE_CONFLICT
  );

  // 4. Current-project Project Admin CAN cancel another user's OPEN request
  const adminClients = createMockClients({ isProjectAdmin: true });
  const cancelled = await cancelAccessRequestService({
    req: makeReq({
      accountId: 'acct-project-admin',
      payload: { requestId: seed.record.requestId, expectedVersion: 1 }
    }),
    ...adminClients,
    kvsStore: store
  });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.request.status, REQUEST_STATUS.CANCELLED);
  assert.equal(cancelled.request.version, 2);
  assert.equal(cancelled.request.canCancel, false);

  // 5. Cancelling an already-CANCELLED request -> 409 STATE_CONFLICT
  await assert.rejects(
    () =>
      cancelAccessRequestService({
        req: makeReq({
          accountId: 'acct-assignor',
          payload: { requestId: seed.record.requestId, expectedVersion: 2 }
        }),
        ...adminClients,
        kvsStore: store
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.STATE_CONFLICT
  );
});

test('Inc 8: comment 403 denial, 400 definite failure, abort-ignoring timeout (0 retries), and KVS post-comment write failure are handled honestly', async () => {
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

  // 1. Jira comment 403 -> SKIPPED_NO_PERMISSION (1 call, 0 retries)
  const { store: s1 } = createFakeKvsStore();
  const c403 = createMockClients({
    postCommentHandler: async () => ({ status: 403, ok: false, body: { message: 'No ADD_COMMENTS' } })
  });
  const r403 = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: ref, postComment: true } }),
    ...c403,
    kvsStore: s1,
    nowFn: () => BASE_NOW_MS + 1000
  });
  assert.equal(r403.created, true);
  assert.equal(r403.commentState, COMMENT_STATE.SKIPPED_NO_PERMISSION);
  assert.equal(c403.stats().postCommentCalls, 1);

  // 2. Jira comment 400 -> FAILED_DEFINITE
  const { store: s2 } = createFakeKvsStore();
  const c400 = createMockClients({
    postCommentHandler: async () => ({ status: 400, ok: false, body: { message: 'Bad ADF' } })
  });
  const r400 = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: ref, postComment: true } }),
    ...c400,
    kvsStore: s2,
    nowFn: () => BASE_NOW_MS + 1000
  });
  assert.equal(r400.commentState, COMMENT_STATE.FAILED_DEFINITE);
  assert.equal(c400.stats().postCommentCalls, 1);

  // 3. Jira comment timeout (abort-ignoring transport) -> UNCERTAIN_TIMEOUT with 0 automatic retries
  const liveNow = Date.now();
  const liveRef = signActionRef(
    {
      viewerAccountId: 'acct-assignor',
      issueId: '10058',
      targetAssigneeAccountId: 'acct-assignee',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '4161537'
    },
    TEST_SECRET,
    { nowMs: liveNow }
  );
  const { store: s3 } = createFakeKvsStore();
  let slowSettled = null;
  const cTimeout = createMockClients({
    postCommentHandler: () => {
      const p = new Promise((resolve) =>
        setTimeout(() => resolve({ status: 201, ok: true, body: { id: 'late-cmt' } }), 80)
      );
      slowSettled = p;
      return p;
    }
  });
  const rTimeout = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: liveRef, postComment: true } }),
    ...cTimeout,
    kvsStore: s3,
    requestTimeoutMs: 15,
    nowFn: () => Date.now()
  });
  assert.equal(rTimeout.created, true);
  assert.equal(rTimeout.commentState, COMMENT_STATE.UNCERTAIN_TIMEOUT);
  assert.equal(rTimeout.request.status, REQUEST_STATUS.OPEN);
  assert.equal(cTimeout.stats().postCommentCalls, 1, 'Uncertain comment timeout MUST NEVER retry');
  await slowSettled;

  // 4. KVS update failure after 201 comment -> stays PENDING_POST without crashing or retrying POST /comment
  const { store: s4 } = createFakeKvsStore({ failNextCommentUpdate: true });
  const cKvsFail = createMockClients();
  const rKvsFail = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: ref, postComment: true } }),
    ...cKvsFail,
    kvsStore: s4,
    nowFn: () => BASE_NOW_MS + 1000
  });
  assert.equal(rKvsFail.created, true);
  assert.equal(rKvsFail.commentState, COMMENT_STATE.PENDING_POST);
  assert.equal(cKvsFail.stats().postCommentCalls, 1);
});

test('Inc 8: full detect -> request -> manual grant -> Re-verify resolves to REVERIFIED_RESOLVED, and redacts across viewers', async () => {
  const { store } = createFakeKvsStore();

  // Step 1: Assignor evaluates MOBL-58 (1 restricted page 4161537)
  const blockedClients = createMockClients({ confluencePermHasAccess: false });
  const eval1 = await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignor' }),
    ...blockedClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS
  });
  assert.equal(eval1.overallStatus, OVERALL_READINESS_STATUS.ACTION_REQUIRED);
  assert.equal(eval1.openRequests.length, 0);

  // Step 2: Assignor creates governed access request
  const created = await createAccessRequestService({
    req: makeReq({
      accountId: 'acct-assignor',
      payload: { actionRef: eval1.items[0].actionRef, postComment: true }
    }),
    ...blockedClients,
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 2000
  });
  assert.equal(created.created, true);

  // Step 3: Blocked Assignee views panel BEFORE grant -> metadata MUST be redacted in BOTH items and openRequests!
  const assigneeBlockedClients = createMockClients({
    confluenceViewerPageStatus: 403,
    confluencePermHasAccess: false
  });
  const assigneeEvalBlocked = await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignee' }),
    ...assigneeBlockedClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 4000
  });
  assert.equal(assigneeEvalBlocked.overallStatus, OVERALL_READINESS_STATUS.ACTION_REQUIRED);
  assert.equal(assigneeEvalBlocked.openRequests.length, 1);
  assert.equal(assigneeEvalBlocked.openRequests[0].status, REQUEST_STATUS.OPEN);
  assert.equal(assigneeEvalBlocked.openRequests[0].redacted, true);
  assert.equal(assigneeEvalBlocked.openRequests[0].displayTitle, REDACTED_LABELS.CONFLUENCE_PAGE);
  assert.equal(assigneeEvalBlocked.openRequests[0].canCancel, false);
  assert.doesNotMatch(
    JSON.stringify(assigneeEvalBlocked),
    /Top Secret Auth Spec|Top-Secret-Auth-Spec|4161537|space-sec/i
  );

  // Step 4: Manual permission grant in Confluence -> Assignor clicks Re-verify
  const grantedClients = createMockClients({ confluencePermHasAccess: true });
  const evalAfterGrant = await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignor' }),
    ...grantedClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 10_000
  });
  assert.equal(evalAfterGrant.overallStatus, OVERALL_READINESS_STATUS.READY);
  assert.equal(evalAfterGrant.openRequests.length, 1);
  assert.equal(evalAfterGrant.openRequests[0].status, REQUEST_STATUS.REVERIFIED_RESOLVED);
  assert.ok(evalAfterGrant.openRequests[0].resolvedAt);
  assert.equal(evalAfterGrant.openRequests[0].canCancel, false);
  assert.equal(evalAfterGrant.openRequests[0].displayTitle, 'Top Secret Auth Spec');

  // Step 5: Assignee verifies after grant -> sees READY and REVERIFIED_RESOLVED with authorized title
  const assigneeGrantedClients = createMockClients({ confluencePermHasAccess: true });
  const assigneeEvalGranted = await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignee' }),
    ...assigneeGrantedClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 12_000
  });
  assert.equal(assigneeEvalGranted.overallStatus, OVERALL_READINESS_STATUS.READY);
  assert.equal(assigneeEvalGranted.openRequests[0].status, REQUEST_STATUS.REVERIFIED_RESOLVED);
  assert.equal(assigneeEvalGranted.openRequests[0].displayTitle, 'Top Secret Auth Spec');
});

test('Inc 8: partial discovery and uncertain/error verdicts NEVER auto-resolve or prematurely supersede OPEN requests; reassignment, link removal, and moved-project healing reconcile accurately', async () => {
  const { store } = createFakeKvsStore();
  const seed = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  // 1. Partial discovery (remoteLinks failed -> empty discovered set) MUST NOT supersede as LINK_REMOVED
  const partialClients = createMockClients({ remoteLinksStatus: 500 });
  const evalPartial = await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignor' }),
    ...partialClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 1000
  });
  assert.equal(evalPartial.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
  assert.equal((await store.getRequestBySlot(seed.slotKey)).status, REQUEST_STATUS.OPEN);
  // AUD-006: When link is not discovered/verified by viewer, KVS stays OPEN while openRequests omits unverified link
  assert.equal(evalPartial.openRequests.length, 0);

  // 2. Confluence API 503 error / ambiguous 404 MUST NOT resolve OPEN request
  const errClients = createMockClients({ confluencePermStatus: 503 });
  await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignor' }),
    ...errClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 2000
  });
  assert.equal((await store.getRequestBySlot(seed.slotKey)).status, REQUEST_STATUS.OPEN);

  // 3. Issue moved to Project 20000 -> reconciler heals projectId cleanly to 20000 while keeping OPEN
  const movedClients = createMockClients({
    issue: makeIssueBody({ projectId: '20000' })
  });
  await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignor', projectId: '20000' }),
    ...movedClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 3000
  });
  const afterMove = await store.getRequestBySlot(seed.slotKey);
  assert.equal(afterMove.projectId, '20000');
  assert.equal(afterMove.status, REQUEST_STATUS.OPEN);

  // 4. Viewer-scoped absence of link (even under viewer-scoped COMPLETE discovery) MUST conservatively
  //    retain OPEN with linkNotInViewerDiscovery=true (G16), while reassignment supersedes cleanly.
  const removedLinkClients = createMockClients({
    issue: makeIssueBody({ projectId: '20000' }),
    remoteLinks: []
  });
  const evalRemoved = await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignor', projectId: '20000' }),
    ...removedLinkClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 4000
  });
  const afterRemove = await store.getRequestBySlot(seed.slotKey);
  assert.equal(afterRemove.status, REQUEST_STATUS.OPEN);
  // AUD-006: Undiscovered link is omitted from openRequests (zero hidden-resource disclosure) while preserved OPEN in KVS
  assert.equal(evalRemoved.openRequests.length, 0);

  // 5. Reassign issue -> supersedes OPEN to SUPERSEDED (ASSIGNEE_CHANGED)
  const reassignedClients = createMockClients({
    issue: makeIssueBody({
      projectId: '20000',
      assignee: { accountId: 'acct-someone-else', displayName: 'Someone Else' }
    })
  });
  await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignor', projectId: '20000' }),
    ...reassignedClients,
    getActionRefSecret: () => store.getOrCreateActionRefSecret(),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 5000
  });
  const afterReassign = await store.getRequestBySlot(seed.slotKey);
  assert.equal(afterReassign.status, REQUEST_STATUS.SUPERSEDED);
  assert.equal(afterReassign.supersededReason, SUPERSEDED_REASON.ASSIGNEE_CHANGED);
});

test('Inc 8: assignee self-check on linked jira_issue request does not wrongly supersede as LINK_REMOVED when Jira hides unreadable issuelink', async () => {
  const { store } = createFakeKvsStore();
  const seed = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.JIRA_ISSUE,
    resourceId: '47661',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });

  // Assignee views issue: Jira natively omits restricted issuelink 47661 from asUser() issuelinks
  const res = await reconcileAndProjectIssueRequests({
    context: {
      viewerAccountId: 'acct-assignee',
      issueId: '10058',
      issueKey: 'MOBL-58',
      projectId: '10000',
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      viewerIsAssignee: true
    },
    discovery: { confluencePages: [], linkedJiraIssues: [] },
    verification: {
      primaryIssueAccess: { status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE },
      items: []
    },
    discoveryStatus: DISCOVERY_STATUS.COMPLETE,
    kvsStore: store,
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } };
      }
    },
    nowIso: new Date(BASE_NOW_MS).toISOString()
  });

  const rec = await store.getRequestBySlot(seed.slotKey);
  assert.equal(rec.status, REQUEST_STATUS.OPEN, 'Assignee view must NOT supersede jira_issue request as LINK_REMOVED');
  // AUD-006: Hidden linked Jira issue omitted by Jira must NOT be disclosed in openRequests to assignee
  assert.equal(res.openRequests.length, 0);
});

test('Inc 8: resolver handlers wire createAccessRequest and cancelAccessRequest with safe normalized errors and assignee self-request', async () => {
  const { store } = createFakeKvsStore();

  // Mock Forge API for createResolverHandlers
  const fakeApi = {
    asUser: () => ({
      async requestJira(url, opts = {}) {
        const s = String(url);
        if (opts.method === 'POST' && s.includes('/comment')) {
          return { status: 201, ok: true, text: async () => JSON.stringify({ id: 'cmt-99' }) };
        }
        if (s.includes('/remotelink')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                { object: { url: `https://${SITE_HOST}/wiki/spaces/SEC/pages/4161537/Spec` } }
              ])
          };
        }
        if (s.includes('/comment')) {
          return { status: 200, ok: true, text: async () => JSON.stringify({ total: 0, comments: [] }) };
        }
        if (s.includes('/mypermissions')) {
          return {
            status: 200,
            ok: true,
            text: async () => JSON.stringify({ permissions: { ADMINISTER_PROJECTS: { havePermission: false } } })
          };
        }
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify(makeIssueBody())
        };
      },
      async requestConfluence(url) {
        const s = String(url);
        if (s.includes('/permission/check')) {
          return {
            status: 200,
            ok: true,
            text: async () => JSON.stringify({ hasPermission: false, errors: [] })
          };
        }
        return { status: 403, ok: false, text: async () => JSON.stringify({ message: 'Forbidden' }) };
      }
    }),
    asApp: () => ({
      async requestJira(url) {
        const s = String(url);
        if (s.includes('/rest/api/3/user/bulk')) {
          const parsedUrl = new URL(`https://${SITE_HOST}${s}`);
          const ids = parsedUrl.searchParams.getAll('accountId');
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify({ values: ids.map((id) => ({ accountId: id, active: true })) })
          };
        }
        return { status: 200, ok: true, text: async () => JSON.stringify({ projectPermissions: [] }) };
      },
      async requestConfluence() {
        throw new Error('Assignee self-request must not call asApp Confluence');
      }
    })
  };

  const handlers = createResolverHandlers({
    apiClient: fakeApi,
    routeTag: (strings, ...values) => strings.reduce((acc, str, idx) => acc + str + (values[idx] ?? ''), ''),
    kvsStore: store,
    log: { info() {}, warn() {}, error() {} },
    nowFn: () => BASE_NOW_MS
  });

  // Assignee evaluates -> gets redacted blocked item WITH opaque actionRef
  const evalRes = await handlers.evaluateIssueReadiness(makeReq({ accountId: 'acct-assignee' }));
  assert.equal(evalRes.overallStatus, OVERALL_READINESS_STATUS.ACTION_REQUIRED);
  assert.equal(evalRes.items[0].redacted, true);
  assert.ok(evalRes.items[0].actionRef);

  // Assignee submits self-request -> succeeds with redacted AccessRequestView and 0 asApp calls
  const created = await handlers.createAccessRequest(
    makeReq({
      accountId: 'acct-assignee',
      payload: { actionRef: evalRes.items[0].actionRef, postComment: true }
    })
  );
  assert.equal(created.created, true);
  assert.equal(created.commentState, COMMENT_STATE.POSTED);
  assert.equal(created.request.redacted, true);
  assert.equal(created.request.displayTitle, REDACTED_LABELS.CONFLUENCE_PAGE);
  assert.equal(created.request.canCancel, true);

  // Assignee cancels own request
  const cancelled = await handlers.cancelAccessRequest(
    makeReq({
      accountId: 'acct-assignee',
      payload: { requestId: created.request.requestId, expectedVersion: created.request.version }
    })
  );
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.request.status, REQUEST_STATUS.CANCELLED);

  // Forged payload returns normalized safe error (ok: false)
  const badRes = await handlers.createAccessRequest(
    makeReq({
      accountId: 'acct-assignee',
      payload: { actionRef: 'bad', resourceId: '123' }
    })
  );
  assert.equal(badRes.ok, false);
  assert.equal(badRes.error.httpStatus, 400);
  assert.equal(badRes.error.code, ERROR_CODE.BAD_REQUEST);
});

test('Inc 8: primary_jira_issue, linked jira_issue, moved-project admin isolation, restricted-comment denial, and partial-discovery create fail-closed', async () => {
  const { store } = createFakeKvsStore();

  // 1. Primary Jira issue blocked -> assignor creates request cleanly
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
  const primaryBlockedClients = createMockClients({ allowedJiraIssues: [] });
  const primaryRes = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: primaryRef, postComment: false } }),
    ...primaryBlockedClients,
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 1000
  });
  assert.equal(primaryRes.created, true);
  assert.equal(primaryRes.request.resourceType, RESOURCE_TYPE.PRIMARY_JIRA_ISSUE);
  assert.equal(primaryRes.request.displayTitle, 'MOBL-58');

  // 2. Linked Jira issue blocked -> assignor creates request; then after unlink -> 409 LINK_REMOVED
  const linkedRef = signActionRef(
    {
      viewerAccountId: 'acct-assignor',
      issueId: '10058',
      targetAssigneeAccountId: 'acct-assignee',
      resourceType: RESOURCE_TYPE.JIRA_ISSUE,
      resourceId: '47661'
    },
    TEST_SECRET,
    { nowMs: BASE_NOW_MS }
  );
  const linkedClients = createMockClients({
    issue: makeIssueBody({
      issuelinks: [{ outwardIssue: { id: '47661', key: 'SEC-1', fields: { summary: 'Restricted Security Item' } } }]
    }),
    allowedJiraIssues: [10058] // 47661 omitted -> CONFIRMED_RESTRICTED
  });
  const linkedRes = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: linkedRef, postComment: false } }),
    ...linkedClients,
    kvsStore: store,
    nowFn: () => BASE_NOW_MS + 2000
  });
  assert.equal(linkedRes.created, true);
  assert.equal(linkedRes.request.displayTitle, 'SEC-1: Restricted Security Item');

  const unlinkedJiraClients = createMockClients({ issue: makeIssueBody({ issuelinks: [] }) });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: linkedRef, postComment: false } }),
        ...unlinkedJiraClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 3000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.LINK_REMOVED
  );

  // 3. Issue moved to Project 20000: Project 10000 admin (who is NOT admin on Project 20000) CANNOT cancel
  const movedIssueClients = createMockClients({
    issue: makeIssueBody({ projectId: '20000' }),
    isProjectAdmin: false
  });
  let checkedProjectId = null;
  movedIssueClients.asUserJiraClient.getMyPermissions = async (projId) => {
    checkedProjectId = projId;
    return {
      status: 200,
      ok: true,
      body: { permissions: { ADMINISTER_PROJECTS: { havePermission: projId === '10000' } } }
    };
  };
  await assert.rejects(
    () =>
      cancelAccessRequestService({
        req: makeReq({
          accountId: 'acct-project-a-admin',
          projectId: '20000',
          payload: { requestId: primaryRes.request.requestId, expectedVersion: 1 }
        }),
        ...movedIssueClients,
        kvsStore: store
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );
  assert.equal(checkedProjectId, '20000', 'Project Admin authorization MUST check live projectId, not stale KVS projectId');

  // 4. Restricted-only Jira comment Confluence link -> non-assignee createAccessRequest fails closed (403)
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
  const restrictedCommentClients = createMockClients({
    remoteLinks: [],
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
  });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: confRef, postComment: false } }),
        ...restrictedCommentClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 4000
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );

  // 5. Partial discovery when link is missing -> fail closed with 409 RESOURCE_NOT_BLOCKED_OR_MISSING
  const partialClients = createMockClients({ remoteLinks: [], remoteLinksStatus: 500 });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: confRef, postComment: false } }),
        ...partialClients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 4500
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING
  );
});

test('Inc 8 Review Hardening (H-1, M-2, M-3, L-1, L-2, L-4, L-5, L-6, L-8): cross-viewer LINK_REMOVED protection, partial-discovery REVERIFIED_RESOLVED block, CAS comment retry, pre-dispatch failure, and canonical MAC', async () => {
  // H-1 (a): Non-assignee viewer lacking browse access to restricted linked jira_issue MUST NOT supersede OPEN request as LINK_REMOVED
  const { store: sH1 } = createFakeKvsStore();
  const jiraSeed = await sH1.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.JIRA_ISSUE,
    resourceId: '47661',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor-a',
    postComment: false
  });
  await reconcileAndProjectIssueRequests({
    context: {
      viewerAccountId: 'acct-non-assignee-viewer-b',
      issueId: '10058',
      issueKey: 'MOBL-58',
      projectId: '10000',
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      viewerIsAssignee: false
    },
    discovery: { confluencePages: [], linkedJiraIssues: [] },
    verification: {
      primaryIssueAccess: { status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE },
      items: []
    },
    discoveryStatus: DISCOVERY_STATUS.COMPLETE,
    kvsStore: sH1,
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } };
      }
    },
    nowIso: new Date(BASE_NOW_MS).toISOString()
  });
  assert.equal(
    (await sH1.getRequestBySlot(jiraSeed.slotKey)).status,
    REQUEST_STATUS.OPEN,
    'H-1: Non-assignee viewer omitting restricted jira_issue must NOT supersede OPEN request'
  );

  // H-1 (b): Non-assignee viewer MUST NOT supersede assignee self-request Confluence page (possibly from restricted comment)
  const selfSeed = await sH1.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignee', // assignee self-request
    postComment: false
  });
  await reconcileAndProjectIssueRequests({
    context: {
      viewerAccountId: 'acct-non-assignee-viewer-b',
      issueId: '10058',
      issueKey: 'MOBL-58',
      projectId: '10000',
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      viewerIsAssignee: false
    },
    discovery: { confluencePages: [], linkedJiraIssues: [] },
    verification: {
      primaryIssueAccess: { status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE },
      items: []
    },
    discoveryStatus: DISCOVERY_STATUS.COMPLETE,
    kvsStore: sH1,
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } };
      }
    },
    nowIso: new Date(BASE_NOW_MS).toISOString()
  });
  assert.equal(
    (await sH1.getRequestBySlot(selfSeed.slotKey)).status,
    REQUEST_STATUS.OPEN,
    'H-1: Non-assignee viewer must NOT supersede assignee self-request as LINK_REMOVED'
  );

  // M-2: Partial discovery (commentsTruncated=true) MUST NOT auto-resolve OPEN -> REVERIFIED_RESOLVED even if page returned CONFIRMED_ACCESSIBLE
  const partialResolveClients = createMockClients({
    confluencePermHasAccess: true,
    commentsTotal: 120
  });
  const evalPartialRes = await evaluateIssueReadinessPipeline({
    req: makeReq({ accountId: 'acct-assignor' }),
    ...partialResolveClients,
    getActionRefSecret: () => sH1.getOrCreateActionRefSecret(),
    kvsStore: sH1,
    nowFn: () => BASE_NOW_MS + 1000
  });
  assert.equal(evalPartialRes.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
  assert.equal(
    (await sH1.getRequestBySlot(selfSeed.slotKey)).status,
    REQUEST_STATUS.OPEN,
    'M-2: PARTIAL discovery must NOT auto-resolve OPEN request to REVERIFIED_RESOLVED'
  );

  // Code #5 / L-1: Concurrent version bump while POST /comment is in flight still preserves POSTED + jiraCommentId via single CAS retry
  const { store: sCas } = createFakeKvsStore();
  const casRef = signActionRef(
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
  let spaceCallsDuringCreate = 0;
  const casClients = createMockClients({
    confluenceViewerPageBody: { id: '4161537', title: 'Spec', spaceId: 'sp-1', ownerId: null, authorId: null },
    postCommentHandler: async () => {
      // Simulate concurrent project migration bumping version 1 -> 2 while POST /comment is in flight
      const existing = await sCas.queryByIssue({ issueId: '10058' });
      const slot = existing.items[0];
      await sCas.migrateRequestProject({
        slotKey: slot.key,
        expectedVersion: slot.value.version,
        newProjectId: '20000'
      });
      return { status: 201, ok: true, body: { id: 'cmt-cas-ok' } };
    }
  });
  casClients.asUserConfluenceClient.getSpacePermissions = async () => {
    spaceCallsDuringCreate += 1;
    return { status: 200, ok: true, body: { results: [] } };
  };
  const casRes = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: casRef, postComment: true } }),
    ...casClients,
    kvsStore: sCas,
    nowFn: () => BASE_NOW_MS + 1000
  });
  assert.equal(casRes.created, true);
  assert.equal(casRes.commentState, COMMENT_STATE.POSTED, 'L-1: Confirmed 201 comment MUST survive concurrent version bump');
  assert.equal(spaceCallsDuringCreate, 0, 'L-8: createAccessRequest must skip unnecessary getSpacePermissions call');

  // Code #3 / L-2: Pre-dispatch deadline/budget exhaustion maps postComment to FAILED_DEFINITE (not UNCERTAIN_TIMEOUT)
  let nowStep = BASE_NOW_MS + 1000;
  let kvsClaimSeen = false;
  const { store: sPre } = createFakeKvsStore({
    beforeTransactHook: async ({ ops }) => {
      // Advance clock past 18s soft deadline right as KVS OPEN claim executes, before postComment is dispatched
      if (!kvsClaimSeen && ops.some((o) => o.value?.commentState === COMMENT_STATE.PENDING_POST)) {
        kvsClaimSeen = true;
        nowStep += 25_000;
      }
    }
  });
  const preRef = signActionRef(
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
  const preClients = createMockClients({ allowedJiraIssues: [] });
  const preRes = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: preRef, postComment: true } }),
    ...preClients,
    kvsStore: sPre,
    nowFn: () => nowStep
  });
  assert.equal(kvsClaimSeen, true);
  assert.equal(preClients.stats().postCommentCalls, 0, 'Pre-dispatch deadline abort must not call postComment');
  assert.equal(preRes.commentState, COMMENT_STATE.FAILED_DEFINITE);

  // L-4: Malformed actionRef fails before touching KVS secret store
  let secretFetched = false;
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: 'garbage-ref', postComment: false } }),
        ...createMockClients(),
        kvsStore: {
          async getOrCreateActionRefSecret() {
            secretFetched = true;
            return TEST_SECRET;
          }
        },
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );
  assert.equal(secretFetched, false, 'L-4: Syntactically invalid actionRef must fail before touching KVS secret');

  // L-5: Non-canonical trailing base64url MAC bits are rejected
  const macParts = casRef.split('.');
  const lastChar = macParts[4].slice(-1);
  const altChar = lastChar === 'A' ? 'B' : 'A';
  const malleatedRef = `${macParts.slice(0, 4).join('.')}.${macParts[4].slice(0, -1)}${altChar}`;
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: malleatedRef, postComment: false } }),
        ...createMockClients(),
        kvsStore: sCas,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 403 && err.code === ERROR_CODE.FORBIDDEN
  );

  // L-6: Duplicate createAccessRequest opportunistically heals stale projectId on moved issue
  const movedDupClients = createMockClients({
    issue: makeIssueBody({ projectId: '30000' })
  });
  const dupRes = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', projectId: '30000', payload: { actionRef: casRef, postComment: false } }),
    ...movedDupClients,
    kvsStore: sCas,
    nowFn: () => BASE_NOW_MS + 2000
  });
  assert.equal(dupRes.duplicate, true);
  const healedRecords = await sCas.queryByIssue({ issueId: '10058' });
  assert.equal(healedRecords.items[0].value.projectId, '30000');

  // M-3: Truncated queryByIssue (>5 pages) in cancelAccessRequest throws 409 STATE_CONFLICT instead of silent 404
  const fakeTruncStore = {
    async queryByIssue() {
      return {
        items: [{ key: 'slot:other', value: { requestId: 'other-req', issueId: '10058' } }],
        hasMore: true,
        nextCursor: 'next-page'
      };
    }
  };
  await assert.rejects(
    () =>
      cancelAccessRequestService({
        req: makeReq({
          accountId: 'acct-assignor',
          payload: { requestId: 'req-missing-past-cap', expectedVersion: 1 }
        }),
        ...createMockClients(),
        kvsStore: fakeTruncStore
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.STATE_CONFLICT
  );
});

test('Inc 8: additional coverage for ALREADY_ACCESSIBLE on primary/linked Jira issues, cancel validation, and resolver error normalization', async () => {
  const { store } = createFakeKvsStore();

  // Primary Jira issue ALREADY_ACCESSIBLE -> 409 ALREADY_ACCESSIBLE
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
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: primaryRef, postComment: false } }),
        ...createMockClients({ allowedJiraIssues: [10058] }),
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.ALREADY_ACCESSIBLE
  );

  // Linked Jira issue ALREADY_ACCESSIBLE -> 409 ALREADY_ACCESSIBLE
  const linkedRef = signActionRef(
    {
      viewerAccountId: 'acct-assignor',
      issueId: '10058',
      targetAssigneeAccountId: 'acct-assignee',
      resourceType: RESOURCE_TYPE.JIRA_ISSUE,
      resourceId: '47661'
    },
    TEST_SECRET,
    { nowMs: BASE_NOW_MS }
  );
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: linkedRef, postComment: false } }),
        ...createMockClients({
          issue: makeIssueBody({
            issuelinks: [{ inwardIssue: { id: '47661', key: 'SEC-1', fields: { summary: 'Open Item' } } }]
          }),
          allowedJiraIssues: [10058, 47661]
        }),
        kvsStore: store,
        nowFn: () => BASE_NOW_MS + 1000
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.ALREADY_ACCESSIBLE
  );

  // cancelAccessRequest invalid requestId / expectedVersion -> 400 BAD_REQUEST
  for (const badPayload of [
    { requestId: '', expectedVersion: 1 },
    { requestId: 'bad id with spaces!', expectedVersion: 1 },
    { requestId: 'req-1', expectedVersion: 0 },
    { requestId: 'req-1', expectedVersion: '1' }
  ]) {
    await assert.rejects(
      () =>
        cancelAccessRequestService({
          req: makeReq({ accountId: 'acct-assignor', payload: badPayload }),
          ...createMockClients(),
          kvsStore: store
        }),
      (err) => err.httpStatus === 400 && err.code === ERROR_CODE.BAD_REQUEST
    );
  }

  // cancelAccessRequest hydrates viewer-visible linked Jira issue title on cancellation
  const jiraSeed = await store.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.JIRA_ISSUE,
    resourceId: '47661',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  const cancelledJira = await cancelAccessRequestService({
    req: makeReq({
      accountId: 'acct-assignor',
      payload: { requestId: jiraSeed.record.requestId, expectedVersion: 1 }
    }),
    ...createMockClients({
      issue: makeIssueBody({
        issuelinks: [{ outwardIssue: { id: '47661', key: 'SEC-1', fields: { summary: 'Visible Linked' } } }]
      })
    }),
    kvsStore: store
  });
  assert.equal(cancelledJira.cancelled, true);
  assert.equal(cancelledJira.request.displayTitle, 'SEC-1: Visible Linked');

  // Resolver cancelAccessRequest error path returns normalized safe error
  const handlers = createResolverHandlers({
    apiClient: {
      asUser: () => ({
        async requestJira() {
          return { status: 403, ok: false, text: async () => JSON.stringify({ message: 'Forbidden' }) };
        }
      }),
      asApp: () => ({})
    },
    routeTag: (s, ...v) => s.reduce((a, x, i) => a + x + (v[i] ?? ''), ''),
    kvsStore: store,
    log: { info() {}, warn() {}, error() {} }
  });
  const errCancel = await handlers.cancelAccessRequest(
    makeReq({ accountId: 'acct-assignor', payload: { requestId: 'req-1', expectedVersion: 1 } })
  );
  assert.equal(errCancel.ok, false);
  assert.equal(errCancel.error.httpStatus, 403);

  // HTTP 503 on dispatched POST /comment -> UNCERTAIN_TIMEOUT (never retried), and sorting orders OPEN before REVERIFIED_RESOLVED
  const { store: s503 } = createFakeKvsStore();
  const c503 = createMockClients({
    postCommentHandler: async () => ({ status: 503, ok: false, body: {} })
  });
  const ref503 = signActionRef(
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
  const res503 = await createAccessRequestService({
    req: makeReq({ accountId: 'acct-assignor', payload: { actionRef: ref503, postComment: true } }),
    ...c503,
    kvsStore: s503,
    nowFn: () => BASE_NOW_MS + 1000
  });
  assert.equal(res503.commentState, COMMENT_STATE.UNCERTAIN_TIMEOUT);
  assert.equal(c503.stats().postCommentCalls, 1);

  // Seed a second slot that resolves to REVERIFIED_RESOLVED while first remains OPEN -> OPEN sorts first
  const secondSlot = await s503.createRequestIfAbsentOrReopen({
    issueId: '10058',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161538',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    postComment: false
  });
  await s503.transitionRequestStatus({
    slotKey: secondSlot.slotKey,
    expectedVersion: 1,
    nextStatus: REQUEST_STATUS.REVERIFIED_RESOLVED
  });
  const sortedViews = await reconcileAndProjectIssueRequests({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10058',
      issueKey: 'MOBL-58',
      projectId: '10000',
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      viewerIsAssignee: false
    },
    discovery: {
      confluencePages: [{ resourceId: '4161537' }, { resourceId: '4161538' }],
      linkedJiraIssues: []
    },
    verification: {
      primaryIssueAccess: { status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE },
      items: [
        {
          resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
          resourceId: '4161537',
          status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
          viewerAuthorized: true,
          redacted: false,
          displayTitle: 'Page 1'
        },
        {
          resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
          resourceId: '4161538',
          status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
          viewerAuthorized: true,
          redacted: false,
          displayTitle: 'Page 2'
        }
      ]
    },
    discoveryStatus: DISCOVERY_STATUS.COMPLETE,
    kvsStore: s503,
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } };
      }
    },
    nowIso: new Date(BASE_NOW_MS + 5000).toISOString()
  });
  assert.equal(sortedViews.openRequests.length, 2);
  assert.equal(sortedViews.openRequests[0].status, REQUEST_STATUS.OPEN);
  assert.equal(sortedViews.openRequests[1].status, REQUEST_STATUS.REVERIFIED_RESOLVED);
});
