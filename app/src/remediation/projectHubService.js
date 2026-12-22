import {
  BUDGETS,
  CLEANUP_SCOPE,
  ITEM_VERIFICATION_STATUS,
  REQUEST_STATUS,
  RESOURCE_TYPE
} from '../contracts/constants.js';
import {
  assertProjectAdmin,
  extractTrustedProjectContext
} from '../auth/guard.js';
import {
  getLiveVerificationGuide,
  getSimulatedScenarios
} from '../demo/simulator.js';
import { extractLinksFromAdfWithMeta } from '../discovery/adfTraverser.js';
import {
  classifyRemoteLinkReference,
  classifyUrlReference
} from '../discovery/urlClassifier.js';
import { badRequest, forbidden } from '../security/errors.js';
import { projectProjectHubSummary } from '../security/projector.js';
import {
  mapConfluencePermissionCheckResponse,
  mapConfluenceViewerPageGateResponse
} from '../verification/errorMapper.js';
import { createBudgetController } from '../verification/httpClient.js';

const STRICT_NUMERIC_ID_REGEX = /^[1-9]\d{0,18}$/;
const STRICT_HTTPS_AUTHORITY_REGEX = /^https:\/\/[^/?#@\\]+(?:[/?#]|$)/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;
const MAX_CURSOR_LENGTH = 512;
const MAX_HUB_EMPTY_PAGE_SCANS = 3;
const MAX_JQL_PAGES = 5;
const HUB_SUB_PAGE_SIZE = 10;
const MIN_REMAINING_CALLS_FOR_NEXT_SUBPAGE = 26;

function validateOptionalCursor(rawCursor) {
  if (rawCursor === undefined || rawCursor === null || rawCursor === '') {
    return undefined;
  }
  if (
    typeof rawCursor !== 'string' ||
    CONTROL_CHAR_REGEX.test(rawCursor) ||
    rawCursor.trim().length === 0 ||
    rawCursor.length > MAX_CURSOR_LENGTH
  ) {
    throw badRequest('Invalid pagination cursor.');
  }
  return rawCursor.trim();
}

function parseSafeHttpsHost(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  if (CONTROL_CHAR_REGEX.test(rawUrl) || rawUrl.includes('\\')) return null;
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

async function resolveOptionalSiteBaseUrl({ trustedContext, budgetedJira, siteHostCache }) {
  if (trustedContext.currentSiteHost) {
    return `https://${trustedContext.currentSiteHost}`;
  }
  const cacheKey = trustedContext.cloudId || null;
  if (cacheKey && siteHostCache && siteHostCache.has(cacheKey)) {
    return `https://${siteHostCache.get(cacheKey)}`;
  }
  if (typeof budgetedJira?.getServerInfo !== 'function') {
    return null;
  }
  try {
    const res = await budgetedJira.getServerInfo();
    if (res && res.status === 200) {
      const host = parseSafeHttpsHost(res.body?.baseUrl);
      if (host) {
        if (cacheKey && siteHostCache) {
          siteHostCache.set(cacheKey, host);
        }
        return `https://${host}`;
      }
    }
  } catch {
    // Non-fatal: Project Hub renders cleanly without clickable browse links if host unavailable
  }
  return null;
}

function makeBudgetedProjectJiraClient(asUserJiraClient, controller) {
  return {
    async getMyPermissions(projectId, permissions) {
      if (typeof asUserJiraClient?.getMyPermissions !== 'function') {
        return { status: 403, ok: false, body: {} };
      }
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getMyPermissions(projectId, permissions, { signal })
      });
    },
    async getServerInfo() {
      if (typeof asUserJiraClient?.getServerInfo !== 'function') {
        return { status: 404, ok: false, body: {} };
      }
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getServerInfo({ signal })
      });
    },
    async searchJql(payload) {
      if (typeof asUserJiraClient?.searchJql !== 'function') {
        return { status: 500, ok: false, body: {} };
      }
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.searchJql(payload, { signal })
      });
    },
    async getIssueProject(issueId) {
      if (typeof asUserJiraClient?.getIssueProject !== 'function') {
        return { status: 500, ok: false, body: {}, errorType: 'MISSING_CLIENT_METHOD' };
      }
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getIssueProject(issueId, { signal })
      });
    },
    async getIssueHubContext(issueId) {
      const fn =
        typeof asUserJiraClient?.getIssueHubContext === 'function'
          ? asUserJiraClient.getIssueHubContext
          : asUserJiraClient?.getIssueProject;
      if (typeof fn !== 'function') {
        return { status: 500, ok: false, body: {}, errorType: 'MISSING_CLIENT_METHOD' };
      }
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => fn.call(asUserJiraClient, issueId, { signal })
      });
    },
    async getRemoteLinks(issueId) {
      if (typeof asUserJiraClient?.getRemoteLinks !== 'function') {
        return { status: 200, ok: true, body: [] };
      }
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getRemoteLinks(issueId, { signal })
      });
    },
    async getCommentsPage(issueId, startAt, maxResults) {
      if (typeof asUserJiraClient?.getCommentsPage !== 'function') {
        return { status: 200, ok: true, body: { total: 0, comments: [] } };
      }
      return controller.executeRequest({
        idempotent: true,
        fn: (signal) => asUserJiraClient.getCommentsPage(issueId, startAt, maxResults, { signal })
      });
    }
  };
}

