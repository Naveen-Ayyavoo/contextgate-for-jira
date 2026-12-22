import crypto from 'node:crypto';
import api, { route } from '@forge/api';
import { isValidReportableAccountId } from '../contracts/constants.js';
import {
  HARD_RETENTION_MS,
  PRIVACY_ACCOUNT_KEY_PREFIX,
  SWEEP_ACC_KEY,
  computeRemainingTtlFromExpiresAt,
  computeRemainingTtlSeconds,
  createKvsStore
} from '../remediation/kvsStore.js';
import { logger as defaultLogger } from '../security/logger.js';
import { safeParseForgeResponse } from '../verification/httpClient.js';

export { SWEEP_ACC_KEY, PRIVACY_ACCOUNT_KEY_PREFIX };

export const REPORT_ACCOUNTS_PATH = '/app/report-accounts';
export const REPORT_BATCH_LIMIT = 90;
export const USER_BULK_BATCH_LIMIT = 50;
export const DEFAULT_CYCLE_PERIOD_DAYS = 7;
export const MIN_CYCLE_PERIOD_DAYS = 1;
export const MAX_CYCLE_PERIOD_DAYS = 30;
export const DAY_MS = 86_400_000;
export const DEFAULT_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
export const MAX_RETRY_AFTER_MS = 30 * DAY_MS;
export const SOFT_BUDGET_MS = 90_000;
export const LEASE_DURATION_MS = 150_000;
export const REQUEST_TIMEOUT_MS = 10_000;
export const MIN_ERASURE_BUDGET_MS = 15_000;
export const MIN_NETWORK_BUDGET_MS = 12_000;
export const MIN_PHASE5_DRAIN_BUDGET_MS = 20_000;
export const MAX_SWEEP_PAGES_PER_RUN = 20;
export const SWEEP_PAGE_LIMIT = 100;
export const SWEEP_ACC_MAX_ACCOUNTS = 2000;
export const MAX_SWEEP_ACC_BYTES = 180_000;
export const SWEEP_ACC_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_BACKFILL_WRITES_PER_RUN = 25;
export const MAX_ORPHAN_PAGES_PER_RUN = 120;
export const MAX_USER_BULK_PAGES = 5;
export const MAX_ACTIVE_LOOKUP_PAGES = 5;
export const MAX_CAS_RETRIES = 3;
export const MAX_CHECKPOINT_PAYLOAD_BYTES = 200_000;
const PRIVACY_INDEX_PAGE_LIMIT = 50;
const PLAIN_KVS_QUERY_LIMIT = 20;
const WATERMARK_RECAP_TOLERANCE_MS = 60_000;
const BARRIER_BATCH_SIZE_WITH_BATCH_GET = 25;
const BARRIER_BATCH_SIZE_FALLBACK = 8;
const BARRIER_CONCURRENCY = 8;
const ORPHAN_CONCURRENCY = 4;
const REPORT_VERIFY_CONCURRENCY = 8;
const RECAP_CONCURRENCY = 4;

const JSON_HEADERS = Object.freeze({
  Accept: 'application/json',
  'Content-Type': 'application/json'
});

/**
 * Unavoidable crash window (explicitly documented, NOT exactly-once):
 * No client-side protocol can eliminate the window between receiving HTTP 200/204
 * from POST /app/report-accounts and committing the durable fenced checkpoint:sync
 * row without two-phase commit support from Atlassian's API.
 *
 * Safe at-least-once recovery guarantees:
 * 1. Crash/lease-loss AFTER HTTP 200/204 and BEFORE checkpoint:sync commit:
 *    the chunk remains in dueQueue with unchanged oldest createdAt timestamps and
 *    is safely re-reported on the next daily run (zero lost erasures or updates).
 * 2. Crash AFTER checkpoint:sync commit and BEFORE priv:acct:* flush:
 *    pendingAckChunk is flushed idempotently on the next run (Phase 2B), avoiding
 *    unnecessary re-reporting of unchanged accounts.
 * 3. Crash mid-erasure or mid-refresh:
 *    closed/updated IDs remain durably queued in pendingErasures/pendingRefreshes
 *    until drained completely and verified empty across both indexes.
 * 4. Lease loss during ANY destructive worker mutation:
 *    every entity delete/scrub/backfill, checkpoint save, and privacy-state key
 *    mutation is fenced atomically against lease:sync ownership (runId).
 */

export function buildPrivacyAccountKey(accountId) {
  if (typeof accountId !== 'string' || !accountId.trim()) {
    throw new TypeError('accountId must be a non-empty string');
  }
  return `${PRIVACY_ACCOUNT_KEY_PREFIX}${accountId.trim()}`;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function readHeader(headers, name) {
  if (!headers) return null;
  const target = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    const direct = headers.get(target);
    if (direct !== null && direct !== undefined) return direct;
    const orig = headers.get(name);
    return orig !== undefined ? orig : null;
  }
  if (isPlainObject(headers)) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return v ?? null;
    }
  }
  return null;
}

export function parseCyclePeriodDays(headers, fallbackDays = DEFAULT_CYCLE_PERIOD_DAYS) {
  const safeFallback =
    Number.isFinite(fallbackDays) && fallbackDays >= MIN_CYCLE_PERIOD_DAYS
      ? Math.min(MAX_CYCLE_PERIOD_DAYS, Math.round(fallbackDays))
      : DEFAULT_CYCLE_PERIOD_DAYS;
  const raw = readHeader(headers, 'cycle-period');
  if (raw === null || raw === undefined) return safeFallback;
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) return safeFallback;
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 0) return safeFallback;
  return Math.max(MIN_CYCLE_PERIOD_DAYS, Math.min(MAX_CYCLE_PERIOD_DAYS, n));
}

export function parseRetryAfterMs(headers, nowMs = Date.now()) {
  const raw = readHeader(headers, 'retry-after');
  if (raw === null || raw === undefined) return DEFAULT_RETRY_AFTER_MS;
  const str = String(raw).trim();
  if (!str) return DEFAULT_RETRY_AFTER_MS;
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const seconds = Number(str);
    if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_RETRY_AFTER_MS;
    return Math.max(1_000, Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1_000)));
  }
  const targetMs = Date.parse(str);
  if (!Number.isFinite(targetMs)) return DEFAULT_RETRY_AFTER_MS;
  const delta = targetMs - nowMs;
  if (delta <= 0) return 1_000;
  return Math.max(1_000, Math.min(MAX_RETRY_AFTER_MS, delta));
}

function dedupeValidAccountIds(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !isValidReportableAccountId(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeAckChunk(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry.accountId !== 'string' || typeof entry.reportedAt !== 'string') continue;
    const id = entry.accountId.trim();
    if (!isValidReportableAccountId(id) || !Number.isFinite(parseMs(entry.reportedAt))) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const normalized = { accountId: id, reportedAt: entry.reportedAt };
    if (typeof entry.maxExpiresAt === 'string' && Number.isFinite(parseMs(entry.maxExpiresAt))) {
      normalized.maxExpiresAt = entry.maxExpiresAt;
    }
    out.push(normalized);
  }
  return out;
}

function normalizeDueQueue(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry.accountId !== 'string' || typeof entry.updatedAt !== 'string') continue;
    const id = entry.accountId.trim();
    if (!isValidReportableAccountId(id) || !Number.isFinite(parseMs(entry.updatedAt))) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const normalized = { accountId: id, updatedAt: entry.updatedAt };
    if (typeof entry.maxExpiresAt === 'string' && Number.isFinite(parseMs(entry.maxExpiresAt))) {
      normalized.maxExpiresAt = entry.maxExpiresAt;
    }
    out.push(normalized);
  }
  return out;
}

function normalizeRefreshDeferredUntil(raw, allowedRefreshIds) {
  if (!isPlainObject(raw)) return {};
  const allowed = new Set(Array.isArray(allowedRefreshIds) ? allowedRefreshIds : []);
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const id = typeof k === 'string' ? k.trim() : '';
    if (!id || !allowed.has(id) || !isValidReportableAccountId(id)) continue;
    const ms = parseMs(v);
    if (!Number.isFinite(ms)) continue;
    out[id] = new Date(ms).toISOString();
  }
  return out;
}

const VALID_CHECKPOINT_PHASES = new Set(['SWEEPING', 'BARRIER', 'REPORTING', 'ORPHAN_CLEANUP']);

function normalizeCheckpointPayload(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const phase = VALID_CHECKPOINT_PHASES.has(src.phase) ? src.phase : 'SWEEPING';
  const barrierIndex =
    Number.isSafeInteger(src.barrierIndex) && src.barrierIndex >= 0 ? src.barrierIndex : 0;
  const cyclePeriodDays =
    Number.isInteger(src.cyclePeriodDays) &&
    src.cyclePeriodDays >= MIN_CYCLE_PERIOD_DAYS &&
    src.cyclePeriodDays <= MAX_CYCLE_PERIOD_DAYS
      ? src.cyclePeriodDays
      : DEFAULT_CYCLE_PERIOD_DAYS;
  const pendingRefreshes = dedupeValidAccountIds(src.pendingRefreshes);
  return {
    phase,
    barrierIndex,
    cyclePeriodDays,
    reportRetryAfterUntil:
      typeof src.reportRetryAfterUntil === 'string' && Number.isFinite(parseMs(src.reportRetryAfterUntil))
        ? src.reportRetryAfterUntil
        : null,
    refreshRetryAfterUntil:
      typeof src.refreshRetryAfterUntil === 'string' &&
      Number.isFinite(parseMs(src.refreshRetryAfterUntil))
        ? src.refreshRetryAfterUntil
        : null,
    pendingErasures: dedupeValidAccountIds(src.pendingErasures),
    pendingRefreshes,
    refreshDeferredUntil: normalizeRefreshDeferredUntil(src.refreshDeferredUntil, pendingRefreshes),
    reReportDueIds: dedupeValidAccountIds(src.reReportDueIds).filter((id) =>
      pendingRefreshes.includes(id)
    ),
    orphanCleanupPending: src.orphanCleanupPending === true,
    pendingAckChunk: normalizeAckChunk(src.pendingAckChunk),
    dueQueue: normalizeDueQueue(src.dueQueue),
    scanCursor: typeof src.scanCursor === 'string' && src.scanCursor.trim() ? src.scanCursor : null,
    sweepStartedAt:
      typeof src.sweepStartedAt === 'string' && Number.isFinite(parseMs(src.sweepStartedAt))
        ? src.sweepStartedAt
        : null,
    lastFullSweepAt:
      typeof src.lastFullSweepAt === 'string' && Number.isFinite(parseMs(src.lastFullSweepAt))
        ? src.lastFullSweepAt
        : null
  };
}

