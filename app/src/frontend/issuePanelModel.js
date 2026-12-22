import {
  BUDGETS,
  COMMENT_STATE,
  DISCOVERY_STATUS,
  ERROR_CODE,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  REDACTED_LABELS,
  REQUEST_STATUS,
  RESOURCE_TYPE,
  RESOURCE_TYPE_LABELS,
  TARGET_USER_NOT_FOUND_GUIDANCE
} from '../contracts/constants.js';

const VALID_OVERALL_STATUSES = new Set(Object.values(OVERALL_READINESS_STATUS));
const VALID_DISCOVERY_STATUSES = new Set(Object.values(DISCOVERY_STATUS));

const OVERALL_DISPLAY_MAP = Object.freeze({
  [OVERALL_READINESS_STATUS.READY]: Object.freeze({
    label: 'Ready',
    lozengeAppearance: 'success',
    sectionAppearance: 'success',
    headline: 'Context is accessible for the assignee',
    summary:
      'Primary Jira issue and all discovered same-site linked context are verified accessible.'
  }),
  [OVERALL_READINESS_STATUS.ACTION_REQUIRED]: Object.freeze({
    label: 'Action Required',
    lozengeAppearance: 'removed',
    sectionAppearance: 'error',
    headline: 'Assignee is blocked from required context',
    summary:
      'One or more verified resources deny access to the assignee or the account was not found in the product.'
  }),
  [OVERALL_READINESS_STATUS.NEEDS_VERIFICATION]: Object.freeze({
    label: 'Needs Verification',
    lozengeAppearance: 'moved',
    sectionAppearance: 'warning',
    headline: 'Context readiness could not be fully verified',
    summary:
      'Some resources are restricted to you, unsupported, unresolved, or discovery/verification was incomplete.'
  }),
  [OVERALL_READINESS_STATUS.NO_LINKED_CONTEXT]: Object.freeze({
    label: 'No Linked Context',
    lozengeAppearance: 'default',
    sectionAppearance: 'information',
    headline: 'No supported same-site linked context found',
    summary:
      'Primary Jira issue is accessible to the assignee. Link Confluence pages or Jira issues to verify shared context.'
  }),
  [OVERALL_READINESS_STATUS.NO_ASSIGNEE]: Object.freeze({
    label: 'No Assignee',
    lozengeAppearance: 'default',
    sectionAppearance: 'information',
    headline: 'Issue is unassigned',
    summary:
      'Assign this Jira issue to a person to check whether they can access the primary issue and linked context.'
  })
});

