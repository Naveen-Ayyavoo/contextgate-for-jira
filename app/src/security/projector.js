import {
  ACTIONABLE_RESOURCE_TYPES,
  ACTIONABLE_STATUSES,
  CLAIM_SCOPE,
  CONTACT_CONFIDENCE,
  CONTACT_KIND,
  ITEM_VERIFICATION_STATUS,
  REDACTED_LABELS,
  REQUEST_STATUS,
  RESOURCE_TYPE,
  RESOURCE_TYPE_LABELS,
  VERIFICATION_SOURCE,
  isValidReportableAccountId
} from '../contracts/constants.js';
import { signActionRef } from '../security/actionRef.js';
import { sanitizeLogEntry } from '../security/logger.js';
import {
  computeCoverage,
  computeDiscoveryStatus,
  computeOverallStatus
} from '../verification/aggregator.js';

const SAFE_REASON_KEY_REGEX = /^[a-z0-9._-]{1,100}$/i;
const STRICT_NUMERIC_ID_REGEX = /^[1-9]\d{0,18}$/;

function sanitizeReasonKey(reasonKey) {
  if (typeof reasonKey !== 'string') return null;
  const trimmed = reasonKey.trim();
  return SAFE_REASON_KEY_REGEX.test(trimmed) ? trimmed : null;
}

function getRedactedPlaceholder(resourceType) {
  if (resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE) {
    return REDACTED_LABELS.CONFLUENCE_PAGE;
  }
  if (resourceType === RESOURCE_TYPE.JIRA_ISSUE) {
    return REDACTED_LABELS.JIRA_ISSUE;
  }
  if (resourceType === RESOURCE_TYPE.PRIMARY_JIRA_ISSUE) {
    return REDACTED_LABELS.PRIMARY_JIRA_ISSUE;
  }
  return REDACTED_LABELS.DEFAULT;
}

function shouldRedactItem(item, viewerIsAssignee) {
  if (!item) return true;
  if (item.redacted === true) return true;
  if (item.status === ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED) return true;

  const isProtectedResource =
    item.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE ||
    item.resourceType === RESOURCE_TYPE.JIRA_ISSUE;

  if (!isProtectedResource) {
    return false;
  }

  // F-H1: For protected resources (confluence_page, jira_issue), redact whenever
  // viewer read authorization has NOT been confirmed via asUser() — including
  // transient error, timeout, 401, deadline, or malformed-response paths.
  if (item.viewerAuthorized !== true) {
    return true;
  }

  if (
    viewerIsAssignee &&
    (item.status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED ||
      item.status === ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE ||
      item.status === ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND)
  ) {
    return true;
  }

  return false;
}

function projectSuggestedContact(contact) {
  if (!contact || typeof contact !== 'object') return null;
  // AUD-010: Omit unused third-party accountId from frontend DTOs (data minimization)
  return {
    contactKind: contact.contactKind || CONTACT_KIND.MANUAL_ESCALATION_REQUIRED,
    roleBasis: contact.roleBasis || 'none',
    contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
    jiraIssueAccessVerified: contact.jiraIssueAccessVerified === true,
    guidanceText:
      typeof contact.guidanceText === 'string' && contact.guidanceText.trim()
        ? contact.guidanceText.trim()
        : 'Contact a space or site administrator to grant access natively in Atlassian.'
  };
}

function tryMintActionRef({ resourceType, resourceId, context, secret, nowMs }) {
  if (!secret || !context?.assignee?.accountId) return null;
  if (context.assignee.active === false) return null;
  if (!isValidReportableAccountId(context.assignee.accountId)) return null;
  if (!isValidReportableAccountId(context.viewerAccountId)) return null;
  if (!ACTIONABLE_RESOURCE_TYPES.has(resourceType)) return null;
  if (!STRICT_NUMERIC_ID_REGEX.test(String(resourceId ?? ''))) return null;

  return signActionRef(
    {
      viewerAccountId: context.viewerAccountId,
      issueId: context.issueId,
      targetAssigneeAccountId: context.assignee.accountId,
      resourceType,
      resourceId: String(resourceId)
    },
    secret,
    { nowMs }
  );
}

