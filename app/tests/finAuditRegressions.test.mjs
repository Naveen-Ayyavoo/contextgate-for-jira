import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REQUEST_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import {
  ENTITY_NAME,
  INDEX_BY_ASSIGNEE,
  INDEX_BY_KEY,
  INDEX_BY_PROJECT,
  INDEX_BY_REQUESTER,
  createKvsStore
} from '../src/remediation/kvsStore.js';
import {
  buildPrivacyAccountKey,
  runPrivacySyncService
} from '../src/privacy/syncService.js';
import {
  clearProjectRequestsService,
  getProjectHubDataService
} from '../src/remediation/projectHubService.js';
import { createForgeClients } from '../src/resolvers/index.js';
import { createLogger } from '../src/security/logger.js';
import {
  formatAccessRequestForDisplay
} from '../src/frontend/issuePanelModel.js';
import {
  parseClearRequestsResponse
} from '../src/frontend/projectHubModel.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const SITE_HOST = 'example-site.atlassian.net';
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const DAY_MS = 86_400_000;

class FakeFilter {
  constructor() {
    this.clauses = [];
  }
  and(field, clause) {
    this.clauses.push({ field, clause });
    return this;
  }
}
const FakeFilterConditions = {
  notExists: () => ({ condition: 'NOT_EXISTS', values: [true] }),
  equalTo: (value) => ({ condition: 'EQUAL_TO', values: [value] })
};
const FakeWhereConditions = {
  beginsWith: (value) => ({ condition: 'BEGINS_WITH', values: [value] })
};
const FakeMetadataField = { EXPIRE_TIME: 'EXPIRE_TIME' };
const FakeSort = { ASC: 'ASC', DESC: 'DESC' };

function evalFilter(record, filter) {
  if (!filter || !filter.clauses?.length) return true;
  for (const { field, clause } of filter.clauses) {
    if (clause.condition === 'NOT_EXISTS') {
      if (record !== undefined && record[field] !== undefined) return false;
    } else if (clause.condition === 'EQUAL_TO') {
      if (record === undefined || record[field] !== clause.values[0]) return false;
    }
  }
  return true;
}

function makeCondError(code = 'CONDITIONAL_CHECK_FAILED') {
  const err = new Error(`Condition check failed: ${code}`);
  err.code = code;
  return err;
}

function makeHeaders(map = {}) {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    get: (name) => (lower.has(String(name).toLowerCase()) ? lower.get(String(name).toLowerCase()) : null)
  };
}

function makeJsonResponse(status, body, headersMap = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: makeHeaders(headersMap),
    async text() {
      if (body === undefined || body === null) return '';
      return typeof body === 'string' ? body : JSON.stringify(body);
    }
  };
}

