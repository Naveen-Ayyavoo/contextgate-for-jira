import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DISCOVERY_STATUS,
  ITEM_VERIFICATION_STATUS,
  OVERALL_READINESS_STATUS
} from '../src/contracts/constants.js';
import { createBudgetController, TIMEOUT_ENFORCEMENT } from '../src/verification/httpClient.js';
import { evaluateIssueReadinessPipeline } from '../src/resolvers/pipeline.js';

const SITE_HOST = 'example-site.atlassian.net';
const TEST_SECRET = 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2';

test('G15 repro: 12 abort-ignoring ops (10ms timeout, 70ms duration, 100ms soft deadline, maxConcurrency=4) never exceed 4 outstanding ops', async () => {
  const ctrl = createBudgetController({
    softDeadlineMs: 100,
    requestTimeoutMs: 10,
    maxConcurrency: 4,
    maxIdempotentRetries: 1,
    sleepFn: async () => {}
  });

  let activeOps = 0;
  let peakActiveOps = 0;
  let launchedOps = 0;
  const pendingSettlements = [];

  const tasks = Array.from({ length: 12 }, () => () =>
    ctrl.executeRequest({
      idempotent: true,
      fn: () => {
        launchedOps += 1;
        activeOps += 1;
        peakActiveOps = Math.max(peakActiveOps, activeOps);
        const p = new Promise((resolve) => {
          setTimeout(() => {
            activeOps -= 1;
            resolve({ status: 200, ok: true, body: { hasPermission: true } });
          }, 70);
        });
        pendingSettlements.push(p);
        return p;
      }
    })
  );

  const startedAt = Date.now();
  const results = await ctrl.runWithConcurrency(tasks, 4);
  const elapsedMs = Date.now() - startedAt;
  const outstandingAtReturn = activeOps;

  assert.equal(results.length, 12);
  assert.ok(
    peakActiveOps <= 4,
    `Peak outstanding operations (${peakActiveOps}) exceeded maxConcurrency (4)`
  );
  assert.ok(
    outstandingAtReturn <= 4,
    `Outstanding operations at caller return (${outstandingAtReturn}) exceeded maxConcurrency (4)`
  );
  assert.ok(
    launchedOps <= 4,
    `Launched abort-ignoring operations (${launchedOps}) exceeded maxConcurrency (4)`
  );
  assert.ok(
    elapsedMs < 150,
    `Evaluation duration (${elapsedMs}ms) was not bounded by soft deadline`
  );
  assert.equal(ctrl.isDeadlineReached(), true, 'Skipped checks under permit exhaustion must flag deadlineReached');

  for (const res of results) {
    assert.equal(res.ok, false);
    assert.ok(
      res.errorType === 'TIMEOUT' || res.errorType === 'DEADLINE_EXCEEDED',
      `Expected TIMEOUT or DEADLINE_EXCEEDED, got ${res.errorType}`
    );
    assert.equal(res.timeoutEnforcement, TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE);
  }

  // Wait for late settlements and verify permits drain cleanly back to 0
  await Promise.allSettled(pendingSettlements);
  assert.equal(activeOps, 0);
  assert.equal(ctrl.getOutstandingCount(), 0);
  assert.ok(ctrl.getPeakOutstandingCount() <= 4);
});

test('G15: late rejections from abort-ignoring transports release permits cleanly without unhandled rejections', async () => {
  const ctrl = createBudgetController({
    softDeadlineMs: 200,
    requestTimeoutMs: 12,
    maxConcurrency: 2,
    maxIdempotentRetries: 0,
    sleepFn: async () => {}
  });

  let active = 0;
  let peak = 0;
  const settlements = [];

  const tasks = Array.from({ length: 6 }, () => () =>
    ctrl.executeRequest({
      idempotent: true,
      fn: () => {
        active += 1;
        peak = Math.max(peak, active);
        const p = new Promise((_, reject) => {
          setTimeout(() => {
            active -= 1;
            reject(new Error('Late transport socket reset'));
          }, 55);
        });
        settlements.push(p.catch(() => {}));
        return p;
      }
    })
  );

  const results = await ctrl.runWithConcurrency(tasks, 2);
  assert.ok(peak <= 2, `Peak outstanding (${peak}) exceeded maxConcurrency (2)`);
  assert.equal(results.every((r) => !r.ok), true);

  await Promise.all(settlements);
  assert.equal(active, 0);
  assert.equal(ctrl.getOutstandingCount(), 0);
});

