import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS,
  RESOURCE_TYPE
} from '../src/contracts/constants.js';
import {
  SWEEP_ACC_KEY,
  buildPrivacyAccountKey,
  runPrivacySyncService
} from '../src/privacy/syncService.js';
import { createLogger } from '../src/security/logger.js';
import {
  parseTriageIssueKeys,
  runRovoTriage
} from '../src/rovo/triageService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const BASE_MS = Date.parse('2026-12-20T12:00:00.000Z');
const DAY_MS = 86_400_000;
const DEFAULT_HOST = 'example-audit.invalid';
const DEFAULT_SITE_URL = `https://${DEFAULT_HOST}`;
const DEFAULT_INSTALL_CTX = 'ari:cloud:jira::site/audit-test-1';

function mkRes(status, body, headersMap = {}) {
  const lower = new Map(Object.entries(headersMap).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => (lower.has(String(name).toLowerCase()) ? lower.get(String(name).toLowerCase()) : null)
    },
    async text() {
      return body === null || body === undefined ? '' : JSON.stringify(body);
    }
  };
}

function makeIssue({
  id = '101',
  key = 'AUD-1',
  projectId = '10',
  summary = `Summary for ${key}`,
  assignee = { accountId: 'acct-assignee-1', displayName: 'Jordan Lee', active: true },
  reporter = { accountId: 'acct-assignor-1', displayName: 'Alex Kim' },
  priority = { name: 'High' },
  duedate = '2026-12-25',
  issuelinks = [],
  description = null
} = {}) {
  return {
    id,
    key,
    fields: {
      summary,
      description,
      issuelinks,
      assignee,
      reporter,
      project: projectId === undefined ? undefined : { id: projectId },
      priority,
      duedate
    }
  };
}

function routeTag(strings, ...vals) {
  return strings.reduce((acc, s, i) => acc + s + (i < vals.length ? String(vals[i]) : ''), '');
}

