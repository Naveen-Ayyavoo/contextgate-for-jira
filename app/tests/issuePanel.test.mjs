import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ALL_ITEM_VERIFICATION_STATUSES,
  BUDGETS,
  COMMENT_STATE,
  CONTACT_CONFIDENCE,
  CONTACT_KIND,
  DISCOVERY_STATUS,
  ERROR_CODE,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  REDACTED_LABELS,
  REQUEST_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import * as issuePanelModel from '../src/frontend/issuePanelModel.js';
import {
  parseResolverResponse,
  parseMutationResponse,
  getOverallStatusDisplay,
  getItemStatusDisplay,
  getRequestStatusDisplay,
  getCommentStateDisplay,
  groupReadinessItems,
  buildDiscoveryNotices,
  formatResourceForDisplay,
  formatAccessRequestForDisplay,
  createReverifyGuard
} from '../src/frontend/issuePanelModel.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('Increment 7: parseResolverResponse never falls back to READY on missing, null, malformed, or error payloads', () => {
  const invalidPayloads = [
    null,
    undefined,
    '',
    {},
    { message: 'ok' },
    { overallStatus: 'UNKNOWN_STATE', discoveryStatus: 'COMPLETE', coverage: {}, items: [] },
    { overallStatus: OVERALL_READINESS_STATUS.READY, discoveryStatus: 'COMPLETE', coverage: null, items: [] },
    { overallStatus: OVERALL_READINESS_STATUS.READY, discoveryStatus: 'COMPLETE', coverage: {}, items: 'not-array' }
  ];

  for (const payload of invalidPayloads) {
    const parsed = parseResolverResponse(payload);
    assert.equal(parsed.kind, 'ERROR', `Expected ERROR for payload ${JSON.stringify(payload)}`);
    assert.notEqual(parsed.data?.overallStatus, OVERALL_READINESS_STATUS.READY);
    assert.doesNotMatch(parsed.title, /\bREADY\b/i);
  }

  // Normalized safe backend errors map cleanly by category
  const auth401 = parseResolverResponse({
    ok: false,
    error: { httpStatus: 401, code: ERROR_CODE.UNAUTHORIZED, message: 'Authentication required.' }
  });
  assert.equal(auth401.kind, 'ERROR');
  assert.equal(auth401.errorCategory, 'AUTH');

  const auth403 = parseResolverResponse({
    ok: false,
    error: { httpStatus: 403, code: ERROR_CODE.FORBIDDEN, message: 'Access denied.' }
  });
  assert.equal(auth403.kind, 'ERROR');
  assert.equal(auth403.errorCategory, 'FORBIDDEN');

  const timeoutErr = parseResolverResponse({
    ok: false,
    error: { httpStatus: 504, code: ERROR_CODE.INTERNAL_ERROR, message: 'Timed out.' }
  });
  assert.equal(timeoutErr.kind, 'ERROR');
  assert.equal(timeoutErr.errorCategory, 'TIMEOUT');

  // F-6: ok:false without error object MUST fail closed, and contradictory READY MUST fail closed
  const bareFalse = parseResolverResponse({
    ok: false,
    overallStatus: OVERALL_READINESS_STATUS.READY,
    discoveryStatus: DISCOVERY_STATUS.COMPLETE,
    coverage: {},
    items: []
  });
  assert.equal(bareFalse.kind, 'ERROR');

  const contradictoryReady = parseResolverResponse({
    overallStatus: OVERALL_READINESS_STATUS.READY,
    discoveryStatus: DISCOVERY_STATUS.PARTIAL,
    assignee: { accountId: 'acct-1', displayName: 'Alex' },
    primaryIssueAccess: { status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE },
    coverage: { remoteLinksFetched: false },
    items: []
  });
  assert.equal(contradictoryReady.kind, 'ERROR');

  // Code #4: prototype key status ('toString') safely falls back without crashing groupReadinessItems
  const protoGroups = groupReadinessItems([{ status: 'toString', displayTitle: 'Bad' }]);
  assert.equal(protoGroups.attention.length, 1);

  // F-5: omitted redacted on protected resource fails closed as redacted
  const omittedRedacted = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
    displayTitle: 'Secret Title',
    canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537'
  });
  assert.equal(omittedRedacted.isRedacted, true);
  assert.equal(omittedRedacted.safeHref, null);
  assert.equal(omittedRedacted.title, 'Restricted Confluence Page');

  const valid = parseResolverResponse({
    checkedAt: '2026-12-18T18:00:00.000Z',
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
  });
  assert.equal(valid.kind, 'LOADED');
  assert.equal(valid.data.overallStatus, OVERALL_READINESS_STATUS.READY);
});