test('G15: direct concurrent executeRequest scheduling enforces maxConcurrency and lets free permits serve fast tasks', async () => {
  const ctrl = createBudgetController({
    softDeadlineMs: 5000,
    requestTimeoutMs: 200,
    maxConcurrency: 4,
    maxIdempotentRetries: 0,
    sleepFn: async () => {}
  });

  let active = 0;
  let peak = 0;
  let releaseSlow;
  const lateOps = [];

  // 1 abort-ignoring slow op (manually released after fast tasks complete) + 7 microtask-fast ops.
  // Eliminates wall-clock timer races under parallel CPU jitter without weakening concurrency/timeout assertions.
  const calls = Array.from({ length: 8 }, (_, idx) =>
    ctrl.executeRequest({
      idempotent: true,
      fn: () => {
        active += 1;
        peak = Math.max(peak, active);
        if (idx === 0) {
          const p = new Promise((resolve) => {
            releaseSlow = () => {
              active -= 1;
              resolve({ status: 200, ok: true, body: { idx } });
            };
          });
          lateOps.push(p);
          return p;
        }
        return new Promise((resolve) => {
          queueMicrotask(() => {
            active -= 1;
            resolve({ status: 200, ok: true, body: { idx } });
          });
        });
      }
    })
  );

  const results = await Promise.all(calls);
  assert.ok(peak <= 4, `Direct concurrent scheduling peaked at ${peak} > 4`);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].errorType, 'TIMEOUT');
  assert.equal(results[0].timeoutEnforcement, TIMEOUT_ENFORCEMENT.CALLER_SIDE_DEADLINE);

  // All 7 fast tasks should succeed using the remaining 3 free permits
  const fastSuccessCount = results.slice(1).filter((r) => r.ok && r.status === 200).length;
  assert.equal(fastSuccessCount, 7, 'Fast tasks must succeed using remaining free permits');

  releaseSlow();
  await Promise.allSettled(lateOps);
  assert.equal(active, 0);
  assert.equal(ctrl.getOutstandingCount(), 0);
});

test('G15: abort-ignoring Confluence transport inside pipeline bounds peak concurrency <=4 and yields PARTIAL discovery / NEEDS_VERIFICATION', async () => {
  let active = 0;
  let peak = 0;
  const latePromises = [];

  const ctrl = createBudgetController({
    softDeadlineMs: 120,
    requestTimeoutMs: 15,
    maxConcurrency: 4,
    maxIdempotentRetries: 1,
    sleepFn: async () => {}
  });

  const remoteLinks = Array.from({ length: 8 }, (_, idx) => ({
    object: {
      url: `https://${SITE_HOST}/wiki/spaces/ENG/pages/${500001 + idx}/Doc-${idx}`
    }
  }));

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
            key: 'MOBL-58',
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
        return { status: 200, ok: true, body: remoteLinks };
      },
      async getCommentsPage() {
        return { status: 200, ok: true, body: { total: 0, comments: [] } };
      }
    },
    asAppJiraClient: {},
    asUserConfluenceClient: {
      checkPermission() {
        active += 1;
        peak = Math.max(peak, active);
        const p = new Promise((resolve) => {
          setTimeout(() => {
            active -= 1;
            resolve({ status: 200, ok: true, body: { hasPermission: true } });
          }, 80);
        });
        latePromises.push(p);
        return p;
      }
    },
    asAppConfluenceClient: {},
    getActionRefSecret: async () => TEST_SECRET,
    budgetController: ctrl
  });

  assert.ok(peak <= 4, `Pipeline Confluence checks peaked at ${peak} > 4`);
  assert.equal(response.discoveryStatus, DISCOVERY_STATUS.PARTIAL);
  assert.equal(response.coverage.deadlineReached, true);
  assert.equal(response.overallStatus, OVERALL_READINESS_STATUS.NEEDS_VERIFICATION);
  assert.equal(
    response.items.every((item) => item.status === ITEM_VERIFICATION_STATUS.CHECK_FAILED_TIMEOUT),
    true
  );

  await Promise.allSettled(latePromises);
  assert.equal(active, 0);
});