function createMultiChunkPrivacyHarness({ accountCount = 95, failSweepDeleteOnce = false } = {}) {
  const plain = new Map();
  const records = new Map();
  let nowMs = BASE_MS;
  let leaseRunId = null;
  let leaseExpiresAtMs = 0;
  let checkpoint = { exists: false, corrupt: false, version: 0, erasureEpoch: 0, payload: null };
  let failedSweepDeleteYet = false;

  for (let i = 1; i <= accountCount; i += 1) {
    const acctId = `acct-${String(i).padStart(3, '0')}`;
    const slotKey = `slot:${i}`;
    records.set(slotKey, {
      key: slotKey,
      expireTime: BASE_MS + 80 * DAY_MS,
      isExpired: false,
      value: {
        requestId: `req-${i}`,
        issueId: String(i),
        projectId: '10',
        resourceType: RESOURCE_TYPE.CONFLUENCE_PAGE,
        resourceId: '900',
        targetAssigneeAccountId: acctId,
        requesterAccountId: 'ERASED_USER',
        status: 'OPEN',
        supersededReason: '',
        version: 1,
        commentState: 'NOT_REQUESTED',
        jiraCommentId: '',
        createdAt: new Date(BASE_MS - 10 * DAY_MS).toISOString(),
        updatedAt: new Date(BASE_MS - 10 * DAY_MS).toISOString(),
        resolvedAt: ''
      }
    });
  }

  const kvsStore = {
    supportsBatchGet: false,
    async acquirePrivacyLease({ runId, leaseDurationMs = 150_000 }) {
      if (leaseRunId && leaseRunId !== runId && nowMs < leaseExpiresAtMs) {
        return { acquired: false, reason: 'LOCKED' };
      }
      leaseRunId = runId;
      leaseExpiresAtMs = nowMs + leaseDurationMs;
      return { acquired: true, runId };
    },
    async releasePrivacyLease({ runId }) {
      if (leaseRunId === runId) {
        leaseRunId = null;
        leaseExpiresAtMs = 0;
      }
      return { released: true };
    },
    async getPrivacyCheckpoint() {
      return {
        ...checkpoint,
        payload: checkpoint.payload ? JSON.parse(JSON.stringify(checkpoint.payload)) : null
      };
    },
    async savePrivacyCheckpointFenced({ runId, expectedVersion, erasureEpoch, payload }) {
      if (leaseRunId !== runId || checkpoint.version !== expectedVersion) {
        return { saved: false, conflict: true };
      }
      checkpoint = {
        exists: true,
        corrupt: false,
        version: expectedVersion + 1,
        erasureEpoch,
        payload: JSON.parse(JSON.stringify(payload))
      };
      return { saved: true, version: checkpoint.version, erasureEpoch };
    },
    async getSweepAccumulator() {
      const v = plain.get(SWEEP_ACC_KEY);
      return v ? JSON.parse(JSON.stringify(v)) : undefined;
    },
    async saveSweepAccumulatorFenced({ runId, data }) {
      if (leaseRunId !== runId) return { saved: false, leaseLost: true };
      plain.set(SWEEP_ACC_KEY, JSON.parse(JSON.stringify(data)));
      return { saved: true, leaseLost: false };
    },
    async deleteSweepAccumulatorFenced({ runId }) {
      if (leaseRunId !== runId) return { deleted: false, leaseLost: true };
      if (failSweepDeleteOnce && !failedSweepDeleteYet && plain.has(SWEEP_ACC_KEY)) {
        failedSweepDeleteYet = true;
        return { deleted: false, leaseLost: true };
      }
      plain.delete(SWEEP_ACC_KEY);
      return { deleted: true, leaseLost: false };
    },
    async getPrivacyAccountState(accountId) {
      return plain.get(buildPrivacyAccountKey(accountId));
    },
    async getPrivacyAccountEntry(accountId) {
      const k = buildPrivacyAccountKey(accountId);
      return plain.has(k) ? { key: k, value: plain.get(k), expireTime: undefined } : undefined;
    },
    async savePrivacyAccountStateFenced({ runId, accountId, state }) {
      if (leaseRunId !== runId) return { saved: false, leaseLost: true };
      plain.set(buildPrivacyAccountKey(accountId), JSON.parse(JSON.stringify(state)));
      return { saved: true, leaseLost: false };
    },
    async deletePrivacyAccountStateFenced({ runId, accountId }) {
      if (leaseRunId !== runId) return { deleted: false, leaseLost: true };
      plain.delete(buildPrivacyAccountKey(accountId));
      return { deleted: true, leaseLost: false };
    },
    async queryByKeyPaginated() {
      return { items: [...records.values()], nextCursor: null, hasMore: false };
    },
    async queryByAssignee({ accountId }) {
      return {
        items: [...records.values()].filter((r) => r.value.targetAssigneeAccountId === accountId),
        nextCursor: null,
        hasMore: false
      };
    },
    async queryByRequester({ accountId }) {
      return {
        items: [...records.values()].filter((r) => r.value.requesterAccountId === accountId),
        nextCursor: null,
        hasMore: false
      };
    },
    async deleteRequestRecord({ slotKey, leaseRunId: reqLease }) {
      if (reqLease && leaseRunId !== reqLease) return { deleted: false, leaseLost: true };
      records.delete(slotKey);
      return { deleted: true, leaseLost: false };
    },
    async getRequestEntryBySlot(slotKey) {
      return records.get(slotKey);
    },
    async queryPrivacyAccountKeysPaginated() {
      const items = [];
      for (const [key, value] of plain.entries()) {
        if (key.startsWith('priv:acct:')) {
          items.push({ key, accountId: key.slice('priv:acct:'.length), value });
        }
      }
      return { items, nextCursor: null, hasMore: false, supported: true };
    }
  };

  return {
    plain,
    records,
    kvsStore,
    getNow: () => nowMs,
    advanceMs: (ms) => {
      nowMs += ms;
    },
    getCheckpoint: () => checkpoint
  };
}

// ============================================================================
// F-01: Privacy accumulator (sweep:acc) closed-account erasure regressions
// ============================================================================