function createHarness({
  nowMs = BASE_MS,
  plainGetCostMs = 0,
  batchGetCostMs = 0,
  plainQueryCostMs = 0,
  entityQueryCostMs = 0,
  enableBatchGet = false,
  failDeleteHook = null,
  onPlainQuery = null
} = {}) {
  const nowRef = { ms: nowMs };
  const buckets = new Map();
  const plain = new Map();
  const expireTimes = new Map();
  const logEntries = [];
  let seq = 0;

  const getBucket = (name) => {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  };
  const expKey = (entityName, key) => `${entityName || 'PLAIN'}::${key}`;

  const kvsClient = {
    _buckets: buckets,
    _plain: plain,
    _expireTimes: expireTimes,
    async get(key, options) {
      if (plainGetCostMs) nowRef.ms += plainGetCostMs;
      const exp = expireTimes.get(expKey(null, key));
      if (exp !== undefined && Date.parse(exp) <= nowRef.ms) {
        plain.delete(key);
        expireTimes.delete(expKey(null, key));
        return undefined;
      }
      const val = plain.get(key);
      if (val === undefined) return undefined;
      const cloned = structuredClone(val);
      if (options?.metadataFields?.includes('EXPIRE_TIME')) {
        return { key, value: cloned, expireTime: exp };
      }
      return cloned;
    },
    ...(enableBatchGet
      ? {
          async batchGet(items) {
            if (!Array.isArray(items) || items.length > 25) {
              throw new Error(`batchGet limit exceeded: ${items?.length}`);
            }
            if (batchGetCostMs) nowRef.ms += batchGetCostMs;
            const successfulKeys = [];
            const failedKeys = [];
            for (const item of items) {
              const exp = expireTimes.get(expKey(null, item.key));
              if (exp !== undefined && Date.parse(exp) <= nowRef.ms) {
                plain.delete(item.key);
                expireTimes.delete(expKey(null, item.key));
                continue;
              }
              const val = plain.get(item.key);
              if (val !== undefined) {
                successfulKeys.push({
                  key: item.key,
                  value: structuredClone(val),
                  ...(exp !== undefined ? { expireTime: exp } : {})
                });
              }
            }
            return { successfulKeys, failedKeys };
          }
        }
      : {}),
    async set(key, value, options) {
      plain.set(key, structuredClone(value));
      if (options?.ttl?.value) {
        const secs = options.ttl.unit === 'DAYS' ? options.ttl.value * 86_400 : options.ttl.value;
        expireTimes.set(expKey(null, key), new Date(nowRef.ms + secs * 1000).toISOString());
      } else {
        expireTimes.delete(expKey(null, key));
      }
    },
    async delete(key) {
      plain.delete(key);
      expireTimes.delete(expKey(null, key));
    },
    query(options = {}) {
      const state = options;
      const builder = {
        where(prop, cond) {
          state.where = [{ property: prop, ...cond }];
          return builder;
        },
        limit(n) {
          if (n > 20) throw new Error(`Forge KVS plain query limit cannot exceed 20 (got ${n})`);
          state.limit = n;
          return builder;
        },
        cursor(c) {
          state.cursor = c;
          return builder;
        },
        async getMany() {
          if (plainQueryCostMs) nowRef.ms += plainQueryCostMs;
          const prefix = state.where?.[0]?.values?.[0] || '';
          const limit = state.limit ?? 20;
          const cursor = state.cursor || null;
          if (onPlainQuery) await onPlainQuery({ prefix, cursor, nowRef });
          let keys = Array.from(plain.keys())
            .filter((k) => {
              if (!k.startsWith(prefix)) return false;
              const exp = expireTimes.get(expKey(null, k));
              if (exp !== undefined && Date.parse(exp) <= nowRef.ms) {
                plain.delete(k);
                expireTimes.delete(expKey(null, k));
                return false;
              }
              return true;
            })
            .sort((a, b) => a.localeCompare(b));
          if (cursor) {
            keys = keys.filter((k) => k > cursor);
          }
          const slice = keys.slice(0, limit);
          const hasMore = keys.length > limit;
          return {
            results: slice.map((k) => ({
              key: k,
              value: structuredClone(plain.get(k)),
              ...(state.metadataFields?.includes('EXPIRE_TIME')
                ? { expireTime: expireTimes.get(expKey(null, k)) }
                : {})
            })),
            nextCursor: hasMore ? slice[slice.length - 1] : undefined
          };
        }
      };
      return builder;
    },
    entity(entityName) {
      const bucket = getBucket(entityName);
      return {
        async get(key, options) {
          const val = bucket.get(key);
          if (val === undefined) return undefined;
          const cloned = structuredClone(val);
          if (options?.metadataFields?.includes('EXPIRE_TIME')) {
            return { key, value: cloned, expireTime: expireTimes.get(expKey(entityName, key)) };
          }
          return cloned;
        },
        query(options = {}) {
          const state = {
            ...options,
            indexName: INDEX_BY_KEY,
            partition: null,
            prefix: null,
            limit: 100,
            cursor: null,
            sort: 'ASC'
          };
          const builder = {
            index(name, opts) {
              state.indexName = name;
              state.partition = opts?.partition || null;
              return builder;
            },
            where(cond) {
              if (cond?.condition === 'BEGINS_WITH') state.prefix = cond.values[0];
              return builder;
            },
            sort(s) {
              state.sort = s;
              return builder;
            },
            limit(n) {
              state.limit = n;
              return builder;
            },
            cursor(c) {
              state.cursor = c;
              return builder;
            },
            async getMany() {
              if (entityQueryCostMs) nowRef.ms += entityQueryCostMs;
              const matchedEntries = [];
              for (const [key, value] of bucket.entries()) {
                if (state.indexName === INDEX_BY_KEY && state.prefix) {
                  if (!key.startsWith(state.prefix)) continue;
                } else if (state.indexName === INDEX_BY_ASSIGNEE) {
                  if (value.targetAssigneeAccountId !== state.partition?.[0]) continue;
                } else if (state.indexName === INDEX_BY_REQUESTER) {
                  if (value.requesterAccountId !== state.partition?.[0]) continue;
                } else if (state.indexName === INDEX_BY_PROJECT) {
                  if (value.projectId !== state.partition?.[0]) continue;
                }
                matchedEntries.push([key, value]);
              }
              if (state.indexName === INDEX_BY_KEY && state.prefix) {
                matchedEntries.sort((a, b) => a[0].localeCompare(b[0]));
              } else if (state.indexName === INDEX_BY_PROJECT) {
                matchedEntries.sort((a, b) =>
                  String(b[1].updatedAt).localeCompare(String(a[1].updatedAt))
                );
              }
              const startIdx = state.cursor ? Number(state.cursor) : 0;
              const slice = matchedEntries.slice(startIdx, startIdx + state.limit).map(([key, value]) => ({
                key,
                value: structuredClone(value),
                ...(state.metadataFields?.includes('EXPIRE_TIME')
                  ? { expireTime: expireTimes.get(expKey(entityName, key)) }
                  : {})
              }));
              const nextCursor =
                startIdx + state.limit < matchedEntries.length
                  ? String(startIdx + state.limit)
                  : undefined;
              return { results: slice, nextCursor };
            }
          };
          return builder;
        }
      };
    },
    transact() {
      const ops = [];
      const tx = {
        check(key, opts) {
          ops.push({ op: 'check', key, opts });
          return tx;
        },
        set(key, value, opts, setOpts) {
          ops.push({ op: 'set', key, value: structuredClone(value), opts, setOpts });
          return tx;
        },
        delete(key, opts) {
          ops.push({ op: 'delete', key, opts });
          return tx;
        },
        async execute() {
          for (const step of ops) {
            if (step.op === 'delete' && failDeleteHook && failDeleteHook(step.key)) {
              throw makeCondError('CONDITIONAL_CHECK_FAILED');
            }
            const entityName = step.opts?.entityName;
            const current = entityName ? getBucket(entityName).get(step.key) : plain.get(step.key);
            if (step.opts?.conditions && !evalFilter(current, step.opts.conditions)) {
              throw makeCondError('CONDITIONAL_CHECK_FAILED');
            }
          }
          for (const step of ops) {
            const entityName = step.opts?.entityName;
            if (step.op === 'set') {
              if (entityName) getBucket(entityName).set(step.key, step.value);
              else plain.set(step.key, step.value);
              if (step.setOpts?.ttl?.value) {
                const secs =
                  step.setOpts.ttl.unit === 'DAYS'
                    ? step.setOpts.ttl.value * 86_400
                    : step.setOpts.ttl.value;
                expireTimes.set(
                  expKey(entityName || null, step.key),
                  new Date(nowRef.ms + secs * 1000).toISOString()
                );
              } else {
                expireTimes.delete(expKey(entityName || null, step.key));
              }
            } else if (step.op === 'delete') {
              if (entityName) getBucket(entityName).delete(step.key);
              else plain.delete(step.key);
              expireTimes.delete(expKey(entityName || null, step.key));
            }
          }
        }
      };
      return tx;
    }
  };

  const kvsStore = createKvsStore({
    kvsClient,
    FilterClass: FakeFilter,
    FilterConditionsObj: FakeFilterConditions,
    WhereConditionsObj: FakeWhereConditions,
    MetadataFieldEnum: FakeMetadataField,
    SortEnum: FakeSort,
    randomUuid: () => `req-${++seq}`,
    nowFn: () => new Date(nowRef.ms).toISOString()
  });

  const sink = {
    info: (line) => logEntries.push(JSON.parse(line)),
    warn: (line) => logEntries.push(JSON.parse(line)),
    error: (line) => logEntries.push(JSON.parse(line))
  };
  const log = createLogger({ sink, nowFn: () => new Date(nowRef.ms).toISOString() });

  async function seedRequest({
    slotKey,
    issueId = '1001',
    projectId = '100',
    resourceType = RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId = '555',
    targetAssigneeAccountId,
    requesterAccountId,
    createdAt = new Date(nowRef.ms).toISOString(),
    status = REQUEST_STATUS.OPEN,
    ttlSeconds = 90 * 86_400
  }) {
    const rec = {
      requestId: `req-${++seq}`,
      issueId,
      projectId,
      resourceType,
      resourceId,
      targetAssigneeAccountId,
      requesterAccountId,
      status,
      supersededReason: 'NONE',
      version: 1,
      commentState: 'NOT_REQUESTED',
      jiraCommentId: 'NONE',
      createdAt,
      updatedAt: createdAt,
      resolvedAt: 'NONE'
    };
    getBucket(ENTITY_NAME).set(slotKey, rec);
    if (ttlSeconds !== null) {
      expireTimes.set(
        expKey(ENTITY_NAME, slotKey),
        new Date(Date.parse(createdAt) + ttlSeconds * 1000).toISOString()
      );
    }
    return rec;
  }

  async function seedWatermark(accountId, { ttlDays = 60, nextDueDays = 5 } = {}) {
    const key = buildPrivacyAccountKey(accountId);
    const expiresAt = new Date(nowRef.ms + ttlDays * DAY_MS).toISOString();
    plain.set(key, {
      lastReportedAt: new Date(nowRef.ms).toISOString(),
      nextReportDueAt: new Date(nowRef.ms + nextDueDays * DAY_MS).toISOString(),
      lastRefreshedAt: null,
      expiresAt
    });
    expireTimes.set(expKey(null, key), expiresAt);
  }

  return { kvsClient, kvsStore, nowRef, seedRequest, seedWatermark, log, logEntries };
}

