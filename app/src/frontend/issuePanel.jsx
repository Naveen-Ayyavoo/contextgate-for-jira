import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Box,
  Button,
  Checkbox,
  Heading,
  Icon,
  Inline,
  Link,
  Lozenge,
  Pressable,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  xcss
} from '@forge/react';
import { invoke } from '@forge/bridge';
import {
  BUDGETS,
  COMMENT_STATE,
  DISCOVERY_STATUS,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  PRODUCT_BRAND,
  REQUEST_STATUS,
  RESOURCE_TYPE
} from '../contracts/constants.js';
import {
  buildRequestReconciliationNotice,
  createReverifyGuard,
  formatAccessRequestForDisplay,
  formatCheckedAt,
  formatResourceForDisplay,
  getOverallStatusDisplay,
  groupReadinessItems,
  parseMutationResponse,
  parseResolverResponse
} from './issuePanelModel.js';
import {
  ItemStatusBadge,
  RequestStatusBadge
} from './components/StatusBadge.jsx';
import { CoverageSummary } from './components/CoverageSummary.jsx';

const rowBoxStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150'
});

const compactRowBoxStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  paddingBlock: 'space.100',
  paddingInline: 'space.150'
});

const blockedRowBoxStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border.danger',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150'
});

const attentionRowBoxStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border.warning',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150'
});

const primaryRowBoxStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  paddingBlock: 'space.100',
  paddingInline: 'space.150'
});

const metaBarStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150'
});

const composerBoxStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.small',
  padding: 'space.150'
});

const resolvedRequestBoxStyles = xcss({
  backgroundColor: 'color.background.success',
  borderColor: 'color.border.success',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150'
});

const dividerStyles = xcss({
  borderTopWidth: 'border.width',
  borderTopStyle: 'solid',
  borderTopColor: 'color.border',
  paddingTop: 'space.100'
});

const subtleSectionDividerStyles = xcss({
  borderTopWidth: 'border.width',
  borderTopStyle: 'solid',
  borderTopColor: 'color.border'
});

const cancelRequestButtonStyles = xcss({
  backgroundColor: 'color.background.danger',
  borderColor: 'color.border.danger',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.small',
  paddingBlock: 'space.075',
  paddingInline: 'space.150',
  ':hover': {
    backgroundColor: 'color.background.danger.hovered'
  },
  ':active': {
    backgroundColor: 'color.background.danger.hovered'
  }
});

const cancelRequestButtonDisabledStyles = xcss({
  backgroundColor: 'color.background.disabled',
  borderColor: 'color.border.disabled',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.small',
  paddingBlock: 'space.075',
  paddingInline: 'space.150'
});

const getResourceIconMeta = (item, isRedacted) => {
  if (isRedacted || item.status === ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE) {
    return {
      glyph: 'lock-locked',
      color:
        item.status === ITEM_VERIFICATION_STATUS.NOT_FOUND_OR_INACCESSIBLE
          ? 'color.text.warning'
          : 'color.text.subtle'
    };
  }
  if (item.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE) {
    return { glyph: 'page', color: 'color.text.subtle' };
  }
  if (item.resourceType === RESOURCE_TYPE.JIRA_ISSUE) {
    return { glyph: 'work-item', color: 'color.text.subtle' };
  }
  return { glyph: 'link', color: 'color.text.subtle' };
};

const getPrimaryIconMeta = (status) => {
  if (status === ITEM_VERIFICATION_STATUS.CONFIRMED_ACCESSIBLE) {
    return { glyph: 'status-success', color: 'color.text.success' };
  }
  if (
    status === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED ||
    status === ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND
  ) {
    return { glyph: 'status-error', color: 'color.text.danger' };
  }
  return { glyph: 'status-warning', color: 'color.text.warning' };
};

