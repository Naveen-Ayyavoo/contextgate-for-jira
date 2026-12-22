import {
  ACTIONABLE_STATUSES,
  BUDGETS,
  COMMENT_STATE,
  DISCOVERY_STATUS,
  ERROR_CODE,
  ITEM_VERIFICATION_STATUS,
  REQUEST_STATUS,
  RESOURCE_TYPE,
  SUPERSEDED_REASON,
  isValidReportableAccountId
} from '../contracts/constants.js';
import {
  assertIssueViewerAccess,
  checkProjectAdmin
} from '../auth/guard.js';
import { discoverIssueContext } from '../discovery/extractor.js';
import {
  buildSlotKey
} from './kvsStore.js';
import {
  isSyntacticallyValidActionRef,
  validateActionRefContext
} from '../security/actionRef.js';
import {
  badRequest,
  conflict,
  forbidden,
  notFound
} from '../security/errors.js';
import {
  buildNeutralJiraCommentAdf,
  projectAccessRequestView
} from '../security/projector.js';
import {
  verifyConfluencePages,
  verifyJiraAccess
} from '../verification/engine.js';
import { createBudgetController } from '../verification/httpClient.js';

const SAFE_REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_ISSUE_QUERY_PAGES = 5;
const MAX_EPOCH_RETRY_ATTEMPTS = 2;

async function readValidatedPrivacyEpochState(kvsStore) {
  if (!kvsStore || typeof kvsStore.getPrivacyEpochState !== 'function') {
    throw conflict(
      ERROR_CODE.STATE_CONFLICT,
      'Privacy state is unavailable. Please try again later.'
    );
  }
  let state;
  try {
    state = await kvsStore.getPrivacyEpochState();
  } catch {
    throw conflict(
      ERROR_CODE.STATE_CONFLICT,
      'Privacy state could not be verified. Please try again later.'
    );
  }
  if (!state || typeof state !== 'object' || typeof state.exists !== 'boolean') {
    throw conflict(ERROR_CODE.STATE_CONFLICT, 'Privacy state response was invalid.');
  }
  if (!Array.isArray(state.pendingErasures)) {
    throw conflict(ERROR_CODE.STATE_CONFLICT, 'Privacy erasure queue state was invalid.');
  }
  for (const id of state.pendingErasures) {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw conflict(ERROR_CODE.STATE_CONFLICT, 'Privacy erasure queue contained invalid data.');
    }
  }
  if (state.exists) {
    if (!Number.isSafeInteger(state.erasureEpoch) || state.erasureEpoch < 0) {
      throw conflict(ERROR_CODE.STATE_CONFLICT, 'Privacy erasure epoch was invalid.');
    }
    return {
      exists: true,
      erasureEpoch: state.erasureEpoch,
      pendingErasures: state.pendingErasures
    };
  }
  if (state.erasureEpoch !== null) {
    throw conflict(ERROR_CODE.STATE_CONFLICT, 'Privacy erasure epoch state was inconsistent.');
  }
  return {
    exists: false,
    erasureEpoch: null,
    pendingErasures: state.pendingErasures
  };
}

async function verifyActiveJiraAssignee({
  assigneeAccountId,
  asAppJiraClient,
  budgetController
}) {
  if (!asAppJiraClient || typeof asAppJiraClient.getUsersBulk !== 'function') {
    throw conflict(
      ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING,
      'Assignee account could not be verified as active in Jira.'
    );
  }

  const res = await budgetController.executeRequest({
    idempotent: true,
    fn: (signal) => asAppJiraClient.getUsersBulk([assigneeAccountId], { signal })
  });

  if (
    !res ||
    res.errorType ||
    res.status !== 200 ||
    !res.body ||
    typeof res.body !== 'object' ||
    !Array.isArray(res.body.values) ||
    res.body.isLast === false
  ) {
    throw conflict(
      ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING,
      'Assignee account could not be verified as active in Jira.'
    );
  }

  const matches = [];
  for (const entry of res.body.values) {
    if (!entry || typeof entry !== 'object') {
      throw conflict(
        ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING,
        'Assignee directory response was malformed.'
      );
    }
    if (entry.accountId === assigneeAccountId) {
      matches.push(entry);
    }
  }

  if (matches.length !== 1 || matches[0].active !== true) {
    throw conflict(
      ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING,
      'Cannot create an access request for an inactive, closed, or missing assignee account.'
    );
  }
}