test('Increment 7: display mappers cover all 5 overall statuses and all 16 item verification statuses honestly', () => {
  for (const overall of Object.values(OVERALL_READINESS_STATUS)) {
    const d = getOverallStatusDisplay(overall);
    assert.ok(d.label && d.headline && d.summary, `Missing display fields for ${overall}`);
    assert.ok(['success', 'removed', 'moved', 'default', 'inprogress', 'new'].includes(d.lozengeAppearance));
  }

  for (const status of ALL_ITEM_VERIFICATION_STATUSES) {
    const d = getItemStatusDisplay(status);
    assert.ok(d.label && d.explanation, `Missing item status display for ${status}`);
    assert.ok(['blocked', 'attention', 'accessible', 'external'].includes(d.group));
  }

  // TARGET_USER_NOT_FOUND copy must never claim confirmed license status
  const notFound = getItemStatusDisplay(ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND);
  assert.doesNotMatch(notFound.explanation, /confirmed unlicensed|has no license/i);
  assert.match(notFound.explanation, /does not confirm license/i);
});

test('Increment 7: grouping prioritizes blocked -> attention -> accessible -> external and formatResourceForDisplay preserves redaction', () => {
  const items = [
    {
      resourceType: RESOURCE_TYPE.EXTERNAL,
      status: ITEM_VERIFICATION_STATUS.EXTERNAL_HOST,
      displayTitle: 'External Link (example.com)',
      canonicalUrl: null,
      redacted: false
    },
    {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
      displayTitle: 'Public Runbook',
      canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/101',
      redacted: false
    },
    {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED,
      displayTitle: 'Restricted Confluence Page',
      canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/SEC/pages/4161537', // even if accidentally set, redacted=true must suppress link!
      redacted: true
    },
    {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
      displayTitle: 'Architecture Spec',
      canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
      redacted: false,
      suggestedContact: {
        contactKind: CONTACT_KIND.INDIVIDUAL_USER,
        accountId: 'acct-owner',
        roleBasis: 'confluence_page_owner',
        contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
        jiraIssueAccessVerified: false,
        guidanceText: 'Suggested contact (verify approval authority).'
      }
    }
  ];

  const grouped = groupReadinessItems(items);
  assert.equal(grouped.blocked.length, 1);
  assert.equal(grouped.attention.length, 1);
  assert.equal(grouped.accessible.length, 1);
  assert.equal(grouped.external.length, 1);

  // Redacted item NEVER exposes a clickable link
  const redactedView = formatResourceForDisplay(grouped.attention[0]);
  assert.equal(redactedView.safeHref, null);
  assert.equal(redactedView.title, 'Restricted Confluence Page');
  assert.equal(redactedView.isRedacted, true);

  // Authorized blocked item exposes safe HTTPS link and manual guidance (no raw non-HTTPS hrefs)
  const blockedView = formatResourceForDisplay(grouped.blocked[0]);
  assert.equal(blockedView.safeHref, 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537');
  assert.match(blockedView.guidance, /verify approval authority/i);

  // Non-HTTPS URLs are stripped even if present
  const badHrefView = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
    displayTitle: 'Bad Link',
    canonicalUrl: 'javascript:alert(1)',
    redacted: false
  });
  assert.equal(badHrefView.safeHref, null);
});

