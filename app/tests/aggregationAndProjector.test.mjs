import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALL_ITEM_VERIFICATION_STATUSES,
  CLAIM_SCOPE,
  COMMENT_STATE,
  CONTACT_CONFIDENCE,
  CONTACT_KIND,
  CONTACT_ROLE_BASIS,
  DISCOVERY_STATUS,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  REDACTED_LABELS,
  REQUEST_STATUS,
  RESOURCE_TYPE,
  VERIFICATION_SOURCE
} from '../src/contracts/constants.js';
import { validateActionRefContext } from '../src/security/actionRef.js';
import {
  computeDiscoveryStatus,
  computeCoverage,
  computeOverallStatus
} from '../src/verification/aggregator.js';
import {
  projectReadinessItem,
  projectPrimaryIssueAccess,
  projectAccessRequestView,
  projectProjectHubSummary,
  buildNeutralJiraCommentAdf,
  projectSafeLogSnapshot,
  projectIssueReadinessResponse
} from '../src/security/projector.js';
import { evaluateIssueReadinessPipeline } from '../src/resolvers/pipeline.js';
import { createResolverHandlers } from '../src/resolvers/index.js';

const TEST_SECRET = 'b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1';

const COMPLETE_COVERAGE = {
  discoveredInternalCount: 1,
  verifiedAccessibleCount: 1,
  confirmedBlockedCount: 0,
  unverifiableOrUnsupportedCount: 0,
  failedOrTimeoutCount: 0,
  externalSkippedCount: 0,
  remoteLinksFetched: true,
  commentsTruncated: false,
  omittedCommentsCount: 0,
  truncatedLinks: false,
  omittedLinksCount: 0,
  adfTruncated: false,
  restrictedCommentsObserved: false,
  restrictedOnlyLinksCount: 0,
  deadlineReached: false
};

const ACCESSIBLE_PRIMARY = {
  status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
  verificationSource: VERIFICATION_SOURCE.JIRA_BULK_PERMISSIONS_AS_APP,
  reasonKey: null,
  actionRef: null
};