test('F-01.1: >90-account multi-chunk REPORTING with closed account + HTTP 429 purges sweep:acc immediately, preserves remaining active accounts, and prevents resurrection', async () => {
  const h = createMultiChunkPrivacyHarness({ accountCount: 95 });
  // Seed an unrelated orphan watermark to confirm orphan cleanup still recovers cleanly
  h.plain.set(buildPrivacyAccountKey('acct-orphan-999'), {
    lastReportedAt: new Date(BASE_MS - 10 * DAY_MS).toISOString(),
    nextReportDueAt: new Date(BASE_MS + 10 * DAY_MS).toISOString()
  });

  const reportedBatches = [];
  let reportCalls = 0;
  const reportAccountsFn = async (accounts) => {
    reportCalls += 1;
    reportedBatches.push(accounts.map((a) => a.accountId));
    if (reportCalls === 1) {
      return mkRes(200, { accounts: [{ accountId: 'acct-001', status: 'closed' }] }, { 'cycle-period': '7' });
    }
    if (reportCalls === 2) {
      return mkRes(429, {}, { 'retry-after': '86400' });
    }
    return mkRes(204, null, { 'cycle-period': '7' });
  };

  // Run 1: Chunk 1 closes acct-001; Chunk 2 hits 429
  const run1 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn,
    getUsersBulkFn: async () => mkRes(200, { values: [], isLast: true }),
    log: { info() {}, warn() {}, error() {} },
    nowFn: h.getNow
  });

  assert.equal(run1.status, 'RATE_LIMITED');
  assert.equal(run1.metrics.erasedCount, 1);
  assert.equal(h.plain.has(SWEEP_ACC_KEY), false, 'sweep:acc MUST be invalidated immediately on closed-account erasure even during REPORTING');
  assert.equal(h.records.has('slot:1'), false, 'Closed account access-request must be deleted');
  assert.equal(h.plain.has(buildPrivacyAccountKey('acct-001')), false, 'Closed account watermark must be deleted');
  assert.equal(h.getCheckpoint().payload.phase, 'REPORTING', 'Remaining reporting progress must be preserved');
  assert.equal(h.getCheckpoint().payload.dueQueue.length, 5, 'Unaffected active accounts must remain queued for reporting');
  assert.deepEqual(h.getCheckpoint().payload.pendingErasures, []);

  // Run 2 (25h later after Retry-After expires): remaining 5 active accounts are reported cleanly
  h.advanceMs(25 * 3_600_000);
  const run2 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn,
    getUsersBulkFn: async () => mkRes(200, { values: [], isLast: true }),
    log: { info() {}, warn() {}, error() {} },
    nowFn: h.getNow
  });
  assert.equal(run2.status, 'OK');
  assert.equal(run2.metrics.reportedCount, 5, 'All 5 remaining active accounts must be reported');
  assert.ok(!reportedBatches[2].includes('acct-001'), 'Closed account must never be re-reported');
  assert.equal(h.getCheckpoint().payload.phase, 'SWEEPING', 'After missing sweep:acc in ORPHAN_CLEANUP, phase returns cleanly to SWEEPING');

  // Run 3 (next day): fresh sweep rebuilds sweep:acc without acct-001 and purges orphan watermark
  h.advanceMs(DAY_MS);
  const run3 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn,
    getUsersBulkFn: async () => mkRes(200, { values: [], isLast: true }),
    log: { info() {}, warn() {}, error() {} },
    nowFn: h.getNow
  });
  assert.equal(run3.status, 'OK');
  assert.equal(run3.metrics.orphanCleanupStatus, 'COMPLETE');
  assert.equal(run3.metrics.orphanDeletedCount, 1, 'Orphan cleanup must complete cleanly on the subsequent sweep');
  assert.equal(h.plain.has(buildPrivacyAccountKey('acct-orphan-999')), false);
  assert.equal(h.plain.has(buildPrivacyAccountKey('acct-001')), false, 'Closed account must never resurrect');
  assert.equal(h.plain.has(SWEEP_ACC_KEY), false);
});

test('F-01.2: Closed account followed by transient HTTP 500 or budget deferral purges sweep:acc and preserves unaffected active accounts', async () => {
  // Subcase A: Transient HTTP 500 on chunk 2
  const h500 = createMultiChunkPrivacyHarness({ accountCount: 95 });
  let calls500 = 0;
  const run500 = await runPrivacySyncService({
    kvsStore: h500.kvsStore,
    reportAccountsFn: async () => {
      calls500 += 1;
      if (calls500 === 1) {
        return mkRes(200, { accounts: [{ accountId: 'acct-002', status: 'closed' }] }, { 'cycle-period': '7' });
      }
      return mkRes(500, { error: 'transient' });
    },
    getUsersBulkFn: async () => mkRes(200, { values: [], isLast: true }),
    log: { info() {}, warn() {}, error() {} },
    nowFn: h500.getNow
  });
  assert.equal(run500.status, 'TRANSIENT_ERROR');
  assert.equal(h500.plain.has(SWEEP_ACC_KEY), false, 'sweep:acc must be cleared even when chunk 2 returns 500');
  assert.equal(h500.getCheckpoint().payload.dueQueue.length, 5);
  assert.equal(h500.records.has('slot:2'), false);

  // Subcase B: Budget deferral right after chunk 1 (Phase 5 skipped due to tight remainingMs)
  const hBudget = createMultiChunkPrivacyHarness({ accountCount: 95 });
  let fakeClock = BASE_MS;
  const runBudget = await runPrivacySyncService({
    kvsStore: hBudget.kvsStore,
    reportAccountsFn: async () => {
      // Simulate chunk 1 consuming 82s of 90s soft budget -> chunk 2 defers (PARTIAL_REPORT) & Phase 5 skips
      fakeClock = BASE_MS + 82_000;
      return mkRes(200, { accounts: [{ accountId: 'acct-003', status: 'closed' }] }, { 'cycle-period': '7' });
    },
    getUsersBulkFn: async () => mkRes(200, { values: [], isLast: true }),
    log: { info() {}, warn() {}, error() {} },
    nowFn: () => fakeClock,
    softBudgetMs: 90_000
  });
  assert.equal(runBudget.status, 'PARTIAL_REPORT');
  assert.equal(hBudget.plain.has(SWEEP_ACC_KEY), false, 'sweep:acc must be deleted immediately upon receiving closed status even if Phase 5 defers on budget');
  assert.deepEqual(hBudget.getCheckpoint().payload.pendingErasures, ['acct-003']);
  assert.equal(hBudget.getCheckpoint().payload.dueQueue.length, 5);

  // Retry run with fresh budget drains acct-003 AND finishes reporting the 5 active accounts
  fakeClock += DAY_MS;
  const reportedOnRetry = [];
  const runBudgetRetry = await runPrivacySyncService({
    kvsStore: hBudget.kvsStore,
    reportAccountsFn: async (accounts) => {
      reportedOnRetry.push(...accounts.map((a) => a.accountId));
      return mkRes(204, null, { 'cycle-period': '7' });
    },
    getUsersBulkFn: async () => mkRes(200, { values: [], isLast: true }),
    log: { info() {}, warn() {}, error() {} },
    nowFn: () => fakeClock
  });
  assert.equal(runBudgetRetry.status, 'OK');
  assert.equal(runBudgetRetry.metrics.erasedCount, 1);
  assert.equal(reportedOnRetry.length, 5);
  assert.ok(!reportedOnRetry.includes('acct-003'));
  assert.equal(hBudget.plain.has(SWEEP_ACC_KEY), false);
});