async function executeGuardedCreateClaim({
  context,
  claims,
  postComment,
  kvsStore,
  asAppJiraClient,
  budgetController
}) {
  for (let attempt = 0; attempt < MAX_EPOCH_RETRY_ATTEMPTS; attempt += 1) {
    if (
      attempt > 0 &&
      (budgetController.isDeadlineReached() ||
        budgetController.isBudgetExhausted() ||
        budgetController.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS)
    ) {
      throw conflict(
        ERROR_CODE.STATE_CONFLICT,
        'Execution budget reached before re-validating privacy state. Please refresh.'
      );
    }

    // 1. Capture privacy erasureEpoch and check pendingErasures BEFORE live directory lookup
    const epochState = await readValidatedPrivacyEpochState(kvsStore);
    if (
      epochState.pendingErasures.includes(context.viewerAccountId) ||
      epochState.pendingErasures.includes(context.assignee.accountId)
    ) {
      throw conflict(
        ERROR_CODE.STATE_CONFLICT,
        'Access request cannot be created while privacy erasure is pending.'
      );
    }
    const observedEpoch = epochState.exists ? epochState.erasureEpoch : null;

    // 2. Fresh live Jira directory verification (never reused across retries)
    await verifyActiveJiraAssignee({
      assigneeAccountId: context.assignee.accountId,
      asAppJiraClient,
      budgetController
    });

    // 3. Atomic cross-entity check(privacy-state erasureEpoch) + set(access-request)
    const claim = await kvsStore.createRequestIfAbsentOrReopen({
      issueId: context.issueId,
      projectId: context.projectId,
      resourceType: claims.resourceType,
      resourceId: claims.resourceId,
      targetAssigneeAccountId: context.assignee.accountId,
      requesterAccountId: context.viewerAccountId,
      postComment,
      expectedErasureEpoch: observedEpoch
    });

    if (!claim.conflict) {
      return claim;
    }
  }

  throw conflict(
    ERROR_CODE.STATE_CONFLICT,
    'Access request state changed concurrently. Please refresh.'
  );
}

function makeBudgetedAsUserJiraClient(asUserJiraClient, controller) {
  return {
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
    },
    async postComment(issueId, adfBody) {
      // Mutating POST /comment MUST NEVER automatically retry (idempotent: false)
      return controller.executeRequest({
        idempotent: false,
        fn: (signal) => asUserJiraClient.postComment(issueId, adfBody, { signal })
      });
    }
  };
}

async function queryAllIssueRecords(
  kvsStore,
  issueId,
  {
    budgetController = null,
    maxPages = MAX_ISSUE_QUERY_PAGES,
    minRemainingMs = BUDGETS.MIN_RECONCILE_REMAINING_MS
  } = {}
) {
  const entries = [];
  const seenKeys = new Set();
  let cursor;
  let truncated = false;
  let budgetLimited = false;
  let pagesScanned = 0;

  for (let page = 0; page < maxPages; page += 1) {
    if (
      budgetController &&
      (budgetController.isDeadlineReached() || budgetController.remainingMs() <= minRemainingMs)
    ) {
      budgetLimited = true;
      truncated = true;
      break;
    }

    const res = await kvsStore.queryByIssue({ issueId, limit: 50, cursor });
    pagesScanned += 1;
    if (Array.isArray(res?.items)) {
      for (const entry of res.items) {
        if (entry?.key && !seenKeys.has(entry.key)) {
          seenKeys.add(entry.key);
          entries.push(entry);
        }
      }
    }
    if (!res?.hasMore || !res?.nextCursor) {
      truncated = false;
      break;
    }
    cursor = res.nextCursor;
    truncated = true;
  }

  return { entries, truncated, budgetLimited, pagesScanned };
}

function findLinkedJiraIssueFromIssue(issue, targetResourceId, currentSiteHost) {
  const links = Array.isArray(issue?.fields?.issuelinks) ? issue.fields.issuelinks : [];
  for (const link of links) {
    const candidate = link?.inwardIssue || link?.outwardIssue;
    if (!candidate || candidate.id === undefined || candidate.id === null) continue;
    if (String(candidate.id).trim() === String(targetResourceId)) {
      const key = typeof candidate.key === 'string' && candidate.key.trim() ? candidate.key.trim() : null;
      const summary =
        typeof candidate.fields?.summary === 'string' && candidate.fields.summary.trim()
          ? candidate.fields.summary.trim()
          : null;
      return {
        resourceType: RESOURCE_TYPE.JIRA_ISSUE,
        resourceId: String(candidate.id).trim(),
        displayTitle: key && summary ? `${key}: ${summary}` : key || `Linked Jira Issue ${candidate.id}`,
        canonicalUrl: key ? `https://${currentSiteHost}/browse/${encodeURIComponent(key)}` : null,
        sources: ['issuelinks'],
        viewerAuthorized: true,
        linkedToIssue: true
      };
    }
  }
  return null;
}

function mapCommentPostResult(res) {
  if (!res) {
    return { commentState: COMMENT_STATE.UNCERTAIN_TIMEOUT, jiraCommentId: '' };
  }
  // Pre-dispatch abort (deadline/budget/permit exhausted before sending HTTP bytes):
  // definitely NOT posted — do not misclassify as UNCERTAIN_TIMEOUT (Code #3 / L-2).
  if (res.dispatched === false) {
    return { commentState: COMMENT_STATE.FAILED_DEFINITE, jiraCommentId: '' };
  }
  if (res.errorType) {
    return { commentState: COMMENT_STATE.UNCERTAIN_TIMEOUT, jiraCommentId: '' };
  }
  if (res.status === 201 || res.status === 200) {
    const rawId = res.body?.id;
    const jiraCommentId =
      typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId).trim() : '';
    return { commentState: COMMENT_STATE.POSTED, jiraCommentId };
  }
  if (res.status === 403) {
    return { commentState: COMMENT_STATE.SKIPPED_NO_PERMISSION, jiraCommentId: '' };
  }
  if (res.status === 400 || res.status === 401 || res.status === 404) {
    return { commentState: COMMENT_STATE.FAILED_DEFINITE, jiraCommentId: '' };
  }
  // 5xx, 429, or unknown transport status: outcome is uncertain — NEVER auto-retry
  return { commentState: COMMENT_STATE.UNCERTAIN_TIMEOUT, jiraCommentId: '' };
}