test('Increment 6: computeOverallStatus enforces strict 5-level precedence and never produces false READY', () => {
  const assignee = { accountId: 'acct-assignee', displayName: 'Assignee' };
  const okItem = { resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE, status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE };

  // 1. NO_ASSIGNEE takes top precedence
  assert.equal(
    computeOverallStatus({
      assignee: null,
      primaryIssueAccess: null,
      discoveryStatus: DISCOVERY_STATUS.PARTIAL,
      coverage: { ...COMPLETE_COVERAGE, remoteLinksFetched: false },
      items: [{ status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED }]
    }),
    OVERALL_READINESS_STATUS.NO_ASSIGNEE
  );

  // 2. ACTION_REQUIRED when primary issue OR any internal item is blocked (even alongside partial discovery)
  assert.equal(
    computeOverallStatus({
      assignee,
      primaryIssueAccess: { ...ACCESSIBLE_PRIMARY, status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED },
      discoveryStatus: DISCOVERY_STATUS.COMPLETE,
      coverage: COMPLETE_COVERAGE,
      items: [okItem]
    }),
    OVERALL_READINESS_STATUS.ACTION_REQUIRED
  );
  assert.equal(
    computeOverallStatus({
      assignee,
      primaryIssueAccess: ACCESSIBLE_PRIMARY,
      discoveryStatus: DISCOVERY_STATUS.PARTIAL,
      coverage: { ...COMPLETE_COVERAGE, commentsTruncated: true },
      items: [{ status: ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND }]
    }),
    OVERALL_READINESS_STATUS.ACTION_REQUIRED
  );

  // 3. Every single non-accessible, non-blocker, non-external status forces NEEDS_VERIFICATION (NEVER READY)
  const nonReadyGapStatuses = ALL_ITEM_VERIFICATION_STATUSES.filter(
    (s) =>
      s !== ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE &&
      s !== ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED &&
      s !== ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND &&
      s !== ITEM_VERIFICATION_STATUS.EXTERNAL_HOST
  );
  assert.equal(nonReadyGapStatuses.length, 12);

  for (const status of nonReadyGapStatuses) {
    const overall = computeOverallStatus({
      assignee,
      primaryIssueAccess: ACCESSIBLE_PRIMARY,
      discoveryStatus: DISCOVERY_STATUS.COMPLETE,
      coverage: COMPLETE_COVERAGE,
      items: [okItem, { status }]
    });
    assert.equal(
      overall,
      OVERALL_READINESS_STATUS.NEEDS_VERIFICATION,
      `Status ${status} must prevent READY and yield NEEDS_VERIFICATION`
    );
  }

  // Primary issue non-accessible/non-blocker prevents READY
  assert.equal(
    computeOverallStatus({
      assignee,
      primaryIssueAccess: { ...ACCESSIBLE_PRIMARY, status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT },
      discoveryStatus: DISCOVERY_STATUS.COMPLETE,
      coverage: COMPLETE_COVERAGE,
      items: [okItem]
    }),
    OVERALL_READINESS_STATUS.NEEDS_VERIFICATION
  );

  // Partial discovery flags individually prevent READY
  for (const flagOverride of [
    { remoteLinksFetched: false },
    { commentsTruncated: true, omittedCommentsCount: 5 },
    { truncatedLinks: true, omittedLinksCount: 2 },
    { deadlineReached: true }
  ]) {
    const ds = computeDiscoveryStatus({
      remoteLinksFetched: true,
      commentsTruncated: false,
      truncatedLinks: false,
      deadlineReached: false,
      ...flagOverride
    });
    assert.equal(ds, DISCOVERY_STATUS.PARTIAL);
    assert.equal(
      computeOverallStatus({
        assignee,
        primaryIssueAccess: ACCESSIBLE_PRIMARY,
        discoveryStatus: ds,
        coverage: { ...COMPLETE_COVERAGE, ...flagOverride },
        items: [okItem]
      }),
      OVERALL_READINESS_STATUS.NEEDS_VERIFICATION
    );
  }

  // 4. NO_LINKED_CONTEXT when zero internal items (even if external links exist!)
  assert.equal(
    computeOverallStatus({
      assignee,
      primaryIssueAccess: ACCESSIBLE_PRIMARY,
      discoveryStatus: DISCOVERY_STATUS.COMPLETE,
      coverage: { ...COMPLETE_COVERAGE, discoveredInternalCount: 0, verifiedAccessibleCount: 0, externalSkippedCount: 2 },
      items: [{ status: ITEM_VERIFICATION_STATUS.EXTERNAL_HOST }]
    }),
    OVERALL_READINESS_STATUS.NO_LINKED_CONTEXT
  );

  // 5. READY ONLY when complete discovery + accessible primary + >=1 internal items all CONFIRMED_ACCESSIBLE
  assert.equal(
    computeOverallStatus({
      assignee,
      primaryIssueAccess: ACCESSIBLE_PRIMARY,
      discoveryStatus: DISCOVERY_STATUS.COMPLETE,
      coverage: COMPLETE_COVERAGE,
      items: [okItem, { status: ITEM_VERIFICATION_STATUS.EXTERNAL_HOST }]
    }),
    OVERALL_READINESS_STATUS.READY
  );
});

