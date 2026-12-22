import React from 'react';
import {
  Box,
  Heading,
  Inline,
  SectionMessage,
  Stack,
  Text,
  xcss
} from '@forge/react';
import { OVERALL_READINESS_STATUS } from '../../contracts/constants.js';
import { buildDiscoveryNotices } from '../issuePanelModel.js';

const metricTileStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  paddingBlock: 'space.100',
  paddingInline: 'space.150',
  flexGrow: 1,
  minWidth: '84px'
});

const metricTileDangerStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border.danger',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  paddingBlock: 'space.100',
  paddingInline: 'space.150',
  flexGrow: 1,
  minWidth: '84px'
});

const metricTileWarningStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border.warning',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  paddingBlock: 'space.100',
  paddingInline: 'space.150',
  flexGrow: 1,
  minWidth: '84px'
});

const MetricTile = ({ count, label, valueColor, styles }) => (
  <Box xcss={styles}>
    <Stack space="space.025">
      <Text size="large" weight="bold" color={valueColor}>
        {String(count)}
      </Text>
      <Text size="small" color="color.text.subtle">
        {label}
      </Text>
    </Stack>
  </Box>
);

export const CoverageSummary = ({ data, isCompact = false }) => {
  const cov = data?.coverage || {};
  const notices = buildDiscoveryNotices(data);
  const showMetrics = data?.overallStatus !== OVERALL_READINESS_STATUS.NO_ASSIGNEE;

  const accessible = Number(cov.verifiedAccessibleCount || 0);
  const blocked = Number(cov.confirmedBlockedCount || 0);
  const attention = Number(cov.unverifiableOrUnsupportedCount || 0);
  const failed = Number(cov.failedOrTimeoutCount || 0);
  const external = Number(cov.externalSkippedCount || 0);
  const needsCheck = attention + failed;

  if (!showMetrics && notices.length === 0) return null;

  return (
    <Stack space={isCompact ? 'space.100' : 'space.150'}>
      {showMetrics ? (
        <Stack space="space.075">
          <Inline spread="space-between" alignBlock="center" shouldWrap>
            <Heading as="h4" size="xsmall">
              Linked resources
            </Heading>
            <Text size="small" color="color.text.subtlest">
              Separate from primary Jira issue
            </Text>
          </Inline>

          <Inline space="space.100" shouldWrap>
            <MetricTile
              count={accessible}
              label="Accessible"
              valueColor={accessible > 0 ? 'color.text.success' : 'color.text.subtle'}
              styles={metricTileStyles}
            />
            <MetricTile
              count={blocked}
              label="Blocked"
              valueColor={blocked > 0 ? 'color.text.danger' : 'color.text.subtle'}
              styles={blocked > 0 ? metricTileDangerStyles : metricTileStyles}
            />
            <MetricTile
              count={needsCheck}
              label="Needs check"
              valueColor={needsCheck > 0 ? 'color.text.warning' : 'color.text.subtle'}
              styles={needsCheck > 0 ? metricTileWarningStyles : metricTileStyles}
            />
          </Inline>

          {failed > 0 || external > 0 ? (
            <Inline space="space.150" shouldWrap>
              {failed > 0 ? (
                <Text size="small" color="color.text.warning">
                  Includes {failed} failed / timed out check{failed === 1 ? '' : 's'}
                </Text>
              ) : null}
              {external > 0 ? (
                <Text size="small" color="color.text.subtle">
                  External skipped: {external}
                </Text>
              ) : null}
            </Inline>
          ) : null}
        </Stack>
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
    </Stack>
  );
};