/**
 * Single unified confidentiality choke point for ReadinessItem DTOs (G2).
 */
export function projectReadinessItem({ item, context, secret = null, nowMs = Date.now() }) {
  const viewerIsAssignee = Boolean(context?.viewerIsAssignee);
  const redacted = shouldRedactItem(item, viewerIsAssignee);

  const restrictedOnlyForNonAssignee =
    !viewerIsAssignee && item.restrictedCommentOnly === true;

  const canMintActionRef =
    !restrictedOnlyForNonAssignee &&
    ACTIONABLE_STATUSES.has(item.status) &&
    (item.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE ||
      item.resourceType === RESOURCE_TYPE.JIRA_ISSUE) &&
    (!redacted || (viewerIsAssignee && item.status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED));

  const actionRef = canMintActionRef
    ? tryMintActionRef({
        resourceType: item.resourceType,
        resourceId: item.resourceId,
        context,
        secret,
        nowMs
      })
    : null;

  if (redacted) {
    return {
      resourceType: item.resourceType,
      resourceSubtype: null,
      resourceId: null,
      sources: ['linked_context'],
      status: item.status,
      verificationSource: item.verificationSource || VERIFICATION_SOURCE.VIEWER_GATE_REDACTED,
      reasonKey: null,
      redacted: true,
      displayTitle: getRedactedPlaceholder(item.resourceType),
      canonicalUrl: null,
      suggestedContact: null,
      actionRef
    };
  }

  const cleanSources = Array.isArray(item.sources)
    ? item.sources.filter((s) => typeof s === 'string' && s.trim().length > 0)
    : [];

  return {
    resourceType: item.resourceType,
    resourceSubtype: item.resourceSubtype || null,
    resourceId: item.resourceId ? String(item.resourceId) : null,
    sources: cleanSources.length > 0 ? cleanSources : ['linked_context'],
    status: item.status,
    verificationSource: item.verificationSource || VERIFICATION_SOURCE.ERROR,
    reasonKey: sanitizeReasonKey(item.reasonKey),
    redacted: false,
    displayTitle:
      typeof item.displayTitle === 'string' && item.displayTitle.trim()
        ? item.displayTitle.trim()
        : getRedactedPlaceholder(item.resourceType),
    canonicalUrl: typeof item.canonicalUrl === 'string' ? item.canonicalUrl : null,
    suggestedContact: projectSuggestedContact(item.suggestedContact),
    actionRef
  };
}

export function projectPrimaryIssueAccess({
  primaryIssueAccess,
  context,
  secret = null,
  nowMs = Date.now()
}) {
  if (!primaryIssueAccess) return null;

  const canMint =
    !context?.viewerIsAssignee && ACTIONABLE_STATUSES.has(primaryIssueAccess.status);

  const actionRef = canMint
    ? tryMintActionRef({
        resourceType: RESOURCE_TYPE.PRIMARY_JIRA_ISSUE,
        resourceId: context.issueId,
        context,
        secret,
        nowMs
      })
    : null;

  return {
    status: primaryIssueAccess.status,
    verificationSource: primaryIssueAccess.verificationSource || VERIFICATION_SOURCE.ERROR,
    reasonKey: sanitizeReasonKey(primaryIssueAccess.reasonKey),
    actionRef
  };
}

/**
 * Unified projector for Issue Panel AccessRequestView DTOs (G2).
 * Dynamically hydrates display titles ONLY from live asUser() results; redacts otherwise.
 */
