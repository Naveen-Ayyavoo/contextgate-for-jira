import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ITEM_VERIFICATION_STATUS,
  RESOURCE_TYPE,
  VERIFICATION_SOURCE,
  CONTACT_KIND,
  CONTACT_CONFIDENCE,
  BUDGETS
} from '../src/contracts/constants.js';
import {
  createBudgetController,
  safeParseForgeResponse
} from '../src/verification/httpClient.js';
import {
  mapJiraBulkPermissionsResponse,
  mapConfluencePermissionCheckResponse,
  mapConfluenceViewerPageGateResponse
} from '../src/verification/errorMapper.js';
import {
  verifyJiraAccess,
  verifyConfluencePages
} from '../src/verification/engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('Increment 5: ADR-002 decoupled Confluence 4161537 allow & deny never calls asApp page GET and never downgrades 200 verdict', async () => {
  let asAppPageGetCalls = 0;
  let asAppPermCheckCalls = 0;
  let capturedPermPayload = null;

  const pages = [
    {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '4161537',
      displayTitle: 'Confluence Page 4161537',
      canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
      sources: ['description:inlineCard'],
      linkedToIssue: true
    },
    {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '4161538',
      displayTitle: 'Confluence Page 4161538',
      canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161538',
      sources: ['remotelink'],
      linkedToIssue: true
    }
  ];

  const res = await verifyConfluencePages({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      reporter: { accountId: 'acct-reporter', displayName: 'Reporter' }
    },
    pages,
    asUserConfluenceClient: {
      async getPage(pageId) {
        return {
          status: 200,
          ok: true,
          body: {
            id: pageId,
            title: pageId === '4161537' ? 'Human Restricted Spec' : 'Shared Spec',
            spaceId: 'space-1',
            ownerId: 'acct-owner-1'
          }
        };
      },
      async getSpacePermissions() {
        return { status: 200, ok: true, body: { results: [] } };
      }
    },
    asAppConfluenceClient: {
      async getPage() {
        asAppPageGetCalls += 1;
        return { status: 404, ok: false, body: { message: 'Not Found' } };
      },
      async checkPermission(pageId, payload) {
        asAppPermCheckCalls += 1;
        capturedPermPayload = payload;
        if (pageId === '4161537') {
          return {
            status: 200,
            ok: true,
            body: {
              hasPermission: false,
              errors: [{ message: { key: 'content.permission.check.user.no.content.permission' } }]
            }
          };
        }
        return { status: 200, ok: true, body: { hasPermission: true, errors: [] } };
      }
    }
  });

  assert.equal(asAppPageGetCalls, 0, 'asApp() page GET must NEVER be called');
  assert.equal(asAppPermCheckCalls, 2);
  assert.deepEqual(capturedPermPayload, {
    subject: { type: 'user', identifier: 'acct-assignee' },
    operation: 'read'
  });

  const denied = res.items.find((i) => i.resourceId === '4161537');
  const allowed = res.items.find((i) => i.resourceId === '4161538');
  assert.equal(denied.status, ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED);
  assert.equal(denied.verificationSource, VERIFICATION_SOURCE.CONFLUENCE_PERMISSION_CHECK_AS_APP);
  assert.equal(denied.reasonKey, 'content.permission.check.user.no.content.permission');
  assert.equal(denied.displayTitle, 'Human Restricted Spec');
  assert.equal(denied.suggestedContact.accountId, 'acct-owner-1');
  assert.equal(denied.suggestedContact.contactConfidence, CONTACT_CONFIDENCE.SUGGESTED_ONLY);
  assert.equal(denied.suggestedContact.jiraIssueAccessVerified, false);

  assert.equal(allowed.status, ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE);
  assert.equal(allowed.verificationSource, VERIFICATION_SOURCE.CONFLUENCE_PERMISSION_CHECK_AS_APP);
  assert.equal(allowed.displayTitle, 'Shared Spec');
});