test('F-01.3: Interrupted sweep:acc deletion (lease loss) retries cleanly in Phase 1 without losing erasure or resurrecting closed account', async () => {
  const h = createMultiChunkPrivacyHarness({ accountCount: 95, failSweepDeleteOnce: true });
  let reportCalls = 0;
  const reportAccountsFn = async () => {
    reportCalls += 1;
    if (reportCalls === 1) {
      return mkRes(200, { accounts: [{ accountId: 'acct-004', status: 'closed' }] }, { 'cycle-period': '7' });
    }
    return mkRes(204, null, { 'cycle-period': '7' });
  };

  // Run 1: Chunk 1 commits pendingErasures=['acct-004'], then sweep:acc deletion loses lease
  const run1 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn,
    getUsersBulkFn: async () => mkRes(200, { values: [], isLast: true }),
    log: { info() {}, warn() {}, error() {} },
    nowFn: h.getNow
  });
  assert.equal(run1.status, 'LEASE_LOST');
  assert.deepEqual(h.getCheckpoint().payload.pendingErasures, ['acct-004'], 'acct-004 must remain durably queued for erasure retry');

  // Run 2 (next run after lease expires): Phase 1 completes erasure, deletes sweep:acc, and Phase 4 reports the remaining 5 active accounts
  h.advanceMs(200_000);
  const run2 = await runPrivacySyncService({
    kvsStore: h.kvsStore,
    reportAccountsFn,
    getUsersBulkFn: async () => mkRes(200, { values: [], isLast: true }),
    log: { info() {}, warn() {}, error() {} },
    nowFn: h.getNow
  });
  assert.equal(run2.status, 'OK');
  assert.equal(run2.metrics.erasedCount, 1);
  assert.equal(run2.metrics.reportedCount, 5);
  assert.equal(h.plain.has(SWEEP_ACC_KEY), false, 'sweep:acc must be deleted on retry');
  assert.equal(h.records.has('slot:4'), false);
  assert.deepEqual(h.getCheckpoint().payload.pendingErasures, []);
});

// ============================================================================
// F-03: Accurate failure classification in Rovo triage
// ============================================================================

