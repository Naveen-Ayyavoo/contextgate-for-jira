import crypto from 'node:crypto';
import kvsPkg from '@forge/kvs';
import {
  ERASED_REQUESTER_SENTINEL,
  UNSUPPORTED_UNKNOWN_ACCOUNT_ID,
  isValidReportableAccountId
} from '../contracts/constants.js';

export {
  ERASED_REQUESTER_SENTINEL,
  UNSUPPORTED_UNKNOWN_ACCOUNT_ID,
  isValidReportableAccountId
};

export const ENTITY_NAME = 'access-request';
export const PRIVACY_STATE_ENTITY = 'privacy-state';
export const PRIVACY_LEASE_KEY = 'lease:sync';
export const PRIVACY_CHECKPOINT_KEY = 'checkpoint:sync';
export const SWEEP_ACC_KEY = 'sweep:acc';
export const PRIVACY_ACCOUNT_KEY_PREFIX = 'priv:acct:';
export const INDEX_BY_KEY = 'by-key';
export const INDEX_BY_ISSUE = 'by-issue';
export const INDEX_BY_PROJECT = 'by-project';
export const INDEX_BY_REQUESTER = 'by-requester';
export const INDEX_BY_ASSIGNEE = 'by-assignee';
export const ACTION_REF_SECRET_KEY = 'sys:action-ref-key';
export const UNSET_STRING_SENTINEL = 'NONE';

// Operator-locked uniform 90-day hard retention cap from record.createdAt for ALL states
export const HARD_RETENTION_SECONDS = 90 * 24 * 60 * 60; // 7,776,000s
export const HARD_RETENTION_MS = HARD_RETENTION_SECONDS * 1000;
const DEFAULT_LEASE_DURATION_MS = 150_000;
const MAX_QUERY_LIMIT = 100;
const DEFAULT_ISSUE_LIMIT = 50;
const DEFAULT_PROJECT_LIMIT = 20;
const DEFAULT_KEY_SCAN_LIMIT = 100;
const DEFAULT_PRIVACY_INDEX_LIMIT = 50;

const OPTIONAL_STRING_FIELDS = new Set([
  'supersededReason',
  'jiraCommentId',
  'resolvedAt'
]);

const FORBIDDEN_PERSISTED_KEYS = new Set([
  'title',
  'displayTitle',
  'summary',
  'body',
  'note',
  'url',
  'canonicalUrl',
  'sources'
]);

const CONDITION_ERROR_CODES = new Set([
  'CONDITION_NOT_MET',
  'TRANSACTION_CONFLICT',
  'TRANSACTION_CHECK_FAILED',
  'KEY_ALREADY_EXISTS',
  'CONDITIONAL_CHECK_FAILED'
]);

function requireNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function assertValidPersistedAccountId(value, fieldName) {
  const clean = requireNonEmptyString(value, fieldName);
  if (!isValidReportableAccountId(clean)) {
    throw new TypeError(`${fieldName} cannot be "${clean}"`);
  }
  return clean;
}

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null) return NaN;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e11 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? (n > 1e11 ? n : n * 1000) : NaN;
    }
    return Date.parse(trimmed);
  }
  return NaN;
}

export function computeRemainingTtlSeconds(createdAtIso, nowMs = Date.now()) {
  const createdMs = parseTimestampMs(createdAtIso);
  if (!Number.isFinite(createdMs) || !Number.isFinite(nowMs)) return null;
  const remainingMs = createdMs + HARD_RETENTION_MS - nowMs;
  if (remainingMs <= 0) return null;
  return Math.max(1, Math.floor(remainingMs / 1000));
}

export function computeRemainingTtlFromExpiresAt(expiresAtIso, nowMs = Date.now()) {
  const expiresMs = parseTimestampMs(expiresAtIso);
  if (!Number.isFinite(expiresMs) || !Number.isFinite(nowMs)) return null;
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) return null;
  return Math.max(1, Math.min(HARD_RETENTION_SECONDS, Math.floor(remainingMs / 1000)));
}

function buildHardCapTtlOption(createdAtIso, nowMs) {
  const remainingSeconds = computeRemainingTtlSeconds(createdAtIso, nowMs);
  if (remainingSeconds === null) return null;
  return { ttl: { value: remainingSeconds, unit: 'SECONDS' } };
}

function buildFreshTtlOption() {
  return { ttl: { value: HARD_RETENTION_SECONDS, unit: 'SECONDS' } };
}

export function isRecordExpired(entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return true;
  if (entry.expireTime !== undefined && entry.expireTime !== null) {
    const expMs = parseTimestampMs(entry.expireTime);
    if (!Number.isFinite(expMs) || expMs <= nowMs) return true;
  }
  const createdAt = entry.value?.createdAt ?? entry.createdAt;
  if (createdAt !== undefined) {
    return computeRemainingTtlSeconds(createdAt, nowMs) === null;
  }
  return false;
}

function normalizeGetEntry(slotKey, raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  if ('value' in raw && 'key' in raw) {
    if (!raw.value || typeof raw.value !== 'object') return undefined;
    return {
      key: raw.key,
      value: deserializeEntityRecord(raw.value),
      expireTime: raw.expireTime
    };
  }
  return {
    key: slotKey,
    value: deserializeEntityRecord(raw),
    expireTime: undefined
  };
}

function nowParts(nowFn) {
  const raw = nowFn();
  const ms = typeof raw === 'number' ? raw : Date.parse(raw);
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return {
    ms: safeMs,
    iso: typeof raw === 'string' && Number.isFinite(ms) ? raw : new Date(safeMs).toISOString()
  };
}

function clampLimit(limit, fallback) {
  const num = Number.isInteger(limit) ? limit : fallback;
  return Math.max(1, Math.min(MAX_QUERY_LIMIT, num));
}

function toStoredOptionalString(value) {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  return UNSET_STRING_SENTINEL;
}

function fromStoredOptionalString(value) {
  if (typeof value !== 'string' || value === UNSET_STRING_SENTINEL) {
    return '';
  }
  return value;
}