function sortVisibleRequests(records) {
  const rank = (status) => (status === REQUEST_STATUS.OPEN ? 0 : 1);
  return [...records].sort((a, b) => {
    const rDiff = rank(a.status) - rank(b.status);
    if (rDiff !== 0) return rDiff;
    const tDiff = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    if (tDiff !== 0) return tDiff;
    return String(a.requestId || '').localeCompare(String(b.requestId || ''));
  });
}

/**
 * Stage 6: Hydrate and conditionally reconcile persistent Forge KVS access requests
 * during evaluateIssueReadiness (G16, G17).
 * - G16: Viewer-scoped absence is NOT authoritative proof of link removal; conservatively
 *   retains OPEN regardless of requester identity and surfaces `linkNotInViewerDiscovery: true`.
 *   Preserves reassignment supersession (ASSIGNEE_CHANGED), authoritative verified resolution
 *   (REVERIFIED_RESOLVED on COMPLETE discovery + CONFIRMED_ACCESSIBLE), and manual cancellation.
 * - G17: Bounds KVS paging and reconciliation writes against the shared invocation deadline
 *   budget, prioritizes active OPEN requests before terminal records, and surfaces explicit
 *   `requestReconciliation` truncation/budget metadata to the UI.
 */
export async function reconcileAndProjectIssueRequests({
  context,
  discovery,
  verification,
  discoveryStatus,
  kvsStore,
  asUserJiraClient,
  budgetController = null,
  maxReconciliationWrites = BUDGETS.MAX_RECONCILIATION_WRITES,
  minReconcileRemainingMs = BUDGETS.MIN_RECONCILE_REMAINING_MS,
  nowIso = new Date().toISOString()
}) {
  const emptyMeta = {
    complete: true,
    truncated: false,
    budgetLimited: false,
    scannedCount: 0,
    reconciledOpsCount: 0,
    skippedReconciliationCount: 0
  };

  if (!kvsStore || typeof kvsStore.queryByIssue !== 'function') {
    return { openRequests: [], requestReconciliation: emptyMeta };
  }

  const queryRes = await queryAllIssueRecords(kvsStore, context.issueId, {
    budgetController,
    minRemainingMs: minReconcileRemainingMs
  });
  const { entries, truncated } = queryRes;
  let budgetLimited = queryRes.budgetLimited;

  if (entries.length === 0) {
    return {
      openRequests: [],
      requestReconciliation: {
        ...emptyMeta,
        complete: !truncated && !budgetLimited,
        truncated,
        budgetLimited
      }
    };
  }

  // Viewer-authorized display titles ONLY (never hydrate from redacted or asApp data)
  const hydratedTitlesByKey = new Map();
  hydratedTitlesByKey.set(
    `${RESOURCE_TYPE.PRIMARY_JIRA_ISSUE}:${context.issueId}`,
    context.issueKey
  );

  const liveStatusByKey = new Map();
  const viewerAuthorizedKeySet = new Set([`${RESOURCE_TYPE.PRIMARY_JIRA_ISSUE}:${context.issueId}`]);
  const assigneeSelfVisibleConfluenceSet = new Set();
  if (verification?.primaryIssueAccess?.status) {
    liveStatusByKey.set(
      `${RESOURCE_TYPE.PRIMARY_JIRA_ISSUE}:${context.issueId}`,
      verification.primaryIssueAccess.status
    );
  }

  const verifiedItems = Array.isArray(verification?.items) ? verification.items : [];
  for (const item of verifiedItems) {
    if (!item || !item.resourceId) continue;
    const key = `${item.resourceType}:${item.resourceId}`;
    if (typeof item.status === 'string') {
      liveStatusByKey.set(key, item.status);
    }
    if (item.viewerAuthorized === true && item.redacted !== true) {
      viewerAuthorizedKeySet.add(key);
      if (typeof item.displayTitle === 'string' && item.displayTitle.trim()) {
        hydratedTitlesByKey.set(key, item.displayTitle.trim());
      }
    }
    if (
      context.viewerIsAssignee === true &&
      item.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE &&
      (item.status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED ||
        item.status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE)
    ) {
      assigneeSelfVisibleConfluenceSet.add(key);
    }
  }

  const discoveredKeySet = new Set([`${RESOURCE_TYPE.PRIMARY_JIRA_ISSUE}:${context.issueId}`]);
  for (const page of discovery?.confluencePages || []) {
    if (page?.resourceId) {
      discoveredKeySet.add(`${RESOURCE_TYPE.CONFLUENCE_PAGE}:${page.resourceId}`);
    }
  }
  for (const linked of discovery?.linkedJiraIssues || []) {
    if (linked?.resourceId) {
      const linkedKey = `${RESOURCE_TYPE.JIRA_ISSUE}:${linked.resourceId}`;
      discoveredKeySet.add(linkedKey);
      // Jira natively filters issue.fields.issuelinks by the viewer's asUser() browse/security permissions
      viewerAuthorizedKeySet.add(linkedKey);
    }
  }

  function isRecordAuthorizedForViewer(record) {
    const recKey = `${record.resourceType}:${record.resourceId}`;
    if (record.resourceType === RESOURCE_TYPE.PRIMARY_JIRA_ISSUE) {
      return record.resourceId === context.issueId;
    }
    if (!discoveredKeySet.has(recKey)) {
      return false;
    }
    if (record.resourceType === RESOURCE_TYPE.JIRA_ISSUE) {
      return viewerAuthorizedKeySet.has(recKey);
    }
    if (record.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE) {
      if (viewerAuthorizedKeySet.has(recKey)) {
        return true;
      }
      return context.viewerIsAssignee === true && assigneeSelfVisibleConfluenceSet.has(recKey);
    }
    return false;
  }

  const isDiscoveryStrictlyComplete = discoveryStatus === DISCOVERY_STATUS.COMPLETE;
  const currentAssigneeId = context.assignee?.accountId || null;

  // G17: Prioritize active OPEN records ahead of terminal records before executing budgeted KVS writes
  const prioritizedEntries = [...entries].sort((a, b) => {
    const aOpen = a?.value?.status === REQUEST_STATUS.OPEN ? 0 : 1;
    const bOpen = b?.value?.status === REQUEST_STATUS.OPEN ? 0 : 1;
    if (aOpen !== bOpen) return aOpen - bOpen;
    return String(b?.value?.updatedAt || '').localeCompare(String(a?.value?.updatedAt || ''));
  });

  let reconciledOpsCount = 0;
  let visibleReconciledOpsCount = 0;
  let visibleSkippedReconciliationCount = 0;

  function canExecuteKvsWrite() {
    if (reconciledOpsCount >= maxReconciliationWrites) {
      return false;
    }
    if (
      budgetController &&
      (budgetController.isDeadlineReached() ||
        budgetController.remainingMs() <= minReconcileRemainingMs)
    ) {
      return false;
    }
    return true;
  }

  // Pass 1 (Code MEDIUM-4 / Security LOW-2.1): Execute all higher-priority OPEN status
  // transitions first so opportunistic projectId migrations cannot starve active status updates.
  const workingEntries = [];
  for (const entry of prioritizedEntries) {
    if (!entry || !entry.key || !entry.value) continue;
    let record = entry.value;
    if (record.issueId !== context.issueId) continue;

    const slotKey = entry.key;
    const recordKey = `${record.resourceType}:${record.resourceId}`;
    const recordViewerAuthorized = isRecordAuthorizedForViewer(record);
    let resolvedDuringRun = false;
    let deletedConcurrently = false;

    // G16: Never auto-supersede OPEN as LINK_REMOVED from viewer-scoped discovery absence.
    if (record.status === REQUEST_STATUS.OPEN) {
      if (!currentAssigneeId || record.targetAssigneeAccountId !== currentAssigneeId) {
        if (canExecuteKvsWrite()) {
          reconciledOpsCount += 1;
          if (recordViewerAuthorized) visibleReconciledOpsCount += 1;
          const res = await kvsStore.transitionRequestStatus({
            slotKey,
            expectedVersion: record.version,
            expectedStatus: REQUEST_STATUS.OPEN,
            expectedRequestId: record.requestId,
            nextStatus: REQUEST_STATUS.SUPERSEDED,
            supersededReason: SUPERSEDED_REASON.ASSIGNEE_CHANGED
          });
          if (res?.notFound) {
            deletedConcurrently = true;
          } else if (res?.record) {
            record = res.record;
          }
        } else {
          budgetLimited = true;
          if (recordViewerAuthorized) visibleSkippedReconciliationCount += 1;
        }
      } else if (
        isDiscoveryStrictlyComplete &&
        liveStatusByKey.get(recordKey) === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE
      ) {
        if (canExecuteKvsWrite()) {
          reconciledOpsCount += 1;
          if (recordViewerAuthorized) visibleReconciledOpsCount += 1;
          const res = await kvsStore.transitionRequestStatus({
            slotKey,
            expectedVersion: record.version,
            expectedStatus: REQUEST_STATUS.OPEN,
            expectedRequestId: record.requestId,
            nextStatus: REQUEST_STATUS.REVERIFIED_RESOLVED,
            resolvedAt: nowIso
          });
          if (res?.notFound) {
            deletedConcurrently = true;
          } else if (res?.record) {
            record = res.record;
            if (res.transitioned) {
              resolvedDuringRun = true;
            }
          }
        } else {
          budgetLimited = true;
          if (recordViewerAuthorized) visibleSkippedReconciliationCount += 1;
        }
      }
    }

    if (!deletedConcurrently) {
      workingEntries.push({ slotKey, record, resolvedDuringRun, recordViewerAuthorized });
    }
  }

  // Pass 2: Opportunistically heal moved-issue projectId using remaining write/time budget
  const visibleRecords = [];
  for (const item of workingEntries) {
    let record = item.record;
    if (
      record.projectId !== context.projectId &&
      typeof kvsStore.migrateRequestProject === 'function'
    ) {
      if (canExecuteKvsWrite()) {
        reconciledOpsCount += 1;
        if (item.recordViewerAuthorized) visibleReconciledOpsCount += 1;
        const mig = await kvsStore.migrateRequestProject({
          slotKey: item.slotKey,
          expectedVersion: record.version,
          expectedRequestId: record.requestId,
          expectedProjectId: record.projectId,
          newProjectId: context.projectId
        });
        if (mig?.notFound) {
          continue;
        }
        if (mig?.record) {
          record = mig.record;
        }
      } else {
        budgetLimited = true;
        if (item.recordViewerAuthorized) visibleSkippedReconciliationCount += 1;
      }
    }

    // AUD-006: Never expose hidden linked-resource requests to viewers lacking live native
    // visibility/authorization (zero requester, assignee, or Project Admin bypasses).
    if (!item.recordViewerAuthorized) {
      continue;
    }

    const recordKey = `${record.resourceType}:${record.resourceId}`;
    const isCurrentlyVerifiedAccessible =
      liveStatusByKey.get(recordKey) === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE;

    const isVisibleActive = record.status === REQUEST_STATUS.OPEN;
    // F-1: Never surface a historical REVERIFIED_RESOLVED card when live verification
    // indicates revoked, restricted, unknown, or otherwise unverified current access.
    const isVisibleResolvedForCurrentAssignee =
      record.status === REQUEST_STATUS.REVERIFIED_RESOLVED &&
      isCurrentlyVerifiedAccessible &&
      (item.resolvedDuringRun ||
        (currentAssigneeId !== null && record.targetAssigneeAccountId === currentAssigneeId));

    if (isVisibleActive || isVisibleResolvedForCurrentAssignee) {
      visibleRecords.push(record);
    }
  }

  // AUD-006: Never expose raw KVS entry counts for hidden records via requestReconciliation
  const requestReconciliation = {
    complete: !truncated && !budgetLimited,
    truncated,
    budgetLimited,
    scannedCount: visibleRecords.length,
    reconciledOpsCount: visibleReconciledOpsCount,
    skippedReconciliationCount: visibleSkippedReconciliationCount
  };

  if (visibleRecords.length === 0) {
    return { openRequests: [], requestReconciliation };
  }

  // Only invoke checkProjectAdmin when there is an OPEN request owned by another user and budget allows
  const needsAdminCheck = visibleRecords.some(
    (rec) =>
      rec.status === REQUEST_STATUS.OPEN && rec.requesterAccountId !== context.viewerAccountId
  );
  let isProjectAdmin = false;
  if (needsAdminCheck) {
    if (
      !budgetController ||
      (!budgetController.isDeadlineReached() &&
        budgetController.remainingMs() > minReconcileRemainingMs)
    ) {
      isProjectAdmin = await checkProjectAdmin({ projectId: context.projectId, asUserJiraClient });
    }
  }

  const openRequests = sortVisibleRequests(visibleRecords).map((record) => {
    const recKey = `${record.resourceType}:${record.resourceId}`;
    const linkNotInViewerDiscovery =
      record.status === REQUEST_STATUS.OPEN &&
      record.resourceType !== RESOURCE_TYPE.PRIMARY_JIRA_ISSUE &&
      !discoveredKeySet.has(recKey);
    return projectAccessRequestView({
      record,
      viewerAccountId: context.viewerAccountId,
      isProjectAdmin,
      hydratedTitlesByKey,
      linkNotInViewerDiscovery
    });
  });

  return { openRequests, requestReconciliation };
}

