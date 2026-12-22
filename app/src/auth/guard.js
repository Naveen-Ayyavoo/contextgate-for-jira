import { ERROR_CODE } from '../contracts/constants.js';
import { badRequest, forbidden } from '../security/errors.js';

const NUMERIC_ID_REGEX = /^[1-9]\d{0,18}$/;

const UNIVERSALLY_FORBIDDEN_PAYLOAD_KEYS = Object.freeze(
  new Set([
    'issueId',
    'projectId',
    'accountId',
    'viewerAccountId',
    'targetAccountId',
    'targetAssigneeAccountId',
    'resourceId',
    'note',
    'siteUrl',
    'currentSiteHost'
  ])
);

export const RESOLVER_AUTH_BOUNDARIES = Object.freeze({
  evaluateIssueReadiness: Object.freeze({
    callerIdentitySource: 'req.context.accountId',
    contextBinding: 'req.context.extension.issue.id (+ optional project.id cross-check)',
    viewerAuthorizationGate: 'asUser() GET /rest/api/3/issue/{issueId} === 200',
    targetAuthorization:
      'Server-derived issue.fields.assignee.accountId ONLY; symmetric asUser() viewer gate before any asApp() cross-user check',
    allowedPayloadKeys: Object.freeze([]),
    permittedOperations: Object.freeze([
      'read_issue_asUser',
      'discover_context_asUser',
      'verify_permissions_viewer_gated',
      'project_redacted_dto'
    ])
  }),
  createAccessRequest: Object.freeze({
    callerIdentitySource: 'req.context.accountId',
    contextBinding: 'req.context.extension.issue.id + HMAC actionRef binding',
    viewerAuthorizationGate:
      'asUser() GET /rest/api/3/issue/{issueId} === 200 + live resource viewer access check',
    targetAuthorization:
      'actionRef.targetAssigneeAccountId === live issue.fields.assignee.accountId + active Jira user/bulk + erasureEpoch check + active link + confirmed blocked status',
    allowedPayloadKeys: Object.freeze(['actionRef', 'postComment']),
    permittedOperations: Object.freeze([
      'revalidate_live_context',
      'conditional_kvs_create_or_reopen',
      'post_neutral_comment_asUser'
    ])
  }),
  cancelAccessRequest: Object.freeze({
    callerIdentitySource: 'req.context.accountId',
    contextBinding: 'req.context.extension.issue.id === record.issueId',
    viewerAuthorizationGate:
      'asUser() GET /rest/api/3/issue/{issueId} === 200 AND (caller === record.requesterAccountId OR asUser() ADMINISTER_PROJECTS on live projectId)',
    targetAuthorization: 'Conditional version + OPEN status match in Forge KVS',
    allowedPayloadKeys: Object.freeze(['requestId', 'expectedVersion']),
    permittedOperations: Object.freeze(['conditional_kvs_cancel'])
  }),
  getProjectHubData: Object.freeze({
    callerIdentitySource: 'req.context.accountId',
    contextBinding: 'req.context.extension.project.id',
    viewerAuthorizationGate:
      'asUser() BROWSE_PROJECTS before KVS + asUser() JQL candidate discovery + fresh asUser() GET /rest/api/3/issue/{id}?fields=project (zero asApp())',
    targetAuthorization: 'Neutral project summaries only; zero Confluence/linked metadata hydration',
    allowedPayloadKeys: Object.freeze(['cursor']),
    permittedOperations: Object.freeze([
      'query_kvs_by_project_paginated',
      'revalidate_project_issues_asUser',
      'read_simulated_scenarios'
    ])
  }),
  clearProjectRequests: Object.freeze({
    callerIdentitySource: 'req.context.accountId',
    contextBinding: 'req.context.extension.project.id',
    viewerAuthorizationGate:
      'asUser() ADMINISTER_PROJECTS before KVS + asUser() JQL candidate discovery + fresh asUser() GET /rest/api/3/issue/{id}?fields=project (zero asApp())',
    targetAuthorization:
      'KVS-only batch cleanup; viewer-authorized moved-issue migration and conservative deferral of unverifiable records; zero Jira comment deletes',
    allowedPayloadKeys: Object.freeze(['confirm', 'cursor']),
    permittedOperations: Object.freeze([
      'revalidate_issue_project_ownership',
      'migrate_moved_kvs_record',
      'delete_project_kvs_record'
    ])
  })
});