export function projectAccessRequestView({
  record,
  viewerAccountId,
  isProjectAdmin = false,
  hydratedTitlesByKey = new Map(),
  linkNotInViewerDiscovery = false
}) {
  const lookupKey = `${record.resourceType}:${record.resourceId}`;
  const hydratedTitle =
    record.resourceType === RESOURCE_TYPE.PRIMARY_JIRA_ISSUE
      ? hydratedTitlesByKey.get(lookupKey) || REDACTED_LABELS.PRIMARY_JIRA_ISSUE
      : hydratedTitlesByKey.get(lookupKey) || null;

  const redacted =
    record.resourceType !== RESOURCE_TYPE.PRIMARY_JIRA_ISSUE && !hydratedTitle;

  const canCancel =
    record.status === REQUEST_STATUS.OPEN &&
    (record.requesterAccountId === viewerAccountId || isProjectAdmin === true);

  return {
    requestId: record.requestId,
    version: record.version,
    resourceType: record.resourceType,
    displayTitle: redacted
      ? getRedactedPlaceholder(record.resourceType)
      : hydratedTitle,
    redacted,
    status: record.status,
    supersededReason: record.supersededReason ? record.supersededReason : null,
    commentState: record.commentState,
    notificationDeliveryVerified: false,
    linkNotInViewerDiscovery: Boolean(linkNotInViewerDiscovery),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    resolvedAt: record.resolvedAt ? record.resolvedAt : null,
    canCancel
  };
}

/**
 * Unified projector for Project Hub summaries (G2, G10).
 * Always neutral for linked resources: zero Confluence titles, zero linked keys/IDs.
 */
export function projectProjectHubSummary({ record, issueKey }) {
  const resourceTypeLabel =
    typeof record?.resourceType === 'string' &&
    Object.hasOwn(RESOURCE_TYPE_LABELS, record.resourceType)
      ? RESOURCE_TYPE_LABELS[record.resourceType]
      : 'Linked Context';

  return {
    requestId: record.requestId,
    issueKey: String(issueKey),
    resourceTypeLabel,
    status: record.status,
    commentState: record.commentState,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };
}

/**
 * Strictly neutral, audience-safe Jira comment ADF template (G2).
 * Visible to ALL Jira issue viewers — contains ZERO page titles, URLs/slugs,
 * space names, linked issue keys, resourceId, error keys, or free-text notes.
 */
export function buildNeutralJiraCommentAdf({
  requestId,
  assigneeAccountId,
  resourceType,
  suggestedContact = null
}) {
  const cleanRequestId = typeof requestId === 'string' ? requestId.trim() : '';
  const cleanAssigneeId = typeof assigneeAccountId === 'string' ? assigneeAccountId.trim() : '';
  if (!cleanRequestId || !cleanAssigneeId) {
    throw new TypeError('requestId and assigneeAccountId must be non-empty strings');
  }
  if (!ACTIONABLE_RESOURCE_TYPES.has(resourceType)) {
    throw new TypeError(`Unsupported resourceType for neutral Jira comment: ${String(resourceType)}`);
  }

  const genericResourcePhrase =
    resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE
      ? 'a linked Confluence page'
      : resourceType === RESOURCE_TYPE.PRIMARY_JIRA_ISSUE
        ? 'this primary Jira issue'
        : 'a linked Jira issue';

  const contentNodes = [
    {
      type: 'text',
      text: `Access review requested (Ref: ${cleanRequestId}) for `
    },
    {
      type: 'mention',
      attrs: { id: cleanAssigneeId }
    },
    {
      type: 'text',
      text: ` on ${genericResourcePhrase}. `
    }
  ];

  // G14: Only mention a suggested contact when Jira issue access has been explicitly verified.
  // Unverified contacts (page owners, space admins, unverified reporters) remain manual suggestions
  // in the viewer-authorized panel UI and are never @mentioned in Jira comments.
  const safeContactId =
    typeof suggestedContact?.accountId === 'string' ? suggestedContact.accountId.trim() : '';
  if (
    suggestedContact &&
    suggestedContact.jiraIssueAccessVerified === true &&
    suggestedContact.contactKind === CONTACT_KIND.INDIVIDUAL_USER &&
    /^[A-Za-z0-9:_-]{2,128}$/.test(safeContactId)
  ) {
    contentNodes.push(
      { type: 'text', text: 'Suggested contact (verify approval authority): ' },
      { type: 'mention', attrs: { id: safeContactId } },
      { type: 'text', text: '. ' }
    );
  }

  contentNodes.push({
    type: 'text',
    text: 'Please review and grant access natively in Atlassian if appropriate.'
  });

  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: contentNodes
      }
    ]
  };
}