function makeAdfWithLink(url) {
  return {
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'inlineCard', attrs: { url } }] }]
  };
}

// ============================================================================
// FIN-001: Project Hub short-circuit discovery + budget-aware pagination
//          Tested at 14, 20, and 50 open requests (incl. hidden items)
// ============================================================================
test('FIN-001: Project Hub short-circuits comments after remoteLink match and paginates losslessly at 14, 20, and 50 open requests without wiping', async () => {
  for (const totalRequests of [14, 20, 50]) {
    const h = createHarness({ nowMs: BASE_MS });
    const issueMap = new Map();
    const hiddenCount = totalRequests === 50 ? 5 : 0;
    const expectedVisible = totalRequests - hiddenCount;

    for (let i = 1; i <= totalRequests; i += 1) {
      const issueId = String(3000 + i);
      const pageId = String(80000 + i);
      const isHidden = i > expectedVisible;
      // Mix remote-link-only and comment-only placements
      const mode = i % 3 === 0 ? 'comment' : 'remotelink';
      await h.seedRequest({
        slotKey: `slot:hub-${totalRequests}-${i}`,
        issueId,
        projectId: '100',
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: pageId,
        targetAssigneeAccountId: 'acct-assignee',
        requesterAccountId: 'acct-viewer',
        createdAt: new Date(BASE_MS + i * 1000).toISOString()
      });
      issueMap.set(issueId, { issueKey: `PRJ-${i}`, pageId, mode, isHidden });
    }

    let commentCallsOnRemoteLinkIssues = 0;
    const asUserJiraClient = {
      async getMyPermissions() {
        return {
          status: 200,
          ok: true,
          body: {
            permissions: {
              BROWSE_PROJECTS: { havePermission: true },
              ADMINISTER_PROJECTS: { havePermission: false }
            }
          }
        };
      },
      async searchJql(payload) {
        const ids = [...issueMap.keys()].filter((id) => payload.jql.includes(id));
        return {
          status: 200,
          ok: true,
          body: {
            isLast: true,
            issues: ids.map((id) => ({ id, fields: { project: { id: '100' } } }))
          }
        };
      },
      async getIssueHubContext(issueId) {
        const meta = issueMap.get(issueId);
        return {
          status: 200,
          ok: true,
          body: {
            id: issueId,
            key: meta.issueKey,
            fields: {
              project: { id: '100' },
              issuelinks: [],
              description: null,
              assignee: { accountId: 'acct-assignee' }
            }
          }
        };
      },
      async getRemoteLinks(issueId) {
        const meta = issueMap.get(issueId);
        if (meta.mode === 'remotelink') {
          return {
            status: 200,
            ok: true,
            body: [
              {
                object: {
                  url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/${meta.pageId}`
                }
              }
            ]
          };
        }
        return { status: 200, ok: true, body: [] };
      },
      async getCommentsPage(issueId) {
        const meta = issueMap.get(issueId);
        if (meta.mode === 'remotelink') {
          commentCallsOnRemoteLinkIssues += 1;
        }
        if (meta.mode === 'comment') {
          return {
            status: 200,
            ok: true,
            body: {
              total: 1,
              comments: [
                {
                  id: '1',
                  body: makeAdfWithLink(
                    `https://${SITE_HOST}/wiki/spaces/ENG/pages/${meta.pageId}`
                  )
                }
              ]
            }
          };
        }
        return { status: 200, ok: true, body: { total: 0, comments: [] } };
      }
    };
    const asUserConfluenceClient = {
      async getPage(pageId) {
        const entry = [...issueMap.values()].find((m) => m.pageId === pageId);
        if (entry?.isHidden) {
          return { status: 403, ok: false, body: {} };
        }
        return { status: 200, ok: true, body: { id: pageId, title: `Doc ${pageId}` } };
      }
    };

    const collected = new Set();
    let cursor;
    let pages = 0;
    while (pages < 15) {
      pages += 1;
      const res = await getProjectHubDataService({
        req: {
          context: {
            accountId: 'acct-viewer',
            siteUrl: `https://${SITE_HOST}`,
            extension: { project: { id: '100', key: 'PRJ' } }
          },
          payload: cursor ? { cursor } : {}
        },
        asUserJiraClient,
        asUserConfluenceClient,
        kvsStore: h.kvsStore,
        nowFn: () => h.nowRef.ms
      });

      assert.equal(
        res.scanMeta.revalidationFailed,
        false,
        `total=${totalRequests} page=${pages} must not fail revalidation`
      );
      for (const req of res.openRequests) {
        assert.equal(
          collected.has(req.requestId),
          false,
          `Duplicate requestId ${req.requestId} on total=${totalRequests}`
        );
        collected.add(req.requestId);
      }
      if (!res.hasMore || !res.nextCursor) {
        break;
      }
      cursor = res.nextCursor;
    }

    assert.equal(
      commentCallsOnRemoteLinkIssues,
      0,
      `total=${totalRequests}: getCommentsPage MUST be short-circuited when remoteLinks already matched pageId`
    );
    assert.equal(
      collected.size,
      expectedVisible,
      `total=${totalRequests}: must losslessly return all ${expectedVisible} authorized open requests and 0 hidden ones`
    );
  }
});

