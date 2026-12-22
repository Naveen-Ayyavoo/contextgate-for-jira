import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ITEM_VERIFICATION_STATUS,
  DISCOVERY_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import {
  classifyUrlReference,
  classifyRemoteLinkReference
} from '../src/discovery/urlClassifier.js';
import { extractLinksFromAdf } from '../src/discovery/adfTraverser.js';
import { discoverIssueContext } from '../src/discovery/extractor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_HOST = 'example-site.atlassian.net';

test('Increment 4 Regression #1: rejects non-HTTPS URLs, URL credentials, and non-default ports as MALFORMED_URL', () => {
  const invalidUrls = [
    'http://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537/Spec',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'ftp://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
    'https://user:pass@example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
    'https://user@example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
    'https://example-site.atlassian.net:8443/wiki/spaces/ENG/pages/4161537',
    'not a url at all'
  ];

  for (const url of invalidUrls) {
    const res = classifyUrlReference(url, SITE_HOST);
    assert.equal(res.status, ITEM_VERIFICATION_STATUS.MALFORMED_URL, `Expected MALFORMED_URL for ${url}`);
    assert.equal(res.resourceType, RESOURCE_TYPE.MALFORMED);
    assert.equal(res.resourceId, null, `Must not extract resourceId for ${url}`);
  }

  // Explicit default port :443 on HTTPS is allowed
  const defaultPort = classifyUrlReference(
    'https://example-site.atlassian.net:443/wiki/spaces/ENG/pages/4161537/Spec',
    SITE_HOST
  );
  assert.equal(defaultPort.resourceType, RESOURCE_TYPE.CONFLUENCE_PAGE);
  assert.equal(defaultPort.resourceId, '4161537');
});

test('Increment 4 Regression #2: flags conflicting globalId and URL identifiers as MALFORMED_URL', () => {
  const conflict1 = classifyRemoteLinkReference({
    url: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/111111/Design',
    globalId: 'appId=abc-123&pageId=222222',
    currentSiteHost: SITE_HOST
  });
  assert.equal(conflict1.status, ITEM_VERIFICATION_STATUS.MALFORMED_URL);
  assert.equal(conflict1.reasonKey, 'remotelink_id_conflict');
  assert.equal(conflict1.resourceId, null);

  const conflictViewpage = classifyRemoteLinkReference({
    url: 'https://example-site.atlassian.net/wiki/pages/viewpage.action?pageId=111111',
    globalId: 'appId=abc-123&pageId=999999',
    currentSiteHost: SITE_HOST
  });
  assert.equal(conflictViewpage.status, ITEM_VERIFICATION_STATUS.MALFORMED_URL);
  assert.equal(conflictViewpage.reasonKey, 'remotelink_id_conflict');
  assert.equal(conflictViewpage.resourceId, null);

  // Matching globalId and URL succeeds cleanly
  const matching = classifyRemoteLinkReference({
    url: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537/Design',
    globalId: 'appId=abc-123&pageId=4161537',
    currentSiteHost: SITE_HOST
  });
  assert.equal(matching.resourceType, RESOURCE_TYPE.CONFLUENCE_PAGE);
  assert.equal(matching.resourceId, '4161537');
  assert.equal(matching.status, null);
});

test('Increment 4 Regression #3: external-host URL with valid globalId classifies as EXTERNAL_HOST and ignores globalId', () => {
  const res = classifyRemoteLinkReference({
    url: 'https://other-tenant.atlassian.net/wiki/spaces/ENG/pages/4161537/Foreign',
    globalId: 'appId=abc-123&pageId=4161537',
    currentSiteHost: SITE_HOST
  });
  assert.equal(res.status, ITEM_VERIFICATION_STATUS.EXTERNAL_HOST);
  assert.equal(res.resourceType, RESOURCE_TYPE.EXTERNAL);
  assert.equal(res.resourceId, null, 'External-host remote link must ignore globalId pageId');

  // External host with non-HTTPS is still MALFORMED_URL (scheme validated first)
  const badExt = classifyRemoteLinkReference({
    url: 'http://other-tenant.atlassian.net/wiki/spaces/ENG/pages/4161537',
    globalId: 'appId=abc-123&pageId=4161537',
    currentSiteHost: SITE_HOST
  });
  assert.equal(badExt.status, ITEM_VERIFICATION_STATUS.MALFORMED_URL);
  assert.equal(badExt.resourceId, null);
});

