import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Checkbox,
  EmptyState,
  Heading,
  Icon,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  xcss
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { PRODUCT_BRAND } from '../contracts/constants.js';
import {
  buildProjectHubNotices,
  formatHubRequestForDisplay,
  parseClearRequestsResponse,
  parseProjectHubResponse
} from './projectHubModel.js';
import {
  OverallStatusBadge,
  RequestStatusBadge
} from './components/StatusBadge.jsx';

const cardStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.200'
});

const emptyStateCardStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  paddingBlock: 'space.300',
  paddingInline: 'space.200'
});

const sunkenBarStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150'
});

const cardFooterDividerStyles = xcss({
  borderTopWidth: 'border.width',
  borderTopStyle: 'solid',
  borderTopColor: 'color.border',
  paddingTop: 'space.100'
});

const adminDividerStyles = xcss({
  borderTopWidth: 'border.width',
  borderTopStyle: 'solid',
  borderTopColor: 'color.border',
  paddingTop: 'space.200'
});

const cleanupBoxStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.200'
});

const tabPanelWrapperStyles = xcss({
  paddingTop: 'space.200',
  width: '100%'
});

const OpenRequestsTab = ({
  data,
  isBusy,
  pageNumber,
  hasPrevCursor,
  onNextPage,
  onResetFirstPage,
  onClearProjectRequests,
  cleanupCursor,
  onResetCleanupCursor,
  cleanupBanner,
  onDismissCleanupBanner
}) => {
  const [cleanupExpanded, setCleanupExpanded] = useState(false);
  const [confirmCleanup, setConfirmCleanup] = useState(false);

  useEffect(() => {
    if (!cleanupExpanded) {
      setConfirmCleanup(false);
    }
  }, [cleanupExpanded]);

  const notices = buildProjectHubNotices(data);
  const requests = Array.isArray(data.openRequests) ? data.openRequests : [];
  const hasMorePages = Boolean(data.hasMore && data.nextCursor);

  const handleConfirmCleanup = async () => {
    await onClearProjectRequests();
    setCleanupExpanded(false);
    setConfirmCleanup(false);
  };

  return (
    <Box xcss={tabPanelWrapperStyles}>
      <Stack space="space.200">
        {cleanupBanner ? (
          <SectionMessage
            title={cleanupBanner.title}
            appearance={cleanupBanner.appearance || 'information'}
          >
            <Stack space="space.075">
              <Text size="small">{cleanupBanner.message}</Text>
              <Inline>
                <Button appearance="subtle" onClick={onDismissCleanupBanner}>
                  Dismiss
                </Button>
              </Inline>
            </Stack>
          </SectionMessage>
        ) : null}

        {notices.map((notice) => (
          <SectionMessage
            key={notice.key}
            title={notice.title}
            appearance={notice.appearance}
          >
            <Text size="small">{notice.message}</Text>
          </SectionMessage>
        ))}

        {/* Scope Context Banner (only when populated so empty state stays uncluttered) */}
        {requests.length > 0 ? (
          <SectionMessage
            title="Tracked access requests"
            appearance="information"
          >
            <Text size="small">
              Manage open {PRODUCT_BRAND.NAME} access requests for Jira issues you are currently
              authorized to browse. Issues outside your visibility scope or moved to another
              project are not shown.
            </Text>
          </SectionMessage>
        ) : null}

        {/* Open Request Cards / Fail-Closed States / Native Empty State */}
        {data.scanMeta?.revalidationFailed === true ? (
          <Box xcss={sunkenBarStyles}>
            <Stack space="space.075">
              <Inline space="space.075" alignBlock="center">
                <Icon glyph="status-error" size="small" color="color.text.danger" label="" />
                <Text weight="semibold">Results withheld pending live authorization</Text>
              </Inline>
              <Text size="small" color="color.text.subtle">
                Live Jira issue authorization could not be verified for this batch. Click Refresh
                to retry.
              </Text>
            </Stack>
          </Box>
        ) : data.scanMeta?.budgetLimited === true && requests.length === 0 ? (
          <Box xcss={sunkenBarStyles}>
            <Stack space="space.075">
              <Inline space="space.075" alignBlock="center">
                <Icon glyph="status-warning" size="small" color="color.text.warning" label="" />
                <Text weight="semibold">Results incomplete (request limit reached)</Text>
              </Inline>
              <Text size="small" color="color.text.subtle">
                The request limit was reached before live verification completed for this page.
                Click Refresh to retry.
              </Text>
            </Stack>
          </Box>
        ) : requests.length === 0 ? (
          <Box xcss={emptyStateCardStyles}>
            <EmptyState
              header="No open tracked requests"
              description={
                hasMorePages
                  ? 'No open access requests in your current visibility scope appeared on this page. Use Next Page to continue scanning.'
                  : 'There are no open access requests on this page for issues you can currently view. Open a Jira issue and use ContextGate to verify assignee access or request access to a blocked resource.'
              }
              headingLevel={3}
              width="narrow"
            />
          </Box>
        ) : (
          <Stack space="space.150">
            {requests.map((req) => {
              const view = formatHubRequestForDisplay(req, data.siteBaseUrl);
              return (
                <Box key={view.requestId} xcss={cardStyles}>
                  <Stack space="space.100">
                    <Inline spread="space-between" alignBlock="center" shouldWrap>
                      <Inline space="space.100" alignBlock="center" shouldWrap>
                        {view.safeIssueHref ? (
                          <Link href={view.safeIssueHref} openNewTab>
                            {view.issueKey}
                          </Link>
                        ) : (
                          <Text weight="bold">{view.issueKey}</Text>
                        )}
                        <Lozenge appearance="default">{view.resourceTypeLabel}</Lozenge>
                      </Inline>
                      <RequestStatusBadge status={req.status} />
                    </Inline>

                    <Inline spread="space-between" alignBlock="center" shouldWrap>
                      <Text size="small" color="color.text.subtle">
                        Ref: {view.requestId} · Jira Comment: {view.commentDisplay.label}
                      </Text>
                      <Text size="small" color="color.text.subtle">
                        Updated: {view.updatedAtLabel}
                      </Text>
                    </Inline>

                    <Box xcss={cardFooterDividerStyles}>
                      <Inline spread="space-between" alignBlock="center" shouldWrap>
                        <Text size="small" color="color.text.subtle">
                          Saved access request
                        </Text>
                        {view.safeIssueHref ? (
                          <Link href={view.safeIssueHref} openNewTab>
                            View issue
                          </Link>
                        ) : null}
                      </Inline>
                    </Box>
                  </Stack>
                </Box>
              );
            })}
          </Stack>
        )}

        {/* Cursor Pagination Controls */}
        {hasPrevCursor || hasMorePages ? (
          <Inline spread="space-between" alignBlock="center" shouldWrap>
            <Text size="small" color="color.text.subtle">
              Page {pageNumber}
            </Text>
            <Inline space="space.100">
              {hasPrevCursor ? (
                <Button appearance="subtle" isDisabled={isBusy} onClick={onResetFirstPage}>
                  First Page
                </Button>
              ) : null}
              {hasMorePages ? (
                <Button appearance="default" isDisabled={isBusy} onClick={onNextPage}>
                  {isBusy ? 'Loading...' : 'Next Page'}
                </Button>
              ) : null}
            </Inline>
          </Inline>
        ) : null}

        {/* Scope Honesty Footer */}
        <Inline space="space.075" alignBlock="start">
          <Icon glyph="information-circle" size="small" color="color.text.subtle" label="" />
          <Text size="small" color="color.text.subtle">
            {requests.length === 0
              ? 'An empty request list does not mean every issue in this project is ready. Resource titles and IDs are always hidden here.'
              : 'Resource titles and IDs are hidden here. Open the issue to view authorized details and re-verify access. This is not a project-wide readiness report.'}
          </Text>
        </Inline>

        {/* Separated Project Administration Area (enforced server-side as well) */}
        {data.isProjectAdmin ? (
          <Box xcss={adminDividerStyles}>
            <Box xcss={cleanupBoxStyles}>
              <Stack space="space.100">
                <Inline spread="space-between" alignBlock="center" shouldWrap>
                  <Stack space="space.025">
                    <Text size="small" weight="semibold">
                      Project administration
                    </Text>
                    <Text size="small" color="color.text.subtle">
                      Clears saved {PRODUCT_BRAND.NAME} request records belonging to this project
                      only. Moved issues are migrated safely; hidden or unverified issues are
                      skipped; Jira comments are never modified or deleted.
                    </Text>
                  </Stack>
                  {!cleanupExpanded ? (
                    <Inline space="space.100" shouldWrap>
                      <Button
                        appearance="default"
                        isDisabled={isBusy}
                        onClick={() => setCleanupExpanded(true)}
                      >
                        {cleanupCursor
                          ? 'Continue Next Cleanup Batch'
                          : 'Clear Saved Request History'}
                      </Button>
                      {cleanupCursor ? (
                        <Button
                          appearance="subtle"
                          isDisabled={isBusy}
                          onClick={onResetCleanupCursor}
                        >
                          Reset Batch
                        </Button>
                      ) : null}
                    </Inline>
                  ) : null}
                </Inline>

                {cleanupExpanded ? (
                  <Stack space="space.100">
                    <Checkbox
                      label="I confirm this deletes only saved ContextGate request records for confirmed issues in this project (Jira comments are preserved and moved issues are migrated safely)."
                      isChecked={confirmCleanup}
                      isDisabled={isBusy}
                      onChange={(e) => setConfirmCleanup(Boolean(e?.target?.checked))}
                    />
                    <Inline space="space.100" shouldWrap>
                      <Button
                        appearance="danger"
                        isDisabled={isBusy || !confirmCleanup}
                        onClick={handleConfirmCleanup}
                      >
                        {isBusy ? 'Cleaning...' : 'Confirm Saved History Cleanup'}
                      </Button>
                      <Button
                        appearance="subtle"
                        isDisabled={isBusy}
                        onClick={() => setCleanupExpanded(false)}
                      >
                        Cancel
                      </Button>
                    </Inline>
                  </Stack>
                ) : null}
              </Stack>
            </Box>
          </Box>
        ) : null}
      </Stack>
    </Box>
  );
};

