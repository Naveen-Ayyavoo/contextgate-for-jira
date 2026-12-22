import crypto from 'node:crypto';
import api, { route } from '@forge/api';
import ResolverPkg from '@forge/resolver';
import { createKvsStore } from '../remediation/kvsStore.js';
import {
  clearProjectRequestsService,
  getProjectHubDataService
} from '../remediation/projectHubService.js';
import {
  cancelAccessRequestService,
  createAccessRequestService
} from '../remediation/service.js';
import { normalizeSafeError } from '../security/errors.js';
import { logger as defaultLogger } from '../security/logger.js';
import {
  createBudgetController,
  safeParseForgeResponse
} from '../verification/httpClient.js';
import { evaluateIssueReadinessPipeline } from './pipeline.js';

const Resolver = ResolverPkg.default || ResolverPkg;

const JSON_HEADERS = Object.freeze({
  Accept: 'application/json',
  'Content-Type': 'application/json'
});

export function createForgeClients(apiClient = api, routeTag = route) {
  const asUserJiraClient = {
    async getIssue(issueId, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestJira(
          routeTag`/rest/api/3/issue/${issueId}?fields=summary,description,issuelinks,assignee,reporter,project,security`,
          { signal }
        );
      return safeParseForgeResponse(res);
    },
    async getIssueProject(issueId, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestJira(routeTag`/rest/api/3/issue/${issueId}?fields=project`, { signal });
      return safeParseForgeResponse(res);
    },
    async getIssueHubContext(issueId, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestJira(
          routeTag`/rest/api/3/issue/${issueId}?fields=project,issuelinks,description,assignee`,
          {
            signal
          }
        );
      return safeParseForgeResponse(res);
    },
    async getServerInfo({ signal } = {}) {
      const res = await apiClient.asUser().requestJira(routeTag`/rest/api/3/serverInfo`, { signal });
      return safeParseForgeResponse(res);
    },
    async getRemoteLinks(issueId, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestJira(routeTag`/rest/api/3/issue/${issueId}/remotelink`, { signal });
      return safeParseForgeResponse(res);
    },
    async getCommentsPage(issueId, startAt, maxResults, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestJira(
          routeTag`/rest/api/3/issue/${issueId}/comment?orderBy=-created&startAt=${startAt}&maxResults=${maxResults}`,
          { signal }
        );
      return safeParseForgeResponse(res);
    },
    async getMyPermissions(projectId, permissions, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestJira(
          routeTag`/rest/api/3/mypermissions?projectId=${projectId}&permissions=${permissions}`,
          { signal }
        );
      return safeParseForgeResponse(res);
    },
    async postComment(issueId, bodyAdf, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestJira(routeTag`/rest/api/3/issue/${issueId}/comment`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ body: bodyAdf }),
          signal
        });
      return safeParseForgeResponse(res);
    },
    async searchJql(payload, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestJira(routeTag`/rest/api/3/search/jql`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify(payload),
          signal
        });
      return safeParseForgeResponse(res);
    }
  };

  // Privileged asApp Jira client is strictly limited to viewer-gated bulk permissions check
  // (/rest/api/3/permissions/check) and read:jira-user directory verification (/rest/api/3/user/bulk).
  // Never probes issue existence or runs asApp JQL search.
  const asAppJiraClient = {
    async checkBulkPermissions(payload, { signal } = {}) {
      const res = await apiClient.asApp().requestJira(routeTag`/rest/api/3/permissions/check`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(payload),
        signal
      });
      return safeParseForgeResponse(res);
    },
    async getUsersBulk(accountIds, { signal, startAt = 0, maxResults = 50 } = {}) {
      const ids = Array.isArray(accountIds)
        ? accountIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
        : [];
      if (ids.length === 0 || ids.length > 50) {
        return { status: 400, ok: false, errorType: 'INVALID_ACCOUNT_IDS', body: {} };
      }
      const params = new URLSearchParams();
      params.append('startAt', String(Math.max(0, Number.isInteger(startAt) ? startAt : 0)));
      params.append(
        'maxResults',
        String(Math.max(1, Math.min(50, Number.isInteger(maxResults) ? maxResults : 50)))
      );
      for (const id of ids) {
        params.append('accountId', id);
      }
      const res = await apiClient
        .asApp()
        .requestJira(routeTag`/rest/api/3/user/bulk?${params}`, { signal });
      return safeParseForgeResponse(res);
    }
  };

  const asUserConfluenceClient = {
    async getPage(pageId, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestConfluence(routeTag`/wiki/api/v2/pages/${pageId}`, { signal });
      return safeParseForgeResponse(res);
    },
    async checkPermission(pageId, payload, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestConfluence(routeTag`/wiki/rest/api/content/${pageId}/permission/check`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify(payload),
          signal
        });
      return safeParseForgeResponse(res);
    },
    async getSpacePermissions(spaceId, { signal } = {}) {
      const res = await apiClient
        .asUser()
        .requestConfluence(routeTag`/wiki/api/v2/spaces/${spaceId}/permissions?limit=50`, {
          signal
        });
      return safeParseForgeResponse(res);
    }
  };

  // Privileged asApp Confluence client is strictly limited to decoupled permission/check (ADR-002).
  // Never performs app-level page GET, restriction-list inspection, or invoking-user authorize checks.
  const asAppConfluenceClient = {
    async checkPermission(pageId, payload, { signal } = {}) {
      const res = await apiClient
        .asApp()
        .requestConfluence(routeTag`/wiki/rest/api/content/${pageId}/permission/check`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify(payload),
          signal
        });
      return safeParseForgeResponse(res);
    }
  };

  return {
    asUserJiraClient,
    asAppJiraClient,
    asUserConfluenceClient,
    asAppConfluenceClient
  };
}