// ============================================================================
// FIN-002A: Closed-account erasure must NEVER resurrect via stale sweep:acc
// ============================================================================
test('FIN-002A: closed-account erasure during multi-run sweep never re-reports or resurrects priv:acct watermark', async () => {
  let blockClosedDelete = true;
  const h = createHarness({
    nowMs: BASE_MS,
    failDeleteHook: (key) => blockClosedDelete && key === 'slot:0001'
  });

  await h.seedRequest({
    slotKey: 'slot:0001',
    targetAssigneeAccountId: 'acct-closed',
    requesterAccountId: 'acct-keep'
  });
  for (let i = 2; i <= 2050; i += 1) {
    await h.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: 'acct-keep',
      requesterAccountId: 'acct-keep'
    });
  }

  await h.kvsStore.acquirePrivacyLease({ runId: 'seed-fin2a' });
  await h.kvsStore.savePrivacyCheckpointFenced({
    runId: 'seed-fin2a',
    expectedVersion: 0,
    erasureEpoch: 1,
    payload: {
      phase: 'SWEEPING',
      cyclePeriodDays: 7,
      pendingErasures: ['acct-closed'],
      pendingRefreshes: [],
      refreshDeferredUntil: {},
      orphanCleanupPending: false,
      pendingAckChunk: [],
      dueQueue: [],
      scanCursor: null,
      sweepStartedAt: null,
      lastFullSweepAt: null
    }
  });
  await h.kvsStore.releasePrivacyLease({ runId: 'seed-fin2a' });

  // Run 1: Phase 1 stuck on slot:0001
  await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fin2a-run1'
  });

  // Run 2 & 3: Delete succeeds -> acct-closed erased, sweep completes -> acct-closed MUST NEVER be reported or resurrected
  blockClosedDelete = false;
  const reportedIds = [];
  for (let run = 2; run <= 4; run += 1) {
    h.nowRef.ms = BASE_MS + run * DAY_MS;
    await runPrivacySyncService({
      kvsStore: h.kvsStore,
      reportAccountsFn: async (accounts) => {
        reportedIds.push(...accounts.map((a) => a.accountId));
        return makeJsonResponse(204, null);
      },
      getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
      log: h.log,
      nowFn: () => h.nowRef.ms,
      runId: `fin2a-run${run}`
    });
  }

  assert.equal(h.kvsClient._buckets.get(ENTITY_NAME).get('slot:0001'), undefined);
  assert.equal(
    reportedIds.includes('acct-closed'),
    false,
    'Erased closed account MUST NEVER be re-reported to /app/report-accounts'
  );
  assert.equal(
    h.kvsClient._plain.get(buildPrivacyAccountKey('acct-closed')),
    undefined,
    'Erased closed account priv:acct watermark MUST NEVER be resurrected'
  );
  assert.ok(reportedIds.includes('acct-keep'), 'Active account must still be reported normally');
});

// ============================================================================
// FIN-002B: Project Admin cleanup + stale pendingAckChunk crash recovery
//           must NEVER resurrect deleted account watermarks or re-report them
// ============================================================================
test('FIN-002B: Project Admin cleanup during multi-run sweep and stale pendingAckChunk recovery never re-report or resurrect cleaned accounts', async () => {
  const h = createHarness({ nowMs: BASE_MS });

  // Seed slot:0001 for acct-cleaned (Project 100) + 2,050 rows for acct-keep (Project 200) -> multi-run sweep
  await h.seedRequest({
    slotKey: 'slot:0001',
    issueId: '5001',
    projectId: '100',
    targetAssigneeAccountId: 'acct-cleaned',
    requesterAccountId: 'acct-cleaned'
  });
  for (let i = 2; i <= 2050; i += 1) {
    await h.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      issueId: '6001',
      projectId: '200',
      targetAssigneeAccountId: 'acct-keep',
      requesterAccountId: 'acct-keep'
    });
  }

  // Run 1: PARTIAL_SWEEP captures acct-cleaned in sweep:acc
  const r1 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fin2b-run1'
  });
  assert.equal(r1.status, 'PARTIAL_SWEEP');

  // Between Run 1 and Run 2: Project Admin clears Project 100 (deleting slot:0001!)
  const cleanupRes = await clearProjectRequestsService({
    req: {
      context: { accountId: 'acct-admin', extension: { project: { id: '100', key: 'PRJ' } } },
      payload: { confirm: true }
    },
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } } };
      },
      async searchJql() {
        return { status: 200, ok: true, body: { isLast: true, issues: [{ id: '5001', fields: { project: { id: '100' } } }] } };
      },
      async getIssueProject() {
        return { status: 200, ok: true, body: { id: '5001', key: 'PRJ-1', fields: { project: { id: '100' } } } };
      }
    },
    kvsStore: h.kvsStore,
    nowFn: () => h.nowRef.ms
  });
  assert.equal(cleanupRes.deletedCount, 1);

  // Also inject a stale pendingAckChunk entry (simulating crash after report before ack flush, followed by cleanup)
  const cpBefore = await h.kvsStore.getPrivacyCheckpoint();
  await h.kvsStore.acquirePrivacyLease({ runId: 'inject-ack' });
  await h.kvsStore.savePrivacyCheckpointFenced({
    runId: 'inject-ack',
    expectedVersion: cpBefore.version,
    expectedErasureEpoch: cpBefore.erasureEpoch,
    erasureEpoch: cpBefore.erasureEpoch,
    payload: {
      ...cpBefore.payload,
      pendingAckChunk: [
        {
          accountId: 'acct-cleaned',
          reportedAt: new Date(BASE_MS).toISOString(),
          maxExpiresAt: new Date(BASE_MS + 89 * DAY_MS).toISOString()
        }
      ]
    }
  });
  await h.kvsStore.releasePrivacyLease({ runId: 'inject-ack' });

  // Run 2 & 3: Finish sweep & reporting -> acct-cleaned MUST NOT be reported and priv:acct:acct-cleaned MUST NOT be resurrected
  const reportedIds = [];
  for (let run = 2; run <= 3; run += 1) {
    h.nowRef.ms = BASE_MS + run * DAY_MS;
    await runPrivacySyncService({
      kvsStore: h.kvsStore,
      reportAccountsFn: async (accounts) => {
        reportedIds.push(...accounts.map((a) => a.accountId));
        return makeJsonResponse(204, null);
      },
      getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
      log: h.log,
      nowFn: () => h.nowRef.ms,
      runId: `fin2b-run${run}`
    });
  }

  assert.equal(
    reportedIds.includes('acct-cleaned'),
    false,
    'Project-cleaned account must NOT be reported from stale sweep:acc'
  );
  assert.equal(
    h.kvsClient._plain.get(buildPrivacyAccountKey('acct-cleaned')),
    undefined,
    'Project-cleaned account watermark must NOT be resurrected via pendingAckChunk or stale sweep:acc'
  );
  assert.ok(reportedIds.includes('acct-keep'), 'Unrelated active account must still be reported');
});

