import {
  ACTIONABLE_STATUSES,
  DISCOVERY_STATUS,
  FAILED_OR_TIMEOUT_STATUSES,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  UNVERIFIABLE_OR_UNSUPPORTED_STATUSES
} from '../contracts/constants.js';

export function computeDiscoveryStatus({
  remoteLinksFetched = false,
  commentsTruncated = false,
  truncatedLinks = false,
  adfTruncated = false,
  restrictedOnlyLinksCount = 0,
  viewerIsAssignee = false,
  deadlineReached = false
} = {}) {
  const hasUnverifiedRestrictedOnly = !viewerIsAssignee && restrictedOnlyLinksCount > 0;
  const isComplete =
    remoteLinksFetched === true &&
    commentsTruncated === false &&
    truncatedLinks === false &&
    adfTruncated === false &&
    !hasUnverifiedRestrictedOnly &&
    deadlineReached === false;

  return isComplete ? DISCOVERY_STATUS.COMPLETE : DISCOVERY_STATUS.PARTIAL;
}

export function computeCoverage({
  items = [],
  discoveryMeta = {},
  deadlineReached = false
} = {}) {
  const internalItems = items.filter(
    (item) => item && item.status !== ITEM_VERIFICATION_STATUS.EXTERNAL_HOST
  );

  let verifiedAccessibleCount = 0;
  let confirmedBlockedCount = 0;
  let unverifiableOrUnsupportedCount = 0;
  let failedOrTimeoutCount = 0;

  for (const item of internalItems) {
    if (item.status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE) {
      verifiedAccessibleCount += 1;
    } else if (ACTIONABLE_STATUSES.has(item.status)) {
      confirmedBlockedCount += 1;
    } else if (FAILED_OR_TIMEOUT_STATUSES.has(item.status)) {
      failedOrTimeoutCount += 1;
    } else if (UNVERIFIABLE_OR_UNSUPPORTED_STATUSES.has(item.status)) {
      unverifiableOrUnsupportedCount += 1;
    } else if (item.status !== null && item.status !== undefined) {
      failedOrTimeoutCount += 1;
    }
  }

  const externalFromItems = items.filter(
    (item) => item && item.status === ITEM_VERIFICATION_STATUS.EXTERNAL_HOST
  ).length;
  const externalSkippedCount =
    typeof discoveryMeta.externalSkippedCount === 'number'
      ? Math.max(discoveryMeta.externalSkippedCount, externalFromItems)
      : externalFromItems;

  const discoveredInternalCount =
    typeof discoveryMeta.discoveredInternalCount === 'number'
      ? Math.max(discoveryMeta.discoveredInternalCount, internalItems.length)
      : internalItems.length;

  return {
    discoveredInternalCount,
    verifiedAccessibleCount,
    confirmedBlockedCount,
    unverifiableOrUnsupportedCount,
    failedOrTimeoutCount,
    externalSkippedCount,
    remoteLinksFetched: Boolean(discoveryMeta.remoteLinksFetched),
    commentsTruncated: Boolean(discoveryMeta.commentsTruncated),
    omittedCommentsCount: Math.max(0, Number(discoveryMeta.omittedCommentsCount) || 0),
    truncatedLinks: Boolean(discoveryMeta.truncatedLinks),
    omittedLinksCount: Math.max(0, Number(discoveryMeta.omittedLinksCount) || 0),
    adfTruncated: Boolean(discoveryMeta.adfTruncated),
    restrictedCommentsObserved: Boolean(discoveryMeta.restrictedCommentsObserved),
    restrictedOnlyLinksCount: Math.max(0, Number(discoveryMeta.restrictedOnlyLinksCount) || 0),
    deadlineReached: Boolean(deadlineReached)
  };
}

/**
 * Exhaustive deterministic 5-level overallStatus aggregation function (G3, G11, G12).
 * Strict precedence:
 * 1. NO_ASSIGNEE
 * 2. ACTION_REQUIRED
 * 3. NEEDS_VERIFICATION
 * 4. NO_LINKED_CONTEXT
 * 5. READY
 */
export function computeOverallStatus({
  assignee,
  primaryIssueAccess,
  discoveryStatus,
  coverage,
  items = [],
  viewerIsAssignee = false
}) {
  // 1. NO_ASSIGNEE
  if (!assignee || !assignee.accountId) {
    return OVERALL_READINESS_STATUS.NO_ASSIGNEE;
  }

  const internalItems = items.filter(
    (item) => item && item.status !== ITEM_VERIFICATION_STATUS.EXTERNAL_HOST
  );
  const allChecked = primaryIssueAccess ? [primaryIssueAccess, ...internalItems] : [...internalItems];

  // 2. ACTION_REQUIRED
  if (allChecked.some((x) => x && ACTIONABLE_STATUSES.has(x.status))) {
    return OVERALL_READINESS_STATUS.ACTION_REQUIRED;
  }

  // 3. NEEDS_VERIFICATION
  const primaryAccessible =
    Boolean(primaryIssueAccess) &&
    primaryIssueAccess.status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE;

  const hasUnverifiedRestrictedOnly =
    !viewerIsAssignee && Number(coverage?.restrictedOnlyLinksCount || 0) > 0;

  const coverageComplete =
    Boolean(coverage) &&
    coverage.remoteLinksFetched === true &&
    coverage.commentsTruncated === false &&
    coverage.truncatedLinks === false &&
    coverage.adfTruncated === false &&
    !hasUnverifiedRestrictedOnly &&
    coverage.deadlineReached === false;

  if (
    !primaryAccessible ||
    discoveryStatus !== DISCOVERY_STATUS.COMPLETE ||
    !coverageComplete ||
    internalItems.some((x) => x.status !== ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE)
  ) {
    return OVERALL_READINESS_STATUS.NEEDS_VERIFICATION;
  }

  // 4. NO_LINKED_CONTEXT
  if (internalItems.length === 0) {
    return OVERALL_READINESS_STATUS.NO_LINKED_CONTEXT;
  }

  // 5. READY (all invariants satisfied)
  return OVERALL_READINESS_STATUS.READY;
}
