import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ERASED_REQUESTER_SENTINEL,
  ERROR_CODE,
  ITEM_VERIFICATION_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import { assertIssueViewerAccess } from '../src/auth/guard.js';
import {
  PRIVACY_CHECKPOINT_KEY,
  PRIVACY_STATE_ENTITY,
  createKvsStore
} from '../src/remediation/kvsStore.js';
import {
  cancelAccessRequestService,
  createAccessRequestService
} from '../src/remediation/service.js';
import {
  projectAccessRequestView,
  projectReadinessItem
} from '../src/security/projector.js';
import { signActionRef } from '../src/security/actionRef.js';
import { createForgeClients } from '../src/resolvers/index.js';

const SITE_HOST = 'example-site.atlassian.net';
const TEST_SECRET = 'd4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3';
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

const FakeWhereConditions = {
  beginsWith: (value) => ({ condition: 'BEGINS_WITH', values: [value] })
};

const FakeMetadataField = { EXPIRE_TIME: 'EXPIRE_TIME' };
const FakeSort = { ASC: 'ASC', DESC: 'DESC' };

function makeCondError(code = 'CONDITIONAL_CHECK_FAILED') {
  const err = new Error(`Transaction failed: ${code}`);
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

function createFakeStore({ initialCheckpoint = null, beforeTransact } = {}) {
  const buckets = new Map();
  const secrets = new Map([['sys:action-ref-key', TEST_SECRET]]);
  let seq = 0;

  const getBucket = (name) => {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  };

  if (initialCheckpoint) {
    getBucket(PRIVACY_STATE_ENTITY).set(PRIVACY_CHECKPOINT_KEY, structuredClone(initialCheckpoint));
  }

  const kvsClient = {
    _buckets: buckets,
    async getSecret(k) {
      return secrets.get(k);
    },
    async setSecret(k, v) {
      secrets.set(k, v);
    },
    entity(name) {
      const b = getBucket(name);
      return {
        async get(k, opts) {
          const val = b.get(k);
          if (val === undefined) return undefined;
          const cloned = structuredClone(val);
          if (opts?.metadataFields?.includes('EXPIRE_TIME')) {
            return { key: k, value: cloned };
          }
          return cloned;
        },
        async set(k, v) {
          b.set(k, structuredClone(v));
        },
        query() {
          let idxName = null;
          let part = [];
          const builder = {
            index: (idx, opts = {}) => {
              idxName = idx;
              part = opts.partition || [];
              return builder;
            },
            where: () => builder,
            sort: () => builder,
            limit: () => builder,
            cursor: () => builder,
            async getMany() {
              let rows = [...b.entries()].map(([key, value]) => ({
                key,
                value: structuredClone(value)
              }));
              if (idxName === 'by-issue') {
                rows = rows.filter((r) => r.value.issueId === part[0]);
              }
              return { results: rows, nextCursor: undefined };
            }
          };
          return builder;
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
          if (typeof beforeTransact === 'function') {
            await beforeTransact(ops, kvsClient);
          }
          for (const op of ops) {
            const cur = getBucket(op.entity.entityName).get(op.key);
            if (!evalFilter(cur, op.entity.conditions)) {
              throw makeCondError();
            }
          }
          for (const op of ops) {
            if (op.type === 'check') continue;
            const b = getBucket(op.entity.entityName);
            if (op.type === 'delete') b.delete(op.key);
            else if (op.type === 'set') b.set(op.key, structuredClone(op.value));
          }
        }
      };
      return tx;
    }
  };

  const store = createKvsStore({
    kvsClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    WhereConditionsObj: FakeWhereConditions,
    MetadataFieldEnum: FakeMetadataField,
    SortEnum: FakeSort,
    randomUuid: () => `req-step3-${++seq}`,
    nowFn: () => new Date(BASE_NOW_MS).toISOString()
  });

  return { store, kvsClient };
}

function makeIssue({
  id = '1001',
  key = 'MOBL-1',
  projectId = '2001',
  assignee = { accountId: 'acct-asg', displayName: 'Active Assignee', active: true },
  description = null
} = {}) {
  return {
    id,
    key,
    fields: {
      summary: 'Test issue',
      description,
      issuelinks: [],
      assignee,
      reporter: { accountId: 'acct-rep', displayName: 'Reporter', active: true },
      project: { id: projectId, key: 'MOBL' }
    }
  };
}

function makeReq({
  viewerAccountId = 'acct-viewer',
  issueId = '1001',
  projectId = '2001',
  actionRef,
  postComment = false
} = {}) {
  return {
    context: {
      accountId: viewerAccountId,
      cloudId: 'cloud-1',
      siteUrl: `https://${SITE_HOST}`,
      extension: { issue: { id: issueId, key: 'MOBL-1' }, project: { id: projectId } }
    },
    payload: { actionRef, postComment }
  };
}

function makeConfluenceDesc(pageId = '55501') {
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: 'Spec',
            marks: [
              {
                type: 'link',
                attrs: { href: `https://${SITE_HOST}/wiki/spaces/ENG/pages/${pageId}/Spec` }
              }
            ]
          }
        ]
      }
    ]
  };
}