const STRICT_HTTPS_AUTHORITY_REGEX = /^https:\/\/[^/?#@\\]+(?:[/?#]|$)/i;

function parseHttpsHost(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  if (rawUrl.includes('\\')) return null;
  const trimmed = rawUrl.trim();
  if (!STRICT_HTTPS_AUTHORITY_REGEX.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    if (!parsed.hostname) return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function assertCleanResolverPayload(resolverName, payload) {
  const boundary = RESOLVER_AUTH_BOUNDARIES[resolverName];
  if (!boundary) {
    throw forbidden('Unknown resolver boundary.');
  }

  if (payload === undefined || payload === null) {
    return {};
  }

  if (typeof payload !== 'object' || Array.isArray(payload)) {
    throw badRequest('Resolver payload must be an object.');
  }

  const allowedSet = new Set(boundary.allowedPayloadKeys);
  for (const key of Object.keys(payload)) {
    if (UNIVERSALLY_FORBIDDEN_PAYLOAD_KEYS.has(key) || !allowedSet.has(key)) {
      throw badRequest('Unexpected or forbidden payload parameter.', ERROR_CODE.BAD_REQUEST);
    }
  }

  return payload;
}

export function extractTrustedIssueContext(req, resolverName = 'evaluateIssueReadiness') {
  assertCleanResolverPayload(resolverName, req?.payload);

  const context = req?.context;
  const viewerAccountId =
    typeof context?.accountId === 'string' ? context.accountId.trim() : '';
  if (!viewerAccountId) {
    throw forbidden('Missing trusted caller identity in Forge context.');
  }

  const rawIssueId = context?.extension?.issue?.id;
  const issueId = String(rawIssueId ?? '').trim();
  if (!NUMERIC_ID_REGEX.test(issueId)) {
    throw forbidden('Missing or invalid trusted issue context.');
  }

  const rawProjectId = context?.extension?.project?.id;
  let projectId = null;
  if (rawProjectId !== undefined && rawProjectId !== null && String(rawProjectId).trim() !== '') {
    const cleanProjectId = String(rawProjectId).trim();
    if (!NUMERIC_ID_REGEX.test(cleanProjectId)) {
      throw forbidden('Invalid trusted project context.');
    }
    projectId = cleanProjectId;
  }

  const currentSiteHost = parseHttpsHost(context?.siteUrl);
  const cloudId = typeof context?.cloudId === 'string' ? context.cloudId.trim() : null;

  return Object.freeze({
    viewerAccountId,
    issueId,
    issueKey:
      typeof context?.extension?.issue?.key === 'string'
        ? context.extension.issue.key.trim()
        : null,
    projectId,
    cloudId,
    currentSiteHost
  });
}

export function extractTrustedProjectContext(req, resolverName = 'getProjectHubData') {
  assertCleanResolverPayload(resolverName, req?.payload);

  const context = req?.context;
  const viewerAccountId =
    typeof context?.accountId === 'string' ? context.accountId.trim() : '';
  if (!viewerAccountId) {
    throw forbidden('Missing trusted caller identity in Forge context.');
  }

  const rawProjectId = context?.extension?.project?.id;
  const projectId = String(rawProjectId ?? '').trim();
  if (!NUMERIC_ID_REGEX.test(projectId)) {
    throw forbidden('Missing or invalid trusted project context.');
  }

  const currentSiteHost = parseHttpsHost(context?.siteUrl);
  const cloudId = typeof context?.cloudId === 'string' ? context.cloudId.trim() : null;

  return Object.freeze({
    viewerAccountId,
    projectId,
    projectKey:
      typeof context?.extension?.project?.key === 'string'
        ? context.extension.project.key.trim()
        : null,
    cloudId,
    currentSiteHost
  });
}

async function resolveCurrentSiteHost({ trustedContext, asUserJiraClient, siteHostCache }) {
  if (trustedContext.currentSiteHost) {
    return trustedContext.currentSiteHost;
  }

  const cacheKey = trustedContext.cloudId || null;
  if (cacheKey && siteHostCache && siteHostCache.has(cacheKey)) {
    return siteHostCache.get(cacheKey);
  }

  if (typeof asUserJiraClient?.getServerInfo !== 'function') {
    throw forbidden('Unable to verify Atlassian site host context.');
  }

  const serverInfoRes = await asUserJiraClient.getServerInfo();
  if (!serverInfoRes || serverInfoRes.status !== 200) {
    throw forbidden('Unable to verify Atlassian site host context.');
  }

  const host = parseHttpsHost(serverInfoRes.body?.baseUrl);
  if (!host) {
    throw forbidden('Invalid Atlassian site host returned by serverInfo.');
  }

  if (cacheKey && siteHostCache) {
    siteHostCache.set(cacheKey, host);
  }
  return host;
}

/**
 * Stage 1 mandatory server-side auth gate:
 * Derives caller & issue strictly from req.context and proves live asUser() browse access
 * BEFORE any privileged asApp() API or Forge KVS access.
 */
export async function assertIssueViewerAccess({
  req,
  resolverName = 'evaluateIssueReadiness',
  asUserJiraClient,
  siteHostCache
}) {
  const trustedContext = extractTrustedIssueContext(req, resolverName);

  if (!asUserJiraClient || typeof asUserJiraClient.getIssue !== 'function') {
    throw forbidden('Missing viewer-authorized Jira client.');
  }

  const issueRes = await asUserJiraClient.getIssue(trustedContext.issueId);
  if (!issueRes || issueRes.status !== 200 || !issueRes.body || typeof issueRes.body !== 'object') {
    throw forbidden('Viewer is not authorized to access this issue.');
  }

  const issue = issueRes.body;
  const liveIssueId = String(issue.id ?? '').trim();
  const liveProjectId = String(issue.fields?.project?.id ?? '').trim();
  const liveIssueKey = typeof issue.key === 'string' ? issue.key.trim() : '';

  if (
    liveIssueId !== trustedContext.issueId ||
    !NUMERIC_ID_REGEX.test(liveProjectId) ||
    !liveIssueKey
  ) {
    throw forbidden('Trusted issue context validation failed.');
  }

  if (trustedContext.projectId && liveProjectId !== trustedContext.projectId) {
    throw forbidden('Issue does not match trusted project context.');
  }

  const currentSiteHost = await resolveCurrentSiteHost({
    trustedContext,
    asUserJiraClient,
    siteHostCache
  });

  const rawAssignee = issue.fields?.assignee;
  const assignee =
    rawAssignee && typeof rawAssignee.accountId === 'string' && rawAssignee.accountId.trim()
      ? Object.freeze({
          accountId: rawAssignee.accountId.trim(),
          displayName:
            typeof rawAssignee.displayName === 'string' && rawAssignee.displayName.trim()
              ? rawAssignee.displayName.trim()
              : 'Assigned User',
          active: rawAssignee.active === false ? false : true
        })
      : null;

  const rawReporter = issue.fields?.reporter;
  const reporter =
    rawReporter && typeof rawReporter.accountId === 'string' && rawReporter.accountId.trim()
      ? Object.freeze({
          accountId: rawReporter.accountId.trim(),
          displayName:
            typeof rawReporter.displayName === 'string' && rawReporter.displayName.trim()
              ? rawReporter.displayName.trim()
              : 'Issue Reporter'
        })
      : null;

  const viewerIsAssignee = Boolean(assignee && trustedContext.viewerAccountId === assignee.accountId);

  return Object.freeze({
    viewerAccountId: trustedContext.viewerAccountId,
    issueId: liveIssueId,
    issueKey: liveIssueKey,
    projectId: liveProjectId,
    currentSiteHost,
    assignee,
    reporter,
    viewerIsAssignee,
    issue
  });
}

export async function checkProjectAdmin({ projectId, asUserJiraClient }) {
  const cleanProjectId = String(projectId ?? '').trim();
  if (!NUMERIC_ID_REGEX.test(cleanProjectId)) {
    return false;
  }
  if (!asUserJiraClient || typeof asUserJiraClient.getMyPermissions !== 'function') {
    return false;
  }

  try {
    const res = await asUserJiraClient.getMyPermissions(cleanProjectId, 'ADMINISTER_PROJECTS');
    return Boolean(
      res &&
        res.status === 200 &&
        res.body?.permissions?.ADMINISTER_PROJECTS?.havePermission === true
    );
  } catch {
    return false;
  }
}

export async function assertProjectAdmin({ projectId, asUserJiraClient }) {
  const isAdmin = await checkProjectAdmin({ projectId, asUserJiraClient });
  if (!isAdmin) {
    throw forbidden('Project administrator permission is required.');
  }
  return true;
}

/**
 * Symmetric Jira & Confluence viewer authorization gate (G1):
 * Blocks any privileged asApp() cross-user check unless:
 * 1. Resource is legitimately linked to the verified issue (or is the primary issue),
 * 2. Target accountId strictly equals the server-derived issue.fields.assignee.accountId, AND
 * 3. Current viewer holds live asUser() read authorization on the resource (when viewer !== assignee).
 */
export function assertSymmetricViewerGate({
  viewerIsAssignee,
  viewerAuthorized,
  targetAccountId,
  issueAssigneeAccountId,
  linkedToIssue
}) {
  if (!linkedToIssue) {
    return Object.freeze({ allowed: false, reason: 'resource_not_linked_to_issue' });
  }
  if (
    typeof targetAccountId !== 'string' ||
    !targetAccountId.trim() ||
    typeof issueAssigneeAccountId !== 'string' ||
    !issueAssigneeAccountId.trim() ||
    targetAccountId !== issueAssigneeAccountId
  ) {
    return Object.freeze({ allowed: false, reason: 'target_not_issue_assignee' });
  }
  if (!viewerIsAssignee && viewerAuthorized !== true) {
    return Object.freeze({ allowed: false, reason: 'viewer_not_authorized' });
  }
  return Object.freeze({ allowed: true, reason: null });
}