const ITEM_DISPLAY_MAP = Object.freeze({
  [ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE]: Object.freeze({
    label: 'Accessible',
    appearance: 'success',
    group: 'accessible',
    explanation: 'Verified accessible for the current assignee.',
    remediationHint: null
  }),
  [ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED]: Object.freeze({
    label: 'Restricted',
    appearance: 'removed',
    group: 'blocked',
    explanation: 'Current assignee does not have read access to this resource.',
    remediationHint:
      'Open this resource in Atlassian to share/grant access natively (or submit a Request Access below), then click Re-verify.'
  }),
  [ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND]: Object.freeze({
    label: 'User Not Found',
    appearance: 'removed',
    group: 'blocked',
    explanation: TARGET_USER_NOT_FOUND_GUIDANCE,
    remediationHint: 'Ask an Org/Site Admin to review product account provisioning, then Re-verify.'
  }),
  [ITEM_VERIFICATION_STATUS.UNVERIFIABLE_APP_RESTRICTED]: Object.freeze({
    label: 'Needs Assignee Check',
    appearance: 'moved',
    group: 'attention',
    explanation:
      'Confluence permissions could not be confirmed automatically under app context.',
    remediationHint: 'Ask the assignee to open this panel for an authoritative self-check.'
  }),
  [ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED]: Object.freeze({
    label: 'Restricted to You',
    appearance: 'default',
    group: 'attention',
    explanation:
      'You do not have read access to this resource, so cross-user verification was skipped to protect confidentiality.',
    remediationHint: 'Ask the assignee or someone with access to verify this resource.'
  }),
  [ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE]: Object.freeze({
    label: 'Not Found / Inaccessible',
    appearance: 'moved',
    group: 'attention',
    explanation: 'Resource could not be found or is inaccessible (cannot distinguish deletion from restriction).',
    remediationHint: 'Confirm the link is still valid or ask the resource owner to review access.'
  }),
  [ITEM_VERIFICATION_STATUS.UNRESOLVED_SHORTLINK]: Object.freeze({
    label: 'Shortlink',
    appearance: 'default',
    group: 'attention',
    explanation: 'Confluence /wiki/x/ shortlinks cannot be resolved without external redirect following.',
    remediationHint: 'Replace with the full same-site Confluence page URL for automated verification.'
  }),
  [ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE]: Object.freeze({
    label: 'Unsupported Type',
    appearance: 'default',
    group: 'attention',
    explanation:
      'This internal resource type (such as a blog post, whiteboard, database, folder, or unlinked Jira URL) requires manual verification.',
    remediationHint: 'Verify access manually, or add Jira URLs as formal Jira Issue Links.'
  }),
  [ITEM_VERIFICATION_STATUS.MALFORMED_URL]: Object.freeze({
    label: 'Invalid Link',
    appearance: 'moved',
    group: 'attention',
    explanation: 'Link failed strict HTTPS, same-site, identifier, or remote-link consistency validation.',
    remediationHint: 'Check and repair the link URL in the issue.'
  }),
  [ITEM_VERIFICATION_STATUS.EXTERNAL_HOST]: Object.freeze({
    label: 'External',
    appearance: 'default',
    group: 'external',
    explanation: 'External site outside this Atlassian tenant (excluded from automated verification).',
    remediationHint: null
  }),
  [ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED]: Object.freeze({
    label: 'Confluence Disconnected',
    appearance: 'moved',
    group: 'attention',
    explanation: 'Confluence is not connected to this installation on the site.',
    remediationHint: 'Connect Confluence to enable automated Confluence page checks.'
  }),
  [ITEM_VERIFICATION_STATUS.CHECK_FAILED_AUTH]: Object.freeze({
    label: 'Auth Error',
    appearance: 'moved',
    group: 'attention',
    explanation: 'Authentication failed while checking this resource.',
    remediationHint: 'Refresh Jira and click Re-verify.'
  }),
  [ITEM_VERIFICATION_STATUS.CHECK_FAILED_INSUFFICIENT_AUTHORITY]: Object.freeze({
    label: 'Insufficient Authority',
    appearance: 'moved',
    group: 'attention',
    explanation: 'Permission check was denied due to missing site or product authority.',
    remediationHint: 'Ask a site administrator to review app permissions or verify access manually.'
  }),
  [ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE]: Object.freeze({
    label: 'Unexpected Response',
    appearance: 'moved',
    group: 'attention',
    explanation: 'Atlassian returned an unexpected response; access was not assumed.',
    remediationHint: 'Click Re-verify to retry.'
  }),
  [ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT]: Object.freeze({
    label: 'Timed Out',
    appearance: 'moved',
    group: 'attention',
    explanation: 'Verification timed out or reached the check execution limit.',
    remediationHint: 'Click Re-verify to check again.'
  }),
  [ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR]: Object.freeze({
    label: 'Check Error',
    appearance: 'moved',
    group: 'attention',
    explanation: 'A temporary Atlassian service or rate-limit error prevented verification.',
    remediationHint: 'Wait a moment and click Re-verify.'
  })
});

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