function makeClients({
  issue = makeIssue({ description: makeConfluenceDesc('55501') }),
  userBulkHandler,
  confluencePermStatus = 200,
  confluencePermBody = { hasPermission: false, errors: [{ message: { key: 'no.permission' } }] },
  onCommentPost
} = {}) {
  const calls = { userBulk: [], commentPosts: 0 };
  return {
    calls,
    asUserJiraClient: {
      async getIssue() {
        return { status: 200, ok: true, body: issue };
      },
      async getServerInfo() {
        return { status: 200, ok: true, body: { baseUrl: `https://${SITE_HOST}` } };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return { status: 200, ok: true, body: { comments: [], total: 0 } };
      },
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: {} } };
      },
      async postComment(issueId, adf) {
        calls.commentPosts += 1;
        if (onCommentPost) return onCommentPost(issueId, adf);
        return { status: 201, ok: true, body: { id: 'cmt-1' } };
      }
    },
    asAppJiraClient: {
      async checkBulkPermissions() {
        return {
          status: 200,
          ok: true,
          body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [1001] }] }
        };
      },
      async getUsersBulk(accountIds) {
        calls.userBulk.push([...accountIds]);
        if (userBulkHandler) return userBulkHandler(accountIds, calls.userBulk.length);
        return {
          status: 200,
          ok: true,
          body: {
            values: accountIds.map((id) => ({ accountId: id, active: true }))
          }
        };
      }
    },
    asUserConfluenceClient: {
      async getPage(pageId) {
        return { status: 200, ok: true, body: { id: pageId, title: 'Secret Spec', spaceId: 'sp1' } };
      },
      async checkPermission() {
        return { status: confluencePermStatus, ok: confluencePermStatus === 200, body: confluencePermBody };
      },
      async getSpacePermissions() {
        return { status: 200, ok: true, body: { results: [] } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        return { status: confluencePermStatus, ok: confluencePermStatus === 200, body: confluencePermBody };
      }
    }
  };
}

function mintRef({
  viewerAccountId = 'acct-viewer',
  issueId = '1001',
  targetAssigneeAccountId = 'acct-asg',
  resourceType = RESOURCE_TYPE.CONFLUENCE_PAGE,
  resourceId = '55501',
  nowMs = BASE_NOW_MS
} = {}) {
  return signActionRef(
    { viewerAccountId, issueId, targetAssigneeAccountId, resourceType, resourceId },
    TEST_SECRET,
    { nowMs }
  );
}

test('Step 3: guard captures assignee.active and projector suppresses actionRef for inactive/unknown/erased accounts', async () => {
  const inactiveCtx = await assertIssueViewerAccess({
    req: { context: { accountId: 'acct-viewer', siteUrl: `https://${SITE_HOST}`, extension: { issue: { id: '1001' } } } },
    asUserJiraClient: {
      async getIssue() {
        return { status: 200, ok: true, body: makeIssue({ assignee: { accountId: 'acct-old', displayName: 'Former User', active: false } }) };
      },
      async getServerInfo() {
        return { status: 200, ok: true, body: { baseUrl: `https://${SITE_HOST}` } };
      }
    }
  });
  assert.equal(inactiveCtx.assignee.active, false);

  const projectedInactive = projectReadinessItem({
    item: {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '55501',
      status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
      viewerAuthorized: true,
      redacted: false,
      displayTitle: 'Spec'
    },
    context: inactiveCtx,
    secret: TEST_SECRET,
    nowMs: BASE_NOW_MS
  });
  assert.equal(projectedInactive.actionRef, null);

  for (const badId of ['unknown', 'UNKNOWN', 'ERASED_USER']) {
    const badProjected = projectReadinessItem({
      item: {
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: '55501',
        status: ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND,
        viewerAuthorized: true,
        redacted: false,
        displayTitle: 'Spec'
      },
      context: { ...inactiveCtx, assignee: { accountId: badId, displayName: 'Bad', active: true } },
      secret: TEST_SECRET,
      nowMs: BASE_NOW_MS
    });
    assert.equal(badProjected.actionRef, null, `Must suppress actionRef for ${badId}`);
  }
});

