# Increment 12P — Privacy Compliance, Data Minimization & Retention Architecture (`ADR-007`)

**Status:** **Steps 1–6 DEPLOYED (`production v3.0.0` deployed, Runs on Atlassian eligible, `PRIVACY.md` finalized locally)** — **live scheduled `runPrivacySync` execution & public `PRIVACY.md` publication/Sharing still PENDING**  
**Target Baseline:** ContextGate `production v2.0.0` (frozen commit `5cdfcbe`, Forge App ID `ari:cloud:ecosystem::app/63af16a3-db10-4620-ad13-ff2b67254967`)  
**Selected Strategy:** **Option 1 — Native Forge Privacy API Reporting + Automated Per-Account Erasure + Uniform 90-Day Hard Retention Cap**  
**Design Principle:** Smallest defensible compliant design preserving native Forge (`Runs on Atlassian`), zero external egress, and all existing authorization/lifecycle/concurrency/remediation invariants (`INV-001`–`INV-005`) — without unnecessary queues or external infrastructure.

> **Operator Decisions Locked (2026-12-19):**
> 1. **Uniform 90-day hard retention cap** measured from `record.createdAt` for **all** `access-request` states (`OPEN`, `REVERIFIED_RESOLVED`, `SUPERSEDED`, `CANCELLED`). No 30-day terminal split.
> 2. **Dedicated confidential privacy email (RESOLVED 2026-12-20):** Operator confirmed **`contextgate.privacy@gmail.com`** (to be published in `PRIVACY.md` during Step 6 alongside `production v3.0.0`).
> 3. **Step 1 only:** Live `development` verification of Personal Data Reporting API transport + `report:personal-data` scope, temporary probe removal, documentation + L2 memory persistence, and local commit. No production deploy, no Sharing enablement, no push, no paid services, no Steps 2–6 implementation yet.

---

## 1. Retrospective Correction Log (Gaps Caught During Architecture Review)

| # | Earlier Draft Gap | Why It Was Defective | Corrected Design in This Document |
|---|---|---|---|
| **R-1** | Reported `max(record.updatedAt)` per account | `/app/report-accounts` checks profile/account changes *after* the submitted `updatedAt`. `record.updatedAt` moves on non-profile mutations (`status`, `commentState`, `projectId`) and newer records mask changes on older records. | Report the **oldest unrefreshed retrieval timestamp**: `min(record.createdAt)` across all unexpired records referencing the account (advancing only via explicit `lastRefreshedAt` after live Jira refresh). |
| **R-2** | Used `interval: week` trigger with `privacy.reportPersonalData()` | Forge `scheduledTrigger` has **no automatic retry** on failure (weekly miss breaks 7-day SLA). `@forge/api@8.6.1` `privacy.reportPersonalData()` fires unbounded `Promise.all` chunks and **discards `resp.headers`** on `200`/`204` (losing `Cycle-Period`). | **Daily (`interval: day`) recovery-capable scheduler** with per-account `nextReportDueAt`; primary transport via `api.asApp().requestAtlassian(route'/app/report-accounts', ...)` to inspect `Cycle-Period` and `Retry-After` (with sequential `<=90` `privacy.reportPersonalData` fallback adapter). |
| **R-3** | Treated `status: 'updated'` as unconditional no-op | Official privacy guidance requires refreshing stored personal data or erasing it if unrefreshable. | Handle `status: 'updated'` actively via `asApp()` `GET /rest/api/3/user/bulk` (existing `read:jira-user` scope), discarding profile fields, advancing `lastRefreshedAt` if resolved, erasing if missing/404, and retrying on transient failure. |
| **R-4** | Non-atomic lease release/steal (`FAIL_IF_EXISTS` + `get` + `delete`) | Two racers observing an expired lease can delete each other's newly acquired lease; an unowned `finally` delete after lease expiry can remove another invocation's live lease. | Add one tiny zero-index Custom Entity **`privacy-state`** for **atomic conditional `kvs.transact()`** lease acquire/overwrite (`equalTo(prev.runId)` + `equalTo(prev.expiresAtMs)`), fencing (`check(runId)` bundled with checkpoint writes), and owner-verified release (`delete` where `runId === myRunId`). |
| **R-5** | Partial-page `oldestCreatedAt` reporting during multi-tick scans | If `accountId = X` appears on page 1 (`createdAt = May`) and page 22 (`createdAt = Feb`), reporting after page 1 submits `May` and misses changes in `(Feb, May]`. | **Cross-page aggregation barrier:** accumulate `oldestCreatedByAccount` across pages into a durable sweep accumulator (`sweep:acc`) and **never** enter the reporting phase until `scanCursor === null` (full sweep complete). |
| **R-6** | Unclosed API-response / checkpoint crash windows | Crashing after HTTP `200` before `priv:acct:*` ack or before persisting `closed`/`updated` could drop erasures or double-report unchanged chunks. | Explicit crash-window state machine with `pendingErasures`, `pendingRefreshes`, and `pendingAckChunk` persisted **atomically before** mutating `access-request` or advancing `nextReportDueAt` (§4.3). |
| **R-7** | Imprecise `ceil(remainingMs / 86_400_000)` `DAYS` TTL | Rounding up to whole days adds up to +23h 59m 59s per update and extends nearly-expired records by a full day. | Compute **exact remaining `SECONDS`** (`Math.max(1, Math.floor(remainingMs / 1000))`, `unit: 'SECONDS'`); if `remainingMs <= 0`, refuse maintenance rewrite and delete/expire cleanly (§5). |
| **R-8** | TOCTOU race between `createAccessRequest` reading `pendingErasures` and background erasure | Creator can pass read check, erasure drains 0 rows and clears `pendingErasures`, then creator commits closed account. | Serialize via monotonic **`erasureEpoch`** inside `privacy-state` (`checkpoint:sync`), checked atomically inside `createAccessRequest` `kvs.transact()` (fallback if cross-entity `transact()` unsupported — §4.4, marked `assumption` until Step 2 live test). |
| **R-9** | Understated KVS read/write & empty-read cost estimate | Ignored Forge's **1 KB minimum charge per empty read**, omitted `lease`/`checkpoint`/`priv:acct:*`/`sweep:acc` overhead, and omitted large-install breakeven math. | Recomputed from official Atlassian Forge pricing (effective Jan 1, 2026) with explicit idle / typical / large / multi-tenant breakeven numbers (§8.3). |