function normalizeSweepEntry(rawVal) {
  if (typeof rawVal === 'string') {
    const ms = parseMs(rawVal);
    if (!Number.isFinite(ms)) return null;
    const iso = new Date(ms).toISOString();
    return { minCreatedAt: iso, maxCreatedAt: iso };
  }
  if (isPlainObject(rawVal)) {
    const minMs = parseMs(rawVal.minCreatedAt);
    const maxMs = parseMs(rawVal.maxCreatedAt);
    if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || minMs > maxMs) return null;
    return {
      minCreatedAt: new Date(minMs).toISOString(),
      maxCreatedAt: new Date(maxMs).toISOString()
    };
  }
  return null;
}

function parseSweepAccumulator(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidReportableAccountId(k)) return null;
    const entry = normalizeSweepEntry(v);
    if (!entry) return null;
    out[k] = entry;
  }
  return out;
}

function mergeAccountTimestamps(acc, accountId, createdAtIso) {
  if (!isValidReportableAccountId(accountId)) return true;
  const candidateMs = parseMs(createdAtIso);
  if (!Number.isFinite(candidateMs)) return true;
  const candidateIso = new Date(candidateMs).toISOString();
  if (!(accountId in acc)) {
    if (Object.keys(acc).length >= SWEEP_ACC_MAX_ACCOUNTS) {
      return false;
    }
    acc[accountId] = { minCreatedAt: candidateIso, maxCreatedAt: candidateIso };
    return true;
  }
  const existing = acc[accountId];
  const minMs = parseMs(existing.minCreatedAt);
  const maxMs = parseMs(existing.maxCreatedAt);
  if (!Number.isFinite(minMs) || candidateMs < minMs) {
    existing.minCreatedAt = candidateIso;
  }
  if (!Number.isFinite(maxMs) || candidateMs > maxMs) {
    existing.maxCreatedAt = candidateIso;
  }
  return true;
}

function parseReportAccountsResponse(res, submittedAccounts, currentCycleDays, nowMs) {
  const status = typeof res?.status === 'number' ? res.status : 0;
  if (status === 429 || status === 503) {
    return { kind: 'RATE_LIMITED', retryAfterMs: parseRetryAfterMs(res?.headers, nowMs), status };
  }
  if (status === 204) {
    return {
      kind: 'OK',
      cyclePeriodDays: parseCyclePeriodDays(res?.headers, currentCycleDays),
      closedIds: [],
      updatedIds: [],
      unchangedIds: submittedAccounts.map((a) => a.accountId)
    };
  }
  if (status !== 200) {
    return { kind: 'TRANSIENT_ERROR', status };
  }

  const body = res?.body;
  if (!isPlainObject(body) || !Array.isArray(body.accounts)) {
    return { kind: 'MALFORMED_RESPONSE', status };
  }

  const submittedSet = new Set(submittedAccounts.map((a) => a.accountId));
  const seenStatus = new Map();
  const closedIds = [];
  const updatedIds = [];

  for (const entry of body.accounts) {
    if (!isPlainObject(entry)) {
      return { kind: 'MALFORMED_RESPONSE', status };
    }
    if (typeof entry.accountId !== 'string' || typeof entry.status !== 'string') {
      return { kind: 'MALFORMED_RESPONSE', status };
    }
    const id = entry.accountId.trim();
    if (!id || !submittedSet.has(id)) {
      // Fail closed: NEVER process or erase unexpected/unrelated accounts returned by API
      return { kind: 'MALFORMED_RESPONSE', status };
    }
    if (entry.status !== 'closed' && entry.status !== 'updated') {
      return { kind: 'MALFORMED_RESPONSE', status };
    }
    if (seenStatus.has(id)) {
      // Reject duplicate entries (conflicting or repeated) to remain strictly fail-closed
      return { kind: 'MALFORMED_RESPONSE', status };
    }
    seenStatus.set(id, entry.status);
    if (entry.status === 'closed') {
      closedIds.push(id);
    } else {
      updatedIds.push(id);
    }
  }

  const unchangedIds = submittedAccounts
    .map((a) => a.accountId)
    .filter((id) => !seenStatus.has(id));

  return {
    kind: 'OK',
    cyclePeriodDays: parseCyclePeriodDays(res?.headers, currentCycleDays),
    closedIds,
    updatedIds,
    unchangedIds
  };
}

function parseUserBulkPageResponse(res, nowMs) {
  const status = typeof res?.status === 'number' ? res.status : 0;
  if (status === 429) {
    return { kind: 'RATE_LIMITED', retryAfterMs: parseRetryAfterMs(res?.headers, nowMs), status };
  }
  // Never infer closed-account status from HTTP 404 (singleton or batch) or non-200 responses
  if (status !== 200) {
    return { kind: 'TRANSIENT_ERROR', status };
  }

  const body = res?.body;
  if (!isPlainObject(body) || !Array.isArray(body.values)) {
    return { kind: 'MALFORMED_RESPONSE', status };
  }
  if (body.isLast !== undefined && typeof body.isLast !== 'boolean') {
    return { kind: 'MALFORMED_RESPONSE', status };
  }
  if (body.startAt !== undefined && (!Number.isInteger(body.startAt) || body.startAt < 0)) {
    return { kind: 'MALFORMED_RESPONSE', status };
  }
  if (body.maxResults !== undefined && (!Number.isInteger(body.maxResults) || body.maxResults <= 0)) {
    return { kind: 'MALFORMED_RESPONSE', status };
  }
  if (body.total !== undefined && (!Number.isInteger(body.total) || body.total < 0)) {
    return { kind: 'MALFORMED_RESPONSE', status };
  }

  for (const row of body.values) {
    if (!isPlainObject(row) || typeof row.accountId !== 'string' || !row.accountId.trim()) {
      return { kind: 'MALFORMED_RESPONSE', status };
    }
  }

  return {
    kind: 'OK',
    values: body.values,
    isLast: body.isLast,
    startAt: body.startAt,
    total: body.total
  };
}

/**
 * Classifies collected rows from a complete paginated GET /rest/api/3/user/bulk response.
 * - Never triggers closed-account erasure (only authoritative /app/report-accounts status:'closed' erases).
 * - Requires strict boolean `active` (missing or non-boolean defers cleanly).
 * - Distinguishes inactive Jira accounts (`active: false`) from globally closed Atlassian accounts.
 * - Defers omitted rows, conflicting duplicates, and malformed rows cleanly.
 */
function classifyUserBulkRefreshRows(allRows, submittedIds) {
  const submittedSet = new Set(submittedIds);
  const byId = new Map();
  for (const row of allRows) {
    const id = row.accountId.trim();
    if (!submittedSet.has(id)) {
      continue;
    }
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(row);
  }

  const refreshedIds = [];
  const deferredIds = [];
  for (const id of submittedIds) {
    const matches = byId.get(id) || [];
    if (matches.length === 0) {
      deferredIds.push(id);
      continue;
    }
    let validBooleanStates = true;
    const states = new Set();
    for (const m of matches) {
      if (typeof m.active !== 'boolean' || !isValidReportableAccountId(m.accountId)) {
        validBooleanStates = false;
        break;
      }
      states.add(m.active);
    }
    if (!validBooleanStates || states.size !== 1) {
      deferredIds.push(id);
      continue;
    }
    // Both active:true and active:false (Jira-inactive, NOT globally closed) are refreshed/acknowledged
    // without persisting profile PII and without erasing valid requests. Authoritative closed-account
    // erasure remains strictly gated on POST /app/report-accounts status:'closed'.
    refreshedIds.push(id);
  }

  return { refreshedIds, deferredIds };
}

async function callWithTimeout(fn, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Privacy sync request timed out');
      err.name = 'TimeoutError';
      try {
        controller.abort(err);
      } catch {
        // Ignore abort listener failures
      }
      reject(err);
    }, timeoutMs);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([Promise.resolve().then(() => fn(controller.signal)), timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function defaultReportAccountsFn(apiClient = api, routeTag = route) {
  return async (accounts, { signal } = {}) => {
    const res = await apiClient.asApp().requestAtlassian(routeTag`/app/report-accounts`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ accounts }),
      signal
    });
    return safeParseForgeResponse(res);
  };
}

function defaultGetUsersBulkFn(apiClient = api, routeTag = route) {
  return async (
    accountIds,
    { signal, startAt = 0, maxResults = USER_BULK_BATCH_LIMIT } = {}
  ) => {
    const params = new URLSearchParams();
    params.append('startAt', String(Math.max(0, Number.isInteger(startAt) ? startAt : 0)));
    params.append(
      'maxResults',
      String(Math.max(1, Math.min(USER_BULK_BATCH_LIMIT, Number.isInteger(maxResults) ? maxResults : USER_BULK_BATCH_LIMIT)))
    );
    for (const id of accountIds) {
      params.append('accountId', id);
    }
    const res = await apiClient
      .asApp()
      .requestJira(routeTag`/rest/api/3/user/bulk?${params}`, { signal });
    return safeParseForgeResponse(res);
  };
}

