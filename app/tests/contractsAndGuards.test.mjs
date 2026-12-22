import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ITEM_VERIFICATION_STATUS,
  ALL_ITEM_VERIFICATION_STATUSES,
  OVERALL_READINESS_STATUS,
  DISCOVERY_STATUS,
  REQUEST_STATUS,
  SUPERSEDED_REASON,
  COMMENT_STATE,
  RESOURCE_TYPE,
  VERIFICATION_SOURCE,
  CONTACT_KIND,
  CONTACT_ROLE_BASIS,
  CONTACT_CONFIDENCE,
  CLAIM_SCOPE,
  CLEANUP_SCOPE,
  ERROR_CODE,
  BUDGETS,
  ACTIONABLE_STATUSES,
  REDACTED_LABELS
} from '../src/contracts/constants.js';

import {
  AppError,
  badRequest,
  forbidden,
  conflict,
  notFound,
  normalizeSafeError
} from '../src/security/errors.js';

import {
  ALLOWED_LOG_KEYS,
  sanitizeLogEntry,
  createLogger
} from '../src/security/logger.js';

import {
  signActionRef,
  verifyActionRef,
  validateActionRefContext
} from '../src/security/actionRef.js';

import {
  RESOLVER_AUTH_BOUNDARIES,
  extractTrustedIssueContext,
  extractTrustedProjectContext,
  assertCleanResolverPayload,
  assertIssueViewerAccess,
  assertProjectAdmin,
  checkProjectAdmin,
  assertSymmetricViewerGate
} from '../src/auth/guard.js';

const TEST_SECRET = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

test('Increment 3: canonical enums contain all 16 verification states and frozen budgets', () => {
  assert.equal(Object.keys(ITEM_VERIFICATION_STATUS).length, 16);
  assert.equal(ALL_ITEM_VERIFICATION_STATUSES.length, 16);
  assert.equal(Object.isFrozen(ITEM_VERIFICATION_STATUS), true);
  assert.equal(Object.isFrozen(OVERALL_READINESS_STATUS), true);
  assert.equal(Object.isFrozen(BUDGETS), true);

  assert.deepEqual(Object.values(OVERALL_READINESS_STATUS).sort(), [
    'ACTION_REQUIRED',
    'NEEDS_VERIFICATION',
    'NO_ASSIGNEE',
    'NO_LINKED_CONTEXT',
    'READY'
  ]);
  assert.deepEqual(Object.values(REQUEST_STATUS).sort(), [
    'CANCELLED',
    'OPEN',
    'REVERIFIED_RESOLVED',
    'SUPERSEDED'
  ]);
  assert.deepEqual(Object.values(COMMENT_STATE).sort(), [
    'FAILED_DEFINITE',
    'NOT_REQUESTED',
    'PENDING_POST',
    'POSTED',
    'SKIPPED_NO_PERMISSION',
    'UNCERTAIN_TIMEOUT'
  ]);

  assert.equal(BUDGETS.SOFT_DEADLINE_MS, 18000);
  assert.equal(BUDGETS.REQUEST_TIMEOUT_MS, 4000);
  assert.equal(BUDGETS.MAX_CONCURRENCY, 4);
  assert.equal(BUDGETS.MAX_REST_CALLS, 55);
  assert.equal(BUDGETS.MAX_CONFLUENCE_PAGES, 20);
  assert.equal(BUDGETS.MAX_LINKED_JIRA_ISSUES, 20);
  assert.equal(BUDGETS.MAX_OTHER_INTERNAL, 20);
  assert.equal(BUDGETS.MAX_COMMENTS, 100);
  assert.equal(BUDGETS.MAX_SPACES, 5);
  assert.equal(BUDGETS.MAX_IDEMPOTENT_RETRIES, 1);
  assert.equal(BUDGETS.MAX_MUTATION_RETRIES, 0);
  assert.equal(BUDGETS.ACTION_REF_TTL_MS, 15 * 60 * 1000);

  assert.equal(CLAIM_SCOPE.DISCOVERED_SAME_SITE_LINKED_CONTEXT, 'DISCOVERED_SAME_SITE_LINKED_CONTEXT');
  assert.equal(CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED, 'KVS_ONLY_JIRA_COMMENTS_PRESERVED');
  assert.equal(DISCOVERY_STATUS.COMPLETE, 'COMPLETE');
  assert.equal(SUPERSEDED_REASON.LINK_REMOVED, 'LINK_REMOVED');
  assert.equal(RESOURCE_TYPE.CONFLUENCE_PAGE, 'confluence_page');
  assert.equal(VERIFICATION_SOURCE.VIEWER_GATE_REDACTED, 'viewer_gate_redacted');
  assert.equal(CONTACT_KIND.GROUP_ADMIN_MANUAL, 'group_admin_manual');
  assert.equal(CONTACT_ROLE_BASIS.CONFLUENCE_PAGE_OWNER, 'confluence_page_owner');
  assert.equal(CONTACT_CONFIDENCE.SUGGESTED_ONLY, 'SUGGESTED_ONLY');
  assert.equal(ACTIONABLE_STATUSES.has('CONFIRMED_RESTRICTED'), true);
  assert.equal(ACTIONABLE_STATUSES.has('TARGET_USER_NOT_FOUND'), true);
  assert.equal(ACTIONABLE_STATUSES.has('UNVERIFIABLE_VIEWER_RESTRICTED'), false);
  assert.equal(REDACTED_LABELS.CONFLUENCE_PAGE, 'Restricted Confluence Page');
  assert.equal(REDACTED_LABELS.JIRA_ISSUE, 'Restricted Linked Jira Issue');
});