test('Increment 4 Regression #4: missing URL with an otherwise valid globalId fails closed as MALFORMED_URL', () => {
  for (const missingUrl of [null, undefined, '', '   ']) {
    const res = classifyRemoteLinkReference({
      url: missingUrl,
      globalId: 'appId=abc-123&pageId=4161537',
      currentSiteHost: SITE_HOST
    });
    assert.equal(res.status, ITEM_VERIFICATION_STATUS.MALFORMED_URL);
    assert.equal(res.resourceType, RESOURCE_TYPE.MALFORMED);
    assert.equal(res.resourceId, null, 'Must never trust globalId pageId without a verified same-site URL');
    assert.equal(res.reasonKey, 'missing_url_unverified_host');
  }
});

test('Increment 4 Regression #5: non-Confluence URLs containing pageId query parameter are NOT classified as Confluence pages', () => {
  const jiraWithPageId = classifyUrlReference(
    'https://example-site.atlassian.net/browse/PROJ-99?pageId=4161537',
    SITE_HOST
  );
  assert.notEqual(jiraWithPageId.resourceType, RESOURCE_TYPE.CONFLUENCE_PAGE);
  assert.equal(jiraWithPageId.jiraIssueKey, 'PROJ-99');

  const appWithPageId = classifyUrlReference(
    'https://example-site.atlassian.net/jira/your-work?pageId=4161537',
    SITE_HOST
  );
  assert.equal(appWithPageId.resourceType, RESOURCE_TYPE.UNSUPPORTED_INTERNAL);
  assert.equal(appWithPageId.status, ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE);
  assert.equal(appWithPageId.resourceId, null);

  const wikiOverviewWithPageId = classifyUrlReference(
    'https://example-site.atlassian.net/wiki/spaces/ENG/overview?pageId=4161537',
    SITE_HOST
  );
  assert.equal(wikiOverviewWithPageId.resourceType, RESOURCE_TYPE.UNSUPPORTED_INTERNAL);
  assert.equal(wikiOverviewWithPageId.resourceSubtype, 'confluence_overview');
  assert.equal(wikiOverviewWithPageId.resourceId, null);

  // Only exact /wiki/pages/viewpage.action?pageId=<validId> is a Confluence page
  const validViewpage = classifyUrlReference(
    'https://example-site.atlassian.net/wiki/pages/viewpage.action?pageId=4161537',
    SITE_HOST
  );
  assert.equal(validViewpage.resourceType, RESOURCE_TYPE.CONFLUENCE_PAGE);
  assert.equal(validViewpage.resourceId, '4161537');
});

test('Increment 4 Regression #6: malformed numeric resource paths classify as MALFORMED_URL', () => {
  const malformedPaths = [
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/123abc',
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/123-not-numeric',
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/0',
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/00123',
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/12345678901234567890', // 20 digits (>19)
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/edit-v2/123abc',
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/edit-v2/',
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/edit-v2/0',
    'https://example-site.atlassian.net/wiki/pages/viewpage.action?pageId=123abc',
    'https://example-site.atlassian.net/wiki/pages/viewpage.action?pageId=0',
    'https://example-site.atlassian.net/wiki/pages/viewpage.action?pageId=12345678901234567890',
    'https://example-site.atlassian.net/wiki/pages/viewpage.action?pageId=111&pageId=222',
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/..%2f4161537'
  ];

  for (const url of malformedPaths) {
    const res = classifyUrlReference(url, SITE_HOST);
    assert.equal(res.status, ITEM_VERIFICATION_STATUS.MALFORMED_URL, `Expected MALFORMED_URL for ${url}`);
    assert.equal(res.resourceType, RESOURCE_TYPE.MALFORMED);
    assert.equal(res.resourceId, null, `Must not extract resourceId for malformed path ${url}`);
  }

  // Valid edit-v2 URL works
  const validEditV2 = classifyUrlReference(
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/edit-v2/4161537',
    SITE_HOST
  );
  assert.equal(validEditV2.resourceType, RESOURCE_TYPE.CONFLUENCE_PAGE);
  assert.equal(validEditV2.resourceId, '4161537');
});