---

## 2. Regulatory Applicability & Timestamp Semantics

### 2.1 Why Reporting & Erasure Are Required
- ContextGate `production v2.0.0` persists `requesterAccountId` and `targetAssigneeAccountId` plus an unsalted deterministic hash `slot:<sha256(issueId|resourceType|resourceId|targetAssigneeAccountId)>` in Forge Custom Entity `access-request` **indefinitely (> 24 hours)**, associated with workflow activity (`issueId`, `projectId`, `resourceType`, `resourceId`, `status`, `jiraCommentId`, timestamps).
- Under Atlassian's Forge User Privacy Guide, Developer Console Distribution questionnaire (*"Select Yes if you copy and store personal data associated with user references (e.g., AccountID) in your own systems or if you cache data for longer than 24 hours"*), and GDPR Art. 4(1)/4(5), this requires:
  - Honest **"Yes"** declaration on Developer Console Distribution (including non-Marketplace **Sharing** links and Codegeist judging — **no hackathon exemption**).
  - Periodic Personal Data Reporting (`POST /app/report-accounts`, scope `report:personal-data`) on Atlassian's `Cycle-Period` (default **7 days**).
  - Per-account erasure on `status: 'closed'` and refresh-or-erase handling on `status: 'updated'`.
  - Strict rejection/exclusion of Atlassian's `"unknown"` `accountId` sentinel.
- **Official Atlassian Test Accounts (Exempt from Anomaly Detection):**
  - Active test account: `5be24ad8b1653240376955d2`
  - Closed test account: `5be24ba3f91c106033269289`
  - *(No fixed static `accountId` is designated for `updated`.)*

### 2.2 Oldest Relevant Personal-Data Retrieval Timestamp (`min(createdAt)`)
- On `access-request`, `record.createdAt` is written **only** during `createRequestIfAbsentOrReopen` immediately after live Jira verification of both `requesterAccountId` and `targetAssigneeAccountId`.
- `record.updatedAt` changes on non-profile events (status transitions, comment states, moved-issue project migration) and **must never** be submitted as the reporting `updatedAt`.
- After a **completed full sweep** over all unexpired `access-request` records, for each valid distinct `accountId` (excluding `'unknown'` and `'ERASED_USER'`):
  - `oldestRetrievalAt = min(record.createdAt)` across every unexpired record where `targetAssigneeAccountId === accountId || requesterAccountId === accountId`.
  - `lastRefreshedAt = priv:acct:<accountId>.lastRefreshedAt` (set **strictly** after a successful live `GET /rest/api/3/user/bulk` refresh).
  - Submit `updatedAt = (lastRefreshedAt && lastRefreshedAt > oldestRetrievalAt) ? lastRefreshedAt : oldestRetrievalAt`.
- Zero new attributes required on `access-request`.

---

## 3. Daily Recovery-Capable Scheduler & SDK Transport Findings

### 3.1 `@forge/api@8.6.1` SDK Source Verification
- `privacy.reportPersonalData(accounts)` (`@forge/api/out/privacy/index.js:1-27`):
  - Posts to `/app/report-accounts` via `__requestAtlassianAsApp` (`stargate`, `provider: 'app'`, `type: 'fpp'`).
  - Hardcoded `LIMIT = 90`, **unbounded concurrent `Promise.all`** across chunks.
  - **Discards `resp.headers`** on HTTP `200`/`204` (`Cycle-Period` is unreadable).
  - Rejects with raw `resp` on non-`200`/`204` (including `429`), so `Retry-After` is only reachable via the catch path.