test('Increment 6: unified projector redacts all restricted fields, strips comment provenance, and scopes actionRef', () => {
  const now = 1_700_000_000_000;
  const restrictedRawItem = {
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceSubtype: null,
    resourceId: '4161537',
    displayTitle: 'TOP SECRET M&A Deal 2026',
    canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/MA/pages/4161537/TOP-SECRET-MA-Deal',
    sources: ['comment:9001:inlineCard', 'remotelink'],
    status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED,
    verificationSource: VERIFICATION_SOURCE.VIEWER_GATE_REDACTED,
    reasonKey: 'secret_internal_reason',
    viewerAuthorized: false,
    redacted: true,
    suggestedContact: {
      contactKind: CONTACT_KIND.INDIVIDUAL_USER,
      accountId: 'acct-secret-owner',
      roleBasis: CONTACT_ROLE_BASIS.CONFLUENCE_PAGE_OWNER,
      contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
      jiraIssueAccessVerified: false,
      guidanceText: 'Owner acct-secret-owner'
    }
  };

  const projectedViewerRestricted = projectReadinessItem({
    item: restrictedRawItem,
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
    },
    secret: TEST_SECRET,
    nowMs: now
  });

  assert.equal(projectedViewerRestricted.redacted, true);
  assert.equal(projectedViewerRestricted.resourceId, null);
  assert.equal(projectedViewerRestricted.displayTitle, REDACTED_LABELS.CONFLUENCE_PAGE);
  assert.equal(projectedViewerRestricted.canonicalUrl, null);
  assert.equal(projectedViewerRestricted.suggestedContact, null);
  assert.equal(projectedViewerRestricted.reasonKey, null);
  assert.deepEqual(projectedViewerRestricted.sources, ['linked_context']);
  assert.equal(projectedViewerRestricted.actionRef, null, 'Must NOT mint actionRef for UNVERIFIABLE_VIEWER_RESTRICTED');

  const serialized = JSON.stringify(projectedViewerRestricted);
  assert.doesNotMatch(serialized, /4161537|TOP SECRET|M&A|comment:9001|acct-secret-owner|secret_internal_reason/i);

  // Assignee self-check CONFIRMED_RESTRICTED: redacted metadata + opaque actionRef minted!
  const projectedAssigneeBlocked = projectReadinessItem({
    item: {
      ...restrictedRawItem,
      status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
      verificationSource: VERIFICATION_SOURCE.CONFLUENCE_PERMISSION_CHECK_AS_USER_SELF
    },
    context: {
      viewerAccountId: 'acct-assignee',
      issueId: '10023',
      viewerIsAssignee: true,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
    },
    secret: TEST_SECRET,
    nowMs: now
  });

  assert.equal(projectedAssigneeBlocked.redacted, true);
  assert.equal(projectedAssigneeBlocked.resourceId, null);
  assert.equal(projectedAssigneeBlocked.canonicalUrl, null);
  assert.deepEqual(projectedAssigneeBlocked.sources, ['linked_context']);
  assert.ok(projectedAssigneeBlocked.actionRef, 'Assignee confirmed blocked item must receive opaque actionRef');
  // Verify token reveals zero resourceId even if base64-decoded, yet validates server-side
  for (const part of projectedAssigneeBlocked.actionRef.split('.')) {
    assert.equal(Buffer.from(part, 'base64url').toString('utf8').includes('4161537'), false);
  }
  const verifiedClaims = validateActionRefContext(
    {
      actionRef: projectedAssigneeBlocked.actionRef,
      viewerAccountId: 'acct-assignee',
      issueId: '10023',
      targetAssigneeAccountId: 'acct-assignee'
    },
    TEST_SECRET,
    { nowMs: now + 1000 }
  );
  assert.equal(verifiedClaims.resourceId, '4161537');

  // Primary issue blocked for non-assignee receives opaque actionRef
  const primaryProjected = projectPrimaryIssueAccess({
    primaryIssueAccess: {
      status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
      verificationSource: VERIFICATION_SOURCE.JIRA_BULK_PERMISSIONS_AS_APP,
      reasonKey: 'jira_browse_denied',
      actionRef: null
    },
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
    },
    secret: TEST_SECRET,
    nowMs: now
  });
  assert.ok(primaryProjected.actionRef);
});