const RequestAccessComposer = ({
  actionRef,
  isOpen,
  onToggle,
  onSubmit,
  isMutating
}) => {
  const [postComment, setPostComment] = useState(false);

  // Always reset opt-in Jira comment checkbox when composer closes
  useEffect(() => {
    if (!isOpen) {
      setPostComment(false);
    }
  }, [isOpen]);

  if (!actionRef) return null;

  if (!isOpen) {
    return (
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Button appearance="primary" isDisabled={isMutating} onClick={onToggle}>
          Request Access
        </Button>
        <Text size="small" color="color.text.subtle">
          Governed access request
        </Text>
      </Inline>
    );
  }

  return (
    <Box xcss={composerBoxStyles}>
      <Stack space="space.100">
        <Text size="small" weight="semibold">
          Governed Access Request
        </Text>
        <Text size="small" color="color.text.subtle">
          Saves a duplicate-safe request bound to this issue and current assignee. Permissions are
          never granted automatically; an authorized owner grants access natively in Atlassian,
          then Re-verify confirms resolution.
        </Text>
        <Checkbox
          label="Also post audience-safe Jira comment (visible to all issue viewers; notification delivery is not guaranteed)"
          isChecked={postComment}
          isDisabled={isMutating}
          onChange={(e) => setPostComment(Boolean(e?.target?.checked))}
        />
        {postComment ? (
          <Text size="small" color="color.text.subtle">
            Neutral comment includes only an opaque reference ID and generic resource type (never
            page titles, URLs, space names, linked issue keys, or free-text notes).
          </Text>
        ) : null}
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Button
            appearance="primary"
            isDisabled={isMutating}
            onClick={() => onSubmit(actionRef, postComment)}
          >
            {isMutating ? 'Submitting...' : 'Submit Request'}
          </Button>
          <Button appearance="subtle" isDisabled={isMutating} onClick={onToggle}>
            Dismiss
          </Button>
        </Inline>
      </Stack>
    </Box>
  );
};

const LifecycleRow = ({ label, statusLabel, appearance = 'default', note = null }) => (
  <Stack space="space.025">
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Text size="small" color="color.text.subtle">
        {label}
      </Text>
      <Lozenge appearance={appearance}>{statusLabel}</Lozenge>
    </Inline>
    {note ? (
      <Text size="small" color="color.text.subtlest">
        {note}
      </Text>
    ) : null}
  </Stack>
);

const SavedRequestDetails = ({ request, onCancelRequest, isMutating }) => {
  const view = formatAccessRequestForDisplay(request);
  const isResolved = request.status === REQUEST_STATUS.REVERIFIED_RESOLVED;
  const showCommentDetail =
    request.commentState && request.commentState !== COMMENT_STATE.NOT_REQUESTED;

  return (
    <Box xcss={isResolved ? resolvedRequestBoxStyles : rowBoxStyles}>
      <Stack space="space.100">
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Inline space="space.075" alignBlock="center" shouldWrap>
            <Text weight="semibold">{view.title}</Text>
            <Text size="small" color="color.text.subtle">
              {view.typeLabel}
            </Text>
          </Inline>
          <RequestStatusBadge status={request.status} />
        </Inline>

        <Stack space="space.075">
          <LifecycleRow
            label="Request Saved"
            statusLabel={view.requestSavedStatus.label}
            appearance={view.requestSavedStatus.appearance}
            note="Does not grant access or resolve blockers"
          />
          <LifecycleRow
            label="Jira Comment"
            statusLabel={view.commentDisplay.label}
            appearance={view.commentDisplay.appearance || 'default'}
            note={showCommentDetail ? view.commentDisplay.detail : null}
          />
          <LifecycleRow
            label="Notification Delivery"
            statusLabel={view.notificationStatus.label}
            appearance={view.notificationStatus.appearance}
            note="Jira does not confirm delivery"
          />
          <LifecycleRow
            label="Access Verification"
            statusLabel={view.verificationStatus.label}
            appearance={view.verificationStatus.appearance}
            note={view.verificationHint}
          />
        </Stack>

        {view.absenceNotice ? (
          <Text size="small" color="color.text.warning">
            Note: {view.absenceNotice}
          </Text>
        ) : null}

        <Box xcss={dividerStyles}>
          <Stack space="space.075">
            <Inline spread="space-between" alignBlock="center" space="space.100" shouldWrap>
              <Text size="small" color="color.text.subtlest">
                Ref: {view.requestId}
              </Text>
              <Text size="small" color="color.text.subtlest">
                Updated: {view.updatedAtLabel}
              </Text>
            </Inline>

            {view.canCancel ? (
              <Inline alignInline="end" alignBlock="center" grow="fill">
                <Pressable
                  isDisabled={isMutating}
                  xcss={isMutating ? cancelRequestButtonDisabledStyles : cancelRequestButtonStyles}
                  onClick={() => onCancelRequest(view.requestId, view.version)}
                >
                  <Text
                    size="small"
                    weight="semibold"
                    color={isMutating ? 'color.text.disabled' : 'color.text.danger'}
                  >
                    {isMutating ? 'Updating...' : 'Cancel Request'}
                  </Text>
                </Pressable>
              </Inline>
            ) : null}
          </Stack>
        </Box>
      </Stack>
    </Box>
  );
};

