import crypto from 'node:crypto';
import {
  ITEM_VERIFICATION_STATUS,
  RESOURCE_TYPE,
  VERIFICATION_SOURCE
} from '../contracts/constants.js';

function shortHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}

const STRICT_NUMERIC_ID_REGEX = /^[1-9]\d{0,18}$/;
const JIRA_ISSUE_KEY_REGEX = /^[A-Z][A-Z0-9_]{0,15}-[1-9]\d{0,9}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;
const STRICT_HTTPS_AUTHORITY_REGEX = /^https:\/\/[^/?#@\\]+(?:[/?#]|$)/i;
const PATH_TRAVERSAL_REGEX = /(?:^|\/)\.\.(?:\/|$)|%2e%2e|\.%2e|%2e\.|%2f|%5c|%00/i;
const RAW_VIEWPAGE_PAGEID_REGEX = /(?:^|[?&])pageId=([^&#]*)/g;

function makeMalformed(reasonKey, rawUrl = null) {
  return {
    resourceType: RESOURCE_TYPE.MALFORMED,
    resourceSubtype: null,
    resourceId: null,
    jiraIssueKey: null,
    status: ITEM_VERIFICATION_STATUS.MALFORMED_URL,
    verificationSource: VERIFICATION_SOURCE.PARSER_STATIC,
    reasonKey,
    canonicalUrl: null,
    displayTitle: 'Malformed Link',
    dedupeKey: `malformed|${reasonKey}|${shortHash(typeof rawUrl === 'string' ? rawUrl : 'missing')}`
  };
}

function makeExternal(parsed) {
  const safeHost = parsed.hostname.toLowerCase();
  const safePath = parsed.pathname || '/';
  return {
    resourceType: RESOURCE_TYPE.EXTERNAL,
    resourceSubtype: null,
    resourceId: null,
    jiraIssueKey: null,
    status: ITEM_VERIFICATION_STATUS.EXTERNAL_HOST,
    verificationSource: VERIFICATION_SOURCE.PARSER_STATIC,
    reasonKey: 'external_host',
    canonicalUrl: null,
    displayTitle: `External Link (${safeHost})`,
    dedupeKey: `external|${safeHost}${safePath}`
  };
}

/**
 * Unverified/unsupported Confluence or non-Jira same-site paths omit canonicalUrl
 * to avoid propagating title slugs or personal-space accountIds into DTOs (F-M4).
 */
function makeUnsupported(subtype, parsed, displayTitle, embeddedNumericId = null) {
  const safeHost = parsed.hostname.toLowerCase();
  const safePath = parsed.pathname || '/';
  return {
    resourceType: RESOURCE_TYPE.UNSUPPORTED_INTERNAL,
    resourceSubtype: subtype,
    resourceId: null,
    jiraIssueKey: null,
    embeddedNumericId,
    status: ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE,
    verificationSource: VERIFICATION_SOURCE.PARSER_STATIC,
    reasonKey: subtype,
    canonicalUrl: null,
    displayTitle,
    dedupeKey: `unsupported|${subtype}|${shortHash(`${safeHost}${safePath}`)}`
  };
}

function extractGlobalPageId(globalId) {
  if (typeof globalId !== 'string' || !globalId.trim()) {
    return { present: false, valid: false, value: null };
  }

  // Inspect both raw and URI-decoded forms to prevent %70ageId / multi-param / delimiter bypasses
  const forms = [globalId];
  try {
    const decoded = decodeURIComponent(globalId);
    if (decoded !== globalId) forms.push(decoded);
  } catch {
    return { present: true, valid: false, value: null };
  }

  const foundValues = [];
  for (const form of forms) {
    const matches = form.matchAll(/(?:^|[?&#;\s])pageId=([^&#;\s]*)/gi);
    for (const m of matches) {
      foundValues.push(m[1]);
    }
  }

  if (foundValues.length === 0) {
    return { present: false, valid: false, value: null };
  }

  const unique = new Set(foundValues);
  if (unique.size !== 1) {
    return { present: true, valid: false, value: null };
  }

  const val = foundValues[0];
  if (!STRICT_NUMERIC_ID_REGEX.test(val)) {
    return { present: true, valid: false, value: null };
  }

  return { present: true, valid: true, value: val };
}

function hasConflictingPageIdParam(parsed, expectedId) {
  const params = parsed.searchParams.getAll('pageId');
  if (params.length === 0) return false;
  for (const p of params) {
    if (!STRICT_NUMERIC_ID_REGEX.test(p) || p !== expectedId) {
      return true;
    }
  }
  return false;
}

export function classifyUrlReference(rawUrl, currentSiteHost) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return makeMalformed('missing_url', rawUrl);
  }

  // Check raw control characters BEFORE trimming so leading/trailing \r, \n, \t are rejected
  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    return makeMalformed('control_chars_in_url', rawUrl);
  }

  if (rawUrl.includes('\\')) {
    return makeMalformed('backslash_in_url', rawUrl);
  }

  const trimmed = rawUrl.trim();

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return makeMalformed('invalid_url_syntax', trimmed);
  }

  if (parsed.protocol !== 'https:') {
    return makeMalformed('non_https_url', trimmed);
  }

  if (parsed.username || parsed.password) {
    return makeMalformed('url_credentials_forbidden', trimmed);
  }

  // Reject empty userinfo (https://@host, https://:@host) and empty authority (https:///wiki/...)
  if (!STRICT_HTTPS_AUTHORITY_REGEX.test(trimmed)) {
    return makeMalformed('malformed_url_authority', trimmed);
  }

  if (parsed.port && parsed.port !== '443') {
    return makeMalformed('non_default_port', trimmed);
  }

  if (!parsed.hostname) {
    return makeMalformed('missing_hostname', trimmed);
  }

  const normalizedSiteHost =
    typeof currentSiteHost === 'string' ? currentSiteHost.trim().toLowerCase() : '';
  if (!normalizedSiteHost) {
    return makeMalformed('missing_site_host', trimmed);
  }

  const urlHost = parsed.hostname.toLowerCase();
  if (urlHost !== normalizedSiteHost) {
    return makeExternal(parsed);
  }

  // Check traversal on raw path segment (excluding query/fragment so benign %2F query params pass)
  const rawBeforeQuery = trimmed.split(/[?#]/, 1)[0];
  if (PATH_TRAVERSAL_REGEX.test(rawBeforeQuery) || PATH_TRAVERSAL_REGEX.test(parsed.pathname)) {
    return makeMalformed('malformed_path_traversal', trimmed);
  }

  const pathname = parsed.pathname || '/';

  // Confluence namespace: /wiki or /wiki/*
  if (pathname === '/wiki' || pathname.startsWith('/wiki/')) {
    // 1. Exact legacy viewpage.action with strict unencoded pageId query param
    if (pathname === '/wiki/pages/viewpage.action') {
      const rawQuery = parsed.search ? parsed.search.slice(1) : '';
      const rawMatches = [...rawQuery.matchAll(RAW_VIEWPAGE_PAGEID_REGEX)];
      const pageIds = parsed.searchParams.getAll('pageId');

      if (pageIds.length === 0 || rawMatches.length !== pageIds.length) {
        return makeMalformed('malformed_page_id', trimmed);
      }

      const uniqueRaw = new Set(rawMatches.map((m) => m[1]));
      if (uniqueRaw.size !== 1) {
        return makeMalformed('malformed_page_id', trimmed);
      }

      const id = rawMatches[0][1];
      if (!STRICT_NUMERIC_ID_REGEX.test(id)) {
        return makeMalformed('malformed_page_id', trimmed);
      }

      return {
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceSubtype: null,
        resourceId: id,
        jiraIssueKey: null,
        status: null,
        verificationSource: null,
        reasonKey: null,
        canonicalUrl: `https://${urlHost}/wiki/pages/viewpage.action?pageId=${id}`,
        displayTitle: `Confluence Page ${id}`,
        dedupeKey: `confluence_page|${id}`
      };
    }

    // 2. Confluence shortlink: /wiki/x/<token>
    const shortMatch = pathname.match(/^\/wiki\/x\/([A-Za-z0-9_-]{1,64})\/?$/);
    if (shortMatch) {
      const canonical = `https://${urlHost}/wiki/x/${shortMatch[1]}`;
      return {
        resourceType: RESOURCE_TYPE.CONFLUENCE_SHORTLINK,
        resourceSubtype: null,
        resourceId: null,
        jiraIssueKey: null,
        status: ITEM_VERIFICATION_STATUS.UNRESOLVED_SHORTLINK,
        verificationSource: VERIFICATION_SOURCE.PARSER_STATIC,
        reasonKey: 'confluence_shortlink',
        canonicalUrl: canonical,
        displayTitle: 'Confluence Shortlink (Manual Check Required)',
        dedupeKey: `shortlink|${canonical}`
      };
    }

    // 3. Confluence space pages: /wiki/spaces/<K>/pages/<ID>(/.*)? and /edit-v2/<ID>(/.*)?
    const pagesMatch = pathname.match(/^\/wiki\/spaces\/([^/]+)\/pages(?:\/(.*))?$/);
    if (pagesMatch) {
      const spaceKey = pagesMatch[1];
      const remainder = pagesMatch[2];
      if (remainder === undefined || remainder === '') {
        return makeUnsupported('confluence_overview', parsed, 'Confluence Space Pages Index');
      }
      const segments = remainder.split('/');
      const isEditV2 = segments[0] === 'edit-v2';
      const idSeg = isEditV2 ? segments[1] || '' : segments[0];

      if (!STRICT_NUMERIC_ID_REGEX.test(idSeg)) {
        return makeMalformed('malformed_page_id', trimmed);
      }

      if (hasConflictingPageIdParam(parsed, idSeg)) {
        return makeMalformed('remotelink_id_conflict', trimmed);
      }

      return {
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceSubtype: null,
        resourceId: idSeg,
        jiraIssueKey: null,
        status: null,
        verificationSource: null,
        reasonKey: null,
        canonicalUrl: `https://${urlHost}/wiki/spaces/${spaceKey}/pages/${idSeg}`,
        displayTitle: `Confluence Page ${idSeg}`,
        dedupeKey: `confluence_page|${idSeg}`
      };
    }

    // 4. Unsupported Confluence resource types
    const blogMatch = pathname.match(
      /^\/wiki\/spaces\/[^/]+\/blog(?:\/\d{4}\/\d{2}\/\d{2}\/(\d+))?(?:\/.*)?$/
    );
    if (blogMatch) {
      return makeUnsupported(
        'confluence_blogpost',
        parsed,
        'Confluence Blog Post (Unsupported in MVP)',
        blogMatch[1] || null
      );
    }

    if (/^\/wiki\/spaces\/[^/]+\/whiteboard(?:\/.*)?$/.test(pathname)) {
      return makeUnsupported(
        'confluence_whiteboard',
        parsed,
        'Confluence Whiteboard (Unsupported in MVP)'
      );
    }

    if (/^\/wiki\/spaces\/[^/]+\/database(?:\/.*)?$/.test(pathname)) {
      return makeUnsupported(
        'confluence_database',
        parsed,
        'Confluence Database (Unsupported in MVP)'
      );
    }

    if (/^\/wiki\/spaces\/[^/]+\/folder(?:\/.*)?$/.test(pathname)) {
      return makeUnsupported('confluence_folder', parsed, 'Confluence Folder (Unsupported in MVP)');
    }

    if (/^\/wiki\/spaces\/[^/]+\/overview\/?$/.test(pathname)) {
      return makeUnsupported(
        'confluence_overview',
        parsed,
        'Confluence Space Overview (Unsupported in MVP)'
      );
    }

    return makeUnsupported('confluence_other', parsed, 'Confluence Link (Unsupported Resource Type)');
  }

  // Non-Confluence same-site URLs (NEVER inspect pageId query parameter here!)
  const browseMatch = pathname.match(/^\/browse\/([A-Z][A-Z0-9_]{0,15}-[1-9]\d{0,9})\/?$/i);
  if (browseMatch) {
    const issueKey = browseMatch[1].toUpperCase();
    return {
      resourceType: RESOURCE_TYPE.UNSUPPORTED_INTERNAL,
      resourceSubtype: 'jira_unlinked_url',
      resourceId: null,
      jiraIssueKey: issueKey,
      status: ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE,
      verificationSource: VERIFICATION_SOURCE.PARSER_STATIC,
      reasonKey: 'jira_unlinked_url',
      canonicalUrl: `https://${urlHost}/browse/${issueKey}`,
      displayTitle: `Mentioned Jira Issue (${issueKey})`,
      dedupeKey: `jira_url|${issueKey}`
    };
  }

  const selectedIssues = parsed.searchParams.getAll('selectedIssue');
  if (selectedIssues.length > 0) {
    const normalizedKeys = new Set();
    for (const rawKey of selectedIssues) {
      if (!JIRA_ISSUE_KEY_REGEX.test(rawKey)) {
        return makeMalformed('malformed_jira_url', trimmed);
      }
      normalizedKeys.add(rawKey.toUpperCase());
    }
    if (normalizedKeys.size > 1) {
      return makeMalformed('malformed_jira_url', trimmed);
    }
    const issueKey = [...normalizedKeys][0];
    return {
      resourceType: RESOURCE_TYPE.UNSUPPORTED_INTERNAL,
      resourceSubtype: 'jira_unlinked_url',
      resourceId: null,
      jiraIssueKey: issueKey,
      status: ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE,
      verificationSource: VERIFICATION_SOURCE.PARSER_STATIC,
      reasonKey: 'jira_unlinked_url',
      canonicalUrl: `https://${urlHost}/browse/${issueKey}`,
      displayTitle: `Mentioned Jira Issue (${issueKey})`,
      dedupeKey: `jira_url|${issueKey}`
    };
  }

  return makeUnsupported('same_site_other', parsed, 'Same-Site Link (Unsupported Resource Type)');
}

/**
 * Validates Jira Remote Link object.url FIRST before inspecting globalId.
 * - Missing URL with globalId fails closed (cannot verify same-site host).
 * - External-host URL ignores globalId completely.
 * - Conflicting globalId pageId vs URL content ID returns MALFORMED_URL (remotelink_id_conflict).
 */
export function classifyRemoteLinkReference({ url, globalId, currentSiteHost }) {
  if (typeof url !== 'string' || !url.trim()) {
    return makeMalformed('missing_url_unverified_host', url);
  }

  const urlResult = classifyUrlReference(url, currentSiteHost);

  if (urlResult.status === ITEM_VERIFICATION_STATUS.EXTERNAL_HOST) {
    return urlResult;
  }

  if (urlResult.status === ITEM_VERIFICATION_STATUS.MALFORMED_URL) {
    return urlResult;
  }

  const gid = extractGlobalPageId(globalId);
  if (!gid.present) {
    return urlResult;
  }

  if (!gid.valid) {
    return makeMalformed('malformed_global_id', url);
  }

  if (urlResult.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE) {
    if (urlResult.resourceId !== gid.value) {
      return makeMalformed('remotelink_id_conflict', url);
    }
    return urlResult;
  }

  // Allow blogpost remote links whose own embedded numeric ID matches globalId,
  // while flagging any mismatched or non-matching non-page URL carrying a pageId as conflict.
  if (
    urlResult.resourceSubtype === 'confluence_blogpost' &&
    urlResult.embeddedNumericId &&
    urlResult.embeddedNumericId === gid.value
  ) {
    return urlResult;
  }

  return makeMalformed('remotelink_id_conflict', url);
}
