import {
  BUDGETS,
  CONTACT_CONFIDENCE,
  CONTACT_KIND,
  CONTACT_ROLE_BASIS,
  ITEM_VERIFICATION_STATUS,
  RESOURCE_TYPE,
  TARGET_USER_NOT_FOUND_GUIDANCE,
  VERIFICATION_SOURCE
} from '../contracts/constants.js';
import { assertSymmetricViewerGate } from '../auth/guard.js';
import { createBudgetController } from './httpClient.js';
import {
  mapConfluencePermissionCheckResponse,
  mapConfluenceViewerPageGateResponse,
  mapJiraBulkPermissionsResponse
} from './errorMapper.js';

const STRICT_NUMERIC_ID_REGEX = /^[1-9]\d{0,18}$/;
const SAFE_SPACE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

function isSafeJiraNumericId(idStr) {
  if (!STRICT_NUMERIC_ID_REGEX.test(idStr)) return false;
  const num = Number(idStr);
  return Number.isSafeInteger(num) && num > 0 && String(num) === idStr;
}

function buildReporterOrManualFallback(reporter) {
  if (reporter && typeof reporter.accountId === 'string' && reporter.accountId.trim()) {
    return {
      contactKind: CONTACT_KIND.INDIVIDUAL_USER,
      accountId: reporter.accountId.trim(),
      roleBasis: CONTACT_ROLE_BASIS.JIRA_ISSUE_REPORTER,
      contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
      jiraIssueAccessVerified: false,
      guidanceText:
        'Suggested contact (manual suggestion — Jira issue access and approval authority are not verified): Jira issue reporter. Grant access natively in Atlassian if appropriate.'
    };
  }
  return {
    contactKind: CONTACT_KIND.MANUAL_ESCALATION_REQUIRED,
    accountId: null,
    roleBasis: CONTACT_ROLE_BASIS.NONE,
    contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
    jiraIssueAccessVerified: false,
    guidanceText:
      'No individual page owner or space admin identified. Escalate to your Confluence space or site administrator to grant access natively.'
  };
}

function buildSiteAdminGuidance() {
  return {
    contactKind: CONTACT_KIND.SITE_ADMIN_GUIDANCE,
    accountId: null,
    roleBasis: CONTACT_ROLE_BASIS.SITE_ADMIN_GUIDANCE,
    contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
    jiraIssueAccessVerified: false,
    guidanceText: TARGET_USER_NOT_FOUND_GUIDANCE
  };
}

async function resolveConfluenceSuggestedContact({
  pageMeta,
  reporter,
  asUserConfluenceClient,
  budgetController,
  spacePermissionCache
}) {
  const ownerId = pageMeta?.ownerId || pageMeta?.authorId || null;
  if (ownerId) {
    return {
      contactKind: CONTACT_KIND.INDIVIDUAL_USER,
      accountId: ownerId,
      roleBasis: CONTACT_ROLE_BASIS.CONFLUENCE_PAGE_OWNER,
      contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
      jiraIssueAccessVerified: false,
      guidanceText:
        'Open this Confluence page to share access with the assignee, or ask the page owner/author (verify approval authority; Jira issue access is not verified), then click Re-verify.'
    };
  }

  const spaceId =
    typeof pageMeta?.spaceId === 'string' && SAFE_SPACE_ID_REGEX.test(pageMeta.spaceId.trim())
      ? pageMeta.spaceId.trim()
      : null;

  if (
    spaceId &&
    typeof asUserConfluenceClient?.getSpacePermissions === 'function' &&
    (spacePermissionCache.has(spaceId) || spacePermissionCache.size < BUDGETS.MAX_SPACES)
  ) {
    let spacePromise = spacePermissionCache.get(spaceId);
    if (!spacePromise) {
      spacePromise = budgetController.executeRequest({
        idempotent: true,
        fn: (signal) => asUserConfluenceClient.getSpacePermissions(spaceId, { signal })
      });
      spacePermissionCache.set(spaceId, spacePromise);
    }

    const spaceRes = await spacePromise;
    if (spaceRes && spaceRes.status === 200 && Array.isArray(spaceRes.body?.results)) {
      const adminEntries = spaceRes.body.results.filter(
        (entry) =>
          entry &&
          entry.operation &&
          (entry.operation.key === 'administer' || entry.operation.key === 'admin')
      );

      const userAdmin = adminEntries.find(
        (entry) =>
          entry.principal?.type === 'user' &&
          typeof entry.principal?.id === 'string' &&
          entry.principal.id.trim()
      );
      if (userAdmin) {
        return {
          contactKind: CONTACT_KIND.INDIVIDUAL_USER,
          accountId: userAdmin.principal.id.trim(),
          roleBasis: CONTACT_ROLE_BASIS.CONFLUENCE_SPACE_ADMIN,
          contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
          jiraIssueAccessVerified: false,
          guidanceText:
            'Open this Confluence page or contact a Confluence space administrator (verify approval authority; Jira issue access is not verified) to grant access natively, then click Re-verify.'
        };
      }

      const groupAdmin = adminEntries.find((entry) => entry.principal?.type === 'group');
      if (groupAdmin) {
        return {
          contactKind: CONTACT_KIND.GROUP_ADMIN_MANUAL,
          accountId: null,
          roleBasis: CONTACT_ROLE_BASIS.CONFLUENCE_SPACE_ADMIN,
          contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
          jiraIssueAccessVerified: false,
          guidanceText:
            'Space administration is managed via a Confluence group. Manage access natively in Confluence Space Permissions (group members are not enumerated).'
        };
      }
    }
  }

  return buildReporterOrManualFallback(reporter);
}

