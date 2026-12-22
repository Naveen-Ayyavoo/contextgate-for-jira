import {
  ITEM_VERIFICATION_STATUS,
  VERIFICATION_SOURCE
} from '../contracts/constants.js';

const SAFE_ERROR_KEY_REGEX = /^[a-z0-9._-]{1,100}$/i;
const STRICT_POSITIVE_ID_REGEX = /^[1-9]\d{0,18}$/;
const CONFLUENCE_NO_USER_REGEX = /no user with id/i;
const CONFLUENCE_CONTENT_NOT_FOUND_REGEX = /content not found/i;
const JIRA_USER_NOT_FOUND_REGEX =
  /\b(?:the specified user does not exist|specified user does not exist|no user with (?:id|account)|user does not exist|cannot find user|accountId\s+\S+\s+does not exist)\b/i;

function extractBodyMessageText(body) {
  if (!body) return '';
  if (typeof body === 'string') return body;
  if (typeof body !== 'object') return '';
  const parts = [];
  if (typeof body.message === 'string') parts.push(body.message);
  if (Array.isArray(body.errorMessages)) {
    for (const msg of body.errorMessages) {
      if (typeof msg === 'string') parts.push(msg);
    }
  }
  if (Array.isArray(body.errors)) {
    for (const err of body.errors) {
      if (typeof err === 'string') parts.push(err);
      else if (typeof err?.message === 'string') parts.push(err.message);
      else if (typeof err?.message?.translation === 'string') parts.push(err.message.translation);
    }
  }
  if (Array.isArray(body.data?.errors)) {
    for (const err of body.data.errors) {
      if (typeof err?.message?.translation === 'string') parts.push(err.message.translation);
      else if (typeof err?.message?.key === 'string') parts.push(err.message.key);
    }
  }
  return parts.join(' ');
}

function extractSanitizedConfluenceErrorKey(body) {
  const candidate = body?.errors?.[0]?.message?.key;
  if (typeof candidate === 'string' && SAFE_ERROR_KEY_REGEX.test(candidate.trim())) {
    return candidate.trim();
  }
  return 'confluence_permission_denied';
}

function mapTransportFailure(errorType, reasonKey) {
  if (errorType === 'DEADLINE_EXCEEDED' || errorType === 'BUDGET_EXCEEDED') {
    return {
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'evaluation_deadline_exceeded'
    };
  }
  if (errorType === 'TIMEOUT') {
    return {
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: reasonKey || 'request_timeout'
    };
  }
  if (errorType === 'CONFLUENCE_NOT_CONNECTED') {
    return {
      status: ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'confluence_not_connected'
    };
  }
  return {
    status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR,
    verificationSource: VERIFICATION_SOURCE.ERROR,
    reasonKey: reasonKey || 'network_error'
  };
}

/**
 * Exhaustive HTTP & schema mapper for Jira POST /rest/api/3/permissions/check (asApp).
 */
export function mapJiraBulkPermissionsResponse({
  status = 0,
  body = null,
  errorType = null,
  reasonKey = null,
  issueIds = []
}) {
  const resultMap = new Map();
  const ids = issueIds.map((id) => String(id));

  function fillAll(mapped) {
    for (const id of ids) {
      resultMap.set(id, { ...mapped });
    }
    return resultMap;
  }

  if (errorType) {
    return fillAll(mapTransportFailure(errorType, reasonKey));
  }

  if (status === 401) {
    return fillAll({
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_AUTH,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'http_401'
    });
  }

  if (status === 403) {
    return fillAll({
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_INSUFFICIENT_AUTHORITY,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'http_403'
    });
  }

  if (status === 404) {
    const text = extractBodyMessageText(body);
    if (JIRA_USER_NOT_FOUND_REGEX.test(text)) {
      return fillAll({
        status: ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND,
        verificationSource: VERIFICATION_SOURCE.JIRA_BULK_PERMISSIONS_AS_APP,
        reasonKey: 'jira_user_not_found'
      });
    }
    return fillAll({
      status: ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'jira_http_404_ambiguous'
    });
  }

  if (status === 429) {
    return fillAll({
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'http_429_rate_limited'
    });
  }

  if (status >= 500 || status !== 200) {
    return fillAll({
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: status >= 500 ? 'http_5xx' : `http_${status || 'unknown'}`
    });
  }

  // Strict schema validation on HTTP 200 (never coerce malformed body or wrong permission entry)
  if (!body || typeof body !== 'object' || !Array.isArray(body.projectPermissions)) {
    return fillAll({
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'malformed_jira_permissions_body'
    });
  }

  const browseEntry = body.projectPermissions.find((p) => p?.permission === 'BROWSE_PROJECTS');

  if (!browseEntry || !Array.isArray(browseEntry.issues)) {
    return fillAll({
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'malformed_jira_permissions_body'
    });
  }

  const allowedSet = new Set();
  for (const rawId of browseEntry.issues) {
    if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0) {
      allowedSet.add(String(rawId));
    } else if (typeof rawId === 'string' && STRICT_POSITIVE_ID_REGEX.test(rawId)) {
      allowedSet.add(rawId);
    } else {
      return fillAll({
        status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE,
        verificationSource: VERIFICATION_SOURCE.ERROR,
        reasonKey: 'malformed_jira_permissions_body'
      });
    }
  }

  for (const id of ids) {
    if (allowedSet.has(id)) {
      resultMap.set(id, {
        status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
        verificationSource: VERIFICATION_SOURCE.JIRA_BULK_PERMISSIONS_AS_APP,
        reasonKey: null
      });
    } else {
      resultMap.set(id, {
        status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
        verificationSource: VERIFICATION_SOURCE.JIRA_BULK_PERMISSIONS_AS_APP,
        reasonKey: 'jira_browse_denied'
      });
    }
  }

  return resultMap;
}