export function projectSafeLogSnapshot(entry) {
  return sanitizeLogEntry(entry);
}

/**
 * Stage 5 full IssueReadinessResponse projection combining aggregation and redaction.
 */
export function projectIssueReadinessResponse({
  checkedAt,
  context,
  discovery,
  verification,
  openRequests = [],
  requestReconciliation = null,
  secret = null,
  nowMs = Date.now()
}) {
  const deadlineReached = Boolean(verification?.deadlineReached);
  const viewerIsAssignee = Boolean(context?.viewerIsAssignee);
  const discoveryStatus = computeDiscoveryStatus({
    remoteLinksFetched: discovery?.remoteLinksFetched,
    commentsTruncated: discovery?.commentsTruncated,
    truncatedLinks: discovery?.truncatedLinks,
    adfTruncated: discovery?.adfTruncated,
    restrictedOnlyLinksCount: discovery?.restrictedOnlyLinksCount || 0,
    viewerIsAssignee,
    deadlineReached
  });

  const hasAssignee = Boolean(context?.assignee?.accountId);
  const rawItems = Array.isArray(verification?.items) ? verification.items : [];

  const projectedItems = hasAssignee
    ? rawItems
        .filter((item) => item && typeof item.status === 'string')
        .map((item) => projectReadinessItem({ item, context, secret, nowMs }))
    : [];

  const discoveredInternalCount =
    (discovery?.confluencePages?.length || 0) +
    (discovery?.linkedJiraIssues?.length || 0) +
    (discovery?.otherInternalItems?.length || 0);

  const coverage = computeCoverage({
    items: projectedItems,
    discoveryMeta: {
      discoveredInternalCount,
      remoteLinksFetched: discovery?.remoteLinksFetched,
      commentsTruncated: discovery?.commentsTruncated,
      omittedCommentsCount: discovery?.omittedCommentsCount,
      truncatedLinks: discovery?.truncatedLinks,
      omittedLinksCount: discovery?.omittedLinksCount,
      adfTruncated: discovery?.adfTruncated,
      restrictedCommentsObserved: discovery?.restrictedCommentsObserved,
      restrictedOnlyLinksCount: discovery?.restrictedOnlyLinksCount,
      externalSkippedCount: discovery?.externalSkippedCount
    },
    deadlineReached
  });

  const primaryIssueAccess = hasAssignee
    ? projectPrimaryIssueAccess({
        primaryIssueAccess: verification?.primaryIssueAccess,
        context,
        secret,
        nowMs
      })
    : null;

  const overallStatus = computeOverallStatus({
    assignee: context?.assignee || null,
    primaryIssueAccess,
    discoveryStatus,
    coverage,
    items: projectedItems,
    viewerIsAssignee
  });

  const normalizedReconciliation = requestReconciliation || {
    complete: true,
    truncated: false,
    budgetLimited: false,
    scannedCount: Array.isArray(openRequests) ? openRequests.length : 0,
    reconciledOpsCount: 0,
    skippedReconciliationCount: 0
  };

  return {
    checkedAt,
    claimScope: CLAIM_SCOPE.DISCOVERED_SAME_SITE_LINKED_CONTEXT,
    issueKey: context.issueKey,
    assignee: context.assignee
      ? {
          accountId: context.assignee.accountId,
          displayName: context.assignee.displayName
        }
      : null,
    viewerIsAssignee: Boolean(context.viewerIsAssignee),
    overallStatus,
    discoveryStatus,
    confluenceConnected:
      verification?.confluenceConnected === undefined
        ? true
        : Boolean(verification.confluenceConnected),
    primaryIssueAccess,
    coverage,
    items: projectedItems,
    openRequests,
    requestReconciliation: normalizedReconciliation
  };
}