// ============================================================================
// FIN-003: Sweep barrier eliminates livelock at 1,000 accounts under 80ms latency
//          and guarantees interruption-safe multi-run completion even under extreme latency
// ============================================================================
test('FIN-003: 1,000-account barrier completes without livelock under 80ms latency AND resumes checkpointed progress under extreme latency', async () => {
  // Part A: Exact audit reproduction latency (1,000 accounts, 80ms per plain KVS get, NO batchGet)
  const h1 = createHarness({ nowMs: BASE_MS, plainGetCostMs: 80, enableBatchGet: false });
  for (let i = 1; i <= 1000; i += 1) {
    const id = `acct-${String(i).padStart(4, '0')}`;
    await h1.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: id,
      requesterAccountId: id
    });
  }

  const reportedSet1 = new Set();
  let completed1 = false;
  for (let run = 1; run <= 5; run += 1) {
    h1.nowRef.ms = BASE_MS + run * DAY_MS;
    const res = await runPrivacySyncService({
      kvsStore: h1.kvsStore,
      reportAccountsFn: async (accounts) => {
        for (const a of accounts) reportedSet1.add(a.accountId);
        return makeJsonResponse(204, null);
      },
      getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
      log: h1.log,
      nowFn: () => h1.nowRef.ms,
      runId: `fin3-a-${run}`
    });
    if (res.status === 'OK' && reportedSet1.size === 1000) {
      completed1 = true;
      break;
    }
  }
  assert.equal(completed1, true, '1,000 accounts at 80ms/get must reach eventual completion (no livelock)');
  assert.equal(reportedSet1.size, 1000, 'All 1,000 accounts must be reported');

  // Part B: Extreme latency where EVEN batchGet/concurrency cannot finish 1,000 accounts in 1 run
  // (batchGet 25 keys takes 3,500ms -> 40 batches = 140s > 75s budget -> MUST checkpoint & resume across runs!)
  const h2 = createHarness({ nowMs: BASE_MS, batchGetCostMs: 3500, enableBatchGet: true });
  for (let i = 1; i <= 1000; i += 1) {
    const id = `acct-${String(i).padStart(4, '0')}`;
    await h2.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: id,
      requesterAccountId: id
    });
  }

  const reportedSet2 = new Set();
  const statuses2 = [];
  for (let run = 1; run <= 6; run += 1) {
    h2.nowRef.ms = BASE_MS + run * DAY_MS;
    const res = await runPrivacySyncService({
      kvsStore: h2.kvsStore,
      reportAccountsFn: async (accounts) => {
        for (const a of accounts) reportedSet2.add(a.accountId);
        return makeJsonResponse(204, null);
      },
      getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
      log: h2.log,
      nowFn: () => h2.nowRef.ms,
      runId: `fin3-b-${run}`
    });
    statuses2.push(res.status);
    if (reportedSet2.size === 1000 && res.status === 'OK') break;
  }
  assert.ok(
    statuses2.includes('PARTIAL_SWEEP'),
    'Extreme latency must trigger interruption-safe partial barrier yield'
  );
  assert.equal(
    reportedSet2.size,
    1000,
    'Checkpointed barrier progress must eventually report all 1,000 accounts across runs'
  );
});