test('Increment 7: buildDiscoveryNotices surfaces partial discovery, restricted-comment limits, ADF truncation, deadline, and disconnected Confluence', () => {
  const notices = buildDiscoveryNotices({
    confluenceConnected: false,
    viewerIsAssignee: false,
    discoveryStatus: DISCOVERY_STATUS.PARTIAL,
    coverage: {
      remoteLinksFetched: false,
      commentsTruncated: true,
      omittedCommentsCount: 20,
      truncatedLinks: true,
      omittedLinksCount: 5,
      adfTruncated: true,
      restrictedCommentsObserved: true,
      restrictedOnlyLinksCount: 2,
      deadlineReached: true
    }
  });

  const keys = notices.map((n) => n.key);
  assert.ok(keys.includes('confluence_disconnected'));
  assert.ok(keys.includes('remote_links_failed'));
  assert.ok(keys.includes('comments_truncated'));
  assert.ok(keys.includes('links_truncated'));
  assert.ok(keys.includes('adf_truncated'));
  assert.ok(keys.includes('restricted_only_comments'));
  assert.ok(keys.includes('deadline_reached'));
});

test('Increment 7: createReverifyGuard prevents overlapping requests and enforces 3-second cooldown', () => {
  let now = 10_000;
  const guard = createReverifyGuard({
    cooldownMs: BUDGETS.REVERIFY_COOLDOWN_MS,
    nowFn: () => now
  });

  assert.equal(guard.canStart(), true);
  assert.equal(guard.tryStart(), true);
  // Overlapping request blocked while in-flight
  assert.equal(guard.canStart(), false);
  assert.equal(guard.tryStart(), false);

  // Finish request at t=10_500 -> cooldown until 13_500
  now = 10_500;
  guard.finish();
  assert.equal(guard.canStart(), false);
  assert.equal(guard.remainingCooldownMs(), 3000);

  now = 12_000;
  assert.equal(guard.canStart(), false);
  assert.equal(guard.remainingCooldownMs(), 1500);

  now = 13_500;
  assert.equal(guard.canStart(), true);
  assert.equal(guard.remainingCooldownMs(), 0);
  assert.equal(guard.tryStart(), true);
});