function sanitizeSafeHttpsHref(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  if (CONTROL_CHAR_REGEX.test(rawUrl) || rawUrl.includes('\\')) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function classifyErrorCategory(errObj) {
  const status = Number(errObj?.httpStatus) || 500;
  const code = String(errObj?.code || '');
  const msg = String(errObj?.message || '');

  if (status === 401 || code === ERROR_CODE.UNAUTHORIZED) return 'AUTH';
  if (status === 403 || code === ERROR_CODE.FORBIDDEN) return 'FORBIDDEN';
  if (status === 408 || status === 504 || /timed?\s*out/i.test(msg)) return 'TIMEOUT';
  if (status === 409) return 'CONFLICT';
  if (status === 400 || code === ERROR_CODE.BAD_REQUEST) return 'BAD_REQUEST';
  return 'RUNTIME_ERROR';
}

function getErrorHeadline(category) {
  switch (category) {
    case 'AUTH':
      return 'Authentication required';
    case 'FORBIDDEN':
      return 'ContextGate could not verify this issue';
    case 'TIMEOUT':
      return 'Verification timed out';
    case 'CONFLICT':
      return 'Issue context changed during verification';
    default:
      return 'ContextGate check failed';
  }
}

/**
 * Validates the backend resolver response strictly.
 * NEVER falls back to READY on missing, null, malformed, or error payloads.
 */
export function parseResolverResponse(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      kind: 'ERROR',
      errorCategory: 'MALFORMED_RESPONSE',
      httpStatus: 500,
      code: ERROR_CODE.INTERNAL_ERROR,
      title: 'Unexpected verification response',
      message: 'ContextGate received an empty response. Click Re-verify to try again.'
    };
  }

  if (raw.ok === false) {
    const errObj = raw.error && typeof raw.error === 'object' ? raw.error : {};
    const errorCategory = classifyErrorCategory(errObj);
    const safeMsg =
      typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : 'An unexpected error occurred while checking context readiness.';
    return {
      kind: 'ERROR',
      errorCategory,
      httpStatus: Number(errObj.httpStatus) || 500,
      code: String(errObj.code || ERROR_CODE.INTERNAL_ERROR),
      title: getErrorHeadline(errorCategory),
      message: safeMsg
    };
  }

  if (
    !VALID_OVERALL_STATUSES.has(raw.overallStatus) ||
    !VALID_DISCOVERY_STATUSES.has(raw.discoveryStatus) ||
    !raw.coverage ||
    typeof raw.coverage !== 'object' ||
    !Array.isArray(raw.items)
  ) {
    return {
      kind: 'ERROR',
      errorCategory: 'MALFORMED_RESPONSE',
      httpStatus: 500,
      code: ERROR_CODE.INTERNAL_ERROR,
      title: 'Unexpected verification response',
      message:
        'The readiness check returned an incomplete or unrecognized response. Click Re-verify to retry.'
    };
  }

  // Fail-closed invariant check: never render green READY if payload contradicts READY guarantees (F-5 / F-6)
  if (raw.overallStatus === OVERALL_READINESS_STATUS.READY) {
    const internalItems = raw.items.filter(
      (i) => i && i.status !== ITEM_VERIFICATION_STATUS.EXTERNAL_HOST
    );
    const cov = raw.coverage;
    const hasUnverifiedRestrictedOnly =
      !raw.viewerIsAssignee && Number(cov.restrictedOnlyLinksCount || 0) > 0;
    const readyValid =
      Boolean(raw.assignee?.accountId) &&
      raw.discoveryStatus === DISCOVERY_STATUS.COMPLETE &&
      raw.primaryIssueAccess?.status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE &&
      cov.remoteLinksFetched === true &&
      cov.commentsTruncated !== true &&
      cov.truncatedLinks !== true &&
      cov.adfTruncated !== true &&
      !hasUnverifiedRestrictedOnly &&
      cov.deadlineReached !== true &&
      internalItems.length >= 1 &&
      internalItems.every((i) => i.status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE);

    if (!readyValid) {
      return {
        kind: 'ERROR',
        errorCategory: 'MALFORMED_RESPONSE',
        httpStatus: 500,
        code: ERROR_CODE.INTERNAL_ERROR,
        title: 'Inconsistent verification response',
        message:
          'Readiness data contained conflicting verification flags. Click Re-verify to check again.'
      };
    }
  }

  return {
    kind: 'LOADED',
    data: raw
  };
}

export function getOverallStatusDisplay(overallStatus) {
  if (typeof overallStatus === 'string' && Object.hasOwn(OVERALL_DISPLAY_MAP, overallStatus)) {
    return OVERALL_DISPLAY_MAP[overallStatus];
  }
  return {
    label: 'Needs Verification',
    lozengeAppearance: 'moved',
    sectionAppearance: 'warning',
    headline: 'Unrecognized readiness status',
    summary: 'Click Re-verify to refresh context readiness.'
  };
}