function normalizeStrictNumericId(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return STRICT_NUMERIC_ID_REGEX.test(trimmed) ? trimmed : '';
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  return '';
}

/**
 * Fresh, minimal, viewer-authorized direct issue lookup (`GET /rest/api/3/issue/{id}?fields=project`)
 * for candidate issue IDs returned by JQL search (G18).
 *
 * Jira enhanced JQL search is eventually consistent; recent project moves, deletions, or
 * Issue Security Level changes may not yet appear in JQL results. This helper verifies every
 * candidate directly via `asUser()` within concurrency, REST call, and deadline budgets.
 *
 * Residual race notice: Jira REST API and Forge KVS are separate distributed systems with no
 * cross-system transactional atomicity. A narrow TOCTOU window remains between this live lookup
 * and subsequent response emission or conditional KVS mutation.
 */
function isCommentRestricted(comment) {
  if (!comment || typeof comment !== 'object') return false;
  if (comment.jsdPublic === false) return true;
  const vis = comment.visibility;
  return Boolean(vis && typeof vis === 'object' && Object.keys(vis).length > 0);
}

function extractVisibleLinkedIssueIds(issueBody) {
  const ids = new Set();
  const rawLinks = Array.isArray(issueBody?.fields?.issuelinks) ? issueBody.fields.issuelinks : [];
  for (const link of rawLinks) {
    const linked = link?.inwardIssue || link?.outwardIssue;
    const idStr = normalizeStrictNumericId(linked?.id);
    if (idStr) ids.add(idStr);
  }
  return ids;
}

function collectConfluencePageIdsFromAdf(adfNode, currentSiteHost, targetSet) {
  if (!adfNode || !currentSiteHost) return;
  const { links } = extractLinksFromAdfWithMeta(adfNode, 'hub');
  for (const link of links) {
    const classified = classifyUrlReference(link.url, currentSiteHost);
    if (classified.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE && classified.resourceId) {
      targetSet.add(String(classified.resourceId));
    }
  }
}

async function verifyDirectUserIssues({
  candidateIds,
  budgetedUserJira,
  controller,
  requireIssueKey = false,
  includeLinkContext = false
}) {
  const resultsByIssueId = new Map();
  let budgetLimited = false;
  let verificationError = false;

  const tasks = candidateIds.map((issueId) => async () => {
    if (
      controller.isDeadlineReached() ||
      controller.isBudgetExhausted() ||
      controller.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS
    ) {
      budgetLimited = true;
      resultsByIssueId.set(issueId, { outcome: 'BUDGET_EXCEEDED' });
      return;
    }

    const res = includeLinkContext
      ? await budgetedUserJira.getIssueHubContext(issueId)
      : await budgetedUserJira.getIssueProject(issueId);
    if (!res) {
      verificationError = true;
      resultsByIssueId.set(issueId, { outcome: 'ERROR' });
      return;
    }

    if (res.errorType === 'DEADLINE_EXCEEDED' || res.errorType === 'BUDGET_EXCEEDED') {
      budgetLimited = true;
      resultsByIssueId.set(issueId, { outcome: 'BUDGET_EXCEEDED' });
      return;
    }

    if (res.errorType) {
      verificationError = true;
      if (controller.isDeadlineReached() || controller.isBudgetExhausted()) {
        budgetLimited = true;
      }
      resultsByIssueId.set(issueId, { outcome: 'ERROR' });
      return;
    }

    if (res.status === 403 || res.status === 404) {
      resultsByIssueId.set(issueId, { outcome: 'INACCESSIBLE' });
      return;
    }

    if (res.status !== 200 || !res.body || typeof res.body !== 'object') {
      verificationError = true;
      resultsByIssueId.set(issueId, { outcome: 'ERROR' });
      return;
    }

    const returnedId = normalizeStrictNumericId(res.body.id);
    const liveProjId = normalizeStrictNumericId(res.body.fields?.project?.id);
    const issueKey = typeof res.body.key === 'string' ? res.body.key.trim() : '';

    if (
      returnedId !== issueId ||
      !liveProjId ||
      (requireIssueKey && !issueKey)
    ) {
      verificationError = true;
      resultsByIssueId.set(issueId, { outcome: 'MALFORMED' });
      return;
    }

    const rawLiveAssigneeId = res.body.fields?.assignee?.accountId;
    const liveAssigneeAccountId =
      typeof rawLiveAssigneeId === 'string' && rawLiveAssigneeId.trim()
        ? rawLiveAssigneeId.trim()
        : null;

    resultsByIssueId.set(issueId, {
      outcome: 'VERIFIED',
      projectId: liveProjId,
      issueKey,
      ...(includeLinkContext
        ? {
            visibleLinkedIssueIds: extractVisibleLinkedIssueIds(res.body),
            description: res.body.fields?.description || null,
            liveAssigneeAccountId
          }
        : {})
    });
  });

  await controller.runWithConcurrency(tasks, BUDGETS.MAX_CONCURRENCY);

  return {
    resultsByIssueId,
    budgetLimited,
    verificationError
  };
}

/**
 * Budget-bounded Jira POST /rest/api/3/search/jql pagination helper (Code MEDIUM-2).
 * Follows `isLast === false && nextPageToken` up to MAX_JQL_PAGES while respecting
 * invocation deadline budget. Fails closed (`ok: false`) if any page errors or truncates.
 */
