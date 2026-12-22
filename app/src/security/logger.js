export const ALLOWED_LOG_KEYS = Object.freeze(
  new Set([
    'timestamp',
    'level',
    'event',
    'resolver',
    'requestId',
    'status',
    'httpStatus',
    'durationMs',
    'apiCallCount',
    'errorCode',
    'overallStatus',
    'discoveryStatus',
    'phase',
    'erasedCount',
    'scrubbedCount',
    'refreshedCount',
    'reportedCount',
    'batchCount',
    'backfilledCount',
    'deletedExpiredCount',
    'scannedPages',
    'cyclePeriodDays',
    'pendingErasuresCount',
    'pendingRefreshesCount',
    'dueQueueCount',
    'orphanScannedPages',
    'orphanDeletedCount',
    'orphanCleanupStatus',
    'selectedCount',
    'omittedCount',
    'invalidCount',
    'readyCount',
    'actionRequiredCount',
    'needsVerificationCount',
    'inaccessibleCount'
  ])
);

const NUMERIC_LOG_KEYS = new Set([
  'httpStatus',
  'durationMs',
  'apiCallCount',
  'erasedCount',
  'scrubbedCount',
  'refreshedCount',
  'reportedCount',
  'batchCount',
  'backfilledCount',
  'deletedExpiredCount',
  'scannedPages',
  'cyclePeriodDays',
  'pendingErasuresCount',
  'pendingRefreshesCount',
  'dueQueueCount',
  'orphanScannedPages',
  'orphanDeletedCount',
  'selectedCount',
  'omittedCount',
  'invalidCount',
  'readyCount',
  'actionRequiredCount',
  'needsVerificationCount',
  'inaccessibleCount'
]);

const SENSITIVE_VALUE_PATTERN =
  /(https?:\/\/|atlassian\.net\/|v1\.[A-Za-z0-9_-]+\.|bearer\s+|basic\s+|eyJ[A-Za-z0-9_-]+\.|[a-f0-9]{64}|"title"|"summary"|"body"|cookie:|authorization:)/i;

const MAX_LOG_STRING_LENGTH = 120;

function sanitizeLogValue(key, value) {
  if (value === null || value === undefined) return undefined;

  if (NUMERIC_LOG_KEYS.has(key)) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }

  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_LOG_STRING_LENGTH || SENSITIVE_VALUE_PATTERN.test(trimmed)) {
    return '[REDACTED]';
  }
  return trimmed;
}

export function sanitizeLogEntry(entry = {}, nowFn = () => new Date().toISOString()) {
  const out = {
    timestamp: nowFn()
  };

  if (!entry || typeof entry !== 'object') {
    return out;
  }

  for (const [key, rawValue] of Object.entries(entry)) {
    if (key === 'timestamp' || !ALLOWED_LOG_KEYS.has(key)) {
      continue;
    }
    const clean = sanitizeLogValue(key, rawValue);
    if (clean !== undefined) {
      out[key] = clean;
    }
  }

  return out;
}

export function createLogger({ sink = console, nowFn = () => new Date().toISOString() } = {}) {
  function emit(level, entry) {
    const safe = sanitizeLogEntry({ ...entry, level }, nowFn);
    const line = JSON.stringify(safe);
    const fn = typeof sink[level] === 'function' ? sink[level] : sink.info || console.log;
    fn.call(sink, line);
    return safe;
  }

  return {
    info: (entry) => emit('info', entry),
    warn: (entry) => emit('warn', entry),
    error: (entry) => emit('error', entry)
  };
}

export const logger = createLogger();