- `api.asApp().requestAtlassian(route'/app/report-accounts', init)` (`@forge/api/out/api/fetch.js:237-248`):
  - Public typed method routed through the **exact same transport** (`__fetchProduct({ provider: 'app', remote: 'stargate', type: 'fpp' })`).
  - **Verified live in Forge `development` (2026-12-19T18:11:08.316Z):** HTTP `200 OK` (`819 ms`), 32 response headers forwarded, JSON top-level key `["accounts"]`, closed test account → `"closed"`, active test account → `"updated"`. See `docs/implementation/09-increment-12p-step1-live-verification.md`.
  - **`Cycle-Period` empirical finding:** `cycle-period` was **absent (`null`)** on HTTP `200 OK` despite 32 headers being forwarded; code **must** default to **7 days** while still parsing/clamping `cycle-period` (`[1, 30]` days) whenever Atlassian sends it.
  - **`Retry-After` note:** Absent (`null`) on HTTP `200 OK` (expected; sent on `429`/`503`). Not force-triggered live to avoid API spam; verified via unit tests in Step 5.
  - Returns the full `APIResponse` exposing `status`, `headers.get('cycle-period')`, and `headers.get('retry-after')`, and supports explicit sequential `<= 90` chunking + `AbortSignal` timeouts.
- **Adapter Fallback (Retained for Defensive Modularity):** Keep transport behind a single `reportAccountsBatch(chunk)` interface; if ever switched to `privacy.reportPersonalData`, run it in **sequential** slices of `<= 90` (avoiding unbounded `Promise.all`) with a conservative 7-day default cycle and `err?.headers?.get?.('retry-after')` parsing on `429`.

### 3.2 `interval: day` + Per-Account `nextReportDueAt`
- Because Forge `scheduledTrigger` does **not** retry failed invocations, `interval: day` provides 24-hour self-healing recovery for `429`, `5xx`, timeouts, partial drains, and interrupted sweeps.
- Each `accountId` tracks `nextReportDueAt = lastReportedAt + cyclePeriodDays * 86_400_000` (default `7` days; dynamically updated from `Cycle-Period` clamped defensively to `[1, 30]` days). Accounts are **never** re-reported before `nextReportDueAt`.

### 3.3 Active `status: 'updated'` Handling (No Unconditional No-Op)
- Uses existing `read:jira-user` scope via `asApp()` `GET /rest/api/3/user/bulk?accountId=...` in sequential chunks of **<= 50** IDs (prevents HTTP `414`).
- Inspects **only** `values[].accountId` — never persists `displayName`, `emailAddress`, or `avatarUrls`.
  - **Returned with matching `accountId` (≠ `'unknown'`):** Refresh succeeded (zero profile attributes are stored) → set `lastRefreshedAt = nowIso`, `nextReportDueAt = now + cyclePeriodDays`.
  - **Absent from `values` on `200 OK` or HTTP `404`:** Account unrefreshable/removed → move from `pendingRefreshes` into **`pendingErasures`** (fail closed toward privacy).
  - **Transient failure (`429`, `5xx`, timeout, `403`, malformed body):** Leave in `pendingRefreshes` without advancing `lastRefreshedAt`; honor `Retry-After` on `429`.

---

## 4. Storage Primitives, Atomic Lease, Checkpointing & Race Prevention

### 4.1 Minimal State Layout (1 Tiny Additional Custom Entity `privacy-state`, 0 Extra Indexes)

Plain Forge KVS (`kvs.set`/`kvs.delete`) lacks conditional `equalTo` value checks/deletes. Adding **one** zero-index Custom Entity **`privacy-state`** (2 of 20 max entities, 0 custom indexes) gives full atomic conditional `kvs.transact()` semantics for lease ownership, fencing, and erasure-epoch serialization:

| Store | Key | Purpose | TTL |
|---|---|---|---|
| `privacy-state` entity | `lease:sync` | Atomic owner-verified mutex: `{ recordType: 'LEASE', runId, expiresAt (ISO-8601 string — Custom Entity integer is 32-bit signed!), erasureEpoch: 0, version, payloadJson: '{}' }` | None (overwritten atomically via CAS when expired; never relies on 48h TTL sweep) |
| `privacy-state` entity | `checkpoint:sync` | Durable fenced state: `{ version, erasureEpoch, phase, cyclePeriodDays, reportRetryAfterUntil, refreshRetryAfterUntil, pendingErasures, pendingRefreshes, pendingAckChunk, scanCursor, sweepStartedAt, lastFullSweepAt }` | None (small singleton) |
| Plain KVS | `sweep:acc` | Cross-page `oldestCreatedByAccount` accumulator JSON (only while `phase === 'SWEEPING'`; deleted on sweep completion; ~55 bytes/account → ~110 KB for 2,000 accounts, safely < 240 KB) | `7 DAYS` (auto-reaped safety net) |
| Plain KVS | `priv:acct:<accountId>` | Per-account watermark: `{ lastReportedAt, nextReportDueAt, lastRefreshedAt }` | `90 DAYS` (exact `7,776,000` seconds) |