async function searchAllJqlIssues({
  searchFn,
  jql,
  fields = ['project'],
  maxResults = 100,
  budgetController
}) {
  const issues = [];
  const seenTokens = new Set();
  let nextPageToken;

  for (let page = 0; page < MAX_JQL_PAGES; page += 1) {
    if (
      page > 0 &&
      budgetController &&
      (budgetController.isDeadlineReached() ||
        budgetController.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS)
    ) {
      return { ok: false, issues, complete: false };
    }

    const payload = { jql, fields, maxResults };
    if (nextPageToken) {
      payload.nextPageToken = nextPageToken;
    }

    const res = await searchFn(payload);
    if (!res || res.status !== 200 || !Array.isArray(res.body?.issues)) {
      return { ok: false, issues, complete: false };
    }

    issues.push(...res.body.issues);

    const rawToken =
      typeof res.body.nextPageToken === 'string' ? res.body.nextPageToken.trim() : '';

    if (rawToken && res.body.isLast !== true) {
      if (seenTokens.has(rawToken)) {
        return { ok: false, issues, complete: false };
      }
      seenTokens.add(rawToken);
      nextPageToken = rawToken;
      continue;
    }

    // If Jira explicitly marks isLast === false without a token, fail closed
    if (res.body.isLast === false) {
      return { ok: false, issues, complete: false };
    }

    return { ok: true, issues, complete: true };
  }

  return { ok: false, issues, complete: false };
}

/**
 * Increment 9: Project Hub read resolver (`getProjectHubData`).
 * - Strictly derives caller & projectId from req.context.
 * - Verifies caller asUser() BROWSE_PROJECTS BEFORE touching Forge KVS (fail-closed 403).
 * - Lossless cursor pagination aligned to exact KVS page boundaries.
 * - Live viewer-scoped JQL revalidation (`id in (...) AND project = projectId`) with
 *   nextPageToken support filters out moved issues and Issue Security Level-restricted issues.
 * - Emits strictly neutral ProjectRequestSummary entries via projector.js.
 */