test('Increment 6: AccessRequestView, ProjectRequestSummary, and Neutral Jira Comment ADF satisfy G2 zero-leakage', () => {
  const record = {
    requestId: 'req-uuid-999',
    issueId: '10023',
    projectId: '10000',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '4161537',
    targetAssigneeAccountId: 'acct-assignee',
    requesterAccountId: 'acct-assignor',
    status: REQUEST_STATUS.OPEN,
    supersededReason: '',
    version: 1,
    commentState: COMMENT_STATE.POSTED,
    jiraCommentId: '77777',
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:00:00.000Z',
    resolvedAt: ''
  };

  // Unauthorized viewer gets redacted AccessRequestView
  const redactedReq = projectAccessRequestView({
    record,
    viewerAccountId: 'acct-other',
    isProjectAdmin: false,
    hydratedTitlesByKey: new Map()
  });
  assert.equal(redactedReq.redacted, true);
  assert.equal(redactedReq.displayTitle, REDACTED_LABELS.CONFLUENCE_PAGE);
  assert.equal(redactedReq.notificationDeliveryVerified, false);
  assert.equal(redactedReq.canCancel, false);
  assert.doesNotMatch(JSON.stringify(redactedReq), /4161537/);

  // Authorized viewer gets hydrated title and canCancel=true for requester
  const hydratedMap = new Map([['confluence_page:4161537', 'Architecture Spec']]);
  const authReq = projectAccessRequestView({
    record,
    viewerAccountId: 'acct-assignor',
    isProjectAdmin: false,
    hydratedTitlesByKey: hydratedMap
  });
  assert.equal(authReq.redacted, false);
  assert.equal(authReq.displayTitle, 'Architecture Spec');
  assert.equal(authReq.canCancel, true);

  // Project Hub summary is ALWAYS neutral (zero Confluence title, zero resourceId)
  const hubSummary = projectProjectHubSummary({ record, issueKey: 'PROJ-1' });
  assert.deepEqual(hubSummary, {
    requestId: 'req-uuid-999',
    issueKey: 'PROJ-1',
    resourceTypeLabel: 'Confluence Page',
    status: REQUEST_STATUS.OPEN,
    commentState: COMMENT_STATE.POSTED,
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:00:00.000Z'
  });
  assert.doesNotMatch(JSON.stringify(hubSummary), /4161537|Architecture/);

  // Neutral Jira Comment ADF contains @mention for assignee + requestId ONLY;
  // unverified suggested contacts (jiraIssueAccessVerified !== true) are NOT @mentioned (G14)
  const commentAdf = buildNeutralJiraCommentAdf({
    requestId: 'req-uuid-999',
    assigneeAccountId: 'acct-assignee',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    suggestedContact: {
      contactKind: CONTACT_KIND.INDIVIDUAL_USER,
      accountId: 'acct-owner-1',
      jiraIssueAccessVerified: false
    }
  });
  assert.equal(commentAdf.type, 'doc');
  assert.equal(commentAdf.version, 1);
  const commentStr = JSON.stringify(commentAdf);
  assert.match(commentStr, /req-uuid-999/);
  assert.match(commentStr, /acct-assignee/);
  assert.doesNotMatch(commentStr, /acct-owner-1/);
  assert.match(commentStr, /linked Confluence page/);
  assert.doesNotMatch(commentStr, /https?:\/\/|4161537|Architecture|content\.permission\.check/i);
});