export function getItemStatusDisplay(status) {
  if (typeof status === 'string' && Object.hasOwn(ITEM_DISPLAY_MAP, status)) {
    return ITEM_DISPLAY_MAP[status];
  }
  return {
    label: 'Needs Verification',
    appearance: 'moved',
    group: 'attention',
    explanation: 'Status could not be classified cleanly.',
    remediationHint: 'Click Re-verify to retry.'
  };
}

export function groupReadinessItems(items = []) {
  const groups = {
    blocked: [],
    attention: [],
    accessible: [],
    external: []
  };

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const display = getItemStatusDisplay(item.status);
    groups[display.group].push(item);
  }

  return groups;
}

export function formatResourceTypeLabel(resourceType, resourceSubtype = null) {
  if (resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE) return 'Confluence Page';
  if (resourceType === RESOURCE_TYPE.JIRA_ISSUE) return 'Linked Jira Issue';
  if (resourceType === RESOURCE_TYPE.CONFLUENCE_SHORTLINK) return 'Confluence Shortlink';
  if (resourceType === RESOURCE_TYPE.MALFORMED) return 'Invalid Link';
  if (resourceType === RESOURCE_TYPE.EXTERNAL) return 'External Link';
  if (resourceType === RESOURCE_TYPE.UNSUPPORTED_INTERNAL) {
    if (resourceSubtype === 'jira_unlinked_url') return 'Mentioned Jira URL';
    if (resourceSubtype === 'confluence_blogpost') return 'Confluence Blog Post';
    if (resourceSubtype === 'confluence_whiteboard') return 'Confluence Whiteboard';
    if (resourceSubtype === 'confluence_database') return 'Confluence Database';
    if (resourceSubtype === 'confluence_folder') return 'Confluence Folder';
    if (resourceSubtype === 'confluence_overview') return 'Confluence Overview';
    return 'Unsupported Internal Link';
  }
  return 'Context Item';
}

export function formatResourceForDisplay(item) {
  const statusDisplay = getItemStatusDisplay(item.status);
  const isProtectedType =
    item.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE ||
    item.resourceType === RESOURCE_TYPE.JIRA_ISSUE;

  // Fail closed (F-5): protected items default to redacted unless explicitly redacted === false
  // and status is not UNVERIFIABLE_VIEWER_RESTRICTED.
  const isRedacted =
    item.redacted === true ||
    item.status === ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED ||
    (isProtectedType && item.redacted !== false);

  const title = isRedacted
    ? item.resourceType === RESOURCE_TYPE.JIRA_ISSUE
      ? REDACTED_LABELS.JIRA_ISSUE
      : item.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE
        ? REDACTED_LABELS.CONFLUENCE_PAGE
        : REDACTED_LABELS.DEFAULT
    : typeof item.displayTitle === 'string' && item.displayTitle.trim()
      ? item.displayTitle.trim()
      : formatResourceTypeLabel(item.resourceType, item.resourceSubtype);

  const linkPermittedType =
    item.resourceType !== RESOURCE_TYPE.EXTERNAL && item.resourceType !== RESOURCE_TYPE.MALFORMED;
  const safeHref =
    !isRedacted && linkPermittedType ? sanitizeSafeHttpsHref(item.canonicalUrl) : null;

const REDACTED_RESTRICTED_GUIDANCE =
  'Ask the resource owner or an authorized administrator to review access. Re-verify after access is granted.';

  const guidance =
    item.status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED && (isRedacted || !safeHref)
      ? REDACTED_RESTRICTED_GUIDANCE
      : !isRedacted && item.suggestedContact?.guidanceText
        ? item.suggestedContact.guidanceText
        : statusDisplay.remediationHint;

  return {
    title,
    typeLabel: formatResourceTypeLabel(item.resourceType, item.resourceSubtype),
    safeHref,
    isRedacted,
    statusDisplay,
    guidance,
    suggestedContact: !isRedacted ? item.suggestedContact || null : null
  };
}