export async function getProjectHubDataService({
  req,
  asUserJiraClient,
  asUserConfluenceClient = null,
  kvsStore,
  siteHostCache = new Map(),
  nowFn = () => Date.now(),
  budgetController
}) {
  const startedAt = nowFn();
  const controller = budgetController || createBudgetController({ startedAt, nowFn });
  const budgetedJira = makeBudgetedProjectJiraClient(asUserJiraClient, controller);

  // 1. Fail-closed trusted project context & payload allowlist (['cursor'])
  const trustedContext = extractTrustedProjectContext(req, 'getProjectHubData');
  const cursor = validateOptionalCursor(req?.payload?.cursor);

  // 2. Mandatory asUser() BROWSE_PROJECTS + ADMINISTER_PROJECTS check BEFORE touching KVS
  const permRes = await budgetedJira.getMyPermissions(
    trustedContext.projectId,
    'BROWSE_PROJECTS,ADMINISTER_PROJECTS'
  );
  const canBrowseProject =
    permRes &&
    permRes.status === 200 &&
    permRes.body?.permissions?.BROWSE_PROJECTS?.havePermission === true;

  if (!canBrowseProject) {
    throw forbidden('Viewer is not authorized to access this Jira project.');
  }

  const isProjectAdmin =
    permRes.body?.permissions?.ADMINISTER_PROJECTS?.havePermission === true;

  const siteBaseUrl = await resolveOptionalSiteBaseUrl({
    trustedContext,
    budgetedJira,
    siteHostCache
  });

  // 3-4. Budget-aware sub-paged KVS scan + live viewer-scoped Jira & Confluence revalidation.
  // Queries KVS in bounded sub-pages of HUB_SUB_PAGE_SIZE (10) up to PROJECT_HUB_PAGE_SIZE (20)
  // open records per Hub response so each sub-page fits safely inside MAX_REST_CALLS (55) even
  // when every issue requires remote-link/comment/Confluence verification (FIN-001).
  // If a subsequent sub-page hits budget exhaustion, previously verified sub-pages are preserved
  // intact with the exact KVS cursor boundary so legitimate requests are never wiped or dropped.
  // Code MEDIUM-3: Never echo caller input cursor as nextCursor on scan === 0 budget abort.
  // G19: Do NOT track or expose raw KVS scannedCount / filteredOutCount to viewers.
  const seenKeys = new Set();
  const descConfluenceIdsByIssue = new Map();
  const remoteLinkConfluenceByIssue = new Map();
  const commentConfluenceByIssue = new Map();
  const confViewerAuthCache = new Map();
  const confAssigneeSelfCache = new Map();
  const currentSiteHost = siteBaseUrl ? parseSafeHttpsHost(siteBaseUrl) : null;
  let confluenceConnected = true;

  const getDescriptionConfluenceIds = (issueId, verifiedIssue) => {
    if (!descConfluenceIdsByIssue.has(issueId)) {
      const set = new Set();
      collectConfluencePageIdsFromAdf(verifiedIssue.description, currentSiteHost, set);
      descConfluenceIdsByIssue.set(issueId, set);
    }
    return descConfluenceIdsByIssue.get(issueId);
  };

  const loadRemoteLinkConfluenceIds = async (issueId) => {
    if (remoteLinkConfluenceByIssue.has(issueId)) {
      return remoteLinkConfluenceByIssue.get(issueId);
    }
    const ids = new Set();
    if (!currentSiteHost) {
      const empty = { ok: true, ids };
      remoteLinkConfluenceByIssue.set(issueId, empty);
      return empty;
    }
    if (
      controller.isDeadlineReached() ||
      controller.isBudgetExhausted() ||
      controller.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS
    ) {
      return { ok: false, budgetLimited: true, ids };
    }
    const rlRes = await budgetedJira.getRemoteLinks(issueId);
    if (rlRes?.errorType === 'DEADLINE_EXCEEDED' || rlRes?.errorType === 'BUDGET_EXCEEDED') {
      return { ok: false, budgetLimited: true, ids };
    }
    if (!rlRes || rlRes.errorType || rlRes.status !== 200 || !Array.isArray(rlRes.body)) {
      return { ok: false, verificationError: true, ids };
    }
    for (const rl of rlRes.body) {
      if (!rl || typeof rl !== 'object') continue;
      const classified = classifyRemoteLinkReference({
        url: rl.object?.url,
        globalId: rl.globalId,
        currentSiteHost
      });
      if (classified.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE && classified.resourceId) {
        ids.add(String(classified.resourceId));
      }
    }
    const result = { ok: true, ids };
    remoteLinkConfluenceByIssue.set(issueId, result);
    return result;
  };

  const loadCommentConfluenceIds = async (issueId, targetPageId, allowRestricted) => {
    let cached = commentConfluenceByIssue.get(issueId);
    if (!cached) {
      cached = {
        pagesLoaded: 0,
        exhausted: !currentSiteHost,
        unrestricted: new Set(),
        restrictedOnly: new Set()
      };
      commentConfluenceByIssue.set(issueId, cached);
    }

    const isMatched = () =>
      cached.unrestricted.has(targetPageId) ||
      (allowRestricted && cached.restrictedOnly.has(targetPageId));

    if (isMatched() || cached.exhausted) {
      return { ok: true, matched: isMatched() };
    }

    while (cached.pagesLoaded < BUDGETS.MAX_COMMENT_PAGES && !cached.exhausted) {
      if (
        controller.isDeadlineReached() ||
        controller.isBudgetExhausted() ||
        controller.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS
      ) {
        return { ok: false, budgetLimited: true, matched: false };
      }
      const cRes = await budgetedJira.getCommentsPage(
        issueId,
        cached.pagesLoaded * BUDGETS.COMMENT_PAGE_SIZE,
        BUDGETS.COMMENT_PAGE_SIZE
      );
      if (cRes?.errorType === 'DEADLINE_EXCEEDED' || cRes?.errorType === 'BUDGET_EXCEEDED') {
        return { ok: false, budgetLimited: true, matched: false };
      }
      if (!cRes || cRes.errorType || cRes.status !== 200 || !Array.isArray(cRes.body?.comments)) {
        return { ok: false, verificationError: true, matched: false };
      }
      const batch = cRes.body.comments;
      const totalComments = Number.isInteger(cRes.body.total) ? cRes.body.total : batch.length;
      cached.pagesLoaded += 1;
      for (const cmt of batch) {
        const restricted = isCommentRestricted(cmt);
        const found = new Set();
        collectConfluencePageIdsFromAdf(cmt?.body, currentSiteHost, found);
        for (const pid of found) {
          if (restricted) {
            if (!cached.unrestricted.has(pid)) cached.restrictedOnly.add(pid);
          } else {
            cached.unrestricted.add(pid);
            cached.restrictedOnly.delete(pid);
          }
        }
      }
      if (
        cached.pagesLoaded * BUDGETS.COMMENT_PAGE_SIZE >= totalComments ||
        batch.length < BUDGETS.COMMENT_PAGE_SIZE
      ) {
        cached.exhausted = true;
      }
      // Short-circuit comment page 2 as soon as page 1 proves link visibility (FIN-001)
      if (isMatched()) {
        return { ok: true, matched: true };
      }
    }

    return { ok: true, matched: isMatched() };
  };

  const verifyHubConfluencePageAccess = async ({ pageId, isLiveAssignee }) => {
    if (!confluenceConnected || !asUserConfluenceClient) {
      return { allowed: false };
    }
    if (
      controller.isDeadlineReached() ||
      controller.isBudgetExhausted() ||
      controller.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS
    ) {
      return { allowed: false, budgetLimited: true };
    }

    if (isLiveAssignee) {
      if (confAssigneeSelfCache.has(pageId)) {
        return confAssigneeSelfCache.get(pageId);
      }
      if (typeof asUserConfluenceClient.checkPermission !== 'function') {
        return { allowed: false };
      }
      const permCheckRes = await controller.executeRequest({
        idempotent: true,
        fn: (signal) =>
          asUserConfluenceClient.checkPermission(
            pageId,
            {
              subject: { type: 'user', identifier: trustedContext.viewerAccountId },
              operation: 'read'
            },
            { signal }
          )
      });
      if (
        permCheckRes?.errorType === 'DEADLINE_EXCEEDED' ||
        permCheckRes?.errorType === 'BUDGET_EXCEEDED'
      ) {
        return { allowed: false, budgetLimited: true };
      }
      const mapped = mapConfluencePermissionCheckResponse({
        status: permCheckRes.status,
        body: permCheckRes.body,
        errorType: permCheckRes.errorType,
        reasonKey: permCheckRes.reasonKey,
        mode: 'asUser',
        viewerAuthorized: false
      });
      if (mapped.status === ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED) {
        confluenceConnected = false;
        const out = { allowed: false };
        confAssigneeSelfCache.set(pageId, out);
        return out;
      }
      if (
        mapped.status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED ||
        mapped.status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE
      ) {
        const out = { allowed: true };
        confAssigneeSelfCache.set(pageId, out);
        return out;
      }
      if (
        mapped.status === ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE ||
        mapped.status === ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED
      ) {
        const out = { allowed: false };
        confAssigneeSelfCache.set(pageId, out);
        return out;
      }
      return { allowed: false, verificationError: true };
    }

    if (confViewerAuthCache.has(pageId)) {
      return confViewerAuthCache.get(pageId);
    }
    if (typeof asUserConfluenceClient.getPage !== 'function') {
      return { allowed: false };
    }
    const pageRes = await controller.executeRequest({
      idempotent: true,
      fn: (signal) => asUserConfluenceClient.getPage(pageId, { signal })
    });
    if (pageRes?.errorType === 'DEADLINE_EXCEEDED' || pageRes?.errorType === 'BUDGET_EXCEEDED') {
      return { allowed: false, budgetLimited: true };
    }
    const gate = mapConfluenceViewerPageGateResponse({
      status: pageRes.status,
      body: pageRes.body,
      errorType: pageRes.errorType,
      reasonKey: pageRes.reasonKey,
      expectedPageId: pageId
    });
    if (gate.shortCircuitConfluence) {
      confluenceConnected = false;
      const out = { allowed: false };
      confViewerAuthCache.set(pageId, out);
      return out;
    }
    if (gate.authorized) {
      const out = { allowed: true };
      confViewerAuthCache.set(pageId, out);
      return out;
    }
    if (gate.status === ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED) {
      const out = { allowed: false };
      confViewerAuthCache.set(pageId, out);
      return out;
    }
    return { allowed: false, verificationError: true };
  };

  async function verifyOpenEntriesBatch(batchOpenEntries) {
    const uniqueIssueIds = [];
    const seenIssueIds = new Set();
    for (const record of batchOpenEntries) {
      const idStr = String(record.issueId ?? '').trim();
      if (STRICT_NUMERIC_ID_REGEX.test(idStr) && !seenIssueIds.has(idStr)) {
        seenIssueIds.add(idStr);
        uniqueIssueIds.push(idStr);
      }
    }

    if (uniqueIssueIds.length === 0) {
      return { ok: true, verifiedSummaries: [], budgetLimited: false, revalidationFailed: false };
    }

    const jql = `id in (${uniqueIssueIds.join(',')}) AND project = ${trustedContext.projectId}`;
    const searchRes = await searchAllJqlIssues({
      searchFn: (p) => budgetedJira.searchJql(p),
      jql,
      fields: ['project'],
      maxResults: uniqueIssueIds.length,
      budgetController: controller
    });

    if (!searchRes.ok || !searchRes.complete) {
      const isBudget =
        controller.isDeadlineReached() ||
        controller.isBudgetExhausted() ||
        controller.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS;
      return {
        ok: false,
        verifiedSummaries: [],
        budgetLimited: isBudget,
        revalidationFailed: !isBudget
      };
    }

    const candidateIds = [];
    const seenCandidates = new Set();
    for (const issue of searchRes.issues) {
      const idStr = String(issue?.id ?? '').trim();
      const jqlProjId = String(issue?.fields?.project?.id ?? '').trim();
      if (
        seenIssueIds.has(idStr) &&
        jqlProjId === trustedContext.projectId &&
        !seenCandidates.has(idStr)
      ) {
        seenCandidates.add(idStr);
        candidateIds.push(idStr);
      }
    }

    const directCheck =
      candidateIds.length > 0
        ? await verifyDirectUserIssues({
            candidateIds,
            budgetedUserJira: budgetedJira,
            controller,
            requireIssueKey: true,
            includeLinkContext: true
          })
        : { resultsByIssueId: new Map(), budgetLimited: false, verificationError: false };

    if (directCheck.verificationError || directCheck.budgetLimited) {
      return {
        ok: false,
        verifiedSummaries: [],
        budgetLimited: Boolean(directCheck.budgetLimited),
        revalidationFailed: Boolean(directCheck.verificationError)
      };
    }

    const verifiedIssueById = new Map();
    for (const [idStr, verified] of directCheck.resultsByIssueId.entries()) {
      if (
        verified.outcome === 'VERIFIED' &&
        verified.projectId === trustedContext.projectId &&
        verified.issueKey
      ) {
        verifiedIssueById.set(idStr, verified);
      }
    }

    const verifiedSummaries = [];
    for (const record of batchOpenEntries) {
      const issueIdStr = String(record.issueId ?? '').trim();
      const verifiedIssue = verifiedIssueById.get(issueIdStr);
      if (!verifiedIssue) {
        continue;
      }

      if (record.resourceType === RESOURCE_TYPE.PRIMARY_JIRA_ISSUE) {
        if (String(record.resourceId ?? '').trim() === issueIdStr) {
          verifiedSummaries.push(
            projectProjectHubSummary({ record, issueKey: verifiedIssue.issueKey })
          );
        }
        continue;
      }

      if (record.resourceType === RESOURCE_TYPE.JIRA_ISSUE) {
        const linkedId = String(record.resourceId ?? '').trim();
        if (verifiedIssue.visibleLinkedIssueIds?.has(linkedId)) {
          verifiedSummaries.push(
            projectProjectHubSummary({ record, issueKey: verifiedIssue.issueKey })
          );
        }
        continue;
      }

      if (record.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE) {
        const pageId = String(record.resourceId ?? '').trim();
        if (!STRICT_NUMERIC_ID_REGEX.test(pageId)) {
          continue;
        }
        // FIN-006: Require trusted live issue.fields.assignee.accountId (not stale stored assignee)
        const isLiveAssignee = Boolean(
          verifiedIssue.liveAssigneeAccountId &&
            verifiedIssue.liveAssigneeAccountId === trustedContext.viewerAccountId &&
            record.targetAssigneeAccountId === trustedContext.viewerAccountId
        );

        const descIds = getDescriptionConfluenceIds(issueIdStr, verifiedIssue);
        let linkVisibleToViewer = descIds.has(pageId);

        if (!linkVisibleToViewer) {
          // FIN-001: Check remoteLinks FIRST and short-circuit comments when matched
          const rlResult = await loadRemoteLinkConfluenceIds(issueIdStr);
          if (!rlResult.ok) {
            return {
              ok: false,
              verifiedSummaries: [],
              budgetLimited: Boolean(rlResult.budgetLimited),
              revalidationFailed: Boolean(rlResult.verificationError)
            };
          }
          if (rlResult.ids.has(pageId)) {
            linkVisibleToViewer = true;
          } else {
            const cmtResult = await loadCommentConfluenceIds(issueIdStr, pageId, isLiveAssignee);
            if (!cmtResult.ok) {
              return {
                ok: false,
                verifiedSummaries: [],
                budgetLimited: Boolean(cmtResult.budgetLimited),
                revalidationFailed: Boolean(cmtResult.verificationError)
              };
            }
            linkVisibleToViewer = cmtResult.matched === true;
          }
        }

        if (!linkVisibleToViewer) {
          continue;
        }

        const confAuth = await verifyHubConfluencePageAccess({ pageId, isLiveAssignee });
        if (confAuth.budgetLimited || confAuth.verificationError) {
          return {
            ok: false,
            verifiedSummaries: [],
            budgetLimited: Boolean(confAuth.budgetLimited),
            revalidationFailed: Boolean(confAuth.verificationError)
          };
        }
        if (confAuth.allowed) {
          verifiedSummaries.push(
            projectProjectHubSummary({ record, issueKey: verifiedIssue.issueKey })
          );
        }
      }
    }

    return { ok: true, verifiedSummaries, budgetLimited: false, revalidationFailed: false };
  }

  let openRequests = [];
  let currentCursor = cursor;
  let nextCursor = null;
  let hasMore = false;
  let budgetLimited = false;
  let revalidationFailed = false;
  let completedSubPages = 0;
  let emptySubScans = 0;

  if (kvsStore && typeof kvsStore.queryByProjectPaginated === 'function') {
    while (openRequests.length < BUDGETS.PROJECT_HUB_PAGE_SIZE) {
      const remainingCalls = Math.max(0, BUDGETS.MAX_REST_CALLS - controller.getApiCallCount());
      const budgetTight =
        controller.isDeadlineReached() ||
        controller.isBudgetExhausted() ||
        controller.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS;

      if (budgetTight) {
        budgetLimited = true;
        if (completedSubPages === 0 && emptySubScans === 0) {
          hasMore = false;
          nextCursor = null;
        } else {
          hasMore = Boolean(currentCursor);
          nextCursor = currentCursor || null;
        }
        break;
      }

      // Before starting a 2nd+ sub-page, require sufficient REST call headroom so verified
      // sub-pages are returned cleanly at an exact KVS cursor boundary without hitting budget wall.
      if (completedSubPages > 0 && remainingCalls < MIN_REMAINING_CALLS_FOR_NEXT_SUBPAGE) {
        hasMore = Boolean(currentCursor);
        nextCursor = currentCursor || null;
        break;
      }

      const subLimit = Math.min(
        HUB_SUB_PAGE_SIZE,
        BUDGETS.PROJECT_HUB_PAGE_SIZE - openRequests.length
      );
      const page = await kvsStore.queryByProjectPaginated({
        projectId: trustedContext.projectId,
        limit: subLimit,
        cursor: currentCursor
      });

      const pageItems = Array.isArray(page?.items) ? page.items : [];
      const pageNextCursor = page?.nextCursor || null;
      const pageHasMore = Boolean(page?.hasMore && pageNextCursor);

      const batchOpenEntries = [];
      for (const entry of pageItems) {
        if (!entry?.key || !entry?.value || seenKeys.has(entry.key)) continue;
        seenKeys.add(entry.key);
        if (
          entry.value.projectId === trustedContext.projectId &&
          entry.value.status === REQUEST_STATUS.OPEN
        ) {
          batchOpenEntries.push(entry.value);
        }
      }

      if (batchOpenEntries.length === 0) {
        emptySubScans += 1;
        currentCursor = pageNextCursor;
        nextCursor = pageNextCursor;
        hasMore = pageHasMore;
        if (!pageHasMore || (completedSubPages === 0 && emptySubScans >= MAX_HUB_EMPTY_PAGE_SCANS)) {
          break;
        }
        if (completedSubPages > 0 && emptySubScans >= MAX_HUB_EMPTY_PAGE_SCANS) {
          break;
        }
        continue;
      }

      const verifiedBatch = await verifyOpenEntriesBatch(batchOpenEntries);
      if (!verifiedBatch.ok) {
        if (verifiedBatch.revalidationFailed) {
          revalidationFailed = true;
          if (completedSubPages === 0) {
            openRequests = [];
            if (verifiedBatch.budgetLimited) {
              budgetLimited = true;
              hasMore = false;
              nextCursor = null;
            } else {
              hasMore = pageHasMore;
              nextCursor = pageNextCursor;
            }
          } else {
            // Preserve previously verified sub-pages; hold cursor at start of failed sub-page
            hasMore = Boolean(currentCursor);
            nextCursor = currentCursor || null;
          }
          break;
        }
        if (verifiedBatch.budgetLimited) {
          budgetLimited = true;
          if (completedSubPages === 0) {
            openRequests = [];
            hasMore = false;
            nextCursor = null;
          } else {
            // FIN-001: Preserve verified sub-pages and hold exact cursor of incomplete sub-page
            hasMore = Boolean(currentCursor);
            nextCursor = currentCursor || null;
          }
          break;
        }
      }

      openRequests.push(...verifiedBatch.verifiedSummaries);
      completedSubPages += 1;
      currentCursor = pageNextCursor;
      nextCursor = pageNextCursor;
      hasMore = pageHasMore;

      if (!pageHasMore) {
        break;
      }
    }
  }

  return {
    isProjectAdmin,
    projectId: trustedContext.projectId,
    projectKey: trustedContext.projectKey,
    scopeNotice: 'TRACKED_REQUESTS_MANAGEMENT_VIEW',
    siteBaseUrl,
    openRequests,
    nextCursor,
    hasMore,
    scanMeta: {
      revalidationFailed,
      budgetLimited,
      partial: Boolean(hasMore || revalidationFailed || budgetLimited)
    },
    simulatedScenarios: getSimulatedScenarios(),
    liveGuide: getLiveVerificationGuide()
  };
}