function serializeEntityRecord(record) {
  const out = {};
  for (const [key, val] of Object.entries(record)) {
    if (FORBIDDEN_PERSISTED_KEYS.has(key)) {
      throw new Error(`Forbidden metadata field cannot be stored in KVS: ${key}`);
    }
    if (OPTIONAL_STRING_FIELDS.has(key)) {
      out[key] = toStoredOptionalString(val);
    } else if (typeof val === 'string') {
      out[key] = requireNonEmptyString(val, key);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function deserializeEntityRecord(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  return {
    ...raw,
    supersededReason: fromStoredOptionalString(raw.supersededReason),
    jiraCommentId: fromStoredOptionalString(raw.jiraCommentId),
    resolvedAt: fromStoredOptionalString(raw.resolvedAt)
  };
}

export function buildSlotKey({
  issueId,
  resourceType,
  resourceId,
  targetAssigneeAccountId
}) {
  const parts = [
    requireNonEmptyString(String(issueId ?? ''), 'issueId'),
    requireNonEmptyString(String(resourceType ?? ''), 'resourceType'),
    requireNonEmptyString(String(resourceId ?? ''), 'resourceId'),
    requireNonEmptyString(String(targetAssigneeAccountId ?? ''), 'targetAssigneeAccountId')
  ];
  const digest = crypto.createHash('sha256').update(parts.join('|')).digest('hex');
  return `slot:${digest}`;
}

export function isConditionConflictError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  if (CONDITION_ERROR_CODES.has(code)) return true;

  const status = err.responseDetails?.status ?? err.status;
  if (status === 409 || status === 412) return true;

  const msg = String(err.message || '');
  return /condition|already exists|conflict|check failed|precondition/i.test(msg);
}

export function createKvsStore({
  kvsClient = kvsPkg.kvs,
  FilterClass = kvsPkg.Filter,
  FilterConditionsObj = kvsPkg.FilterConditions,
  WhereConditionsObj = kvsPkg.WhereConditions,
  MetadataFieldEnum = kvsPkg.MetadataField,
  SortEnum = kvsPkg.Sort,
  randomUuid = () => crypto.randomUUID(),
  randomBytesFn = (size) => crypto.randomBytes(size),
  nowFn = () => new Date().toISOString()
} = {}) {
  function createExpireMetaOptions() {
    return MetadataFieldEnum?.EXPIRE_TIME
      ? { metadataFields: [MetadataFieldEnum.EXPIRE_TIME] }
      : undefined;
  }

  async function getRequestEntryBySlot(slotKey) {
    requireNonEmptyString(slotKey, 'slotKey');
    const expireMetaOptions = createExpireMetaOptions();
    const raw = expireMetaOptions
      ? await kvsClient.entity(ENTITY_NAME).get(slotKey, expireMetaOptions)
      : await kvsClient.entity(ENTITY_NAME).get(slotKey);
    return normalizeGetEntry(slotKey, raw);
  }

  async function getRequestBySlot(slotKey) {
    const entry = await getRequestEntryBySlot(slotKey);
    if (!entry) return undefined;
    if (isRecordExpired(entry, nowParts(nowFn).ms)) return undefined;
    return entry.value;
  }

  function applyOptionalLeaseCheck(tx, leaseRunId) {
    if (leaseRunId === undefined || leaseRunId === null) return tx;
    const cleanRunId = requireNonEmptyString(String(leaseRunId), 'leaseRunId');
    return tx.check(PRIVACY_LEASE_KEY, {
      entityName: PRIVACY_STATE_ENTITY,
      conditions: new FilterClass().and('runId', FilterConditionsObj.equalTo(cleanRunId))
    });
  }

  async function isLeaseOwnedBy(leaseRunId) {
    const cur = await kvsClient.entity(PRIVACY_STATE_ENTITY).get(PRIVACY_LEASE_KEY);
    return Boolean(cur && cur.runId === leaseRunId);
  }

  function applyOptionalErasureEpochCheck(tx, expectedErasureEpoch) {
    if (expectedErasureEpoch === undefined) return tx;
    const conditions =
      expectedErasureEpoch === null
        ? new FilterClass().and('erasureEpoch', FilterConditionsObj.notExists())
        : new FilterClass().and('erasureEpoch', FilterConditionsObj.equalTo(expectedErasureEpoch));
    return tx.check(PRIVACY_CHECKPOINT_KEY, {
      entityName: PRIVACY_STATE_ENTITY,
      conditions
    });
  }

  async function createRequestIfAbsentOrReopen({
    issueId,
    projectId,
    resourceType,
    resourceId,
    targetAssigneeAccountId,
    requesterAccountId,
    postComment,
    expectedErasureEpoch
  }) {
    const cleanIssueId = requireNonEmptyString(String(issueId ?? ''), 'issueId');
    const cleanProjectId = requireNonEmptyString(String(projectId ?? ''), 'projectId');
    const cleanResourceType = requireNonEmptyString(String(resourceType ?? ''), 'resourceType');
    const cleanResourceId = requireNonEmptyString(String(resourceId ?? ''), 'resourceId');
    const cleanAssignee = assertValidPersistedAccountId(
      String(targetAssigneeAccountId ?? ''),
      'targetAssigneeAccountId'
    );
    const cleanRequester = assertValidPersistedAccountId(
      String(requesterAccountId ?? ''),
      'requesterAccountId'
    );

    const slotKey = buildSlotKey({
      issueId: cleanIssueId,
      resourceType: cleanResourceType,
      resourceId: cleanResourceId,
      targetAssigneeAccountId: cleanAssignee
    });

    const { ms: nowMs, iso: now } = nowParts(nowFn);
    const prevEntry = await getRequestEntryBySlot(slotKey);
    const prev = prevEntry?.value;
    const prevExpired = prevEntry ? isRecordExpired(prevEntry, nowMs) : false;

    if (prev && !prevExpired && prev.status === 'OPEN') {
      return { created: false, duplicate: true, slotKey, record: prev };
    }

    const record = {
      requestId: randomUuid(),
      issueId: cleanIssueId,
      projectId: cleanProjectId,
      resourceType: cleanResourceType,
      resourceId: cleanResourceId,
      targetAssigneeAccountId: cleanAssignee,
      requesterAccountId: cleanRequester,
      status: 'OPEN',
      supersededReason: '',
      version: prev ? prev.version + 1 : 1,
      commentState: postComment ? 'PENDING_POST' : 'NOT_REQUESTED',
      jiraCommentId: '',
      createdAt: now,
      updatedAt: now,
      resolvedAt: ''
    };
    const storedRecord = serializeEntityRecord(record);

    // Expired-but-unswept slots MUST reopen via version + requestId CAS (NOT notExists())
    // because Forge's async TTL sweep can leave expired keys physically present up to 48h.
    let conditions;
    if (prev) {
      conditions = new FilterClass()
        .and('version', FilterConditionsObj.equalTo(prev.version))
        .and('requestId', FilterConditionsObj.equalTo(prev.requestId));
      if (!prevExpired) {
        conditions.and('status', FilterConditionsObj.equalTo(prev.status));
      }
    } else {
      conditions = new FilterClass().and('version', FilterConditionsObj.notExists());
    }

    try {
      const tx = applyOptionalErasureEpochCheck(kvsClient.transact(), expectedErasureEpoch);
      await tx
        .set(slotKey, storedRecord, { entityName: ENTITY_NAME, conditions }, buildFreshTtlOption())
        .execute();
      return { created: true, duplicate: false, slotKey, record };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      const winner = await getRequestBySlot(slotKey);
      if (winner && winner.status === 'OPEN') {
        return { created: false, duplicate: true, slotKey, record: winner };
      }
      return {
        created: false,
        duplicate: false,
        conflict: true,
        slotKey,
        record: winner || null
      };
    }
  }

  async function transitionRequestStatus({
    slotKey,
    expectedVersion,
    expectedStatus = 'OPEN',
    expectedRequestId,
    nextStatus,
    supersededReason = '',
    resolvedAt = ''
  }) {
    requireNonEmptyString(slotKey, 'slotKey');
    requireNonEmptyString(nextStatus, 'nextStatus');

    const { ms: nowMs, iso: now } = nowParts(nowFn);
    const prevEntry = await getRequestEntryBySlot(slotKey);
    if (!prevEntry) {
      return { transitioned: false, notFound: true, expired: false, conflict: false, record: null };
    }
    const prev = prevEntry.value;
    if (isRecordExpired(prevEntry, nowMs)) {
      return { transitioned: false, notFound: false, expired: true, conflict: false, record: null };
    }
    if (
      prev.version !== expectedVersion ||
      prev.status !== expectedStatus ||
      (expectedRequestId && prev.requestId !== expectedRequestId)
    ) {
      return { transitioned: false, notFound: false, expired: false, conflict: true, record: prev };
    }

    const ttlOpt = buildHardCapTtlOption(prev.createdAt, nowMs);
    if (!ttlOpt) {
      return { transitioned: false, notFound: false, expired: true, conflict: false, record: null };
    }

    const nextRecord = {
      ...prev,
      status: nextStatus,
      supersededReason: String(supersededReason || ''),
      resolvedAt:
        nextStatus === 'REVERIFIED_RESOLVED' ? resolvedAt || now : prev.resolvedAt || '',
      version: prev.version + 1,
      updatedAt: now
    };
    const storedRecord = serializeEntityRecord(nextRecord);

    const conditions = new FilterClass()
      .and('version', FilterConditionsObj.equalTo(expectedVersion))
      .and('status', FilterConditionsObj.equalTo(expectedStatus));
    if (expectedRequestId) {
      conditions.and('requestId', FilterConditionsObj.equalTo(expectedRequestId));
    }

    try {
      await kvsClient
        .transact()
        .set(slotKey, storedRecord, { entityName: ENTITY_NAME, conditions }, ttlOpt)
        .execute();
      return {
        transitioned: true,
        notFound: false,
        expired: false,
        conflict: false,
        record: nextRecord
      };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      const latest = await getRequestBySlot(slotKey);
      return {
        transitioned: false,
        notFound: !latest,
        expired: false,
        conflict: true,
        record: latest || null
      };
    }
  }

  async function updateRequestCommentState({
    slotKey,
    expectedVersion,
    expectedRequestId,
    commentState,
    jiraCommentId = ''
  }) {
    requireNonEmptyString(slotKey, 'slotKey');
    requireNonEmptyString(commentState, 'commentState');

    const { ms: nowMs, iso: now } = nowParts(nowFn);
    const prevEntry = await getRequestEntryBySlot(slotKey);
    if (!prevEntry) {
      return { updated: false, notFound: true, expired: false, conflict: false, record: null };
    }
    const prev = prevEntry.value;
    if (isRecordExpired(prevEntry, nowMs)) {
      return { updated: false, notFound: false, expired: true, conflict: false, record: null };
    }
    if (
      prev.version !== expectedVersion ||
      (expectedRequestId && prev.requestId !== expectedRequestId)
    ) {
      return { updated: false, notFound: false, expired: false, conflict: true, record: prev };
    }

    const ttlOpt = buildHardCapTtlOption(prev.createdAt, nowMs);
    if (!ttlOpt) {
      return { updated: false, notFound: false, expired: true, conflict: false, record: null };
    }

    const nextRecord = {
      ...prev,
      commentState,
      jiraCommentId: String(jiraCommentId || ''),
      version: prev.version + 1,
      updatedAt: now
    };
    const storedRecord = serializeEntityRecord(nextRecord);

    const conditions = new FilterClass().and(
      'version',
      FilterConditionsObj.equalTo(expectedVersion)
    );
    if (expectedRequestId) {
      conditions.and('requestId', FilterConditionsObj.equalTo(expectedRequestId));
    }

    try {
      await kvsClient
        .transact()
        .set(slotKey, storedRecord, { entityName: ENTITY_NAME, conditions }, ttlOpt)
        .execute();
      return {
        updated: true,
        notFound: false,
        expired: false,
        conflict: false,
        record: nextRecord
      };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      const latest = await getRequestBySlot(slotKey);
      return {
        updated: false,
        notFound: !latest,
        expired: false,
        conflict: true,
        record: latest || null
      };
    }
  }

  async function migrateRequestProject({
    slotKey,
    expectedVersion,
    expectedRequestId,
    expectedProjectId,
    newProjectId
  }) {
    requireNonEmptyString(slotKey, 'slotKey');
    const cleanNewProjectId = requireNonEmptyString(String(newProjectId ?? ''), 'newProjectId');

    const { ms: nowMs, iso: now } = nowParts(nowFn);
    const prevEntry = await getRequestEntryBySlot(slotKey);
    if (!prevEntry) {
      return {
        migrated: false,
        notFound: true,
        expired: false,
        conflict: false,
        unchanged: false,
        record: null
      };
    }
    const prev = prevEntry.value;
    if (isRecordExpired(prevEntry, nowMs)) {
      return {
        migrated: false,
        notFound: false,
        expired: true,
        conflict: false,
        unchanged: false,
        record: null
      };
    }
    if (
      prev.version !== expectedVersion ||
      (expectedRequestId && prev.requestId !== expectedRequestId) ||
      (expectedProjectId && prev.projectId !== expectedProjectId)
    ) {
      return {
        migrated: false,
        notFound: false,
        expired: false,
        conflict: true,
        unchanged: false,
        record: prev
      };
    }
    if (prev.projectId === cleanNewProjectId) {
      return {
        migrated: false,
        notFound: false,
        expired: false,
        conflict: false,
        unchanged: true,
        record: prev
      };
    }

    const ttlOpt = buildHardCapTtlOption(prev.createdAt, nowMs);
    if (!ttlOpt) {
      return {
        migrated: false,
        notFound: false,
        expired: true,
        conflict: false,
        unchanged: false,
        record: null
      };
    }

    const nextRecord = {
      ...prev,
      projectId: cleanNewProjectId,
      version: prev.version + 1,
      updatedAt: now
    };
    const storedRecord = serializeEntityRecord(nextRecord);

    const conditions = new FilterClass().and(
      'version',
      FilterConditionsObj.equalTo(expectedVersion)
    );
    if (expectedRequestId) {
      conditions.and('requestId', FilterConditionsObj.equalTo(expectedRequestId));
    }
    if (expectedProjectId) {
      conditions.and('projectId', FilterConditionsObj.equalTo(expectedProjectId));
    }

    try {
      await kvsClient
        .transact()
        .set(slotKey, storedRecord, { entityName: ENTITY_NAME, conditions }, ttlOpt)
        .execute();
      return {
        migrated: true,
        notFound: false,
        expired: false,
        conflict: false,
        unchanged: false,
        record: nextRecord
      };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      const latest = await getRequestBySlot(slotKey);
      return {
        migrated: false,
        notFound: !latest,
        expired: false,
        conflict: true,
        unchanged: false,
        record: latest || null
      };
    }
  }

  async function scrubErasedRequester({
    slotKey,
    expectedVersion,
    expectedRequestId,
    leaseRunId
  }) {
    requireNonEmptyString(slotKey, 'slotKey');
    const { ms: nowMs, iso: now } = nowParts(nowFn);
    const prevEntry = await getRequestEntryBySlot(slotKey);
    if (!prevEntry) {
      return {
        scrubbed: false,
        notFound: true,
        expired: false,
        conflict: false,
        leaseLost: false,
        alreadyScrubbed: false,
        record: null
      };
    }
    const prev = prevEntry.value;
    if (isRecordExpired(prevEntry, nowMs)) {
      return {
        scrubbed: false,
        notFound: false,
        expired: true,
        conflict: false,
        leaseLost: false,
        alreadyScrubbed: false,
        record: null
      };
    }
    if (
      prev.version !== expectedVersion ||
      (expectedRequestId && prev.requestId !== expectedRequestId) ||
      prev.status !== 'OPEN'
    ) {
      return {
        scrubbed: false,
        notFound: false,
        expired: false,
        conflict: true,
        leaseLost: false,
        alreadyScrubbed: false,
        record: prev
      };
    }
    if (prev.requesterAccountId === ERASED_REQUESTER_SENTINEL) {
      return {
        scrubbed: false,
        notFound: false,
        expired: false,
        conflict: false,
        leaseLost: false,
        alreadyScrubbed: true,
        record: prev
      };
    }

    const ttlOpt = buildHardCapTtlOption(prev.createdAt, nowMs);
    if (!ttlOpt) {
      return {
        scrubbed: false,
        notFound: false,
        expired: true,
        conflict: false,
        leaseLost: false,
        alreadyScrubbed: false,
        record: null
      };
    }

    const nextRecord = {
      ...prev,
      requesterAccountId: ERASED_REQUESTER_SENTINEL,
      version: prev.version + 1,
      updatedAt: now
    };
    const storedRecord = serializeEntityRecord(nextRecord);

    const conditions = new FilterClass()
      .and('version', FilterConditionsObj.equalTo(expectedVersion))
      .and('status', FilterConditionsObj.equalTo('OPEN'));
    if (expectedRequestId) {
      conditions.and('requestId', FilterConditionsObj.equalTo(expectedRequestId));
    }

    try {
      const tx = applyOptionalLeaseCheck(kvsClient.transact(), leaseRunId);
      await tx
        .set(slotKey, storedRecord, { entityName: ENTITY_NAME, conditions }, ttlOpt)
        .execute();
      return {
        scrubbed: true,
        notFound: false,
        expired: false,
        conflict: false,
        leaseLost: false,
        alreadyScrubbed: false,
        record: nextRecord
      };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      if (leaseRunId !== undefined && leaseRunId !== null && !(await isLeaseOwnedBy(leaseRunId))) {
        return {
          scrubbed: false,
          notFound: false,
          expired: false,
          conflict: true,
          leaseLost: true,
          alreadyScrubbed: false,
          record: null
        };
      }
      const latest = await getRequestBySlot(slotKey);
      return {
        scrubbed: false,
        notFound: !latest,
        expired: false,
        conflict: true,
        leaseLost: false,
        alreadyScrubbed: false,
        record: latest || null
      };
    }
  }

  async function backfillRequestTtl({
    slotKey,
    expectedVersion,
    expectedRequestId,
    leaseRunId
  }) {
    requireNonEmptyString(slotKey, 'slotKey');
    const { ms: nowMs } = nowParts(nowFn);
    const prevEntry = await getRequestEntryBySlot(slotKey);
    if (!prevEntry) {
      return { action: 'NOT_FOUND', leaseLost: false, record: null };
    }
    const prev = prevEntry.value;
    if (
      prev.version !== expectedVersion ||
      (expectedRequestId && prev.requestId !== expectedRequestId)
    ) {
      return { action: 'CONFLICT', leaseLost: false, record: prev };
    }

    const expired = isRecordExpired(prevEntry, nowMs);
    if (prevEntry.expireTime !== undefined && prevEntry.expireTime !== null && !expired) {
      return { action: 'ALREADY_HAS_TTL', leaseLost: false, record: prev };
    }

    const ttlOpt = expired ? null : buildHardCapTtlOption(prev.createdAt, nowMs);
    if (!ttlOpt) {
      const del = await deleteRequestRecord({
        slotKey,
        expectedVersion: prev.version,
        expectedRequestId: prev.requestId,
        leaseRunId
      });
      if (del.leaseLost) {
        return { action: 'LEASE_LOST', leaseLost: true, record: null };
      }
      return del.deleted
        ? { action: 'DELETED_EXPIRED', leaseLost: false, record: null }
        : { action: 'CONFLICT', leaseLost: false, record: prev };
    }

    // Preserve prev.updatedAt so legacy TTL backfill never perturbs index sort order.
    const nextRecord = {
      ...prev,
      version: prev.version + 1
    };
    const storedRecord = serializeEntityRecord(nextRecord);
    const conditions = new FilterClass().and(
      'version',
      FilterConditionsObj.equalTo(expectedVersion)
    );
    if (expectedRequestId) {
      conditions.and('requestId', FilterConditionsObj.equalTo(expectedRequestId));
    }

    try {
      const tx = applyOptionalLeaseCheck(kvsClient.transact(), leaseRunId);
      await tx
        .set(slotKey, storedRecord, { entityName: ENTITY_NAME, conditions }, ttlOpt)
        .execute();
      return {
        action: 'BACKFILLED',
        leaseLost: false,
        ttlSeconds: ttlOpt.ttl.value,
        record: nextRecord
      };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      if (leaseRunId !== undefined && leaseRunId !== null && !(await isLeaseOwnedBy(leaseRunId))) {
        return { action: 'LEASE_LOST', leaseLost: true, record: null };
      }
      return { action: 'CONFLICT', leaseLost: false, record: null };
    }
  }

  async function deleteRequestRecord({
    slotKey,
    expectedVersion,
    expectedRequestId,
    expectedProjectId,
    leaseRunId
  }) {
    requireNonEmptyString(slotKey, 'slotKey');
    const conditions = new FilterClass().and(
      'version',
      FilterConditionsObj.equalTo(expectedVersion)
    );
    if (expectedRequestId) {
      conditions.and('requestId', FilterConditionsObj.equalTo(expectedRequestId));
    }
    if (expectedProjectId) {
      conditions.and('projectId', FilterConditionsObj.equalTo(expectedProjectId));
    }

    try {
      const tx = applyOptionalLeaseCheck(kvsClient.transact(), leaseRunId);
      await tx.delete(slotKey, { entityName: ENTITY_NAME, conditions }).execute();
      return { deleted: true, conflict: false, leaseLost: false };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      if (leaseRunId !== undefined && leaseRunId !== null && !(await isLeaseOwnedBy(leaseRunId))) {
        return { deleted: false, conflict: true, leaseLost: true };
      }
      return { deleted: false, conflict: true, leaseLost: false };
    }
  }

  function mapQueryResults(res, { includeExpired = false } = {}) {
    const nowMs = nowParts(nowFn).ms;
    const rawItems = (res?.results || []).map((entry) => {
      const value = deserializeEntityRecord(entry.value);
      const expired = isRecordExpired({ value, expireTime: entry.expireTime }, nowMs);
      return {
        ...entry,
        value,
        isExpired: expired
      };
    });
    const items = includeExpired ? rawItems : rawItems.filter((item) => !item.isExpired);
    return {
      items,
      nextCursor: res?.nextCursor || null,
      hasMore: Boolean(res?.nextCursor)
    };
  }

  async function queryByIssue({ issueId, limit = DEFAULT_ISSUE_LIMIT, cursor } = {}) {
    const cleanIssueId = requireNonEmptyString(String(issueId ?? ''), 'issueId');
    let q = kvsClient
      .entity(ENTITY_NAME)
      .query(createExpireMetaOptions())
      .index(INDEX_BY_ISSUE, { partition: [cleanIssueId] })
      .sort(SortEnum.DESC)
      .limit(clampLimit(limit, DEFAULT_ISSUE_LIMIT));
    if (cursor) q = q.cursor(cursor);

    const res = await q.getMany();
    return mapQueryResults(res, { includeExpired: false });
  }

  async function queryByProjectPaginated({
    projectId,
    limit = DEFAULT_PROJECT_LIMIT,
    cursor
  } = {}) {
    const cleanProjectId = requireNonEmptyString(String(projectId ?? ''), 'projectId');
    let q = kvsClient
      .entity(ENTITY_NAME)
      .query(createExpireMetaOptions())
      .index(INDEX_BY_PROJECT, { partition: [cleanProjectId] })
      .sort(SortEnum.DESC)
      .limit(clampLimit(limit, DEFAULT_PROJECT_LIMIT));
    if (cursor) q = q.cursor(cursor);

    const res = await q.getMany();
    return mapQueryResults(res, { includeExpired: false });
  }

  async function queryByKeyPaginated({
    prefix = 'slot:',
    limit = DEFAULT_KEY_SCAN_LIMIT,
    cursor,
    includeExpired = false
  } = {}) {
    const cleanPrefix = requireNonEmptyString(String(prefix ?? ''), 'prefix');
    let q = kvsClient
      .entity(ENTITY_NAME)
      .query(createExpireMetaOptions())
      .index(INDEX_BY_KEY)
      .where(WhereConditionsObj.beginsWith(cleanPrefix))
      .sort(SortEnum.ASC)
      .limit(clampLimit(limit, DEFAULT_KEY_SCAN_LIMIT));
    if (cursor) q = q.cursor(cursor);

    const res = await q.getMany();
    return mapQueryResults(res, { includeExpired });
  }

  async function queryByRequester({
    accountId,
    limit = DEFAULT_PRIVACY_INDEX_LIMIT,
    cursor,
    includeExpired = false
  } = {}) {
    const cleanAccountId = requireNonEmptyString(String(accountId ?? ''), 'accountId');
    let q = kvsClient
      .entity(ENTITY_NAME)
      .query(createExpireMetaOptions())
      .index(INDEX_BY_REQUESTER, { partition: [cleanAccountId] })
      .sort(SortEnum.DESC)
      .limit(clampLimit(limit, DEFAULT_PRIVACY_INDEX_LIMIT));
    if (cursor) q = q.cursor(cursor);

    const res = await q.getMany();
    return mapQueryResults(res, { includeExpired });
  }

  async function queryByAssignee({
    accountId,
    limit = DEFAULT_PRIVACY_INDEX_LIMIT,
    cursor,
    includeExpired = false
  } = {}) {
    const cleanAccountId = requireNonEmptyString(String(accountId ?? ''), 'accountId');
    let q = kvsClient
      .entity(ENTITY_NAME)
      .query(createExpireMetaOptions())
      .index(INDEX_BY_ASSIGNEE, { partition: [cleanAccountId] })
      .sort(SortEnum.DESC)
      .limit(clampLimit(limit, DEFAULT_PRIVACY_INDEX_LIMIT));
    if (cursor) q = q.cursor(cursor);

    const res = await q.getMany();
    return mapQueryResults(res, { includeExpired });
  }

  async function acquirePrivacyLease({
    runId,
    leaseDurationMs = DEFAULT_LEASE_DURATION_MS
  } = {}) {
    const cleanRunId = requireNonEmptyString(String(runId ?? ''), 'runId');
    if (!Number.isFinite(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new TypeError('leaseDurationMs must be a positive finite number');
    }

    const { ms: nowMs } = nowParts(nowFn);
    const prev = await kvsClient.entity(PRIVACY_STATE_ENTITY).get(PRIVACY_LEASE_KEY);
    if (prev) {
      const prevExpMs = parseTimestampMs(prev.expiresAt);
      if (Number.isFinite(prevExpMs) && prevExpMs > nowMs) {
        return {
          acquired: false,
          reason: 'LOCKED',
          currentExpiresAt: prev.expiresAt
        };
      }
    }

    const expiresAt = new Date(nowMs + leaseDurationMs).toISOString();
    const nextLease = {
      recordType: 'LEASE',
      runId: cleanRunId,
      expiresAt,
      erasureEpoch: 0,
      version: prev ? prev.version + 1 : 1,
      payloadJson: '{}'
    };

    const conditions = prev
      ? new FilterClass()
          .and('runId', FilterConditionsObj.equalTo(prev.runId))
          .and('expiresAt', FilterConditionsObj.equalTo(prev.expiresAt))
      : new FilterClass().and('runId', FilterConditionsObj.notExists());

    try {
      await kvsClient
        .transact()
        .set(PRIVACY_LEASE_KEY, nextLease, {
          entityName: PRIVACY_STATE_ENTITY,
          conditions
        })
        .execute();
      return { acquired: true, reason: null, runId: cleanRunId, expiresAt };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      return { acquired: false, reason: 'CONFLICT' };
    }
  }

  async function releasePrivacyLease({ runId } = {}) {
    const cleanRunId = requireNonEmptyString(String(runId ?? ''), 'runId');
    try {
      await kvsClient
        .transact()
        .delete(PRIVACY_LEASE_KEY, {
          entityName: PRIVACY_STATE_ENTITY,
          conditions: new FilterClass().and('runId', FilterConditionsObj.equalTo(cleanRunId))
        })
        .execute();
      return { released: true, conflict: false };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      return { released: false, conflict: true };
    }
  }

  function parseCheckpointRow(raw) {
    if (!raw || typeof raw !== 'object') {
      return { exists: false, corrupt: false, version: 0, erasureEpoch: 0, payload: null };
    }
    let payload = null;
    let corrupt = false;
    try {
      const parsed = JSON.parse(raw.payloadJson || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        corrupt = true;
      } else {
        payload = parsed;
      }
    } catch {
      corrupt = true;
    }
    return {
      exists: true,
      corrupt,
      version: Number.isInteger(raw.version) ? raw.version : 0,
      erasureEpoch: Number.isInteger(raw.erasureEpoch) ? raw.erasureEpoch : 0,
      payload: corrupt ? null : payload
    };
  }

  async function getPrivacyCheckpoint() {
    const raw = await kvsClient.entity(PRIVACY_STATE_ENTITY).get(PRIVACY_CHECKPOINT_KEY);
    return parseCheckpointRow(raw);
  }

  async function getPrivacyEpochState() {
    const cp = await getPrivacyCheckpoint();
    if (cp.corrupt) {
      throw new Error('Privacy checkpoint state is corrupt');
    }
    const pendingErasures = Array.isArray(cp.payload?.pendingErasures)
      ? cp.payload.pendingErasures.filter((id) => typeof id === 'string' && id.trim())
      : [];
    return {
      exists: cp.exists,
      erasureEpoch: cp.exists ? cp.erasureEpoch : null,
      pendingErasures
    };
  }

  function buildPrivacyAccountKeyLocal(accountId) {
    const clean = requireNonEmptyString(String(accountId ?? ''), 'accountId');
    return `${PRIVACY_ACCOUNT_KEY_PREFIX}${clean}`;
  }

  async function getPlainPrivacyKey(key) {
    requireNonEmptyString(key, 'key');
    return kvsClient.get(key);
  }

  async function getPlainPrivacyEntry(key) {
    requireNonEmptyString(key, 'key');
    const expireMetaOptions = createExpireMetaOptions();
    const raw = expireMetaOptions
      ? await kvsClient.get(key, expireMetaOptions)
      : await kvsClient.get(key);
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === 'object' && 'value' in raw && 'key' in raw) {
      if (raw.value === undefined || raw.value === null) return undefined;
      return {
        key: raw.key,
        value: raw.value,
        expireTime: raw.expireTime
      };
    }
    return {
      key,
      value: raw,
      expireTime: undefined
    };
  }

  async function queryPrivacyAccountKeysPaginated({ limit = 20, cursor } = {}) {
    if (typeof kvsClient.query !== 'function' || typeof WhereConditionsObj?.beginsWith !== 'function') {
      return { items: [], nextCursor: null, hasMore: false, supported: false };
    }
    // Forge KVS basic key-value list queries enforce a maximum limit of 20 per page
    const safeLimit = Math.max(1, Math.min(20, Number.isInteger(limit) ? limit : 20));
    let q = kvsClient
      .query(createExpireMetaOptions())
      .where('key', WhereConditionsObj.beginsWith(PRIVACY_ACCOUNT_KEY_PREFIX))
      .limit(safeLimit);
    if (cursor) q = q.cursor(cursor);

    const res = await q.getMany();
    const items = [];
    for (const entry of res?.results || []) {
      if (!entry || typeof entry.key !== 'string' || !entry.key.startsWith(PRIVACY_ACCOUNT_KEY_PREFIX)) {
        continue;
      }
      const accountId = entry.key.slice(PRIVACY_ACCOUNT_KEY_PREFIX.length);
      if (!accountId) continue;
      items.push({
        key: entry.key,
        accountId,
        value: entry.value,
        expireTime: entry.expireTime
      });
    }
    return {
      items,
      nextCursor: res?.nextCursor || null,
      hasMore: Boolean(res?.nextCursor),
      supported: true
    };
  }

  async function setPlainPrivacyKeyFenced({ runId, key, value, ttlSeconds }) {
    const cleanRunId = requireNonEmptyString(String(runId ?? ''), 'runId');
    const cleanKey = requireNonEmptyString(String(key ?? ''), 'key');
    const options =
      Number.isFinite(ttlSeconds) && ttlSeconds > 0
        ? { ttl: { value: Math.max(1, Math.floor(ttlSeconds)), unit: 'SECONDS' } }
        : undefined;
    try {
      await kvsClient
        .transact()
        .check(PRIVACY_LEASE_KEY, {
          entityName: PRIVACY_STATE_ENTITY,
          conditions: new FilterClass().and('runId', FilterConditionsObj.equalTo(cleanRunId))
        })
        .set(cleanKey, value, undefined, options)
        .execute();
      return { saved: true, leaseLost: false };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      return { saved: false, leaseLost: true };
    }
  }

  async function deletePlainPrivacyKeyFenced({ runId, key }) {
    const cleanRunId = requireNonEmptyString(String(runId ?? ''), 'runId');
    const cleanKey = requireNonEmptyString(String(key ?? ''), 'key');
    try {
      await kvsClient
        .transact()
        .check(PRIVACY_LEASE_KEY, {
          entityName: PRIVACY_STATE_ENTITY,
          conditions: new FilterClass().and('runId', FilterConditionsObj.equalTo(cleanRunId))
        })
        .delete(cleanKey)
        .execute();
      return { deleted: true, leaseLost: false };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      return { deleted: false, leaseLost: true };
    }
  }

  async function getSweepAccumulator() {
    return getPlainPrivacyKey(SWEEP_ACC_KEY);
  }

  async function saveSweepAccumulatorFenced({ runId, data, ttlSeconds = 7 * 86_400 }) {
    return setPlainPrivacyKeyFenced({ runId, key: SWEEP_ACC_KEY, value: data, ttlSeconds });
  }

  async function deleteSweepAccumulatorFenced({ runId }) {
    return deletePlainPrivacyKeyFenced({ runId, key: SWEEP_ACC_KEY });
  }

  async function getPrivacyAccountState(accountId) {
    return getPlainPrivacyKey(buildPrivacyAccountKeyLocal(accountId));
  }

  async function getPrivacyAccountEntry(accountId) {
    return getPlainPrivacyEntry(buildPrivacyAccountKeyLocal(accountId));
  }

  async function getPrivacyAccountEntriesBatch(accountIds, { concurrency = 8 } = {}) {
    const uniqueIds = [];
    const seen = new Set();
    for (const rawId of Array.isArray(accountIds) ? accountIds : []) {
      if (typeof rawId !== 'string' || !rawId.trim()) continue;
      const clean = rawId.trim();
      if (!seen.has(clean)) {
        seen.add(clean);
        uniqueIds.push(clean);
      }
    }
    const results = new Map();
    if (uniqueIds.length === 0) {
      return results;
    }

    const fallbackIds = [];
    // Use Forge KVS SDK batchGet (chunks <= 25) when supported by the client
    if (typeof kvsClient.batchGet === 'function') {
      const BATCH_GET_LIMIT = 25;
      for (let i = 0; i < uniqueIds.length; i += BATCH_GET_LIMIT) {
        const slice = uniqueIds.slice(i, i + BATCH_GET_LIMIT);
        const keyToId = new Map(slice.map((id) => [buildPrivacyAccountKeyLocal(id), id]));
        const items = slice.map((id) => ({ key: buildPrivacyAccountKeyLocal(id) }));
        try {
          const res = await kvsClient.batchGet(items);
          const resolvedInSlice = new Set();
          for (const entry of res?.successfulKeys || []) {
            if (!entry || typeof entry.key !== 'string') continue;
            const id = keyToId.get(entry.key);
            if (!id) continue;
            resolvedInSlice.add(id);
            if (entry.value !== undefined && entry.value !== null) {
              results.set(id, {
                key: entry.key,
                value: entry.value,
                expireTime: entry.expireTime ?? entry.value?.expiresAt
              });
            } else {
              results.set(id, undefined);
            }
          }
          const failedSet = new Set();
          for (const fail of res?.failedKeys || []) {
            const id = fail?.key ? keyToId.get(fail.key) : null;
            if (id) {
              failedSet.add(id);
              fallbackIds.push(id);
            }
          }
          for (const id of slice) {
            if (!resolvedInSlice.has(id) && !failedSet.has(id)) {
              results.set(id, undefined);
            }
          }
        } catch {
          fallbackIds.push(...slice);
        }
      }
    } else {
      fallbackIds.push(...uniqueIds);
    }

    // Bounded-concurrency fallback when batchGet is unavailable or returned failedKeys
    if (fallbackIds.length > 0) {
      const workerLimit = Math.max(1, Math.min(concurrency, fallbackIds.length));
      let cursorIdx = 0;
      const runWorker = async () => {
        while (cursorIdx < fallbackIds.length) {
          const cur = cursorIdx;
          cursorIdx += 1;
          const id = fallbackIds[cur];
          const entry = await getPrivacyAccountEntry(id);
          results.set(id, entry);
        }
      };
      await Promise.all(Array.from({ length: workerLimit }, () => runWorker()));
    }

    return results;
  }

  async function savePrivacyAccountStateFenced({
    runId,
    accountId,
    state,
    ttlSeconds = HARD_RETENTION_SECONDS
  }) {
    return setPlainPrivacyKeyFenced({
      runId,
      key: buildPrivacyAccountKeyLocal(accountId),
      value: state,
      ttlSeconds
    });
  }

  async function deletePrivacyAccountStateFenced({ runId, accountId }) {
    return deletePlainPrivacyKeyFenced({
      runId,
      key: buildPrivacyAccountKeyLocal(accountId)
    });
  }

  async function savePrivacyCheckpointFenced({
    runId,
    expectedVersion,
    expectedErasureEpoch,
    erasureEpoch,
    payload = {}
  } = {}) {
    const cleanRunId = requireNonEmptyString(String(runId ?? ''), 'runId');
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      throw new TypeError('expectedVersion must be a non-negative integer');
    }
    if (!Number.isSafeInteger(erasureEpoch) || erasureEpoch < 0) {
      throw new TypeError('erasureEpoch must be a non-negative integer');
    }

    const nextVersion = expectedVersion + 1;
    const payloadJson = JSON.stringify(payload && typeof payload === 'object' ? payload : {});
    const row = {
      recordType: 'CHECKPOINT',
      runId: UNSET_STRING_SENTINEL,
      expiresAt: UNSET_STRING_SENTINEL,
      erasureEpoch,
      version: nextVersion,
      payloadJson
    };

    const cpConditions =
      expectedVersion === 0
        ? new FilterClass().and('version', FilterConditionsObj.notExists())
        : new FilterClass().and('version', FilterConditionsObj.equalTo(expectedVersion));
    if (expectedVersion > 0 && Number.isSafeInteger(expectedErasureEpoch)) {
      cpConditions.and('erasureEpoch', FilterConditionsObj.equalTo(expectedErasureEpoch));
    }

    try {
      await kvsClient
        .transact()
        .check(PRIVACY_LEASE_KEY, {
          entityName: PRIVACY_STATE_ENTITY,
          conditions: new FilterClass().and('runId', FilterConditionsObj.equalTo(cleanRunId))
        })
        .set(PRIVACY_CHECKPOINT_KEY, row, {
          entityName: PRIVACY_STATE_ENTITY,
          conditions: cpConditions
        })
        .execute();
      return { saved: true, conflict: false, version: nextVersion, erasureEpoch };
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      return { saved: false, conflict: true, version: null, erasureEpoch: null };
    }
  }

  async function getOrCreateActionRefSecret() {
    const existing = await kvsClient.getSecret(ACTION_REF_SECRET_KEY);
    if (typeof existing === 'string' && existing.length >= 32) {
      return existing;
    }

    const generated = randomBytesFn(32).toString('hex');
    try {
      await kvsClient.setSecret(ACTION_REF_SECRET_KEY, generated, {
        keyPolicy: 'FAIL_IF_EXISTS'
      });
      return generated;
    } catch (err) {
      if (!isConditionConflictError(err)) {
        throw err;
      }
      const winner = await kvsClient.getSecret(ACTION_REF_SECRET_KEY);
      if (typeof winner === 'string' && winner.length >= 32) {
        return winner;
      }
      throw err;
    }
  }

  return {
    getRequestBySlot,
    getRequestEntryBySlot,
    createRequestIfAbsentOrReopen,
    transitionRequestStatus,
    updateRequestCommentState,
    migrateRequestProject,
    scrubErasedRequester,
    backfillRequestTtl,
    deleteRequestRecord,
    queryByIssue,
    queryByProjectPaginated,
    queryByKeyPaginated,
    queryByRequester,
    queryByAssignee,
    acquirePrivacyLease,
    releasePrivacyLease,
    getPrivacyCheckpoint,
    getPrivacyEpochState,
    savePrivacyCheckpointFenced,
    getSweepAccumulator,
    saveSweepAccumulatorFenced,
    deleteSweepAccumulatorFenced,
    getPrivacyAccountState,
    getPrivacyAccountEntry,
    getPrivacyAccountEntriesBatch,
    supportsBatchGet: typeof kvsClient.batchGet === 'function',
    queryPrivacyAccountKeysPaginated,
    savePrivacyAccountStateFenced,
    deletePrivacyAccountStateFenced,
    getOrCreateActionRefSecret
  };
}