test('Increment 5: symmetric viewer gate suppresses asApp calls for unauthorized viewer on Confluence AND Jira', async () => {
  let asAppConfluenceCalls = 0;
  const confRes = await verifyConfluencePages({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      reporter: null
    },
    pages: [
      {
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: '4161537',
        displayTitle: 'Confluence Page 4161537',
        canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/SEC/pages/4161537',
        sources: ['comment:9001:inlineCard'],
        linkedToIssue: true
      }
    ],
    asUserConfluenceClient: {
      async getPage() {
        return { status: 404, ok: false, body: { message: 'Content not found' } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        asAppConfluenceCalls += 1;
        return { status: 200, ok: true, body: { hasPermission: true } };
      }
    }
  });

  assert.equal(asAppConfluenceCalls, 0, 'Viewer 404 must suppress asApp() Confluence permission check');
  assert.equal(confRes.items[0].status, ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED);
  assert.equal(confRes.items[0].redacted, true);
  assert.equal(confRes.items[0].verificationSource, VERIFICATION_SOURCE.VIEWER_GATE_REDACTED);

  // Jira symmetric gate: any linked Jira item without viewerAuthorized=true is never sent to asApp()
  let capturedJiraIssues = null;
  const jiraRes = await verifyJiraAccess({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
    },
    linkedJiraIssues: [
      {
        resourceType: RESOURCE_TYPE.JIRA_ISSUE,
        resourceId: '47661',
        displayTitle: 'Restricted Security Issue',
        canonicalUrl: 'https://example-site.atlassian.net/browse/SEC-1',
        sources: ['issuelinks'],
        viewerAuthorized: true,
        linkedToIssue: true
      },
      {
        resourceType: RESOURCE_TYPE.JIRA_ISSUE,
        resourceId: '99991',
        displayTitle: 'Unauthorized Linked Issue',
        canonicalUrl: 'https://example-site.atlassian.net/browse/SEC-2',
        sources: ['issuelinks'],
        viewerAuthorized: false,
        linkedToIssue: true
      }
    ],
    asAppJiraClient: {
      async checkBulkPermissions(payload) {
        assert.equal(payload.accountId, 'acct-assignee', 'asApp bulk check must strictly target server-derived assignee');
        capturedJiraIssues = payload.projectPermissions[0].issues;
        // Primary 10023 omitted (blocked for assignee), 47661 omitted (blocked for assignee)
        return {
          status: 200,
          ok: true,
          body: {
            projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [], projects: [] }]
          }
        };
      }
    }
  });

  assert.deepEqual(capturedJiraIssues, [10023, 47661], 'Un-authorized issue 99991 must NOT be sent to asApp()');
  assert.equal(jiraRes.primaryIssueAccess.status, ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED);
  const blocked = jiraRes.jiraItems.find((i) => i.resourceId === '47661');
  const unauth = jiraRes.jiraItems.find((i) => i.resourceId === '99991');
  assert.equal(blocked.status, ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED);
  assert.equal(unauth.status, ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED);
  assert.equal(unauth.redacted, true);
});

