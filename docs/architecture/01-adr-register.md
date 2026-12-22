# Architecture Decision Records (FPF `C.32.PAD` / `C.32.ADR` Register)

**Carrier:** `docs/architecture/01-adr-register.md`  
**Intended Readers:** Solo developer (ECC implementation planning), security reviewers, Codegeist 2026 judges  
**Status:** **Frozen for ECC Implementation Planning** (Selectively revised 2026-12-18 via `B.5.RR` / `SYSE.6` to close independent review gaps G1–G10 while preserving core architectural decisions and Dec 18 live verification evidence; personal identifiers redacted)

---

## ADR-001: On-Demand Dual-Context Modular Monolith Over Async Event Cache {#adr-001}

- **Decision Question:** Which software arrangement and runtime/data boundary (`SYSE.6:4.4`) should coordinate context discovery, permission checking, and UI rendering within Forge?
- **Options Considered:**
  1. *Client-Only (`@forge/bridge` + `asUser()`)* — No backend resolver or storage.
  2. *Event-Driven Async Cache (`avi:jira:updated:issue` + Async Queue + KVS readiness snapshots)* — Precomputes readiness on Jira edits.
  3. *On-Demand Dual-Context Modular Monolith (Selected)* — Single Forge deployment with UI Kit 2 calling a structured backend resolver (`guard → discovery → verification → unified redacting projector`) and using Forge KVS Custom Entity Store strictly for governed access-request records.
  4. *Full Multi-Surface + Rovo + MCP Suite on Day 1* — Builds all optional tracks upfront.
- **Decision Outcome:** **Select Option 3 (On-Demand Dual-Context Modular Monolith).**
- **Live Evidence Basis:**
  - Live Forge probe (`context-feasibility-probe`) completed full E1 + E2 + E3 checks in ~1–2 seconds per issue on Node.js 26.x without queues or caching.
  - E1/E2 proved proactive cross-user checks require backend `asApp()`, ruling out Option 1.
  - E6 proved `asApp()` metadata must be viewer-gated via `asUser()`, ruling out unvalidated cached snapshots in Option 2.