// ============================================================================
// FIN-004: Orphan cleanup starvation eliminated via meaningful orphanCleanupPending
//          + observable non-PII aggregate log metrics + zero persisted cursors
// ============================================================================
test('FIN-004: orphanCleanupPending drives dedicated cleanup under budget pressure, deletes tail orphans, logs aggregate non-PII metrics, and persists zero cursors', async () => {
  // Exact audit reproduction: 600 active accounts + 50 tail orphans, 110ms/get, 350ms/plainQuery
  const h = createHarness({
    nowMs: BASE_MS,
    plainGetCostMs: 110,
    plainQueryCostMs: 350,
    enableBatchGet: false
  });
  for (let i = 1; i <= 600; i += 1) {
    const id = `acct-${String(i).padStart(4, '0')}`;
    await h.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: id,
      requesterAccountId: id
    });
    await h.seedWatermark(id, { ttlDays: 80, nextDueDays: 30 });
  }
  for (let j = 1; j <= 50; j += 1) {
    await h.seedWatermark(`zzz-orphan-${String(j).padStart(2, '0')}`, {
      ttlDays: 80,
      nextDueDays: 30
    });
  }

  for (let run = 1; run <= 4; run += 1) {
    h.nowRef.ms = BASE_MS + run * DAY_MS;
    await runPrivacySyncService({
      kvsStore: h.kvsStore,
      reportAccountsFn: async () => makeJsonResponse(204, null),
      getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
      log: h.log,
      nowFn: () => h.nowRef.ms,
      runId: `fin4-run${run}`
    });
    const rem = [...h.kvsClient._plain.keys()].filter((k) => k.includes('zzz-orphan')).length;
    if (rem === 0) break;
  }

  const remainingOrphans = [...h.kvsClient._plain.keys()].filter((k) =>
    k.includes('zzz-orphan')
  ).length;
  assert.equal(remainingOrphans, 0, 'All 50 tail orphans must be deleted instead of starving forever');

  const cp = await h.kvsStore.getPrivacyCheckpoint();
  assert.equal('orphanCursor' in cp.payload, false, 'Must NEVER persist raw Forge KVS pagination cursors');
  assert.equal(cp.payload.orphanCleanupPending, false, 'orphanCleanupPending must clear once cleanup completes');

  // Verify aggregate non-PII orphan observability metrics are present in structured logs
  const hasOrphanMetrics = h.logEntries.some(
    (e) =>
      typeof e.orphanScannedPages === 'number' &&
      e.orphanScannedPages > 0 &&
      typeof e.orphanDeletedCount === 'number' &&
      e.orphanDeletedCount > 0 &&
      typeof e.orphanCleanupStatus === 'string'
  );
  assert.equal(
    hasOrphanMetrics,
    true,
    'Structured logs must expose aggregate non-PII orphanScannedPages, orphanDeletedCount, and orphanCleanupStatus'
  );
  const serializedLogs = JSON.stringify(h.logEntries);
  assert.equal(serializedLogs.includes('zzz-orphan'), false, 'Logs must NEVER contain orphan accountIds');
});

// ============================================================================
// FIN-005: Deferred pendingRefreshes account must NOT escape /app/report-accounts
//          across multi-run sweeps, and authoritative status:closed erases it
// ============================================================================
test('FIN-005: deferred pendingRefreshes account reports on schedule across multi-run PARTIAL_SWEEP and erases authoritatively on status:closed', async () => {
  const h = createHarness({ nowMs: BASE_MS });
  const createdIso = new Date(BASE_MS).toISOString();

  await h.seedRequest({
    slotKey: 'slot:0001',
    targetAssigneeAccountId: 'acct-omitted',
    requesterAccountId: 'acct-keep',
    createdAt: createdIso
  });
  for (let i = 2; i <= 2050; i += 1) {
    await h.seedRequest({
      slotKey: `slot:${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: 'acct-keep',
      requesterAccountId: 'acct-keep',
      createdAt: createdIso
    });
  }

  // Day 0: 2 runs finish the initial 21-page sweep + report -> status:'updated', user/bulk omits acct-omitted
  let bulkCalls = 0;
  for (let run = 0; run < 2; run += 1) {
    h.nowRef.ms = BASE_MS + run * 60_000;
    await runPrivacySyncService({
      kvsStore: h.kvsStore,
      reportAccountsFn: async (accounts) => {
        const updated = accounts
          .filter((a) => a.accountId === 'acct-omitted')
          .map((a) => ({ accountId: a.accountId, status: 'updated' }));
        return makeJsonResponse(200, { accounts: updated }, { 'Cycle-Period': '7' });
      },
      getUsersBulkFn: async () => {
        bulkCalls += 1;
        return makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] });
      },
      log: h.log,
      nowFn: () => h.nowRef.ms,
      runId: `fin5-init-${run}`
    });
  }
  assert.equal(bulkCalls, 1, 'Initial cycle runs 1 bounded user/bulk check');

  // Day 7 (+2 min past initial refresh deferral): Phase 2 runs user/bulk (omitted -> bumps refreshDeferredUntil to Day 14); Phase 3 hits PARTIAL_SWEEP!
  const reportedAfterDay7 = [];
  h.nowRef.ms = BASE_MS + 7 * DAY_MS + 120_000;
  const rDay7 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async (accounts) => {
      reportedAfterDay7.push(...accounts);
      return makeJsonResponse(204, null);
    },
    getUsersBulkFn: async () => {
      bulkCalls += 1;
      return makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] });
    },
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fin5-day7'
  });
  assert.equal(rDay7.status, 'PARTIAL_SWEEP');

  // Day 8: Phase 3 finishes sweep -> MUST still report acct-omitted with oldest createdAt -> status:'closed' erases it!
  h.nowRef.ms = BASE_MS + 8 * DAY_MS;
  const rDay8 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async (accounts) => {
      reportedAfterDay7.push(...accounts);
      const closed = accounts
        .filter((a) => a.accountId === 'acct-omitted')
        .map((a) => ({ accountId: a.accountId, status: 'closed' }));
      return makeJsonResponse(200, { accounts: closed }, { 'Cycle-Period': '7' });
    },
    getUsersBulkFn: async () => {
      bulkCalls += 1;
      return makeJsonResponse(200, { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] });
    },
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fin5-day8'
  });

  assert.equal(rDay8.status, 'OK');
  assert.ok(
    reportedAfterDay7.some((a) => a.accountId === 'acct-omitted' && a.updatedAt === createdIso),
    'Deferred account MUST NOT escape /app/report-accounts after multi-run PARTIAL_SWEEP'
  );
  assert.equal(
    h.kvsClient._buckets.get(ENTITY_NAME).get('slot:0001'),
    undefined,
    'Authoritative status:closed must erase the deferred account record'
  );
  assert.equal(
    h.kvsClient._plain.get(buildPrivacyAccountKey('acct-omitted')),
    undefined,
    'Closed account watermark must be deleted'
  );
});

// ============================================================================
// FIN-006: Project Hub uses live issue.fields.assignee.accountId (NOT stale stored assignee)
// ============================================================================
test('FIN-006: Project Hub requires live issue assignee (not persisted targetAssigneeAccountId) for assignee self-check path', async () => {
  // 1. Verify createForgeClients requests assignee in getIssueHubContext
  let capturedPath = '';
  const fakeApi = {
    asUser: () => ({
      requestJira: async (p) => {
        capturedPath = String(p);
        return makeJsonResponse(200, { id: '1001', key: 'PRJ-1', fields: { project: { id: '100' }, assignee: null } });
      }
    }),
    asApp: () => ({})
  };
  const { asUserJiraClient: realClient } = createForgeClients(fakeApi, (s, ...v) =>
    s.reduce((acc, part, idx) => acc + part + (v[idx] ?? ''), '')
  );
  await realClient.getIssueHubContext('1001');
  assert.ok(
    capturedPath.includes('assignee'),
    `getIssueHubContext must request live assignee field (got: ${capturedPath})`
  );

  // 2. Former assignee opens Project Hub after issue was reassigned to acct-new-assignee
  //    (before Issue Panel reconciled ASSIGNEE_CHANGED) -> MUST NOT take assignee self-check path!
  const h = createHarness({ nowMs: BASE_MS });
  await h.seedRequest({
    slotKey: 'slot:reassigned-hub',
    issueId: '1001',
    projectId: '100',
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    resourceId: '55501',
    targetAssigneeAccountId: 'acct-former-assignee',
    requesterAccountId: 'acct-assignor'
  });

  let checkPermissionCalled = false;
  const hubRes = await getProjectHubDataService({
    req: {
      context: {
        accountId: 'acct-former-assignee',
        siteUrl: `https://${SITE_HOST}`,
        extension: { project: { id: '100', key: 'PRJ' } }
      },
      payload: {}
    },
    asUserJiraClient: {
      async getMyPermissions() {
        return { status: 200, ok: true, body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } } };
      },
      async searchJql() {
        return { status: 200, ok: true, body: { isLast: true, issues: [{ id: '1001', fields: { project: { id: '100' } } }] } };
      },
      async getIssueHubContext() {
        return {
          status: 200,
          ok: true,
          body: {
            id: '1001',
            key: 'PRJ-1',
            fields: {
              project: { id: '100' },
              issuelinks: [],
              description: makeAdfWithLink(`https://${SITE_HOST}/wiki/spaces/ENG/pages/55501`),
              assignee: { accountId: 'acct-new-assignee' }
            }
          }
        };
      }
    },
    asUserConfluenceClient: {
      async checkPermission() {
        checkPermissionCalled = true;
        return { status: 200, ok: true, body: { hasPermission: false } };
      },
      async getPage() {
        return { status: 403, ok: false, body: {} };
      }
    },
    kvsStore: h.kvsStore,
    nowFn: () => h.nowRef.ms
  });

  assert.equal(
    checkPermissionCalled,
    false,
    'Former assignee must NOT trigger assignee self-check path after reassignment'
  );
  assert.equal(
    hubRes.openRequests.length,
    0,
    'Former assignee lacking Confluence page read access must NOT see restricted page request'
  );
});