export function createResolverHandlers({
  apiClient = api,
  routeTag = route,
  kvsStore = createKvsStore(),
  siteHostCache = new Map(),
  log = defaultLogger,
  nowFn = () => Date.now(),
  randomUuid = () => crypto.randomUUID()
} = {}) {
  async function evaluateIssueReadiness(req) {
    const requestId = randomUuid();
    const startedAt = nowFn();
    const budgetController = createBudgetController({ startedAt, nowFn });
    const clients = createForgeClients(apiClient, routeTag);

    try {
      const response = await evaluateIssueReadinessPipeline({
        req,
        ...clients,
        getActionRefSecret: () => kvsStore.getOrCreateActionRefSecret(),
        kvsStore,
        siteHostCache,
        nowFn,
        budgetController
      });
      log.info({
        event: 'evaluate_issue_readiness_completed',
        resolver: 'evaluateIssueReadiness',
        requestId,
        status: 'OK',
        httpStatus: 200,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount(),
        overallStatus: response.overallStatus,
        discoveryStatus: response.discoveryStatus
      });
      return response;
    } catch (err) {
      const safeErr = normalizeSafeError(err);
      log.warn({
        event: 'evaluate_issue_readiness_failed',
        resolver: 'evaluateIssueReadiness',
        requestId,
        status: 'ERROR',
        httpStatus: safeErr.error.httpStatus,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount(),
        errorCode: safeErr.error.code
      });
      return safeErr;
    }
  }

  async function createAccessRequest(req) {
    const logRequestId = randomUuid();
    const startedAt = nowFn();
    const budgetController = createBudgetController({ startedAt, nowFn });
    const clients = createForgeClients(apiClient, routeTag);

    try {
      const response = await createAccessRequestService({
        req,
        ...clients,
        kvsStore,
        siteHostCache,
        nowFn,
        budgetController
      });
      log.info({
        event: 'create_access_request_completed',
        resolver: 'createAccessRequest',
        requestId: response.request?.requestId || logRequestId,
        status: response.duplicate ? 'DUPLICATE' : 'CREATED',
        httpStatus: 200,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount()
      });
      return response;
    } catch (err) {
      const safeErr = normalizeSafeError(err);
      log.warn({
        event: 'create_access_request_failed',
        resolver: 'createAccessRequest',
        requestId: logRequestId,
        status: 'ERROR',
        httpStatus: safeErr.error.httpStatus,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount(),
        errorCode: safeErr.error.code
      });
      return safeErr;
    }
  }

  async function cancelAccessRequest(req) {
    const logRequestId = randomUuid();
    const startedAt = nowFn();
    const budgetController = createBudgetController({ startedAt, nowFn });
    const { asUserJiraClient } = createForgeClients(apiClient, routeTag);

    try {
      const response = await cancelAccessRequestService({
        req,
        asUserJiraClient,
        kvsStore,
        siteHostCache,
        nowFn,
        budgetController
      });
      log.info({
        event: 'cancel_access_request_completed',
        resolver: 'cancelAccessRequest',
        requestId: response.request?.requestId || logRequestId,
        status: 'CANCELLED',
        httpStatus: 200,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount()
      });
      return response;
    } catch (err) {
      const safeErr = normalizeSafeError(err);
      log.warn({
        event: 'cancel_access_request_failed',
        resolver: 'cancelAccessRequest',
        requestId: logRequestId,
        status: 'ERROR',
        httpStatus: safeErr.error.httpStatus,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount(),
        errorCode: safeErr.error.code
      });
      return safeErr;
    }
  }

  async function getProjectHubData(req) {
    const requestId = randomUuid();
    const startedAt = nowFn();
    const budgetController = createBudgetController({ startedAt, nowFn });
    const { asUserJiraClient, asUserConfluenceClient } = createForgeClients(apiClient, routeTag);

    try {
      const response = await getProjectHubDataService({
        req,
        asUserJiraClient,
        asUserConfluenceClient,
        kvsStore,
        siteHostCache,
        nowFn,
        budgetController
      });
      log.info({
        event: 'get_project_hub_data_completed',
        resolver: 'getProjectHubData',
        requestId,
        status: 'OK',
        httpStatus: 200,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount()
      });
      return response;
    } catch (err) {
      const safeErr = normalizeSafeError(err);
      log.warn({
        event: 'get_project_hub_data_failed',
        resolver: 'getProjectHubData',
        requestId,
        status: 'ERROR',
        httpStatus: safeErr.error.httpStatus,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount(),
        errorCode: safeErr.error.code
      });
      return safeErr;
    }
  }

  async function clearProjectRequests(req) {
    const requestId = randomUuid();
    const startedAt = nowFn();
    const budgetController = createBudgetController({ startedAt, nowFn });
    const { asUserJiraClient } = createForgeClients(apiClient, routeTag);

    try {
      const response = await clearProjectRequestsService({
        req,
        asUserJiraClient,
        kvsStore,
        nowFn,
        budgetController
      });
      log.info({
        event: 'clear_project_requests_completed',
        resolver: 'clearProjectRequests',
        requestId,
        status: 'OK',
        httpStatus: 200,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount()
      });
      return response;
    } catch (err) {
      const safeErr = normalizeSafeError(err);
      log.warn({
        event: 'clear_project_requests_failed',
        resolver: 'clearProjectRequests',
        requestId,
        status: 'ERROR',
        httpStatus: safeErr.error.httpStatus,
        durationMs: nowFn() - startedAt,
        apiCallCount: budgetController.getApiCallCount(),
        errorCode: safeErr.error.code
      });
      return safeErr;
    }
  }

  return {
    evaluateIssueReadiness,
    createAccessRequest,
    cancelAccessRequest,
    getProjectHubData,
    clearProjectRequests
  };
}

const defaultHandlers = createResolverHandlers();
const resolver = new Resolver();
resolver.define('evaluateIssueReadiness', defaultHandlers.evaluateIssueReadiness);
resolver.define('createAccessRequest', defaultHandlers.createAccessRequest);
resolver.define('cancelAccessRequest', defaultHandlers.cancelAccessRequest);
resolver.define('getProjectHubData', defaultHandlers.getProjectHubData);
resolver.define('clearProjectRequests', defaultHandlers.clearProjectRequests);

export const handler = resolver.getDefinitions();