async function tryAutoResolveExistingOpenSlot({
  kvsStore,
  issueId,
  resourceType,
  resourceId,
  targetAssigneeAccountId,
  nowIso
}) {
  try {
    const slotKey = buildSlotKey({
      issueId,
      resourceType,
      resourceId,
      targetAssigneeAccountId
    });
    const existing = await kvsStore.getRequestBySlot(slotKey);
    if (existing && existing.status === REQUEST_STATUS.OPEN) {
      await kvsStore.transitionRequestStatus({
        slotKey,
        expectedVersion: existing.version,
        expectedStatus: REQUEST_STATUS.OPEN,
        expectedRequestId: existing.requestId,
        nextStatus: REQUEST_STATUS.REVERIFIED_RESOLVED,
        resolvedAt: nowIso
      });
    }
  } catch {
    // Best-effort reconciliation before throwing 409 ALREADY_ACCESSIBLE
  }
}

/**
 * Governed createAccessRequest mutation service:
 * 1. Derives caller & issue strictly from req.context and proves live asUser() issue browse.
 * 2. Verifies opaque encrypted+HMAC actionRef signature, expiry, viewer, issue, and assignee binding.
 * 3. Revalidates live linkage, viewer access, and blocked status before mutating storage.
 * 4. Claims/reopens deterministic KVS slot atomically via conditional transact() BEFORE commenting.
 * 5. Posts optional strictly neutral asUser() Jira comment with 0 automatic retries.
 */