// ============================================================================
// Product Polish: Visible UI copy replaces internal KVS jargon cleanly
// ============================================================================
test('Product Polish: visible UI text replaces internal Forge KVS jargon while preserving security & scope disclosures', () => {
  const reqView = formatAccessRequestForDisplay({
    requestId: 'req-123',
    version: 2,
    resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
    displayTitle: 'Architecture Spec',
    redacted: false,
    status: REQUEST_STATUS.OPEN,
    commentState: 'POSTED',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    canCancel: true
  });
  assert.equal(reqView.persistedLabel.includes('Forge KVS'), false, 'persistedLabel must not expose Forge KVS jargon');
  assert.ok(reqView.persistedLabel.includes('ContextGate'), 'persistedLabel must reference ContextGate');

  const clearView = parseClearRequestsResponse({
    deletedCount: 2,
    migratedMovedCount: 0,
    conflictCount: 0,
    verificationFailed: false,
    budgetLimited: false,
    hasMore: false,
    nextCursor: null,
    cleanupScope: 'KVS_ONLY_JIRA_COMMENTS_PRESERVED'
  });
  assert.equal(clearView.title.includes('KVS'), false, 'Cleanup title must avoid internal KVS jargon');
  assert.equal(clearView.message.includes('Forge KVS'), false, 'Cleanup message must avoid Forge KVS jargon');
  assert.ok(
    clearView.message.includes('Jira comments were preserved'),
    'Cleanup message must preserve Jira-comment safety warning'
  );

  const issuePanelSrc = fs.readFileSync(path.join(APP_ROOT, 'src/frontend/issuePanel.jsx'), 'utf8');
  const projectHubSrc = fs.readFileSync(path.join(APP_ROOT, 'src/frontend/projectHub.jsx'), 'utf8');
  assert.equal(issuePanelSrc.includes('Request Persisted'), false, 'issuePanel.jsx must use Request Saved');
  assert.ok(issuePanelSrc.includes('Request Saved'), 'issuePanel.jsx must show Request Saved');
  assert.equal(
    projectHubSrc.includes('Clear Project KVS History'),
    false,
    'projectHub.jsx must use Clear Saved Request History'
  );
  assert.ok(
    projectHubSrc.includes('Clear Saved Request History'),
    'projectHub.jsx must display Clear Saved Request History'
  );
  assert.equal(projectHubSrc.includes('Forge KVS'), false, 'projectHub.jsx visible copy must not say Forge KVS');
});