test('Increment 6: full Stage 1-5 pipeline enforces auth, redacts cross-viewer restricted comment provenance, and returns canonical DTO', async () => {
  // Unauthorized caller fails closed 403 before any asApp() call
  let asAppTouched = false;
  await assert.rejects(
    () =>
      evaluateIssueReadinessPipeline({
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
            return { status: 403, ok: false, body: {} };
          }
        },
        asAppJiraClient: {
          async checkBulkPermissions() {
            asAppTouched = true;
            return { status: 200, ok: true, body: {} };
          }
        },
        asUserConfluenceClient: {},
        asAppConfluenceClient: {},
        getActionRefSecret: async () => TEST_SECRET
      }),
    (err) => err.httpStatus === 403
  );
  assert.equal(asAppTouched, false);

  // Authorized viewer with 1 restricted Confluence page from comment:9001 where viewer lacks page read access
  const response = await evaluateIssueReadinessPipeline({
    req: {
      context: {
        accountId: 'acct-viewer-b',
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
            key: 'PROJ-1',
            fields: {
              project: { id: '10000' },
              assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
              reporter: { accountId: 'acct-reporter', displayName: 'Reporter' },
              description: null,
              issuelinks: []
            }
          }
        };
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
                body: {
                  type: 'doc',
                  content: [
                    {
                      type: 'inlineCard',
                      attrs: {
                        url: 'https://example-site.atlassian.net/wiki/spaces/SEC/pages/4161537/Secret-Doc'
                      }
                    }
                  ]
                }
              }
            ]
          }
        };
      }
    },
    asAppJiraClient: {
      async checkBulkPermissions() {
        return {
          status: 200,
          ok: true,
          body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [10023] }] }
        };
      }
    },
    asUserConfluenceClient: {
      async getPage() {
        return { status: 403, ok: false, body: { message: 'Forbidden' } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        asAppTouched = true;
        return { status: 200, ok: true, body: { hasPermission: true } };
      }
    },
    getActionRefSecret: async () => TEST_SECRET,
    nowFn: () => 1_700_000_000_000
  });

  assert.equal(asAppTouched, false, 'Confluence asApp() must never be called when viewer lacks page access');
  assert.equal(response.claimScope, CLAIM_SCOPE.DISCOVERED_SAME_SITE_LINKED_CONTEXT);
  assert.equal(response.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal(response.discoveryStatus, DISCOVERY_STATUS.COMPLETE);
  assert.equal(response.items.length, 1);
  assert.equal(response.items[0].status, ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED);
  assert.equal(response.items[0].redacted, true);
  assert.deepEqual(response.items[0].sources, ['linked_context']);
  assert.doesNotMatch(JSON.stringify(response), /4161537|Secret-Doc|comment:9001/i);

  // Verify coverage counts match exact buckets
  const cov = computeCoverage({
    items: response.items,
    discoveryMeta: {
      remoteLinksFetched: true,
      commentsTruncated: false,
      omittedCommentsCount: 0,
      truncatedLinks: false,
      omittedLinksCount: 0,
      externalSkippedCount: 0
    },
    deadlineReached: false
  });
  assert.equal(cov.discoveredInternalCount, 1);
  assert.equal(cov.unverifiableOrUnsupportedCount, 1);
  assert.equal(cov.verifiedAccessibleCount, 0);

  // Also test projectIssueReadinessResponse direct call for complete READY scenario
  const readyResp = projectIssueReadinessResponse({
    checkedAt: '2026-12-18T12:00:00.000Z',
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      issueKey: 'PROJ-1',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
    },
    discovery: {
      remoteLinksFetched: true,
      commentsTruncated: false,
      omittedCommentsCount: 0,
      truncatedLinks: false,
      omittedLinksCount: 0,
      externalSkippedCount: 0
    },
    verification: {
      primaryIssueAccess: ACCESSIBLE_PRIMARY,
      confluenceConnected: true,
      deadlineReached: false,
      items: [
        {
          resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
          resourceSubtype: null,
          resourceId: '3932161',
          sources: ['remotelink'],
          status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
          verificationSource: VERIFICATION_SOURCE.CONFLUENCE_PERMISSION_CHECK_AS_APP,
          reasonKey: null,
          viewerAuthorized: true,
          redacted: false,
          displayTitle: 'Team Runbook',
          canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/3932161',
          suggestedContact: null
        }
      ]
    },
    openRequests: [],
    secret: TEST_SECRET,
    nowMs: 1_700_000_000_000
  });
  assert.equal(readyResp.overallStatus, OVERALL_READINESS_STATUS.READY);
  assert.equal(readyResp.items[0].actionRef, null);
});