test('Increment 5: Path A assignee self-check uses asUser() exclusively and redacts blocked pages without page GET', async () => {
  let asAppCalled = false;
  let asUserPageGetIds = [];

  const confRes = await verifyConfluencePages({
    context: {
      viewerAccountId: 'acct-assignee',
      issueId: '10023',
      viewerIsAssignee: true,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      reporter: null
    },
    pages: [
      {
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: '100',
        displayTitle: 'Confluence Page 100',
        canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/100',
        sources: ['description:inlineCard'],
        linkedToIssue: true
      },
      {
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: '200',
        displayTitle: 'Confluence Page 200',
        canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/200',
        sources: ['comment:9001:inlineCard'],
        linkedToIssue: true
      }
    ],
    asUserConfluenceClient: {
      async checkPermission(pageId, payload) {
        assert.equal(payload.subject.identifier, 'acct-assignee');
        return {
          status: 200,
          ok: true,
          body: { hasPermission: pageId === '100', errors: [] }
        };
      },
      async getPage(pageId) {
        asUserPageGetIds.push(pageId);
        return { status: 200, ok: true, body: { id: pageId, title: 'Accessible Page 100' } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        asAppCalled = true;
        return { status: 200, ok: true, body: { hasPermission: true } };
      }
    }
  });

  assert.equal(asAppCalled, false, 'Assignee self-check must not call asApp()');
  assert.deepEqual(asUserPageGetIds, ['100'], 'Page GET only called for confirmed accessible page');

  const p100 = confRes.items.find((i) => i.resourceId === '100');
  const p200 = confRes.items.find((i) => i.resourceId === '200');
  assert.equal(p100.status, ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE);
  assert.equal(p100.displayTitle, 'Accessible Page 100');
  assert.equal(p100.verificationSource, VERIFICATION_SOURCE.CONFLUENCE_PERMISSION_CHECK_AS_USER_SELF);

  assert.equal(p200.status, ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED);
  assert.equal(p200.redacted, true);

  // Jira Path A self-check uses asUser() with 0 asApp() calls
  const jiraRes = await verifyJiraAccess({
    context: {
      viewerAccountId: 'acct-assignee',
      issueId: '10023',
      viewerIsAssignee: true,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
    },
    linkedJiraIssues: [
      {
        resourceType: RESOURCE_TYPE.JIRA_ISSUE,
        resourceId: '10055',
        displayTitle: 'PROJ-5',
        canonicalUrl: 'https://example-site.atlassian.net/browse/PROJ-5',
        sources: ['issuelinks'],
        viewerAuthorized: true,
        linkedToIssue: true
      }
    ],
    asAppJiraClient: {
      async checkBulkPermissions() {
        throw new Error('Must not call asApp() when viewerIsAssignee');
      }
    }
  });
  assert.equal(jiraRes.primaryIssueAccess.status, ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE);
  assert.equal(jiraRes.primaryIssueAccess.verificationSource, VERIFICATION_SOURCE.JIRA_AS_USER_SELF);
  assert.equal(jiraRes.jiraItems[0].status, ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE);
});

test('Increment 5: exhaustive HTTP & malformed-response mapping table (G7)', () => {
  // Jira malformed 200 (missing projectPermissions, empty object, HTML)
  for (const badBody of [{}, { projectPermissions: 'invalid' }, '<html>error</html>', null]) {
    const mapped = mapJiraBulkPermissionsResponse({ status: 200, body: badBody, issueIds: ['10023'] });
    assert.equal(mapped.get('10023').status, ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE);
  }

  // Jira 401, 403, 404 user-not-found, 404 ambiguous, 429, 500, timeout
  assert.equal(
    mapJiraBulkPermissionsResponse({ status: 401, body: {}, issueIds: ['1'] }).get('1').status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_AUTH
  );
  assert.equal(
    mapJiraBulkPermissionsResponse({ status: 403, body: {}, issueIds: ['1'] }).get('1').status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_INSUFFICIENT_AUTHORITY
  );
  assert.equal(
    mapJiraBulkPermissionsResponse({
      status: 404,
      body: { errorMessages: ['The specified user does not exist'] },
      issueIds: ['1']
    }).get('1').status,
    ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND
  );
  assert.equal(
    mapJiraBulkPermissionsResponse({
      status: 404,
      body: { errorMessages: ['Not Found'] },
      issueIds: ['1']
    }).get('1').status,
    ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE
  );
  assert.equal(
    mapJiraBulkPermissionsResponse({ status: 429, body: {}, issueIds: ['1'] }).get('1').status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR
  );
  assert.equal(
    mapJiraBulkPermissionsResponse({ status: 503, body: {}, issueIds: ['1'] }).get('1').status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR
  );
  assert.equal(
    mapJiraBulkPermissionsResponse({ errorType: 'TIMEOUT', issueIds: ['1'] }).get('1').status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT
  );

  // Confluence permission/check malformed 200
  for (const badBody of [{}, { hasPermission: 'true' }, { hasPermission: 1 }, '<html>502</html>', null]) {
    const res = mapConfluencePermissionCheckResponse({
      status: 200,
      body: badBody,
      mode: 'asApp',
      viewerAuthorized: true
    });
    assert.equal(res.status, ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE);
  }

  // Confluence 404 variants (strictly distinguished)
  const noUser = mapConfluencePermissionCheckResponse({
    status: 404,
    body: { message: 'No user with id 712020:abc found' },
    mode: 'asApp',
    viewerAuthorized: true
  });
  assert.equal(noUser.status, ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND);
  assert.equal(noUser.reasonKey, 'confluence_user_not_found');

  const contentNotFound = mapConfluencePermissionCheckResponse({
    status: 404,
    body: { message: 'Content not found for id 4161537' },
    mode: 'asApp',
    viewerAuthorized: true
  });
  assert.equal(contentNotFound.status, ITEM_VERIFICATION_STATUS.UNVERIFIABLE_APP_RESTRICTED);

  const ambiguousSelf404 = mapConfluencePermissionCheckResponse({
    status: 404,
    body: { message: 'Content not found' },
    mode: 'asUser',
    viewerAuthorized: false
  });
  assert.equal(ambiguousSelf404.status, ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE);

  // Confluence 401 / missing install -> CONFLUENCE_NOT_CONNECTED
  const notConnected = mapConfluencePermissionCheckResponse({
    status: 401,
    body: { message: 'Unauthorized' },
    mode: 'asApp',
    viewerAuthorized: true
  });
  assert.equal(notConnected.status, ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED);

  // Confluence 403 on asApp -> CHECK_FAILED_INSUFFICIENT_AUTHORITY
  const noAuth = mapConfluencePermissionCheckResponse({
    status: 403,
    body: {},
    mode: 'asApp',
    viewerAuthorized: true
  });
  assert.equal(noAuth.status, ITEM_VERIFICATION_STATUS.CHECK_FAILED_INSUFFICIENT_AUTHORITY);

  // Confluence viewer gate 403/404/401/200-malformed
  assert.equal(
    mapConfluenceViewerPageGateResponse({ status: 403, body: {} }).status,
    ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED
  );
  assert.equal(
    mapConfluenceViewerPageGateResponse({ status: 401, body: {} }).status,
    ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED
  );
  assert.equal(
    mapConfluenceViewerPageGateResponse({ status: 200, body: 'not-json' }).status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE
  );
});

test('Increment 5: budget controller enforces 18s deadline, <=55 calls, concurrency <=4, max 1 idempotent retry, 0 mutation retries', async () => {
  // 1. Concurrency <= 4
  let inFlight = 0;
  let maxObserved = 0;
  const ctrl = createBudgetController({
    startedAt: 1000,
    nowFn: () => 1000,
    sleepFn: async () => {}
  });
  const tasks = Array.from({ length: 12 }, (_, idx) => async () => {
    inFlight += 1;
    maxObserved = Math.max(maxObserved, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;
    return idx;
  });
  const results = await ctrl.runWithConcurrency(tasks, BUDGETS.MAX_CONCURRENCY);
  assert.equal(results.length, 12);
  assert.ok(maxObserved <= BUDGETS.MAX_CONCURRENCY, `Concurrency ${maxObserved} exceeded 4`);

  // 2. Max 1 retry on idempotent 429; 0 retries on non-idempotent mutation
  let idempotentAttempts = 0;
  const retryRes = await ctrl.executeRequest({
    idempotent: true,
    fn: async () => {
      idempotentAttempts += 1;
      if (idempotentAttempts === 1) return { status: 429, ok: false, body: {} };
      return { status: 200, ok: true, body: { hasPermission: true } };
    }
  });
  assert.equal(idempotentAttempts, 2);
  assert.equal(retryRes.status, 200);

  let mutationAttempts = 0;
  const mutRes = await ctrl.executeRequest({
    idempotent: false,
    fn: async () => {
      mutationAttempts += 1;
      return { status: 503, ok: false, body: {} };
    }
  });
  assert.equal(mutationAttempts, 1, 'Mutating calls must perform 0 automatic retries');
  assert.equal(mutRes.status, 503);

  // 3. Soft 18s deadline halts remaining checks cleanly and flags deadlineReached=true
  let clock = 1000;
  const deadlineCtrl = createBudgetController({
    startedAt: 1000,
    softDeadlineMs: 18000,
    nowFn: () => clock,
    sleepFn: async () => {}
  });
  clock = 19500; // past 18s soft deadline
  let dispatchedAfterDeadline = false;
  const timedOut = await deadlineCtrl.executeRequest({
    idempotent: true,
    fn: async () => {
      dispatchedAfterDeadline = true;
      return { status: 200, ok: true, body: {} };
    }
  });
  assert.equal(dispatchedAfterDeadline, false);
  assert.equal(timedOut.errorType, 'DEADLINE_EXCEEDED');
  assert.equal(deadlineCtrl.isDeadlineReached(), true);

  // 4. Total REST call cap <= 55 enforced strictly
  const capCtrl = createBudgetController({
    startedAt: 1000,
    maxCalls: 3,
    nowFn: () => 1000,
    sleepFn: async () => {}
  });
  for (let i = 0; i < 3; i += 1) {
    const r = await capCtrl.executeRequest({ fn: async () => ({ status: 200, ok: true, body: {} }) });
    assert.equal(r.status, 200);
  }
  const fourth = await capCtrl.executeRequest({ fn: async () => ({ status: 200, ok: true, body: {} }) });
  assert.equal(fourth.errorType, 'BUDGET_EXCEEDED');
  assert.equal(capCtrl.getApiCallCount(), 3);
});

test('Increment 5: group-based space admin returns group_admin_manual (0 group enumeration), spaces capped at 5, and Confluence 401 short-circuits', async () => {
  const spaceCalls = new Set();
  const pages = Array.from({ length: 7 }, (_, i) => ({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: String(500 + i),
    displayTitle: `Page ${500 + i}`,
    canonicalUrl: `https://example-site.atlassian.net/wiki/spaces/S${i}/pages/${500 + i}`,
    sources: ['description:inlineCard'],
    linkedToIssue: true
  }));

  const res = await verifyConfluencePages({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      reporter: { accountId: 'acct-reporter', displayName: 'Reporter' }
    },
    pages,
    asUserConfluenceClient: {
      async getPage(pageId) {
        const idx = Number(pageId) - 500;
        return {
          status: 200,
          ok: true,
          body: { id: pageId, title: `Doc ${idx}`, spaceId: `space-${idx}`, ownerId: null, authorId: null }
        };
      },
      async getSpacePermissions(spaceId) {
        spaceCalls.add(spaceId);
        return {
          status: 200,
          ok: true,
          body: {
            results: [
              {
                principal: { type: 'group', id: 'grp-admins' },
                operation: { key: 'administer', targetType: 'space' }
              }
            ]
          }
        };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        return { status: 200, ok: true, body: { hasPermission: false, errors: [] } };
      }
    }
  });

  assert.equal(spaceCalls.size, BUDGETS.MAX_SPACES, 'Unique space permission lookups must be capped at 5');
  const firstContact = res.items[0].suggestedContact;
  assert.equal(firstContact.contactKind, CONTACT_KIND.GROUP_ADMIN_MANUAL);
  assert.equal(firstContact.accountId, null);
  assert.equal(firstContact.contactConfidence, CONTACT_CONFIDENCE.SUGGESTED_ONLY);

  // Confluence 401 short-circuits remaining pages
  let gateCalls = 0;
  const disconnectedRes = await verifyConfluencePages({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      reporter: null
    },
    pages: pages.slice(0, 5),
    budgetController: createBudgetController({ maxConcurrency: 1, nowFn: () => 1000, sleepFn: async () => {} }),
    asUserConfluenceClient: {
      async getPage() {
        gateCalls += 1;
        return { status: 401, ok: false, body: { message: 'Confluence not connected' } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        throw new Error('Must not call asApp() when Confluence is disconnected');
      }
    }
  });
  assert.equal(gateCalls, 1, '401 CONFLUENCE_NOT_CONNECTED must short-circuit remaining pages');
  assert.equal(disconnectedRes.confluenceConnected, false);
  assert.equal(
    disconnectedRes.items.every((i) => i.status === ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED),
    true
  );
});

test('Increment 5: review hardening (F-H1 redaction on errors, F-M2 safe integer, F-M3 strict BROWSE_PROJECTS, F-L2 pageId binding, CR-1 budget exhaustion, httpClient coverage)', async () => {
  // F-M2: 19-digit unsafe Jira ID is NOT rounded and NOT passed to asApp()
  let bulkSent = false;
  const unsafeRes = await verifyJiraAccess({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '1234567890123456789',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
    },
    linkedJiraIssues: [],
    asAppJiraClient: {
      async checkBulkPermissions() {
        bulkSent = true;
        return { status: 200, ok: true, body: { projectPermissions: [] } };
      }
    }
  });
  assert.equal(bulkSent, false, 'Unsafe >MAX_SAFE_INTEGER issue ID must not be rounded and sent to asApp()');
  assert.equal(unsafeRes.primaryIssueAccess.status, ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE);

  // F-M3 / CR-4: wrong permission entry in projectPermissions[] MUST map to CHECK_FAILED_MALFORMED_RESPONSE (not fallback)
  const wrongPerm = mapJiraBulkPermissionsResponse({
    status: 200,
    body: { projectPermissions: [{ permission: 'ADMINISTER_PROJECTS', issues: [10023] }] },
    issueIds: ['10023']
  });
  assert.equal(wrongPerm.get('10023').status, ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE);

  // F-M3: broad "no user permissions configured" 404 maps to ambiguous NOT_FOUND_OR_INACCESSIBLE, not TARGET_USER_NOT_FOUND
  const broad404 = mapJiraBulkPermissionsResponse({
    status: 404,
    body: { errorMessages: ['No user permissions configured for scheme'] },
    issueIds: ['10023']
  });
  assert.equal(broad404.get('10023').status, ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE);

  // F-M3: non-positive / non-numeric IDs in issues[] rejected as malformed
  const badIssueElem = mapJiraBulkPermissionsResponse({
    status: 200,
    body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [0] }] },
    issueIds: ['10023']
  });
  assert.equal(badIssueElem.get('10023').status, ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE);

  // F-L2: Confluence viewer gate rejects mismatched body.id
  const idMismatch = mapConfluenceViewerPageGateResponse({
    status: 200,
    body: { id: '999999', title: 'Wrong Page' },
    expectedPageId: '4161537'
  });
  assert.equal(idMismatch.authorized, false);
  assert.equal(idMismatch.status, ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE);

  // Confluence asUser 403 maps to NOT_FOUND_OR_INACCESSIBLE; 429 & 500 & transport failures map cleanly
  assert.equal(
    mapConfluencePermissionCheckResponse({ status: 403, mode: 'asUser' }).status,
    ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE
  );
  assert.equal(
    mapConfluencePermissionCheckResponse({ status: 429, mode: 'asApp' }).status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR
  );
  assert.equal(
    mapConfluencePermissionCheckResponse({ status: 502, mode: 'asApp' }).status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR
  );
  assert.equal(
    mapConfluencePermissionCheckResponse({ errorType: 'DEADLINE_EXCEEDED' }).status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT
  );
  assert.equal(
    mapConfluencePermissionCheckResponse({ errorType: 'CONFLUENCE_NOT_CONNECTED' }).status,
    ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED
  );
  assert.equal(
    mapConfluenceViewerPageGateResponse({ status: 429 }).status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR
  );
  assert.equal(
    mapConfluenceViewerPageGateResponse({ status: 503 }).status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR
  );
  assert.equal(
    mapConfluenceViewerPageGateResponse({ errorType: 'TIMEOUT' }).status,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT
  );

  // CR-1 + F-H1: maxCalls exhaustion marks deadlineReached=true AND redacts skipped pages
  const tightBudget = createBudgetController({
    startedAt: 1000,
    maxCalls: 1,
    maxConcurrency: 1,
    nowFn: () => 1000,
    sleepFn: async () => {}
  });
  const twoPages = [
    {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '4161537',
      displayTitle: 'Page 4161537',
      canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/SEC/pages/4161537',
      sources: ['comment:9001:inlineCard'],
      linkedToIssue: true
    },
    {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '4161538',
      displayTitle: 'Page 4161538',
      canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/SEC/pages/4161538',
      sources: ['comment:9002:inlineCard'],
      linkedToIssue: true
    }
  ];
  const budgetRes = await verifyConfluencePages({
    context: {
      viewerAccountId: 'acct-assignee',
      issueId: '10023',
      viewerIsAssignee: true,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      reporter: null
    },
    pages: twoPages,
    budgetController: tightBudget,
    asUserConfluenceClient: {
      async checkPermission() {
        return { status: 200, ok: true, body: { hasPermission: true } };
      }
    },
    asAppConfluenceClient: {}
  });
  assert.equal(tightBudget.isDeadlineReached(), true, 'Skipping page on maxCalls exhaustion must set deadlineReached=true');
  assert.equal(budgetRes.items[1].status, ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT);
  assert.equal(budgetRes.items[1].redacted, true);

  // safeParseForgeResponse and httpClient error/retry/missing-install branches
  const jsonParsed = await safeParseForgeResponse({
    status: 200,
    ok: true,
    async text() {
      return '{"ok":true}';
    }
  });
  assert.deepEqual(jsonParsed.body, { ok: true });

  const textParsed = await safeParseForgeResponse({
    status: 502,
    ok: false,
    async text() {
      return '<html>Bad Gateway</html>';
    }
  });
  assert.equal(textParsed.body, '<html>Bad Gateway</html>');

  const retryCtrl = createBudgetController({ startedAt: 1000, nowFn: () => 1000, sleepFn: async () => {} });
  const missingInstall = await retryCtrl.executeRequest({
    fn: async () => {
      throw new Error('App is not installed on Confluence site');
    }
  });
  assert.equal(missingInstall.errorType, 'CONFLUENCE_NOT_CONNECTED');

  let netAttempts = 0;
  const timeoutErr = await retryCtrl.executeRequest({
    idempotent: true,
    fn: async () => {
      netAttempts += 1;
      const e = new Error('The operation timed out');
      e.name = 'TimeoutError';
      throw e;
    }
  });
  assert.equal(netAttempts, 2);
  assert.equal(timeoutErr.errorType, 'TIMEOUT');
});

test('Increment 5: static policy scan confirms zero banned APIs in app/src/', () => {
  const srcRoot = path.resolve(__dirname, '../src');
  const files = [];
  function collect(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(full);
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.jsx')) files.push(full);
    }
  }
  collect(srcRoot);

  const bannedPatterns = [
    /user\/permission\/search/i,
    /\/restriction\/byOperation/i,
    /\/rest\/api\/content\/[^'"`\s]+\/restriction/i,
    /\/issue\/[^'"`\s]+\/notify/i,
    /onConfluenceContent/i,
    /asApp\(\)\.requestConfluence\([^)]*\/v2\/pages/i,
    /asApp\(\)\.requestJira\([^)]*\/issue\//i,
    /method:\s*['"]DELETE['"][\s\S]{0,120}comment/i
  ];

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    for (const pattern of bannedPatterns) {
      assert.doesNotMatch(content, pattern, `Banned API pattern ${pattern} found in ${file}`);
    }
  }
});