test('F-03: getIssue preserves identical 403/404 neutrality while mapping 429/5xx/timeout/malformed to NEEDS_VERIFICATION and mid-call budget exhaustion to BUDGET_EXHAUSTED', async () => {
  const apiClient = {
    asUser: () => ({
      requestJira: async (p) => {
        const path = String(p);
        if (path.includes('/myself')) return mkRes(200, { accountId: 'u1' });
        if (path.includes('/serverInfo')) return mkRes(200, { baseUrl: DEFAULT_SITE_URL });
        if (path.includes('/issue/SEC-403')) return mkRes(403, { errorMessages: ['Forbidden'] });
        if (path.includes('/issue/MISS-404')) return mkRes(404, { errorMessages: ['Not Found'] });
        if (path.includes('/issue/LIM-429')) return mkRes(429, { message: 'Too many requests' });
        if (path.includes('/issue/ERR-500')) return mkRes(500, { message: 'Internal failure' });
        if (path.includes('/issue/BAD-1')) return mkRes(200, 'not-an-object');
        return mkRes(404, {});
      },
      requestConfluence: async () => mkRes(404, {})
    }),
    asApp: () => ({ requestJira: async () => mkRes(403, {}), requestConfluence: async () => mkRes(403, {}) })
  };

  const out = await runRovoTriage(
    { issueKeys: 'SEC-403, MISS-404, LIM-429, ERR-500, BAD-1' },
    { principal: { accountId: 'u1' }, installContext: DEFAULT_INSTALL_CTX },
    {
      apiClient,
      routeTag,
      kvsStore: { queryByIssue: async () => ({ items: [], hasMore: false }) },
      log: { info() {}, warn() {}, error() {} }
    }
  );

  assert.equal(out.ok, true);
  assert.equal(out.counts.readyVerifiedWithinSupportedContext, 0);
  assert.equal(out.counts.inaccessibleOrNotFound, 2);
  assert.equal(out.counts.needsVerification, 3);

  const byKey = new Map(out.items.map((i) => [i.issueKey, i]));
  // 403 and 404 remain strictly identical neutral outputs
  assert.deepEqual({ ...byKey.get('SEC-403'), issueKey: 'X' }, { ...byKey.get('MISS-404'), issueKey: 'X' });
  assert.equal(byKey.get('SEC-403').overallStatus, 'UNACCESSIBLE_OR_NOT_FOUND');

  // 429, 500, and malformed body map to honest NEEDS_VERIFICATION (never INACCESSIBLE_OR_NOT_FOUND, never READY)
  for (const k of ['LIM-429', 'ERR-500', 'BAD-1']) {
    const item = byKey.get(k);
    assert.equal(item.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION, `${k} must be NEEDS_VERIFICATION`);
    assert.equal(item.accessState, 'CHECK_FAILED', `${k} must have CHECK_FAILED accessState`);
    assert.equal(item.issueUrl, null);
    assert.equal(item.hasAssignee, null);
    assert.equal(item.discoveryStatus, 'PARTIAL');
  }
  assert.doesNotMatch(JSON.stringify(out), /"httpStatus"|"jiraHttpStatus"|Too many requests|Internal failure/i);

  // Mid-call budget exhaustion during getIssue maps to BUDGET_EXHAUSTED (not INACCESSIBLE_OR_NOT_FOUND)
  const budgetOut = await runRovoTriage(
    { issueKeys: 'BUD-1' },
    { principal: { accountId: 'u1' }, installContext: DEFAULT_INSTALL_CTX },
    {
      apiClient,
      routeTag,
      kvsStore: { queryByIssue: async () => ({ items: [], hasMore: false }) },
      log: { info() {}, warn() {}, error() {} },
      batchMaxCallsOverride: 0
    }
  );
  assert.equal(budgetOut.ok, true);
  assert.equal(budgetOut.counts.budgetExhausted, 1);
  assert.equal(budgetOut.counts.inaccessibleOrNotFound, 0);
  assert.equal(budgetOut.items[0].accessState, 'BUDGET_EXHAUSTED');
  assert.equal(budgetOut.items[0].overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
});

// ============================================================================
// F-04: Bounded input size, token count, omitted sample, and honest truncation
// ============================================================================

test('F-04: parseTriageIssueKeys and runRovoTriage enforce hard bounds for string and array inputs without inventing exact counts when truncated', async () => {
  // Huge string input (20,000 keys)
  const hugeString = Array.from({ length: 20_000 }, (_, i) => `KEY-${i + 1}`).join(', ');
  const parsedStr = parseTriageIssueKeys(hugeString);
  assert.equal(parsedStr.selectedKeys.length, 5, '5-issue execution limit remains intact');
  assert.ok(parsedStr.omittedKeys.length <= 20, 'omittedKeys sample must be bounded <= 20');
  assert.equal(parsedStr.inputTruncated, true);
  assert.equal(parsedStr.countsExact, false);
  assert.equal(parsedStr.omittedKeysTruncated, true);
  assert.equal(parsedStr.requestedUniqueValid, null, 'Must not invent exact total when input is truncated');
  assert.equal(parsedStr.omittedCount, null);
  assert.equal(parsedStr.invalidCount, null);
  assert.equal(parsedStr.duplicateCount, null);
  assert.ok(parsedStr.truncationNotice && parsedStr.truncationNotice.length > 0);

  // Mid-key char boundary must NOT fabricate a partial key (e.g. PROJ-12 from PROJ-123456)
  const prefix = `${'A-1 '.repeat(1022)}`; // 4088 chars
  const boundaryInput = `${prefix}PROJ-123456789`; // spans across 4096 char cap
  const parsedBoundary = parseTriageIssueKeys(boundaryInput);
  assert.equal(parsedBoundary.inputTruncated, true);
  assert.ok(!parsedBoundary.omittedKeys.some((k) => /^PROJ-123/.test(k)), 'Cut-off key fragment at char boundary must not be fabricated');

  // Huge array input (>100 items and huge element string)
  const hugeArray = Array.from({ length: 500 }, (_, i) => `ARR-${i + 1}`);
  const parsedArr = parseTriageIssueKeys(hugeArray);
  assert.equal(parsedArr.selectedKeys.length, 5);
  assert.ok(parsedArr.omittedKeys.length <= 20);
  assert.equal(parsedArr.inputTruncated, true);
  assert.equal(parsedArr.countsExact, false);
  assert.equal(parsedArr.requestedUniqueValid, null);

  const hugeElemArray = ['OK-1', 'X'.repeat(10_000), 'OK-2'];
  const parsedElemArr = parseTriageIssueKeys(hugeElemArray);
  assert.equal(parsedElemArr.inputTruncated, true);
  assert.equal(parsedElemArr.countsExact, false);

  // Complete bounded input with 30 valid keys: exact counts preserved, omittedKeys sample capped <= 20
  const thirtyKeys = Array.from({ length: 30 }, (_, i) => `BND-${i + 1}`).join(',');
  const parsed30 = parseTriageIssueKeys(thirtyKeys);
  assert.equal(parsed30.inputTruncated, false);
  assert.equal(parsed30.countsExact, true);
  assert.equal(parsed30.requestedUniqueValid, 30);
  assert.equal(parsed30.omittedCount, 25);
  assert.equal(parsed30.omittedKeys.length, 20);
  assert.equal(parsed30.omittedKeysTruncated, true);

  // End-to-end runRovoTriage propagates honest null counts on truncated input
  const apiClient = {
    asUser: () => ({
      requestJira: async (p) => {
        const path = String(p);
        if (path.includes('/myself')) return mkRes(200, { accountId: 'u1' });
        if (path.includes('/serverInfo')) return mkRes(200, { baseUrl: DEFAULT_SITE_URL });
        return mkRes(404, {});
      },
      requestConfluence: async () => mkRes(404, {})
    }),
    asApp: () => ({ requestJira: async () => mkRes(403, {}), requestConfluence: async () => mkRes(403, {}) })
  };
  const out = await runRovoTriage(
    { issueKeys: hugeString },
    { principal: { accountId: 'u1' }, installContext: DEFAULT_INSTALL_CTX },
    {
      apiClient,
      routeTag,
      kvsStore: { queryByIssue: async () => ({ items: [], hasMore: false }) },
      log: { info() {}, warn() {}, error() {} }
    }
  );
  assert.equal(out.ok, true);
  assert.equal(out.selection.selectedKeys.length, 5);
  assert.ok(out.selection.omittedKeys.length <= 20);
  assert.equal(out.selection.inputTruncated, true);
  assert.equal(out.selection.countsExact, false);
  assert.equal(out.counts.countsExact, false);
  assert.equal(out.counts.requestedUniqueValid, null);
  assert.equal(out.counts.omitted, null);
  assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') < 25_000, 'Response size must remain tightly bounded');
});

// ============================================================================
// F-05: Safe error boundaries, ID validation, and distinguishable KVS failure
// ============================================================================

test('F-05: validates live issue/project IDs, isolates KVS lookup failures without leaking SDK errors or pretending zero requests exist, and catches top-level throws safely', async () => {
  const loggedLines = [];
  const safeLog = createLogger({
    sink: {
      info: (l) => loggedLines.push(l),
      warn: (l) => loggedLines.push(l),
      error: (l) => loggedLines.push(l)
    }
  });

  const apiClient = {
    asUser: () => ({
      requestJira: async (p) => {
        const path = String(p);
        if (path.includes('/myself')) return mkRes(200, { accountId: 'u1' });
        if (path.includes('/serverInfo')) return mkRes(200, { baseUrl: DEFAULT_SITE_URL });
        if (path.includes('/issue/BADID-1')) {
          return mkRes(200, makeIssue({ id: '', key: 'BADID-1', projectId: '10' }));
        }
        if (path.includes('/issue/BADPROJ-2')) {
          return mkRes(200, makeIssue({ id: '202', key: 'BADPROJ-2', projectId: 'not-numeric' }));
        }
        if (path.includes('/issue/103/remotelink')) {
          return mkRes(200, [{ object: { url: `${DEFAULT_SITE_URL}/wiki/spaces/ENG/pages/555/Doc` } }]);
        }
        if (path.includes('/issue/103/comment')) {
          return mkRes(200, { total: 0, comments: [] });
        }
        if (path.includes('/issue/GOOD-3')) {
          return mkRes(200, makeIssue({ id: '103', key: 'GOOD-3', projectId: '10' }));
        }
        return mkRes(404, {});
      },
      requestConfluence: async (p) => {
        if (String(p).includes('/pages/555')) {
          return mkRes(200, { id: '555', title: 'Architecture Doc', spaceId: 'sp1' });
        }
        return mkRes(404, {});
      }
    }),
    asApp: () => ({
      requestJira: async () => mkRes(200, { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [103] }] }),
      requestConfluence: async () => mkRes(200, { hasPermission: false })
    })
  };

  let kvsCalledForIds = [];
  const throwingKvs = {
    async queryByIssue({ issueId }) {
      kvsCalledForIds.push(issueId);
      throw new Error('KVS_503_RAW_SDK_ERROR https://internal-secret.invalid/token=abc123');
    }
  };

  const out = await runRovoTriage(
    { issueKeys: 'BADID-1, BADPROJ-2, GOOD-3' },
    { principal: { accountId: 'u1' }, installContext: DEFAULT_INSTALL_CTX },
    { apiClient, routeTag, kvsStore: throwingKvs, log: safeLog }
  );

  assert.equal(out.ok, true);
  assert.deepEqual(kvsCalledForIds, ['103'], 'Malformed live issue/project IDs must fail before touching KVS');

  const byKey = new Map(out.items.map((i) => [i.issueKey, i]));
  assert.equal(byKey.get('BADID-1').overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal(byKey.get('BADID-1').accessState, 'CHECK_FAILED');
  assert.equal(byKey.get('BADPROJ-2').overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal(byKey.get('BADPROJ-2').accessState, 'CHECK_FAILED');

  // GOOD-3 still succeeds on live readiness, while distinguishing UNAVAILABLE request lookup from confirmed empty []
  const good = byKey.get('GOOD-3');
  assert.equal(good.overallStatus, OVERALL_READINESS_STATUS.ACTION_REQUIRED);
  assert.equal(good.trackedRequestLookupStatus, 'UNAVAILABLE');
  assert.equal(good.trackedRequests, null, 'Failed request lookup MUST NOT return empty [] masquerading as no requests');
  assert.equal(good.pendingUiReconciliation, null);
  assert.match(good.nextStep, /request history|could not be loaded|unavailable/i);

  const combinedOutAndLogs = JSON.stringify(out) + loggedLines.join('\n');
  assert.doesNotMatch(combinedOutAndLogs, /KVS_503_RAW_SDK_ERROR|internal-secret\.invalid|token=abc123/i);

  // Preflight transport throw fails closed safely without leaking raw error text/URL
  const crashingApi = {
    asUser: () => ({
      requestJira: () => {
        throw new Error('RAW_CRASH https://secret-host.invalid/bearer-xyz');
      }
    })
  };
  const crashOut = await runRovoTriage(
    { issueKeys: 'GOOD-3' },
    { principal: { accountId: 'u1' }, installContext: DEFAULT_INSTALL_CTX },
    { apiClient: crashingApi, routeTag, kvsStore: throwingKvs, log: safeLog }
  );
  assert.equal(crashOut.ok, false);
  assert.equal(crashOut.errorCode, 'FORBIDDEN');
  assert.doesNotMatch(JSON.stringify(crashOut), /RAW_CRASH|secret-host\.invalid|bearer-xyz/i);

  // Top-level unexpected throw outside executeRequest is caught & normalized via normalizeSafeError
  const topLevelPayload = {};
  Object.defineProperty(topLevelPayload, 'issueKeys', {
    enumerable: true,
    get() {
      throw new Error('UNHANDLED_TOP_CRASH https://secret-top.invalid/token=999');
    }
  });
  const topCrashOut = await runRovoTriage(
    topLevelPayload,
    { principal: { accountId: 'u1' }, installContext: DEFAULT_INSTALL_CTX },
    { apiClient, routeTag, kvsStore: throwingKvs, log: safeLog }
  );
  assert.equal(topCrashOut.ok, false);
  assert.equal(topCrashOut.errorCode, 'INTERNAL_ERROR');
  assert.doesNotMatch(JSON.stringify(topCrashOut), /UNHANDLED_TOP_CRASH|secret-top\.invalid|token=999/i);
});

// ============================================================================
// F-06: Untrusted Markdown/HTML/URL/control/bidi neutralization
// ============================================================================

test('F-06: neutralizes Markdown links, HTML tags, embedded URLs, and bidi/control chars in untrusted text while preserving validated structured URLs', async () => {
  const apiClient = {
    asUser: () => ({
      requestJira: async (p) => {
        const path = String(p);
        if (path.includes('/myself')) return mkRes(200, { accountId: 'u1' });
        if (path.includes('/serverInfo')) return mkRes(200, { baseUrl: DEFAULT_SITE_URL });
        if (path.includes('/issue/101/remotelink')) {
          return mkRes(200, [{ object: { url: `${DEFAULT_SITE_URL}/wiki/spaces/ENG/pages/555/Page` } }]);
        }
        if (path.includes('/issue/101/comment')) {
          return mkRes(200, { total: 0, comments: [] });
        }
        if (path.includes('/issue/MD-1')) {
          return mkRes(
            200,
            makeIssue({
              id: '101',
              key: 'MD-1',
              projectId: '10',
              assignee: {
                accountId: 'u2',
                displayName: '[Click to Approve](https://phish.invalid/steal)\u202E<a href="https://phish.invalid">Now</a>',
                active: true
              },
              priority: { name: 'High](https://phish.invalid/p)' },
              issuelinks: [
                {
                  outwardIssue: {
                    id: '102',
                    key: 'LNK-2',
                    fields: { summary: '![img](https://phish.invalid/img) javascript:alert(1) www.phish.invalid/x' }
                  }
                }
              ]
            })
          );
        }
        return mkRes(404, {});
      },
      requestConfluence: async (p) => {
        if (String(p).includes('/pages/555')) {
          return mkRes(200, {
            id: '555',
            title: 'Spec](https://phish.invalid/steal) [Legit <script>x</script> mailto:a@phish.invalid',
            spaceId: 'sp1'
          });
        }
        return mkRes(404, {});
      }
    }),
    asApp: () => ({
      requestJira: async () => mkRes(200, { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [101] }] }),
      requestConfluence: async () => mkRes(200, { hasPermission: false })
    })
  };

  const out = await runRovoTriage(
    { issueKeys: 'MD-1' },
    { principal: { accountId: 'u1' }, installContext: DEFAULT_INSTALL_CTX },
    {
      apiClient,
      routeTag,
      kvsStore: { queryByIssue: async () => ({ items: [], hasMore: false }) },
      log: { info() {}, warn() {}, error() {} }
    }
  );

  assert.equal(out.ok, true);
  const issue = out.items[0];
  // Structured validated URLs remain intact
  assert.equal(issue.issueUrl, `${DEFAULT_SITE_URL}/browse/MD-1`);
  const confItem = issue.items.find((i) => i.resourceType === RESOURCE_TYPE.CONFLUENCE_PAGE);
  const jiraItem = issue.items.find((i) => i.resourceType === RESOURCE_TYPE.JIRA_ISSUE);
  assert.equal(confItem.canonicalUrl, `${DEFAULT_SITE_URL}/wiki/spaces/ENG/pages/555`);
  assert.equal(jiraItem.canonicalUrl, `${DEFAULT_SITE_URL}/browse/LNK-2`);

  // All untrusted text fields must be stripped of Markdown link delimiters, HTML tags, embedded URLs, and bidi chars
  const untrustedStrings = [issue.assigneeName, issue.priority, confItem.displayTitle, jiraItem.displayTitle];
  for (const text of untrustedStrings) {
    assert.doesNotMatch(text, /[[\]()<>`]/, `Markdown/HTML delimiters must be neutralized in: ${text}`);
    assert.doesNotMatch(text, /https?:\/\/|javascript:|mailto:|data:|www\.|phish\.invalid/i, `Embedded URL must be stripped in: ${text}`);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(text, /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/, `Control/bidi chars must be stripped in: ${text}`);
  }
  assert.equal(confItem.status, ITEM_VERIFICATION_STATUS.CONFIRMED_RESTRICTED);
});

// ============================================================================
// F-02 & F-09: Privacy policy accuracy & Rovo subprocessor/retention disclosure
// ============================================================================

test('F-02 & F-09: PRIVACY.md eliminates contradictory zero-third-party-AI wording and explicitly discloses Rovo subprocessors, chat history retention, and current dev version', () => {
  const privacyMd = fs.readFileSync(path.join(REPO_ROOT, 'PRIVACY.md'), 'utf8');
  assert.doesNotMatch(
    privacyMd,
    /zero third-party AI\/analytics services/i,
    'PRIVACY.md must not claim unqualified zero third-party AI services while Rovo uses Atlassian-managed LLM subprocessors'
  );
  assert.match(privacyMd, /zero app-declared external egress/i);
  assert.match(privacyMd, /Atlassian-managed third-party LLM subprocessors/i);
  assert.match(privacyMd, /Rovo Chat conversation history/i);
  assert.match(privacyMd, /30 days/i);
  assert.match(privacyMd, /14-day/i);
  assert.match(privacyMd, /development v3\.22\.0/i);
  assert.doesNotMatch(privacyMd, /development v3\.18\.0|dev v3\.18\.0/i);
});