test('Increment 3: safe error normalization strips raw upstream bodies, URLs, credentials, and stacks', () => {
  const appErr = forbidden('Viewer cannot access issue');
  assert.equal(appErr instanceof AppError, true);
  const normApp = normalizeSafeError(appErr);
  assert.deepEqual(normApp, {
    ok: false,
    error: {
      httpStatus: 403,
      code: ERROR_CODE.FORBIDDEN,
      message: 'Viewer cannot access issue'
    }
  });

  const rawLeak = new Error(
    'Upstream failed: Bearer secret-jwt-token https://tenant.atlassian.net/wiki/spaces/SEC/pages/4161537/Secret-Merger-Plan body={"title":"Merger"}'
  );
  rawLeak.responseBody = '{"secret":"top-secret"}';
  const normUnknown = normalizeSafeError(rawLeak);
  assert.equal(normUnknown.ok, false);
  assert.equal(normUnknown.error.httpStatus, 500);
  assert.equal(normUnknown.error.code, ERROR_CODE.INTERNAL_ERROR);
  assert.doesNotMatch(JSON.stringify(normUnknown), /https?:\/\/|Bearer|Merger|4161537|top-secret|stack/i);

  const conflictErr = conflict(ERROR_CODE.ASSIGNEE_CHANGED, 'Assignee changed');
  assert.equal(normalizeSafeError(conflictErr).error.httpStatus, 409);
  assert.equal(normalizeSafeError(badRequest('Invalid input')).error.httpStatus, 400);
  assert.equal(normalizeSafeError(notFound('Missing')).error.httpStatus, 404);
});

