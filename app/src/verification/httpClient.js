import { BUDGETS } from '../contracts/constants.js';

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const MISSING_CONFLUENCE_INSTALL_REGEX =
  /(not installed|no installation|missing.*installation|confluence.*not.*connected|app is not installed|cannot find installation)/i;

export const TIMEOUT_ENFORCEMENT = Object.freeze({
  CALLER_SIDE_DEADLINE: 'CALLER_SIDE_DEADLINE',
  TRANSPORT_ABORT: 'TRANSPORT_ABORT'
});

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbortOrTimeoutError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'ABORT_ERR' ||
    code === 'ETIMEDOUT' ||
    /timed?\s*out|aborted/i.test(msg)
  );
}

function isMissingConfluenceInstallError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  const code = String(err.code || '');
  return (
    MISSING_CONFLUENCE_INSTALL_REGEX.test(msg) ||
    MISSING_CONFLUENCE_INSTALL_REGEX.test(code)
  );
}

function parseRetryAfterMs(headers, maxBackoffMs) {
  if (!headers) return 250;
  const raw =
    typeof headers.get === 'function'
      ? headers.get('retry-after')
      : headers['retry-after'] || headers['Retry-After'];
  if (!raw) return 250;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxBackoffMs, Math.max(50, Math.round(seconds * 1000)));
  }
  return 250;
}

export async function safeParseForgeResponse(res) {
  const status = typeof res?.status === 'number' ? res.status : 0;
  const ok = Boolean(res?.ok);
  const headers = res?.headers || null;
  let body = null;

  if (typeof res?.text === 'function') {
    const text = await res.text();
    if (!text) {
      body = null;
    } else {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
  } else if (res && 'body' in res) {
    body = res.body;
  }

  return { status, ok, body, headers };
}

/**
 * Races an operation against an enforced caller-side deadline while cooperatively
 * signalling AbortController.abort(). Late resolutions or rejections from abort-ignoring
 * operations are discarded cleanly without unhandled promise rejections (G13).
 *
 * `onUnderlyingSettled` is invoked ONLY when the underlying operation itself settles
 * (never when the caller-side timeout fires), allowing the budget controller to retain
 * concurrency permits until the operation truly finishes (G15).
 */
function raceWithEnforcedTimeout(fn, timeoutMs, onUnderlyingSettled) {
  const abortController = new AbortController();
  let timerId = null;
  let timedOutByCaller = false;
  let timeoutErr = null;
  let settledUnderlying = false;

  const notifySettledOnce = () => {
    if (!settledUnderlying) {
      settledUnderlying = true;
      if (typeof onUnderlyingSettled === 'function') {
        onUnderlyingSettled();
      }
    }
  };

  const opPromise = Promise.resolve()
    .then(() => fn(abortController.signal))
    .then(
      (value) => {
        notifySettledOnce();
        return value;
      },
      (err) => {
        notifySettledOnce();
        throw err;
      }
    );
  // Prevent unhandled rejection if an abort-ignoring operation rejects after caller timeout
  opPromise.catch(() => {});

  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      timedOutByCaller = true;
      timeoutErr = new Error('Caller-side request timeout exceeded');
      timeoutErr.name = 'TimeoutError';
      timeoutErr.callerSideTimeout = true;
      try {
        abortController.abort(timeoutErr);
      } catch {
        // Ignore abort listener exceptions
      }
      reject(timeoutErr);
    }, timeoutMs);
    if (typeof timerId?.unref === 'function') {
      timerId.unref();
    }
  });

  return Promise.race([opPromise, timeoutPromise]).finally(() => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }).catch((err) => {
    if (timedOutByCaller && timeoutErr) {
      throw timeoutErr;
    }
    throw err;
  });
}

