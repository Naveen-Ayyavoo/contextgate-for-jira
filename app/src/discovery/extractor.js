import {
  BUDGETS,
  DISCOVERY_STATUS,
  ITEM_VERIFICATION_STATUS,
  RESOURCE_TYPE
} from '../contracts/constants.js';
import { extractLinksFromAdfWithMeta } from './adfTraverser.js';
import {
  classifyRemoteLinkReference,
  classifyUrlReference
} from './urlClassifier.js';

const STRICT_NUMERIC_ID_REGEX = /^[1-9]\d{0,18}$/;
const RESTRICTED_COMMENT_SOURCE = 'restricted_comment';

function isCommentVisibilityRestricted(comment) {
  if (!comment || typeof comment !== 'object') return false;
  if (comment.jsdPublic === false) return true;
  const vis = comment.visibility;
  if (!vis || typeof vis !== 'object') return false;
  return Object.keys(vis).length > 0;
}

function addProvenance(entry, source, isRestrictedComment) {
  if (isRestrictedComment) {
    entry.hasRestrictedCommentSource = true;
    // Confidentiality (G11): if unrestricted provenance already exists, omit restricted
    // comment provenance so restricted comment presence is not disclosed via sources[].
    if (!entry.hasUnrestrictedSource && !entry.sources.includes(RESTRICTED_COMMENT_SOURCE)) {
      entry.sources.push(RESTRICTED_COMMENT_SOURCE);
    }
    return;
  }

  entry.hasUnrestrictedSource = true;
  // Remove restricted_comment marker once an unrestricted source proves discoverability
  const restrictedIdx = entry.sources.indexOf(RESTRICTED_COMMENT_SOURCE);
  if (restrictedIdx !== -1) {
    entry.sources.splice(restrictedIdx, 1);
  }
  if (typeof source === 'string' && source && !entry.sources.includes(source)) {
    entry.sources.push(source);
  }
}

function finalizeEntryProvenance(entry) {
  const restrictedCommentOnly = Boolean(
    entry.hasRestrictedCommentSource && !entry.hasUnrestrictedSource
  );
  return {
    ...entry,
    restrictedCommentOnly
  };
}

/**
 * Pure Stage 2 deterministic context discovery (zero Forge runtime imports).
 * All network fetches are performed through the injected asUserJiraClient.
 */