export async function createAccessRequestService({
  req,
  asUserJiraClient,
  asAppJiraClient,
  asUserConfluenceClient,
  asAppConfluenceClient,
  kvsStore,
  siteHostCache = new Map(),
  nowFn = () => Date.now(),
  requestTimeoutMs = BUDGETS.REQUEST_TIMEOUT_MS,
  budgetController
}) {
  const startedAt = nowFn();
  const controller =
    budgetController ||
    createBudgetController({ startedAt, requestTimeoutMs, nowFn });
  const budgetedJira = makeBudgetedAsUserJiraClient(asUserJiraClient, controller);

  // Stage 1: Fail-closed context & payload boundary + live asUser() issue GET === 200
  const context = await assertIssueViewerAccess({
    req,
    resolverName: 'createAccessRequest',
    asUserJiraClient: budgetedJira,
    siteHostCache
  });

  const payload = req?.payload && typeof req.payload === 'object' ? req.payload : {};
  const actionRef = typeof payload.actionRef === 'string' ? payload.actionRef.trim() : '';
  if (!actionRef) {
    throw badRequest('Missing required action reference.');
  }
  if (payload.postComment !== undefined && typeof payload.postComment !== 'boolean') {
    throw badRequest('postComment must be a boolean.');
  }
  const postComment = payload.postComment === true;

  // L-4: Syntactically validate actionRef before touching KVS secret store
  if (!isSyntacticallyValidActionRef(actionRef)) {
    throw forbidden('Invalid action reference.');
  }

  // Cryptographic actionRef verification & context binding
  const secret = await kvsStore.getOrCreateActionRefSecret();
  const nowMs = nowFn();
  const claims = validateActionRefContext(
    {
      actionRef,
      viewerAccountId: context.viewerAccountId,
      issueId: context.issueId,
      targetAssigneeAccountId: context.assignee?.accountId || ''
    },
    secret,
    { nowMs }
  );

  // Step 3 closed-account / invalid-sentinel guards before live directory or KVS writes
  if (!isValidReportableAccountId(context.viewerAccountId)) {
    throw forbidden('Caller account cannot create persisted access requests.');
  }
  if (
    !context.assignee?.accountId ||
    context.assignee.active === false ||
    !isValidReportableAccountId(context.assignee.accountId)
  ) {
    throw conflict(
      ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING,
      'Cannot create an access request for an inactive, unknown, or erased assignee account.'
    );
  }

  const nowIso = new Date(nowFn()).toISOString();
  const hydratedTitlesByKey = new Map([
    [`${RESOURCE_TYPE.PRIMARY_JIRA_ISSUE}:${context.issueId}`, context.issueKey]
  ]);

  // Live pre-mutation linkage & permission revalidation (fail closed on any uncertainty)
  if (claims.resourceType === RESOURCE_TYPE.PRIMARY_JIRA_ISSUE) {
    if (claims.resourceId !== context.issueId) {
      throw forbidden('Action reference does not match the current primary issue.');
    }
    if (context.viewerIsAssignee) {
      // F-2: Defer OPEN -> REVERIFIED_RESOLVED to M-2-gated evaluateIssueReadiness (triggered on 409)
      // because createAccessRequest for primary Jira issue does not run full issue-level discovery.
      throw conflict(
        ERROR_CODE.ALREADY_ACCESSIBLE,
        'Assignee already has access to this Jira issue.'
      );
    }

    const jiraCheck = await verifyJiraAccess({
      context,
      linkedJiraIssues: [],
      asAppJiraClient,
      budgetController: controller
    });
    const status = jiraCheck.primaryIssueAccess?.status;
    if (status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE) {
      throw conflict(
        ERROR_CODE.ALREADY_ACCESSIBLE,
        'Assignee already has access to this Jira issue.'
      );
    }
    if (!ACTIONABLE_STATUSES.has(status)) {
      throw conflict(
        ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING,
        'Primary Jira issue is no longer in a confirmed blocked state. Please refresh.'
      );
    }
  } else if (claims.resourceType === RESOURCE_TYPE.JIRA_ISSUE) {
    const linkedItem = findLinkedJiraIssueFromIssue(
      context.issue,
      claims.resourceId,
      context.currentSiteHost
    );
    if (!linkedItem) {
      throw conflict(
        ERROR_CODE.LINK_REMOVED,
        'Referenced linked Jira issue is no longer linked or accessible. Please refresh.'
      );
    }
    if (context.viewerIsAssignee) {
      // F-2: Defer OPEN -> REVERIFIED_RESOLVED to M-2-gated evaluateIssueReadiness (triggered on 409)
      throw conflict(
        ERROR_CODE.ALREADY_ACCESSIBLE,
        'Assignee already has access to this linked Jira issue.'
      );
    }

    const jiraCheck = await verifyJiraAccess({
      context,
      linkedJiraIssues: [linkedItem],
      asAppJiraClient,
      budgetController: controller
    });
    const verified = jiraCheck.jiraItems[0];
    if (verified?.status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE) {
      throw conflict(
        ERROR_CODE.ALREADY_ACCESSIBLE,
        'Assignee already has access to this linked Jira issue.'
      );
    }
    if (!verified || !ACTIONABLE_STATUSES.has(verified.status)) {
      throw conflict(
        ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING,
        'Linked Jira issue is no longer in a confirmed blocked state. Please refresh.'
      );
    }
    hydratedTitlesByKey.set(
      `${RESOURCE_TYPE.JIRA_ISSUE}:${claims.resourceId}`,
      linkedItem.displayTitle
    );
  } else if (claims.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE) {
    const discovery = await discoverIssueContext({
      issue: context.issue,
      currentSiteHost: context.currentSiteHost,
      asUserJiraClient: budgetedJira,
      viewerIsAssignee: context.viewerIsAssignee
    });
    const matchedPage = (discovery.confluencePages || []).find(
      (p) => String(p.resourceId) === claims.resourceId
    );
    if (!matchedPage) {
      if (discovery.discoveryStatus === DISCOVERY_STATUS.COMPLETE) {
        throw conflict(
          ERROR_CODE.LINK_REMOVED,
          'Referenced Confluence page is no longer linked to this issue. Please refresh.'
        );
      }
      throw conflict(
        ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING,
        'Unable to verify active link due to partial discovery. Please refresh.'
      );
    }

    // G11: Non-assignee cannot create request for a link present ONLY in restricted Jira comments
    if (!context.viewerIsAssignee && matchedPage.restrictedCommentOnly === true) {
      throw forbidden('Viewer cannot initiate remediation for a restricted-comment-only link.');
    }

    const confCheck = await verifyConfluencePages({
      context,
      pages: [matchedPage],
      asUserConfluenceClient,
      asAppConfluenceClient,
      budgetController: controller,
      includeSuggestedContact: false
    });
    const verified = confCheck.items[0];
    if (!context.viewerIsAssignee && verified?.status === ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED) {
      throw forbidden('Viewer no longer has read access to verify or request access for this page.');
    }
    if (verified?.status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE) {
      // F-2: Enforce approved M-2 policy consistently — auto-resolve OPEN slot ONLY when
      // issue-level discovery is COMPLETE; still reject request creation with 409 ALREADY_ACCESSIBLE.
      if (discovery.discoveryStatus === DISCOVERY_STATUS.COMPLETE) {
        await tryAutoResolveExistingOpenSlot({
          kvsStore,
          issueId: context.issueId,
          resourceType: claims.resourceType,
          resourceId: claims.resourceId,
          targetAssigneeAccountId: context.assignee.accountId,
          nowIso
        });
      }
      throw conflict(
        ERROR_CODE.ALREADY_ACCESSIBLE,
        'Assignee already has access to this Confluence page.'
      );
    }
    const eligibleBlocked = context.viewerIsAssignee
      ? verified?.status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED
      : Boolean(verified && ACTIONABLE_STATUSES.has(verified.status));
    if (!eligibleBlocked) {
      throw conflict(
        ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING,
        'Confluence page is no longer in a confirmed blocked state. Please refresh.'
      );
    }

    if (
      verified.viewerAuthorized === true &&
      verified.redacted !== true &&
      typeof verified.displayTitle === 'string' &&
      verified.displayTitle.trim()
    ) {
      hydratedTitlesByKey.set(
        `${RESOURCE_TYPE.CONFLUENCE_PAGE}:${claims.resourceId}`,
        verified.displayTitle.trim()
      );
    }
  } else {
    throw forbidden('Unsupported actionable resource type.');
  }

  // Atomic privacy-state epoch check + live Jira user/bulk verification + conditional KVS claim
  // BEFORE posting any Jira comment (duplicate & closed-account recreation prevention).
  const claim = await executeGuardedCreateClaim({
    context,
    claims,
    postComment,
    kvsStore,
    asAppJiraClient,
    budgetController: controller
  });

  let record = claim.record;

  // L-6: Opportunistically heal stale projectId on duplicate path when issue moved projects
  if (
    claim.duplicate &&
    record &&
    record.projectId !== context.projectId &&
    typeof kvsStore.migrateRequestProject === 'function'
  ) {
    try {
      const mig = await kvsStore.migrateRequestProject({
        slotKey: claim.slotKey,
        expectedVersion: record.version,
        expectedRequestId: record.requestId,
        expectedProjectId: record.projectId,
        newProjectId: context.projectId
      });
      if (mig?.record) {
        record = mig.record;
      }
    } catch {
      // Non-fatal: reconciliation will also heal projectId
    }
  }

  // Only the atomic winner executes optional neutral asUser() Jira comment POST (0 auto-retries)
  if (claim.created && postComment) {
    const adfBody = buildNeutralJiraCommentAdf({
      requestId: record.requestId,
      assigneeAccountId: context.assignee.accountId,
      resourceType: claims.resourceType,
      suggestedContact: null
    });

    const commentRes = await budgetedJira.postComment(context.issueId, adfBody);
    const { commentState: nextCommentState, jiraCommentId } = mapCommentPostResult(commentRes);

    try {
      let upd = await kvsStore.updateRequestCommentState({
        slotKey: claim.slotKey,
        expectedVersion: record.version,
        expectedRequestId: record.requestId,
        commentState: nextCommentState,
        jiraCommentId
      });
      // Code #5 / L-1 & F-3: If a concurrent status transition bumped version while POST /comment was
      // in flight, retry the versioned + requestId-bound CAS commentState update once for the same requestId.
      if (
        upd?.conflict &&
        upd.record &&
        upd.record.requestId === record.requestId &&
        upd.record.commentState === COMMENT_STATE.PENDING_POST
      ) {
        upd = await kvsStore.updateRequestCommentState({
          slotKey: claim.slotKey,
          expectedVersion: upd.record.version,
          expectedRequestId: record.requestId,
          commentState: nextCommentState,
          jiraCommentId
        });
      }
      if (upd?.record) {
        record = upd.record;
      }
    } catch {
      // Per frozen contract §3.1: if KVS update fails after comment attempt, keep PENDING_POST
      // so UI surfaces unconfirmed comment delivery without crashing or reposting.
    }
  }

  let isProjectAdmin = false;
  if (record.requesterAccountId !== context.viewerAccountId && record.status === REQUEST_STATUS.OPEN) {
    isProjectAdmin = await checkProjectAdmin({
      projectId: context.projectId,
      asUserJiraClient: budgetedJira
    });
  }

  const projected = projectAccessRequestView({
    record,
    viewerAccountId: context.viewerAccountId,
    isProjectAdmin,
    hydratedTitlesByKey
  });

  return {
    created: Boolean(claim.created),
    duplicate: Boolean(claim.duplicate),
    request: projected,
    commentState: projected.commentState
  };
}