// ============================================================================
// FIN-001B: Mid-page budget exhaustion after Sub-page 1 preserves verified items
//           and cursor without wiping legitimate requests or dropping Sub-page 2
// ============================================================================
test('FIN-001B: mid-page budget exhaustion preserves already-verified sub-page requests and resumes cleanly without loss', async () => {
  const h = createHarness({ nowMs: BASE_MS });
  const issueMap = new Map();
  for (let i = 1; i <= 15; i += 1) {
    const issueId = String(4000 + i);
    const pageId = String(70000 + i);
    await h.seedRequest({
      slotKey: `slot:midbudget-${i}`,
      issueId,
      projectId: '100',
      resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
      resourceId: pageId,
      targetAssigneeAccountId: 'acct-assignee',
      requesterAccountId: 'acct-viewer',
      createdAt: new Date(BASE_MS + i * 1000).toISOString()
    });
    issueMap.set(issueId, { issueKey: `MB-${i}`, pageId });
  }

  let clock = BASE_MS;
  let jqlCount = 0;
  const asUserJiraClient = {
    async getMyPermissions() {
      return { status: 200, ok: true, body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } } };
    },
    async searchJql(payload) {
      jqlCount += 1;
      // On second sub-page JQL call, exhaust soft deadline so sub-page 2 hits budgetLimited!
      if (jqlCount === 2) {
        clock += 17_000;
      }
      const ids = [...issueMap.keys()].filter((id) => payload.jql.includes(id));
      return {
        status: 200,
        ok: true,
        body: { isLast: true, issues: ids.map((id) => ({ id, fields: { project: { id: '100' } } })) }
      };
    },
    async getIssueHubContext(issueId) {
      const meta = issueMap.get(issueId);
      return {
        status: 200,
        ok: true,
        body: {
          id: issueId,
          key: meta.issueKey,
          fields: {
            project: { id: '100' },
            issuelinks: [],
            description: makeAdfWithLink(`https://${SITE_HOST}/wiki/spaces/ENG/pages/${meta.pageId}`),
            assignee: { accountId: 'acct-assignee' }
          }
        }
      };
    }
  };
  const asUserConfluenceClient = {
    async getPage(pageId) {
      return { status: 200, ok: true, body: { id: pageId, title: `Doc ${pageId}` } };
    }
  };

  // Page 1: Sub-page 1 (10 items) completes; Sub-page 2 hits budget -> MUST keep all 10 verified items & return nextCursor!
  const page1 = await getProjectHubDataService({
    req: {
      context: { accountId: 'acct-viewer', siteUrl: `https://${SITE_HOST}`, extension: { project: { id: '100', key: 'MB' } } },
      payload: {}
    },
    asUserJiraClient,
    asUserConfluenceClient,
    kvsStore: h.kvsStore,
    nowFn: () => clock
  });
  assert.equal(page1.openRequests.length, 10, 'Sub-page 1 verified items must NOT be wiped when Sub-page 2 hits budget');
  assert.equal(page1.scanMeta.budgetLimited, true);
  assert.equal(page1.hasMore, true);
  assert.ok(page1.nextCursor, 'Must preserve exact cursor for Sub-page 2 continuation');

  // Page 2 (fresh invocation clock): resumes from page1.nextCursor and returns remaining 5 items
  clock = BASE_MS + 60_000;
  const page2 = await getProjectHubDataService({
    req: {
      context: { accountId: 'acct-viewer', siteUrl: `https://${SITE_HOST}`, extension: { project: { id: '100', key: 'MB' } } },
      payload: { cursor: page1.nextCursor }
    },
    asUserJiraClient,
    asUserConfluenceClient,
    kvsStore: h.kvsStore,
    nowFn: () => clock
  });
  assert.equal(page2.openRequests.length, 5, 'Remaining 5 items must load cleanly on Next Page');
  assert.equal(page2.hasMore, false);
});

// ============================================================================
// FIN-002C: Concurrent request creation during cleanup/recovery preserves
//           newly active account while still pruning truly deleted accounts
// ============================================================================
test('FIN-002C: concurrent creation before pendingAckChunk/reporting live-check preserves newly active account while pruning deleted account', async () => {
  const h = createHarness({ nowMs: BASE_MS });

  // Seed a checkpoint with pendingAckChunk containing acct-deleted (no live rows) and acct-recreated (new live row),
  // plus 2,050 rows so Phase 3 ends in PARTIAL_SWEEP (orphan cleanup does NOT run — Phase 2B itself must not resurrect!)
  await h.seedRequest({
    slotKey: 'slot:recreated-1',
    targetAssigneeAccountId: 'acct-recreated',
    requesterAccountId: 'acct-recreated',
    createdAt: new Date(BASE_MS + 10 * DAY_MS).toISOString()
  });
  for (let i = 2; i <= 2050; i += 1) {
    await h.seedRequest({
      slotKey: `slot:fill-${String(i).padStart(4, '0')}`,
      targetAssigneeAccountId: 'acct-recreated',
      requesterAccountId: 'acct-recreated',
      createdAt: new Date(BASE_MS + 10 * DAY_MS).toISOString()
    });
  }

  await h.kvsStore.acquirePrivacyLease({ runId: 'seed-fin2c' });
  await h.kvsStore.savePrivacyCheckpointFenced({
    runId: 'seed-fin2c',
    expectedVersion: 0,
    erasureEpoch: 0,
    payload: {
      phase: 'SWEEPING',
      cyclePeriodDays: 7,
      pendingErasures: [],
      pendingRefreshes: [],
      refreshDeferredUntil: {},
      orphanCleanupPending: false,
      pendingAckChunk: [
        {
          accountId: 'acct-deleted',
          reportedAt: new Date(BASE_MS).toISOString(),
          maxExpiresAt: new Date(BASE_MS + 89 * DAY_MS).toISOString()
        },
        {
          accountId: 'acct-recreated',
          reportedAt: new Date(BASE_MS).toISOString(),
          maxExpiresAt: new Date(BASE_MS + 89 * DAY_MS).toISOString()
        }
      ],
      dueQueue: [],
      scanCursor: null,
      sweepStartedAt: null,
      lastFullSweepAt: null
    }
  });
  await h.kvsStore.releasePrivacyLease({ runId: 'seed-fin2c' });

  h.nowRef.ms = BASE_MS + 10 * DAY_MS;
  const res = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn: async () => makeJsonResponse(204, null),
    getUsersBulkFn: async () => makeJsonResponse(200, { isLast: true, values: [] }),
    log: h.log,
    nowFn: () => h.nowRef.ms,
    runId: 'fin2c-run'
  });

  assert.equal(res.status, 'PARTIAL_SWEEP');
  assert.equal(
    h.kvsClient._plain.get(buildPrivacyAccountKey('acct-deleted')),
    undefined,
    'Truly deleted account must NOT have watermark resurrected from stale pendingAckChunk'
  );
  assert.ok(
    h.kvsClient._plain.get(buildPrivacyAccountKey('acct-recreated')),
    'Concurrently recreated active account must retain its watermark'
  );
});