/**
 * Increment 9 + G18: Project Admin KVS-only cleanup resolver (`clearProjectRequests`).
 * - Strictly derives caller & projectId from req.context.
 * - Requires explicit `confirm === true` (else 400 BAD_REQUEST).
 * - Verifies live asUser() ADMINISTER_PROJECTS on current projectId BEFORE any KVS call (403).
 * - G18 Stale-JQL Protection:
 *   - Treats asUser() search/jql strictly as candidate discovery, never definitive proof.
 *   - Performs a fresh, minimal, viewer-authorized asUser() GET /rest/api/3/issue/{id}?fields=project
 *     for every JQL candidate within concurrency/REST/deadline budgets before any destructive KVS delete
 *     or moved-issue migration.
 *   - Zero asApp() calls: inaccessible, security-hidden, deleted, malformed, or timed-out issues are
 *     conservatively deferred (NEVER deleted, NEVER probed via privileged asApp() search).
 *   - Migrates records ONLY when fresh direct asUser() lookup confirms the issue moved to another project.
 *   - Residual TOCTOU notice: Jira REST API and Forge KVS are separate distributed systems without
 *     cross-system transactional atomicity; a narrow race window remains between direct Jira verification
 *     and the subsequent ABA-safe conditional KVS transaction `(version, requestId, projectId)`.
 * - Strictly KVS-only: ZERO Jira comment DELETE calls.
 */