/**
 * Governed cancelAccessRequest mutation service:
 * 1. Derives caller & issue strictly from req.context and proves live asUser() issue browse.
 * 2. Loads record strictly within current issue's by-issue partition (cross-issue isolation).
 * 3. Verifies caller is requester OR holds ADMINISTER_PROJECTS on live issue.fields.project.id.
 * 4. Executes versioned conditional OPEN -> CANCELLED transition in Forge KVS.
 */
export async function cancelAccessRequestService({
  req,
  asUserJiraClient,
  kvsStore,
  siteHostCache = new Map(),
  nowFn = () => Date.now(),
  budgetController
}) {
  const startedAt = nowFn();
  const controller = budgetController || createBudgetController({ startedAt, nowFn });
  const budgetedJira = makeBudgetedAsUserJiraClient(asUserJiraClient, controller);

  const context = await assertIssueViewerAccess({
    req,
    resolverName: 'cancelAccessRequest',
    asUserJiraClient: budgetedJira,
    siteHostCache
  });

  const payload = req?.payload && typeof req.payload === 'object' ? req.payload : {};
  const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
  if (!SAFE_REQUEST_ID_REGEX.test(requestId)) {
    throw badRequest('Missing or invalid requestId.');
  }

  const expectedVersion = payload.expectedVersion;
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw badRequest('expectedVersion must be a positive integer.');
  }

  const { entries, truncated, budgetLimited } = await queryAllIssueRecords(
    kvsStore,
    context.issueId,
    { budgetController: controller }
  );
  const matched = entries.find(
    (entry) =>
      entry?.value?.requestId === requestId && entry?.value?.issueId === context.issueId
  );

  if (!matched) {
    if (budgetLimited) {
      throw conflict(
        ERROR_CODE.STATE_CONFLICT,
        'Request lookup reached execution budget before completing. Please refresh and try again.'
      );
    }
    if (truncated) {
      throw conflict(
        ERROR_CODE.STATE_CONFLICT,
        'Issue has too many historical request records to locate this request safely. Please refresh.'
      );
    }
    throw notFound('Access request was not found for this issue.');
  }

  const record = matched.value;
  const isRequester = record.requesterAccountId === context.viewerAccountId;
  let isProjectAdmin = false;
  if (!isRequester) {
    isProjectAdmin = await checkProjectAdmin({
      projectId: context.projectId,
      asUserJiraClient: budgetedJira
    });
    if (!isProjectAdmin) {
      throw forbidden('Only the requester or a current Project Administrator can cancel this request.');
    }
  }

  const transition = await kvsStore.transitionRequestStatus({
    slotKey: matched.key,
    expectedVersion,
    expectedStatus: REQUEST_STATUS.OPEN,
    expectedRequestId: requestId,
    nextStatus: REQUEST_STATUS.CANCELLED
  });

  if (transition.notFound) {
    throw notFound('Access request was not found.');
  }
  if (transition.conflict || !transition.transitioned) {
    throw conflict(
      ERROR_CODE.STATE_CONFLICT,
      'Access request was modified or is no longer open. Please refresh.'
    );
  }

  // Hydrate ONLY viewer-safe Jira issue titles already verified in Stage 1 (zero extra Confluence calls)
  const hydratedTitlesByKey = new Map([
    [`${RESOURCE_TYPE.PRIMARY_JIRA_ISSUE}:${context.issueId}`, context.issueKey]
  ]);
  if (transition.record.resourceType === RESOURCE_TYPE.JIRA_ISSUE) {
    const linked = findLinkedJiraIssueFromIssue(
      context.issue,
      transition.record.resourceId,
      context.currentSiteHost
    );
    if (linked?.displayTitle) {
      hydratedTitlesByKey.set(
        `${RESOURCE_TYPE.JIRA_ISSUE}:${transition.record.resourceId}`,
        linked.displayTitle
      );
    }
  }

  const projected = projectAccessRequestView({
    record: transition.record,
    viewerAccountId: context.viewerAccountId,
    isProjectAdmin,
    hydratedTitlesByKey
  });

  return {
    cancelled: true,
    request: projected
  };
}