const ResourceRow = ({
  item,
  variant = 'accessible',
  itemKey,
  openComposerKey,
  onToggleComposer,
  onCreateRequest,
  isMutating
}) => {
  const view = formatResourceForDisplay(item);
  const iconMeta = getResourceIconMeta(item, view.isRedacted);

  if (variant === 'accessible') {
    return (
      <Box xcss={compactRowBoxStyles}>
        <Inline spread="space-between" alignBlock="center" space="space.100" shouldWrap>
          <Inline space="space.075" alignBlock="center" shouldWrap>
            <Icon glyph={iconMeta.glyph} size="small" color={iconMeta.color} label="" />
            <Stack space="space.0">
              {view.safeHref ? (
                <Link href={view.safeHref} openNewTab>
                  {view.title}
                </Link>
              ) : (
                <Text size="small" weight="medium">
                  {view.title}
                </Text>
              )}
              <Text size="small" color="color.text.subtle">
                {view.typeLabel}
              </Text>
            </Stack>
          </Inline>
          <Inline space="space.050" alignBlock="center">
            <Icon glyph="status-success" size="small" color="color.text.success" label="" />
            <Text size="small" color="color.text.success" weight="medium">
              Accessible
            </Text>
          </Inline>
        </Inline>
      </Box>
    );
  }

  const isBlocked = variant === 'blocked';
  const boxStyle = isBlocked ? blockedRowBoxStyles : attentionRowBoxStyles;

  return (
    <Box xcss={boxStyle}>
      <Stack space="space.100">
        <Stack space="space.050">
          <Inline space="space.075" alignBlock="start" shouldWrap>
            <Icon glyph={iconMeta.glyph} size="small" color={iconMeta.color} label="" />
            <Stack space="space.025">
              {view.safeHref ? (
                <Link href={view.safeHref} openNewTab>
                  {view.title}
                </Link>
              ) : (
                <Text weight="semibold">{view.title}</Text>
              )}
              <Text size="small" color="color.text.subtle">
                {view.typeLabel}
              </Text>
            </Stack>
          </Inline>

          <Inline space="space.100" alignBlock="center" shouldWrap>
            <ItemStatusBadge status={item.status} />
          </Inline>

          <Text size="small" color="color.text.subtle">
            {view.statusDisplay.explanation}
          </Text>
        </Stack>

        {view.guidance ? (
          <Box xcss={dividerStyles}>
            <Text size="small">
              Next step: {view.guidance}
            </Text>
          </Box>
        ) : null}

        {item.actionRef ? (
          <Box xcss={dividerStyles}>
            <RequestAccessComposer
              actionRef={item.actionRef}
              isOpen={openComposerKey === itemKey}
              onToggle={() => onToggleComposer(itemKey)}
              onSubmit={onCreateRequest}
              isMutating={isMutating}
            />
          </Box>
        ) : null}
      </Stack>
    </Box>
  );
};

const SectionHeader = ({ title, count, badgeAppearance }) => (
  <Inline space="space.075" alignBlock="center">
    <Heading as="h4" size="xsmall">
      {title}
    </Heading>
    <Badge appearance={badgeAppearance}>{count}</Badge>
  </Inline>
);

const ResourceSection = ({
  title,
  items,
  variant,
  badgeAppearance,
  openComposerKey,
  onToggleComposer,
  onCreateRequest,
  isMutating
}) => {
  if (!items || items.length === 0) return null;
  return (
    <Stack space="space.100">
      <SectionHeader title={title} count={items.length} badgeAppearance={badgeAppearance} />
      <Stack space={variant === 'accessible' ? 'space.075' : 'space.100'}>
        {items.map((item, idx) => {
          const itemKey = `${item.resourceType}-${item.resourceId || item.displayTitle}-${idx}`;
          return (
            <ResourceRow
              key={itemKey}
              item={item}
              variant={variant}
              itemKey={itemKey}
              openComposerKey={openComposerKey}
              onToggleComposer={onToggleComposer}
              onCreateRequest={onCreateRequest}
              isMutating={isMutating}
            />
          );
        })}
      </Stack>
    </Stack>
  );
};