test('Step 3: rejects inactive, unknown, and ERASED_USER caller/target before user/bulk or KVS writes', async () => {
  // Inactive assignee in Stage 1 issue payload
  {
    const { store, kvsClient } = createFakeStore();
    const clients = makeClients({
      issue: makeIssue({
        assignee: { accountId: 'acct-asg', displayName: 'Former User', active: false },
        description: makeConfluenceDesc('55501')
      })
    });
    await assert.rejects(
      () =>
        createAccessRequestService({
          req: makeReq({ actionRef: mintRef() }),
          ...clients,
          kvsStore: store,
          nowFn: () => BASE_NOW_MS
        }),
      (err) => err.httpStatus === 409
    );
    assert.equal(clients.calls.userBulk.length, 0);
    assert.equal(kvsClient._buckets.get('access-request')?.size || 0, 0);
  }

  // unknown / ERASED_USER caller or assignee
  for (const bad of ['unknown', 'ERASED_USER']) {
    const { store, kvsClient } = createFakeStore();
    const clients = makeClients({
      issue: makeIssue({
        assignee: { accountId: bad, displayName: 'Bad', active: true },
        description: makeConfluenceDesc('55501')
      })
    });
    await assert.rejects(
      () =>
        createAccessRequestService({
          req: makeReq({ actionRef: mintRef({ targetAssigneeAccountId: bad }) }),
          ...clients,
          kvsStore: store,
          nowFn: () => BASE_NOW_MS
        }),
      (err) => err.httpStatus === 409
    );
    assert.equal(clients.calls.userBulk.length, 0);
    assert.equal(kvsClient._buckets.get('access-request')?.size || 0, 0);

    await assert.rejects(
      () =>
        createAccessRequestService({
          req: makeReq({ viewerAccountId: bad, actionRef: mintRef({ viewerAccountId: bad }) }),
          ...makeClients(),
          kvsStore: store,
          nowFn: () => BASE_NOW_MS
        }),
      (err) => err.httpStatus === 403
    );
  }
});

test('Step 3: fails closed on inactive, missing, malformed, or unavailable asApp user/bulk responses', async () => {
  const cases = [
    { name: 'inactive user', res: { status: 200, ok: true, body: { values: [{ accountId: 'acct-asg', active: false }] } } },
    { name: 'missing user', res: { status: 200, ok: true, body: { values: [] } } },
    { name: 'non-boolean active', res: { status: 200, ok: true, body: { values: [{ accountId: 'acct-asg', active: 'true' }] } } },
    { name: 'conflicting duplicate', res: { status: 200, ok: true, body: { values: [{ accountId: 'acct-asg', active: true }, { accountId: 'acct-asg', active: false }] } } },
    { name: 'malformed values', res: { status: 200, ok: true, body: { values: null } } },
    { name: 'HTTP 403', res: { status: 403, ok: false, body: {} } },
    { name: 'HTTP 500', res: { status: 500, ok: false, body: {} } },
    { name: 'timeout errorType', res: { status: 0, ok: false, errorType: 'TIMEOUT', body: {} } }
  ];

  for (const tc of cases) {
    const { store, kvsClient } = createFakeStore();
    const clients = makeClients({ userBulkHandler: async () => tc.res });
    await assert.rejects(
      () =>
        createAccessRequestService({
          req: makeReq({ actionRef: mintRef(), postComment: true }),
          ...clients,
          kvsStore: store,
          nowFn: () => BASE_NOW_MS
        }),
      (err) => err.httpStatus === 409,
      `Expected fail-closed 409 for ${tc.name}`
    );
    assert.equal(kvsClient._buckets.get('access-request')?.size || 0, 0, tc.name);
    assert.equal(clients.calls.commentPosts, 0, tc.name);
  }
});