- **Selective Revision (`G9` — Reliability & Consumption Budgets):**
  - Bound every synchronous resolver run to an **18s soft execution deadline** (inside Forge's documented 25s UI resolver timeout), **4s per-request timeout**, **≤55 REST calls**, bounded concurrency (`4`), max 1 idempotent read retry, and zero retries on mutating comment POSTs.
  - **Pricing clarification:** Staying within `$0` relies on Forge's monthly free usage allowance per Developer Space (compute GB-seconds, KVS reads/writes, Logs writes) — **Runs on Atlassian** eligibility does NOT guarantee zero billing. On-demand execution (zero background triggers) keeps consumption far below free-tier thresholds.
- **Accepted Losses:**
  - Checking readiness requires opening the Jira issue panel (or clicking "Re-verify"); no passive board badges or background assignment triggers in MVP.
  - Issues exceeding caps (>20 Confluence pages, >20 linked Jira issues, >100 latest comments, or 18s soft deadline) return explicit partial results (`NEEDS_VERIFICATION`, never `READY`).
- **Confirmation & Verification:** Latency test on `issue 10023` (`MOBL-2`) completes under 3 seconds; Forge invocation count is 0 when the panel is not opened; timeout/deadline unit tests prove partial results never return `READY`.
- **Reopen Condition:** Reopen only if live testing shows p95 verification latency exceeds 8 seconds on representative issues (≤15 links) or if Atlassian introduces a native Jira-Confluence permission-change event stream.

---

## ADR-002: Decoupled Authoritative Permission Verification + Symmetric Viewer Gate + Assignee Self-Verification {#adr-002}

- **Revision History:**
  - **2026-12-18 (Rev 1):** Revised via `SYSE.6` after live manual verification on synthetic Confluence page `4161537` and Jira issues `10023`/`47661`.
  - **2026-12-18 (Rev 2 — Selective Revision `G1`, `G3`, `G6`, `G7`):** Enforced symmetric viewer authorization gating across **both** Jira and Confluence (banning `asApp()` Jira existence probing), added primary Jira issue assignee verification, scoped Confluence metadata hydration strictly to Confluence pages (`GET /wiki/api/v2/pages/{id}`), and prohibited inferring product license status solely from `404` user-not-found errors.
- **Decision Question:** How should the app determine whether a Jira assignee can access the primary Jira issue, linked Jira issues, and linked Confluence pages — including human-only restricted Confluence pages where `asApp()` page retrieval returns HTTP `404` — without exposing unauthorized verdicts or creating permission oracles?
- **Options Considered:**
  1. *Gate Confluence `permission/check` behind `asApp()` page retrieval (`GET /wiki/api/v2/pages/{id}`), or downgrade verdicts when `asApp()` page retrieval returns `404`.* (Rejected — proven unnecessarily pessimistic by Dec 18 `4161537` evidence.)
  2. *Infer effective permissions from `GET /wiki/rest/api/content/{id}/restriction/byOperation` or Jira `GET /rest/api/3/user/permission/search`.* (Rejected — incomplete restriction lists ignore ancestor/space/group/license rules; `user/permission/search` produced a live false positive on `issue 47661`.)
  3. *Use `@forge/api` `authorize().onConfluenceContent(id).canRead()` for cross-user checks.* (Rejected — confirmed live and in SDK source to evaluate the invoking user, NOT the target assignee.)
  4. *Decoupled Authoritative Permission Endpoints + Symmetric Viewer Gate (Jira & Confluence) + Primary Issue Check + Assignee `asUser()` Self-Verification (Selected)* — Require viewer `asUser()` authorization BEFORE invoking `asApp()` cross-user checks for **both** Jira issues (primary + `issuelinks`) and Confluence pages (`GET /wiki/api/v2/pages/{id}`). Call `POST /rest/api/3/permissions/check` and `POST /wiki/rest/api/content/{id}/permission/check` independently of `asApp()` content retrieval, NEVER downgrading an explicit `200 OK` verdict due to `asApp()` page GET `404`, and NEVER calling `asApp()` Jira `GET /issue/{id}` to probe existence of resources the viewer cannot read.
- **Decision Outcome:** **Select Option 4.**
- **Live Evidence Basis (2026-12-18):**
  - **E1 Manual Proof (`page 4161537`, human-only restriction excluding app principal):** `asApp()` page retrieval, restriction retrieval, and page operations all returned **HTTP `404`**, yet `asApp()` `POST /wiki/rest/api/content/4161537/permission/check` independently returned **HTTP `200`**: `hasPermission: true` for the owner and `hasPermission: false` (`content.permission.check.user.no.content.permission`) for an excluded user (User C).
  - **E1 SDK + Live Proof:** `authorize().onConfluenceContent(id).canRead()` evaluates only the invoking user, not the target assignee.
  - **E1 Automated Proof:** `POST /wiki/rest/api/content/{id}/permission/check` (`asApp()`) distinguishes `404 No user with id` (account not found in Confluence — does NOT prove license tier) from `404 Content not found` (non-existent page `999999999`).
  - **E2 Automated + Interactive Proof:** `POST /rest/api/3/permissions/check` (`asApp()`) enforced project restrictions (`project 10200`) and Issue Security Levels (`issue 47661`), confirmed interactively by `asUser()` access to `issue 10023` and denial on `issue 47661`. `GET /rest/api/3/user/permission/search` produced a false positive on `issue 47661` and is banned.
- **Accepted Losses:**
  - If `permission/check` *itself* returns `404 Content not found` while viewer `asUser()` returned `200 OK`, the verdict remains explicit uncertainty (`UNVERIFIABLE_APP_RESTRICTED`), relying on Assignee `asUser()` self-verification.
  - Non-page Confluence resource types (blogposts, whiteboards, databases, folders, space overviews) and Jira URLs outside `issuelinks` are not hydrated in MVP and are honestly classified `UNSUPPORTED_RESOURCE_TYPE` (yielding `NEEDS_VERIFICATION`, never false `READY`).
  - Non-admin `asUser()` cross-user behavior remains unverified live until Gate S2 is executed.
- **Confirmation & Verification:** Regression tests prove (a) `asApp()` page GET `404` NEVER downgrades `200 OK` `hasPermission: true/false` from `permission/check`, (b) banned APIs (`user/permission/search`, `/restriction`, `asApp()` page/issue GET, `authorize().canRead()`) are never called, (c) non-assignee viewers lacking `asUser()` access receive `UNVERIFIABLE_VIEWER_RESTRICTED` with 0 `asApp()` calls for BOTH Jira and Confluence, (d) primary Jira issue accessibility is verified for the assignee, and (e) `TARGET_USER_NOT_FOUND` copy never claims confirmed license status.
- **Reopen Condition:** Reopen if Atlassian changes Confluence's `POST /wiki/rest/api/content/{id}/permission/check` authorization semantics for `asApp()` on human-restricted pages, or if Gate S2 non-admin testing reveals an unexpected `asUser()` self-check restriction.

---

## ADR-003: Unified Output Confidentiality, Viewer-Gated Projection & Opaque Action References {#adr-003}

- **Revision History:** **Selectively revised 2026-12-18 (`G1`, `G2`)** to extend redaction from DTOs/KVS to **all secondary outputs** (Jira comments, Project Hub views, structured logs, future Rovo), replace raw client `resourceId` submission with opaque server-validated `actionRef`, omit free-text `note` in MVP, and explicitly document residual permission-oracle risk from editable links and reassignment.
- **Decision Question:** How do we prevent cross-user information leakage, secondary-output disclosure (e.g., Jira issue comments visible to broader audiences), and existence-oracle abuse when `api.asApp()` can evaluate permissions on restricted resources?
- **Options Considered:**
  1. *Return `asApp()` metadata directly to any user who can browse the parent Jira issue.* (Rejected.)
  2. *Store page titles, issue summaries, and free-text request notes in Forge KVS and echo titles in Jira comments.* (Rejected — leaks restricted metadata to broader Jira issue viewers and storage.)
  3. *Single Unified Confidentiality Policy Across All Outputs + Zero Sensitive Metadata in KVS + Opaque Server-Validated `actionRef` + Omitted Free-Text Notes (Selected)*.
- **Decision Outcome:** **Select Option 3.**
- **Live Evidence Basis:**
  - **E6 Live Proof (`page 3932161`):** `asApp()` `GET /wiki/api/v2/pages/3932161` exposed `title` and `ownerId` even when a user was denied.
  - **Dec 18 Proof (`page 4161537`):** Because `asApp()` `permission/check` succeeds even on human-only restricted pages invisible to `asApp()` page retrieval, strict symmetric viewer gating, opaque `actionRef`, and neutral Jira comments are mandatory.
- **Accepted Losses:**
  - Unauthorized viewers see redacted placeholders (`"Restricted Confluence Page"`, `"Restricted Linked Jira Issue"`), `resourceId: null`, `canonicalUrl: null`, `suggestedContact: null`, and stripped comment provenance.
  - Jira comments posted via `createAccessRequest` are intentionally neutral (referencing only the opaque `requestId` and generic resource category — never page titles, URL slugs, space keys, or restriction error keys) so they are safe for the entire Jira issue audience.
  - Free-text request notes are omitted in MVP to eliminate user-pasted confidential content in KVS and comments.
  - **Bounded Residual Risk (`G1`):** A user who *already* has read access to resource `R` AND holds Jira `EDIT_ISSUES`/`ASSIGN_ISSUES` permissions can link `R` or reassign an issue to observe the current assignee's readiness verdict for `R`. Accepted as inherent to proactive cross-user checking, bounded by Jira permissions and Jira issue audit history.
- **Confirmation & Verification:** Security tests verify zero leakage of titles, URL slugs, `resourceId`, `ownerId`, `spaceId`, issue summaries, or restricted comment provenance across DTOs, KVS records, Project Hub views, Jira comment payloads, and logs; verify forged/expired/replayed `actionRef` rejection.
- **Reopen Condition:** Never weaken this invariant; reopen only to tighten redaction if new fields or surfaces (such as Day-4 Rovo) are added.

---

## ADR-004: Concurrency-Safe Governed Remediation via Forge Custom Entities & Neutral `asUser()` Comments {#adr-004}

- **Revision History:** **Selectively revised 2026-12-18 (`G4`, `G5`, `G8`)** to replace unsafe shared array KVS keys (`req:issue:*`, `idx:project:*`) with Forge Custom Entity `access-request` and conditional `kvs.transact()`, define explicit comment-delivery states (including `UNCERTAIN_TIMEOUT`, zero false exactly-once claims), mandate pre-mutation stale-action revalidation, and separate suggested contacts from confirmed approvers.
- **Decision Question:** How should users request, track, cancel, and re-verify access to blocked context with concurrency safety, stale-action protection, honest remediation semantics, zero external servers, zero automatic permission granting, and resilience when email is disabled?
- **Options Considered:**
  1. *Jira `POST /rest/api/3/issue/{key}/notify`* (Rejected — E4 live proof: `403 Outgoing emails disabled.`).
  2. *Auto-grant via `PUT /wiki/rest/api/content/{id}/restriction`* (Rejected — violates least-privilege & `JSDCLOUD-17643`).
  3. *Unstructured KVS arrays (`req:issue:{id}` + `idx:project:{id}`)* (Rejected in Rev 2 — unsafe read-modify-write races and manual index drift).
  4. *Forge KVS Custom Entity `access-request` (Deterministic Slot Keys + Platform Indexes + Conditional `kvs.transact()`) + Pre-Mutation Live Revalidation + Neutral `asUser()` Jira ADF Comment + Suggested-Contact Guidance (Selected)*.
- **Decision Outcome:** **Select Option 4.**
- **Live & Documentation Evidence Basis:**
  - **E4 Live Proof:** `/notify` returned `403 Outgoing emails disabled.`; `POST /rest/api/3/issue/PLAT-33511/comment` with ADF `mention` returned `201 Created`; `GET /wiki/api/v2/pages/{id}` and `GET /wiki/api/v2/spaces/{id}/permissions` returned `200 OK`.
  - **Official `@forge/kvs` Docs (Verified 2026-12-18):** Custom Entities (`app.storage.entities`, under existing `storage:app` scope) support indexed queries (`by-issue`, `by-project`) and atomic conditional writes (`kvs.transact().set(..., { entityName, conditions })` with `FilterConditions.notExists()` and `equalTo()`).
- **Accepted Losses:**
  - External Jira comment creation cannot guarantee exactly-once delivery across mid-flight timeouts (`UNCERTAIN_TIMEOUT`, 0 automatic POST retries); user verifies issue comments before retrying.
  - Posting a comment does not guarantee notification delivery (especially if email is disabled or the suggested contact lacks Jira issue access).
  - Suggested contacts (`confluence_page_owner`, `confluence_space_admin`, `jira_issue_reporter`) are explicitly marked unconfirmed as approvers; group-based space admins are routed to manual native Confluence instructions without enumerating group members.
  - Access granting remains a deliberate human step in Atlassian's native UI.
- **Confirmation & Verification:** Adversarial tests verify simultaneous creation races (single winner), lifecycle conflict rejection (`409 STATE_CONFLICT`), `UNCERTAIN_TIMEOUT` handling with 0 retries, pre-mutation rejection on reassignment/link-removal/already-accessible (`409`), group-based space admin handling, and live Gate S3 KVS transaction smoke test during implementation.
- **Reopen Condition:** Reopen if Atlassian introduces a public, governed Confluence Cloud "Request Access" REST API or if Gate S3 reveals a Custom Entity transaction constraint requiring key/index adjustment.

---

## ADR-005: Cross-Product Manifest, Minimal Scopes, Custom Entity Schema & Delivery Readiness {#adr-005}

- **Revision History:** **Selectively revised 2026-12-18 (`G4`, `G9`, `G10`)** to declare `app.storage.entities` (`access-request`) under the existing `storage:app` scope (preserving the exact 8 least-privilege scopes), clarify that Runs on Atlassian eligibility does not guarantee zero billing, and add production deployment, Developer Console Sharing, and clean judge-site smoke testing.
- **Decision Question:** How should the Forge manifest declare product compatibility, storage schema, modules, and scopes to minimize judge friction, remain least-privilege, and satisfy **Runs on Atlassian**?
- **Options Considered:**
  1. *Two separate Forge apps* (Jira + Confluence).
  2. *Single cross-product Forge app with broad write/restriction/blogpost scopes + webtrigger*.
  3. *Single cross-product Forge app (`jira: required: true`, `confluence: required: false`) with 8 least-privilege scopes, `app.storage.entities` (`access-request`), zero Confluence write/restriction scopes, and zero webtriggers (Selected)*.
- **Decision Outcome:** **Select Option 3.**
- **Live & Documentation Evidence Basis:**
  - **E5 Live Proof:** `app.compatibility` passed `forge lint`, deployed to `development`, and installed across Jira + Confluence under one unified Site Installation ID; `forge eligibility` confirmed removing `webtrigger` satisfies **Runs on Atlassian**.
  - **Official Forge Docs (Verified 2026-12-18):** `app.storage.entities` uses `storage:app` (zero new scopes; supports up to 20 entities, 50 attributes, 7 indexes); production sharing links require `forge deploy -e production` + Developer Console Distribution Sharing; Forge pricing uses monthly free-tier consumption allowances independent of Runs on Atlassian status.
- **Accepted Losses:**
  - Judges approve two product connections on the same site; if Confluence is not connected, Confluence checks degrade cleanly to `CONFLUENCE_NOT_CONNECTED` (`overallStatus: NEEDS_VERIFICATION`).
  - Blogposts/whiteboards/databases are classified `UNSUPPORTED_RESOURCE_TYPE` rather than adding extra scopes (`read:blogpost:confluence`, etc.) in MVP.
- **Confirmation & Verification:** `forge lint` (`0 errors, 0 warnings`), `forge deploy -e production`, `forge eligibility` (**Eligible for Runs on Atlassian**), Developer Console Sharing enabled, and clean judge-site installation smoke test (Gate S4).
- **Reopen Condition:** Reopen if Forge CLI or Marketplace distribution changes multi-app compatibility or Custom Entity manifest syntax.

---

## ADR-006: Minimal Project Hub, Judge Demo Ergonomics & Isolated KVS-Only Cleanup {#adr-006}

- **Revision History:** **Selectively revised 2026-12-18 (`G10`)** to enforce bounded cursor pagination, live issue-to-project membership revalidation (`POST /rest/api/3/search/jql`), moved-issue isolation during cleanup (migrating moved records rather than deleting another project's active requests), and an explicit definition of cleanup as **Forge KVS-only** (never deleting posted Jira comments).
- **Decision Question:** How do we provide a minimal, leak-proof Project Hub and effortless judge demo/cleanup without requesting dangerous Confluence write/restriction scopes or violating cross-project isolation?
- **Options Considered:**
  1. *Add Confluence write/restriction scopes to production manifest for 1-click "Create Demo Page".* (Rejected.)
  2. *No demo helper at all (README only).* (Rejected.)
  3. *Minimal Project Hub (bounded paginated list of current-project requests with neutral labels only + Read-Only Simulated Scenario Preview + 60-Second Live Walkthrough Guide + Project Admin 1-Click KVS-Only Cleanup with Moved-Issue Isolation) (Selected)*.
- **Decision Outcome:** **Select Option 3.**
- **Rationale:** Keeps the Jira Issue Panel as the highest implementation priority and Project Hub minimal, avoids Confluence write scopes, prevents moved issues from leaking across projects or being destroyed by an old project's cleanup, and states honestly that posted Jira comments remain in Jira's native issue audit trail.
- **Accepted Losses:**
  - Creating a live restricted Confluence page on a brand-new judge site takes ~30 seconds of native Confluence UI clicks.
  - Cleanup clears only Forge KVS `access-request` records for issues currently belonging to (or deleted from) that project; users' posted Jira comments are untouched.
- **Confirmation & Verification:** Adversarial tests verify moved-issue exclusion in `getProjectHubData`, moved-issue preservation/re-indexing during `clearProjectRequests`, pagination cursor bounds, `ADMINISTER_PROJECTS` `403` enforcement, and zero Jira comment deletion calls.
- **Reopen Condition:** Reopen only if Codegeist rules later require automated live fixture seeding via app UI.

---

## ADR-007: Forge Privacy API Reporting, Per-Account Erasure & Uniform 90-Day Hard Retention Cap (Increment 12P) {#adr-007}

- **Date:** 2026-12-19 (**Step 1 verified live in `development`; Steps 2–6 pending**)
- **Decision Question:** How should ContextGate comply with Atlassian Forge personal data reporting and GDPR erasure requirements while preserving existing authorization, request lifecycle, concurrency, and remediation semantics, zero external egress, and **Runs on Atlassian** eligibility?
- **Decision Outcome:** **Select Option 1** — keep existing `access-request` Custom Entity and add `report:personal-data` (9 scopes total), a daily (`interval: day`) recovery-capable `scheduledTrigger` enforcing per-account `Cycle-Period` (default 7 days), primary transport `api.asApp().requestAtlassian(route'/app/report-accounts', ...)` (verified live `200 OK`, `819 ms` on 2026-12-19), active `status: 'updated'` handling via `GET /rest/api/3/user/bulk`, automated `status: 'closed'` erasure (`ERASED_USER` sentinel on `OPEN` requester records; full delete on assignee & terminal requester records), zero-index `privacy-state` entity for atomic conditional lease/fencing/`erasureEpoch`, cross-page `min(createdAt)` aggregation barrier, and a **uniform 90-day hard retention cap (`7,776,000` seconds)** from `createdAt` across all states (operator decision).
- **Full Specification & Retrospective Log:** [`docs/architecture/06-privacy-compliance-architecture.md`](06-privacy-compliance-architecture.md)
- **Step 1 Live Evidence:** [`docs/implementation/09-increment-12p-step1-live-verification.md`](../implementation/09-increment-12p-step1-live-verification.md)
- **Supersedes / Revises:** Selectively amends `ADR-001` (adds 1 daily privacy-only `scheduledTrigger`) and `ADR-005` (`8 → 9` scopes: `+ report:personal-data`). Zero Confluence write scopes, zero `webtrigger`, zero external egress.