test('Increment 3: structured logger enforces allowlisted keys and strips URLs, titles, bodies, and secrets', () => {
  assert.equal(ALLOWED_LOG_KEYS.has('event'), true);
  assert.equal(ALLOWED_LOG_KEYS.has('url'), false);
  assert.equal(ALLOWED_LOG_KEYS.has('title'), false);

  const sanitized = sanitizeLogEntry({
    level: 'info',
    event: 'readiness_checked',
    resolver: 'evaluateIssueReadiness',
    requestId: 'req-123',
    status: 'OK',
    httpStatus: 200,
    durationMs: 420,
    apiCallCount: 5,
    errorCode: 'https://tenant.atlassian.net/wiki/spaces/SEC/pages/4161537/Secret-Title',
    title: 'Confidential Board Deck',
    displayTitle: 'Confidential Board Deck',
    url: 'https://tenant.atlassian.net/wiki/spaces/SEC/pages/4161537/Secret-Title',
    summary: 'Layoff Plan',
    body: '{"raw":"upstream"}',
    secret: TEST_SECRET,
    accountId: '5b10a2844c20165700ede21g',
    authorization: 'Bearer super-secret'
  });

  assert.equal(sanitized.event, 'readiness_checked');
  assert.equal(sanitized.resolver, 'evaluateIssueReadiness');
  assert.equal(sanitized.httpStatus, 200);
  assert.equal(sanitized.durationMs, 420);
  assert.equal(sanitized.apiCallCount, 5);
  assert.equal(sanitized.errorCode, '[REDACTED]');
  for (const forbiddenKey of [
    'title',
    'displayTitle',
    'url',
    'summary',
    'body',
    'secret',
    'accountId',
    'authorization'
  ]) {
    assert.equal(forbiddenKey in sanitized, false, `Logger must strip ${forbiddenKey}`);
  }
  const serialized = JSON.stringify(sanitized);
  assert.doesNotMatch(serialized, /Confidential|Layoff|4161537|Secret-Title|super-secret|https?:\/\//i);

  const lines = [];
  const log = createLogger({
    sink: {
      info: (s) => lines.push(s),
      warn: (s) => lines.push(s),
      error: (s) => lines.push(s)
    },
    nowFn: () => '2026-12-18T12:00:00.000Z'
  });
  log.info({
    event: 'test_event',
    resolver: 'evaluateIssueReadiness',
    timestamp: 'SPOOFED_TIMESTAMP',
    errorCode: 'v1.aaaa.bbbb.cccc.dddd',
    title: 'LEAK_ME'
  });
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /LEAK_ME|SPOOFED_TIMESTAMP|v1\.aaaa/);
  assert.match(lines[0], /2026-12-18T12:00:00\.000Z/);
});