test('Increment 4: unsupported Confluence resource types and shortlinks are honestly classified', () => {
  const cases = [
    [
      'https://example-site.atlassian.net/wiki/spaces/ENG/blog/2026/12/18/555555/Release',
      RESOURCE_TYPE.UNSUPPORTED_INTERNAL,
      ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE,
      'confluence_blogpost'
    ],
    [
      'https://example-site.atlassian.net/wiki/spaces/ENG/whiteboard/666666',
      RESOURCE_TYPE.UNSUPPORTED_INTERNAL,
      ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE,
      'confluence_whiteboard'
    ],
    [
      'https://example-site.atlassian.net/wiki/spaces/ENG/database/777777',
      RESOURCE_TYPE.UNSUPPORTED_INTERNAL,
      ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE,
      'confluence_database'
    ],
    [
      'https://example-site.atlassian.net/wiki/spaces/ENG/folder/888888',
      RESOURCE_TYPE.UNSUPPORTED_INTERNAL,
      ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE,
      'confluence_folder'
    ],
    [
      'https://example-site.atlassian.net/wiki/spaces/ENG/overview',
      RESOURCE_TYPE.UNSUPPORTED_INTERNAL,
      ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE,
      'confluence_overview'
    ],
    [
      'https://example-site.atlassian.net/wiki/x/AbCdEf12',
      RESOURCE_TYPE.CONFLUENCE_SHORTLINK,
      ITEM_VERIFICATION_STATUS.UNRESOLVED_SHORTLINK,
      null
    ]
  ];

  for (const [url, expectedType, expectedStatus, expectedSubtype] of cases) {
    const res = classifyUrlReference(url, SITE_HOST);
    assert.equal(res.resourceType, expectedType, `resourceType mismatch for ${url}`);
    assert.equal(res.status, expectedStatus, `status mismatch for ${url}`);
    assert.equal(res.resourceSubtype, expectedSubtype, `subtype mismatch for ${url}`);
    assert.equal(res.resourceId, null, `Unsupported/shortlink must not expose page resourceId for ${url}`);
  }
});