export function buildDiscoveryNotices(data) {
  if (!data || typeof data !== 'object') return [];
  const notices = [];
  const cov = data.coverage || {};

  if (data.confluenceConnected === false) {
    notices.push({
      key: 'confluence_disconnected',
      appearance: 'warning',
      title: 'Confluence is not connected',
      message:
        'Jira issue checks ran normally, but Confluence page verification requires connecting Confluence to this app installation.'
    });
  }

  if (cov.remoteLinksFetched === false) {
    notices.push({
      key: 'remote_links_failed',
      appearance: 'warning',
      title: 'Remote links could not be loaded',
      message:
        'Jira remote links failed to load during this check, so discovery is partial. Click Re-verify to retry.'
    });
  }

  if (cov.commentsTruncated === true) {
    const countPart =
      cov.omittedCommentsCount > 0
        ? ` (${cov.omittedCommentsCount} older comments omitted)`
        : '';
    notices.push({
      key: 'comments_truncated',
      appearance: 'warning',
      title: 'Comment scan reached limit',
      message: `Discovery checks up to ${BUDGETS.MAX_COMMENTS} latest visible comments${countPart}. Older comments were not scanned.`
    });
  }

  if (cov.truncatedLinks === true) {
    const countPart =
      cov.omittedLinksCount > 0 ? ` (${cov.omittedLinksCount} additional links omitted)` : '';
    notices.push({
      key: 'links_truncated',
      appearance: 'warning',
      title: 'Linked resource limit reached',
      message: `Discovery is bounded to ${BUDGETS.MAX_CONFLUENCE_PAGES} Confluence pages, ${BUDGETS.MAX_LINKED_JIRA_ISSUES} linked Jira issues, and ${BUDGETS.MAX_OTHER_INTERNAL} other internal links${countPart}.`
    });
  }

  if (cov.adfTruncated === true) {
    notices.push({
      key: 'adf_truncated',
      appearance: 'warning',
      title: 'Deeply nested content truncated',
      message:
        'Issue description or comments exceeded the maximum nesting depth (64 levels), so discovery is partial.'
    });
  }

  if (!data.viewerIsAssignee && Number(cov.restrictedOnlyLinksCount || 0) > 0) {
    notices.push({
      key: 'restricted_only_comments',
      appearance: 'warning',
      title: 'Restricted comment visibility limit',
      message: `${cov.restrictedOnlyLinksCount} linked item(s) appeared only in visibility-restricted Jira comments. Assignee visibility of those comments cannot be verified automatically.`
    });
  } else if (cov.restrictedCommentsObserved === true) {
    notices.push({
      key: 'viewer_visible_discovery',
      appearance: 'information',
      title: 'Viewer-scoped comment discovery',
      message:
        'Discovery inspects only Jira comments visible to you. Links shared in other restricted comments are outside this viewer scope.'
    });
  }

  if (cov.deadlineReached === true) {
    notices.push({
      key: 'deadline_reached',
      appearance: 'warning',
      title: 'Verification limit reached',
      message:
        'Verification hit the 18-second time or 55-request call limit and returned partial results. Click Re-verify to check again.'
    });
  }

  return notices;
}