/**
 * Stage 3: Primary Jira issue + viewer-authorized linked Jira issue verification.
 * Uses validated POST /rest/api/3/permissions/check payload format.
 * Enforces symmetric viewer gate; never probes unauthorized issues, rounded unsafe IDs,
 * or arbitrary accounts.
 */
export async function verifyJiraAccess({
  context,
  linkedJiraIssues = [],
  asAppJiraClient,
  budgetController = createBudgetController()
}) {
  const { issueId, assignee, viewerIsAssignee, reporter } = context;

  if (!assignee) {
    return {
      primaryIssueAccess: null,
      jiraItems: linkedJiraIssues.map((item) => ({ ...item }))
    };
  }

  if (viewerIsAssignee) {
    return {
      primaryIssueAccess: {
        status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
        verificationSource: VERIFICATION_SOURCE.JIRA_AS_USER_SELF,
        reasonKey: null,
        actionRef: null
      },
      jiraItems: linkedJiraIssues.map((item) => {
        if (item.viewerAuthorized !== true) {
          return {
            ...item,
            status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED,
            verificationSource: VERIFICATION_SOURCE.VIEWER_GATE_REDACTED,
            reasonKey: null,
            redacted: true,
            suggestedContact: null
          };
        }
        return {
          ...item,
          status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
          verificationSource: VERIFICATION_SOURCE.JIRA_AS_USER_SELF,
          reasonKey: null,
          redacted: false,
          suggestedContact: null
        };
      })
    };
  }

  // Non-assignee path: symmetric viewer gate + safe integer check before single batched asApp() call
  const primaryIdStr = String(issueId ?? '').trim();
  const authorizedIds = [];
  const seenAuthorized = new Set();
  const unsafeIdSet = new Set();

  const primaryGate = assertSymmetricViewerGate({
    viewerIsAssignee: false,
    viewerAuthorized: true, // Proved in Stage 1 via asUser() GET /rest/api/3/issue/{issueId} === 200
    targetAccountId: assignee.accountId,
    issueAssigneeAccountId: assignee.accountId,
    linkedToIssue: true
  });
  if (primaryGate.allowed) {
    if (isSafeJiraNumericId(primaryIdStr)) {
      authorizedIds.push(primaryIdStr);
      seenAuthorized.add(primaryIdStr);
    } else {
      unsafeIdSet.add(primaryIdStr);
    }
  }

  const authorizedLinkedIdSet = new Set();
  for (const item of linkedJiraIssues) {
    const gate = assertSymmetricViewerGate({
      viewerIsAssignee: false,
      viewerAuthorized: item.viewerAuthorized === true,
      targetAccountId: assignee.accountId,
      issueAssigneeAccountId: assignee.accountId,
      linkedToIssue: item.linkedToIssue !== false
    });
    if (gate.allowed && item.resourceId) {
      const idStr = String(item.resourceId).trim();
      if (!isSafeJiraNumericId(idStr)) {
        unsafeIdSet.add(idStr);
        continue;
      }
      authorizedLinkedIdSet.add(idStr);
      if (!seenAuthorized.has(idStr)) {
        seenAuthorized.add(idStr);
        authorizedIds.push(idStr);
      }
    }
  }

  let mapped = new Map();
  if (authorizedIds.length > 0) {
    const bulkPayload = {
      accountId: assignee.accountId,
      projectPermissions: [
        {
          permissions: ['BROWSE_PROJECTS'],
          issues: authorizedIds.map((id) => Number(id))
        }
      ]
    };

    const bulkRes = await budgetController.executeRequest({
      idempotent: true,
      fn: (signal) => asAppJiraClient.checkBulkPermissions(bulkPayload, { signal })
    });

    mapped = mapJiraBulkPermissionsResponse({
      status: bulkRes.status,
      body: bulkRes.body,
      errorType: bulkRes.errorType,
      reasonKey: bulkRes.reasonKey,
      issueIds: authorizedIds
    });
  }

  const primaryMapped = unsafeIdSet.has(primaryIdStr)
    ? {
        status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE,
        verificationSource: VERIFICATION_SOURCE.ERROR,
        reasonKey: 'unsafe_numeric_issue_id'
      }
    : mapped.get(primaryIdStr) || {
        status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_API_ERROR,
        verificationSource: VERIFICATION_SOURCE.ERROR,
        reasonKey: 'missing_primary_verdict'
      };

  const primaryIssueAccess = {
    status: primaryMapped.status,
    verificationSource: primaryMapped.verificationSource,
    reasonKey: primaryMapped.reasonKey,
    actionRef: null
  };

  const jiraItems = linkedJiraIssues.map((item) => {
    const idStr = String(item.resourceId ?? '').trim();
    if (unsafeIdSet.has(idStr)) {
      return {
        ...item,
        status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_MALFORMED_RESPONSE,
        verificationSource: VERIFICATION_SOURCE.ERROR,
        reasonKey: 'unsafe_numeric_issue_id',
        redacted: false,
        suggestedContact: null
      };
    }

    if (!authorizedLinkedIdSet.has(idStr)) {
      return {
        ...item,
        status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED,
        verificationSource: VERIFICATION_SOURCE.VIEWER_GATE_REDACTED,
        reasonKey: null,
        redacted: true,
        suggestedContact: null
      };
    }

    const verdict = mapped.get(idStr);
    let suggestedContact = null;
    if (verdict.status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED) {
      suggestedContact = buildReporterOrManualFallback(reporter);
    } else if (verdict.status === ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND) {
      suggestedContact = buildSiteAdminGuidance();
    }

    return {
      ...item,
      status: verdict.status,
      verificationSource: verdict.verificationSource,
      reasonKey: verdict.reasonKey,
      redacted: false,
      suggestedContact
    };
  });

  return { primaryIssueAccess, jiraItems };
}

