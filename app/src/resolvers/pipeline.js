import { ACTIONABLE_STATUSES, ITEM_VERIFICATION_STATUS } from '../contracts/constants.js';
import { assertIssueViewerAccess } from '../auth/guard.js';
import { discoverIssueContext } from '../discovery/extractor.js';
import { reconcileAndProjectIssueRequests } from '../remediation/service.js';
import { computeDiscoveryStatus } from '../verification/aggregator.js';
import { verifyIssueContext } from '../verification/engine.js';
import { createBudgetController } from '../verification/httpClient.js';
import { projectIssueReadinessResponse } from '../security/projector.js';

function needsActionRefSecret(context, verification) {
  if (!context?.assignee?.accountId) return false;

  if (
    !context.viewerIsAssignee &&
    verification.primaryIssueAccess &&
    ACTIONABLE_STATUSES.has(verification.primaryIssueAccess.status)
  ) {
    return true;
  }

  return verification.items.some((item) => {
    if (!ACTIONABLE_STATUSES.has(item.status)) return false;
    if (context.viewerIsAssignee) {
      return item.status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED;
    }
    return item.viewerAuthorized === true;
  });
}

/**
 * Pure, dependency-injected Stage 1-6 readiness evaluation pipeline.
 * All outbound discovery, verification, and reconciliation calls share one budgetController
 * (18s soft deadline, 4s per-request timeout, <= 55 REST calls, concurrency <= 4).
 */
export async function evaluateIssueReadinessPipeline({
  req,
  asUserJiraClient,
  asAppJiraClient,
  asUserConfluenceClient,
  asAppConfluenceClient,
  getActionRefSecret,
  kvsStore = null,
  siteHostCache = new Map(),
  nowFn = () => Date.now(),
  budgetController
}) {
  const startedAt = nowFn();
  const controller = budgetController || createBudgetController({ startedAt, nowFn });

  // Wrap Stage 1, Stage 2, and Stage 6 asUser Jira calls in the shared budget controller
  const budgetedAsUserJiraClient = {
    async getIssue(issueId) {
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getIssue(issueId, { signal })
      });
    },
    async getServerInfo() {
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getServerInfo({ signal })
      });
    },
    async getRemoteLinks(issueId) {
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getRemoteLinks(issueId, { signal })
      });
    },
    async getCommentsPage(issueId, startAt, maxResults) {
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getCommentsPage(issueId, startAt, maxResults, { signal })
      });
    },
    async getMyPermissions(projectId, permissions) {
      if (typeof asUserJiraClient?.getMyPermissions !== 'function') {
        return { status: 403, ok: false, body: {} };
      }
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getMyPermissions(projectId, permissions, { signal })
      });
    }
  };

  // Stage 1: Fail-closed trusted context extraction & live asUser() issue browse verification
  const context = await assertIssueViewerAccess({
    req,
    resolverName: 'evaluateIssueReadiness',
    asUserJiraClient: budgetedAsUserJiraClient,
    siteHostCache
  });

  // Stage 2: Strict deterministic context discovery (asUser() ONLY)
  const discovery = await discoverIssueContext({
    issue: context.issue,
    currentSiteHost: context.currentSiteHost,
    asUserJiraClient: budgetedAsUserJiraClient,
    viewerIsAssignee: context.viewerIsAssignee
  });

  // Stages 3-4: Viewer-gated Jira & decoupled Confluence permission verification
  const verification = await verifyIssueContext({
    context,
    discovery,
    asAppJiraClient,
    asUserConfluenceClient,
    asAppConfluenceClient,
    budgetController: controller
  });

  // Fetch actionRef secret ONLY if an opaque actionRef will actually be minted
  const secret =
    needsActionRefSecret(context, verification) && typeof getActionRefSecret === 'function'
      ? await getActionRefSecret()
      : null;

  const checkedAtIso = new Date(nowFn()).toISOString();
  const discoveryStatus = computeDiscoveryStatus({
    remoteLinksFetched: discovery?.remoteLinksFetched,
    commentsTruncated: discovery?.commentsTruncated,
    truncatedLinks: discovery?.truncatedLinks,
    adfTruncated: discovery?.adfTruncated,
    restrictedOnlyLinksCount: discovery?.restrictedOnlyLinksCount || 0,
    viewerIsAssignee: Boolean(context?.viewerIsAssignee),
    deadlineReached: Boolean(verification?.deadlineReached)
  });

  // Stage 6: Persistent Forge KVS request reconciliation & viewer-gated hydration (G16/G17)
  const reconciled = kvsStore
    ? await reconcileAndProjectIssueRequests({
        context,
        discovery,
        verification,
        discoveryStatus,
        kvsStore,
        asUserJiraClient: budgetedAsUserJiraClient,
        budgetController: controller,
        nowIso: checkedAtIso
      })
    : {
        openRequests: [],
        requestReconciliation: {
          complete: true,
          truncated: false,
          budgetLimited: false,
          scannedCount: 0,
          reconciledOpsCount: 0,
          skippedReconciliationCount: 0
        }
      };

  // Stage 5: Unified redacting projection & strict 5-level overallStatus aggregation
  return projectIssueReadinessResponse({
    checkedAt: checkedAtIso,
    context,
    discovery,
    verification,
    openRequests: reconciled.openRequests,
    requestReconciliation: reconciled.requestReconciliation,
    secret,
    nowMs: nowFn()
  });
}
