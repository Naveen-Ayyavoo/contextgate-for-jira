import {
  CLEANUP_SCOPE,
  ERROR_CODE,
  PRODUCT_BRAND
} from '../contracts/constants.js';
import {
  formatCheckedAt,
  getCommentStateDisplay,
  getRequestStatusDisplay
} from './issuePanelModel.js';

const SAFE_JIRA_ISSUE_KEY_REGEX = /^[A-Z][A-Z0-9_]{0,30}-[1-9]\d{0,10}$/i;
const STRICT_HTTPS_AUTHORITY_REGEX = /^https:\/\/[^/?#@\\]+(?:[/?#]|$)/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

export function buildSafeIssueBrowseUrl(siteBaseUrl, issueKey) {
  if (typeof siteBaseUrl !== 'string' || typeof issueKey !== 'string') return null;
  if (CONTROL_CHAR_REGEX.test(siteBaseUrl) || CONTROL_CHAR_REGEX.test(issueKey)) return null;
  if (siteBaseUrl.includes('\\')) return null;

  const trimmedBase = siteBaseUrl.trim();
  if (!STRICT_HTTPS_AUTHORITY_REGEX.test(trimmedBase)) return null;

  const cleanKey = issueKey.trim();
  if (!SAFE_JIRA_ISSUE_KEY_REGEX.test(cleanKey)) return null;

  try {
    const parsed = new URL(trimmedBase);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    if (!parsed.hostname) return null;
    return `https://${parsed.hostname.toLowerCase()}/browse/${encodeURIComponent(cleanKey)}`;
  } catch {
    return null;
  }
}

export function parseProjectHubResponse(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      kind: 'ERROR',
      title: `Unable to load ${PRODUCT_BRAND.NAME} Project Hub`,
      message: 'ContextGate received an empty response. Click Refresh to try again.'
    };
  }

  if (raw.ok === false) {
    const err = raw.error && typeof raw.error === 'object' ? raw.error : {};
    const status = Number(err.httpStatus) || 500;
    const msg =
      typeof err.message === 'string' && err.message.trim()
        ? err.message.trim()
        : `Unable to load ${PRODUCT_BRAND.NAME} Project Hub.`;
    return {
      kind: 'ERROR',
      httpStatus: status,
      code: String(err.code || ERROR_CODE.INTERNAL_ERROR),
      title:
        status === 403
          ? 'Project access required'
          : `Unable to load ${PRODUCT_BRAND.NAME} Project Hub`,
      message: msg
    };
  }

  if (
    typeof raw.isProjectAdmin !== 'boolean' ||
    !Array.isArray(raw.openRequests) ||
    !raw.scanMeta ||
    typeof raw.scanMeta !== 'object'
  ) {
    return {
      kind: 'ERROR',
      title: 'Unexpected Project Hub response',
      message: 'The Project Hub returned an incomplete response. Click Refresh to retry.'
    };
  }

  return {
    kind: 'LOADED',
    data: raw
  };
}

export function parseClearRequestsResponse(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      kind: 'ERROR',
      appearance: 'error',
      title: 'Cleanup failed',
      message: 'ContextGate received an empty response. Refresh and check saved requests.'
    };
  }

  if (raw.ok === false) {
    const err = raw.error && typeof raw.error === 'object' ? raw.error : {};
    const status = Number(err.httpStatus) || 500;
    const msg =
      typeof err.message === 'string' && err.message.trim()
        ? err.message.trim()
        : 'Unable to clear saved ContextGate request history.';
    return {
      kind: 'ERROR',
      appearance: 'error',
      title: status === 403 ? 'Project Administrator permission required' : 'Cleanup failed',
      message: msg
    };
  }

  if (raw.cleanupScope !== CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED) {
    return {
      kind: 'ERROR',
      appearance: 'error',
      title: 'Unexpected cleanup response',
      message: 'Could not confirm cleanup scope. Click Refresh to inspect current records.'
    };
  }

  const deleted = Number(raw.deletedCount) || 0;
  const migrated = Number(raw.migratedMovedCount) || 0;
  const conflicts = Number(raw.conflictCount) || 0;
  const verificationFailed = raw.verificationFailed === true;

  const details = [`Deleted ${deleted} saved ContextGate record(s) confirmed in this project.`];
  if (migrated > 0) {
    details.push(`Migrated ${migrated} moved-issue record(s) safely to their current project.`);
  }
  if (conflicts > 0) {
    details.push(`${conflicts} record(s) changed concurrently and were preserved.`);
  }
  if (verificationFailed) {
    details.push(
      'Some issue ownership checks could not be verified due to a live Jira error or timeout; affected records were preserved safely.'
    );
  }
  if (raw.budgetLimited === true) {
    details.push(
      'Check limit was reached before this batch finished — run cleanup again to retry remaining records.'
    );
  } else if (raw.hasMore === true && Boolean(raw.nextCursor)) {
    details.push('Additional records remain — run cleanup again to process the next batch.');
  }
  details.push(
    'Records for issues outside your current Jira visibility or whose live ownership could not be verified are preserved unchanged. Jira comments were preserved (saved request history only).'
  );

  return {
    kind: 'OK',
    appearance: verificationFailed || conflicts > 0 || raw.budgetLimited ? 'warning' : 'success',
    title: 'Saved request history cleanup completed',
    message: details.join(' '),
    hasMore: Boolean(raw.hasMore),
    nextCursor: raw.nextCursor || null
  };
}

export function buildProjectHubNotices(data) {
  if (!data || typeof data !== 'object') return [];
  const notices = [];
  const meta = data.scanMeta || {};

  if (meta.revalidationFailed === true) {
    notices.push({
      key: 'revalidation_failed',
      appearance: 'error',
      title: 'Live issue authorization check failed',
      message:
        'ContextGate could not verify live Jira issue permissions for tracked records in this batch, so results were withheld (fail-closed). Click Refresh to retry.'
    });
  }

  if (meta.budgetLimited === true) {
    notices.push({
      key: 'budget_limited',
      appearance: 'warning',
      title: 'Partial page scan (request limit reached)',
      message:
        'Project Hub stopped early to stay within the request limit. Click Refresh to retry.'
    });
  }

  if (data.hasMore === true && Boolean(data.nextCursor)) {
    notices.push({
      key: 'more_pages',
      appearance: 'information',
      title: 'More tracked requests available',
      message:
        'Showing one bounded page of tracked open requests. Use Next Page to inspect additional records.'
    });
  }

  return notices;
}

export function formatHubRequestForDisplay(req, siteBaseUrl) {
  return {
    requestId: String(req?.requestId || ''),
    issueKey: String(req?.issueKey || ''),
    safeIssueHref: buildSafeIssueBrowseUrl(siteBaseUrl, req?.issueKey),
    resourceTypeLabel: String(req?.resourceTypeLabel || 'Linked Context'),
    statusDisplay: getRequestStatusDisplay(req?.status),
    commentDisplay: getCommentStateDisplay(req?.commentState),
    updatedAtLabel: formatCheckedAt(req?.updatedAt),
    createdAtLabel: formatCheckedAt(req?.createdAt)
  };
}