/**
 * Exhaustive HTTP & schema mapper for Confluence viewer gate:
 * asUser() GET /wiki/api/v2/pages/{id}
 */
export function mapConfluenceViewerPageGateResponse({
  status = 0,
  body = null,
  errorType = null,
  reasonKey = null,
  expectedPageId = null
}) {
  if (errorType) {
    const mapped = mapTransportFailure(errorType, reasonKey);
    return {
      authorized: false,
      redacted: true,
      shortCircuitConfluence: mapped.status === ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED,
      ...mapped,
      reasonKey: null,
      pageMeta: null
    };
  }

  if (status === 401) {
    return {
      authorized: false,
      redacted: true,
      shortCircuitConfluence: true,
      status: ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: null,
      pageMeta: null
    };
  }

  if (status === 403 || status === 404) {
    return {
      authorized: false,
      redacted: true,
      shortCircuitConfluence: false,
      status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED,
      verificationSource: VERIFICATION_SOURCE.VIEWER_GATE_REDACTED,
      reasonKey: null,
      pageMeta: null
    };
  }

  if (status === 429) {
    return {
      authorized: false,
      redacted: true,
      shortCircuitConfluence: false,
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: null,
      pageMeta: null
    };
  }

  if (status >= 500 || status !== 200) {
    return {
      authorized: false,
      redacted: true,
      shortCircuitConfluence: false,
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: null,
      pageMeta: null
    };
  }

  if (!body || typeof body !== 'object' || Array.isArray(body) || !body.id) {
    return {
      authorized: false,
      redacted: true,
      shortCircuitConfluence: false,
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: null,
      pageMeta: null
    };
  }

  const returnedId = String(body.id).trim();
  if (expectedPageId !== null && returnedId !== String(expectedPageId).trim()) {
    return {
      authorized: false,
      redacted: true,
      shortCircuitConfluence: false,
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: null,
      pageMeta: null
    };
  }

  return {
    authorized: true,
    redacted: false,
    shortCircuitConfluence: false,
    status: null,
    verificationSource: null,
    reasonKey: null,
    pageMeta: {
      id: returnedId,
      title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : null,
      spaceId: body.spaceId !== undefined && body.spaceId !== null ? String(body.spaceId) : null,
      ownerId: typeof body.ownerId === 'string' && body.ownerId.trim() ? body.ownerId.trim() : null,
      authorId:
        typeof body.authorId === 'string' && body.authorId.trim() ? body.authorId.trim() : null
    }
  };
}

/**
 * Exhaustive HTTP & schema mapper for Confluence POST /wiki/rest/api/content/{id}/permission/check.
 * Preserves ADR-002: explicit 200 OK boolean verdict is NEVER downgraded.
 */
export function mapConfluencePermissionCheckResponse({
  status = 0,
  body = null,
  errorType = null,
  reasonKey = null,
  mode = 'asApp',
  viewerAuthorized = false
}) {
  const successSource =
    mode === 'asUser'
      ? VERIFICATION_SOURCE.CONFLUENCE_PERMISSION_CHECK_AS_USER_SELF
      : VERIFICATION_SOURCE.CONFLUENCE_PERMISSION_CHECK_AS_APP;

  if (errorType) {
    return mapTransportFailure(errorType, reasonKey);
  }

  if (status === 401) {
    return {
      status: ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'confluence_not_connected'
    };
  }

  if (status === 403) {
    if (mode === 'asUser') {
      return {
        status: ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE,
        verificationSource: VERIFICATION_SOURCE.CONFLUENCE_PERMISSION_CHECK_AS_USER_SELF,
        reasonKey: 'confluence_http_403_self'
      };
    }
    return {
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_INSUFFICIENT_AUTHORITY,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'http_403'
    };
  }

  if (status === 404) {
    const text = extractBodyMessageText(body);
    if (CONFLUENCE_NO_USER_REGEX.test(text)) {
      return {
        status: ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND,
        verificationSource: successSource,
        reasonKey: 'confluence_user_not_found'
      };
    }
    if (
      mode === 'asApp' &&
      viewerAuthorized === true &&
      CONFLUENCE_CONTENT_NOT_FOUND_REGEX.test(text)
    ) {
      return {
        status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_APP_RESTRICTED,
        verificationSource: successSource,
        reasonKey: 'confluence_permission_check_404'
      };
    }
    return {
      status: ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE,
      verificationSource: successSource,
      reasonKey: 'confluence_http_404_ambiguous'
    };
  }

  if (status === 429) {
    return {
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'http_429_rate_limited'
    };
  }

  if (status >= 500 || status !== 200) {
    return {
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: status >= 500 ? 'http_5xx' : `http_${status || 'unknown'}`
    };
  }

  // Strict JSON boolean check on HTTP 200
  if (!body || typeof body !== 'object' || typeof body.hasPermission !== 'boolean') {
    return {
      status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE,
      verificationSource: VERIFICATION_SOURCE.ERROR,
      reasonKey: 'malformed_confluence_permission_body'
    };
  }

  if (body.hasPermission === true) {
    return {
      status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
      verificationSource: successSource,
      reasonKey: null
    };
  }

  return {
    status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
    verificationSource: successSource,
    reasonKey: extractSanitizedConfluenceErrorKey(body)
  };
}
