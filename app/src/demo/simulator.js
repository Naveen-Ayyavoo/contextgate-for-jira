import {
  OVERALL_READINESS_STATUS,
  PRODUCT_BRAND
} from '../contracts/constants.js';

const SIMULATED_SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'sim-ready-handoff',
    isSimulated: true,
    dataOrigin: 'SIMULATED_PREVIEW',
    title: 'Unrestricted Handoff (Ready)',
    overallStatus: OVERALL_READINESS_STATUS.READY,
    badgeLabel: 'Ready',
    summary:
      'Primary Jira issue and 2 linked same-site Confluence architecture specs are verified accessible to the assignee before sprint work begins.',
    highlights: Object.freeze([
      'Primary Jira issue browse access confirmed.',
      '2/2 linked Confluence pages confirmed readable via live permission checks.',
      'Complete discovery with zero truncated comments or unsupported links.'
    ])
  }),
  Object.freeze({
    id: 'sim-human-restricted',
    isSimulated: true,
    dataOrigin: 'SIMULATED_PREVIEW',
    title: 'Human-Only Restricted Confluence Page (Action Required)',
    overallStatus: OVERALL_READINESS_STATUS.ACTION_REQUIRED,
    badgeLabel: 'Action Required',
    summary:
      'Assignor can read a restricted Confluence page, but the assignee is denied. ContextGate surfaces a governed Request Access flow with duplicate prevention and an optional neutral Jira comment.',
    highlights: Object.freeze([
      'Decoupled permission check detects restriction even when the app principal cannot read the page body.',
      'Saved ContextGate request tracks 4 explicit milestones (Request Saved, Jira Comment, Notification Unverified, Access Verified).',
      'Neutral Jira comment omits page titles, URLs, slugs, space names, and unverified mentions.'
    ])
  }),
  Object.freeze({
    id: 'sim-assignee-redacted',
    isSimulated: true,
    dataOrigin: 'SIMULATED_PREVIEW',
    title: 'Standard Non-Admin Assignee Self-Check (Redacted)',
    overallStatus: OVERALL_READINESS_STATUS.ACTION_REQUIRED,
    badgeLabel: 'Action Required',
    summary:
      'Assignee opens the issue panel and runs an authoritative self-check. Restricted page titles, IDs, and URLs remain redacted inside both the resource list and tracked requests.',
    highlights: Object.freeze([
      'Zero privileged cross-user calls during assignee self-check.',
      'Blocked items display neutral labels ("Restricted Confluence Page") without leaking protected metadata.',
      'Opaque encrypted + HMAC-authenticated actionRef allows safe self-request without exposing raw resource IDs.'
    ])
  }),
  Object.freeze({
    id: 'sim-partial-discovery',
    isSimulated: true,
    dataOrigin: 'SIMULATED_PREVIEW',
    title: 'Shortlink & Partial Discovery Guard (Needs Verification)',
    overallStatus: OVERALL_READINESS_STATUS.NEEDS_VERIFICATION,
    badgeLabel: 'Needs Verification',
    summary:
      'A Confluence /wiki/x/ shortlink or truncated comment scan prevents a false green Ready verdict and clearly explains what requires manual attention.',
    highlights: Object.freeze([
      'Never follows external HTTP redirects for /wiki/x/ shortlinks.',
      'Partial discovery flags prevent both false READY and premature request auto-resolution.',
      'Actionable guidance directs authors to replace shortlinks with canonical same-site page URLs.'
    ])
  }),
  Object.freeze({
    id: 'sim-confluence-disconnected',
    isSimulated: true,
    dataOrigin: 'SIMULATED_PREVIEW',
    title: 'Jira-Only Graceful Degradation (Confluence Disconnected)',
    overallStatus: OVERALL_READINESS_STATUS.NEEDS_VERIFICATION,
    badgeLabel: 'Needs Verification',
    summary:
      'When Confluence is not connected on a site, Jira primary and linked-issue checks complete normally while Confluence items degrade transparently without crashing.',
    highlights: Object.freeze([
      'Cross-product manifest keeps Jira required and Confluence optional.',
      'Short-circuits redundant Confluence requests on HTTP 401 / missing installation.',
      'Preserves Runs on Atlassian compliance with exact 9 least-privilege scopes.'
    ])
  })
]);

const LIVE_VERIFICATION_GUIDE = Object.freeze({
  isGuide: true,
  title: `${PRODUCT_BRAND.NAME} — 60-Second Live Verification Guide`,
  subtitle: `${PRODUCT_BRAND.TAGLINE} Verify live Jira & Confluence handoffs in under a minute.`,
  disclaimer:
    'ContextGate never grants or modifies Jira or Confluence permissions automatically. An authorized owner always grants access natively in Atlassian, and ContextGate confirms resolution on Re-verify.',
  steps: Object.freeze([
    Object.freeze({
      step: 1,
      title: 'Open a Jira issue with an assignee and linked Confluence page',
      detail:
        'Pick any issue in this project assigned to a teammate (or yourself) that links to one or more same-site Confluence pages or Jira issues.'
    }),
    Object.freeze({
      step: 2,
      title: 'Inspect the ContextGate Issue Panel',
      detail:
        'Open the ContextGate panel on the issue. Confirm the live status banner (Ready, Action Required, or Needs Verification), discovery coverage, and viewer-safe redaction.'
    }),
    Object.freeze({
      step: 3,
      title: 'Submit a governed Request Access on a restricted page',
      detail:
        'On any blocked page, click Request Access (optionally enabling the audience-safe neutral Jira comment). Notice duplicate prevention, 4-milestone tracking, and appearance in this Project Hub.'
    }),
    Object.freeze({
      step: 4,
      title: 'Grant permission natively in Confluence, then click Re-verify',
      detail:
        'Share the page with the assignee in Confluence, return to the Jira issue, and click Re-verify. ContextGate confirms live accessibility and transitions the tracked request to Verified Resolved.'
    })
  ])
});

export function getSimulatedScenarios() {
  return SIMULATED_SCENARIOS.map((scenario) => ({
    ...scenario,
    highlights: [...scenario.highlights]
  }));
}

export function getLiveVerificationGuide() {
  return {
    ...LIVE_VERIFICATION_GUIDE,
    steps: LIVE_VERIFICATION_GUIDE.steps.map((s) => ({ ...s }))
  };
}