test('Step 3: missing checkpoint succeeds with null epoch check and fails closed when initialized concurrently', async () => {
  // Missing checkpoint -> succeeds cleanly
  {
    const { store, kvsClient } = createFakeStore({ initialCheckpoint: null });
    const clients = makeClients();
    const res = await createAccessRequestService({
      req: makeReq({ actionRef: mintRef(), postComment: true }),
      ...clients,
      kvsStore: store,
      nowFn: () => BASE_NOW_MS
    });
    assert.equal(res.created, true);
    assert.equal(clients.calls.userBulk.length, 1);
    assert.equal(kvsClient._buckets.get('access-request').size, 1);
    assert.equal(clients.calls.commentPosts, 1);
  }

  // Missing checkpoint initialized concurrently before commit -> repeats validation + retries cleanly
  {
    let injected = false;
    const { store } = createFakeStore({
      initialCheckpoint: null,
      beforeTransact: async (ops, client) => {
        if (!injected && ops.some((o) => o.type === 'check')) {
          injected = true;
          await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_CHECKPOINT_KEY, {
            recordType: 'CHECKPOINT',
            runId: 'NONE',
            expiresAt: 'NONE',
            erasureEpoch: 1,
            version: 1,
            payloadJson: '{"pendingErasures":[]}'
          });
        }
      }
    });
    const clients = makeClients();
    const res = await createAccessRequestService({
      req: makeReq({ actionRef: mintRef() }),
      ...clients,
      kvsStore: store,
      nowFn: () => BASE_NOW_MS
    });
    assert.equal(res.created, true);
    assert.equal(clients.calls.userBulk.length, 2, 'Must re-validate Jira directory after epoch conflict');
  }
});

test('Step 3: pendingErasures blocks caller or target before user/bulk and fails closed on unavailable checkpoint', async () => {
  for (const pending of [['acct-viewer'], ['acct-asg']]) {
    const { store, kvsClient } = createFakeStore({
      initialCheckpoint: {
        recordType: 'CHECKPOINT',
        runId: 'NONE',
        expiresAt: 'NONE',
        erasureEpoch: 2,
        version: 1,
        payloadJson: JSON.stringify({ pendingErasures: pending })
      }
    });
    const clients = makeClients();
    await assert.rejects(
      () =>
        createAccessRequestService({
          req: makeReq({ actionRef: mintRef() }),
          ...clients,
          kvsStore: store,
          nowFn: () => BASE_NOW_MS
        }),
      (err) => err.httpStatus === 409 && err.code === ERROR_CODE.STATE_CONFLICT
    );
    assert.equal(clients.calls.userBulk.length, 0);
    assert.equal(kvsClient._buckets.get('access-request')?.size || 0, 0);
  }

  // Unavailable/malformed getPrivacyEpochState fails closed
  const clients = makeClients();
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ actionRef: mintRef() }),
        ...clients,
        kvsStore: {
          getOrCreateActionRefSecret: async () => TEST_SECRET,
          getPrivacyEpochState: async () => ({ exists: true, erasureEpoch: 'bad', pendingErasures: [] })
        },
        nowFn: () => BASE_NOW_MS
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.STATE_CONFLICT
  );
  assert.equal(clients.calls.userBulk.length, 0);
});

test('Step 3: concurrent erasure before commit triggers rollback and rejects without stale directory reuse', async () => {
  let injected = false;
  const { store, kvsClient } = createFakeStore({
    initialCheckpoint: {
      recordType: 'CHECKPOINT',
      runId: 'NONE',
      expiresAt: 'NONE',
      erasureEpoch: 1,
      version: 1,
      payloadJson: '{"pendingErasures":[]}'
    },
    beforeTransact: async (ops, client) => {
      if (!injected && ops.some((o) => o.type === 'check')) {
        injected = true;
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_CHECKPOINT_KEY, {
          recordType: 'CHECKPOINT',
          runId: 'NONE',
          expiresAt: 'NONE',
          erasureEpoch: 2,
          version: 2,
          payloadJson: '{"pendingErasures":["acct-asg"]}'
        });
      }
    }
  });
  const clients = makeClients();
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ actionRef: mintRef(), postComment: true }),
        ...clients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.STATE_CONFLICT
  );
  assert.equal(clients.calls.userBulk.length, 1);
  assert.equal(kvsClient._buckets.get('access-request')?.size || 0, 0);
  assert.equal(clients.calls.commentPosts, 0);
});

