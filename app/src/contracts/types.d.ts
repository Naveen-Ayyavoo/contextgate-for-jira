export type ItemVerificationStatus =
  | 'CONFIRMED_ACCESSIBLE'
  | 'CONFIRMED_RESTRICTED'
  | 'TARGET_USER_NOT_FOUND'
  | 'UNVERIFIABLE_APP_RESTRICTED'
  | 'UNVERIFIABLE_VIEWER_RESTRICTED'
  | 'NOT_FOUND_OR_INACCESSIBLE'
  | 'UNRESOLVED_SHORTLINK'
  | 'UNSUPPORTED_RESOURCE_TYPE'
  | 'MALFORMED_URL'
  | 'EXTERNAL_HOST'
  | 'CONFLUENCE_NOT_CONNECTED'
  | 'CHECK_FAILED_AUTH'
  | 'CHECK_FAILED_INSUFFICIENT_AUTHORITY'
  | 'CHECK_FAILED_MALFORMED_RESPONSE'
  | 'CHECK_FAILED_TIMEOUT'
  | 'CHECK_FAILED_API_ERROR';

export type OverallReadinessStatus =
  | 'NO_ASSIGNEE'
  | 'ACTION_REQUIRED'
  | 'NEEDS_VERIFICATION'
  | 'NO_LINKED_CONTEXT'
  | 'READY';

export type DiscoveryStatus = 'COMPLETE' | 'PARTIAL';

export type RequestStatus =
  | 'OPEN'
  | 'REVERIFIED_RESOLVED'
  | 'SUPERSEDED'
  | 'CANCELLED';

export type CommentState =
  | 'NOT_REQUESTED'
  | 'PENDING_POST'
  | 'POSTED'
  | 'SKIPPED_NO_PERMISSION'
  | 'FAILED_DEFINITE'
  | 'UNCERTAIN_TIMEOUT';

export type SafeErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'STALE_ACTION'
  | 'ASSIGNEE_CHANGED'
  | 'LINK_REMOVED'
  | 'ALREADY_ACCESSIBLE'
  | 'RESOURCE_NOT_BLOCKED_OR_MISSING'
  | 'STATE_CONFLICT'
  | 'INTERNAL_ERROR';

export interface SafeErrorResponse {
  ok: false;
  error: {
    httpStatus: number;
    code: SafeErrorCode;
    message: string;
  };
}

export interface SuggestedContact {
  contactKind:
    | 'individual_user'
    | 'group_admin_manual'
    | 'site_admin_guidance'
    | 'manual_escalation_required';
  roleBasis:
    | 'confluence_page_owner'
    | 'confluence_space_admin'
    | 'jira_issue_reporter'
    | 'site_admin_guidance'
    | 'none';
  contactConfidence: 'SUGGESTED_ONLY';
  jiraIssueAccessVerified: boolean;
  guidanceText: string;
}

export interface VerificationCoverage {
  discoveredInternalCount: number;
  verifiedAccessibleCount: number;
  confirmedBlockedCount: number;
  unverifiableOrUnsupportedCount: number;
  failedOrTimeoutCount: number;
  externalSkippedCount: number;
  remoteLinksFetched: boolean;
  commentsTruncated: boolean;
  omittedCommentsCount: number;
  truncatedLinks: boolean;
  omittedLinksCount: number;
  adfTruncated: boolean;
  restrictedCommentsObserved: boolean;
  restrictedOnlyLinksCount: number;
  deadlineReached: boolean;
}

export interface ReadinessItem {
  resourceType:
    | 'confluence_page'
    | 'jira_issue'
    | 'confluence_shortlink'
    | 'unsupported_internal'
    | 'malformed'
    | 'external';
  resourceSubtype: string | null;
  resourceId: string | null;
  sources: string[];
  status: ItemVerificationStatus;
  verificationSource:
    | 'confluence_permission_check_asApp'
    | 'confluence_permission_check_asUser_self'
    | 'jira_bulk_permissions_asApp'
    | 'jira_asUser_self'
    | 'viewer_gate_redacted'
    | 'parser_static'
    | 'error';
  reasonKey: string | null;
  redacted: boolean;
  displayTitle: string;
  canonicalUrl: string | null;
  suggestedContact: SuggestedContact | null;
  actionRef: string | null;
}

export interface PrimaryIssueAccess {
  status: ItemVerificationStatus;
  verificationSource: 'jira_bulk_permissions_asApp' | 'jira_asUser_self' | 'error';
  reasonKey: string | null;
  actionRef: string | null;
}

export interface AccessRequestView {
  requestId: string;
  version: number;
  resourceType: 'confluence_page' | 'jira_issue' | 'primary_jira_issue';
  displayTitle: string;
  redacted: boolean;
  status: RequestStatus;
  supersededReason: 'ASSIGNEE_CHANGED' | 'LINK_REMOVED' | null;
  commentState: CommentState;
  notificationDeliveryVerified: false;
  linkNotInViewerDiscovery: boolean;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  canCancel: boolean;
}

export interface RequestReconciliationMeta {
  complete: boolean;
  truncated: boolean;
  budgetLimited: boolean;
  scannedCount: number;
  reconciledOpsCount: number;
  skippedReconciliationCount: number;
}

export interface IssueReadinessResponse {
  checkedAt: string;
  claimScope: 'DISCOVERED_SAME_SITE_LINKED_CONTEXT';
  issueKey: string;
  assignee: { accountId: string; displayName: string } | null;
  viewerIsAssignee: boolean;
  overallStatus: OverallReadinessStatus;
  discoveryStatus: DiscoveryStatus;
  confluenceConnected: boolean;
  primaryIssueAccess: PrimaryIssueAccess | null;
  coverage: VerificationCoverage;
  items: ReadinessItem[];
  openRequests: AccessRequestView[];
  requestReconciliation: RequestReconciliationMeta;
}

export interface ProjectRequestSummary {
  requestId: string;
  issueKey: string;
  resourceTypeLabel: 'Confluence Page' | 'Linked Jira Issue' | 'Primary Jira Issue';
  status: RequestStatus;
  commentState: CommentState;
  createdAt: string;
  updatedAt: string;
}