export async function clearProjectRequestsService({
  req,
  asUserJiraClient,
  kvsStore,
  nowFn = () => Date.now(),
  budgetController
}) {
  const startedAt = nowFn();
  const controller = budgetController || createBudgetController({ startedAt, nowFn });
  const budgetedUserJira = makeBudgetedProjectJiraClient(asUserJiraClient, controller);

  // 1. Fail-closed trusted project context & payload allowlist (['confirm', 'cursor'])
  const trustedContext = extractTrustedProjectContext(req, 'clearProjectRequests');
  if (req?.payload?.confirm !== true) {
    throw badRequest('Explicit confirmation (confirm: true) is required for KVS cleanup.');
  }
  const cursor = validateOptionalCursor(req?.payload?.cursor);

  // 2. Mandatory live ADMINISTER_PROJECTS check BEFORE any KVS or issue call (Gate S2)
  await assertProjectAdmin({
    projectId: trustedContext.projectId,
    asUserJiraClient: budgetedUserJira
  });

  // 3. Read bounded KVS batch on by-project (CLEANUP_BATCH_SIZE = 20 fits direct lookup budget).
  // Retained MVP pagination side channel: when > CLEANUP_BATCH_SIZE (20) raw KVS records exist
  // under projectId, hasMore/nextCursor signals additional batches even if records are inaccessible.
  const batch = await kvsStore.queryByProjectPaginated({
    projectId: trustedContext.projectId,
    limit: BUDGETS.CLEANUP_BATCH_SIZE,
    cursor
  });

  const rawItems = Array.isArray(batch?.items) ? batch.items : [];
  const entries = [];
  const seenKeys = new Set();
  for (const item of rawItems) {
    if (
      item?.key &&
      item?.value &&
      item.value.projectId === trustedContext.projectId &&
      !seenKeys.has(item.key)
    ) {
      seenKeys.add(item.key);
      entries.push(item);
    }
  }

  if (entries.length === 0) {
    return {
      deletedCount: 0,
      migratedMovedCount: 0,
      conflictCount: 0,
      verificationFailed: false,
      budgetLimited: false,
      hasMore: Boolean(batch?.hasMore && batch?.nextCursor),
      nextCursor: batch?.nextCursor || null,
      cleanupScope: CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED
    };
  }

  // 4. Candidate discovery via asUser() JQL, followed by fresh direct asUser() issue lookup (G18).
  const uniqueIssueIds = [];
  const seenIds = new Set();
  for (const { value } of entries) {
    const idStr = String(value?.issueId ?? '').trim();
    if (STRICT_NUMERIC_ID_REGEX.test(idStr) && !seenIds.has(idStr)) {
      seenIds.add(idStr);
      uniqueIssueIds.push(idStr);
    }
  }

  let directResultsByIssueId = new Map();
  let budgetLimited = false;
  let verificationFailed = false;

  if (uniqueIssueIds.length > 0) {
    const userJql = `id in (${uniqueIssueIds.join(',')})`;
    const userSearch = await searchAllJqlIssues({
      searchFn: (p) => budgetedUserJira.searchJql(p),
      jql: userJql,
      fields: ['project'],
      maxResults: uniqueIssueIds.length,
      budgetController: controller
    });

    if (userSearch.ok && userSearch.complete) {
      const candidateIds = [];
      const seenCandidates = new Set();
      for (const issue of userSearch.issues) {
        const idStr = String(issue?.id ?? '').trim();
        if (seenIds.has(idStr) && !seenCandidates.has(idStr)) {
          seenCandidates.add(idStr);
          candidateIds.push(idStr);
        }
      }

      if (candidateIds.length > 0) {
        const directCheck = await verifyDirectUserIssues({
          candidateIds,
          budgetedUserJira,
          controller,
          requireIssueKey: false
        });
        directResultsByIssueId = directCheck.resultsByIssueId;
        if (directCheck.budgetLimited) {
          budgetLimited = true;
        }
        if (directCheck.verificationError) {
          verificationFailed = true;
        }
      }
    } else if (
      controller.isDeadlineReached() ||
      controller.isBudgetExhausted() ||
      controller.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS
    ) {
      budgetLimited = true;
    } else {
      verificationFailed = true;
    }
  }

  // 5. Execute ABA-safe conditional KVS deletes/migrations strictly bounded by remaining deadline budget.
  // - Confirmed in current project via fresh direct asUser() lookup -> conditional delete (version, requestId, projectId).
  // - Confirmed moved to another project via fresh direct asUser() lookup -> conditional migrate (version, requestId).
  // - Inaccessible, security-hidden, deleted, malformed, timed-out, or unverified -> conservatively deferred!
  // - G19: Do NOT return exact skipped/hidden counts for inaccessible issues.
  let deletedCount = 0;
  let migratedMovedCount = 0;
  let conflictCount = 0;

  for (const { key: slotKey, value: record } of entries) {
    if (
      controller.isDeadlineReached() ||
      controller.remainingMs() <= BUDGETS.MIN_RECONCILE_REMAINING_MS
    ) {
      budgetLimited = true;
      break;
    }

    const idStr = String(record.issueId ?? '').trim();
    const directRes = directResultsByIssueId.get(idStr);

    if (directRes?.outcome === 'BUDGET_EXCEEDED') {
      budgetLimited = true;
      continue;
    }

    if (directRes?.outcome === 'VERIFIED' && directRes.projectId === trustedContext.projectId) {
      const del = await kvsStore.deleteRequestRecord({
        slotKey,
        expectedVersion: record.version,
        expectedRequestId: record.requestId,
        expectedProjectId: trustedContext.projectId
      });
      if (del?.deleted) {
        deletedCount += 1;
      } else if (del?.conflict) {
        conflictCount += 1;
      }
      continue;
    }

    if (directRes?.outcome === 'VERIFIED' && directRes.projectId !== trustedContext.projectId) {
      const mig = await kvsStore.migrateRequestProject({
        slotKey,
        expectedVersion: record.version,
        expectedRequestId: record.requestId,
        expectedProjectId: trustedContext.projectId,
        newProjectId: directRes.projectId
      });
      if (mig?.migrated) {
        migratedMovedCount += 1;
      } else if (mig?.conflict) {
        conflictCount += 1;
      }
      continue;
    }
  }

  const holdCurrentBatch = budgetLimited || verificationFailed;

  return {
    deletedCount,
    migratedMovedCount,
    conflictCount,
    verificationFailed,
    budgetLimited,
    hasMore: Boolean(holdCurrentBatch || (batch?.hasMore && batch?.nextCursor)),
    nextCursor: holdCurrentBatch ? cursor || null : batch?.nextCursor || null,
    cleanupScope: CLEANUP_SCOPE.KVS_ONLY_JIRA_COMMENTS_PRESERVED
  };
}