export async function runPrivacySyncService({
  kvsStore = createKvsStore(),
  reportAccountsFn = defaultReportAccountsFn(),
  getUsersBulkFn = defaultGetUsersBulkFn(),
  log = defaultLogger,
  nowFn = () => Date.now(),
  runId = crypto.randomUUID(),
  softBudgetMs = SOFT_BUDGET_MS,
  leaseDurationMs = LEASE_DURATION_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS
} = {}) {
  const startedAt = Number(nowFn());
  const deadlineAt = startedAt + softBudgetMs;
  const remainingMs = () => deadlineAt - Number(nowFn());
  const nowIso = () => new Date(Number(nowFn())).toISOString();

  const metrics = {
    erasedCount: 0,
    scrubbedCount: 0,
    refreshedCount: 0,
    reportedCount: 0,
    batchCount: 0,
    backfilledCount: 0,
    deletedExpiredCount: 0,
    scannedPages: 0,
    orphanDeletedCount: 0,
    orphanScannedPages: 0,
    orphanCleanupComplete: null,
    orphanCleanupStatus: 'SKIPPED'
  };

  let leaseAcquired = false;
  let leaseLost = false;
  let cpVersion = 0;
  let cpEpoch = 0;
  let cpPayload = normalizeCheckpointPayload({});

  async function runBounded(items, concurrency, workerFn) {
    const out = new Array(items.length);
    if (items.length === 0) return out;
    const limit = Math.max(1, Math.min(concurrency, items.length));
    let nextIdx = 0;
    const worker = async () => {
      while (nextIdx < items.length) {
        const cur = nextIdx;
        nextIdx += 1;
        out[cur] = await workerFn(items[cur], cur);
      }
    };
    await Promise.all(Array.from({ length: limit }, () => worker()));
    return out;
  }

  function logSummary(level, event, status, extra = {}) {
    const fn = typeof log?.[level] === 'function' ? log[level] : log?.info;
    if (typeof fn !== 'function') return;
    fn({
      event,
      resolver: 'runPrivacySync',
      status,
      durationMs: Math.max(0, Number(nowFn()) - startedAt),
      erasedCount: metrics.erasedCount,
      scrubbedCount: metrics.scrubbedCount,
      refreshedCount: metrics.refreshedCount,
      reportedCount: metrics.reportedCount,
      batchCount: metrics.batchCount,
      backfilledCount: metrics.backfilledCount,
      deletedExpiredCount: metrics.deletedExpiredCount,
      scannedPages: metrics.scannedPages,
      cyclePeriodDays: cpPayload.cyclePeriodDays,
      pendingErasuresCount: cpPayload.pendingErasures.length,
      pendingRefreshesCount: cpPayload.pendingRefreshes.length,
      dueQueueCount: cpPayload.dueQueue.length,
      orphanScannedPages: metrics.orphanScannedPages,
      orphanDeletedCount: metrics.orphanDeletedCount,
      orphanCleanupStatus: metrics.orphanCleanupStatus,
      ...extra
    });
  }

  async function saveCheckpoint(nextPayload, nextEpoch = cpEpoch) {
    const serializedBytes = Buffer.byteLength(JSON.stringify(nextPayload), 'utf8');
    if (serializedBytes > MAX_CHECKPOINT_PAYLOAD_BYTES) {
      return { saved: false, overflow: true, leaseLost: false };
    }
    const res = await kvsStore.savePrivacyCheckpointFenced({
      runId,
      expectedVersion: cpVersion,
      expectedErasureEpoch: cpVersion > 0 ? cpEpoch : undefined,
      erasureEpoch: nextEpoch,
      payload: nextPayload
    });
    if (!res.saved) {
      leaseLost = true;
      return { saved: false, overflow: false, leaseLost: true };
    }
    cpVersion = res.version;
    cpEpoch = res.erasureEpoch;
    cpPayload = nextPayload;
    return { saved: true, overflow: false, leaseLost: false };
  }

  async function resolveAccountActiveMaxExpiresAt(accountId) {
    let maxExpiresAtMs = null;
    const nowMs = Number(nowFn());

    for (const queryFn of [kvsStore.queryByAssignee, kvsStore.queryByRequester]) {
      if (typeof queryFn !== 'function') continue;
      let cursor;
      for (let page = 0; page < MAX_ACTIVE_LOOKUP_PAGES; page += 1) {
        const res = await queryFn({
          accountId,
          limit: PRIVACY_INDEX_PAGE_LIMIT,
          cursor,
          includeExpired: false
        });
        for (const item of res?.items || []) {
          const val = item?.value;
          if (!isPlainObject(val)) continue;
          const createdMs = parseMs(val.createdAt);
          if (!Number.isFinite(createdMs)) continue;
          const expMs = createdMs + HARD_RETENTION_MS;
          if (expMs > nowMs && (maxExpiresAtMs === null || expMs > maxExpiresAtMs)) {
            maxExpiresAtMs = expMs;
          }
        }
        if (!res?.hasMore || !res?.nextCursor) {
          break;
        }
        if (page === MAX_ACTIVE_LOOKUP_PAGES - 1) {
          // Index truncated beyond cap: fail closed and preserve active status
          const conservativeExp = nowMs + HARD_RETENTION_MS;
          if (maxExpiresAtMs === null || conservativeExp > maxExpiresAtMs) {
            maxExpiresAtMs = conservativeExp;
          }
        }
        cursor = res.nextCursor;
      }
    }

    return maxExpiresAtMs;
  }

  async function flushPendingAckChunk() {
    if (cpPayload.pendingAckChunk.length === 0) return { ok: true };
    const pending = [...cpPayload.pendingAckChunk];
    const erasureSet = new Set(cpPayload.pendingErasures);
    let processedCount = 0;

    for (const ack of pending) {
      if (remainingMs() < MIN_ERASURE_BUDGET_MS) {
        const remainingAcks = pending.slice(processedCount);
        const partialSave = await saveCheckpoint({ ...cpPayload, pendingAckChunk: remainingAcks });
        return {
          ok: partialSave.saved,
          budgetDeferred: true,
          leaseLost: partialSave.leaseLost,
          overflow: partialSave.overflow
        };
      }

      const nowMs = Number(nowFn());
      // FIN-002: ALWAYS re-verify live active indexes (never trust stale ack.maxExpiresAt alone)
      // so erased, expired, or Project-Admin-cleaned accounts never resurrect priv:acct:* watermarks.
      const liveMaxExpMs = erasureSet.has(ack.accountId)
        ? null
        : await resolveAccountActiveMaxExpiresAt(ack.accountId);

      const cappedTtlSeconds =
        liveMaxExpMs !== null ? computeRemainingTtlFromExpiresAt(liveMaxExpMs, nowMs) : null;

      if (cappedTtlSeconds === null) {
        // Underlying requests erased, cleaned up, or expired -> purge watermark rather than recreating it
        const del = await kvsStore.deletePrivacyAccountStateFenced({
          runId,
          accountId: ack.accountId
        });
        if (!del.deleted) {
          leaseLost = true;
          return { ok: false, leaseLost: true };
        }
      } else {
        const existing = await kvsStore.getPrivacyAccountState(ack.accountId);
        const reportedMs = parseMs(ack.reportedAt);
        const existingReportedMs = isPlainObject(existing) ? parseMs(existing.lastReportedAt) : NaN;
        const effectiveReportedMs =
          Number.isFinite(existingReportedMs) && existingReportedMs > reportedMs
            ? existingReportedMs
            : reportedMs;
        const nextDueMs = reportedMs + cpPayload.cyclePeriodDays * DAY_MS;
        const existingDueMs = isPlainObject(existing) ? parseMs(existing.nextReportDueAt) : NaN;
        const effectiveDueMs =
          Number.isFinite(existingDueMs) && existingDueMs > nextDueMs ? existingDueMs : nextDueMs;
        const saved = await kvsStore.savePrivacyAccountStateFenced({
          runId,
          accountId: ack.accountId,
          state: {
            lastReportedAt: new Date(effectiveReportedMs).toISOString(),
            nextReportDueAt: new Date(effectiveDueMs).toISOString(),
            lastRefreshedAt:
              isPlainObject(existing) && typeof existing.lastRefreshedAt === 'string'
                ? existing.lastRefreshedAt
                : null,
            expiresAt: new Date(liveMaxExpMs).toISOString()
          },
          ttlSeconds: cappedTtlSeconds
        });
        if (!saved.saved) {
          leaseLost = true;
          return { ok: false, leaseLost: true };
        }
      }
      processedCount += 1;
    }

    const cpSave = await saveCheckpoint({ ...cpPayload, pendingAckChunk: [] });
    return { ok: cpSave.saved, leaseLost: cpSave.leaseLost, overflow: cpSave.overflow };
  }

  async function deleteWithCasRetry(slotKey, initialVersion, initialRequestId, expectedAccountField, expectedAccountId) {
    let curVersion = initialVersion;
    let curRequestId = initialRequestId;
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const del = await kvsStore.deleteRequestRecord({
        slotKey,
        expectedVersion: curVersion,
        expectedRequestId: curRequestId,
        leaseRunId: runId
      });
      if (del.leaseLost) return { done: false, leaseLost: true };
      if (del.deleted) {
        metrics.erasedCount += 1;
        return { done: true, leaseLost: false };
      }
      const latest = await kvsStore.getRequestEntryBySlot(slotKey);
      if (!latest) return { done: true, leaseLost: false };
      if (latest.value?.[expectedAccountField] !== expectedAccountId) {
        return { done: true, leaseLost: false };
      }
      curVersion = latest.value.version;
      curRequestId = latest.value.requestId;
    }
    return { done: false, leaseLost: false };
  }

  async function drainRequesterItem(item, accountId) {
    let curItem = item;
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      if (curItem.value?.requesterAccountId !== accountId) {
        return { done: true, leaseLost: false };
      }
      const expired =
        Boolean(curItem.isExpired) ||
        computeRemainingTtlSeconds(curItem.value.createdAt, Number(nowFn())) === null;
      if (expired || curItem.value.status !== 'OPEN') {
        const del = await kvsStore.deleteRequestRecord({
          slotKey: curItem.key,
          expectedVersion: curItem.value.version,
          expectedRequestId: curItem.value.requestId,
          leaseRunId: runId
        });
        if (del.leaseLost) return { done: false, leaseLost: true };
        if (del.deleted) {
          metrics.erasedCount += 1;
          return { done: true, leaseLost: false };
        }
      } else {
        const scrub = await kvsStore.scrubErasedRequester({
          slotKey: curItem.key,
          expectedVersion: curItem.value.version,
          expectedRequestId: curItem.value.requestId,
          leaseRunId: runId
        });
        if (scrub.leaseLost) return { done: false, leaseLost: true };
        if (scrub.scrubbed) {
          metrics.scrubbedCount += 1;
          return { done: true, leaseLost: false };
        }
        if (scrub.notFound || scrub.alreadyScrubbed) {
          return { done: true, leaseLost: false };
        }
        if (scrub.expired) {
          const latestExp = await kvsStore.getRequestEntryBySlot(curItem.key);
          if (!latestExp) return { done: true, leaseLost: false };
          const del = await kvsStore.deleteRequestRecord({
            slotKey: curItem.key,
            expectedVersion: latestExp.value.version,
            expectedRequestId: latestExp.value.requestId,
            leaseRunId: runId
          });
          if (del.leaseLost) return { done: false, leaseLost: true };
          if (del.deleted) {
            metrics.erasedCount += 1;
            return { done: true, leaseLost: false };
          }
        }
      }
      const latest = await kvsStore.getRequestEntryBySlot(curItem.key);
      if (!latest) return { done: true, leaseLost: false };
      curItem = {
        key: curItem.key,
        value: latest.value,
        expireTime: latest.expireTime,
        isExpired:
          computeRemainingTtlSeconds(latest.value.createdAt, Number(nowFn())) === null
      };
    }
    return { done: false, leaseLost: false };
  }

  async function drainPendingErasures() {
    if (cpPayload.pendingErasures.length === 0) return { ok: true };
    const targets = [...cpPayload.pendingErasures];

    for (const accountId of targets) {
      if (remainingMs() < MIN_ERASURE_BUDGET_MS) {
        return { ok: true, budgetDeferred: true };
      }
      let stuck = false;

      // 1. Drain by-assignee (ALL records incl. expired-but-physically-present)
      while (!stuck && remainingMs() >= MIN_ERASURE_BUDGET_MS) {
        const page = await kvsStore.queryByAssignee({
          accountId,
          limit: PRIVACY_INDEX_PAGE_LIMIT,
          includeExpired: true
        });
        if (page.items.length === 0) break;
        let progressed = false;
        for (const item of page.items) {
          if (item.value?.targetAssigneeAccountId !== accountId) {
            stuck = true;
            break;
          }
          const outcome = await deleteWithCasRetry(
            item.key,
            item.value.version,
            item.value.requestId,
            'targetAssigneeAccountId',
            accountId
          );
          if (outcome.leaseLost) {
            leaseLost = true;
            return { ok: false, leaseLost: true };
          }
          if (!outcome.done) {
            stuck = true;
            break;
          }
          progressed = true;
        }
        if (!progressed) stuck = true;
      }

      // 2. Drain by-requester (delete terminal/expired; scrub OPEN to ERASED_USER)
      while (!stuck && remainingMs() >= MIN_ERASURE_BUDGET_MS) {
        const page = await kvsStore.queryByRequester({
          accountId,
          limit: PRIVACY_INDEX_PAGE_LIMIT,
          includeExpired: true
        });
        if (page.items.length === 0) break;
        let progressed = false;
        for (const item of page.items) {
          const outcome = await drainRequesterItem(item, accountId);
          if (outcome.leaseLost) {
            leaseLost = true;
            return { ok: false, leaseLost: true };
          }
          if (!outcome.done) {
            stuck = true;
            break;
          }
          progressed = true;
        }
        if (!progressed) stuck = true;
      }

      if (stuck || remainingMs() < MIN_ERASURE_BUDGET_MS) {
        continue;
      }

      // 3. Re-verify both indexes return 0 rows (including expired-but-physically-present)
      const [remAsg, remReq] = await Promise.all([
        kvsStore.queryByAssignee({ accountId, limit: 1, includeExpired: true }),
        kvsStore.queryByRequester({ accountId, limit: 1, includeExpired: true })
      ]);
      if (remAsg.items.length > 0 || remReq.items.length > 0) {
        continue;
      }

      // 4. Clean corresponding priv:acct:<accountId> (fenced!)
      const delPriv = await kvsStore.deletePrivacyAccountStateFenced({ runId, accountId });
      if (!delPriv.deleted) {
        leaseLost = true;
        return { ok: false, leaseLost: true };
      }

      // 4B (FIN-002 + F-01): Always delete sweep:acc on closed-account erasure (including during
      // REPORTING) so closed accountIds can never linger in sweep:acc across 429/5xx/budget deferrals.
      // Only reset phase/scanCursor/barrierIndex when an active sweep/barrier/orphan scan is invalidated
      // so remaining unaffected accounts in dueQueue retain reporting progress.
      const delAcc = await kvsStore.deleteSweepAccumulatorFenced({ runId });
      if (!delAcc.deleted) {
        leaseLost = true;
        return { ok: false, leaseLost: true };
      }

      const invalidateSweep =
        cpPayload.scanCursor !== null ||
        cpPayload.phase === 'BARRIER' ||
        cpPayload.phase === 'ORPHAN_CLEANUP';

      // 5. Remove closed account from ALL checkpoint queues & increment erasureEpoch atomically (fenced!)
      const nextErasures = cpPayload.pendingErasures.filter((id) => id !== accountId);
      const nextRefreshes = cpPayload.pendingRefreshes.filter((id) => id !== accountId);
      const nextDeferred = normalizeRefreshDeferredUntil(
        cpPayload.refreshDeferredUntil,
        nextRefreshes
      );
      const nextReReportDue = (cpPayload.reReportDueIds || []).filter((id) => id !== accountId);
      const nextAckChunk = cpPayload.pendingAckChunk.filter((item) => item.accountId !== accountId);
      const nextDueQueue = cpPayload.dueQueue.filter((item) => item.accountId !== accountId);
      let nextPhase = cpPayload.phase;
      if (invalidateSweep) {
        nextPhase = nextDueQueue.length > 0 ? 'REPORTING' : 'SWEEPING';
      } else if (cpPayload.phase === 'REPORTING' && nextDueQueue.length === 0) {
        nextPhase = 'SWEEPING';
      }
      const cpSave = await saveCheckpoint(
        {
          ...cpPayload,
          phase: nextPhase,
          barrierIndex: invalidateSweep ? 0 : cpPayload.barrierIndex,
          scanCursor: invalidateSweep ? null : cpPayload.scanCursor,
          sweepStartedAt: invalidateSweep ? null : cpPayload.sweepStartedAt,
          pendingErasures: nextErasures,
          pendingRefreshes: nextRefreshes,
          refreshDeferredUntil: nextDeferred,
          reReportDueIds: nextReReportDue,
          pendingAckChunk: nextAckChunk,
          dueQueue: nextDueQueue
        },
        cpEpoch + 1
      );
      if (!cpSave.saved) {
        return { ok: false, leaseLost: cpSave.leaseLost, overflow: cpSave.overflow };
      }
    }

    return { ok: true };
  }

  async function drainPendingRefreshes() {
    if (cpPayload.pendingRefreshes.length === 0) return { ok: true };

    // Prune obsolete refresh entries whose underlying requests have already expired or been erased
    const activeExpById = new Map();
    const activeQueue = [];
    const obsoleteIds = [];
    const erasureSet = new Set(cpPayload.pendingErasures);
    for (const id of cpPayload.pendingRefreshes) {
      if (remainingMs() < MIN_ERASURE_BUDGET_MS) {
        return { ok: true, budgetDeferred: true };
      }
      if (erasureSet.has(id)) {
        obsoleteIds.push(id);
        continue;
      }
      const maxExpMs = await resolveAccountActiveMaxExpiresAt(id);
      if (maxExpMs === null) {
        obsoleteIds.push(id);
        const del = await kvsStore.deletePrivacyAccountStateFenced({ runId, accountId: id });
        if (!del.deleted) {
          leaseLost = true;
          return { ok: false, leaseLost: true };
        }
      } else {
        activeExpById.set(id, maxExpMs);
        activeQueue.push(id);
      }
    }
    if (obsoleteIds.length > 0) {
      const activeSet = new Set(activeQueue);
      const pruneSave = await saveCheckpoint({
        ...cpPayload,
        pendingRefreshes: activeQueue,
        refreshDeferredUntil: normalizeRefreshDeferredUntil(
          cpPayload.refreshDeferredUntil,
          activeQueue
        ),
        reReportDueIds: (cpPayload.reReportDueIds || []).filter((id) => activeSet.has(id))
      });
      if (!pruneSave.saved) {
        return { ok: false, leaseLost: pruneSave.leaseLost, overflow: pruneSave.overflow };
      }
    }
    if (activeQueue.length === 0) return { ok: true };

    const backoffUntilMs = parseMs(cpPayload.refreshRetryAfterUntil);
    if (Number.isFinite(backoffUntilMs) && Number(nowFn()) < backoffUntilMs) {
      return { ok: true, backedOff: true };
    }

    // Skip accounts currently inside per-account cycle deferral (prevents daily user/bulk churn
    // for permanently omitted/404 Jira accounts). When a deferred account's cycle elapses, durably
    // record it in checkpoint.reReportDueIds BEFORE user/bulk so mandatory /app/report-accounts
    // reporting survives multi-run PARTIAL_SWEEP, crashes, or transient user/bulk failures (FIN-005).
    const evalRefreshMs = Number(nowFn());
    const deferredMap = isPlainObject(cpPayload.refreshDeferredUntil)
      ? cpPayload.refreshDeferredUntil
      : {};
    const newlyElapsedDeferred = [];
    const dueRefreshQueue = activeQueue.filter((id) => {
      const deferMs = parseMs(deferredMap[id]);
      if (!Number.isFinite(deferMs)) return true;
      if (evalRefreshMs >= deferMs) {
        newlyElapsedDeferred.push(id);
        return true;
      }
      return false;
    });
    if (newlyElapsedDeferred.length > 0) {
      const mergedReReport = dedupeValidAccountIds([
        ...(cpPayload.reReportDueIds || []),
        ...newlyElapsedDeferred
      ]);
      if (mergedReReport.length !== (cpPayload.reReportDueIds || []).length) {
        const markSave = await saveCheckpoint({
          ...cpPayload,
          reReportDueIds: mergedReReport
        });
        if (!markSave.saved) {
          return { ok: false, leaseLost: markSave.leaseLost, overflow: markSave.overflow };
        }
      }
    }
    if (dueRefreshQueue.length === 0) {
      return { ok: true, deferredOnly: true };
    }

    for (let i = 0; i < dueRefreshQueue.length; i += USER_BULK_BATCH_LIMIT) {
      if (remainingMs() < MIN_NETWORK_BUDGET_MS) {
        return { ok: true, budgetDeferred: true };
      }
      const batch = dueRefreshQueue.slice(i, i + USER_BULK_BATCH_LIMIT);

      // Bounded pagination loop for GET /rest/api/3/user/bulk (startAt + maxResults)
      const collectedRows = [];
      let startAt = 0;
      let batchComplete = false;
      let batchNotFound404 = false;

      for (let pageIdx = 0; pageIdx < MAX_USER_BULK_PAGES; pageIdx += 1) {
        if (remainingMs() < MIN_NETWORK_BUDGET_MS) {
          return { ok: true, budgetDeferred: true };
        }
        let res;
        try {
          const rawRes = await callWithTimeout(
            (signal) =>
              getUsersBulkFn(batch, {
                signal,
                startAt,
                maxResults: USER_BULK_BATCH_LIMIT
              }),
            Math.min(requestTimeoutMs, Math.max(1_000, remainingMs() - 1_000))
          );
          res = typeof rawRes?.text === 'function' ? await safeParseForgeResponse(rawRes) : rawRes;
        } catch {
          return { ok: true, transientError: true };
        }

        const parsedPage = parseUserBulkPageResponse(res, Number(nowFn()));
        if (parsedPage.kind === 'RATE_LIMITED') {
          const retryUntil = new Date(Number(nowFn()) + parsedPage.retryAfterMs).toISOString();
          const cpSave = await saveCheckpoint({ ...cpPayload, refreshRetryAfterUntil: retryUntil });
          if (!cpSave.saved) return { ok: false, leaseLost: cpSave.leaseLost };
          return { ok: true, rateLimited: true };
        }
        if (parsedPage.kind !== 'OK') {
          if (parsedPage.status === 404) {
            // AUD-002 + FND-032: Never erase on HTTP 404; defer batch for one cyclePeriodDays
            // to prevent daily retry churn while keeping accounts eligible for /app/report-accounts
            batchNotFound404 = true;
            break;
          }
          // Fail closed on 5xx or malformed body: retry on next daily run without erasing
          return { ok: true, transientError: true };
        }

        collectedRows.push(...parsedPage.values);
        const moreByTotal =
          Number.isInteger(parsedPage.total) && collectedRows.length < parsedPage.total;
        const pageIsLast =
          parsedPage.isLast === true
            ? !moreByTotal
            : parsedPage.isLast === false
              ? false
              : !moreByTotal;

        if (pageIsLast) {
          batchComplete = true;
          break;
        }

        if (parsedPage.values.length === 0) {
          // Non-advancing incomplete page -> defer safely without erasing
          return { ok: true, transientError: true };
        }
        startAt += parsedPage.values.length;
      }

      if (batchNotFound404) {
        const deferUntilIso = new Date(
          Number(nowFn()) + cpPayload.cyclePeriodDays * DAY_MS
        ).toISOString();
        const nextDeferred = {
          ...normalizeRefreshDeferredUntil(
            cpPayload.refreshDeferredUntil,
            cpPayload.pendingRefreshes
          )
        };
        for (const id of batch) {
          if (cpPayload.pendingRefreshes.includes(id)) {
            nextDeferred[id] = deferUntilIso;
          }
        }
        const cpSave = await saveCheckpoint({
          ...cpPayload,
          refreshRetryAfterUntil: null,
          refreshDeferredUntil: nextDeferred
        });
        if (!cpSave.saved) {
          return { ok: false, leaseLost: cpSave.leaseLost, overflow: cpSave.overflow };
        }
        continue;
      }

      if (!batchComplete) {
        // Still incomplete after MAX_USER_BULK_PAGES -> defer safely without erasing
        return { ok: true, budgetDeferred: true };
      }

      const classified = classifyUserBulkRefreshRows(collectedRows, batch);
      const refreshIso = nowIso();
      const nowMs = Number(nowFn());
      const nextDueIso = new Date(nowMs + cpPayload.cyclePeriodDays * DAY_MS).toISOString();

      for (const refreshedId of classified.refreshedIds) {
        const maxExpMs = activeExpById.get(refreshedId) ?? (await resolveAccountActiveMaxExpiresAt(refreshedId));
        const cappedTtl =
          maxExpMs !== null && maxExpMs !== undefined
            ? computeRemainingTtlFromExpiresAt(maxExpMs, nowMs)
            : null;
        if (cappedTtl === null) {
          const del = await kvsStore.deletePrivacyAccountStateFenced({
            runId,
            accountId: refreshedId
          });
          if (!del.deleted) {
            leaseLost = true;
            return { ok: false, leaseLost: true };
          }
          continue;
        }
        const saved = await kvsStore.savePrivacyAccountStateFenced({
          runId,
          accountId: refreshedId,
          state: {
            lastReportedAt: refreshIso,
            lastRefreshedAt: refreshIso,
            nextReportDueAt: nextDueIso,
            expiresAt: new Date(maxExpMs).toISOString()
          },
          ttlSeconds: cappedTtl
        });
        if (!saved.saved) {
          leaseLost = true;
          return { ok: false, leaseLost: true };
        }
        metrics.refreshedCount += 1;
      }

      const refreshedSet = new Set(classified.refreshedIds);
      const nextRefreshes = cpPayload.pendingRefreshes.filter((id) => !refreshedSet.has(id));
      const nextDeferred = normalizeRefreshDeferredUntil(
        cpPayload.refreshDeferredUntil,
        nextRefreshes
      );
      const nextReReportDue = (cpPayload.reReportDueIds || []).filter((id) => !refreshedSet.has(id));
      for (const deferredId of classified.deferredIds) {
        if (nextRefreshes.includes(deferredId)) {
          nextDeferred[deferredId] = nextDueIso;
        }
      }

      const cpSave = await saveCheckpoint({
        ...cpPayload,
        refreshRetryAfterUntil: null,
        pendingRefreshes: nextRefreshes,
        refreshDeferredUntil: nextDeferred,
        reReportDueIds: nextReReportDue
      });
      if (!cpSave.saved) {
        return { ok: false, leaseLost: cpSave.leaseLost, overflow: cpSave.overflow };
      }
    }

    return { ok: true };
  }

  async function pruneOrphanedWatermarks(activeAccMap) {
    if (typeof kvsStore.queryPrivacyAccountKeysPaginated !== 'function') {
      return { ok: true, complete: true, truncated: false };
    }
    const protectedIds = new Set([
      ...Object.keys(activeAccMap),
      ...cpPayload.pendingErasures,
      ...cpPayload.pendingRefreshes,
      ...cpPayload.pendingAckChunk.map((a) => a.accountId),
      ...cpPayload.dueQueue.map((d) => d.accountId)
    ]);

    // Use strictly ephemeral in-invocation pagination (never persist raw Forge KVS cursors).
    // Bounded concurrency within each 20-key page reduces latency; dedicated ORPHAN_CLEANUP
    // phase provides a fresh soft budget on the next run when interrupted (FIN-004).
    let cursor;
    let scanComplete = false;
    for (let pageIdx = 0; pageIdx < MAX_ORPHAN_PAGES_PER_RUN; pageIdx += 1) {
      if (remainingMs() < MIN_ERASURE_BUDGET_MS) {
        return { ok: true, complete: false, truncated: true, budgetDeferred: true };
      }
      const page = await kvsStore.queryPrivacyAccountKeysPaginated({
        limit: PLAIN_KVS_QUERY_LIMIT,
        cursor
      });
      if (!page || page.supported === false) {
        return { ok: true, complete: true, truncated: false };
      }
      metrics.orphanScannedPages += 1;

      const candidates = [];
      for (const entry of page.items || []) {
        const acctId = entry.accountId;
        if (!acctId || protectedIds.has(acctId)) {
          continue;
        }
        candidates.push(acctId);
      }

      if (candidates.length > 0) {
        let abortedBudget = false;
        let abortedLease = false;
        await runBounded(candidates, ORPHAN_CONCURRENCY, async (acctId) => {
          if (abortedLease || abortedBudget) return;
          if (remainingMs() < MIN_ERASURE_BUDGET_MS) {
            abortedBudget = true;
            return;
          }
          // Re-verify live indexes before deleting to protect concurrent request creations
          const liveMaxExpMs = await resolveAccountActiveMaxExpiresAt(acctId);
          if (liveMaxExpMs !== null) {
            return;
          }
          if (abortedLease || remainingMs() < MIN_ERASURE_BUDGET_MS) {
            if (!abortedLease) abortedBudget = true;
            return;
          }
          const del = await kvsStore.deletePrivacyAccountStateFenced({
            runId,
            accountId: acctId
          });
          if (!del.deleted) {
            abortedLease = true;
            leaseLost = true;
            return;
          }
          metrics.orphanDeletedCount += 1;
        });

        if (abortedLease) {
          return { ok: false, complete: false, truncated: true, leaseLost: true };
        }
        if (abortedBudget) {
          return { ok: true, complete: false, truncated: true, budgetDeferred: true };
        }
      }

      if (!page.hasMore || !page.nextCursor) {
        scanComplete = true;
        break;
      }
      cursor = page.nextCursor;
    }
    return { ok: true, complete: scanComplete, truncated: !scanComplete };
  }

  async function runBarrierPhase() {
    if (cpPayload.phase !== 'BARRIER') return { status: 'CONTINUE' };
    if (cpPayload.pendingErasures.length > 0) return { status: 'CONTINUE' };

    const existingAcc = await kvsStore.getSweepAccumulator();
    const acc = parseSweepAccumulator(existingAcc);
    if (acc === null) {
      const resetSave = await saveCheckpoint({
        ...cpPayload,
        phase: 'SWEEPING',
        barrierIndex: 0,
        scanCursor: null,
        sweepStartedAt: null,
        dueQueue: []
      });
      if (!resetSave.saved) {
        return { status: resetSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST' };
      }
      return { status: 'PARTIAL_SWEEP' };
    }

    const allAccountIds = Object.keys(acc).sort();
    let idx = Math.min(cpPayload.barrierIndex || 0, allAccountIds.length);
    const dueQueue = [...cpPayload.dueQueue];
    const dueSeen = new Set(dueQueue.map((d) => d.accountId));
    const pendingErasureSet = new Set(cpPayload.pendingErasures);
    const pendingRefreshSet = new Set(cpPayload.pendingRefreshes);
    const reReportDueSet = new Set(cpPayload.reReportDueIds || []);
    const deferredRefreshMap = isPlainObject(cpPayload.refreshDeferredUntil)
      ? cpPayload.refreshDeferredUntil
      : {};
    const refreshBackoffMs = parseMs(cpPayload.refreshRetryAfterUntil);
    const barrierChunkSize = kvsStore.supportsBatchGet
      ? BARRIER_BATCH_SIZE_WITH_BATCH_GET
      : BARRIER_BATCH_SIZE_FALLBACK;

    while (idx < allAccountIds.length) {
      if (remainingMs() < MIN_ERASURE_BUDGET_MS) {
        // FIN-003: Checkpoint monotonic barrierIndex + accumulated dueQueue so next run resumes
        // cleanly without ever restarting at index 0 (eliminates livelock under high latency).
        const partialSave = await saveCheckpoint({
          ...cpPayload,
          phase: 'BARRIER',
          barrierIndex: idx,
          dueQueue
        });
        if (!partialSave.saved) {
          return { status: partialSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST' };
        }
        return { status: 'PARTIAL_SWEEP' };
      }

      const chunkIds = allAccountIds.slice(idx, idx + barrierChunkSize);
      const evalMs = Number(nowFn());
      const inRefresh429Backoff =
        Number.isFinite(refreshBackoffMs) && evalMs < refreshBackoffMs;

      // FIN-005: Durable reReportDueIds guarantees deferred pendingRefreshes accounts are always
      // re-reported once their cycle elapses (even across multi-run PARTIAL_SWEEP) without
      // spuriously re-reporting freshly deferred accounts on Day 0.
      const eligibleIds = chunkIds.filter((accountId) => {
        if (!isValidReportableAccountId(accountId) || pendingErasureSet.has(accountId)) {
          return false;
        }
        if (pendingRefreshSet.has(accountId) && !reReportDueSet.has(accountId)) {
          const deferMs = parseMs(deferredRefreshMap[accountId]);
          const inRefreshDeferral = Number.isFinite(deferMs) && evalMs < deferMs;
          if (inRefreshDeferral || inRefresh429Backoff) {
            return false;
          }
        }
        return true;
      });

      let entriesMap;
      if (typeof kvsStore.getPrivacyAccountEntriesBatch === 'function') {
        entriesMap = await kvsStore.getPrivacyAccountEntriesBatch(eligibleIds, {
          concurrency: BARRIER_CONCURRENCY
        });
      } else {
        entriesMap = new Map();
        await runBounded(eligibleIds, BARRIER_CONCURRENCY, async (accountId) => {
          const entry =
            typeof kvsStore.getPrivacyAccountEntry === 'function'
              ? await kvsStore.getPrivacyAccountEntry(accountId)
              : { value: await kvsStore.getPrivacyAccountState(accountId), expireTime: undefined };
          entriesMap.set(accountId, entry);
        });
      }

      const recapJobs = [];
      for (const accountId of eligibleIds) {
        const bounds = acc[accountId];
        const maxCreatedMs = parseMs(bounds.maxCreatedAt);
        const maxExpiresAtMs = Number.isFinite(maxCreatedMs)
          ? maxCreatedMs + HARD_RETENTION_MS
          : NaN;
        const maxExpiresAtIso = Number.isFinite(maxExpiresAtMs)
          ? new Date(maxExpiresAtMs).toISOString()
          : undefined;

        const privEntry = entriesMap.get(accountId);
        const priv = privEntry?.value;

        // Re-cap existing watermark TTL if it exceeds the newest active request's expiration
        if (isPlainObject(priv) && Number.isFinite(maxExpiresAtMs)) {
          const existingExpMs = parseMs(privEntry?.expireTime ?? priv.expiresAt);
          const cappedSeconds = computeRemainingTtlFromExpiresAt(maxExpiresAtMs, Number(nowFn()));
          if (
            cappedSeconds !== null &&
            (!Number.isFinite(existingExpMs) ||
              existingExpMs > maxExpiresAtMs + WATERMARK_RECAP_TOLERANCE_MS)
          ) {
            recapJobs.push({
              accountId,
              state: { ...priv, expiresAt: maxExpiresAtIso },
              ttlSeconds: cappedSeconds
            });
          }
        }

        const dueMs = isPlainObject(priv) ? parseMs(priv.nextReportDueAt) : NaN;
        if (!reReportDueSet.has(accountId) && Number.isFinite(dueMs) && evalMs < dueMs) {
          continue;
        }
        if (dueSeen.has(accountId)) {
          continue;
        }
        const lastRefreshedMs = isPlainObject(priv) ? parseMs(priv.lastRefreshedAt) : NaN;
        const oldestMs = parseMs(bounds.minCreatedAt);
        const updatedAt =
          Number.isFinite(lastRefreshedMs) && lastRefreshedMs > oldestMs
            ? new Date(lastRefreshedMs).toISOString()
            : bounds.minCreatedAt;
        const entry = { accountId, updatedAt };
        if (maxExpiresAtIso) {
          entry.maxExpiresAt = maxExpiresAtIso;
        }
        dueSeen.add(accountId);
        dueQueue.push(entry);
      }

      if (recapJobs.length > 0) {
        let recapLeaseLost = false;
        await runBounded(recapJobs, RECAP_CONCURRENCY, async (job) => {
          if (recapLeaseLost) return;
          const recapped = await kvsStore.savePrivacyAccountStateFenced({
            runId,
            accountId: job.accountId,
            state: job.state,
            ttlSeconds: job.ttlSeconds
          });
          if (!recapped.saved) {
            recapLeaseLost = true;
            leaseLost = true;
          }
        });
        if (recapLeaseLost) {
          return { status: 'LEASE_LOST' };
        }
      }

      idx += chunkIds.length;
    }

    // Barrier COMPLETE: keep sweep:acc alive for ORPHAN_CLEANUP after reporting drains (FIN-004).
    const nextPhase = dueQueue.length > 0 ? 'REPORTING' : 'ORPHAN_CLEANUP';
    const remainingReReportDue = (cpPayload.reReportDueIds || []).filter((id) => !dueSeen.has(id));
    const completeSave = await saveCheckpoint({
      ...cpPayload,
      phase: nextPhase,
      barrierIndex: 0,
      dueQueue,
      reReportDueIds: remainingReReportDue,
      scanCursor: null,
      sweepStartedAt: null,
      orphanCleanupPending: true,
      lastFullSweepAt: dueQueue.length === 0 ? nowIso() : cpPayload.lastFullSweepAt
    });
    if (!completeSave.saved) {
      return { status: completeSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST' };
    }

    return { status: 'CONTINUE' };
  }

  async function runFullSweepPhase() {
    // FIN-002: Never sweep records while closed-account erasures are still pending
    if (cpPayload.pendingErasures.length > 0) return { status: 'CONTINUE' };

    if (cpPayload.phase === 'BARRIER') {
      return runBarrierPhase();
    }
    if (cpPayload.phase !== 'SWEEPING') return { status: 'CONTINUE' };

    let acc = {};
    let cursor = cpPayload.scanCursor;
    let sweepStartedAt = cpPayload.sweepStartedAt || nowIso();

    if (cursor !== null) {
      const existingAcc = await kvsStore.getSweepAccumulator();
      const parsedAcc = parseSweepAccumulator(existingAcc);
      if (parsedAcc !== null) {
        acc = parsedAcc;
      } else {
        // Corrupt or expired accumulator: restart full sweep safely (never emit partial report)
        acc = {};
        cursor = null;
        sweepStartedAt = nowIso();
      }
    }

    let backfillWrites = 0;
    let overflowed = false;
    const pendingErasureSet = new Set(cpPayload.pendingErasures);

    while (metrics.scannedPages < MAX_SWEEP_PAGES_PER_RUN) {
      if (remainingMs() < MIN_ERASURE_BUDGET_MS) {
        return { status: 'PARTIAL_SWEEP' };
      }
      const page = await kvsStore.queryByKeyPaginated({
        prefix: 'slot:',
        limit: SWEEP_PAGE_LIMIT,
        cursor: cursor || undefined,
        includeExpired: true
      });
      metrics.scannedPages += 1;

      const currentMs = Number(nowFn());
      for (const item of page.items) {
        const val = item.value;
        if (!isPlainObject(val)) continue;
        const hasExpireMeta = item.expireTime !== undefined && item.expireTime !== null;
        const expired =
          Boolean(item.isExpired) || computeRemainingTtlSeconds(val.createdAt, currentMs) === null;

        if (!hasExpireMeta && backfillWrites < MAX_BACKFILL_WRITES_PER_RUN) {
          const bf = await kvsStore.backfillRequestTtl({
            slotKey: item.key,
            expectedVersion: val.version,
            expectedRequestId: val.requestId,
            leaseRunId: runId
          });
          if (bf.leaseLost) {
            leaseLost = true;
            return { status: 'LEASE_LOST' };
          }
          if (bf.action === 'BACKFILLED') {
            backfillWrites += 1;
            metrics.backfilledCount += 1;
          } else if (bf.action === 'DELETED_EXPIRED') {
            backfillWrites += 1;
            metrics.deletedExpiredCount += 1;
          }
        }

        if (expired) {
          continue;
        }

        if (
          !pendingErasureSet.has(val.targetAssigneeAccountId) &&
          !mergeAccountTimestamps(acc, val.targetAssigneeAccountId, val.createdAt)
        ) {
          overflowed = true;
        }
        if (
          !pendingErasureSet.has(val.requesterAccountId) &&
          !mergeAccountTimestamps(acc, val.requesterAccountId, val.createdAt)
        ) {
          overflowed = true;
        }
      }

      if (overflowed || Buffer.byteLength(JSON.stringify(acc), 'utf8') > MAX_SWEEP_ACC_BYTES) {
        // Clear stale accumulator & reset scanCursor so overflowed PII is not retained for 7 days
        await kvsStore.deleteSweepAccumulatorFenced({ runId });
        if (cpPayload.scanCursor !== null) {
          await saveCheckpoint({ ...cpPayload, scanCursor: null, sweepStartedAt: null, barrierIndex: 0 });
        }
        return { status: 'SWEEP_OVERFLOW' };
      }

      if (page.nextCursor) {
        // Safe order: persist sweep:acc BEFORE advancing scanCursor so crash re-reads idempotently
        const savedAcc = await kvsStore.saveSweepAccumulatorFenced({
          runId,
          data: acc,
          ttlSeconds: SWEEP_ACC_TTL_SECONDS
        });
        if (!savedAcc.saved) {
          leaseLost = true;
          return { status: 'LEASE_LOST' };
        }
        const cpSave = await saveCheckpoint({
          ...cpPayload,
          phase: 'SWEEPING',
          scanCursor: page.nextCursor,
          sweepStartedAt
        });
        if (!cpSave.saved) {
          return { status: cpSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST' };
        }
        cursor = page.nextCursor;
        continue;
      }

      // Sweep scan COMPLETE -> persist finalized sweep:acc & transition to checkpointed BARRIER
      const savedFinalAcc = await kvsStore.saveSweepAccumulatorFenced({
        runId,
        data: acc,
        ttlSeconds: SWEEP_ACC_TTL_SECONDS
      });
      if (!savedFinalAcc.saved) {
        leaseLost = true;
        return { status: 'LEASE_LOST' };
      }
      const barrierStartSave = await saveCheckpoint({
        ...cpPayload,
        phase: 'BARRIER',
        barrierIndex: 0,
        dueQueue: [],
        scanCursor: null,
        sweepStartedAt: null
      });
      if (!barrierStartSave.saved) {
        return { status: barrierStartSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST' };
      }

      return runBarrierPhase();
    }

    return { status: 'PARTIAL_SWEEP' };
  }

  async function runOrphanCleanupPhase({ startedInOrphanCleanup = false } = {}) {
    if (cpPayload.phase !== 'ORPHAN_CLEANUP') {
      return { status: 'OK' };
    }
    if (cpPayload.pendingErasures.length > 0) {
      return { status: 'OK' };
    }

    const existingAcc = await kvsStore.getSweepAccumulator();
    const acc = parseSweepAccumulator(existingAcc);
    if (acc === null) {
      // Missing/expired sweep:acc -> return cleanly to SWEEPING (next full sweep rebuilds acc)
      const resetSave = await saveCheckpoint({
        ...cpPayload,
        phase: 'SWEEPING',
        barrierIndex: 0,
        scanCursor: null,
        sweepStartedAt: null
      });
      if (!resetSave.saved) {
        return { status: resetSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST' };
      }
      metrics.orphanCleanupStatus = 'PENDING';
      return { status: 'OK' };
    }

    const deletedBefore = metrics.orphanDeletedCount;
    const orphanRes = await pruneOrphanedWatermarks(acc);
    if (!orphanRes.ok) {
      return { status: 'LEASE_LOST' };
    }
    metrics.orphanCleanupComplete = orphanRes.complete === true;

    if (orphanRes.complete) {
      metrics.orphanCleanupStatus = 'COMPLETE';
      const delAcc = await kvsStore.deleteSweepAccumulatorFenced({ runId });
      if (!delAcc.deleted) {
        leaseLost = true;
        return { status: 'LEASE_LOST' };
      }
      const clearSave = await saveCheckpoint({
        ...cpPayload,
        phase: 'SWEEPING',
        orphanCleanupPending: false,
        lastFullSweepAt: cpPayload.lastFullSweepAt || nowIso()
      });
      if (!clearSave.saved) {
        return { status: clearSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST' };
      }
      return { status: 'OK' };
    }

    metrics.orphanCleanupStatus = 'PARTIAL';
    const madeProgress = metrics.orphanDeletedCount > deletedBefore;

    // Anti-stall guard: if a dedicated fresh-budget ORPHAN_CLEANUP run still hit the scan ceiling
    // with 0 deletions, release ORPHAN_CLEANUP back to SWEEPING so future reporting cycles are never
    // blocked while keeping orphanCleanupPending=true and reporting PARTIAL_CLEANUP honestly.
    if (startedInOrphanCleanup && !madeProgress) {
      const delAcc = await kvsStore.deleteSweepAccumulatorFenced({ runId });
      if (!delAcc.deleted) {
        leaseLost = true;
        return { status: 'LEASE_LOST' };
      }
      const releaseSave = await saveCheckpoint({
        ...cpPayload,
        phase: 'SWEEPING',
        orphanCleanupPending: true
      });
      if (!releaseSave.saved) {
        return { status: releaseSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST' };
      }
      return { status: 'PARTIAL_CLEANUP' };
    }

    // Stay in ORPHAN_CLEANUP with sweep:acc preserved so the next daily run gets a full fresh budget!
    const pendingSave = await saveCheckpoint({
      ...cpPayload,
      phase: 'ORPHAN_CLEANUP',
      orphanCleanupPending: true
    });
    if (!pendingSave.saved) {
      return { status: pendingSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST' };
    }
    return { status: 'PARTIAL_CLEANUP' };
  }

  async function runReportingPhase() {
    if (cpPayload.phase !== 'REPORTING' || cpPayload.scanCursor !== null) {
      return { status: 'OK', queuedNewWork: false };
    }

    const backoffUntilMs = parseMs(cpPayload.reportRetryAfterUntil);
    if (Number.isFinite(backoffUntilMs) && Number(nowFn()) < backoffUntilMs) {
      return { status: 'BACKED_OFF', queuedNewWork: false };
    }

    let queuedNewWork = false;
    while (cpPayload.dueQueue.length > 0) {
      if (remainingMs() < MIN_NETWORK_BUDGET_MS) {
        return { status: 'PARTIAL_REPORT', queuedNewWork };
      }

      const rawChunk = cpPayload.dueQueue.slice(0, REPORT_BATCH_LIMIT);
      const erasureSetNow = new Set(cpPayload.pendingErasures);

      // FIN-002: Live-verify every account in the chunk before calling POST /app/report-accounts
      // so accounts erased, expired, or deleted by clearProjectRequests during a multi-run sweep
      // are NEVER reported and their priv:acct:* watermarks are purged cleanly.
      let verifyBudgetDeferred = false;
      const verifiedResults = await runBounded(rawChunk, REPORT_VERIFY_CONCURRENCY, async (item) => {
        if (verifyBudgetDeferred) {
          return { item, deferred: true };
        }
        if (remainingMs() < MIN_ERASURE_BUDGET_MS) {
          verifyBudgetDeferred = true;
          return { item, deferred: true };
        }
        if (erasureSetNow.has(item.accountId)) {
          return { item, liveMaxExpMs: null, pruneOnly: true };
        }
        const liveMaxExpMs = await resolveAccountActiveMaxExpiresAt(item.accountId);
        return { item, liveMaxExpMs };
      });

      if (verifyBudgetDeferred) {
        return { status: 'PARTIAL_REPORT', queuedNewWork };
      }

      const chunk = [];
      const prunedIds = [];
      let pruneLeaseLost = false;

      for (const vr of verifiedResults) {
        if (!vr || vr.deferred) continue;
        if (vr.liveMaxExpMs === null) {
          prunedIds.push(vr.item.accountId);
        } else {
          chunk.push({
            ...vr.item,
            maxExpiresAt: new Date(vr.liveMaxExpMs).toISOString()
          });
        }
      }

      if (prunedIds.length > 0) {
        await runBounded(prunedIds, RECAP_CONCURRENCY, async (accountId) => {
          if (pruneLeaseLost) return;
          const del = await kvsStore.deletePrivacyAccountStateFenced({ runId, accountId });
          if (!del.deleted) {
            pruneLeaseLost = true;
            leaseLost = true;
          }
        });
        if (pruneLeaseLost) {
          return { status: 'LEASE_LOST', queuedNewWork };
        }
      }

      if (chunk.length === 0) {
        const rawChunkIds = new Set(rawChunk.map((c) => c.accountId));
        const remainingAfterPrune = cpPayload.dueQueue.filter((item) => !rawChunkIds.has(item.accountId));
        const nextPhaseAfterPrune =
          remainingAfterPrune.length === 0
            ? cpPayload.orphanCleanupPending
              ? 'ORPHAN_CLEANUP'
              : 'SWEEPING'
            : 'REPORTING';
        const prunedSave = await saveCheckpoint({
          ...cpPayload,
          dueQueue: remainingAfterPrune,
          phase: nextPhaseAfterPrune,
          lastFullSweepAt: remainingAfterPrune.length === 0 ? nowIso() : cpPayload.lastFullSweepAt
        });
        if (!prunedSave.saved) {
          return {
            status: prunedSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST',
            queuedNewWork
          };
        }
        continue;
      }

      const wireChunk = chunk.map(({ accountId, updatedAt }) => ({ accountId, updatedAt }));
      const maxExpByAccount = new Map(chunk.map((c) => [c.accountId, c.maxExpiresAt]));

      let res;
      try {
        const rawRes = await callWithTimeout(
          (signal) => reportAccountsFn(wireChunk, { signal }),
          Math.min(requestTimeoutMs, Math.max(1_000, remainingMs() - 1_000))
        );
        res = typeof rawRes?.text === 'function' ? await safeParseForgeResponse(rawRes) : rawRes;
      } catch {
        return { status: 'TRANSIENT_ERROR', queuedNewWork };
      }

      const parsed = parseReportAccountsResponse(
        res,
        wireChunk,
        cpPayload.cyclePeriodDays,
        Number(nowFn())
      );
      if (parsed.kind === 'RATE_LIMITED') {
        const retryUntil = new Date(Number(nowFn()) + parsed.retryAfterMs).toISOString();
        const cpSave = await saveCheckpoint({ ...cpPayload, reportRetryAfterUntil: retryUntil });
        if (!cpSave.saved) {
          return { status: 'LEASE_LOST', queuedNewWork };
        }
        return { status: 'RATE_LIMITED', queuedNewWork };
      }
      if (parsed.kind === 'MALFORMED_RESPONSE') {
        return { status: 'MALFORMED_RESPONSE', queuedNewWork };
      }
      if (parsed.kind !== 'OK') {
        return { status: 'TRANSIENT_ERROR', queuedNewWork };
      }

      // Atomic fenced checkpoint commit BEFORE mutating access-request or priv:acct:*
      const reportedAtIso = nowIso();
      const processedRawIds = new Set(rawChunk.map((c) => c.accountId));
      const remainingQueue = cpPayload.dueQueue.filter((item) => !processedRawIds.has(item.accountId));
      const existingErasures = new Set(cpPayload.pendingErasures);
      const newClosed = parsed.closedIds.filter((id) => !existingErasures.has(id));
      const nextErasures = dedupeValidAccountIds([...cpPayload.pendingErasures, ...newClosed]);
      const erasureSet = new Set(nextErasures);
      const nextRefreshes = dedupeValidAccountIds([
        ...cpPayload.pendingRefreshes,
        ...parsed.updatedIds
      ]).filter((id) => !erasureSet.has(id));
      const nextDeferred = normalizeRefreshDeferredUntil(
        cpPayload.refreshDeferredUntil,
        nextRefreshes
      );
      const nextReReportDue = (cpPayload.reReportDueIds || []).filter(
        (id) => !erasureSet.has(id) && nextRefreshes.includes(id)
      );
      const nextAckChunk = normalizeAckChunk([
        ...cpPayload.pendingAckChunk,
        ...parsed.unchangedIds.map((accountId) => {
          const entry = { accountId, reportedAt: reportedAtIso };
          const maxExp = maxExpByAccount.get(accountId);
          if (maxExp) entry.maxExpiresAt = maxExp;
          return entry;
        })
      ]);
      const nextEpoch = newClosed.length > 0 ? cpEpoch + 1 : cpEpoch;

      if (newClosed.length > 0 || parsed.updatedIds.length > 0) {
        queuedNewWork = true;
      }

      const nextPhaseAfterChunk =
        remainingQueue.length === 0
          ? cpPayload.orphanCleanupPending
            ? 'ORPHAN_CLEANUP'
            : 'SWEEPING'
          : 'REPORTING';

      const nextPayload = {
        ...cpPayload,
        cyclePeriodDays: parsed.cyclePeriodDays,
        reportRetryAfterUntil: null,
        pendingErasures: nextErasures,
        pendingRefreshes: nextRefreshes,
        refreshDeferredUntil: nextDeferred,
        reReportDueIds: nextReReportDue,
        pendingAckChunk: nextAckChunk,
        dueQueue: remainingQueue,
        phase: nextPhaseAfterChunk,
        lastFullSweepAt: remainingQueue.length === 0 ? reportedAtIso : cpPayload.lastFullSweepAt
      };

      const cpSave = await saveCheckpoint(nextPayload, nextEpoch);
      if (!cpSave.saved) {
        return {
          status: cpSave.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST',
          queuedNewWork
        };
      }

      // F-01: Immediately purge sweep:acc once authoritative status:'closed' is checkpointed so
      // closed accountIds cannot persist in plain KVS even if Phase 5 defers on budget or chunk 2 fails.
      if (newClosed.length > 0) {
        const delAcc = await kvsStore.deleteSweepAccumulatorFenced({ runId });
        if (!delAcc.deleted) {
          leaseLost = true;
          return { status: 'LEASE_LOST', queuedNewWork };
        }
      }

      metrics.batchCount += 1;
      metrics.reportedCount += chunk.length;

      const ackRes = await flushPendingAckChunk();
      if (!ackRes.ok) {
        return { status: ackRes.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST', queuedNewWork };
      }
      if (ackRes.budgetDeferred) {
        return { status: 'PARTIAL_REPORT', queuedNewWork };
      }
    }

    return { status: 'OK', queuedNewWork };
  }

  // Acquire atomic owner-verified lease
  const lease = await kvsStore.acquirePrivacyLease({ runId, leaseDurationMs });
  if (!lease.acquired) {
    logSummary('info', 'privacy_sync_skipped_locked', 'SKIPPED_LOCKED', { phase: 'LEASE' });
    return { status: 'SKIPPED_LOCKED', metrics };
  }
  leaseAcquired = true;

  try {
    const cp = await kvsStore.getPrivacyCheckpoint();
    if (cp.corrupt) {
      logSummary('error', 'privacy_sync_checkpoint_corrupt', 'CHECKPOINT_CORRUPT', {
        phase: 'CHECKPOINT'
      });
      return { status: 'CHECKPOINT_CORRUPT', metrics };
    }
    cpVersion = cp.version;
    cpEpoch = cp.erasureEpoch;
    cpPayload = normalizeCheckpointPayload(cp.payload);
    const startedInOrphanCleanup = cpPayload.phase === 'ORPHAN_CLEANUP';

    // Phase 1: Erasure-first recovery (always runs even during Retry-After backoff)
    const p1 = await drainPendingErasures();
    if (!p1.ok) {
      const st = p1.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST';
      logSummary('warn', 'privacy_sync_aborted', st, { phase: 'PHASE1_ERASURE' });
      return { status: st, metrics };
    }

    // Phase 2: Drain pendingRefreshes (status: 'updated')
    const p2 = await drainPendingRefreshes();
    if (!p2.ok) {
      const st = p2.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST';
      logSummary('warn', 'privacy_sync_aborted', st, { phase: 'PHASE2_REFRESH' });
      return { status: st, metrics };
    }

    // Phase 2B: Flush pendingAckChunk from any interrupted prior report batch
    const p2b = await flushPendingAckChunk();
    if (!p2b.ok) {
      const st = p2b.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST';
      logSummary('warn', 'privacy_sync_aborted', st, { phase: 'PHASE2B_ACK' });
      return { status: st, metrics };
    }

    // Phase 2C (FIN-004): If prior run deferred ORPHAN_CLEANUP, run it FIRST with a fresh budget
    if (startedInOrphanCleanup && cpPayload.phase === 'ORPHAN_CLEANUP') {
      const p2c = await runOrphanCleanupPhase({ startedInOrphanCleanup: true });
      if (p2c.status === 'LEASE_LOST' || p2c.status === 'CHECKPOINT_OVERFLOW') {
        logSummary('warn', 'privacy_sync_aborted', p2c.status, { phase: 'PHASE2C_ORPHAN_CLEANUP' });
        return { status: p2c.status, metrics };
      }
      if (p2c.status === 'PARTIAL_CLEANUP') {
        logSummary('info', 'privacy_sync_partial_cleanup', 'PARTIAL_CLEANUP', {
          phase: 'PHASE2C_ORPHAN_CLEANUP'
        });
        return { status: 'PARTIAL_CLEANUP', metrics };
      }
      // Dedicated orphan cleanup finished -> run completed cleanly
      logSummary('info', 'privacy_sync_completed', 'OK', { phase: 'COMPLETE' });
      return { status: 'OK', metrics };
    }

    // Phase 3: Cross-page sweep + checkpointed min(createdAt) barrier (FIN-003)
    const p3 = await runFullSweepPhase();
    if (p3.status === 'LEASE_LOST' || p3.status === 'SWEEP_OVERFLOW' || p3.status === 'CHECKPOINT_OVERFLOW') {
      logSummary('warn', 'privacy_sync_aborted', p3.status, { phase: 'PHASE3_SWEEP' });
      return { status: p3.status, metrics };
    }
    if (p3.status === 'PARTIAL_SWEEP') {
      logSummary('info', 'privacy_sync_partial_sweep', 'PARTIAL_SWEEP', { phase: 'PHASE3_SWEEP' });
      return { status: 'PARTIAL_SWEEP', metrics };
    }

    // Phase 4: Sequential <=90 chunked reporting (only after full sweep barrier)
    const p4 = await runReportingPhase();
    if (p4.status === 'LEASE_LOST' || p4.status === 'CHECKPOINT_OVERFLOW') {
      logSummary('warn', 'privacy_sync_aborted', p4.status, { phase: 'PHASE4_REPORT' });
      return { status: p4.status, metrics };
    }

    // Phase 5: Same-run immediate drain of newly queued erasures/refreshes if budget permits
    if (p4.queuedNewWork && remainingMs() >= MIN_PHASE5_DRAIN_BUDGET_MS) {
      const d1 = await drainPendingErasures();
      if (!d1.ok) {
        const st = d1.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST';
        logSummary('warn', 'privacy_sync_aborted', st, { phase: 'PHASE5_ERASURE' });
        return { status: st, metrics };
      }
      if (remainingMs() >= MIN_PHASE5_DRAIN_BUDGET_MS) {
        const d2 = await drainPendingRefreshes();
        if (!d2.ok) {
          const st = d2.overflow ? 'CHECKPOINT_OVERFLOW' : 'LEASE_LOST';
          logSummary('warn', 'privacy_sync_aborted', st, { phase: 'PHASE5_REFRESH' });
          return { status: st, metrics };
        }
      }
    }

    // Phase 6 (FIN-004): Execute ORPHAN_CLEANUP after reporting drains (or defer cleanly to next run's Phase 2C)
    let orphanStatus = 'OK';
    if (cpPayload.phase === 'ORPHAN_CLEANUP') {
      const p6 = await runOrphanCleanupPhase({ startedInOrphanCleanup: false });
      if (p6.status === 'LEASE_LOST' || p6.status === 'CHECKPOINT_OVERFLOW') {
        logSummary('warn', 'privacy_sync_aborted', p6.status, { phase: 'PHASE6_ORPHAN_CLEANUP' });
        return { status: p6.status, metrics };
      }
      orphanStatus = p6.status;
    }

    const baseStatus = p4.status === 'BACKED_OFF' ? 'OK' : p4.status;
    const finalStatus =
      orphanStatus === 'PARTIAL_CLEANUP' && baseStatus === 'OK' ? 'PARTIAL_CLEANUP' : baseStatus;
    logSummary(
      finalStatus === 'OK' || finalStatus === 'PARTIAL_REPORT' || finalStatus === 'PARTIAL_CLEANUP'
        ? 'info'
        : 'warn',
      'privacy_sync_completed',
      finalStatus,
      { phase: 'COMPLETE' }
    );
    return { status: finalStatus, metrics };
  } finally {
    if (leaseAcquired && !leaseLost) {
      try {
        await kvsStore.releasePrivacyLease({ runId });
      } catch {
        // Owner-verified release best effort; never throw over primary error
      }
    }
  }
}

export async function runPrivacySync() {
  return runPrivacySyncService();
}