test('Increment 3: opaque actionRef is encrypted + HMAC-authenticated and enforces binding & TTL', () => {
  const now = 1_700_000_000_000;
  const token = signActionRef(
    {
      viewerAccountId: 'acct-viewer-1',
      issueId: '10023',
      targetAssigneeAccountId: 'acct-assignee-1',
      resourceType: 'confluence_page',
      resourceId: '4161537'
    },
    TEST_SECRET,
    { nowMs: now }
  );

  // Must be truly opaque: raw resourceId/accountId must NOT appear even after base64 decoding segments
  assert.equal(token.includes('4161537'), false);
  for (const seg of token.split('.')) {
    const decoded = Buffer.from(seg, 'base64url').toString('utf8');
    assert.equal(decoded.includes('4161537'), false, 'Opaque actionRef must not expose resourceId in plaintext');
    assert.equal(decoded.includes('acct-assignee-1'), false, 'Opaque actionRef must not expose accountId in plaintext');
  }

  // Valid verification succeeds
  const claims = verifyActionRef(token, TEST_SECRET, { nowMs: now + 60_000 });
  assert.equal(claims.viewerAccountId, 'acct-viewer-1');
  assert.equal(claims.issueId, '10023');
  assert.equal(claims.targetAssigneeAccountId, 'acct-assignee-1');
  assert.equal(claims.resourceType, 'confluence_page');
  assert.equal(claims.resourceId, '4161537');

  // Tampered HMAC rejected (403)
  const parts = token.split('.');
  const lastChar = parts[parts.length - 1].slice(-1);
  parts[parts.length - 1] = parts[parts.length - 1].slice(0, -1) + (lastChar === 'a' ? 'b' : 'a');
  assert.throws(
    () => verifyActionRef(parts.join('.'), TEST_SECRET, { nowMs: now + 1000 }),
    (err) => err instanceof AppError && err.httpStatus === 403
  );

  // Non-canonical base64url trailing character (F-L1) rejected (403)
  assert.throws(
    () => verifyActionRef(`${token}!`, TEST_SECRET, { nowMs: now + 1000 }),
    (err) => err instanceof AppError && err.httpStatus === 403
  );

  // Missing targetAssigneeAccountId rejected (409 ASSIGNEE_CHANGED)
  assert.throws(
    () =>
      validateActionRefContext(
        {
          actionRef: token,
          viewerAccountId: 'acct-viewer-1',
          issueId: '10023',
          targetAssigneeAccountId: undefined
        },
        TEST_SECRET,
        { nowMs: now + 1000 }
      ),
    (err) => err instanceof AppError && err.httpStatus === 409 && err.code === ERROR_CODE.ASSIGNEE_CHANGED
  );

  // Wrong secret rejected (403)
  assert.throws(
    () => verifyActionRef(token, 'f'.repeat(64), { nowMs: now + 1000 }),
    (err) => err instanceof AppError && err.httpStatus === 403
  );

  // Expired TTL rejected (409 STALE_ACTION)
  assert.throws(
    () => verifyActionRef(token, TEST_SECRET, { nowMs: now + BUDGETS.ACTION_REF_TTL_MS + 1 }),
    (err) => err instanceof AppError && err.httpStatus === 409 && err.code === ERROR_CODE.STALE_ACTION
  );

  // Wrong viewerAccountId rejected (403)
  assert.throws(
    () =>
      validateActionRefContext(
        {
          actionRef: token,
          viewerAccountId: 'acct-other-viewer',
          issueId: '10023',
          targetAssigneeAccountId: 'acct-assignee-1'
        },
        TEST_SECRET,
        { nowMs: now + 1000 }
      ),
    (err) => err instanceof AppError && err.httpStatus === 403
  );

  // Wrong issueId rejected (403)
  assert.throws(
    () =>
      validateActionRefContext(
        {
          actionRef: token,
          viewerAccountId: 'acct-viewer-1',
          issueId: '99999',
          targetAssigneeAccountId: 'acct-assignee-1'
        },
        TEST_SECRET,
        { nowMs: now + 1000 }
      ),
    (err) => err instanceof AppError && err.httpStatus === 403
  );

  // Reassigned issue rejected (409 ASSIGNEE_CHANGED)
  assert.throws(
    () =>
      validateActionRefContext(
        {
          actionRef: token,
          viewerAccountId: 'acct-viewer-1',
          issueId: '10023',
          targetAssigneeAccountId: 'acct-new-assignee'
        },
        TEST_SECRET,
        { nowMs: now + 1000 }
      ),
    (err) => err instanceof AppError && err.httpStatus === 409 && err.code === ERROR_CODE.ASSIGNEE_CHANGED
  );
});

test('Increment 3: guard derives identity strictly from req.context and rejects forged payload fields', () => {
  const ctx = extractTrustedIssueContext({
    context: {
      accountId: 'acct-viewer-1',
      siteUrl: 'https://example-site.atlassian.net',
      extension: {
        issue: { id: '10023', key: 'PROJ-1' },
        project: { id: '10000', key: 'PROJ' }
      }
    },
    payload: {}
  });
  assert.equal(ctx.viewerAccountId, 'acct-viewer-1');
  assert.equal(ctx.issueId, '10023');
  assert.equal(ctx.projectId, '10000');
  assert.equal(ctx.currentSiteHost, 'example-site.atlassian.net');

  // Reject missing accountId
  assert.throws(
    () => extractTrustedIssueContext({ context: { extension: { issue: { id: '10023' } } } }),
    (err) => err instanceof AppError && err.httpStatus === 403
  );

  // Reject non-numeric issueId
  assert.throws(
    () =>
      extractTrustedIssueContext({
        context: { accountId: 'acct-1', extension: { issue: { id: '10023; DROP' } } }
      }),
    (err) => err instanceof AppError && err.httpStatus === 403
  );

  // Reject forged payload fields (resourceId, targetAccountId, issueId, projectId, note)
  for (const badPayload of [
    { issueId: '47661' },
    { projectId: '10200' },
    { accountId: 'acct-victim' },
    { targetAccountId: 'acct-victim' },
    { resourceId: '4161537' },
    { note: 'secret free text' }
  ]) {
    assert.throws(
      () => assertCleanResolverPayload('evaluateIssueReadiness', badPayload),
      (err) => err instanceof AppError && err.httpStatus === 400
    );
  }

  // Project context extraction
  const projCtx = extractTrustedProjectContext({
    context: {
      accountId: 'acct-admin-1',
      extension: { project: { id: '10000', key: 'PROJ' } }
    },
    payload: { cursor: 'abc' }
  });
  assert.equal(projCtx.viewerAccountId, 'acct-admin-1');
  assert.equal(projCtx.projectId, '10000');
});