test('Step 3: erasure completing between validation and commit forces fresh user/bulk check (rejects if now closed)', async () => {
  let injected = false;
  const { store, kvsClient } = createFakeStore({
    initialCheckpoint: {
      recordType: 'CHECKPOINT',
      runId: 'NONE',
      expiresAt: 'NONE',
      erasureEpoch: 1,
      version: 1,
      payloadJson: '{"pendingErasures":[]}'
    },
    beforeTransact: async (ops, client) => {
      if (!injected && ops.some((o) => o.type === 'check')) {
        injected = true;
        // Erasure started AND completed before retry runs (epoch bumped, pendingErasures empty again)
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_CHECKPOINT_KEY, {
          recordType: 'CHECKPOINT',
          runId: 'NONE',
          expiresAt: 'NONE',
          erasureEpoch: 3,
          version: 3,
          payloadJson: '{"pendingErasures":[]}'
        });
      }
    }
  });
  const clients = makeClients({
    userBulkHandler: async (_ids, callNum) =>
      callNum === 1
        ? { status: 200, ok: true, body: { values: [{ accountId: 'acct-asg', active: true }] } }
        : { status: 200, ok: true, body: { values: [] } } // closed on fresh check!
  });
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ actionRef: mintRef() }),
        ...clients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS
      }),
    (err) => err.httpStatus === 409
  );
  assert.equal(clients.calls.userBulk.length, 2, 'Must NOT reuse stale attempt-1 directory result');
  assert.equal(kvsClient._buckets.get('access-request')?.size || 0, 0);
});

test('Step 3: persistent epoch conflict terminates after bounded retry', async () => {
  let epoch = 1;
  const { store, kvsClient } = createFakeStore({
    initialCheckpoint: {
      recordType: 'CHECKPOINT',
      runId: 'NONE',
      expiresAt: 'NONE',
      erasureEpoch: epoch,
      version: 1,
      payloadJson: '{"pendingErasures":[]}'
    },
    beforeTransact: async (ops, client) => {
      if (ops.some((o) => o.type === 'check')) {
        epoch += 1;
        await client.entity(PRIVACY_STATE_ENTITY).set(PRIVACY_CHECKPOINT_KEY, {
          recordType: 'CHECKPOINT',
          runId: 'NONE',
          expiresAt: 'NONE',
          erasureEpoch: epoch,
          version: epoch,
          payloadJson: '{"pendingErasures":[]}'
        });
      }
    }
  });
  const clients = makeClients();
  await assert.rejects(
    () =>
      createAccessRequestService({
        req: makeReq({ actionRef: mintRef() }),
        ...clients,
        kvsStore: store,
        nowFn: () => BASE_NOW_MS
      }),
    (err) => err.httpStatus === 409 && err.code === ERROR_CODE.STATE_CONFLICT
  );
  assert.equal(clients.calls.userBulk.length, 2, 'Bounded to 1 initial attempt + 1 retry');
  assert.equal(kvsClient._buckets.get('access-request')?.size || 0, 0);
});

test('Step 3: stale actionRef rejected before privacy/directory checks, and active Jira user lacking Confluence license succeeds', async () => {
  // Expired actionRef
  {
    const { store } = createFakeStore();
    const clients = makeClients();
    const expiredRef = mintRef({ nowMs: BASE_NOW_MS - 20 * 60 * 1000 });
    await assert.rejects(
      () =>
        createAccessRequestService({
          req: makeReq({ actionRef: expiredRef }),
          ...clients,
          kvsStore: store,
          nowFn: () => BASE_NOW_MS
        }),
      (err) => err.httpStatus === 409 && err.code === ERROR_CODE.STALE_ACTION
    );
    assert.equal(clients.calls.userBulk.length, 0);
  }

  // Active Jira user missing Confluence account (Confluence returns 404 No user with id -> TARGET_USER_NOT_FOUND)
  {
    const { store } = createFakeStore();
    const clients = makeClients({
      confluencePermStatus: 404,
      confluencePermBody: { message: 'No user with id: acct-asg' }
    });
    const res = await createAccessRequestService({
      req: makeReq({ actionRef: mintRef(), postComment: true }),
      ...clients,
      kvsStore: store,
      nowFn: () => BASE_NOW_MS
    });
    assert.equal(res.created, true);
    assert.equal(clients.calls.userBulk.length, 1);
    assert.equal(clients.calls.commentPosts, 1);
  }
});

