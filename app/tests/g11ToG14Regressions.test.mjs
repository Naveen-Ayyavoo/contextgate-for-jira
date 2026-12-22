import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTACT_CONFIDENCE,
  CONTACT_KIND,
  DISCOVERY_STATUS,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import { extractLinksFromAdfWithMeta, MAX_ADF_DEPTH } from '../src/discovery/adfTraverser.js';
import { discoverIssueContext } from '../src/discovery/extractor.js';
import { createBudgetController } from '../src/verification/httpClient.js';
import { verifyJiraAccess } from '../src/verification/engine.js';
import { buildNeutralJiraCommentAdf, projectReadinessItem } from '../src/security/projector.js';
import { evaluateIssueReadinessPipeline } from '../src/resolvers/pipeline.js';

const SITE_HOST = 'example-site.atlassian.net';
const TEST_SECRET = 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2';

test('G11: restricted-only comment reference prevents READY, skips asApp() cross-user probe, and preserves confidentiality', async () => {
  let asAppConfluenceCalled = 0;
  const response = await evaluateIssueReadinessPipeline({
    req: {
      context: {
        accountId: 'acct-assignor-admin',
        siteUrl: `https://${SITE_HOST}`,
        extension: { issue: { id: '10023' }, project: { id: '10000' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getIssue() {
        return {
          status: 200,
          ok: true,
          body: {
            id: '10023',
            key: 'PROJ-1',
            fields: {
              project: { id: '10000' },
              assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
              reporter: { accountId: 'acct-reporter', displayName: 'Reporter' },
              description: null,
              issuelinks: []
            }
          }
        };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return {
          status: 200,
          ok: true,
          body: {
            total: 1,
            comments: [
              {
                id: '9001',
                visibility: { type: 'role', value: 'Administrators' },
                body: {
                  type: 'doc',
                  content: [
                    {
                      type: 'inlineCard',
                      attrs: {
                        url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537/Spec`
                      }
                    }
                  ]
                }
              }
            ]
          }
        };
      }
    },
    asAppJiraClient: {
      async checkBulkPermissions() {
        return {
          status: 200,
          ok: true,
          body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [10023] }] }
        };
      }
    },
    asUserConfluenceClient: {
      async getPage() {
        return { status: 200, ok: true, body: { id: '4161537', title: 'Accessible Spec' } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        asAppConfluenceCalled += 1;
        return { status: 200, ok: true, body: { hasPermission: false, errors: [] } };
      }
    },
    getActionRefSecret: async () => TEST_SECRET,
    nowFn: () => 1_700_000_000_000
  });

  // F-1 (G11): Restricted-only comment reference for non-assignee MUST NOT call asApp()
  // Confluence permission/check, MUST NOT mint actionRef, and MUST NOT return READY or ACTION_REQUIRED.
  assert.equal(asAppConfluenceCalled, 0, 'Must skip asApp() probe on restricted-comment-only page');
  assert.equal(response.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal(response.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
  assert.equal(response.coverage.restrictedCommentsObserved, true);
  assert.equal(response.coverage.restrictedOnlyLinksCount, 1);
  assert.equal(response.items[0].status, ITEM_VERIFICATION_STATUS.UNVERIFIABLE_VIEWER_RESTRICTED);
  assert.equal(response.items[0].redacted, true);
  assert.equal(response.items[0].actionRef, null);

  // Confidentiality: must NOT leak restricted comment ID (comment:9001), role name (Administrators), or page ID
  const serialized = JSON.stringify(response);
  assert.doesNotMatch(serialized, /comment:9001|Administrators|4161537/i);
  assert.deepEqual(response.items[0].sources, ['linked_context']);
});

test('G11: restricted comment FIRST (including jsdPublic=false) followed by unrestricted comment deduplicates cleanly without leaking restricted provenance', async () => {
  const direct = await discoverIssueContext({
    issue: { id: '10023', key: 'PROJ-1', fields: { description: null, issuelinks: [] } },
    currentSiteHost: SITE_HOST,
    viewerIsAssignee: false,
    asUserJiraClient: {
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return {
          status: 200,
          ok: true,
          body: {
            total: 2,
            comments: [
              {
                id: '9001',
                jsdPublic: false,
                body: {
                  type: 'doc',
                  content: [
                    {
                      type: 'inlineCard',
                      attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537/Spec` }
                    }
                  ]
                }
              },
              {
                id: '9002',
                body: {
                  type: 'doc',
                  content: [
                    {
                      type: 'inlineCard',
                      attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537/Spec` }
                    }
                  ]
                }
              }
            ]
          }
        };
      }
    }
  });

  assert.equal(direct.restrictedCommentsObserved, true);
  assert.equal(direct.restrictedOnlyLinksCount, 0);
  assert.equal(direct.discoveryStatus, DISCOVERY_STATUS.COMPLETE);
  assert.deepEqual(direct.confluencePages[0].sources, ['comment:9002:inlineCard']);
  assert.equal(direct.confluencePages[0].restrictedCommentOnly, false);
});

test('G11: duplicate reference in BOTH restricted comment and unrestricted description can reach READY without leaking restricted comment provenance', async () => {
  const response = await evaluateIssueReadinessPipeline({
    req: {
      context: {
        accountId: 'acct-assignor-admin',
        siteUrl: `https://${SITE_HOST}`,
        extension: { issue: { id: '10023' }, project: { id: '10000' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getIssue() {
        return {
          status: 200,
          ok: true,
          body: {
            id: '10023',
            key: 'PROJ-1',
            fields: {
              project: { id: '10000' },
              assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
              reporter: null,
              description: {
                type: 'doc',
                content: [
                  {
                    type: 'inlineCard',
                    attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537/Spec` }
                  }
                ]
              },
              issuelinks: []
            }
          }
        };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return {
          status: 200,
          ok: true,
          body: {
            total: 1,
            comments: [
              {
                id: '9001',
                visibility: { type: 'group', value: 'jira-administrators' },
                body: {
                  type: 'doc',
                  content: [
                    {
                      type: 'inlineCard',
                      attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537/Spec` }
                    }
                  ]
                }
              }
            ]
          }
        };
      }
    },
    asAppJiraClient: {
      async checkBulkPermissions() {
        return {
          status: 200,
          ok: true,
          body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [10023] }] }
        };
      }
    },
    asUserConfluenceClient: {
      async getPage() {
        return { status: 200, ok: true, body: { id: '4161537', title: 'Accessible Spec' } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        return { status: 200, ok: true, body: { hasPermission: true, errors: [] } };
      }
    },
    getActionRefSecret: async () => TEST_SECRET,
    nowFn: () => 1_700_000_000_000
  });

  // Unrestricted description provenance exists -> deduplicated safely and reaches READY
  assert.equal(response.overallStatus, OVERALL_READINESS_STATUS.READY);
  assert.equal(response.discoveryStatus, DISCOVERY_STATUS.COMPLETE);
  assert.equal(response.coverage.restrictedCommentsObserved, true);
  assert.equal(response.coverage.restrictedOnlyLinksCount, 0);
  assert.deepEqual(response.items[0].sources, ['description:inlineCard']);
  assert.doesNotMatch(JSON.stringify(response), /comment:9001|jira-administrators|restricted_comment/i);
});

test('G12: ADF traversal exact depth boundary (64 accepted vs 65 truncated) propagates adfTruncated=true and prevents READY', async () => {
  // Depth 64 (0..64 inclusive): accepted without truncation
  let exact64 = {
    type: 'inlineCard',
    attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/640000` }
  };
  for (let i = 0; i < MAX_ADF_DEPTH; i += 1) {
    exact64 = { type: 'blockquote', content: [exact64] };
  }
  const at64 = extractLinksFromAdfWithMeta(exact64, 'description');
  assert.equal(at64.truncated, false);
  assert.equal(at64.links.length, 1);

  // Depth 65: truncated
  const deep = { type: 'blockquote', content: [exact64] };

  const traversed = extractLinksFromAdfWithMeta(deep, 'description');
  assert.equal(traversed.truncated, true);
  assert.equal(traversed.links.length, 0);

  // Full pipeline with one accessible shallow link AND a deeply nested (>64) ADF node MUST NOT return READY
  const response = await evaluateIssueReadinessPipeline({
    req: {
      context: {
        accountId: 'acct-assignor',
        siteUrl: `https://${SITE_HOST}`,
        extension: { issue: { id: '10023' }, project: { id: '10000' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getIssue() {
        return {
          status: 200,
          ok: true,
          body: {
            id: '10023',
            key: 'PROJ-1',
            fields: {
              project: { id: '10000' },
              assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
              reporter: null,
              description: {
                type: 'doc',
                content: [
                  {
                    type: 'inlineCard',
                    attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537` }
                  },
                  deep
                ]
              },
              issuelinks: []
            }
          }
        };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return { status: 200, ok: true, body: { total: 0, comments: [] } };
      }
    },
    asAppJiraClient: {
      async checkBulkPermissions() {
        return {
          status: 200,
          ok: true,
          body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [10023] }] }
        };
      }
    },
    asUserConfluenceClient: {
      async getPage() {
        return { status: 200, ok: true, body: { id: '4161537', title: 'Shallow Spec' } };
      }
    },
    asAppConfluenceClient: {
      async checkPermission() {
        return { status: 200, ok: true, body: { hasPermission: true, errors: [] } };
      }
    },
    getActionRefSecret: async () => TEST_SECRET,
    nowFn: () => 1_700_000_000_000
  });

  assert.equal(response.coverage.adfTruncated, true);
  assert.equal(response.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
  assert.equal(response.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);

  // Also verify direct discoverIssueContext propagates adfTruncated on comment bodies
  const direct = await discoverIssueContext({
    issue: { id: '10023', key: 'PROJ-1', fields: { description: null, issuelinks: [] } },
    currentSiteHost: SITE_HOST,
    asUserJiraClient: {
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return { status: 200, ok: true, body: { total: 1, comments: [{ id: '1', body: deep }] } };
      }
    }
  });
  assert.equal(direct.adfTruncated, true);
  assert.equal(direct.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
});

test('G13: abort-ignoring slow operation is rejected by caller-side deadline and distinguishes caller timeout from transport abort', async () => {
  // 1. Operation ignores AbortSignal and resolves AFTER requestTimeoutMs with HTTP 200 -> MUST be rejected as TIMEOUT
  const ctrl = createBudgetController({
    softDeadlineMs: 120,
    requestTimeoutMs: 25,
    maxIdempotentRetries: 0,
    sleepFn: async () => {}
  });

  let abortSignalled = false;
  const lateRes = await ctrl.executeRequest({
    idempotent: true,
    fn: (signal) =>
      new Promise((resolve) => {
        signal?.addEventListener('abort', () => {
          abortSignalled = true;
        });
        // Intentionally ignore abort and resolve late with 200 OK
        setTimeout(() => resolve({ status: 200, ok: true, body: { hasPermission: true } }), 80);
      })
  });

  assert.equal(abortSignalled, true, 'Controller must still signal AbortSignal cooperatively');
  assert.equal(lateRes.ok, false, 'Late response from abort-ignoring operation must NOT return 200 OK');
  assert.equal(lateRes.errorType, 'TIMEOUT');
  assert.equal(lateRes.timeoutEnforcement, 'CALLER_SIDE_DEADLINE');

  // 2. Soft deadline exceeded rejects even if fn resolves immediately after synthetic clock jump
  let clock = 1000;
  const clockCtrl = createBudgetController({
    startedAt: 1000,
    softDeadlineMs: 500,
    requestTimeoutMs: 400,
    maxIdempotentRetries: 0,
    nowFn: () => clock,
    sleepFn: async () => {}
  });
  const lateClockRes = await clockCtrl.executeRequest({
    idempotent: true,
    fn: async () => {
      clock = 1600; // completed past 1500ms soft deadline
      return { status: 200, ok: true, body: { hasPermission: true } };
    }
  });
  assert.equal(lateClockRes.ok, false);
  assert.equal(lateClockRes.errorType, 'DEADLINE_EXCEEDED');
  assert.equal(lateClockRes.timeoutEnforcement, 'CALLER_SIDE_DEADLINE');
  assert.equal(clockCtrl.isDeadlineReached(), true);

  // 3. Cooperative transport abort reports TRANSPORT_ABORT
  const abortCtrl = createBudgetController({
    softDeadlineMs: 5000,
    requestTimeoutMs: 4000,
    maxIdempotentRetries: 0,
    sleepFn: async () => {}
  });
  const transportRes = await abortCtrl.executeRequest({
    idempotent: true,
    fn: async () => {
      const err = new Error('Socket timed out');
      err.name = 'TimeoutError';
      throw err;
    }
  });
  assert.equal(transportRes.errorType, 'TIMEOUT');
  assert.equal(transportRes.timeoutEnforcement, 'TRANSPORT_ABORT');

  // 4. Caller-side timeout performs 0 retries (even on idempotent calls) to preserve maxConcurrency (Code #2 / F-3)
  let callerTimeoutCalls = 0;
  const noStackCtrl = createBudgetController({
    softDeadlineMs: 5000,
    requestTimeoutMs: 15,
    maxIdempotentRetries: 1,
    sleepFn: async () => {}
  });
  const noStackRes = await noStackCtrl.executeRequest({
    idempotent: true,
    fn: () => {
      callerTimeoutCalls += 1;
      return new Promise((resolve) => setTimeout(() => resolve({ status: 200, ok: true }), 80));
    }
  });
  assert.equal(callerTimeoutCalls, 1, 'Caller-side timeout must not retry uncancelled calls');
  assert.equal(noStackRes.errorType, 'TIMEOUT');
  assert.equal(noStackRes.timeoutEnforcement, 'CALLER_SIDE_DEADLINE');

  // 5. Non-idempotent mutation performs 0 retries even on caller-side timeout
  let mutCalls = 0;
  const mutCtrl = createBudgetController({
    softDeadlineMs: 5000,
    requestTimeoutMs: 15,
    maxIdempotentRetries: 1,
    sleepFn: async () => {}
  });
  const mutRes = await mutCtrl.executeRequest({
    idempotent: false,
    fn: () => {
      mutCalls += 1;
      return new Promise((resolve) => setTimeout(() => resolve({ status: 201, ok: true }), 80));
    }
  });
  assert.equal(mutCalls, 1, 'Mutating request must never retry after caller-side timeout');
  assert.equal(mutRes.errorType, 'TIMEOUT');
  assert.equal(mutRes.timeoutEnforcement, 'CALLER_SIDE_DEADLINE');
});

test('G11: assignee self-check seeing restricted comment CAN reach READY without leaking role or comment ID', async () => {
  const response = await evaluateIssueReadinessPipeline({
    req: {
      context: {
        accountId: 'acct-assignee',
        siteUrl: `https://${SITE_HOST}`,
        extension: { issue: { id: '10023' }, project: { id: '10000' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getIssue() {
        return {
          status: 200,
          ok: true,
          body: {
            id: '10023',
            key: 'PROJ-1',
            fields: {
              project: { id: '10000' },
              assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
              reporter: null,
              description: null,
              issuelinks: []
            }
          }
        };
      },
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return {
          status: 200,
          ok: true,
          body: {
            total: 1,
            comments: [
              {
                id: '9002',
                visibility: { type: 'role', value: 'Developers' },
                body: {
                  type: 'doc',
                  content: [
                    {
                      type: 'inlineCard',
                      attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537/Spec` }
                    }
                  ]
                }
              }
            ]
          }
        };
      }
    },
    asAppJiraClient: {},
    asUserConfluenceClient: {
      async checkPermission() {
        return { status: 200, ok: true, body: { hasPermission: true, errors: [] } };
      },
      async getPage() {
        return { status: 200, ok: true, body: { id: '4161537', title: 'Dev Spec' } };
      }
    },
    asAppConfluenceClient: {},
    getActionRefSecret: async () => TEST_SECRET,
    nowFn: () => 1_700_000_000_000
  });

  assert.equal(response.overallStatus, OVERALL_READINESS_STATUS.READY);
  assert.equal(response.discoveryStatus, DISCOVERY_STATUS.COMPLETE);
  assert.doesNotMatch(JSON.stringify(response), /comment:9002|Developers/i);
});

test('G14: reporter fallback never claims jiraIssueAccessVerified=true and neutral Jira comments never mention unverified contacts', async () => {
  // 1. Reporter fallback must report jiraIssueAccessVerified: false
  const jiraRes = await verifyJiraAccess({
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' },
      reporter: { accountId: 'acct-reporter', displayName: 'Reporter' }
    },
    linkedJiraIssues: [
      {
        resourceType: RESOURCE_TYPE.JIRA_ISSUE,
        resourceId: '47661',
        displayTitle: 'SEC-1',
        canonicalUrl: `https://${SITE_HOST}/browse/SEC-1`,
        sources: ['issuelinks'],
        viewerAuthorized: true,
        linkedToIssue: true
      }
    ],
    asAppJiraClient: {
      async checkBulkPermissions() {
        return {
          status: 200,
          ok: true,
          body: { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [10023] }] }
        };
      }
    }
  });

  const blocked = jiraRes.jiraItems[0];
  assert.equal(blocked.status, ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED);
  assert.equal(blocked.suggestedContact.accountId, 'acct-reporter');
  assert.equal(blocked.suggestedContact.contactConfidence, CONTACT_CONFIDENCE.SUGGESTED_ONLY);
  assert.equal(
    blocked.suggestedContact.jiraIssueAccessVerified,
    false,
    'Reporter fallback must NEVER claim jiraIssueAccessVerified=true without verification'
  );

  // 2. Neutral Jira comment ADF must NOT @mention contacts whose Jira issue access is unverified
  const adfWithUnverified = buildNeutralJiraCommentAdf({
    requestId: 'req-uuid-123',
    assigneeAccountId: 'acct-assignee',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    suggestedContact: {
      contactKind: CONTACT_KIND.INDIVIDUAL_USER,
      accountId: 'acct-confluence-owner',
      jiraIssueAccessVerified: false
    }
  });
  const adfStr = JSON.stringify(adfWithUnverified);
  assert.match(adfStr, /acct-assignee/);
  assert.doesNotMatch(
    adfStr,
    /acct-confluence-owner/,
    'Neutral Jira comment must NOT mention a contact whose Jira access is unverified'
  );

  // Even if jiraIssueAccessVerified is omitted, fail closed (do NOT mention)
  const adfOmittedFlag = buildNeutralJiraCommentAdf({
    requestId: 'req-uuid-124',
    assigneeAccountId: 'acct-assignee',
    resourceType: RESOURCE_TYPE.JIRA_ISSUE,
    suggestedContact: {
      contactKind: CONTACT_KIND.INDIVIDUAL_USER,
      accountId: 'acct-unverified-contact'
    }
  });
  assert.doesNotMatch(JSON.stringify(adfOmittedFlag), /acct-unverified-contact/);

  // F-2: truthy string "false" in projectReadinessItem MUST NOT coerce to jiraIssueAccessVerified: true
  const projected = projectReadinessItem({
    item: {
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: '4161537',
      displayTitle: 'Spec',
      canonicalUrl: `https://${SITE_HOST}/wiki/spaces/ENG/pages/4161537`,
      sources: ['remotelink'],
      status: ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED,
      viewerAuthorized: true,
      redacted: false,
      suggestedContact: {
        contactKind: CONTACT_KIND.INDIVIDUAL_USER,
        accountId: 'acct-owner-1',
        roleBasis: 'confluence_page_owner',
        contactConfidence: CONTACT_CONFIDENCE.SUGGESTED_ONLY,
        jiraIssueAccessVerified: 'false',
        guidanceText: 'Manual contact.'
      }
    },
    context: {
      viewerAccountId: 'acct-assignor',
      issueId: '10023',
      viewerIsAssignee: false,
      assignee: { accountId: 'acct-assignee', displayName: 'Assignee' }
    }
  });
  assert.equal(projected.suggestedContact.jiraIssueAccessVerified, false);
});
