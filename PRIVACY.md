# Privacy Policy — ContextGate for Jira

**Effective Date:** December 20, 2026  
**App Name:** ContextGate for Jira  
**Applies To:** ContextGate for Jira — **Production Release `3.4.0`** *(presentation-only UI refinement promoted from `development v3.22.0` / commit `433f6b7` over `v3.3.0` baseline `a9a774e`; minor update within major version 3, preserving existing installations and sharing link; zero scope, API, storage schema, Rovo, egress, or substantive privacy changes from `v3.3.0`)*  
**Forge App ID:** `ari:cloud:ecosystem::app/63af16a3-db10-4620-ad13-ff2b67254967`  
**Platform:** Atlassian Forge (`nodejs26.x`, native UI Kit 2, Runs on Atlassian eligible)  
**Product Compatibility:** Jira Cloud (`required: true`), Confluence Cloud (`required: false`)  
**Confidential Privacy Contact:** [`contextgate.privacy@gmail.com`](mailto:contextgate.privacy@gmail.com) *(for confidential privacy and personal-data inquiries)*  
**Public Non-Sensitive Support:** [https://github.com/Naveen-Ayyavoo/contextgate-support/issues](https://github.com/Naveen-Ayyavoo/contextgate-support/issues)

> **Public Issue Tracker Warning:** The GitHub support link above is a **public issue tracker**. **Do NOT post sensitive or confidential information in public issues**, including personal data, names, email addresses, Atlassian `accountId` values, Jira or Confluence URLs, tenant hostnames, issue keys/summaries, restricted page titles, screenshots containing customer data, logs with private identifiers, tokens, or credentials. Use `contextgate.privacy@gmail.com` for confidential privacy requests.

---

## 1. Overview

ContextGate is an Atlassian Forge application that helps Jira users check whether a Jira issue's current assignee can access the primary issue and discovered same-site linked context (linked Jira issues and supported linked Confluence pages), submit governed human-controlled access requests, and maintain automated personal-data reporting, refresh, erasure, and retention enforcement.

ContextGate:
- Runs exclusively on **Atlassian Forge** with **zero external servers**, **zero app-declared external egress**, and **zero app-integrated third-party AI or analytics services**. When a user invokes `ContextGate Triage` inside Atlassian Rovo, Atlassian Rovo processes the user's prompt and sanitized action output through Atlassian's AI platform and Atlassian-managed LLM subprocessors (see Section 8).
- Performs readiness checks, request creation, cancellation, Project Hub views, cleanup, and read-only multi-issue Rovo triage (**`ContextGate Triage`**, `actionVerb: GET`, 1–5 explicitly selected issues) **on demand** when invoked by an authenticated Jira user.
- **Note on Rovo availability:** `ContextGate Triage` is available only on Atlassian Cloud plans that include Rovo (Standard, Premium, Enterprise); it is unavailable on Jira Cloud Free plans, where the Issue Panel and Project Hub remain available.
- Runs **one** private daily Forge `scheduledTrigger` (`privacy-sync-trigger`, `interval: day`, `timeoutSeconds: 120`) solely to execute Atlassian Personal Data Reporting, active-account refresh, closed-account erasure/anonymization, and 90-day retention migration.
- **Never** automatically grants, edits, or removes Jira or Confluence permissions.

This policy describes the actual technical data handling implemented in this deployed ContextGate release. It is an operational transparency document and does **not** constitute legal advice or assert independent compliance certifications (such as SOC 2, ISO 27001, or HIPAA).

---

## 2. Manifest Scopes & Data Accessed

ContextGate declares **9 least-privilege Atlassian Forge scopes** in `app/manifest.yml`:

| Scope | Execution Context | Exact APIs Called in Production Release `3.4.0` *(unchanged from `v3.3.0`)* | Purpose |
|---|---|---|---|
| `storage:app` | Forge backend | `@forge/kvs` Custom Entities (`access-request`, `privacy-state`), plain KVS privacy sync keys (`sweep:acc`, `priv:acct:*`), and Forge Secret Storage (`sys:action-ref-key`) | Store opaque access-request tracking records, atomic sync lease/checkpoint state, temporary cross-page sweep accumulator, per-account reporting watermarks, and the installation-local signing key for short-lived `actionRef` tokens. (`ContextGate Triage` performs **read-only** `queryByIssue` reads only and never initializes `sys:action-ref-key`.) |
| `read:jira-work` | `asUser()` only | `GET /rest/api/3/issue/{id}?fields=summary,description,issuelinks,assignee,reporter,project,security`, `GET /rest/api/3/issue/{key}?fields=summary,description,issuelinks,assignee,reporter,project,security,priority,duedate` (Rovo triage only), `GET /rest/api/3/issue/{id}?fields=project`, `GET /rest/api/3/issue/{id}?fields=project,issuelinks,description,assignee`, `GET /rest/api/3/myself` (Rovo caller check), `GET /rest/api/3/serverInfo`, `GET /rest/api/3/issue/{id}/remotelink`, `GET /rest/api/3/issue/{id}/comment?orderBy=-created&startAt=...&maxResults=...` (max 2 pages / 100 latest visible comments), `POST /rest/api/3/search/jql`, `GET /rest/api/3/mypermissions` | Verify caller identity/browse/admin permissions, determine site host, discover same-site links from descriptions/remote links/comments/`issuelinks`, read transient `priority`/`duedate` for deterministic triage ranking, and revalidate live project membership, live assignee binding, and viewer-authorized link visibility in Project Hub and cleanup. |
| `read:jira-user` | `asUser()` & `asApp()` | `asUser()`: `assignee.accountId`, `assignee.displayName`, `assignee.active`, `reporter.accountId`, `reporter.displayName` returned by `GET /rest/api/3/issue/{id}`. `asApp()`: `GET /rest/api/3/user/bulk?startAt=...&maxResults=50&accountId=...` (sequential batches of `<= 50` IDs with bounded pagination; inspects `accountId` and strict boolean `active` only). | Identify the current assignee/reporter, display the assignee's name transiently, block closed/inactive accounts from new requests, and safely refresh `status: 'updated'` accounts without persisting profile fields or triggering unsupported erasures. |
| `read:permission:jira` | `asApp()` (viewer-gated) & `asUser()` | `POST /rest/api/3/permissions/check` (`asApp`), `GET /rest/api/3/mypermissions` (`asUser`) | Check whether the saved assignee can browse the primary issue and viewer-authorized linked Jira issues; check caller's `BROWSE_PROJECTS` and `ADMINISTER_PROJECTS` permissions. |
| `write:jira-work` | `asUser()` only | `POST /rest/api/3/issue/{id}/comment` (opt-in only) | Post a strictly neutral, audience-safe Jira comment when a user explicitly checks the comment option while submitting an access request. ContextGate never edits or deletes Jira comments. |
| `read:confluence-content.permission` | `asApp()` (viewer-gated) & `asUser()` | `POST /wiki/rest/api/content/{id}/permission/check` | Check whether the current assignee has `read` permission on discovered supported Confluence pages (`asUser()` when viewer is the assignee; `asApp()` only after `asUser()` confirms the viewer can read the page). |
| `read:page:confluence` | `asUser()` only | `GET /wiki/api/v2/pages/{id}` | Verify viewer read authorization before any cross-user check or Project Hub Confluence request display, and retrieve transient display metadata (`title`, `spaceId`, `ownerId`/`authorId`) for authorized viewers only. Never called via `asApp()`. |
| `read:space:confluence` | `asUser()` only | `GET /wiki/api/v2/spaces/{id}/permissions?limit=50` (max 5 unique spaces per evaluation) | Identify a suggested individual Confluence space administrator (or detect group-based administration without enumerating group members) when a page is confirmed restricted. |
| `report:personal-data` | `asApp()` (daily scheduler) | `POST /app/report-accounts` via `api.asApp().requestAtlassian` (sequential batches of `<= 90` accounts) | Report oldest unrefreshed `accountId` retrieval timestamps on Atlassian's `Cycle-Period` (default 7 days), inspect `Cycle-Period` and `Retry-After` headers, detect `closed` / `updated` accounts, and trigger erasure or refresh. |

**Data NOT accessed, stored, or collected by ContextGate:**
- User email addresses, passwords, phone numbers, avatar URLs, or billing/payment data. *(Profile attributes such as `emailAddress` and `avatarUrls` incidentally returned by Jira's `/rest/api/3/issue/{id}`, `/rest/api/3/myself`, or `/rest/api/3/user/bulk` endpoints are immediately ignored/discarded and never persisted, returned to Rovo, or logged; `displayName` is used only transiently in memory and sanitized output.)*
- Confluence page bodies, attachments, macros, comments, or restriction lists (`/restriction*`).
- Jira worklogs, attachments, or hidden comments outside the invoking user's native Jira visibility.
- Blog posts, whiteboards, databases, or folders in Confluence (classified as unsupported types without fetching content).
- External/third-party URLs (skipped without outbound requests).
- Free-text user notes on access requests.

---

## 3. Persisted Data vs. Transient Processing

### A. Data Processed Transiently (NOT Stored in ContextGate Storage)

Processed strictly in memory during an invocation and **never** persisted to Forge KVS or written to ContextGate logs:
- Jira issue `summary`, `description` ADF, and visible Jira comments (up to 100 latest comments traversed for same-site links).
- Jira `security` metadata, remote link payloads, and `issuelinks`.
- Jira `assignee.displayName`, `reporter.displayName`, `priority`, `duedate` (Rovo triage only), and any profile fields returned by `/rest/api/3/user/bulk`.
- `ContextGate Triage` read-only action outputs (authorized issue keys, links, `priority`, `duedate`, sanitized authorized titles, assignee display names with `accountId` omitted, readiness statuses, coverage counts, and authorized tracked-request statuses — **never** stored by ContextGate).
- Confluence page `title`, `spaceId`, `ownerId`, `authorId`, and space permission entries (used solely for viewer-authorized display and `SUGGESTED_ONLY` role-based contact guidance; third-party `accountId` values are omitted from frontend `suggestedContact` DTOs).
- Live permission verification verdicts and computed `overallStatus` rollups (recomputed live on every check; never cached).
- Encrypted, HMAC-authenticated `actionRef` tokens (AES-256-GCM + HMAC-SHA256, 15-minute TTL, bound to `viewerAccountId`, `issueId`, `targetAssigneeAccountId`, `resourceType`, and `resourceId`).
- One ephemeral per-container in-memory cache (`siteHostCache`) mapping `cloudId` to the site's HTTPS hostname (lost when the Forge container recycles).

### B. Data Persisted in Forge-Hosted Storage (`storage:app`)

ContextGate persists data **only** inside Atlassian Forge's hosted storage for the installation:

1. **Forge KVS Custom Entity: `access-request`** (created only when a user submits an access request; uniform **90-day hard TTL** of `7,776,000` seconds from `createdAt`):
   - **Record key:** `slot:<sha256(issueId|resourceType|resourceId|targetAssigneeAccountId)>` (deterministic hash key; one active slot per tuple).
   - **Indexes:** `by-issue` (`issueId`, `updatedAt`), `by-project` (`projectId`, `updatedAt`), `by-requester` (`requesterAccountId`, `updatedAt`), `by-assignee` (`targetAssigneeAccountId`, `updatedAt`), and default `by-key`.
   - **Stored attributes (all 15):** `requestId`, `issueId`, `projectId`, `resourceType`, `resourceId`, `targetAssigneeAccountId`, `requesterAccountId` (or non-personal sentinel `ERASED_USER` after requester erasure), `status` (`OPEN`, `REVERIFIED_RESOLVED`, `SUPERSEDED`, `CANCELLED`), `supersededReason` (or `NONE`), `version`, `commentState`, `jiraCommentId` (or `NONE`), `createdAt`, `updatedAt`, `resolvedAt` (or `NONE`).
   - **Code-enforced exclusion list:** Rejects `title`, `displayTitle`, `summary`, `body`, `note`, `url`, `canonicalUrl`, and `sources` at serialization time.

2. **Forge KVS Custom Entity: `privacy-state`** (zero custom indexes; accessed solely by singleton keys):
   - `lease:sync`: Atomic owner-verified mutex (`recordType: 'LEASE'`, `runId`, ISO-8601 `expiresAt`, `erasureEpoch: 0`, `version`, `payloadJson`).
   - `checkpoint:sync`: Durable fenced sync state (`recordType: 'CHECKPOINT'`, monotonic `erasureEpoch`, `version`, `payloadJson` containing `phase` (`SWEEPING` / `BARRIER` / `REPORTING` / `ORPHAN_CLEANUP`), `barrierIndex`, `cyclePeriodDays`, `reportRetryAfterUntil`, `refreshRetryAfterUntil`, `pendingErasures`, `pendingRefreshes`, `refreshDeferredUntil`, `reReportDueIds`, `orphanCleanupPending`, `pendingAckChunk`, `dueQueue`, `scanCursor`, `sweepStartedAt`, `lastFullSweepAt`). No raw Forge KVS pagination cursors are persisted for orphan cleanup. The singleton `checkpoint:sync` row itself does not carry a TTL because `erasureEpoch` must remain monotonic for concurrency fencing; transient queue arrays inside `payloadJson` are pruned of expired/erased accounts and emptied as runs complete.

3. **Plain Forge KVS Privacy Sync Keys:**
   - `sweep:acc`: Temporary cross-page accumulator mapping valid reportable `accountId` → `{ minCreatedAt, maxCreatedAt }` ISO timestamps during an active sweep/barrier/orphan-cleanup cycle (7-day TTL safety net; bounded to `<= 2,000` accounts and `<= 180 KB` JSON; invalidated immediately upon authoritative closed-account reporting/erasure across all phases including `REPORTING`, and deleted upon cleanup completion or overflow).
   - `priv:acct:<accountId>`: Per-account reporting watermark `{ lastReportedAt, nextReportDueAt, lastRefreshedAt, expiresAt }` with TTL **strictly capped to the remaining lifetime of the account's newest active `access-request` record** (`<= 90` days from `createdAt`, re-capped on subsequent sweeps if longer-lived records are removed). Live active indexes are re-verified before both `/app/report-accounts` submission and `pendingAckChunk` watermark writes so erased, expired, or Project-Admin-cleaned accounts are never re-reported or resurrected. Deleted on closed-account erasure and purged during the dedicated `ORPHAN_CLEANUP` phase after complete sweeps (re-verifying live indexes before deletion so concurrent request creation is protected).

4. **Forge Secret Storage:**
   - One installation-local random 32-byte (64-hex-character) secret key named `sys:action-ref-key`, generated lazily with `FAIL_IF_EXISTS` to encrypt and authenticate `actionRef` tokens.

---

## 4. Personal Identifiers

The **only** personal identifiers persisted by ContextGate are Atlassian **`accountId` strings** (`targetAssigneeAccountId`, `requesterAccountId`, active `priv:acct:<accountId>` watermarks capped to active record lifetimes and pruned once orphaned, and transient in-flight `sweep:acc` / `checkpoint:sync` queue entries until drained or expired).

- Unsupported sentinel `"unknown"` and anonymized sentinel `"ERASED_USER"` are rejected from persistence on request creation and excluded from Personal Data Reporting.
- Display names, email addresses, avatars, and other profile details are **never** stored in Forge KVS or written to operational logs. When `ContextGate Triage` is invoked in Rovo Chat, sanitized authorized assignee display names (with `accountId` omitted) are returned in the read-only action output and are governed by Atlassian Rovo's conversation handling described in Section 8.
- Operational logs contain **zero** personal identifiers.

---

## 5. Processing Purposes

ContextGate processes the data above solely to:
1. Verify whether a Jira issue's current assignee has read access to the primary issue and discovered same-site linked Jira issues and Confluence pages.
2. Enforce viewer-gated confidentiality and redact restricted resource metadata from unauthorized viewers.
3. Track governed access requests (preventing duplicate open requests, tracking lifecycle status, and verifying resolution upon re-check).
4. Post an optional, user-initiated, neutral Jira comment when explicitly opted in by the requester.
5. Provide a neutral, project-scoped request management view (**Project Hub**) and Project Admin KVS-only cleanup control.
6. Perform automated Atlassian Personal Data Reporting, active-account freshness verification, closed-account erasure/anonymization, and 90-day retention enforcement.

ContextGate does **not** use customer data for advertising, profiling, analytics monetization, or AI/ML model training.

---

## 6. Optional Jira Comments

When submitting an access request, the user may optionally check **"Also post audience-safe Jira comment"** (unchecked by default):
- Posted via `api.asUser()` on the requesting user's behalf (`POST /rest/api/3/issue/{id}/comment`, zero automatic retries).
- Fixed neutral ADF template containing **only** `Ref: <requestId>`, a Jira `@mention` of the current assignee's `accountId`, and a generic phrase (`a linked Confluence page`, `a linked Jira issue`, or `this primary Jira issue`).
- **Never** includes Confluence page titles, URLs/slugs, space names/keys, linked Jira issue keys/summaries, numeric `resourceId` values, restriction error keys, or free-text notes.
- Unverified suggested contacts are **not** `@mentioned`.
- **Audience & delivery notice:** Visible to every user who can browse that Jira issue (which may be broader than a restricted linked page's audience). ContextGate does **not** verify notification delivery.
- **Storage & deletion:** Native Jira Cloud data governed by site permissions and retention; ContextGate never edits or deletes Jira comments, including during Project Hub cleanup or automated erasure.

---

## 7. Permission Enforcement, Confidentiality & Closed-Account Guards

- **Fail-closed trusted context binding:** Caller identity and issue/project IDs are derived exclusively from Forge's server-provided `req.context`. Strict payload allowlists reject forged `issueId`, `projectId`, `accountId`, `resourceId`, `siteUrl`, and `note` fields.
- **Viewer authorization gate (`asUser()` first):** Every issue resolver confirms `asUser()` `GET /rest/api/3/issue/{id}` returns `200 OK` before calling Forge KVS or any `asApp()` API. Non-assignee `asApp()` cross-user checks run only after `asUser()` confirms the viewer can read the target resource. Links found only in visibility-restricted Jira comments skip `asApp()` cross-user probing for non-assignees.
- **Unified output redaction & hidden-resource confidentiality:** Restricted items strip `resourceId`, `canonicalUrl`, `reasonKey`, `suggestedContact`, and comment provenance (`sources: ["linked_context"]`), and frontend `suggestedContact` DTOs omit unused third-party `accountId` values. Both Issue Panel and Project Hub require live `asUser()` visibility/authorization on the linked Jira issue or Confluence page before displaying tracked requests (zero requester, Project Admin, or undiscovered-link assignee bypasses; raw hidden KVS counts are withheld). Project Hub never hydrates Confluence titles, linked Jira keys/summaries, or raw resource IDs.
- **Restricted `asApp()` surface:** Strictly limited to `POST /rest/api/3/permissions/check`, `GET /rest/api/3/user/bulk` (active/erasure verification only), `POST /wiki/rest/api/content/{id}/permission/check`, and `POST /app/report-accounts`. Never performs `asApp()` page retrieval, restriction-list inspection, issue GET existence probing, or JQL search.
- **Closed-account recreation guards:** Rejects `"unknown"` and `"ERASED_USER"` sentinels; suppresses `actionRef` and blocks creation when `assignee.active === false`; verifies active Jira user status via `asApp()` `GET /rest/api/3/user/bulk` **after** reading monotonic `erasureEpoch`; bundles cross-entity atomic `check('checkpoint:sync', erasureEpoch)` + `set(access-request)` (re-validating both epoch and directory on conflict, rolling back cleanly if erasure advances). Active Jira users without a Confluence license remain eligible for Confluence access requests.
- **Lease-fenced background mutations:** Every destructive worker mutation (`deleteRequestRecord`, `scrubErasedRequester`, `backfillRequestTtl`), checkpoint save, and privacy-state plain-KVS write/delete (`sweep:acc`, `priv:acct:*`) is atomically fenced against `lease:sync` ownership (`runId`). Owner-verified release in `finally` never removes another worker's live lease.
- **Known operational boundaries (transparency):**
  - Users who already hold read access to a linked resource and native Jira permissions to edit links or reassign issues can learn the binary readiness status for the current assignee. During assignee self-check (`viewerIsAssignee === true`), Confluence's native `asUser()` `POST /wiki/rest/api/content/{id}/permission/check` distinguishes existing restricted pages (`CONFIRMED_RESTRICTED`, metadata redacted) from non-existent IDs (`NOT_FOUND_OR_INACCESSIBLE`) without `asApp()` calls.
  - Because Forge KVS and Jira REST lack distributed 2PC, a narrow race window exists between live Jira checks and subsequent KVS mutations; comment timeouts produce `UNCERTAIN_TIMEOUT` with zero automatic retries.
  - **At-least-once privacy reporting window:** Because Atlassian's `POST /app/report-accounts` API does not support two-phase commit, a process crash or lease loss between receiving HTTP `200`/`204` and committing `checkpoint:sync` cannot be eliminated client-side. ContextGate uses safe **at-least-once** recovery (not exactly-once): uncheckpointed chunks remain in `dueQueue` with unchanged oldest `createdAt` timestamps for retry on the next daily run (zero lost erasures/updates), obsolete expired entries are pruned before reporting or recreating watermarks, and `pendingAckChunk` flushes idempotently within budget on restart.
  - **Workload ceiling, checkpointed resumption & orphan-scan bounds:** Hard caps bound `sweep:acc` (`<= 2,000` distinct active accounts and `<= 180 KB` JSON) and `checkpoint:sync` (`<= 200 KB` JSON), and all sweep/barrier/report/flush/orphan loops enforce the `90s` soft budget (`120s` hard timeout). Watermark barrier reads use Forge KVS `batchGet` (`<= 25` keys/call, with bounded-concurrency fallback) and checkpoint monotonic `barrierIndex` progress so high KVS latency resumes cleanly across daily runs without livelock. Interrupted orphan cleanup enters a dedicated `ORPHAN_CLEANUP` phase with a fresh budget on the next daily run (without persisting unstable raw Forge KVS cursors). **Unavoidable Forge basic-KVS scalability boundary:** because Forge basic KVS list queries (`limit <= 20`) do not support stable persisted pagination cursors, if a tenant simultaneously holds `> 2,400` `priv:acct:*` keys or live KVS latency prevents scanning past lexicographically earlier active keys within a dedicated 75-second budget with zero deletions, `ORPHAN_CLEANUP` releases back to `SWEEPING` so future reporting cycles are never stalled; any unreachable orphaned watermarks expire automatically at their capped `<= 90`-day TTL, while closed accounts are always erased directly by key in Phase 1. Exceeding the hard `sweep:acc` cap fails closed, clears `sweep:acc`, and does not emit partial reports.
  - **Persistent error / stuck-queue boundary:** If a downstream API or KVS record remains persistently malformed or conflicted across runs, affected `accountId`s remain queued in `checkpoint:sync` (`pendingErasures` / `pendingRefreshes`) until the underlying record expires (where obsolete refresh entries are pruned) or the condition resolves.
  - Coarse pagination cursor indicators (`hasMore` / `nextCursor`) can appear when a project contains more than 20 raw records in a KVS partition.

---

## 8. Forge-Hosted Storage, Rovo Conversation Handling & External Data Transfers

- **Zero external data transfers by ContextGate:** ContextGate declares **no** `external:` permissions, **no** `webtrigger` modules, and **no** outbound `fetch` calls. All API requests stay inside Atlassian Cloud (`@forge/api`).
- **ContextGate-controlled storage vs. Atlassian Rovo conversation handling:**
  - **ContextGate-controlled storage & logs (`storage:app` & Forge logs):** ContextGate stores **zero** Rovo prompts, chat messages, triage reports, issue summaries, page titles, `priority`, or `duedate` values in Forge KVS. The `triage-work-items-readiness` `GET` action performs zero writes to Forge KVS, zero secret initialization, and zero Jira/Confluence mutations. ContextGate operational logs record only allowlisted non-PII aggregate counts (see Section 9).
  - **Atlassian-managed Rovo platform & subprocessor handling:** When a user invokes `ContextGate Triage` in Rovo Chat, the user's prompt and the sanitized, authorized action output returned by `triage-work-items-readiness` enter **Atlassian Rovo's platform-controlled processing**. Per Atlassian's published Rovo privacy and trust documentation:
    - User inputs and agent outputs are retained in the user's **Rovo Chat conversation history** (governed by Atlassian product and organization deletion controls) and are retained by Atlassian for **30 days** for safety, security, and abuse/debugging monitoring.
    - Atlassian may route Rovo inference to **Atlassian-managed third-party LLM subprocessors** (such as OpenAI, Google, and Anthropic via AWS Bedrock, listed on Atlassian's Data Subprocessors page) operating under **Zero Data Retention (ZDR)** agreements that prohibit storing customer data or using it to train their models, unless the customer organization restricts processing exclusively to Atlassian-hosted models.
    - Atlassian may use de-identified, aggregated metadata to fine-tune open-source models strictly within Atlassian's own infrastructure subject to organization data-contribution settings.
    - Rovo data residency aligns with the host Jira/Confluence product region.
    - ContextGate does **not** control Atlassian Rovo's internal conversation storage, retention, subprocessor routing, LLM natural-language rendering, or deletion mechanics.
- **Storage hosting & residency:** All persisted ContextGate entities, privacy sync keys, and `sys:action-ref-key` reside exclusively in Atlassian Forge-hosted storage (`storage:app`). Encryption at rest, tenant segregation, backups, and data residency handling are governed by Atlassian under Forge (see [Atlassian Forge Data Residency](https://developer.atlassian.com/platform/forge/data-residency/) and [Atlassian Privacy Policy](https://www.atlassian.com/legal/privacy-policy)).

---

## 9. Operational Logs

Structured JSON logs are emitted exclusively through `app/src/security/logger.js` to Atlassian Forge logging:

- **Allowlisted keys only:** `timestamp`, `level`, `event`, `resolver`, `requestId`, `status`, `httpStatus`, `durationMs`, `apiCallCount`, `errorCode`, `overallStatus`, `discoveryStatus`, `phase`, `erasedCount`, `scrubbedCount`, `refreshedCount`, `reportedCount`, `batchCount`, `backfilledCount`, `deletedExpiredCount`, `scannedPages`, `cyclePeriodDays`, `pendingErasuresCount`, `pendingRefreshesCount`, `dueQueueCount`, `orphanScannedPages`, `orphanDeletedCount`, `orphanCleanupStatus`, `selectedCount`, `omittedCount`, `invalidCount`, `readyCount`, `actionRequiredCount`, `needsVerificationCount`, `inaccessibleCount`.
- **Automatic sanitization:** Non-allowlisted keys are dropped. Strings over 120 characters or matching sensitive patterns (URLs, `atlassian.net/`, token formats, 64-hex secrets, authorization/cookie headers, `"title"`, `"summary"`, `"body"`) are replaced with `[REDACTED]`.
- **Excluded from logs:** `accountId` values, display names, email addresses, URLs, page titles, issue keys/summaries, descriptions, comments, `slotKey`, `runId`, raw API error bodies, and secrets.
- **Log retention:** Operational logs are retained by Atlassian Forge for **30 days** in the Forge Developer Console and CLI (`forge logs`), with a **14-day** query window for programmatic App Logs Export API access, under Atlassian's Forge logging policies.

---

## 10. Retention, Automated Reporting & Deletion

1. **Uniform 90-Day Hard Retention Cap (`7,776,000` seconds):**
   - Applies uniformly from `record.createdAt` to **all** `access-request` states (`OPEN`, `REVERIFIED_RESOLVED`, `SUPERSEDED`, `CANCELLED`).
   - Non-reopen updates preserve the **exact remaining TTL in `SECONDS`** (if remaining time is `<= 0`, maintenance rewrites are refused).
   - Logical expiry is enforced strictly on reads via `MetadataField.EXPIRE_TIME` (plus `createdAt + 90d <= now` fallback). Forge's asynchronous TTL deletion may take **up to 48 hours** after expiry; expired-but-unswept slots reopen cleanly via `version + requestId` CAS and are still included in erasure searches.
   - Pre-upgrade legacy records lacking `expireTime` are migrated during the daily sweep (`<= 25` backfill writes/run: `< 90d` backfilled with exact remaining `SECONDS` preserving `updatedAt`; `>= 90d` deleted).
2. **Automated Daily Privacy API Sync (`report:personal-data`):**
   - Daily `scheduledTrigger` (`interval: day`, `timeoutSeconds: 120`, 90s soft budget) aggregates the **oldest unrefreshed retrieval timestamp (`min(createdAt)`)** across a **complete** sweep (never emitting partial-page reports; never inflating timestamps from `updatedAt`; excluding `"unknown"` and `"ERASED_USER"`).
   - Submits sequential batches of `<= 90` accounts to `POST /app/report-accounts`, honoring Atlassian's `Cycle-Period` header (clamped `[1, 30]` days; **defaults to `7` days** when absent) and `Retry-After` on `429`/`503` (24-hour fallback). Malformed or unexpected responses (including unrelated `accountId`s) fail closed without erasing unrelated accounts.
   - **`status: 'closed'` (authoritative erasure-first, even during `Retry-After` backoff):** Exclusively triggered by authoritative `POST /app/report-accounts` `status: 'closed'` responses. Queries `by-assignee` and `by-requester` **including expired-but-physically-present records**. Deletes **all** assignee records (removing both `targetAssigneeAccountId` and hash-derived `slotKey`); deletes terminal and expired requester records; scrubs unexpired `OPEN` requester records to non-personal sentinel **`ERASED_USER`** (preserving exact remaining `SECONDS` TTL; non-admin `canCancel` becomes `false` and non-admin cancel returns `403`, while Project Admin cancellation/cleanup is retained). Deletes `priv:acct:<accountId>`, removes the closed `accountId` from all checkpoint queues (`pendingErasures`, `pendingRefreshes`, `pendingAckChunk`, `dueQueue`), and increments `erasureEpoch` only after both indexes return `0` matching rows.
   - **`status: 'updated'`:** Checks `asApp()` `GET /rest/api/3/user/bulk?startAt=...&maxResults=50&accountId=...` (`<= 50` IDs/batch with bounded pagination), discards all profile fields, validates strict boolean `active`, and advances `lastRefreshedAt`/`nextReportDueAt` (with TTL capped to active records, or deletes the watermark if no active records remain). Distinguishes inactive Jira accounts (`active: false`) from globally closed Atlassian accounts without destroying valid requests while preserving normal Privacy API reporting so authoritative `closed` status triggers erasure. Defers omitted rows, singleton or batch HTTP `404`, incomplete paginated responses (`isLast: false`), missing/non-boolean `active`, conflicting duplicates, `429`, and transient/malformed responses without triggering unsupported erasure. Omitted/`404` accounts receive a per-account `refreshDeferredUntil` backoff (`cyclePeriodDays`) to avoid daily retry churn, while durable `reReportDueIds` ensures scheduled `POST /app/report-accounts` reporting never escapes even across multi-run `PARTIAL_SWEEP` invocations.
   - **Orphaned watermark cleanup:** Only after a **complete** sweep and barrier (never after an incomplete scan), runs in a dedicated `ORPHAN_CLEANUP` phase (after any due reports finish, or with a fresh full budget on the next daily run if interrupted), scanning `priv:acct:*` keys using strictly ephemeral in-invocation cursors (`<= 120` pages of `<= 20` keys = `2,400` keys per run; **zero persisted KVS cursors**), re-verifying live indexes with bounded concurrency to protect concurrent request creation, and deleting orphaned watermarks with no remaining active `access-request` records. Reports `PARTIAL_CLEANUP` and aggregate non-PII log metrics (`orphanScannedPages`, `orphanDeletedCount`, `orphanCleanupStatus`) whenever truncated/interrupted, releasing back to `SWEEPING` if a dedicated run makes zero deletions so reporting is never stalled. Also re-caps existing active watermarks whose TTL exceeds the account's newest active request expiration.
3. **Project Admin Saved Request History Cleanup:** Users holding `ADMINISTER_PROJECTS` can run **Clear Saved Request History** in Project Hub (explicit confirmation; up to 20 records/run): deletes verified same-project ContextGate records, migrates moved-issue records, conservatively retains hidden/inaccessible/deleted-indistinguishable records, and **never modifies or deletes Jira comments**.
4. **App Uninstallation:** When a site administrator uninstalls ContextGate, Forge-hosted app storage (`access-request`, `privacy-state`, `sweep:acc`, `priv:acct:*`, `sys:action-ref-key`) is **soft-deleted and retained for 28 days** from original uninstallation (**21-day** recovery request window). Reinstalling creates a separate installation and does not auto-restore data or reset the 28-day window.
5. **Jira Comments:** Native Jira Cloud data governed by site permissions and retention; never edited or deleted by ContextGate.

---

## 11. Shared Responsibility Model

- **Atlassian (Platform Provider):** Secures the Forge runtime and network isolation, encrypts Forge-hosted storage at rest, isolates tenant data, manages platform backups and data residency mechanics, retains Forge logs for **30 days**, enforces the **28-day** uninstall soft-delete (**21-day** recovery window), and executes up to **48-hour** async TTL deletion.
- **App Developer (ContextGate):** Maintains application source code, enforces least-privilege scopes (9 scopes), minimizes stored fields, implements authorization/redaction/concurrency/closed-account controls, operates daily Privacy API sync/erasure/retention migration, avoids external data transfers, and maintains this policy.
- **Customer / Site Administrator:** Manages Atlassian Cloud user accounts, Jira/Confluence permissions and Issue Security Levels, optional Jira comment visibility/deletion, Project Hub cleanup executions, and app installation/uninstallation decisions.

---

## 12. Changes & Privacy Contact

If ContextGate's data access, manifest scopes, storage schema, retention, or external transfer behavior changes in a future version, this policy will be updated alongside that release.

- **Confidential Privacy & Data Requests:** [`contextgate.privacy@gmail.com`](mailto:contextgate.privacy@gmail.com)
- **Public Non-Sensitive Support Issues:** [https://github.com/Naveen-Ayyavoo/contextgate-support/issues](https://github.com/Naveen-Ayyavoo/contextgate-support/issues) *(public — do **not** post personal data, `accountId` values, emails, names, tenant URLs, issue keys, restricted page titles, private logs, screenshots with customer data, or secrets)*