test('Step 3: createForgeClients wires asAppJiraClient.getUsersBulk using /rest/api/3/user/bulk', async () => {
  let capturedUrl = null;
  const mockApi = {
    asUser: () => ({ requestJira: async () => ({}), requestConfluence: async () => ({}) }),
    asApp: () => ({
      async requestJira(r) {
        capturedUrl = r.value;
        return {
          status: 200,
          ok: true,
          async text() {
            return JSON.stringify({ values: [{ accountId: 'acct-1', active: true }] });
          },
          headers: { get: () => 'application/json' }
        };
      },
      requestConfluence: async () => ({})
    })
  };
  const routeTag = (strings, ...vals) => ({
    value: strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
  });
  const { asAppJiraClient } = createForgeClients(mockApi, routeTag);
  const res = await asAppJiraClient.getUsersBulk(['acct-1']);
  assert.equal(res.status, 200);
  assert.equal(capturedUrl, '/rest/api/3/user/bulk?startAt=0&maxResults=50&accountId=acct-1');
});

test('AC-12P-5: post-erasure ERASED_USER requester denies non-admin cancel and retains Project Admin cancel', async () => {
  const { store } = createFakeStore();
  const created = await store.createRequestIfAbsentOrReopen({
    issueId: '10023',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-active-assignee',
    requesterAccountId: 'acct-former-requester',
    postComment: false
  });
  const scrubbed = await store.scrubErasedRequester({
    slotKey: created.slotKey,
    expectedVersion: created.record.version,
    expectedRequestId: created.record.requestId
  });
  assert.equal(scrubbed.scrubbed, true);
  assert.equal(scrubbed.record.requesterAccountId, ERASED_REQUESTER_SENTINEL);

  const nonAdminView = projectAccessRequestView({
    record: scrubbed.record,
    viewerAccountId: 'acct-other-user',
    isProjectAdmin: false
  });
  assert.equal(nonAdminView.canCancel, false);

  const adminView = projectAccessRequestView({
    record: scrubbed.record,
    viewerAccountId: 'acct-project-admin',
    isProjectAdmin: true
  });
  assert.equal(adminView.canCancel, true);

  const makeJira = (isAdmin) => ({
    async getIssue() {
      return {
        status: 200,
        ok: true,
        body: {
          id: '10023',
          key: 'MOBL-58',
          fields: {
            project: { id: '10000' },
            assignee: { accountId: 'acct-active-assignee', active: true, displayName: 'Assignee' },
            reporter: null,
            description: null,
            issuelinks: []
          }
        }
      };
    },
    async getMyPermissions() {
      return {
        status: 200,
        ok: true,
        body: {
          permissions: {
            ADMINISTER_PROJECTS: { havePermission: isAdmin }
          }
        }
      };
    }
  });

  // Non-admin cannot cancel an ERASED_USER request
  await assert.rejects(
    () =>
      cancelAccessRequestService({
        req: {
          context: {
            accountId: 'acct-other-user',
            siteUrl: `https://${SITE_HOST}`,
            extension: { issue: { id: '10023' }, project: { id: '10000' } }
          },
          payload: {
            requestId: scrubbed.record.requestId,
            expectedVersion: scrubbed.record.version
          }
        },
        asUserJiraClient: makeJira(false),
        kvsStore: store,
        nowFn: () => BASE_NOW_MS
      }),
    (err) => err?.httpStatus === 403 && err?.code === ERROR_CODE.FORBIDDEN
  );

  // Project Admin retains cancel authority so OPEN rows cannot become permanently orphaned
  const cancelled = await cancelAccessRequestService({
    req: {
      context: {
        accountId: 'acct-project-admin',
        siteUrl: `https://${SITE_HOST}`,
        extension: { issue: { id: '10023' }, project: { id: '10000' } }
      },
      payload: {
        requestId: scrubbed.record.requestId,
        expectedVersion: scrubbed.record.version
      }
    },
    asUserJiraClient: makeJira(true),
    kvsStore: store,
    nowFn: () => BASE_NOW_MS
  });
  assert.equal(cancelled.request.status, 'CANCELLED');
  assert.equal(cancelled.request.canCancel, false);
});