export async function discoverIssueContext({
  issue,
  currentSiteHost,
  asUserJiraClient,
  viewerIsAssignee = false
}) {
  const issueId = String(issue?.id ?? '').trim();
  const primaryIssueKey =
    typeof issue?.key === 'string' ? issue.key.trim().toUpperCase() : '';
  const normalizedHost =
    typeof currentSiteHost === 'string' ? currentSiteHost.trim().toLowerCase() : '';

  let remoteLinksFetched = true;
  let commentsTruncated = false;
  let omittedCommentsCount = 0;
  let truncatedLinks = false;
  let omittedLinksCount = 0;
  let adfTruncated = false;
  let restrictedCommentsObserved = false;

  const confluenceMap = new Map();
  const linkedJiraMap = new Map();
  const linkedJiraByKey = new Map();
  const otherInternalMap = new Map();
  const externalMap = new Map();
  const seenExternalKeys = new Set();

  // 1. Seed viewer-authorized linked Jira issues from Stage 1 asUser() issue.fields.issuelinks
  const rawIssueLinks = Array.isArray(issue?.fields?.issuelinks)
    ? issue.fields.issuelinks
    : [];
  for (const link of rawIssueLinks) {
    const linked = link?.inwardIssue || link?.outwardIssue;
    if (!linked || typeof linked !== 'object') continue;

    const linkedId = String(linked.id ?? '').trim();
    const linkedKey =
      typeof linked.key === 'string' ? linked.key.trim().toUpperCase() : '';
    if (!STRICT_NUMERIC_ID_REGEX.test(linkedId) || !linkedKey) continue;
    if (linkedKey === primaryIssueKey || linkedId === issueId) continue;

    if (linkedJiraMap.has(linkedId)) {
      addProvenance(linkedJiraMap.get(linkedId), 'issuelinks', false);
      continue;
    }

    if (linkedJiraMap.size >= BUDGETS.MAX_LINKED_JIRA_ISSUES) {
      truncatedLinks = true;
      omittedLinksCount += 1;
      continue;
    }

    const summary =
      typeof linked.fields?.summary === 'string' && linked.fields.summary.trim()
        ? `${linkedKey}: ${linked.fields.summary.trim()}`
        : linkedKey;

    const entry = {
      resourceType: RESOURCE_TYPE.JIRA_ISSUE,
      resourceSubtype: null,
      resourceId: linkedId,
      issueKey: linkedKey,
      displayTitle: summary,
      canonicalUrl: `https://${normalizedHost}/browse/${linkedKey}`,
      sources: ['issuelinks'],
      hasUnrestrictedSource: true,
      hasRestrictedCommentSource: false,
      viewerAuthorized: true,
      linkedToIssue: true,
      status: null,
      verificationSource: null,
      reasonKey: null,
      redacted: false,
      suggestedContact: null
    };
    linkedJiraMap.set(linkedId, entry);
    linkedJiraByKey.set(linkedKey, entry);
  }

  function recordClassifiedReference(classified, source, isRestrictedComment = false) {
    if (!classified) return;

    // Same-site Jira URL reconciliation: ignore self-link; merge if in issuelinks; else unsupported
    if (classified.jiraIssueKey) {
      const key = classified.jiraIssueKey.toUpperCase();
      if (key === primaryIssueKey) {
        return;
      }
      if (linkedJiraByKey.has(key)) {
        addProvenance(linkedJiraByKey.get(key), source, isRestrictedComment);
        return;
      }
    }

    if (classified.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE && classified.resourceId) {
      const existing = confluenceMap.get(classified.resourceId);
      if (existing) {
        addProvenance(existing, source, isRestrictedComment);
        if (
          !isRestrictedComment &&
          existing.canonicalUrl &&
          existing.canonicalUrl.includes('viewpage.action') &&
          classified.canonicalUrl &&
          classified.canonicalUrl.includes('/wiki/spaces/')
        ) {
          existing.canonicalUrl = classified.canonicalUrl;
        }
        return;
      }

      if (confluenceMap.size >= BUDGETS.MAX_CONFLUENCE_PAGES) {
        truncatedLinks = true;
        omittedLinksCount += 1;
        return;
      }

      const entry = {
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceSubtype: null,
        resourceId: classified.resourceId,
        displayTitle: classified.displayTitle,
        canonicalUrl: classified.canonicalUrl,
        sources: [],
        hasUnrestrictedSource: false,
        hasRestrictedCommentSource: false,
        viewerAuthorized: false,
        linkedToIssue: true,
        status: null,
        verificationSource: null,
        reasonKey: null,
        redacted: false,
        suggestedContact: null
      };
      addProvenance(entry, source, isRestrictedComment);
      confluenceMap.set(classified.resourceId, entry);
      return;
    }

    if (classified.status === ITEM_VERIFICATION_STATUS.EXTERNAL_HOST) {
      seenExternalKeys.add(classified.dedupeKey);
      const existing = externalMap.get(classified.dedupeKey);
      if (existing) {
        addProvenance(existing, source, isRestrictedComment);
        return;
      }
      if (externalMap.size >= BUDGETS.MAX_OTHER_INTERNAL) {
        return;
      }
      const entry = {
        resourceType: RESOURCE_TYPE.EXTERNAL,
        resourceSubtype: null,
        resourceId: null,
        displayTitle: classified.displayTitle,
        canonicalUrl: null,
        sources: [],
        hasUnrestrictedSource: false,
        hasRestrictedCommentSource: false,
        viewerAuthorized: true,
        linkedToIssue: true,
        status: ITEM_VERIFICATION_STATUS.EXTERNAL_HOST,
        verificationSource: classified.verificationSource,
        reasonKey: classified.reasonKey,
        redacted: false,
        suggestedContact: null
      };
      addProvenance(entry, source, isRestrictedComment);
      externalMap.set(classified.dedupeKey, entry);
      return;
    }

    // Other internal items: shortlink, unsupported_internal, malformed
    const existingOther = otherInternalMap.get(classified.dedupeKey);
    if (existingOther) {
      addProvenance(existingOther, source, isRestrictedComment);
      return;
    }

    if (otherInternalMap.size >= BUDGETS.MAX_OTHER_INTERNAL) {
      truncatedLinks = true;
      omittedLinksCount += 1;
      return;
    }

    const entry = {
      resourceType: classified.resourceType,
      resourceSubtype: classified.resourceSubtype || null,
      resourceId: null,
      displayTitle: classified.displayTitle,
      canonicalUrl: classified.canonicalUrl || null,
      sources: [],
      hasUnrestrictedSource: false,
      hasRestrictedCommentSource: false,
      viewerAuthorized: true,
      linkedToIssue: true,
      status: classified.status,
      verificationSource: classified.verificationSource,
      reasonKey: classified.reasonKey || null,
      redacted: false,
      suggestedContact: null
    };
    addProvenance(entry, source, isRestrictedComment);
    otherInternalMap.set(classified.dedupeKey, entry);
  }

  // 2. Fetch Jira Remote Links strictly via asUser()
  try {
    const rlRes = await asUserJiraClient.getRemoteLinks(issueId);
    if (!rlRes || rlRes.status !== 200 || !Array.isArray(rlRes.body)) {
      remoteLinksFetched = false;
    } else {
      for (const rl of rlRes.body) {
        if (!rl || typeof rl !== 'object') continue;
        const classified = classifyRemoteLinkReference({
          url: rl.object?.url,
          globalId: rl.globalId,
          currentSiteHost: normalizedHost
        });
        recordClassifiedReference(classified, 'remotelink', false);
      }
    }
  } catch {
    remoteLinksFetched = false;
  }

  // 3. Traverse issue description ADF with explicit depth-truncation tracking (G12)
  const descResult = extractLinksFromAdfWithMeta(issue?.fields?.description, 'description');
  if (descResult.truncated) {
    adfTruncated = true;
  }
  for (const dl of descResult.links) {
    const classified = classifyUrlReference(dl.url, normalizedHost);
    recordClassifiedReference(classified, dl.source, false);
  }

  // 4. Paginated Jira comments strictly via asUser() (max 2 pages = 100 latest comments)
  let fetchedCommentsCount = 0;
  let totalComments = 0;
  for (let page = 0; page < BUDGETS.MAX_COMMENT_PAGES; page += 1) {
    const startAt = page * BUDGETS.COMMENT_PAGE_SIZE;
    let commentRes;
    try {
      commentRes = await asUserJiraClient.getCommentsPage(
        issueId,
        startAt,
        BUDGETS.COMMENT_PAGE_SIZE
      );
    } catch {
      commentsTruncated = true;
      break;
    }

    if (
      !commentRes ||
      commentRes.status !== 200 ||
      !commentRes.body ||
      typeof commentRes.body !== 'object' ||
      !Array.isArray(commentRes.body.comments) ||
      !Number.isInteger(commentRes.body.total) ||
      commentRes.body.total < 0
    ) {
      commentsTruncated = true;
      break;
    }

    const batch = commentRes.body.comments;
    totalComments = commentRes.body.total;
    fetchedCommentsCount += batch.length;

    for (const comment of batch) {
      if (!comment || typeof comment !== 'object') continue;
      const isRestricted = isCommentVisibilityRestricted(comment);
      if (isRestricted) {
        restrictedCommentsObserved = true;
      }
      const commentId = String(comment.id ?? 'unknown');
      const sourcePrefix = isRestricted ? RESTRICTED_COMMENT_SOURCE : `comment:${commentId}`;
      const commentResult = extractLinksFromAdfWithMeta(comment.body, sourcePrefix);
      if (commentResult.truncated) {
        adfTruncated = true;
      }
      for (const cl of commentResult.links) {
        const classified = classifyUrlReference(cl.url, normalizedHost);
        recordClassifiedReference(
          classified,
          isRestricted ? RESTRICTED_COMMENT_SOURCE : cl.source,
          isRestricted
        );
      }
    }

    if (fetchedCommentsCount >= totalComments || batch.length < BUDGETS.COMMENT_PAGE_SIZE) {
      break;
    }
  }

  if (totalComments > fetchedCommentsCount) {
    commentsTruncated = true;
    omittedCommentsCount = totalComments - fetchedCommentsCount;
  }

  const confluencePages = Array.from(confluenceMap.values()).map(finalizeEntryProvenance);
  const linkedJiraIssues = Array.from(linkedJiraMap.values()).map(finalizeEntryProvenance);
  const otherInternalItems = Array.from(otherInternalMap.values()).map(finalizeEntryProvenance);
  const externalItems = Array.from(externalMap.values()).map(finalizeEntryProvenance);

  // Count internal references discovered ONLY in visibility-restricted comments (G11)
  const restrictedOnlyLinksCount = [...confluencePages, ...linkedJiraIssues, ...otherInternalItems]
    .filter((item) => item.restrictedCommentOnly === true)
    .length;

  const hasUnverifiedRestrictedOnlyLinks = !viewerIsAssignee && restrictedOnlyLinksCount > 0;

  const discoveryComplete =
    remoteLinksFetched &&
    !commentsTruncated &&
    !truncatedLinks &&
    !adfTruncated &&
    !hasUnverifiedRestrictedOnlyLinks;

  return {
    confluencePages,
    linkedJiraIssues,
    otherInternalItems,
    externalItems,
    externalSkippedCount: seenExternalKeys.size,
    remoteLinksFetched,
    commentsTruncated,
    omittedCommentsCount,
    truncatedLinks,
    omittedLinksCount,
    adfTruncated,
    restrictedCommentsObserved,
    restrictedOnlyLinksCount,
    discoveryComplete,
    discoveryStatus: discoveryComplete
      ? DISCOVERY_STATUS.COMPLETE
      : DISCOVERY_STATUS.PARTIAL
  };
}