test('Increment 6: F-H1 redaction on error/timeout/401/deadline paths, NO_ASSIGNEE projection, coverage buckets, and resolver handler integration', async () => {
  // F-H1 regression: viewerAuthorized=false on timeout / 401 / API error MUST redact resourceId, URL, and comment provenance
  for (const failStatus of [
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR,
    ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_AUTH,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_INSUFFICIENT_AUTHORITY,
    ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE,
    ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND
  ]) {
    const projected = projectReadinessItem({
      item: {
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: '4161537',
        displayTitle: 'Confluence Page 4161537',
        canonicalUrl: 'https://example-site.atlassian.net/wiki/spaces/~712020:owner/pages/4161537',
        sources: ['comment:9001:inlineCard'],
        status: failStatus,
        verificationSource: VERIFICATION_SOURCE.ERROR,
        reasonKey: 'evaluation_deadline_exceeded',
        viewerAuthorized: false,
        redacted: false,
        suggestedContact: null
      },
      context: {
        viewerAccountId: 'acct-viewer',
        issueId: '10023',
        viewerIsAssignee: false,
        assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
      },
      secret: TEST_SECRET
    });

    assert.equal(projected.redacted, true, `Status ${failStatus} with viewerAuthorized=false must redact`);
    assert.equal(projected.resourceId, null);
    assert.equal(projected.canonicalUrl, null);
    assert.equal(projected.reasonKey, null);
    assert.deepEqual(projected.sources, ['linked_context']);
    assert.equal(projected.displayTitle, REDACTED_LABELS.CONFLUENCE_PAGE);
    assert.doesNotMatch(JSON.stringify(projected), /4161537|~712020|comment:9001/);
  }

  // Jira restricted placeholder & buildNeutralJiraCommentAdf validation
  const jiraRedacted = projectReadinessItem({
    item: {
      resourceType: RESOURCE_TYPE.JIRA_ISSUE,
      resourceId: '47661',
      displayTitle: 'SEC-1 Secret',
      canonicalUrl: 'https://example-site.atlassian.net/browse/SEC-1',
      sources: ['issuelinks'],
      status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED,
      viewerAuthorized: false,
      redacted: true
    },
    context: { viewerAccountId: 'acct-v', issueId: '10023', viewerIsAssignee: false, assignee: null }
  });
  assert.equal(jiraRedacted.displayTitle, REDACTED_LABELS.JIRA_ISSUE);
  assert.throws(
    () => buildNeutralJiraCommentAdf({ requestId: 'r1', assigneeAccountId: 'a1', resourceType: 'malformed' }),
    TypeError
  );
  assert.equal(projectSafeLogSnapshot({ event: 'ok', url: 'https://secret.test/x' }).url, undefined);

  // NO_ASSIGNEE response projection & all computeCoverage buckets
  const noAssigneeResp = projectIssueReadinessResponse({
    checkedAt: '2026-12-18T12:00:00.000Z',
    context: { viewerAccountId: 'acct-v', issueId: '10023', issueKey: 'PROJ-1', viewerIsAssignee: false, assignee: null },
    discovery: {
      confluencePages: [{ resourceId: '1' }],
      linkedJiraIssues: [],
      otherInternalItems: [],
      remoteLinksFetched: true,
      commentsTruncated: false,
      omittedCommentsCount: 0,
      truncatedLinks: false,
      omittedLinksCount: 0,
      externalSkippedCount: 1
    },
    verification: { primaryIssueAccess: null, confluenceConnected: true, deadlineReached: false, items: [] }
  });
  assert.equal(noAssigneeResp.overallStatus, OVERALL_READINESS_STATUS.NO_ASSIGNEE);
  assert.equal(noAssigneeResp.items.length, 0);
  assert.equal(noAssigneeResp.coverage.discoveredInternalCount, 1);

  const covAll = computeCoverage({
    items: [
      { status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE },
      { status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED },
      { status: ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND },
      { status: ITEM_VERIFICATION_STATUS.UNRESOLVED_SHORTLINK },
      { status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT },
      { status: ITEM_VERIFICATION_STATUS.EXTERNAL_HOST }
    ],
    discoveryMeta: { remoteLinksFetched: true },
    deadlineReached: false
  });
  assert.equal(covAll.verifiedAccessibleCount, 1);
  assert.equal(covAll.confirmedBlockedCount, 2);
  assert.equal(covAll.unverifiableOrUnsupportedCount, 1);
  assert.equal(covAll.failedOrTimeoutCount, 1);
  assert.equal(covAll.externalSkippedCount, 1);

  // Resolver handlers integration (CR-5: logs apiCallCount, enforces auth & safe error normalization)
  const loggedEvents = [];
  const mockApi = {
    asUser: () => ({
      async requestJira(pathStr) {
        const p = String(pathStr);
        if (p.includes('/rest/api/3/issue/10023?')) {
          return {
            status: 200,
            ok: true,
            async text() {
              return JSON.stringify({
                id: '10023',
                key: 'PROJ-1',
                fields: {
                  project: { id: '10000' },
                  assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
                  reporter: { accountId: 'acct-rep', displayName: 'Reporter' },
                  description: null,
                  issuelinks: []
                }
              });
            }
          };
        }
        if (p.includes('/remotelink')) {
          return { status: 200, ok: true, async text() { return '[]'; } };
        }
        if (p.includes('/comment')) {
          return { status: 200, ok: true, async text() { return JSON.stringify({ total: 0, comments: [] }); } };
        }
        if (p.includes('/mypermissions')) {
          return {
            status: 200,
            ok: true,
            async text() {
              return JSON.stringify({
                permissions: {
                  BROWSE_PROJECTS: { havePermission: true },
                  ADMINISTER_PROJECTS: { havePermission: true }
                }
              });
            }
          };
        }
        return { status: 404, ok: false, async text() { return '{}'; } };
      },
      async requestConfluence() {
        return { status: 404, ok: false, async text() { return '{}'; } };
      }
    }),
    asApp: () => ({
      async requestJira() {
        return {
          status: 200,
          ok: true,
          async text() {
            return JSON.stringify({ projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [10023] }] });
          }
        };
      },
      async requestConfluence() {
        return { status: 200, ok: true, async text() { return JSON.stringify({ hasPermission: true }); } };
      }
    })
  };

  const rawRoute = (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '');
  const handlers = createResolverHandlers({
    apiClient: mockApi,
    routeTag: rawRoute,
    kvsStore: { getOrCreateActionRefSecret: async () => TEST_SECRET },
    log: {
      info: (e) => loggedEvents.push(e),
      warn: (e) => loggedEvents.push(e),
      error: (e) => loggedEvents.push(e)
    },
    nowFn: () => 1_700_000_000_000,
    randomUuid: () => 'req-test-1'
  });

  const evalRes = await handlers.evaluateIssueReadiness({
    context: {
      accountId: 'acct-assignor',
      siteUrl: 'https://example-site.atlassian.net',
      extension: { issue: { id: '10023' }, project: { id: '10000' } }
    },
    payload: {}
  });
  assert.equal(evalRes.overallStatus, OVERALL_READINESS_STATUS.NO_LINKED_CONTEXT);
  assert.equal(loggedEvents[0].apiCallCount, 4);

  // Forged payload returns normalized 400 error cleanly without crashing
  const forgedRes = await handlers.evaluateIssueReadiness({
    context: { accountId: 'acct-assignor', extension: { issue: { id: '10023' } } },
    payload: { issueId: '47661' }
  });
  assert.equal(forgedRes.ok, false);
  assert.equal(forgedRes.error.httpStatus, 400);

  // Guarded Project Hub handler checks admin flag & rejects forged projectId
  const hubOk = await handlers.getProjectHubData({
    context: { accountId: 'acct-admin', extension: { project: { id: '10000' } } },
    payload: {}
  });
  assert.equal(hubOk.isProjectAdmin, true);

  const hubForged = await handlers.getProjectHubData({
    context: { accountId: 'acct-admin', extension: { project: { id: '10000' } } },
    payload: { projectId: '99999' }
  });
  assert.equal(hubForged.ok, false);
  assert.equal(hubForged.error.httpStatus, 400);
});