export function createBudgetController({
  startedAt,
  softDeadlineMs = BUDGETS.SOFT_DEADLINE_MS,
  requestTimeoutMs = BUDGETS.REQUEST_TIMEOUT_MS,
  maxCalls = BUDGETS.MAX_REST_CALLS,
  maxConcurrency = BUDGETS.MAX_CONCURRENCY,
  maxIdempotentRetries = BUDGETS.MAX_IDEMPOTENT_RETRIES,
  maxRetryBackoffMs = BUDGETS.MAX_RETRY_BACKOFF_MS,
  minRemainingForRetryMs = BUDGETS.MIN_REMAINING_FOR_RETRY_MS,
  nowFn = () => Date.now(),
  sleepFn = defaultSleep
} = {}) {
  const effectiveMaxConcurrency = Math.max(1, Number.isInteger(maxConcurrency) ? maxConcurrency : BUDGETS.MAX_CONCURRENCY);
  const start = typeof startedAt === 'number' ? startedAt : nowFn();
  const deadlineAt = start + softDeadlineMs;
  let apiCallCount = 0;
  let deadlineReached = false;
  let budgetExhausted = false;
  let outstandingOps = 0;
  let peakOutstandingOps = 0;
  const permitWaiters = [];

  function remainingMs() {
    return deadlineAt - nowFn();
  }

  function abortPermitWaiters() {
    while (permitWaiters.length > 0) {
      const waiter = permitWaiters.shift();
      if (!waiter.settled) {
        waiter.settled = true;
        if (waiter.timerId !== null) {
          clearTimeout(waiter.timerId);
          waiter.timerId = null;
        }
        waiter.resolve(false);
      }
    }
  }

  function releasePermit() {
    outstandingOps = Math.max(0, outstandingOps - 1);
    while (
      !deadlineReached &&
      permitWaiters.length > 0 &&
      outstandingOps < effectiveMaxConcurrency
    ) {
      const waiter = permitWaiters.shift();
      if (!waiter.settled) {
        waiter.settled = true;
        if (waiter.timerId !== null) {
          clearTimeout(waiter.timerId);
          waiter.timerId = null;
        }
        outstandingOps += 1;
        peakOutstandingOps = Math.max(peakOutstandingOps, outstandingOps);
        waiter.resolve(true);
        return;
      }
    }
  }

  function acquirePermit(waitBudgetMs) {
    if (deadlineReached) {
      return Promise.resolve(false);
    }
    if (outstandingOps < effectiveMaxConcurrency) {
      outstandingOps += 1;
      peakOutstandingOps = Math.max(peakOutstandingOps, outstandingOps);
      return Promise.resolve(true);
    }
    if (waitBudgetMs <= 0) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const waiter = { settled: false, timerId: null, resolve };
      waiter.timerId = setTimeout(() => {
        if (!waiter.settled) {
          waiter.settled = true;
          const idx = permitWaiters.indexOf(waiter);
          if (idx !== -1) permitWaiters.splice(idx, 1);
          resolve(false);
        }
      }, waitBudgetMs);
      if (typeof waiter.timerId?.unref === 'function') {
        waiter.timerId.unref();
      }
      permitWaiters.push(waiter);
    });
  }

  function markDeadlineReached() {
    deadlineReached = true;
    abortPermitWaiters();
  }

  function isDeadlineReached() {
    if (remainingMs() <= 0) {
      markDeadlineReached();
    }
    return deadlineReached;
  }

  function isBudgetExhausted() {
    return budgetExhausted || apiCallCount >= maxCalls;
  }

  function getApiCallCount() {
    return apiCallCount;
  }

  function getMaxConcurrency() {
    return effectiveMaxConcurrency;
  }

  function getOutstandingCount() {
    return outstandingOps;
  }

  function getPeakOutstandingCount() {
    return peakOutstandingOps;
  }

  async function executeRequest({ fn, idempotent = true }) {
    const allowedRetries = idempotent ? maxIdempotentRetries : BUDGETS.MAX_MUTATION_RETRIES;

    for (let attempt = 0; attempt <= allowedRetries; attempt += 1) {
      const remBeforeAcquire = remainingMs();
      if (deadlineReached || remBeforeAcquire <= 0) {
        markDeadlineReached();
        return {
          status: 0,
          ok: false,
          body: null,
          dispatched: false,
          errorType: 'DEADLINE_EXCEEDED',
          reasonKey: 'evaluation_deadline_exceeded',
          timeoutEnforcement: TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE
        };
      }

      if (apiCallCount >= maxCalls) {
        budgetExhausted = true;
        markDeadlineReached();
        return {
          status: 0,
          ok: false,
          body: null,
          dispatched: false,
          errorType: 'BUDGET_EXCEEDED',
          reasonKey: 'evaluation_deadline_exceeded',
          timeoutEnforcement: TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE
        };
      }

      const permitWaitMs = Math.max(1, Math.min(requestTimeoutMs, remBeforeAcquire));
      const acquired = await acquirePermit(permitWaitMs);
      if (!acquired) {
        // All concurrency permits remained occupied by unsettled (e.g. abort-ignoring) ops.
        // Mark deadlineReached so partial discovery is surfaced explicitly and queued checks fail fast.
        const pastDeadline = remainingMs() <= 0 || deadlineReached;
        markDeadlineReached();
        return {
          status: 0,
          ok: false,
          body: null,
          dispatched: false,
          errorType: pastDeadline ? 'DEADLINE_EXCEEDED' : 'TIMEOUT',
          reasonKey: pastDeadline ? 'evaluation_deadline_exceeded' : 'concurrency_permit_timeout',
          timeoutEnforcement: TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE
        };
      }

      const rem = remainingMs();
      if (deadlineReached || rem <= 0) {
        markDeadlineReached();
        releasePermit();
        return {
          status: 0,
          ok: false,
          body: null,
          dispatched: false,
          errorType: 'DEADLINE_EXCEEDED',
          reasonKey: 'evaluation_deadline_exceeded',
          timeoutEnforcement: TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE
        };
      }

      if (apiCallCount >= maxCalls) {
        budgetExhausted = true;
        markDeadlineReached();
        releasePermit();
        return {
          status: 0,
          ok: false,
          body: null,
          dispatched: false,
          errorType: 'BUDGET_EXCEEDED',
          reasonKey: 'evaluation_deadline_exceeded',
          timeoutEnforcement: TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE
        };
      }

      apiCallCount += 1;
      const callStartedAt = nowFn();
      const effectiveTimeoutMs = Math.max(1, Math.min(requestTimeoutMs, rem));

      try {
        const res = await raceWithEnforcedTimeout(fn, effectiveTimeoutMs, releasePermit);

        // Reject late responses even if an operation resolved past the soft deadline or per-call cap (G13)
        const completedAt = nowFn();
        if (completedAt >= deadlineAt) {
          markDeadlineReached();
          return {
            status: 0,
            ok: false,
            body: null,
            dispatched: true,
            errorType: 'DEADLINE_EXCEEDED',
            reasonKey: 'evaluation_deadline_exceeded',
            timeoutEnforcement: TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE
          };
        }

        // Do NOT retry after caller-side late completion (prevents stacking uncancelled calls)
        if (completedAt - callStartedAt >= effectiveTimeoutMs) {
          return {
            status: 0,
            ok: false,
            body: null,
            dispatched: true,
            errorType: 'TIMEOUT',
            reasonKey: 'request_timeout',
            timeoutEnforcement: TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE
          };
        }

        const status = typeof res?.status === 'number' ? res.status : 0;

        const canRetry =
          idempotent &&
          attempt < allowedRetries &&
          RETRYABLE_HTTP_STATUSES.has(status) &&
          apiCallCount < maxCalls &&
          remainingMs() >= minRemainingForRetryMs;

        if (canRetry) {
          const delayMs = Math.min(
            maxRetryBackoffMs,
            parseRetryAfterMs(res?.headers, maxRetryBackoffMs)
          );
          if (remainingMs() > delayMs) {
            await sleepFn(delayMs);
            continue;
          }
        }

        return {
          status,
          ok: Boolean(res?.ok),
          body: res?.body ?? null,
          dispatched: true,
          errorType: null,
          reasonKey: null,
          timeoutEnforcement: null
        };
      } catch (err) {
        if (remainingMs() <= 0) {
          markDeadlineReached();
        }

        if (isMissingConfluenceInstallError(err)) {
          return {
            status: 401,
            ok: false,
            body: null,
            dispatched: true,
            errorType: 'CONFLUENCE_NOT_CONNECTED',
            reasonKey: 'confluence_not_connected',
            timeoutEnforcement: null
          };
        }

        const isCallerTimeout = Boolean(err?.callerSideTimeout);
        const isTimeout = isCallerTimeout || isAbortOrTimeoutError(err);
        // Never retry after CALLER_SIDE_DEADLINE or elapsed per-call cap
        const canRetry =
          idempotent &&
          !isCallerTimeout &&
          nowFn() - callStartedAt < effectiveTimeoutMs &&
          attempt < allowedRetries &&
          apiCallCount < maxCalls &&
          remainingMs() >= minRemainingForRetryMs;

        if (canRetry) {
          await sleepFn(Math.min(maxRetryBackoffMs, 250));
          continue;
        }

        if (remainingMs() <= 0) {
          markDeadlineReached();
          return {
            status: 0,
            ok: false,
            body: null,
            dispatched: true,
            errorType: 'DEADLINE_EXCEEDED',
            reasonKey: 'evaluation_deadline_exceeded',
            timeoutEnforcement:
              isCallerTimeout || !isTimeout
                ? TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE
                : TIMEOUT_ENFORCEMENT.TRANSPORT_ABORT
          };
        }

        return {
          status: 0,
          ok: false,
          body: null,
          dispatched: true,
          errorType: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
          reasonKey: isTimeout ? 'request_timeout' : 'network_error',
          timeoutEnforcement: isTimeout
            ? isCallerTimeout
              ? TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE
              : TIMEOUT_ENFORCEMENT.TRANSPORT_ABORT
            : null
        };
      }
    }

    return {
      status: 0,
      ok: false,
      body: null,
      dispatched: true,
      errorType: 'NETWORK_ERROR',
      reasonKey: 'network_error',
      timeoutEnforcement: null
    };
  }

  async function runWithConcurrency(tasks, requestedConcurrency = effectiveMaxConcurrency) {
    const limit = Math.max(1, Math.min(requestedConcurrency, effectiveMaxConcurrency));
    const results = new Array(tasks.length);
    let nextIndex = 0;

    async function worker() {
      while (nextIndex < tasks.length) {
        const current = nextIndex;
        nextIndex += 1;
        results[current] = await tasks[current]();
      }
    }

    const workerCount = Math.min(limit, tasks.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }

  return {
    executeRequest,
    runWithConcurrency,
    remainingMs,
    isDeadlineReached,
    markDeadlineReached,
    isBudgetExhausted,
    getApiCallCount,
    getMaxConcurrency,
    getOutstandingCount,
    getPeakOutstandingCount
  };
}