const SimulatedPreviewTab = ({ scenarios }) => {
  const list = Array.isArray(scenarios) ? scenarios : [];
  return (
    <Box xcss={tabPanelWrapperStyles}>
      <Stack space="space.200">
        <SectionMessage
          title="Simulated Preview — Read-Only Demonstration Data"
          appearance="warning"
        >
          <Text size="small">
            These scenarios are static simulated previews illustrating how {PRODUCT_BRAND.NAME}{' '}
            classifies common handoff states. They do not query live Jira or Confluence permissions
            and are never evidence of your site&apos;s live access state.
          </Text>
        </SectionMessage>

        {list.map((sc) => (
          <Box key={sc.id} xcss={cardStyles}>
            <Stack space="space.100">
              <Inline spread="space-between" alignBlock="center" shouldWrap>
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Text weight="semibold">{sc.title}</Text>
                  <Lozenge appearance="new">Simulated</Lozenge>
                </Inline>
                <OverallStatusBadge status={sc.overallStatus} />
              </Inline>
              <Text size="small">{sc.summary}</Text>
              <Stack space="space.025">
                {(sc.highlights || []).map((line, idx) => (
                  <Text key={`${sc.id}-h-${idx}`} size="small" color="color.text.subtle">
                    • {line}
                  </Text>
                ))}
              </Stack>
            </Stack>
          </Box>
        ))}
      </Stack>
    </Box>
  );
};