### 4.2 Atomic Lease Ownership & Fencing
- **Acquire (absent):** `transact().set('lease:sync', { recordType: 'LEASE', runId: myRunId, expiresAt: newIso, erasureEpoch: 0, version: 1, payloadJson: '{}' }, { entityName: 'privacy-state', conditions: Filter.and('runId', notExists()) })`.
- **Acquire (expired `prev.expiresAt <= now`):** `transact().set('lease:sync', { recordType: 'LEASE', runId: myRunId, expiresAt: newIso, erasureEpoch: 0, version: prev.version + 1, payloadJson: '{}' }, { entityName: 'privacy-state', conditions: Filter.and('runId', equalTo(prev.runId)).and('expiresAt', equalTo(prev.expiresAt)) })`. Only **one** racer wins; loser exits cleanly (`SKIPPED_LOCKED`).
- **Fenced checkpoint writes:** Every `checkpoint:sync` write bundles `transact().check('lease:sync', { entityName: 'privacy-state', conditions: Filter.and('runId', equalTo(myRunId)) })` in the **same transaction** (if lease was stolen after expiry/hang, the stale worker aborts immediately without overwriting the new worker's checkpoint).
- **Owner-verified release (`finally`):** `transact().delete('lease:sync', { entityName: 'privacy-state', conditions: Filter.and('runId', equalTo(myRunId)) })`. Never deletes another invocation's lease.

### 4.3 Crash-Window State Machine (5 Strictly Ordered Phases, 90s Soft Budget in `timeoutSeconds: 120`)

1. **Phase 1 — Drain `pendingErasures` FIRST (even during `reportRetryAfterUntil` backoff):**
   - For each `accountId` in `pendingErasures`:
     - Query `access-request` via `by-assignee` (page 1 loop) → conditionally delete all matching records (destroys both attribute and hash-linked `slotKey`).
     - Query `access-request` via `by-requester` (page 1 loop) → conditionally delete terminal records (`CANCELLED`, `SUPERSEDED`, `REVERIFIED_RESOLVED`); conditionally scrub `OPEN` records to `requesterAccountId = 'ERASED_USER'` (exact remaining TTL seconds, `version + 1`).
     - Delete `priv:acct:<accountId>`.
     - Only when **both** `by-assignee` and `by-requester` return **0** remaining matching records: remove `accountId` from `pendingErasures`, increment `erasureEpoch`, and commit fenced `checkpoint:sync`.
   - **CAS conflicts:** Re-read by `slotKey`, re-evaluate status, retry up to **3** times; if exhausted or remaining time `< 15s`, leave in `pendingErasures` for next daily run.
2. **Phase 2 — Drain `pendingRefreshes`:** If `now >= refreshRetryAfterUntil`, process via `/rest/api/3/user/bulk` (§3.3). Unrefreshable accounts move to `pendingErasures` (increment `erasureEpoch` in fenced checkpoint) and drain immediately if budget allows.
3. **Phase 2B — Flush `pendingAckChunk`:** If a prior run crashed after persisting checkpoint from a `200`/`204` report response before updating `priv:acct:*`, flush those acknowledgments now (`lastReportedAt`, `nextReportDueAt`) and clear `pendingAckChunk`.
4. **Phase 3 — Full Cross-Page Sweep (`phase: 'SWEEPING'`):**
   - Resume from `scanCursor` over `access-request` default `by-key` index (`beginsWith('slot:')`, `limit: 100`, `metadataFields: [MetadataField.EXPIRE_TIME]`), bounded to `20` pages (`2,000` records) per run.
   - Skip logically expired records (`expireTime <= now` or `createdAt + 90d <= now`).
   - Backfill legacy records lacking `expireTime` (<= `25` CAS writes/run, exact remaining `SECONDS` or delete if expired).
   - Merge `min(record.createdAt)` per valid `accountId` into `sweep:acc` and persist `scanCursor` + `sweep:acc`.
   - **Barrier:** **DO NOT** enter Phase 4 until `nextCursor === undefined` (full sweep complete!). When complete, transition `phase = 'REPORTING'` with finalized `dueQueue` (accounts where `!priv:acct || now >= nextReportDueAt`), clear `scanCursor` and `sweep:acc`.
5. **Phase 4 — Sequential Chunked Reporting (`phase: 'REPORTING'`, `<= 90` accounts/POST):**
   - Skip if `now < reportRetryAfterUntil`.
   - On **`429` / `503`**: parse `Retry-After` (fallback 24h), persist `reportRetryAfterUntil` in fenced checkpoint, **stop immediately** (remaining accounts stay in `dueQueue`).
   - On **`5xx` / timeout / network error**: stop safely (remaining accounts retry tomorrow).
   - On **`200` / `204`**: update `cyclePeriodDays` from `Cycle-Period` (clamped `[1, 30]`). **Atomically in one fenced checkpoint write BEFORE touching any `access-request`:**
     - Append `closed` IDs → `pendingErasures` (increment `erasureEpoch` if non-empty),
     - Append `updated` IDs → `pendingRefreshes`,
     - Record unchanged IDs + `reportedAt` → `pendingAckChunk`,
     - Remove this chunk from `dueQueue`.
   - Immediately flush `pendingAckChunk` → `priv:acct:*` and clear `pendingAckChunk`.
   - When `dueQueue` is empty, reset `phase = 'SWEEPING'`, record `lastFullSweepAt`.
6. **Phase 5 — Same-Run Immediate Drain & Owner-Verified Release:** If new `pendingErasures`/`pendingRefreshes` were queued and time permits (`> 20s` remaining), re-run Phases 1–2 immediately; release `lease:sync` in `finally`.

**Crash Window Analysis:**
- *Crash after HTTP `200`, before checkpoint write:* Chunk remains in `dueQueue` (at-least-once re-report on next daily run; `oldestRetrievalAt` unchanged, so zero lost erasures).
- *Crash after checkpoint write, before `priv:acct:*` flush:* `pendingAckChunk` completes on next run Phase 2B (zero double-reporting of unchanged accounts).
- *Crash mid-erasure:* Closed `accountId` stays in `pendingErasures` until both indexes return 0 rows (idempotent resume).
- *Crash mid-refresh:* Account stays in `pendingRefreshes` until `lastRefreshedAt` updated or moved to `pendingErasures`.

### 4.4 Erasure-vs-Create Race Prevention (Zero Permanent Closed-Account Tombstones)
1. **Stage 1 `assignee.active` check (`guard.js`):** Capture `active: rawAssignee.active !== false` from `GET /rest/api/3/issue/{id}` (zero extra calls). Suppress `actionRef` and reject `createAccessRequest` (`409`) when `assignee.active === false`.
2. **Pre-mutation live Jira directory gate (`service.js`):** On `createAccessRequestService`, call `asApp()` `GET /rest/api/3/user/bulk?accountId=<targetAssignee>` and require `200 OK` with matching `accountId` and `active === true` (allows Confluence provisioning requests for active Jira users without Confluence licenses; blocks closed/former Jira accounts).
3. **Atomic `erasureEpoch` serialization (VERIFIED LIVE in Step 2, 2026-12-19T18:27:11Z — see `docs/implementation/10-increment-12p-step2-kvs-primitives.md`):**
   - Forge `kvs.transact().check('checkpoint:sync', { entityName: 'privacy-state', ... }).set(slotKey, ..., { entityName: 'access-request', ... })` commits atomically on match and rolls back completely (`CONDITIONAL_CHECK_FAILED`, HTTP `400`, zero row written) on mismatch.
   - `createAccessRequestService` reads `checkpoint:sync` (capturing `observedEpoch`) and rejects `409` if caller or target assignee is in `pendingErasures`.
   - Bundles `transact().check('checkpoint:sync', { entityName: 'privacy-state', conditions: equalTo('erasureEpoch', observedEpoch) })` (or `notExists()` if checkpoint row not yet initialized) with `transact().set(slotKey, record, { entityName: 'access-request', conditions })`.
   - On epoch mismatch conflict, re-read `checkpoint:sync` once: reject `409` if now in `pendingErasures`, else retry once with fresh epoch.
4. **Sentinel rejection & CAS non-resurrection:** Reject `'unknown'` and `'ERASED_USER'` in `kvsStore.js`. Existing CAS writes (`transitionRequestStatus`, `updateRequestCommentState`, `migrateRequestProject`) require matching existing `version`, so they can never resurrect a deleted record.

---

## 5. Uniform 90-Day Hard Retention Cap, Precise Seconds TTL & Legacy Migration

### Platform Requirement vs. Product Policy Choice
| Dimension | Platform / Legal Rule | ContextGate Policy (Locked 2026-12-19) |
|---|---|---|
| **Retention cap** | GDPR Art. 5(1)(e) storage limitation; Forge KVS supports TTL up to 1 year (`SECONDS`/`MINUTES`/`HOURS`/`DAYS`). | **Uniform 90-day hard cap (`7,776,000` seconds) from `record.createdAt` for ALL states** (`OPEN`, `REVERIFIED_RESOLVED`, `SUPERSEDED`, `CANCELLED`). No 30-day terminal split. |
| **Precise remaining TTL** | `@forge/kvs@2.1.5` accepts `unit: 'SECONDS'` (**VERIFIED LIVE** `7,776,000`s → exact `expireTime` delta `7776000`s, ISO string). | `Math.max(1, Math.floor((createdAtMs + 7_776_000_000 - nowMs) / 1000))` (`unit: 'SECONDS'`) on **every** non-reopen write (`transitionRequestStatus`, `updateRequestCommentState`, `migrateRequestProject`, `scrubErasedRequester`, legacy backfill). If `remainingMs <= 0`, refuse rewrite and delete/expire. |
| **Async purge lag** | Forge deletes expired keys asynchronously **up to 48 hours** post-expiry; expired keys remain readable and block `notExists()`. | Strict read-time filtering via `MetadataField.EXPIRE_TIME` (and `createdAt + 90d <= now` fallback). Expired-but-unswept slots reopen atomically via `version == prev.version` (NOT `notExists()`). |
| **Reopen semantics** | User-initiated reopen after live verification creates a new request cycle. | `createRequestIfAbsentOrReopen` on a terminal or logically expired slot sets `createdAt = now` and fresh `{ value: 7_776_000, unit: 'SECONDS' }`. |
| **Uninstall retention** | Forge soft-deletes hosted storage for **28 days** (**21-day** recovery request window); reinstall creates a distinct installation and does not auto-restore or extend timers. | Platform-governed; disclosed verbatim in `PRIVACY.md`. |
| **Log retention** | Forge retains app logs for **30 days**. | Platform-governed; app logs zero `accountId`s or PII. |

### Legacy Record TTL Migration (Existing Unexpired Records Without `expireTime`)
- **Production `v2.0.0`:** Zero external installs prior to Gate S4.
- **Development / Pre-Upgrade Records:** Phase 3 daily scan inspects `MetadataField.EXPIRE_TIME`:
  - `expireTime` absent and `now - createdAt >= 90d` → conditionally delete (`version`, `requestId`).
  - `expireTime` absent and `now - createdAt < 90d` → conditionally rewrite (`version + 1`, exact remaining `SECONDS`, max `25` backfill writes/run).

---

## 6. Intentional Post-Erasure Authorization Matrix

| Scenario | Before Requester Erasure | After Requester Erasure | Rationale |
|---|---|---|---|
| **Stored `requesterAccountId`** | Plaintext `accountId` | Non-personal sentinel `'ERASED_USER'` | Removes closed user's personal data while preserving active remediation for the active assignee. |
| **Non-admin cancellation (`cancelAccessRequest`)** | Allowed if `viewer === requesterAccountId` | **Denied (`canCancel = false`) for all non-admins** (`'ERASED_USER'` matches nobody) | No unrelated non-admin inherits cancellation rights. |
| **Project Admin cancellation & Hub cleanup** | Allowed (`ADMINISTER_PROJECTS`) | **Unchanged — retained** | Prevents un-cancellable orphaned `OPEN` requests. |
| **Terminal records on requester closure** | Retained until TTL/cleanup | **Deleted immediately** | No operational reason to retain terminal rows for a closed requester. |
| **Any record on assignee closure** | N/A | **Deleted immediately** (open or terminal) | Removes both `targetAssigneeAccountId` and hash-derived `slotKey`. |

---

## 7. Confidential Privacy Contact & Verified `PRIVACY.md` Text (For Step 6)

- Public support remains: `https://github.com/Naveen-Ayyavoo/contextgate-support/issues` (public; non-sensitive only).
- Dedicated confidential privacy contact: **`contextgate.privacy@gmail.com`** *(confirmed by operator 2026-12-20; to be published in `PRIVACY.md` during Step 6)*.
- Key verified wording for `PRIVACY.md` §10:
  - **Uniform 90-day hard retention cap** from request creation for all states (exact remaining TTL in seconds on updates; logical expiry enforced via `EXPIRE_TIME` metadata; Forge async TTL purge up to **48 hours**).
  - **Automated daily Privacy API sync** (`report:personal-data`) reporting oldest unrefreshed retrieval timestamp on Atlassian's `Cycle-Period` (default **7 days**), excluding `"unknown"`; `closed` triggers assignee full deletion, requester terminal deletion, and `OPEN` requester anonymization to `ERASED_USER`; `updated` triggers live `/rest/api/3/user/bulk` check (no profile fields stored) or erasure if unresolvable.
  - **App uninstallation:** Forge-hosted storage (`access-request`, `privacy-state`, privacy sync keys, `sys:action-ref-key`) is **soft-deleted and retained for 28 days** from original uninstallation (**21-day** recovery request window; reinstalling creates a separate installation and does not auto-restore or reset the 28-day window).
  - **Operational logs:** Zero `accountId`s or PII logged; retained by Atlassian Forge for **30 days**.
  - **Jira comments:** Native Jira Cloud data governed by site permissions/retention; never edited or deleted by ContextGate.

---

## 8. Minimal Manifest Delta (Target `v3.0.0`), Eligibility & Actual-Pricing Cost Analysis

### 8.1 Exact Target `app/manifest.yml` Delta *(Step 1 adds ONLY `report:personal-data`; remainder lands in Steps 2–4)*
```yaml
modules:
  scheduledTrigger:
    - key: privacy-sync-trigger
      function: privacy-sync-fn
      interval: day
  function:
    - key: main-resolver
      handler: index.handler
    - key: privacy-sync-fn
      handler: index.runPrivacySync
      timeoutSeconds: 120
permissions:
  scopes:
    # existing 8 scopes unchanged +
    - report:personal-data
app:
  storage:
    entities:
      - name: access-request
        # existing 15 attributes unchanged (zero deletions) +
        indexes:
          # existing by-issue & by-project unchanged +
          - name: by-requester
            partition: [requesterAccountId]
            range: [updatedAt]
          - name: by-assignee
            partition: [targetAssigneeAccountId]
            range: [updatedAt]
      - name: privacy-state
        attributes:
          recordType: { type: string }
          runId: { type: string }
          expiresAt: { type: string } # ISO-8601 UTC (Forge Custom Entity integer is 32-bit signed!)
          erasureEpoch: { type: integer }
          version: { type: integer }
          payloadJson: { type: string }
```
*(No custom indexes needed on `privacy-state` — accessed solely by singleton keys `lease:sync` and `checkpoint:sync`.)*

### 8.2 Runs on Atlassian Eligibility
- Zero `external:` permissions, zero remotes, zero `webtrigger` modules, 100% Atlassian-hosted compute & storage → **Eligible** (re-verified on every deploy via `forge eligibility`).

### 8.3 Corrected Cost Estimate (Official Atlassian Forge Pricing, Effective Jan 1, 2026)

| Capability | Unit | Monthly Free Allowance | Overage Price (USD) |
|---|---|---:|---:|
| **Forge Functions (Duration)** | GB-seconds | **200,000 GB-sec** | **$0.000025 / GB-sec** |
| **KVS / Custom Entity Reads** | GB *(min **1 KB** per empty read)* | **0.1 GB (100 MB)** | **$0.055 / GB** |
| **KVS / Custom Entity Writes** | GB | **0.1 GB (100 MB)** | **$1.090 / GB** |
| **Logs Writes** | GB | **1 GB** | **$1.005 / GB** |

**Per-Installation Monthly Privacy-Sync Overhead (256 MB = 0.25 GB memory, 30 daily runs/mo):**

| Profile | Assumptions | KVS Reads/mo | KVS Writes/mo | Compute/mo | Logs/mo |
|---|---|---:|---:|---:|---:|
| **Idle install** | 0 records | ~**90 KB** *(lease 1 KB empty + checkpoint 1 KB + `by-key` 1 KB empty = 3 KB × 30)* | ~**25 KB** *(lease acquire/release + occasional checkpoint)* | **2.25 GB-sec** *(0.3s × 0.25 GB × 30)* | **9 KB** |
| **Typical active install** | 200 records (~0.5 KB ea = 100 KB), 50 distinct users | ~**3.3 MB** *(111 KB/run × 30 incl. `lease`, `checkpoint`, 2 `by-key` pages, `priv:acct:*`, `sweep:acc`)* | ~**205 KB** *(daily `lease`/`checkpoint`/`sweep:acc` + weekly 50 `priv:acct:*`)* | **11.25 GB-sec** *(1.5s × 0.25 GB × 30)* | **30 KB** |
| **Large install** | 2,000 records (~1 MB), 500 distinct users | ~**33 MB** *(~1.1 MB/run × 30)* | ~**1.0 MB** | **45 GB-sec** *(6s × 0.25 GB × 30)* | **60 KB** |

**Breakeven vs. Free Tier (Honest Assessment):**
- **KVS Reads** is the binding free-tier resource:
  - ~**30 typical active installs** (~3.3 MB × 30 ≈ 99 MB) fit inside the **0.1 GB/mo** free tier; beyond that, overage is **$0.055/GB** (~**$0.00018/mo** per additional typical install).
  - ~**3 large installs** (~33 MB × 3 ≈ 99 MB) consume the free tier; beyond that, overage is ~**$0.0018/mo** per additional large install.
- **Codegeist / judge evaluation footprint (1–15 sites):** **< 20% of free tier → $0.**
- **Note:** Runs on Atlassian eligibility does **not** guarantee $0 billing; cost stays $0 only while within monthly free allowances.

---

## 9. Acceptance Criteria & Mandatory Failure-Injection Test Matrix

- **AC-12P-1:** Exact minimal manifest delta (`§8.1`), `forge lint` clean, `forge eligibility` confirms Runs on Atlassian, all 5 `access-request` indexes `ACTIVE`.
- **AC-12P-2:** `min(createdAt)` cross-page aggregation barrier (never emits partial-page report; never inflates from `updatedAt`).
- **AC-12P-3:** Daily scheduler enforces per-account `nextReportDueAt` honoring dynamic `Cycle-Period` and `Retry-After` on `429`/`503`.
- **AC-12P-4 (Revised 2026-12-20 per `AUD-002`/`AUD-005`):** `status: 'updated'` calls `GET /rest/api/3/user/bulk` with explicit `startAt` & `maxResults=50` and bounded pagination (`MAX_USER_BULK_PAGES = 5`), discards profile attributes, validates strict boolean `active`, distinguishes inactive Jira accounts (`active: false`) from globally closed Atlassian accounts without destroying valid requests, advances `lastRefreshedAt` with TTL capped to active records (or deletes watermark if expired), and **defers** omitted rows, singleton/batch HTTP `404`, incomplete pages (`isLast: false`), missing/non-boolean `active`, conflicting duplicates, `429`, and transient errors with **0 unsupported erasures**. Authoritative closed-account erasure comes exclusively from `POST /app/report-accounts` `status: 'closed'`.
- **AC-12P-5 (Revised 2026-12-20 per `AUD-001`/`AUD-004`):** `status: 'closed'` deletes all assignee records (incl. `slotKey`), deletes terminal/expired requester records, scrubs unexpired `OPEN` requester to `'ERASED_USER'` (exact remaining TTL seconds; `canCancel`: `false` non-admin, `true` Project Admin), deletes `priv:acct:<id>`, and removes the closed `accountId` from all checkpoint queues (`pendingErasures`, `pendingRefreshes`, `pendingAckChunk`, `dueQueue`). Secondary `priv:acct:<id>` TTLs are capped to `max(createdAt) + 90d` across all active records/projects, re-capped on subsequent sweeps, pruned from obsolete queues before reporting/flushing, and orphaned keys are discovered & purged via bounded `kvs.query()` (`limit <= 20`) **only after a complete sweep** with live index re-verification.
- **AC-12P-6:** Atomic lease acquire/overwrite/fencing/owner-verified release; crash-window recovery (`pendingErasures`, `pendingRefreshes`, `pendingAckChunk`).
- **AC-12P-7:** Closed-account recreation blocked (`'unknown'`, `'ERASED_USER'`, `assignee.active === false`, `/user/bulk`, `erasureEpoch` check/rollback); active Jira user missing Confluence license still allowed.
- **AC-12P-8:** Uniform 90-day hard cap (`7,776,000` seconds) across ALL states; exact remaining `SECONDS` on updates; `EXPIRE_TIME` read filtering; expired-but-unswept CAS reopen; legacy backfill/purge.
- **AC-12P-9:** Zero `accountId`/PII in logs; `PRIVACY.md` updated with confidential email, 28d/21d uninstall, 30d logs, uniform 90d TTL; all tests & ESLint green.

**Mandatory Failure-Injection Tests (Steps 2–5):**
1. Duplicate concurrent trigger invocation (`SKIPPED_LOCKED`).
2. Two racers contending on an expired lease (exactly 1 wins; loser cannot delete winner's lease).
3. Stale owner `finally` release after lease takeover (owner-verified delete refuses to remove new owner's lease).
4. Fenced checkpoint write after lease loss (aborts without clobbering).
5. Multi-page cross-page `min(createdAt)` aggregation (older record on page 22 wins over newer record on page 1; zero `/app/report-accounts` calls until sweep completes).
6. Crash after HTTP `200` before checkpoint write (next run re-reports cleanly).
7. Crash after checkpoint write before `priv:acct:*` flush (`pendingAckChunk` completes without double-reporting).
8. `429` + `Retry-After` on chunk 2 of 3 (chunk 1 checkpointed & drained; chunk 2–3 stay due; `pendingErasures` still drains during backoff).
9. `status: 'updated'` 3-way test (200 found / 200 omitted or 404 → erase / 500 → retry).
10. CAS conflict during erasure (live cancel/migrate → retry up to 3× or defer safely).
11. Erasure-vs-create `erasureEpoch` race (create aborted/rejected `409` or rolled back; closed account never persists).
12. Exact remaining TTL `SECONDS` preservation on updates + expired-but-unswept reopen via `version == prev.version` + legacy backfill (10d → ~80d in seconds; 95d → deleted).

---

## 10. Implementation Sequence & Realistic Time Budget (Remaining Steps 2–6)

| Step | Scope | Estimate |
|---|---|---:|
| **Step 1** | **COMPLETE (2026-12-19):** `report:personal-data` scope + live `development` transport probe (official test accounts, HTTP `200`, `closed` + `updated` verified, `cycle-period` absent on `200`) + probe removal + docs/L2 memory commit. | *Done* |
| **Step 2** | **COMPLETE (2026-12-19):** `privacy-state` entity (`expiresAt: string`), `by-requester`/`by-assignee` indexes (`ACTIVE`), live cross-entity `transact()` + rollback + exact `7,776,000`s TTL verified, probe removed, KVS primitives + 9 new unit tests implemented (`115/115` sequential pass, ESLint 0). | *Done* |
| **Step 3** | **COMPLETE (2026-12-19):** `assignee.active` in `guard.js`, `actionRef` suppression in `projector.js`, shared `isValidReportableAccountId` in `constants.js`, `asAppJiraClient.getUsersBulk` in `resolvers/index.js`, `erasureEpoch`-before-directory atomic retry loop in `service.js` + 10 new TDD tests (`125/125` sequential, ESLint 0, `forge lint` 0). | *Done* |
| **Step 4** | **COMPLETE (2026-12-20):** `app/src/privacy/syncService.js`, daily `scheduledTrigger` (`timeoutSeconds: 120`), `runPrivacySync` export, lease fencing across ALL destructive mutations (`delete`/`scrub`/`backfill`/`priv:acct:*`/`sweep:acc`/`checkpoint:sync`), live `DEV_STEP4_PROBE_V1` verified `by-requester`/`by-assignee` + expired-row filtering + mixed entity/plain-KVS transactions, probe removed, clean dev `v3.5.0` (6/6 indexes `ACTIVE`, Runs on Atlassian eligible), `138/138` sequential, ESLint 0, `forge lint` 0. | *Done* |
| **Step 5** | **COMPLETE (2026-12-20):** Mapped `AC-12P-1..9`, added 2 uncovered tests (`AC-12P-5` post-erasure `canCancel`/cancel matrix + `AC-12P-4` `/user/bulk` `429`+`Retry-After`), resolved `BLK-004` deterministically (test-only), verified `140/140` parallel (3×) & sequential, ESLint 0, `forge lint` 0; recorded confidential privacy email (`contextgate.privacy@gmail.com`). Live daily `runPrivacySync` invocation on `dev v3.5.0` not yet observed in logs. | *Done* |
| **Step 6** | **COMPLETE — PENDING LIVE DAILY RUN & OPERATOR ACTIONS (2026-12-20):** Finalized `PRIVACY.md` for `v3.0.0` (`contextgate.privacy@gmail.com`, 9 scopes, uniform 90d TTL, daily Privacy API sync, at-least-once limitation, 200 KB/2,000-account ceiling, 28d/21d uninstall, 30d logs), passed `140/140` parallel & sequential + ESLint 0 + `forge lint` 0, deployed `production v3.0.0` (`MAJOR_VERSION_RULE`, Runs on Atlassian eligible, zero existing prod installs to upgrade). Sharing **NOT** enabled; push **NOT** performed; live scheduled `runPrivacySync` invocation **not yet observed**. | *Done (ops pending)* |
| **Total (Steps 2–6)** | **Remaining Increment 12P Delivery** | **12.5–16.0 hours (~1.5–2 focused engineering days)** |