/**
 * Stage 4: Confluence supported page verification (resourceType === 'confluence_page' ONLY).
 * Preserves ADR-002 strictly:
 * - Decouples POST /wiki/rest/api/content/{id}/permission/check from asApp() page retrieval.
 * - NEVER calls asApp() GET /wiki/api/v2/pages/{id} and NEVER downgrades a 200 OK verdict.
 * - Enforces symmetric viewer gate (asUser() page GET 200) before any asApp() cross-user check.
 * - Redacts every non-viewer-authorized outcome (F-H1).
 */
export async function verifyConfluencePages({
  context,
  pages = [],
  asUserConfluenceClient,
  asAppConfluenceClient,
  budgetController = createBudgetController(),
  includeSuggestedContact = true
}) {
  const { viewerAccountId, assignee, viewerIsAssignee, reporter } = context;

  const supportedPages = pages.filter((p) => p.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE);
  if (!assignee || supportedPages.length === 0) {
    return {
      confluenceConnected: true,
      items: supportedPages.map((p) => ({ ...p }))
    };
  }

  let confluenceConnected = true;
  const spacePermissionCache = new Map();

  const tasks = supportedPages.map((page) => async () => {
    const pageId = String(page.resourceId ?? '').trim();

    if (!STRICT_NUMERIC_ID_REGEX.test(pageId)) {
      return {
        ...page,
        viewerAuthorized: false,
        status: ITEM_VERIFICATION_STATUS.MALFORMED_URL,
        verificationSource: VERIFICATION_SOURCE.PARSER_STATIC,
        reasonKey: null,
        redacted: true,
        suggestedContact: null
      };
    }

    if (!confluenceConnected) {
      return {
        ...page,
        viewerAuthorized: false,
        status: ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED,
        verificationSource: VERIFICATION_SOURCE.ERROR,
        reasonKey: null,
        redacted: true,
        suggestedContact: null
      };
    }

    if (budgetController.isDeadlineReached() || budgetController.isBudgetExhausted()) {
      budgetController.markDeadlineReached();
      return {
        ...page,
        viewerAuthorized: false,
        status: ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT,
        verificationSource: VERIFICATION_SOURCE.ERROR,
        reasonKey: null,
        redacted: true,
        suggestedContact: null
      };
    }

    // Path A: Viewer IS the assignee — authoritative asUser() self-check
    if (viewerIsAssignee) {
      const selfPayload = {
        subject: { type: 'user', identifier: viewerAccountId },
        operation: 'read'
      };
      const permRes = await budgetController.executeRequest({
        idempotent: true,
        fn: (signal) => asUserConfluenceClient.checkPermission(pageId, selfPayload, { signal })
      });
      const mapped = mapConfluencePermissionCheckResponse({
        status: permRes.status,
        body: permRes.body,
        errorType: permRes.errorType,
        reasonKey: permRes.reasonKey,
        mode: 'asUser',
        viewerAuthorized: false
      });

      if (mapped.status === ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED) {
        confluenceConnected = false;
      }

      if (mapped.status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE) {
        let displayTitle = page.displayTitle;
        if (
          typeof asUserConfluenceClient?.getPage === 'function' &&
          !budgetController.isDeadlineReached() &&
          !budgetController.isBudgetExhausted()
        ) {
          const metaRes = await budgetController.executeRequest({
            idempotent: true,
            fn: (signal) => asUserConfluenceClient.getPage(pageId, { signal })
          });
          if (
            metaRes.status === 200 &&
            typeof metaRes.body?.title === 'string' &&
            metaRes.body.title.trim()
          ) {
            displayTitle = metaRes.body.title.trim();
          }
        }
        return {
          ...page,
          displayTitle,
          viewerAuthorized: true,
          status: ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE,
          verificationSource: mapped.verificationSource,
          reasonKey: null,
          redacted: false,
          suggestedContact: null
        };
      }

      // Whenever viewer has NOT proven read access, redact all page metadata (F-H1)
      return {
        ...page,
        viewerAuthorized: false,
        status: mapped.status,
        verificationSource: mapped.verificationSource,
        reasonKey: null,
        redacted: true,
        suggestedContact: null
      };
    }

    // Path B: Non-assignee viewer
    // F-1 (G11): Do NOT run asApp() cross-user checks or escalate to ACTION_REQUIRED
    // for pages discovered ONLY in visibility-restricted Jira comments where assignee
    // discoverability of the comment itself is unverified.
    if (page.restrictedCommentOnly === true) {
      return {
        ...page,
        viewerAuthorized: false,
        status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED,
        verificationSource: VERIFICATION_SOURCE.VIEWER_GATE_REDACTED,
        reasonKey: null,
        redacted: true,
        suggestedContact: null
      };
    }

    // Step 4B.1 mandatory asUser() viewer authorization & existence gate
    const gateRes = await budgetController.executeRequest({
      idempotent: true,
      fn: (signal) => asUserConfluenceClient.getPage(pageId, { signal })
    });
    const gate = mapConfluenceViewerPageGateResponse({
      status: gateRes.status,
      body: gateRes.body,
      errorType: gateRes.errorType,
      reasonKey: gateRes.reasonKey,
      expectedPageId: pageId
    });

    if (gate.shortCircuitConfluence) {
      confluenceConnected = false;
    }

    if (!gate.authorized) {
      // STOP — 0 asApp() calls when viewer cannot prove page access; always redacted (F-H1)
      return {
        ...page,
        viewerAuthorized: false,
        status: gate.status,
        verificationSource: gate.verificationSource,
        reasonKey: null,
        redacted: true,
        suggestedContact: null
      };
    }

    // Enforce symmetric viewer gate invariant before privileged asApp() call
    const symGate = assertSymmetricViewerGate({
      viewerIsAssignee: false,
      viewerAuthorized: true,
      targetAccountId: assignee.accountId,
      issueAssigneeAccountId: assignee.accountId,
      linkedToIssue: page.linkedToIssue !== false
    });
    if (!symGate.allowed) {
      return {
        ...page,
        viewerAuthorized: false,
        status: ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED,
        verificationSource: VERIFICATION_SOURCE.VIEWER_GATE_REDACTED,
        reasonKey: null,
        redacted: true,
        suggestedContact: null
      };
    }

    // Step 4B.2: Decoupled asApp() POST /wiki/rest/api/content/{id}/permission/check (ADR-002)
    // NEVER calls asApp() GET /wiki/api/v2/pages/{id}; NEVER downgrades a 200 OK verdict!
    const targetPayload = {
      subject: { type: 'user', identifier: assignee.accountId },
      operation: 'read'
    };
    const permRes = await budgetController.executeRequest({
      idempotent: true,
      fn: (signal) => asAppConfluenceClient.checkPermission(pageId, targetPayload, { signal })
    });

    const mapped = mapConfluencePermissionCheckResponse({
      status: permRes.status,
      body: permRes.body,
      errorType: permRes.errorType,
      reasonKey: permRes.reasonKey,
      mode: 'asApp',
      viewerAuthorized: true
    });

    if (mapped.status === ITEM_VERIFICATION_STATUS.CONFLUENCE_NOT_CONNECTED) {
      confluenceConnected = false;
    }

    // Step 4B.3: Optional suggestedContact enrichment (asUser() ONLY, capped at 5 unique spaces)
    let suggestedContact = null;
    if (includeSuggestedContact && mapped.status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED) {
      suggestedContact = await resolveConfluenceSuggestedContact({
        pageMeta: gate.pageMeta,
        reporter,
        asUserConfluenceClient,
        budgetController,
        spacePermissionCache
      });
    } else if (
      includeSuggestedContact &&
      mapped.status === ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND
    ) {
      suggestedContact = buildSiteAdminGuidance();
    }

    return {
      ...page,
      displayTitle: gate.pageMeta.title || page.displayTitle,
      viewerAuthorized: true,
      status: mapped.status,
      verificationSource: mapped.verificationSource,
      reasonKey: mapped.reasonKey,
      redacted: false,
      suggestedContact
    };
  });

  const items = await budgetController.runWithConcurrency(
    tasks,
    budgetController.getMaxConcurrency()
  );

  return { confluenceConnected, items };
}

export async function verifyIssueContext({
  context,
  discovery,
  asAppJiraClient,
  asUserConfluenceClient,
  asAppConfluenceClient,
  budgetController = createBudgetController()
}) {
  const { primaryIssueAccess, jiraItems } = await verifyJiraAccess({
    context,
    linkedJiraIssues: discovery.linkedJiraIssues,
    asAppJiraClient,
    budgetController
  });

  const { confluenceConnected, items: confluenceItems } = await verifyConfluencePages({
    context,
    pages: discovery.confluencePages,
    asUserConfluenceClient,
    asAppConfluenceClient,
    budgetController
  });

  return {
    primaryIssueAccess,
    confluenceConnected,
    items: [
      ...confluenceItems,
      ...jiraItems,
      ...discovery.otherInternalItems,
      ...discovery.externalItems
    ],
    deadlineReached: budgetController.isDeadlineReached(),
    apiCallCount: budgetController.getApiCallCount()
  };
}
