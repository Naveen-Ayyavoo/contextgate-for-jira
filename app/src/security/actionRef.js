import crypto from 'node:crypto';
import {
  ACTIONABLE_RESOURCE_TYPES,
  BUDGETS,
  ERROR_CODE
} from '../contracts/constants.js';
import { conflict, forbidden } from './errors.js';

const TOKEN_VERSION = 'v1';
const NUMERIC_ID_REGEX = /^[1-9]\d{0,18}$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

function assertValidSecret(secret) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('Action reference signing secret must be a string of at least 32 characters');
  }
}

function deriveKeys(secret) {
  const ikm = Buffer.from(secret, 'utf8');
  const salt = Buffer.alloc(0);
  const encKey = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('action-ref-enc-v1', 'utf8'), 32)
  );
  const macKey = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('action-ref-mac-v1', 'utf8'), 32)
  );
  return { encKey, macKey };
}

function requireNonEmpty(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value.trim();
}

function requireNumericId(value, name) {
  const s = String(value ?? '').trim();
  if (!NUMERIC_ID_REGEX.test(s)) {
    throw new TypeError(`${name} must be a positive numeric identifier`);
  }
  return s;
}

/**
 * Mints a confidential, HMAC-SHA256-authenticated opaque actionRef bound strictly to
 * (viewerAccountId, issueId, targetAssigneeAccountId, resourceType, resourceId, exp).
 * Uses HKDF-derived AES-256-GCM + Encrypt-then-MAC HMAC-SHA256 so client-side inspection
 * reveals zero resourceId/accountId bytes.
 */
export function signActionRef(
  {
    viewerAccountId,
    issueId,
    targetAssigneeAccountId,
    resourceType,
    resourceId
  },
  secret,
  { nowMs = Date.now(), ttlMs = BUDGETS.ACTION_REF_TTL_MS, ivBytes } = {}
) {
  assertValidSecret(secret);

  if (!Number.isFinite(nowMs) || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError('nowMs and ttlMs must be positive finite numbers');
  }

  if (ivBytes !== undefined && (!Buffer.isBuffer(ivBytes) || ivBytes.length !== 12)) {
    throw new TypeError('ivBytes must be a 12-byte Buffer');
  }

  const cleanViewer = requireNonEmpty(viewerAccountId, 'viewerAccountId');
  const cleanIssueId = requireNumericId(issueId, 'issueId');
  const cleanAssignee = requireNonEmpty(targetAssigneeAccountId, 'targetAssigneeAccountId');
  const cleanResourceId = requireNumericId(resourceId, 'resourceId');

  if (!ACTIONABLE_RESOURCE_TYPES.has(resourceType)) {
    throw new TypeError(`Unsupported actionable resourceType: ${String(resourceType)}`);
  }

  const payload = {
    v: 1,
    viewerAccountId: cleanViewer,
    issueId: cleanIssueId,
    targetAssigneeAccountId: cleanAssignee,
    resourceType,
    resourceId: cleanResourceId,
    iat: nowMs,
    exp: nowMs + ttlMs
  };

  const { encKey, macKey } = deriveKeys(secret);
  const iv = ivBytes || crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final()
  ]);
  const gcmTag = cipher.getAuthTag();

  const envelope = [
    TOKEN_VERSION,
    iv.toString('base64url'),
    ciphertext.toString('base64url'),
    gcmTag.toString('base64url')
  ].join('.');

  const mac = crypto.createHmac('sha256', macKey).update(envelope).digest('base64url');
  return `${envelope}.${mac}`;
}

export function isSyntacticallyValidActionRef(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 2048) {
    return false;
  }
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== TOKEN_VERSION) {
    return false;
  }
  return (
    BASE64URL_REGEX.test(parts[1]) &&
    BASE64URL_REGEX.test(parts[2]) &&
    BASE64URL_REGEX.test(parts[3]) &&
    BASE64URL_REGEX.test(parts[4])
  );
}

export function verifyActionRef(token, secret, { nowMs = Date.now() } = {}) {
  assertValidSecret(secret);

  if (!isSyntacticallyValidActionRef(token)) {
    throw forbidden('Invalid action reference.');
  }

  const [version, ivB64, cipherB64, gcmTagB64, providedMacB64] = token.split('.');

  const envelope = `${version}.${ivB64}.${cipherB64}.${gcmTagB64}`;
  const { encKey, macKey } = deriveKeys(secret);

  // Canonical base64url comparison prevents non-canonical trailing-bit malleability (L-5)
  const expectedMacB64 = crypto.createHmac('sha256', macKey).update(envelope).digest('base64url');
  const expectedMacBuf = Buffer.from(expectedMacB64, 'utf8');
  const providedMacBuf = Buffer.from(providedMacB64, 'utf8');

  if (
    providedMacBuf.length !== expectedMacBuf.length ||
    !crypto.timingSafeEqual(providedMacBuf, expectedMacBuf)
  ) {
    throw forbidden('Invalid action reference.');
  }

  let claims;
  try {
    const iv = Buffer.from(ivB64, 'base64url');
    const ciphertext = Buffer.from(cipherB64, 'base64url');
    const gcmTag = Buffer.from(gcmTagB64, 'base64url');
    if (iv.length !== 12 || gcmTag.length !== 16) {
      throw new Error('Malformed cipher framing');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    decipher.setAuthTag(gcmTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      'utf8'
    );
    claims = JSON.parse(plaintext);
  } catch {
    throw forbidden('Invalid action reference.');
  }

  if (
    !claims ||
    typeof claims !== 'object' ||
    claims.v !== 1 ||
    typeof claims.viewerAccountId !== 'string' ||
    !claims.viewerAccountId.trim() ||
    !NUMERIC_ID_REGEX.test(String(claims.issueId ?? '')) ||
    typeof claims.targetAssigneeAccountId !== 'string' ||
    !claims.targetAssigneeAccountId.trim() ||
    !ACTIONABLE_RESOURCE_TYPES.has(claims.resourceType) ||
    !NUMERIC_ID_REGEX.test(String(claims.resourceId ?? '')) ||
    !Number.isFinite(claims.iat) ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > BUDGETS.ACTION_REF_TTL_MS ||
    claims.iat > nowMs + 60_000
  ) {
    throw forbidden('Invalid action reference.');
  }

  if (claims.exp <= nowMs) {
    throw conflict(ERROR_CODE.STALE_ACTION, 'Action reference has expired. Please refresh.');
  }

  return Object.freeze({
    viewerAccountId: claims.viewerAccountId,
    issueId: String(claims.issueId),
    targetAssigneeAccountId: claims.targetAssigneeAccountId,
    resourceType: claims.resourceType,
    resourceId: String(claims.resourceId),
    iat: claims.iat,
    exp: claims.exp
  });
}

export function validateActionRefContext(
  { actionRef, viewerAccountId, issueId, targetAssigneeAccountId },
  secret,
  { nowMs = Date.now() } = {}
) {
  const claims = verifyActionRef(actionRef, secret, { nowMs });

  if (claims.viewerAccountId !== viewerAccountId) {
    throw forbidden('Action reference does not belong to the current viewer.');
  }

  if (claims.issueId !== String(issueId)) {
    throw forbidden('Action reference does not match the current issue context.');
  }

  if (
    typeof targetAssigneeAccountId !== 'string' ||
    !targetAssigneeAccountId.trim() ||
    claims.targetAssigneeAccountId !== targetAssigneeAccountId
  ) {
    throw conflict(
      ERROR_CODE.ASSIGNEE_CHANGED,
      'Issue assignee changed since this action was generated. Please refresh.'
    );
  }

  return claims;
}