export function formatCheckedAt(isoString) {
  if (typeof isoString !== 'string' || !isoString.trim()) return 'Not checked yet';
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return 'Unknown';
  return parsed.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

/**
 * Prevents overlapping resolver invocations and enforces the 3-second cooldown
 * after each completed check (AC-12).
 */
export function createReverifyGuard({
  cooldownMs = BUDGETS.REVERIFY_COOLDOWN_MS,
  nowFn = () => Date.now()
} = {}) {
  let inFlight = false;
  let cooldownUntil = 0;

  function remainingCooldownMs() {
    if (inFlight) return cooldownMs;
    return Math.max(0, cooldownUntil - nowFn());
  }

  function canStart() {
    return !inFlight && nowFn() >= cooldownUntil;
  }

  function tryStart({ bypassCooldown = false } = {}) {
    if (inFlight) return false;
    if (!bypassCooldown && nowFn() < cooldownUntil) return false;
    inFlight = true;
    return true;
  }

  function finish() {
    inFlight = false;
    cooldownUntil = nowFn() + cooldownMs;
  }

  function isInFlight() {
    return inFlight;
  }

  return {
    canStart,
    tryStart,
    finish,
    isInFlight,
    remainingCooldownMs
  };
}

const REQUEST_STATUS_DISPLAY_MAP = Object.freeze({
  [REQUEST_STATUS.OPEN]: Object.freeze({
    label: 'Open Request',
    appearance: 'inprogress'
  }),
  [REQUEST_STATUS.REVERIFIED_RESOLVED]: Object.freeze({
    label: 'Verified Resolved',
    appearance: 'success'
  }),
  [REQUEST_STATUS.SUPERSEDED]: Object.freeze({
    label: 'Superseded',
    appearance: 'default'
  }),
  [REQUEST_STATUS.CANCELLED]: Object.freeze({
    label: 'Cancelled',
    appearance: 'default'
  })
});

const COMMENT_STATE_DISPLAY_MAP = Object.freeze({
  [COMMENT_STATE.NOT_REQUESTED]: Object.freeze({
    label: 'Not requested',
    appearance: 'default',
    detail: 'No Jira comment was requested for this handoff record.'
  }),
  [COMMENT_STATE.PENDING_POST]: Object.freeze({
    label: 'Confirmation pending',
    appearance: 'moved',
    detail:
      'Jira comment confirmation is pending. Check the issue comments manually before retrying.'
  }),
  [COMMENT_STATE.POSTED]: Object.freeze({
    label: 'Neutral comment posted',
    appearance: 'inprogress',
    detail:
      'Audience-safe reference comment posted to Jira (visible to all issue viewers).'
  }),
  [COMMENT_STATE.SKIPPED_NO_PERMISSION]: Object.freeze({
    label: 'Skipped (no permission)',
    appearance: 'moved',
    detail: 'Request saved, but Jira comment was skipped because you lack comment permission.'
  }),
  [COMMENT_STATE.FAILED_DEFINITE]: Object.freeze({
    label: 'Comment failed',
    appearance: 'removed',
    detail: 'Request saved, but Jira rejected the optional comment.'
  }),
  [COMMENT_STATE.UNCERTAIN_TIMEOUT]: Object.freeze({
    label: 'Timed out (unconfirmed)',
    appearance: 'moved',
    detail:
      'Request saved, but Jira comment confirmation timed out. Check issue comments before taking further action (not auto-retried).'
  })
});

const NOTIFICATION_UNVERIFIED_LABEL =
  'Unverified (Jira does not confirm notification delivery)';

export function getRequestStatusDisplay(status) {
  if (typeof status === 'string' && Object.hasOwn(REQUEST_STATUS_DISPLAY_MAP, status)) {
    return REQUEST_STATUS_DISPLAY_MAP[status];
  }
  return {
    label: 'Tracked',
    appearance: 'default'
  };
}

export function getCommentStateDisplay(commentState) {
  if (typeof commentState === 'string' && Object.hasOwn(COMMENT_STATE_DISPLAY_MAP, commentState)) {
    return COMMENT_STATE_DISPLAY_MAP[commentState];
  }
  return {
    label: 'Unknown',
    appearance: 'default',
    detail: 'Check issue comments directly for current comment status.'
  };
}

export function formatAccessRequestForDisplay(req) {
  const isRedacted = req?.redacted !== false && req?.resourceType !== RESOURCE_TYPE.PRIMARY_JIRA_ISSUE;
  const fallbackTitle =
    req?.resourceType === RESOURCE_TYPE.JIRA_ISSUE
      ? REDACTED_LABELS.JIRA_ISSUE
      : req?.resourceType === RESOURCE_TYPE.PRIMARY_JIRA_ISSUE
        ? REDACTED_LABELS.PRIMARY_JIRA_ISSUE
        : REDACTED_LABELS.CONFLUENCE_PAGE;

  const title = isRedacted
    ? fallbackTitle
    : typeof req?.displayTitle === 'string' && req.displayTitle.trim()
      ? req.displayTitle.trim()
      : fallbackTitle;

  const typeLabel =
    (typeof req?.resourceType === 'string' &&
      Object.hasOwn(RESOURCE_TYPE_LABELS, req.resourceType) &&
      RESOURCE_TYPE_LABELS[req.resourceType]) ||
    'Linked Context';

  const statusDisplay = getRequestStatusDisplay(req?.status);
  const commentDisplay = getCommentStateDisplay(req?.commentState);

  const verificationLabel =
    req?.status === REQUEST_STATUS.REVERIFIED_RESOLVED
      ? `Verified accessible (${formatCheckedAt(req?.resolvedAt || req?.updatedAt)})`
      : req?.status === REQUEST_STATUS.OPEN
        ? 'Pending manual grant in Atlassian + Re-verify'
        : req?.status === REQUEST_STATUS.CANCELLED
          ? 'Cancelled'
          : 'Superseded';

  const verificationStatus =
    req?.status === REQUEST_STATUS.REVERIFIED_RESOLVED
      ? { label: 'Verified accessible', appearance: 'success' }
      : req?.status === REQUEST_STATUS.OPEN
        ? { label: 'Pending', appearance: 'moved' }
        : req?.status === REQUEST_STATUS.CANCELLED
          ? { label: 'Cancelled', appearance: 'default' }
          : { label: 'Superseded', appearance: 'default' };

  const verificationHint =
    req?.status === REQUEST_STATUS.REVERIFIED_RESOLVED
      ? formatCheckedAt(req?.resolvedAt || req?.updatedAt)
      : req?.status === REQUEST_STATUS.OPEN
        ? 'Manual grant in Atlassian + Re-verify required'
        : null;

  const absenceNotice =
    req?.status === REQUEST_STATUS.OPEN && req?.linkNotInViewerDiscovery === true
      ? 'Not visible in your current discovered context (the link may have been removed or may reside in a restricted Jira comment or issue link outside your view). Kept open conservatively — cancel manually if no longer needed.'
      : null;

  return {
    requestId: String(req?.requestId || ''),
    version: Number(req?.version) || 1,
    title,
    typeLabel,
    isRedacted,
    statusDisplay,
    commentDisplay,
    requestSavedStatus: { label: 'Saved', appearance: 'default' },
    notificationStatus: { label: 'Unverified', appearance: 'default' },
    verificationStatus,
    verificationHint,
    persistedLabel: 'Saved in ContextGate',
    notificationLabel: NOTIFICATION_UNVERIFIED_LABEL,
    verificationLabel,
    absenceNotice,
    updatedAtLabel: formatCheckedAt(req?.updatedAt),
    canCancel: req?.canCancel === true && req?.status === REQUEST_STATUS.OPEN
  };
}

export function buildRequestReconciliationNotice(requestReconciliation) {
  if (!requestReconciliation || typeof requestReconciliation !== 'object') return null;
  if (requestReconciliation.complete !== false) return null;

  const parts = [];
  const count = Number(requestReconciliation.scannedCount) || 0;
  if (
    requestReconciliation.truncated === true &&
    !(requestReconciliation.budgetLimited === true && count === 0)
  ) {
    parts.push(
      count > 0
        ? `Request history reached the display limit (partial view: ${count} visible record(s) shown); older saved requests may not be shown.`
        : 'Request history reached the display limit (partial view); older saved requests may not be shown.'
    );
  }
  if (requestReconciliation.budgetLimited === true) {
    const skipped = Number(requestReconciliation.skippedReconciliationCount) || 0;
    parts.push(
      skipped > 0
        ? `Check limit deferred ${skipped} pending request status update(s).`
        : 'Check limit interrupted full request status refresh.'
    );
  }
  if (parts.length === 0) {
    parts.push('Saved request coverage for this check is partial.');
  }

  return {
    appearance: 'warning',
    title: 'Partial request tracking coverage',
    message: `${parts.join(' ')} Click Re-verify to refresh or review open requests in the Project Hub.`
  };
}

export function parseMutationResponse(raw, actionKind = 'create') {
  if (!raw || typeof raw !== 'object') {
    return {
      kind: 'ERROR',
      appearance: 'error',
      title: actionKind === 'cancel' ? 'Unable to cancel request' : 'Unable to submit access request',
      message: 'ContextGate received an empty response. Click Re-verify and try again.',
      shouldRefresh: false
    };
  }

  if (raw.ok === false) {
    const errObj = raw.error && typeof raw.error === 'object' ? raw.error : {};
    const status = Number(errObj.httpStatus) || 500;
    const message =
      typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : 'Request could not be completed.';

    if (status === 409) {
      return {
        kind: 'ERROR',
        appearance: 'warning',
        title: 'Context changed — refreshing panel',
        message,
        code: String(errObj.code || ERROR_CODE.STATE_CONFLICT),
        shouldRefresh: true
      };
    }

    return {
      kind: 'ERROR',
      appearance: 'error',
      title: status === 403 ? 'Action not permitted' : 'Request failed',
      message,
      code: String(errObj.code || ERROR_CODE.INTERNAL_ERROR),
      shouldRefresh: false
    };
  }

  if (actionKind === 'cancel') {
    if (raw.cancelled === true && raw.request?.requestId) {
      return {
        kind: 'OK',
        appearance: 'information',
        title: 'Access request cancelled',
        message: `Tracked request ${raw.request.requestId} was cancelled.`,
        shouldRefresh: true
      };
    }
    return {
      kind: 'ERROR',
      appearance: 'error',
      title: 'Unexpected cancellation response',
      message: 'Could not confirm request cancellation. Click Re-verify to check status.',
      shouldRefresh: true
    };
  }

  if (raw.duplicate === true && raw.request?.requestId) {
    return {
      kind: 'OK',
      appearance: 'information',
      title: 'Open request already exists',
      message: `Duplicate request prevented. Tracking existing open request (Ref: ${raw.request.requestId}).`,
      shouldRefresh: true
    };
  }

  if (raw.created === true && raw.request?.requestId) {
    const refId = raw.request.requestId;
    const cs = raw.commentState || raw.request.commentState;
    if (cs === COMMENT_STATE.UNCERTAIN_TIMEOUT || cs === COMMENT_STATE.PENDING_POST) {
      return {
        kind: 'OK',
        appearance: 'warning',
        title: 'Request saved — Jira comment confirmation timed out',
        message: `Access request saved (Ref: ${refId}), but Jira comment confirmation timed out. Check the issue comments before taking further action (not auto-retried).`,
        shouldRefresh: true
      };
    }
    if (cs === COMMENT_STATE.SKIPPED_NO_PERMISSION) {
      return {
        kind: 'OK',
        appearance: 'information',
        title: 'Access request saved (comment skipped)',
        message: `Access request saved (Ref: ${refId}). Optional Jira comment was skipped because you lack Jira comment permission. Grant access natively in Atlassian, then Re-verify.`,
        shouldRefresh: true
      };
    }
    if (cs === COMMENT_STATE.FAILED_DEFINITE) {
      return {
        kind: 'OK',
        appearance: 'warning',
        title: 'Access request saved (comment not posted)',
        message: `Access request saved (Ref: ${refId}), but the optional Jira comment could not be posted. Grant access natively in Atlassian, then Re-verify.`,
        shouldRefresh: true
      };
    }
    if (cs === COMMENT_STATE.POSTED) {
      return {
        kind: 'OK',
        appearance: 'success',
        title: 'Access request tracked and neutral comment posted',
        message: `Access request saved (Ref: ${refId}) and an audience-safe Jira comment was posted. Note: Jira notification delivery is not guaranteed. After access is granted natively in Atlassian, click Re-verify.`,
        shouldRefresh: true
      };
    }
    return {
      kind: 'OK',
      appearance: 'success',
      title: 'Access request tracked',
      message: `Access request saved (Ref: ${refId}). Grant access natively in Atlassian, then click Re-verify to confirm resolution.`,
      shouldRefresh: true
    };
  }

  return {
    kind: 'ERROR',
    appearance: 'error',
    title: 'Unexpected request response',
    message: 'Could not confirm access request status. Click Re-verify to refresh.',
    shouldRefresh: true
  };
}