test('Increment 4: nested ADF traversal extracts cards and link marks with provenance and guards extreme depth', () => {
  const nestedAdf = {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              {
                type: 'tableCell',
                content: [
                  {
                    type: 'panel',
                    content: [
                      {
                        type: 'paragraph',
                        content: [
                          {
                            type: 'inlineCard',
                            attrs: { url: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/101/A' }
                          },
                          {
                            type: 'text',
                            text: 'Spec link',
                            marks: [
                              {
                                type: 'link',
                                attrs: { href: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/102/B' }
                              }
                            ]
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        type: 'blockCard',
        attrs: { url: 'https://example-site.atlassian.net/wiki/x/short1' }
      },
      {
        type: 'embedCard',
        attrs: { url: 'https://example-site.atlassian.net/wiki/spaces/ENG/whiteboard/500' }
      }
    ]
  };

  const links = extractLinksFromAdf(nestedAdf, 'description');
  assert.equal(links.length, 4);
  assert.equal(links[0].source, 'description:inlineCard');
  assert.equal(links[1].source, 'description:linkMark');
  assert.equal(links[2].source, 'description:blockCard');
  assert.equal(links[3].source, 'description:embedCard');

  // Extreme depth (200 levels) does not throw RangeError and stops cleanly past depth limit
  let deep = { type: 'inlineCard', attrs: { url: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/999' } };
  for (let i = 0; i < 200; i += 1) {
    deep = { type: 'blockquote', content: [deep] };
  }
  const deepRes = extractLinksFromAdf(deep, 'comment:1');
  assert.equal(deepRes.length, 0);
});

test('Increment 4: extractor deduplicates, merges Jira issuelinks, ignores self-links, and tracks provenance', async () => {
  const issue = {
    id: '10023',
    key: 'PROJ-2',
    fields: {
      description: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'inlineCard',
                attrs: { url: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537/Spec' }
              },
              {
                type: 'inlineCard',
                attrs: { url: 'https://example-site.atlassian.net/browse/PROJ-2' } // self-link -> ignored
              },
              {
                type: 'inlineCard',
                attrs: { url: 'https://example-site.atlassian.net/browse/PROJ-5' } // matches issuelinks -> merged
              },
              {
                type: 'inlineCard',
                attrs: { url: 'https://example-site.atlassian.net/browse/OTHER-9' } // unlinked Jira URL -> unsupported
              }
            ]
          }
        ]
      },
      issuelinks: [
        {
          id: 'link-1',
          outwardIssue: {
            id: '10055',
            key: 'PROJ-5',
            fields: { summary: 'Backend Dependency' }
          }
        }
      ]
    }
  };

  const result = await discoverIssueContext({
    issue,
    currentSiteHost: SITE_HOST,
    asUserJiraClient: {
      async getRemoteLinks() {
        return {
          status: 200,
          ok: true,
          body: [
            {
              id: 1,
              globalId: 'appId=abc&pageId=4161537',
              object: {
                url: 'https://example-site.atlassian.net/wiki/pages/viewpage.action?pageId=4161537',
                title: 'Spec'
              }
            },
            {
              id: 2,
              object: { url: 'https://external.example.com/docs/1' }
            }
          ]
        };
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
                body: {
                  type: 'doc',
                  content: [
                    {
                      type: 'inlineCard',
                      attrs: { url: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537/Spec' }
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

  assert.equal(result.discoveryStatus, DISCOVERY_STATUS.COMPLETE);
  assert.equal(result.remoteLinksFetched, true);
  assert.equal(result.commentsTruncated, false);
  assert.equal(result.truncatedLinks, false);

  // Page 4161537 deduplicated across remotelink, description, and comment:9001
  const pages = result.confluencePages;
  assert.equal(pages.length, 1);
  assert.equal(pages[0].resourceId, '4161537');
  assert.deepEqual(pages[0].sources, ['remotelink', 'description:inlineCard', 'comment:9001:inlineCard']);

  // PROJ-5 merged from issuelinks + description without duplicate
  assert.equal(result.linkedJiraIssues.length, 1);
  assert.equal(result.linkedJiraIssues[0].resourceId, '10055');
  assert.equal(result.linkedJiraIssues[0].viewerAuthorized, true);
  assert.deepEqual(result.linkedJiraIssues[0].sources, ['issuelinks', 'description:inlineCard']);

  // PROJ-2 self-link ignored; OTHER-9 classified as jira_unlinked_url
  assert.equal(result.otherInternalItems.length, 1);
  assert.equal(result.otherInternalItems[0].status, ITEM_VERIFICATION_STATUS.UNSUPPORTED_RESOURCE_TYPE);
  assert.equal(result.otherInternalItems[0].resourceSubtype, 'jira_unlinked_url');

  // External skipped count = 1
  assert.equal(result.externalItems.length, 1);
  assert.equal(result.externalSkippedCount, 1);
});

test('Increment 4: bounded comment pagination (120 comments -> 100 fetched, 20 omitted, PARTIAL)', async () => {
  const pagesRequested = [];
  const makeComment = (idx) => ({
    id: String(idx),
    body: {
      type: 'doc',
      content: []
    }
  });

  const res = await discoverIssueContext({
    issue: { id: '10023', key: 'PROJ-1', fields: { description: null, issuelinks: [] } },
    currentSiteHost: SITE_HOST,
    asUserJiraClient: {
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage(_issueId, startAt, maxResults) {
        pagesRequested.push({ startAt, maxResults });
        const batch = Array.from({ length: 50 }, (_, i) => makeComment(startAt + i + 1));
        return { status: 200, ok: true, body: { total: 120, comments: batch } };
      }
    }
  });

  assert.equal(pagesRequested.length, 2, 'Must cap comment fetches at 2 pages (100 comments)');
  assert.deepEqual(pagesRequested, [
    { startAt: 0, maxResults: 50 },
    { startAt: 50, maxResults: 50 }
  ]);
  assert.equal(res.commentsTruncated, true);
  assert.equal(res.omittedCommentsCount, 20);
  assert.equal(res.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
});

test('Increment 4: malformed remoteLinks, inaccessible comments, and >20 link caps produce PARTIAL discovery', async () => {
  // 25 Confluence pages in description -> capped at 20, omittedLinksCount = 5
  const descParagraphs = Array.from({ length: 25 }, (_, i) => ({
    type: 'inlineCard',
    attrs: { url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/${1000 + i}` }
  }));

  const res = await discoverIssueContext({
    issue: {
      id: '10023',
      key: 'PROJ-1',
      fields: {
        description: { type: 'doc', content: descParagraphs },
        issuelinks: []
      }
    },
    currentSiteHost: SITE_HOST,
    asUserJiraClient: {
      async getRemoteLinks() {
        return { status: 500, ok: false, body: 'Internal Server Error' };
      },
      async getCommentsPage() {
        return { status: 403, ok: false, body: { errorMessages: ['Forbidden'] } };
      }
    }
  });

  assert.equal(res.remoteLinksFetched, false);
  assert.equal(res.commentsTruncated, true);
  assert.equal(res.confluencePages.length, 20);
  assert.equal(res.truncatedLinks, true);
  assert.equal(res.omittedLinksCount, 5);
  assert.equal(res.discoveryStatus, DISCOVERY_STATUS.PARTIAL);

  // Malformed 200 remotelink body (not an array) -> remoteLinksFetched = false
  const badBody = await discoverIssueContext({
    issue: { id: '10023', key: 'PROJ-1', fields: { description: null, issuelinks: [] } },
    currentSiteHost: SITE_HOST,
    asUserJiraClient: {
      async getRemoteLinks() {
        return { status: 200, ok: true, body: { unexpected: true } };
      },
      async getCommentsPage() {
        return { status: 200, ok: true, body: { total: 'not-a-number', comments: null } };
      }
    }
  });
  assert.equal(badBody.remoteLinksFetched, false);
  assert.equal(badBody.commentsTruncated, true);
  assert.equal(badBody.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
});

test('Increment 4: adversarial URL/globalId bypass hardening (F-M1, CR-3, F-M4, F-L6)', async () => {
  // Benign %2F in query string does NOT cause false MALFORMED_URL (CR-3)
  const benignQuery = classifyUrlReference(
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537/Spec?continue=%2Fwiki%2Fhome',
    SITE_HOST
  );
  assert.equal(benignQuery.resourceType, RESOURCE_TYPE.CONFLUENCE_PAGE);
  assert.equal(benignQuery.resourceId, '4161537');

  // Empty userinfo, backslashes, leading control chars, .%2e traversal, empty authority, encoded pageId digits (F-M1)
  const bypassUrls = [
    'https://:@example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
    'https://@example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
    'https:\\\\example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
    'https://example-site.atlassian.net\\wiki\\spaces\\ENG\\pages\\4161537',
    '\nhttps://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/.%2e/4161537',
    'https:///wiki/spaces/ENG/pages/4161537',
    'https://example-site.atlassian.net/wiki/pages/viewpage.action?pageId=%34%31%36',
    'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537?pageId=999999',
    'https://example-site.atlassian.net/jira/your-work?selectedIssue=PROJ-1&selectedIssue=SEC-9'
  ];
  for (const url of bypassUrls) {
    const res = classifyUrlReference(url, SITE_HOST);
    assert.equal(res.status, ITEM_VERIFICATION_STATUS.MALFORMED_URL, `Expected MALFORMED_URL for bypass ${JSON.stringify(url)}`);
    assert.equal(res.resourceId, null);
  }

  // Duplicate / case-variant / semicolon / fragment / encoded globalId pageId bypasses (F-M1, CR-7)
  const badGlobalIds = [
    'appId=x&pageId=4161537&pageId=999999',
    'appId=x&pageId=',
    'appId=x&PAGEID=999999',
    'appId=x;pageId=999999',
    'appId=x&%70ageId=999999',
    'appId=x&pageId=4161537#pageId=999999'
  ];
  for (const gid of badGlobalIds) {
    const res = classifyRemoteLinkReference({
      url: 'https://example-site.atlassian.net/wiki/spaces/ENG/pages/4161537',
      globalId: gid,
      currentSiteHost: SITE_HOST
    });
    assert.equal(res.status, ITEM_VERIFICATION_STATUS.MALFORMED_URL, `Expected MALFORMED_URL for globalId ${gid}`);
    assert.equal(res.resourceId, null);
  }

  // Valid selectedIssue and 1-char Jira project key (F-L9)
  const selIssue = classifyUrlReference(
    'https://example-site.atlassian.net/jira/software/c/projects/A/boards/1?selectedIssue=A-7',
    SITE_HOST
  );
  assert.equal(selIssue.jiraIssueKey, 'A-7');
  assert.equal(selIssue.resourceSubtype, 'jira_unlinked_url');

  // Unsupported Confluence types strip canonicalUrl slugs to prevent accidental propagation (F-M4)
  const blog = classifyUrlReference(
    'https://example-site.atlassian.net/wiki/spaces/MA/blog/2026/12/18/555555/Confidential-Layoff-Plan',
    SITE_HOST
  );
  assert.equal(blog.canonicalUrl, null);
  assert.doesNotMatch(JSON.stringify(blog), /Confidential-Layoff-Plan/);

  // NaN / negative comment totals mark commentsTruncated=true (F-L6)
  const badTotal = await discoverIssueContext({
    issue: { id: '10023', key: 'PROJ-1', fields: { description: null, issuelinks: [] } },
    currentSiteHost: SITE_HOST,
    asUserJiraClient: {
      async getRemoteLinks() {
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage() {
        return { status: 200, ok: true, body: { total: Number.NaN, comments: [] } };
      }
    }
  });
  assert.equal(badTotal.commentsTruncated, true);
  assert.equal(badTotal.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
});

test('Increment 4: src/discovery/ contains zero Forge runtime imports', () => {
  const discoveryDir = path.resolve(__dirname, '../src/discovery');
  const files = fs.readdirSync(discoveryDir).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 3);
  for (const file of files) {
    const content = fs.readFileSync(path.join(discoveryDir, file), 'utf8');
    assert.doesNotMatch(content, /@forge\//, `${file} must have zero Forge runtime imports`);
  }
});