const TrackedRequestsSection = ({
  requests,
  requestReconciliation,
  onCancelRequest,
  isMutating
}) => {
  const reconciliationNotice = buildRequestReconciliationNotice(requestReconciliation);
  const hasRequests = Array.isArray(requests) && requests.length > 0;
  if (!hasRequests && !reconciliationNotice) return null;

  return (
    <Stack space="space.100">
      <SectionHeader
        title="Saved Access Requests"
        count={hasRequests ? requests.length : 0}
        badgeAppearance="information"
      />
      {reconciliationNotice ? (
        <SectionMessage
          title={reconciliationNotice.title}
          appearance={reconciliationNotice.appearance}
        >
          <Text size="small">{reconciliationNotice.message}</Text>
        </SectionMessage>
      ) : null}
      {hasRequests ? (
        <Stack space="space.100">
          {requests.map((req) => (
            <SavedRequestDetails
              key={req.requestId}
              request={req}
              onCancelRequest={onCancelRequest}
              isMutating={isMutating}
            />
          ))}
        </Stack>
      ) : null}
    </Stack>
  );
};

const IssuePanelApp = () => {
  const [viewState, setViewState] = useState({ kind: 'LOADING', data: null, error: null });
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [cooldownActive, setCooldownActive] = useState(false);
  const [openComposerKey, setOpenComposerKey] = useState(null);
  const [isMutating, setIsMutating] = useState(false);
  const [mutationBanner, setMutationBanner] = useState(null);

  const guardRef = useRef(null);
  if (!guardRef.current) {
    guardRef.current = createReverifyGuard({ cooldownMs: BUDGETS.REVERIFY_COOLDOWN_MS });
  }
  const cooldownTimerRef = useRef(null);
  const mutationInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const rem = guardRef.current.remainingCooldownMs();
    if (rem > 0 && !guardRef.current.isInFlight()) {
      setCooldownActive(true);
      cooldownTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCooldownActive(false);
      }, rem);
    } else if (rem === 0) {
      setCooldownActive(false);
    }
    return () => {
      mountedRef.current = false;
      if (cooldownTimerRef.current) {
        clearTimeout(cooldownTimerRef.current);
      }
    };
  }, []);

  const runEvaluation = useCallback(async ({ isManual = false, bypassCooldown = false } = {}) => {
    const guard = guardRef.current;
    if (!guard.tryStart({ bypassCooldown })) {
      return;
    }

    if (isManual) {
      setIsRefreshing(true);
    } else {
      setViewState((prev) =>
        prev.kind === 'LOADED' ? prev : { kind: 'LOADING', data: null, error: null }
      );
    }

    try {
      const raw = await invoke('evaluateIssueReadiness', {});
      if (!mountedRef.current) return;

      const parsed = parseResolverResponse(raw);
      if (parsed.kind === 'LOADED') {
        setViewState({ kind: 'LOADED', data: parsed.data, error: null });
      } else {
        setViewState({ kind: 'ERROR', data: null, error: parsed });
      }
    } catch {
      if (!mountedRef.current) return;
      setViewState({
        kind: 'ERROR',
        data: null,
        error: {
          errorCategory: 'RUNTIME_ERROR',
          title: `${PRODUCT_BRAND.NAME} check failed`,
          message: `Could not reach ${PRODUCT_BRAND.NAME}. Refresh the page or click Re-verify.`
        }
      });
    } finally {
      guard.finish();
      if (mountedRef.current) {
        setIsRefreshing(false);
        setCooldownActive(true);
        if (cooldownTimerRef.current) {
          clearTimeout(cooldownTimerRef.current);
        }
        cooldownTimerRef.current = setTimeout(() => {
          if (mountedRef.current) {
            setCooldownActive(false);
          }
        }, BUDGETS.REVERIFY_COOLDOWN_MS);
      }
    }
  }, []);

  useEffect(() => {
    runEvaluation({ isManual: false });
  }, [runEvaluation]);

  const handleReverify = useCallback(() => {
    setOpenComposerKey(null);
    setMutationBanner(null);
    runEvaluation({ isManual: true });
  }, [runEvaluation]);

  const handleToggleComposer = useCallback((key) => {
    setOpenComposerKey((prev) => (prev === key ? null : key));
  }, []);

  const handleCreateRequest = useCallback(
    async (actionRef, postComment) => {
      if (mutationInFlightRef.current || guardRef.current.isInFlight()) return;
      mutationInFlightRef.current = true;
      setIsMutating(true);
      setMutationBanner(null);

      try {
        const raw = await invoke('createAccessRequest', {
          actionRef,
          postComment: Boolean(postComment)
        });
        if (!mountedRef.current) return;

        const parsed = parseMutationResponse(raw, 'create');
        setMutationBanner(parsed);
        setOpenComposerKey(null);

        if (parsed.shouldRefresh) {
          await runEvaluation({ isManual: false, bypassCooldown: true });
        }
      } catch {
        if (!mountedRef.current) return;
        setMutationBanner({
          kind: 'ERROR',
          appearance: 'error',
          title: 'Access request failed',
          message: `Could not reach ${PRODUCT_BRAND.NAME}. Click Re-verify and try again.`
        });
      } finally {
        mutationInFlightRef.current = false;
        if (mountedRef.current) {
          setIsMutating(false);
        }
      }
    },
    [runEvaluation]
  );

  const handleCancelRequest = useCallback(
    async (requestId, expectedVersion) => {
      if (mutationInFlightRef.current || guardRef.current.isInFlight()) return;
      mutationInFlightRef.current = true;
      setIsMutating(true);
      setMutationBanner(null);

      try {
        const raw = await invoke('cancelAccessRequest', {
          requestId,
          expectedVersion
        });
        if (!mountedRef.current) return;

        const parsed = parseMutationResponse(raw, 'cancel');
        setMutationBanner(parsed);

        if (parsed.shouldRefresh) {
          await runEvaluation({ isManual: false, bypassCooldown: true });
        }
      } catch {
        if (!mountedRef.current) return;
        setMutationBanner({
          kind: 'ERROR',
          appearance: 'error',
          title: 'Unable to cancel request',
          message: `Could not reach ${PRODUCT_BRAND.NAME}. Click Re-verify and try again.`
        });
      } finally {
        mutationInFlightRef.current = false;
        if (mountedRef.current) {
          setIsMutating(false);
        }
      }
    },
    [runEvaluation]
  );

  const isBusy = isMutating || isRefreshing;
  const reverifyDisabled =
    isBusy || cooldownActive || viewState.kind === 'LOADING';

  if (viewState.kind === 'LOADING') {
    return (
      <Box xcss={metaBarStyles}>
        <Inline space="space.150" alignBlock="center">
          <Spinner size="small" label="Verifying context readiness" />
          <Text size="small">Checking assignee access to primary issue and linked context...</Text>
        </Inline>
      </Box>
    );
  }

  if (viewState.kind === 'ERROR') {
    const err = viewState.error;
    const isWarning = err?.errorCategory === 'TIMEOUT' || err?.errorCategory === 'CONFLICT';
    return (
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Inline space="space.075" alignBlock="center">
            <Icon glyph="shield" size="small" color="color.text.brand" label="" />
            <Heading as="h3" size="small">
              Context readiness
            </Heading>
          </Inline>
          <Button
            appearance="default"
            iconBefore="refresh"
            isDisabled={reverifyDisabled}
            onClick={handleReverify}
          >
            {isRefreshing ? 'Checking...' : 'Re-verify'}
          </Button>
        </Inline>
        <SectionMessage
          title={err?.title || 'Context readiness check failed'}
          appearance={isWarning ? 'warning' : 'error'}
        >
          <Text size="small">{err?.message || 'Unable to verify context readiness.'}</Text>
        </SectionMessage>
        {cooldownActive ? (
          <Text size="small" color="color.text.subtle">
            Ready to re-verify in a moment...
          </Text>
        ) : null}
      </Stack>
    );
  }

  const data = viewState.data;
  const overallDisplay = getOverallStatusDisplay(data.overallStatus);
  const grouped = groupReadinessItems(data.items);
  const savedRequests = Array.isArray(data.openRequests) ? data.openRequests : [];

  const isCompactReady = data.overallStatus === OVERALL_READINESS_STATUS.READY;
  const isDiscoveryComplete = data.discoveryStatus === DISCOVERY_STATUS.COMPLETE;
  const primaryStatus = data.primaryIssueAccess?.status || null;
  const primaryActionRef = data.primaryIssueAccess?.actionRef || null;
  const primaryBlocked =
    primaryStatus === ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED ||
    primaryStatus === ITEM_VERIFICATION_STATUS.TARGET_USER_NOT_FOUND;
  const primaryIconMeta = primaryStatus ? getPrimaryIconMeta(primaryStatus) : null;
  const hasRedactedItems = (Array.isArray(data.items) ? data.items : []).some(
    (item) => formatResourceForDisplay(item).isRedacted
  );
  const hasLinkedContent =
    data.overallStatus !== OVERALL_READINESS_STATUS.NO_ASSIGNEE &&
    (grouped.blocked.length > 0 ||
      grouped.attention.length > 0 ||
      grouped.accessible.length > 0 ||
      grouped.external.length > 0);
  const hasRequestsOrNotice =
    savedRequests.length > 0 ||
    buildRequestReconciliationNotice(data.requestReconciliation) !== null;

  return (
    <Stack space={isCompactReady ? 'space.150' : 'space.200'}>
      {/* Compact Brand Header + Secondary Re-verify */}
      <Stack space="space.100">
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Inline space="space.075" alignBlock="center">
            <Icon glyph="shield" size="small" color="color.text.brand" label="" />
            <Heading as="h3" size="small">
              Context readiness
            </Heading>
          </Inline>
          <Button
            appearance="default"
            iconBefore="refresh"
            isDisabled={reverifyDisabled}
            onClick={handleReverify}
          >
            {isRefreshing ? 'Checking...' : 'Re-verify'}
          </Button>
        </Inline>

        {/* Assignee & Verification Metadata Row */}
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Inline space="space.075" alignBlock="center" shouldWrap>
            <Text size="small" color="color.text.subtle">
              Assignee
            </Text>
            <Text size="small" weight="semibold">
              {data.assignee ? data.assignee.displayName : 'Unassigned'}
            </Text>
          </Inline>
          <Inline space="space.075" alignBlock="center" shouldWrap>
            {data.viewerIsAssignee ? <Lozenge appearance="inprogress">Self-Check</Lozenge> : null}
            <Lozenge appearance={isDiscoveryComplete ? 'success' : 'moved'}>
              {isDiscoveryComplete ? 'Discovery complete' : 'Partial discovery'}
            </Lozenge>
          </Inline>
        </Inline>
      </Stack>

      {/* Mutation Feedback Banner */}
      {mutationBanner ? (
        <SectionMessage
          title={mutationBanner.title}
          appearance={mutationBanner.appearance || 'information'}
        >
          <Stack space="space.075">
            <Text size="small">{mutationBanner.message}</Text>
            <Inline>
              <Button appearance="subtle" onClick={() => setMutationBanner(null)}>
                Dismiss
              </Button>
            </Inline>
          </Stack>
        </SectionMessage>
      ) : null}

      {/* Single Prominent Outcome Banner */}
      <SectionMessage
        title={overallDisplay.headline}
        appearance={overallDisplay.sectionAppearance}
      >
        <Text size="small">{overallDisplay.summary}</Text>
      </SectionMessage>

      {/* Aligned Metric Summary Tiles & Discovery Notices */}
      <CoverageSummary data={data} isCompact={isCompactReady} />

      {/* Primary Jira Issue Status (distinct from linked resource counts) */}
      {data.overallStatus !== OVERALL_READINESS_STATUS.NO_ASSIGNEE && primaryStatus ? (
        <Box xcss={primaryRowBoxStyles}>
          <Stack space="space.100">
            <Inline spread="space-between" alignBlock="center" shouldWrap>
              <Inline space="space.075" alignBlock="center" shouldWrap>
                <Icon
                  glyph={primaryIconMeta.glyph}
                  size="small"
                  color={primaryIconMeta.color}
                  label=""
                />
                <Text size="small" weight="medium">
                  Primary Jira issue ({data.issueKey})
                </Text>
              </Inline>
              <ItemStatusBadge status={primaryStatus} />
            </Inline>

            {primaryBlocked ? (
              <Stack space="space.075">
                <Text size="small" color="color.text.danger">
                  Assignee cannot browse this Jira issue (check Jira Project Permissions or Issue
                  Security Level, then Re-verify).
                </Text>
                {primaryActionRef ? (
                  <RequestAccessComposer
                    actionRef={primaryActionRef}
                    isOpen={openComposerKey === 'primary_jira_issue'}
                    onToggle={() => handleToggleComposer('primary_jira_issue')}
                    onSubmit={handleCreateRequest}
                    isMutating={isBusy}
                  />
                ) : null}
              </Stack>
            ) : null}
          </Stack>
        </Box>
      ) : null}

      {/* Priority-Ordered Sections: Blockers -> Unverified -> Saved Requests -> Accessible */}
      {hasLinkedContent || hasRequestsOrNotice ? (
        <Box xcss={subtleSectionDividerStyles}>
          <Stack space={isCompactReady ? 'space.100' : 'space.150'}>
            <Box paddingBlockStart={isCompactReady ? 'space.100' : 'space.150'}>
              <Stack space={isCompactReady ? 'space.100' : 'space.150'}>
                {data.overallStatus !== OVERALL_READINESS_STATUS.NO_ASSIGNEE ? (
                  <>
                    <ResourceSection
                      title="Access blockers"
                      items={grouped.blocked}
                      variant="blocked"
                      badgeAppearance="danger"
                      openComposerKey={openComposerKey}
                      onToggleComposer={handleToggleComposer}
                      onCreateRequest={handleCreateRequest}
                      isMutating={isBusy}
                    />
                    <ResourceSection
                      title="Unverified resources"
                      items={grouped.attention}
                      variant="attention"
                      badgeAppearance="warning"
                      openComposerKey={openComposerKey}
                      onToggleComposer={handleToggleComposer}
                      onCreateRequest={handleCreateRequest}
                      isMutating={isBusy}
                    />
                  </>
                ) : null}

                <TrackedRequestsSection
                  requests={savedRequests}
                  requestReconciliation={data.requestReconciliation}
                  onCancelRequest={handleCancelRequest}
                  isMutating={isBusy}
                />

                {data.overallStatus !== OVERALL_READINESS_STATUS.NO_ASSIGNEE ? (
                  <>
                    <ResourceSection
                      title="Accessible resources"
                      items={grouped.accessible}
                      variant="accessible"
                      badgeAppearance="success"
                      openComposerKey={openComposerKey}
                      onToggleComposer={handleToggleComposer}
                      onCreateRequest={handleCreateRequest}
                      isMutating={isBusy}
                    />
                    {grouped.external.length > 0 ? (
                      <Text size="small" color="color.text.subtle">
                        External links skipped ({grouped.external.length}):{' '}
                        {grouped.external.map((e) => formatResourceForDisplay(e).title).join(', ')}
                      </Text>
                    ) : null}
                  </>
                ) : null}
              </Stack>
            </Box>
          </Stack>
        </Box>
      ) : null}

      {/* Footer Timestamp & Scope / Redaction Qualifications */}
      <Box xcss={dividerStyles}>
        <Stack space="space.075">
          <Inline spread="space-between" alignBlock="center" shouldWrap>
            <Text size="small" color="color.text.subtle">
              Last verified: {formatCheckedAt(data.checkedAt)}
            </Text>
            {cooldownActive ? (
              <Text size="small" color="color.text.subtlest">
                Re-verify available shortly
              </Text>
            ) : null}
          </Inline>
          <Inline space="space.075" alignBlock="start">
            <Icon glyph="information-circle" size="small" color="color.text.subtle" label="" />
            <Text size="small" color="color.text.subtle">
              {isCompactReady
                ? 'Verification applies to discovered, supported same-site context only. External resources and attachments are excluded.'
                : 'Checks cover the primary issue and discovered, supported same-site linked context visible to you. External resources, attachments, and other restricted comments are excluded.'}
            </Text>
          </Inline>
          {hasRedactedItems ? (
            <Text size="small" color="color.text.subtle">
              Restricted resource details are hidden to protect information you may not be
              authorized to view.
            </Text>
          ) : null}
        </Stack>
      </Box>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <IssuePanelApp />
  </React.StrictMode>
);