test('Increment 3: assertIssueViewerAccess fails closed before privileged calls and binds server-derived assignee', async () => {
  // Non-200 asUser() issue GET -> 403 fail-closed
  let serverInfoCalledOnDenied = false;
  await assert.rejects(
    () =>
      assertIssueViewerAccess({
        req: {
          context: {
            accountId: 'acct-unauth',
            siteUrl: 'https://example-site.atlassian.net',
            extension: { issue: { id: '47661' }, project: { id: '10000' } }
          },
          payload: {}
        },
        asUserJiraClient: {
          async getIssue() {
            return { status: 404, ok: false, body: { errorMessages: ['Issue does not exist'] } };
          },
          async getServerInfo() {
            serverInfoCalledOnDenied = true;
            return { status: 200, ok: true, body: { baseUrl: 'https://example-site.atlassian.net' } };
          }
        }
      }),
    (err) => err instanceof AppError && err.httpStatus === 403
  );
  assert.equal(serverInfoCalledOnDenied, false, 'Must fail closed before secondary API calls');

  // Mismatched project context -> 403 fail-closed
  await assert.rejects(
    () =>
      assertIssueViewerAccess({
        req: {
          context: {
            accountId: 'acct-viewer',
            siteUrl: 'https://example-site.atlassian.net',
            extension: { issue: { id: '10023' }, project: { id: '10000' } }
          },
          payload: {}
        },
        asUserJiraClient: {
          async getIssue() {
            return {
              status: 200,
              ok: true,
              body: {
                id: '10023',
                key: 'OTHER-1',
                fields: {
                  project: { id: '99999' },
                  assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
                }
              }
            };
          }
        }
      }),
    (err) => err instanceof AppError && err.httpStatus === 403
  );

  // Valid asUser() 200 -> returns server-derived assignee and falls back to serverInfo when siteUrl omitted
  let serverInfoCalls = 0;
  const siteHostCache = new Map();
  const res = await assertIssueViewerAccess({
    req: {
      context: {
        accountId: 'acct-assignor',
        cloudId: 'cloud-1',
        extension: { issue: { id: '10023' }, project: { id: '10000' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getIssue(issueId) {
        assert.equal(issueId, '10023');
        return {
          status: 200,
          ok: true,
          body: {
            id: '10023',
            key: 'PROJ-1',
            fields: {
              project: { id: '10000' },
              assignee: { accountId: 'acct-assignee-real', displayName: 'Real Assignee' },
              reporter: { accountId: 'acct-reporter', displayName: 'Reporter' }
            }
          }
        };
      },
      async getServerInfo() {
        serverInfoCalls += 1;
        return { status: 200, ok: true, body: { baseUrl: 'https://Fallback-Site.atlassian.net' } };
      }
    },
    siteHostCache
  });

  assert.equal(res.viewerAccountId, 'acct-assignor');
  assert.equal(res.issueId, '10023');
  assert.equal(res.projectId, '10000');
  assert.equal(res.currentSiteHost, 'fallback-site.atlassian.net');
  assert.deepEqual(res.assignee, {
    accountId: 'acct-assignee-real',
    displayName: 'Real Assignee',
    active: true
  });
  assert.equal(res.viewerIsAssignee, false);
  assert.equal(serverInfoCalls, 1);

  // Warm cache avoids repeated serverInfo calls
  await assertIssueViewerAccess({
    req: {
      context: {
        accountId: 'acct-assignee-real',
        cloudId: 'cloud-1',
        extension: { issue: { id: '10023' }, project: { id: '10000' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getIssue() {
        return {
          status: 200,
          ok: true,
          body: {
            id: '10023',
            key: 'PROJ-1',
            fields: {
              project: { id: '10000' },
              assignee: { accountId: 'acct-assignee-real', displayName: 'Real Assignee' }
            }
          }
        };
      },
      async getServerInfo() {
        serverInfoCalls += 1;
        return { status: 200, ok: true, body: { baseUrl: 'https://fallback-site.atlassian.net' } };
      }
    },
    siteHostCache
  });
  assert.equal(serverInfoCalls, 1);
});

test('Increment 3: assertProjectAdmin, symmetric viewer gate, and explicit resolver auth boundaries', async () => {
  // Admin allowed
  const okAdmin = await assertProjectAdmin({
    projectId: '10000',
    asUserJiraClient: {
      async getMyPermissions(pid) {
        assert.equal(pid, '10000');
        return {
          status: 200,
          ok: true,
          body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } }
        };
      }
    }
  });
  assert.equal(okAdmin, true);

  // Non-admin rejected 403
  await assert.rejects(
    () =>
      assertProjectAdmin({
        projectId: '10000',
        asUserJiraClient: {
          async getMyPermissions() {
            return {
              status: 200,
              ok: true,
              body: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } }
            };
          }
        }
      }),
    (err) => err instanceof AppError && err.httpStatus === 403
  );

  // checkProjectAdmin returns false safely on error
  const notAdmin = await checkProjectAdmin({
    projectId: '10000',
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 403, ok: false, body: {} };
      }
    }
  });
  assert.equal(notAdmin, false);

  // Symmetric viewer gate blocks cross-user check when viewer is not authorized or target != assignee
  assert.equal(
    assertSymmetricViewerGate({
      viewerIsAssignee: false,
      viewerAuthorized: false,
      targetAccountId: 'acct-assignee',
      issueAssigneeAccountId: 'acct-assignee',
      linkedToIssue: true
    }).allowed,
    false
  );
  assert.equal(
    assertSymmetricViewerGate({
      viewerIsAssignee: false,
      viewerAuthorized: true,
      targetAccountId: 'acct-arbitrary-other',
      issueAssigneeAccountId: 'acct-assignee',
      linkedToIssue: true
    }).allowed,
    false
  );
  assert.equal(
    assertSymmetricViewerGate({
      viewerIsAssignee: false,
      viewerAuthorized: true,
      targetAccountId: 'acct-assignee',
      issueAssigneeAccountId: 'acct-assignee',
      linkedToIssue: false
    }).allowed,
    false
  );
  assert.equal(
    assertSymmetricViewerGate({
      viewerIsAssignee: false,
      viewerAuthorized: true,
      targetAccountId: 'acct-assignee',
      issueAssigneeAccountId: 'acct-assignee',
      linkedToIssue: true
    }).allowed,
    true
  );

  // Explicit resolver authorization boundaries exist for all 5 canonical resolvers
  for (const key of [
    'evaluateIssueReadiness',
    'createAccessRequest',
    'cancelAccessRequest',
    'getProjectHubData',
    'clearProjectRequests'
  ]) {
    assert.ok(RESOLVER_AUTH_BOUNDARIES[key], `Missing auth boundary for ${key}`);
    assert.equal(RESOLVER_AUTH_BOUNDARIES[key].callerIdentitySource, 'req.context.accountId');
  }
});