test('Increment 8: parseMutationResponse handles created, duplicate, cancelled, 409 conflicts (auto-refresh), and errors cleanly', () => {
  const createdPosted = parseMutationResponse(
    {
      created: true,
      duplicate: false,
      commentState: COMMENT_STATE.POSTED,
      request: { requestId: 'req-1', status: REQUEST_STATUS.OPEN, version: 2 }
    },
    'create'
  );
  assert.equal(createdPosted.kind, 'OK');
  assert.equal(createdPosted.appearance, 'success');
  assert.equal(createdPosted.shouldRefresh, true);
  assert.match(createdPosted.message, /notification delivery is not guaranteed/i);

  const createdTimeout = parseMutationResponse(
    {
      created: true,
      duplicate: false,
      commentState: COMMENT_STATE.UNCERTAIN_TIMEOUT,
      request: { requestId: 'req-2', status: REQUEST_STATUS.OPEN, version: 2 }
    },
    'create'
  );
  assert.equal(createdTimeout.kind, 'OK');
  assert.equal(createdTimeout.appearance, 'warning');
  assert.match(createdTimeout.message, /timed out|check/i);

  const dup = parseMutationResponse(
    {
      created: false,
      duplicate: true,
      commentState: COMMENT_STATE.NOT_REQUESTED,
      request: { requestId: 'req-1', status: REQUEST_STATUS.OPEN, version: 1 }
    },
    'create'
  );
  assert.equal(dup.kind, 'OK');
  assert.equal(dup.appearance, 'information');
  assert.match(dup.message, /already exists|duplicate/i);

  const cancelled = parseMutationResponse(
    {
      cancelled: true,
      request: { requestId: 'req-1', status: REQUEST_STATUS.CANCELLED, version: 2 }
    },
    'cancel'
  );
  assert.equal(cancelled.kind, 'OK');
  assert.equal(cancelled.shouldRefresh, true);

  const conflict409 = parseMutationResponse(
    {
      ok: false,
      error: {
        httpStatus: 409,
        code: ERROR_CODE.ASSIGNEE_CHANGED,
        message: 'Issue assignee has changed. Please refresh.'
      }
    },
    'create'
  );
  assert.equal(conflict409.kind, 'ERROR');
  assert.equal(conflict409.appearance, 'warning');
  assert.equal(conflict409.shouldRefresh, true);

  const forbidden403 = parseMutationResponse(
    {
      ok: false,
      error: {
        httpStatus: 403,
        code: ERROR_CODE.FORBIDDEN,
        message: 'Access denied.'
      }
    },
    'cancel'
  );
  assert.equal(forbidden403.kind, 'ERROR');
  assert.equal(forbidden403.appearance, 'error');
  assert.equal(forbidden403.shouldRefresh, false);

  const malformed = parseMutationResponse(null, 'create');
  assert.equal(malformed.kind, 'ERROR');

  // Additional comment states & malformed response branches
  const skipped = parseMutationResponse(
    { created: true, duplicate: false, commentState: COMMENT_STATE.SKIPPED_NO_PERMISSION, request: { requestId: 'r3' } },
    'create'
  );
  assert.equal(skipped.appearance, 'information');

  const failedDef = parseMutationResponse(
    { created: true, duplicate: false, commentState: COMMENT_STATE.FAILED_DEFINITE, request: { requestId: 'r4' } },
    'create'
  );
  assert.equal(failedDef.appearance, 'warning');

  const notReq = parseMutationResponse(
    { created: true, duplicate: false, commentState: COMMENT_STATE.NOT_REQUESTED, request: { requestId: 'r5' } },
    'create'
  );
  assert.equal(notReq.appearance, 'success');

  const unexpectedCreate = parseMutationResponse({ created: false }, 'create');
  assert.equal(unexpectedCreate.kind, 'ERROR');

  const unexpectedCancel = parseMutationResponse({ cancelled: false }, 'cancel');
  assert.equal(unexpectedCancel.kind, 'ERROR');
});

test('Increment 8: request status, comment state mappers, and formatAccessRequestForDisplay preserve confidentiality and 4-milestone honesty', () => {
  for (const st of Object.values(REQUEST_STATUS)) {
    const d = getRequestStatusDisplay(st);
    assert.ok(d.label && d.appearance);
  }
  assert.equal(getRequestStatusDisplay('UNKNOWN_ST').label, 'Tracked');
  for (const cs of Object.values(COMMENT_STATE)) {
    const d = getCommentStateDisplay(cs);
    assert.ok(d.label && d.detail);
  }
  assert.equal(getCommentStateDisplay('UNKNOWN_CS').label, 'Unknown');

  // CANCELLED and SUPERSEDED request labels
  const cancelledView = formatAccessRequestForDisplay({
    requestId: 'req-c1',
    version: 2,
    resourceType: RESOURCE_TYPE.JIRA_ISSUE,
    displayTitle: 'PROJ-2',
    redacted: false,
    status: REQUEST_STATUS.CANCELLED,
    commentState: COMMENT_STATE.NOT_REQUESTED
  });
  assert.equal(cancelledView.verificationLabel, 'Cancelled');
  assert.equal(cancelledView.canCancel, false);

  const supersededView = formatAccessRequestForDisplay({
    requestId: 'req-s1',
    version: 2,
    resourceType: RESOURCE_TYPE.PRIMARY_JIRA_ISSUE,
    displayTitle: 'MOBL-58',
    redacted: false,
    status: REQUEST_STATUS.SUPERSEDED,
    commentState: COMMENT_STATE.NOT_REQUESTED
  });
  assert.equal(supersededView.verificationLabel, 'Superseded');

  // Redacted AccessRequestView MUST NOT leak displayTitle even if accidentally populated
  const redactedReq = formatAccessRequestForDisplay({
    requestId: 'req-99',
    version: 1,
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    displayTitle: 'Secret Title Should Never Show',
    redacted: true,
    status: REQUEST_STATUS.OPEN,
    commentState: COMMENT_STATE.UNCERTAIN_TIMEOUT,
    notificationDeliveryVerified: false,
    createdAt: '2026-12-19T08:00:00.000Z',
    updatedAt: '2026-12-19T08:00:00.000Z',
    resolvedAt: null,
    canCancel: false
  });
  assert.equal(redactedReq.title, REDACTED_LABELS.CONFLUENCE_PAGE);
  assert.equal(redactedReq.isRedacted, true);
  assert.equal(redactedReq.notificationLabel, 'Unverified (Jira does not confirm notification delivery)');

  const resolvedReq = formatAccessRequestForDisplay({
    requestId: 'req-100',
    version: 3,
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    displayTitle: 'Mobile Auth Spec',
    redacted: false,
    status: REQUEST_STATUS.REVERIFIED_RESOLVED,
    commentState: COMMENT_STATE.POSTED,
    notificationDeliveryVerified: false,
    createdAt: '2026-12-19T08:00:00.000Z',
    updatedAt: '2026-12-19T08:05:00.000Z',
    resolvedAt: '2026-12-19T08:05:00.000Z',
    canCancel: false
  });
  assert.equal(resolvedReq.title, 'Mobile Auth Spec');
  assert.match(resolvedReq.verificationLabel, /Verified accessible/i);
});

