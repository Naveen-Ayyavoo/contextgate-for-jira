import { ERROR_CODE } from '../contracts/constants.js';

const SENSITIVE_PATTERN =
  /(https?:\/\/|atlassian\.net\/|bearer\s+|basic\s+|eyJ[A-Za-z0-9_-]+\.|at\s+\S+\s+\(|"title"|"summary"|"body"|\b(?:title|summary|body)\s*:|secret|token|password)/i;

const ALLOWED_ERROR_CODES = new Set(Object.values(ERROR_CODE));

const DEFAULT_MESSAGES = Object.freeze({
  [ERROR_CODE.BAD_REQUEST]: 'Invalid request parameters.',
  [ERROR_CODE.UNAUTHORIZED]: 'Authentication required.',
  [ERROR_CODE.FORBIDDEN]: 'Access denied.',
  [ERROR_CODE.NOT_FOUND]: 'Requested record was not found.',
  [ERROR_CODE.STALE_ACTION]: 'Action reference is expired or no longer valid. Please refresh.',
  [ERROR_CODE.ASSIGNEE_CHANGED]: 'Issue assignee has changed. Please refresh.',
  [ERROR_CODE.LINK_REMOVED]: 'Referenced context link is no longer present. Please refresh.',
  [ERROR_CODE.ALREADY_ACCESSIBLE]: 'Assignee already has access to this resource.',
  [ERROR_CODE.RESOURCE_NOT_BLOCKED_OR_MISSING]:
    'Resource is no longer in a confirmed blocked state. Please refresh.',
  [ERROR_CODE.STATE_CONFLICT]: 'Record was modified concurrently. Please refresh.',
  [ERROR_CODE.INTERNAL_ERROR]: 'An unexpected error occurred while processing the request.'
});

function sanitizeMessage(message, fallbackCode) {
  if (typeof message !== 'string') {
    return DEFAULT_MESSAGES[fallbackCode] || DEFAULT_MESSAGES[ERROR_CODE.INTERNAL_ERROR];
  }
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 200 || SENSITIVE_PATTERN.test(trimmed)) {
    return DEFAULT_MESSAGES[fallbackCode] || DEFAULT_MESSAGES[ERROR_CODE.INTERNAL_ERROR];
  }
  return trimmed;
}

export class AppError extends Error {
  constructor({ httpStatus = 500, code = ERROR_CODE.INTERNAL_ERROR, message } = {}) {
    const safeCode = ALLOWED_ERROR_CODES.has(code) ? code : ERROR_CODE.INTERNAL_ERROR;
    const safeStatus =
      Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599 ? httpStatus : 500;
    const safeMsg = sanitizeMessage(message, safeCode);
    super(safeMsg);
    this.name = 'AppError';
    this.httpStatus = safeStatus;
    this.code = safeCode;
    this.safeMessage = safeMsg;
  }
}

export function isAppError(err) {
  return err instanceof AppError;
}

export function badRequest(message, code = ERROR_CODE.BAD_REQUEST) {
  return new AppError({ httpStatus: 400, code, message });
}

export function unauthorized(message, code = ERROR_CODE.UNAUTHORIZED) {
  return new AppError({ httpStatus: 401, code, message });
}

export function forbidden(message, code = ERROR_CODE.FORBIDDEN) {
  return new AppError({ httpStatus: 403, code, message });
}

export function notFound(message, code = ERROR_CODE.NOT_FOUND) {
  return new AppError({ httpStatus: 404, code, message });
}

export function conflict(code = ERROR_CODE.STATE_CONFLICT, message) {
  return new AppError({ httpStatus: 409, code, message });
}

export function internalError() {
  return new AppError({
    httpStatus: 500,
    code: ERROR_CODE.INTERNAL_ERROR,
    message: DEFAULT_MESSAGES[ERROR_CODE.INTERNAL_ERROR]
  });
}

export function normalizeSafeError(err) {
  if (isAppError(err)) {
    return {
      ok: false,
      error: {
        httpStatus: err.httpStatus,
        code: err.code,
        message: sanitizeMessage(err.safeMessage, err.code)
      }
    };
  }
  return {
    ok: false,
    error: {
      httpStatus: 500,
      code: ERROR_CODE.INTERNAL_ERROR,
      message: DEFAULT_MESSAGES[ERROR_CODE.INTERNAL_ERROR]
    }
  };
}