const LiveGuideTab = ({ guide }) => {
  if (!guide || typeof guide !== 'object') return null;
  const steps = Array.isArray(guide.steps) ? guide.steps : [];

  return (
    <Box xcss={tabPanelWrapperStyles}>
      <Stack space="space.200">
        <SectionMessage title={guide.title} appearance="information">
          <Stack space="space.050">
            <Text size="small">{guide.subtitle}</Text>
            <Text size="small" color="color.text.subtle">
              {guide.disclaimer}
            </Text>
          </Stack>
        </SectionMessage>

        {steps.map((s) => (
          <Box key={`step-${s.step}`} xcss={cardStyles}>
            <Stack space="space.050">
              <Inline space="space.075" alignBlock="center">
                <Lozenge appearance="inprogress">Step {s.step}</Lozenge>
                <Text weight="semibold">{s.title}</Text>
              </Inline>
              <Text size="small" color="color.text.subtle">
                {s.detail}
              </Text>
            </Stack>
          </Box>
        ))}
      </Stack>
    </Box>
  );
};

const ProjectHubApp = () => {
  const [viewState, setViewState] = useState({ kind: 'LOADING', data: null, error: null });
  const [isBusy, setIsBusy] = useState(false);
  const [pageNumber, setPageNumber] = useState(1);
  const [currentCursor, setCurrentCursor] = useState(undefined);
  const [cleanupCursor, setCleanupCursor] = useState(null);
  const [cleanupBanner, setCleanupBanner] = useState(null);

  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadHubData = useCallback(async ({ cursor = undefined, nextPageNumber = 1 } = {}) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setIsBusy(true);

    try {
      const payload = cursor ? { cursor } : {};
      const raw = await invoke('getProjectHubData', payload);
      if (!mountedRef.current) return;

      const parsed = parseProjectHubResponse(raw);
      if (parsed.kind === 'LOADED') {
        setViewState({ kind: 'LOADED', data: parsed.data, error: null });
        setCurrentCursor(cursor);
        setPageNumber(nextPageNumber);
      } else {
        setViewState({ kind: 'ERROR', data: null, error: parsed });
      }
    } catch {
      if (!mountedRef.current) return;
      setViewState({
        kind: 'ERROR',
        data: null,
        error: {
          title: `Unable to load ${PRODUCT_BRAND.NAME} Project Hub`,
          message: `Could not reach ${PRODUCT_BRAND.NAME}. Click Refresh to try again.`
        }
      });
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setIsBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    loadHubData({ cursor: undefined, nextPageNumber: 1 });
  }, [loadHubData]);

  const handleRefresh = useCallback(() => {
    setCleanupCursor(null);
    loadHubData({ cursor: currentCursor, nextPageNumber: pageNumber });
  }, [loadHubData, currentCursor, pageNumber]);

  const handleNextPage = useCallback(() => {
    const next = viewState.data?.nextCursor;
    if (next) {
      loadHubData({ cursor: next, nextPageNumber: pageNumber + 1 });
    }
  }, [loadHubData, viewState.data, pageNumber]);

  const handleResetFirstPage = useCallback(() => {
    setCleanupCursor(null);
    loadHubData({ cursor: undefined, nextPageNumber: 1 });
  }, [loadHubData]);

  const handleClearProjectRequests = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setIsBusy(true);
    setCleanupBanner(null);

    try {
      const payload = cleanupCursor ? { confirm: true, cursor: cleanupCursor } : { confirm: true };
      const raw = await invoke('clearProjectRequests', payload);
      if (!mountedRef.current) return;
      const parsed = parseClearRequestsResponse(raw);
      setCleanupBanner(parsed);
      if (parsed.kind === 'OK') {
        setCleanupCursor(parsed.hasMore && parsed.nextCursor ? parsed.nextCursor : null);
      }
    } catch {
      if (!mountedRef.current) return;
      setCleanupBanner({
        kind: 'ERROR',
        appearance: 'error',
        title: 'Cleanup failed',
        message: `Could not reach ${PRODUCT_BRAND.NAME}. Refresh and try again.`
      });
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setIsBusy(false);
      }
    }

    if (mountedRef.current) {
      await loadHubData({ cursor: undefined, nextPageNumber: 1 });
    }
  }, [loadHubData, cleanupCursor]);

  if (viewState.kind === 'LOADING') {
    return (
      <Box xcss={sunkenBarStyles}>
        <Inline space="space.150" alignBlock="center">
          <Spinner size="small" label={`Loading ${PRODUCT_BRAND.NAME} Project Hub`} />
          <Text size="small">Loading {PRODUCT_BRAND.NAME} Project Hub...</Text>
        </Inline>
      </Box>
    );
  }

  if (viewState.kind === 'ERROR') {
    return (
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Inline space="space.100" alignBlock="center">
            <Icon glyph="shield" size="medium" color="color.text.brand" label="" />
            <Heading as="h2" size="medium">
              Access request hub
            </Heading>
          </Inline>
          <Button
            appearance="default"
            iconBefore="refresh"
            isDisabled={isBusy}
            onClick={handleResetFirstPage}
          >
            {isBusy ? 'Refreshing...' : 'Refresh'}
          </Button>
        </Inline>
        <SectionMessage
          title={viewState.error?.title || `Unable to load ${PRODUCT_BRAND.NAME} Project Hub`}
          appearance="error"
        >
          <Text size="small">{viewState.error?.message || 'Unable to load Project Hub.'}</Text>
        </SectionMessage>
      </Stack>
    );
  }

  const data = viewState.data;
  const openCount = Array.isArray(data.openRequests) ? data.openRequests.length : 0;
  const openTabLabel =
    data.scanMeta?.revalidationFailed === true || data.scanMeta?.budgetLimited === true
      ? 'Open requests (—)'
      : `Open requests (${openCount}${data.hasMore && data.nextCursor ? '+' : ''})`;

  return (
    <Stack space="space.200">
      {/* Consistent Sub-Header (avoids duplicating Jira's outer ContextGate title) + Secondary Refresh */}
      <Inline spread="space-between" alignBlock="center" shouldWrap>
        <Inline space="space.100" alignBlock="center">
          <Icon glyph="shield" size="medium" color="color.text.brand" label="" />
          <Stack space="space.025">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Heading as="h2" size="medium">
                Access request hub
              </Heading>
              {data.isProjectAdmin ? <Lozenge appearance="inprogress">Project Admin</Lozenge> : null}
            </Inline>
            <Text size="small" color="color.text.subtle">
              {data.projectKey
                ? `${data.projectKey} · ${PRODUCT_BRAND.TAGLINE}`
                : PRODUCT_BRAND.TAGLINE}
            </Text>
          </Stack>
        </Inline>

        <Button
          appearance="default"
          iconBefore="refresh"
          isDisabled={isBusy}
          onClick={handleRefresh}
        >
          {isBusy ? 'Refreshing...' : 'Refresh'}
        </Button>
      </Inline>

      <Tabs id="contextgate-project-hub-tabs" defaultSelected={0}>
        <TabList>
          <Tab>{openTabLabel}</Tab>
          <Tab>Simulated preview</Tab>
          <Tab>60-Second Live Guide</Tab>
        </TabList>

        <TabPanel>
          <OpenRequestsTab
            data={data}
            isBusy={isBusy}
            pageNumber={pageNumber}
            hasPrevCursor={pageNumber > 1}
            onNextPage={handleNextPage}
            onResetFirstPage={handleResetFirstPage}
            onClearProjectRequests={handleClearProjectRequests}
            cleanupCursor={cleanupCursor}
            onResetCleanupCursor={() => setCleanupCursor(null)}
            cleanupBanner={cleanupBanner}
            onDismissCleanupBanner={() => setCleanupBanner(null)}
          />
        </TabPanel>

        <TabPanel>
          <SimulatedPreviewTab scenarios={data.simulatedScenarios} />
        </TabPanel>

        <TabPanel>
          <LiveGuideTab guide={data.liveGuide} />
        </TabPanel>
      </Tabs>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <ProjectHubApp />
  </React.StrictMode>
);