test('Increment 9: UI Kit 2 frontend files contain zero raw HTML tags, zero fail-open Ready fallbacks, and issuePanel never calls clearProjectRequests', () => {
  const frontendDir = path.resolve(__dirname, '../src/frontend');
  const files = [];
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.jsx') || e.name.endsWith('.js')) files.push(full);
    }
  }
  walk(frontendDir);
  assert.ok(files.some((f) => f.endsWith('issuePanel.jsx')));
  assert.ok(files.some((f) => f.endsWith('projectHub.jsx')));

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    // Zero raw lowercase HTML elements in UI Kit 2 JSX (React/UI Kit 2 components are PascalCase)
    assert.doesNotMatch(content, /<(?:div|span|p|a|table|tr|td|ul|li|button|input|iframe)\b/, `Raw HTML tag found in ${file}`);
    // Zero fail-open 'Ready' fallback strings like `|| 'Ready'`
    assert.doesNotMatch(content, /\|\|\s*['"]Ready['"]/i, `Fail-open Ready fallback found in ${file}`);
    // Issue Panel must never invoke Project Hub KVS cleanup
    if (file.endsWith('issuePanel.jsx')) {
      assert.doesNotMatch(content, /invoke\(['"]clearProjectRequests['"]/, `Issue Panel must not call clearProjectRequests`);
    }
  }
});

test('Increment 9 Closure: Cancel Request control is bottom-right aligned with semantic light-red destructive tokens and gated strictly on OPEN + authorized canCancel', () => {
  // 1. Model gate: terminal statuses NEVER expose canCancel even if backend flag were true
  for (const terminalStatus of [
    REQUEST_STATUS.REVERIFIED_RESOLVED,
    REQUEST_STATUS.CANCELLED,
    REQUEST_STATUS.SUPERSEDED
  ]) {
    const view = formatAccessRequestForDisplay({
      requestId: 'req-term',
      version: 2,
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      displayTitle: 'Doc',
      redacted: false,
      status: terminalStatus,
      commentState: COMMENT_STATE.NOT_REQUESTED,
      canCancel: true
    });
    assert.equal(view.canCancel, false, `Terminal status ${terminalStatus} must never show Cancel Request`);
  }

  // Unauthorized viewer on OPEN request -> canCancel: false
  const unauthOpen = formatAccessRequestForDisplay({
    requestId: 'req-open-unauth',
    version: 1,
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    displayTitle: 'Doc',
    redacted: false,
    status: REQUEST_STATUS.OPEN,
    commentState: COMMENT_STATE.NOT_REQUESTED,
    canCancel: false
  });
  assert.equal(unauthOpen.canCancel, false);

  // Authorized viewer on OPEN request -> canCancel: true
  const authOpen = formatAccessRequestForDisplay({
    requestId: 'req-open-auth',
    version: 1,
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    displayTitle: 'Doc',
    redacted: false,
    status: REQUEST_STATUS.OPEN,
    commentState: COMMENT_STATE.NOT_REQUESTED,
    canCancel: true
  });
  assert.equal(authOpen.canCancel, true);

  // 2. UI layout & semantic ADS token checks on issuePanel.jsx
  const issuePanelSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/frontend/issuePanel.jsx'),
    'utf8'
  );
  assert.match(issuePanelSrc, /alignInline="end"[^>]*grow="fill"/, 'Cancel Request container must align bottom-right');
  assert.match(issuePanelSrc, /backgroundColor:\s*'color\.background\.danger'/);
  assert.match(issuePanelSrc, /borderColor:\s*'color\.border\.danger'/);
  assert.match(issuePanelSrc, /color\.background\.danger\.hovered/);
  assert.match(issuePanelSrc, /color\.text\.danger/);
  assert.match(issuePanelSrc, /color\.background\.disabled/);
  assert.match(issuePanelSrc, /color\.border\.disabled/);
  assert.match(issuePanelSrc, /color\.text\.disabled/);
  assert.match(issuePanelSrc, /<Pressable[\s\S]*isDisabled=\{isMutating\}[\s\S]*onCancelRequest\(view\.requestId,\s*view\.version\)[\s\S]*Updating\.\.\.[\s\S]*Cancel Request/);
  assert.doesNotMatch(issuePanelSrc, /appearance="subtle"[\s\S]{0,160}Cancel Request/, 'Cancel Request must not be a subtle grey text button');
  assert.doesNotMatch(issuePanelSrc, /#[0-9a-f]{3,8}\b/i, 'Issue Panel must use ADS semantic tokens only (no hardcoded hex colors)');
});

test('Final UI Refinement: no title-based request correlation or "No saved request" inference exists', () => {
  assert.equal(
    'partitionRequestsWithBlockedItems' in issuePanelModel,
    false,
    'Unsafe title-based partitionRequestsWithBlockedItems helper must not be exported'
  );

  const issuePanelSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/frontend/issuePanel.jsx'),
    'utf8'
  );
  const issuePanelModelSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/frontend/issuePanelModel.js'),
    'utf8'
  );
  const projectHubSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/frontend/projectHub.jsx'),
    'utf8'
  );
  const coverageSummarySrc = fs.readFileSync(
    path.resolve(__dirname, '../src/frontend/components/CoverageSummary.jsx'),
    'utf8'
  );

  // Zero title-based matching, matchedRequest wiring, or "No saved request" inference
  assert.doesNotMatch(issuePanelSrc, /partitionRequestsWithBlockedItems|matchedRequest|canAssertNoSavedRequest|No saved request/i);
  assert.doesNotMatch(issuePanelModelSrc, /partitionRequestsWithBlockedItems|matchedReqByKey|canAssertNoSavedRequest/);
  // Saved Access Requests stay in their own section fed directly from backend data.openRequests
  assert.match(issuePanelSrc, /const savedRequests = Array\.isArray\(data\.openRequests\) \? data\.openRequests : \[\];/);
  assert.match(issuePanelSrc, /<TrackedRequestsSection[\s\S]*requests=\{savedRequests\}/);

  // Duplicate titles, renamed resources, redacted resources, and ambiguous requests remain independent
  const duplicateA = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '1001',
    status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
    displayTitle: 'Shared Title',
    canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/1001',
    redacted: false
  });
  const duplicateB = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '1002',
    status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
    displayTitle: 'Shared Title',
    canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/1002',
    redacted: false
  });
  const renamed = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '1003',
    status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
    displayTitle: 'Renamed Page Title',
    canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/1003',
    redacted: false
  });
  const redactedBlocked = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: null,
    status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
    displayTitle: REDACTED_LABELS.CONFLUENCE_PAGE,
    canonicalUrl: null,
    redacted: true
  });
  const unlinkedBlocked = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '1004',
    status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
    displayTitle: 'No Link Spec',
    canonicalUrl: null,
    redacted: false
  });

  // Linkless / redacted CONFIRMED_RESTRICTED guidance must never ask viewer to open the resource
  assert.equal(redactedBlocked.safeHref, null);
  assert.doesNotMatch(redactedBlocked.guidance, /open this/i);
  assert.match(redactedBlocked.guidance, /owner or an authorized administrator/i);
  assert.equal(unlinkedBlocked.safeHref, null);
  assert.doesNotMatch(unlinkedBlocked.guidance, /open this/i);
  assert.match(unlinkedBlocked.guidance, /owner or an authorized administrator/i);

  // Authorized visible CONFIRMED_RESTRICTED items keep existing open-to-share guidance
  assert.match(duplicateA.guidance, /open this/i);
  assert.match(duplicateB.guidance, /open this/i);
  assert.match(renamed.guidance, /open this/i);

  // Distinct uncertain / inaccessible / provisioning statuses remain distinct
  const viewerRestricted = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED,
    redacted: true
  });
  assert.doesNotMatch(viewerRestricted.guidance, /open this/i);
  const notFound = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    status: ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE,
    redacted: true
  });
  assert.doesNotMatch(notFound.guidance, /open this/i);
  const notFoundUser = formatResourceForDisplay({
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    status: ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND,
    redacted: true
  });
  assert.match(notFoundUser.guidance, /Org\/Site Admin/i);

  // Saved request lifecycle omits internal "(v2)" copy while retaining version, full requestId, and honest statuses
  const openReqView = formatAccessRequestForDisplay({
    requestId: 'a85250b7-473f-47a4-9348-93f8518f8e43',
    version: 2,
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    displayTitle: 'Secret Title',
    redacted: true,
    status: REQUEST_STATUS.OPEN,
    commentState: COMMENT_STATE.NOT_REQUESTED,
    createdAt: '2026-12-19T16:04:31.000Z',
    updatedAt: '2026-12-19T16:04:31.000Z',
    canCancel: true
  });
  assert.equal(openReqView.requestId, 'a85250b7-473f-47a4-9348-93f8518f8e43');
  assert.equal(openReqView.version, 2);
  assert.doesNotMatch(openReqView.persistedLabel, /\(v\d+\)/i);
  assert.equal(openReqView.requestSavedStatus.label, 'Saved');
  assert.equal(openReqView.notificationStatus.label, 'Unverified');
  assert.equal(openReqView.verificationStatus.label, 'Pending');
  assert.equal(openReqView.canCancel, true);
  assert.equal(openReqView.title, REDACTED_LABELS.CONFLUENCE_PAGE);

  // Duplicate outer ContextGate heading removed & Linked resources heading added
  assert.match(issuePanelSrc, /Context readiness/);
  assert.doesNotMatch(issuePanelSrc, /<Heading[^>]*>\s*\{PRODUCT_BRAND\.NAME\}\s*<\/Heading>/);
  assert.match(projectHubSrc, /Access request hub/);
  assert.doesNotMatch(projectHubSrc, /<Heading[^>]*>\s*\{PRODUCT_BRAND\.NAME\}\s*<\/Heading>/);
  assert.match(coverageSummarySrc, /Linked resources/);
  assert.match(coverageSummarySrc, /Separate from primary Jira issue/);
  assert.doesNotMatch(projectHubSrc, /#[0-9a-f]{3,8}\b/i);
  assert.doesNotMatch(coverageSummarySrc, /#[0-9a-f]{3,8}\b/i);
});
