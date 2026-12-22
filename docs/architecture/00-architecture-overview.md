# Context Readiness — System Architecture Overview

**Date:** 2026-12-18 (Final Targeted Selective Revision — Independent Review Gaps G1–G10 Closed)  
**Project:** Atlassian Codegeist 2026 — *"Build with context. Ship with confidence."*  
**FPF Method Basis:** `A.1.STM` (System-Thinking Mantra), `A.7` (Strict Distinction), `B.5.RR` (Selective Revision), `C.32` & `C.32.P2S` (Problem-to-Structure Unfolding), `SYSE.6` & `SYSE.6:4.4` (Architecture Decision & Mechanism Comparison), `C.32.PAD` / `C.32.ADR`, `A.10` (Claim-Bound Evidence)  
**Feasibility Input:** Live automated + manual interactive verification results documented in [docs/feasibility/00-feasibility-report.md](../feasibility/00-feasibility-report.md) *(personal identifiers redacted)*  
**Review Closure:** [05-independent-review-closure.md](05-independent-review-closure.md)  
**Status:** **ARCHITECTURE FROZEN — Ready for ECC Implementation Planning** (On-Demand Dual-Context Modular Monolith, validated API findings, and revised ADR-002 preserved; targeted G1–G10 hardening applied; no application implementation started)

---

## 1. Interactive Verification Evidence (2026-12-18) & Explicitly Retained Limitations

On December 18, 2026, manual interactive verification resolved the key uncertainty around human-only Confluence page restrictions and Jira `asUser()` confirmation:

### Verified Live Evidence (Personal Identifiers Redacted)
1. **Synthetic Confluence Page `4161537` — Unrestricted Baseline:** `asUser()` and `asApp()` both returned HTTP `200`, `hasPermission: true`, and successful page retrieval.
2. **Synthetic Confluence Page `4161537` — Human-Only Restriction (owner retains access; Forge app principal excluded):**
   - `asApp()` page retrieval (`GET /wiki/api/v2/pages/4161537`), restriction retrieval (`GET /wiki/rest/api/content/4161537/restriction`), and page operations (`GET /wiki/api/v2/pages/4161537/operations`) all returned **HTTP `404`**.
   - **Critical Discovery:** Despite `asApp()` content retrieval returning `404`, **`asApp()` `POST /wiki/rest/api/content/4161537/permission/check` succeeded independently with HTTP `200`**:
     - For the **page owner**: HTTP `200`, `hasPermission: true`.
     - For an **excluded target user (User C)**: HTTP `200`, `hasPermission: false`, error key `content.permission.check.user.no.content.permission`.
3. **Forge Authorize API (`authorize().onConfluenceContent(id).canRead()`):** Confirmed live to evaluate the **invoking user**, NOT the target assignee.
4. **Interactive Jira `asUser()` Verification:** Confirmed live access to `issue 10023` (`MOBL-2`) and denial of access to `issue 47661` (`SECOPS-140`), matching earlier `asApp()` bulk-permissions evidence (`issues: [10023]` vs. `issues: []`).

### Explicitly Retained Limitations & Implementation-Time Gates (FPF `A.10` / `SYSE.6`)
- **Gate S2 (Retained Security Gate — Non-Admin Interactive Verification):** Live interactive testing with a standard **non-admin** Atlassian account (non-admin `asUser()` self-check `200 OK`, non-admin cross-user fail-closed handling, and `403` denial on Project Admin KVS cleanup) remains unexecuted due to unavailable non-admin credentials. Retained as a mandatory pre-submission security gate.
- **Gate S3 (Implementation-Time Verification — Forge Custom Entity Conditional Transactions):** Conditional `kvs.transact()` operations (`FilterConditions.notExists()` / `equalTo()`) on Forge Custom Entity `access-request` are verified against official Atlassian `@forge/kvs` documentation, not yet executed live in the `E1–E6` probe; must pass live runtime smoke verification during implementation.
- **Gate S4 (Pre-Submission Delivery Gate — Production Deploy, Sharing & Clean Judge-Site Smoke Test):** Production deployment (`forge deploy -e production`), Developer Console Sharing enablement, and clean-site installation smoke testing (including Confluence-connected and Jira-only degradation) must pass before submission.

### Selective Revisions Applied (`B.5.RR` / `SYSE.6`, Broader Architecture Preserved)
- **Decoupled Permission Check Preserved (ADR-002):** Confluence verification invokes `POST /wiki/rest/api/content/{id}/permission/check` independently and **NEVER** gates or downgrades an explicit `200 OK` verdict due to `asApp()` page GET `404`.
- **Independent Review Hardening (G1–G10):** Unified viewer-authorization gating across **both** Jira and Confluence (banning `asApp()` Jira existence probing), unified output confidentiality across DTOs/KVS/Project Hub/neutral Jira comments/logs/future Rovo with opaque server-validated `actionRef` and omitted free-text notes, primary Jira issue assignee verification and strict deterministic `READY` aggregation, Forge Custom Entity `access-request` with conditional `kvs.transact()` concurrency and explicit comment-delivery state semantics, pre-mutation stale-action revalidation, resource-type-aware discovery (Confluence pages only; unsupported types & Jira ADF links surfaced honestly) with comment pagination, unified 16-state contracts without license inference, suggested-contact vs. approver separation, bounded execution/retry/cost budgets distinguishing Runs on Atlassian from Forge consumption billing, and moved-issue project isolation with KVS-only cleanup.

---

## 2. System-of-Interest Framing & Product Claim Boundary (`A.1.STM` & `C.32.P2S`)

- **System of Interest (SoI):** *Context Readiness Guard* — a single-site, cross-product Atlassian Forge application (`jira: required: true`, `confluence: required: false`) embedded in the Jira issue view (`jira:issuePanel`, highest priority) and a minimal project governance hub (`jira:projectPage`).
- **Receiving Use:** When a Jira work item is prepared for handoff or picked up by an assignee, participants need an **authoritative, permission-safe readiness verdict** for the primary Jira issue and discovered same-site linked context (linked Jira issues and supported linked Confluence pages), plus a **governed, email-independent, human-controlled remediation workflow** that never bypasses Atlassian access controls.
- **Explicit Product Claim Boundary (`G3` / `A.10`):**
  - Context Readiness Guard verifies **discovered same-site linked-context accessibility** (the primary Jira issue, linked Jira issues via `issuelinks`, and supported same-site Confluence pages discovered within bounded scan limits) at evaluation timestamp `checkedAt`.
  - It does **NOT** guarantee total task readiness, off-site external tools, unlinked tribal knowledge, embedded macros/attachments inside pages, license tier eligibility, or future permission stability. Partial discovery, truncation, unsupported internal links, unresolved shortlinks, or check failures **never** silently collapse into `READY`.
- **Strict Distinctions (`A.7`):**
  - *Linked Reference* ≠ *Confirmed Existing Resource* ≠ *Viewer-Authorized Resource* ≠ *App Content Retrieval Visibility* ≠ *Authoritative Target-User Permission*.
  - *Suggested Contact* ≠ *Confirmed Authorized Approver*.
  - *Persisted Request Record (KVS)* ≠ *Posted Jira Comment* ≠ *Delivered Notification* ≠ *Verified Access Grant*.
  - *Runs on Atlassian Eligibility* ≠ *Guaranteed Zero Forge Billing*.
  - *Live Verification Run* (ephemeral evaluation at `checkedAt`) ≠ *Persisted Request Record* (opaque metadata in Forge KVS Custom Entity Store).

---

## 3. Architectural Alternatives Comparison (`C.32`, `SYSE.6:4.4`, `C.38`)

All four candidates were evaluated on the same receiving use, hard security constraints, live feasibility evidence, and solo Codegeist 2026 timeline:

| Dimension | Alt 1: Client-Only (`@forge/bridge` + `asUser()`) | Alt 2: Event-Driven Async Pipeline (Jira Triggers + KVS Cache) | **Alt 3: On-Demand Dual-Context Modular Monolith (SELECTED)** | Alt 4: Full Multi-Surface + Rovo + MCP Suite (Day 1) |
|---|---|---|---|---|
| **Organizing Mechanism (`SYSE.6:4.4`)** | Frontend UI Kit calls Jira/Confluence REST directly as browser user; no backend resolver or storage. | `avi:jira:updated:issue` trigger → Async Queue → `asApp()` worker → persists readiness snapshots in KVS → UI reads cache. | Single Forge deployment with strict module boundaries: UI Kit 2 → Backend Resolver (**server-side auth + viewer-gated Jira/Confluence pipeline + decoupled `permission/check` + unified redacting projector**) + Forge KVS Custom Entity Store for governed requests only. | Same core + `confluence:contentBylineItem` + Jira triggers + `rovo:agent`/`rovo:action` + Forge MCP server built simultaneously. |
| **Proactive Cross-User Checks** | **Fails** — non-admin `asUser()` cannot check another user; `authorize()` is invoking-user only. | **Partial** — runs `asApp()` in background, but loses viewer `asUser()` context needed for viewer-gated metadata & anti-oracle checks. | **Passes Fully** — validated `asApp()` cross-user endpoints work on Jira Issue Security Levels (`47661`) and human-only restricted Confluence pages (`4161537`), gated by viewer `asUser()` authorization and backed by Assignee `asUser()` self-verification. | Passes on paper, but spreads verification across 4+ surfaces. |
| **Viewer-Gated Security & Leakage** | Strong (no `asApp()`), but fails core proactive requirement. | **High Risk** — cached snapshots create staleness and cross-user metadata leakage surfaces. | **Strongest** — zero Confluence/Jira titles or free-text notes stored in KVS; every output channel passes unified redaction; opaque server-validated `actionRef`. | High risk — broader entry surface increases authorization/leakage test burden. |
| **Freshness & Forge Usage Budget** | Always fresh; minimal usage. | **Poor** — Confluence permission changes never fire Jira events (stale cache); fires on unrelated Jira edits. | **Optimal** — fresh on panel open & explicit "Re-verify"; zero background invocations when panel is closed; bounded call/deadline budgets stay within Forge monthly free tier. | High usage & maintenance overhead. |
| **Runs on Atlassian / Judge Setup** | Eligible; 2-step Jira+Confluence install. | Eligible; async lag complicates judging. | **Runs on Atlassian eligible** (no `webtrigger`, no external egress); deterministic immediate feedback for judges. | Higher risk of Rovo/MCP org licensing friction on judge sites. |
| **Solo 4-Day Feasibility** | High, but fails core requirements. | Medium — queue/cache complexity consumes schedule. | **High** — single deployment, pure unit-testable pipeline, clear MVP boundary. | **Low** — high schedule/quality risk before Dec 22 deadline. |

### Selected Architecture & Rejected Alternatives
- **Selected:** **Alternative 3 — On-Demand Dual-Context Modular Monolith** (see [ADR-001](01-adr-register.md#adr-001) through [ADR-006](01-adr-register.md#adr-006)).
- **Rejected:**
  - *Alt 1 (Client-Only):* Disqualified — cannot perform proactive cross-user checks or persist governed access requests.
  - *Alt 2 (Event-Driven Async Cache):* Rejected — eventual-consistency staleness (Confluence permission changes do not trigger Jira events), wasted Forge consumption, and higher metadata-leakage risk.
  - *Alt 4 (Full Multi-Surface + Rovo + MCP on Day 1):* Rejected for MVP — violates proportionality (`STR.18`); Rovo remains a strictly conditional Day-4 adapter.

---

## 4. Components, Trust Boundaries, Data Flows & Storage

### Architecture & Trust Boundaries

```mermaid
flowchart TB
    subgraph Browser["Untrusted Client Boundary (Jira UI Kit 2)"]
        IP["Jira Issue Panel\n(Context Readiness View — Highest Priority)"]
        PP["Jira Project Page\n(Minimal Project Hub & Judge Guide)"]
    end

    subgraph ForgeBackend["Trusted Server Boundary (Forge Node.js 26.x Runtime — 18s Soft Deadline)"]
        RG["1. Resolver Gateway & Auth Guard\n(Derives caller/issue/project from req.context;\nverifies asUser browse & pre-mutation revalidation)"]
        CD["2. Context Discovery Module\n(Strict HTTPS URL + RemoteLinks + ADF +\nPaginated Comments + Unsupported-Type Classifier)"]
        AV["3. Authoritative Verification Engine\n(Viewer Gate on BOTH Jira & Confluence +\nPrimary Issue Check + Decoupled asApp/asUser Checks +\nBounded Concurrency & Retries)"]
        VP["4. Unified Redacting Projector & ActionRef Signer\n(Single Confidentiality Policy for DTOs, Comments,\nProject Hub, Logs, Future Rovo + Opaque HMAC actionRef)"]
        GR["5. Governed Remediation Service\n(Custom Entity Conditional Transactions +\nNeutral asUser Jira ADF Comment + Suggested Contacts)"]
        KVS[("Forge KVS Custom Entity Store (storage:app)\nEntity: access-request (by-issue, by-project)\nOpaque Metadata ONLY — Zero Titles / Zero Notes")]
    end

    subgraph Atlassian["Atlassian Cloud Authorization Planes"]
        JIRA["Jira Cloud REST v3\n(/issue, /remotelink, /comment,\n/permissions/check, /mypermissions, /search/jql)"]
        CONF["Confluence Cloud REST v1 & v2\n(/permission/check [independent],\n/v2/pages [asUser metadata ONLY],\n/v2/spaces/permissions [asUser ONLY])"]
    end

    IP -->|"invoke() payload\n(untrusted; opaque actionRef)"| RG
    PP -->|"invoke() payload\n(untrusted; cursor pagination)"| RG
    RG --> CD
    CD --> AV
    AV --> VP
    RG --> GR
    GR <--> KVS
    VP <--> KVS

    RG -.->|"asUser() issue/project/admin checks"| JIRA
    CD -.->|"asUser() remotelink & paginated comments"| JIRA
    AV -.->|"asApp() bulk permissions (viewer-gated)\n(NO asApp issue GET)"| JIRA
    AV -.->|"asApp() / asUser() permission/check\n(independent of app page GET)"| CONF
    VP -.->|"asUser() viewer metadata ONLY"| CONF
    GR -.->|"asUser() neutral ADF @mention comment\n(0 auto-retries)"| JIRA
    GR -.->|"asUser() suggested contact lookup"| CONF
```

### Module Boundaries (Inside One Forge Deployment)
1. **`src/auth/guard.js` (Server-Side Authorization & Stale-Action Gate):** Extracts `viewerAccountId` from `req.context.accountId` and `issueId`/`projectId` from `req.context.extension`, verifies caller access via `api.asUser()`, validates/signs opaque `actionRef` tokens (HMAC-SHA256 with installation-local KVS secret), and enforces live pre-mutation revalidation (current assignee, active link, permissions, ownership, project membership).
2. **`src/discovery/extractor.js` (Pure Deterministic Module):** Zero Forge runtime imports; 100% locally unit-testable. Validates strict same-site HTTPS URLs, reconciles remote link `globalId` and `object.url`, extracts ADF links from description and paginated comments, supports **Confluence Pages only** in MVP while explicitly flagging unsupported Confluence types (`blogpost`, `whiteboard`, `database`, `folder`, `overview`, etc.), same-site Jira ADF links outside `issuelinks`, `/wiki/x/...` shortlinks, malformed URLs, external hosts, and truncation (`discoveryStatus: COMPLETE | PARTIAL`).
3. **`src/verification/engine.js` (Authoritative Permission Engine & Budget Controller):** Enforces viewer authorization before BOTH Jira and Confluence `asApp()` cross-user checks (zero `asApp()` Jira existence probing; zero `asApp()` Confluence page GET). Checks **primary Jira issue** + viewer-authorized `issuelinks` in one `POST /rest/api/3/permissions/check` batch, evaluates supported Confluence pages via decoupled `POST /wiki/rest/api/content/{id}/permission/check`, enforces bounded call/timeout/retry limits (18s soft deadline, 4s per-request timeout, concurrency 4), maps every HTTP/schema error into the unified 16-state enum, and computes deterministic `overallStatus` (never silently `READY`).
4. **`src/security/projector.js` (Unified Output Confidentiality & Redaction Choke Point):** Enforces one redaction policy across `ReadinessItem`, `AccessRequestView`, `ProjectRequestSummary`, neutral Jira comments, structured Forge logs, and any future Rovo adapter. Mints opaque `actionRef`, strips restricted titles/IDs/URLs/owners/comment provenance, and ensures free-text notes are omitted in MVP.
5. **`src/remediation/service.js` (Governed Access Request Lifecycle):** Manages `access-request` Custom Entities in Forge KVS using deterministic slot keys and conditional `kvs.transact()` writes (`FilterConditions.notExists()` / `equalTo()` on `version` + `status`), tracks `commentState` explicitly (including `UNCERTAIN_TIMEOUT` with 0 automatic comment retries), distinguishes suggested contacts from confirmed approvers, handles group-based space admins safely, and preserves zero automatic grants.
6. **`src/demo/simulator.js` (Zero-Scope Judge Preview):** Read-only simulated scenarios clearly labeled `Simulated Preview`, paired with a 60-second live-site guide and Project Admin 1-click **KVS-only** cleanup (which preserves posted Jira comments and isolates moved issues).

### Storage Boundary & Data Minimization (`@forge/kvs` Custom Entity Store)
- Forge KVS stores **ONLY opaque operational state for governed access requests** in Custom Entity `access-request` (plus one installation-local HMAC secret `sys:action-ref-key` for opaque `actionRef` signing) — **NEVER** Confluence page titles, page bodies, Jira issue summaries, restriction lists, free-text user notes, comment provenance, or cached permission verdicts.
- Entity `access-request` uses deterministic slot keys (`slot:<sha256(issueId|resourceType|resourceId|targetAssigneeAccountId)>`) and platform-maintained indexes (`by-issue`, `by-project`), replacing unsafe shared array blobs (`req:issue:*`, `idx:project:*`).

---

## 5. Competition MVP vs. Optional Rovo & Future Enhancements

| Tier | Scope | Entry Gate |
|---|---|---|
| **Competition MVP (Highest Priority — Days 1–3)** | 1. **`jira:issuePanel` ("Context Readiness") — Primary Deliverable:** Complete end-to-end **detect → request → manual grant → re-verify** workflow for Assignor Pre-Flight & Assignee Self-Verification.<br>2. Strict deterministic discovery (RemoteLinks, ADF, paginated comments, `issuelinks`, unsupported-type & truncation reporting).<br>3. Viewer-gated Jira (primary + linked) & decoupled Confluence page verification with unified 16-state contracts and deterministic rollup.<br>4. Governed Access Request lifecycle (Custom Entity conditional `kvs.transact()` + neutral `asUser()` Jira ADF `@mention` comment + suggested-contact guidance + stale-action revalidation).<br>5. **Minimal `jira:projectPage` ("Context Readiness Hub"):** Paginated, project-membership-revalidated open request list (neutral labels only), Simulated Preview, 60s Live Guide, and Project Admin 1-click KVS-only cleanup.<br>6. Complete automated unit + adversarial security/concurrency/contract test suite (`node --test`) + production deploy/sharing/clean-site smoke test. | **Architecture Frozen — Ready for ECC implementation planning immediately.** |
| **Optional Codegeist Stretch (Day 4 — Strictly Conditional)** | **`rovo:action` + `rovo:agent`** (*"Check Context Readiness for [IssueKey]"*) invoking the exact same `guard → discovery → verification → unified redacting projector` backend service. | **Hard Gate:** Start ONLY after MVP passes all automated unit/adversarial tests, `forge lint`, `forge eligibility`, Gate S3 (live KVS transactions), and Gate S4 (clean production install smoke test). |
| **Post-Competition Roadmap (Out of Scope)** | Confluence blogposts/whiteboards/databases (requires additional granular scopes), Confluence `contentBylineItem`, native shortlink resolution if Atlassian exposes an API, Atlassian Guard / IGA integration, multi-site support. | Post-Codegeist only. |

---

## 6. Remaining Risks, Verification Gates & Architecture Freeze Verdict

### Remaining Risks & Accepted Limitations
1. **R1 — Retained Gate S2 (Non-Admin Interactive Security Verification):** Live testing with a standard non-admin Atlassian account remains unexecuted until a non-admin account is provisioned. Mitigated via exhaustive fail-closed automated security tests (`tests/security.test.mjs`) and retained as a mandatory pre-submission security gate.
2. **R2 — Bounded Residual Permission-Oracle Risk (`G1`):** An authorized viewer of a Confluence page/Jira issue who also holds Jira `EDIT_ISSUES` or `ASSIGN_ISSUES` permission can link that already-readable resource or reassign an issue to learn the binary readiness verdict for the current assignee. Bounded strictly by the viewer authorization gate (never leaks resources the viewer cannot read), Jira's native permissions/audit trail, and zero arbitrary `accountId` inputs.
3. **R3 — External Comment Delivery Uncertainty (`G4`):** Because Forge KVS and Jira REST (`POST /comment`) lack distributed 2PC, timeouts on comment creation cannot guarantee exactly-once delivery. Mitigated via atomic KVS claim first, 0 automatic POST retries, and explicit `UNCERTAIN_TIMEOUT` state.
4. **R4 — Partial Judge Install (Jira Without Confluence Connected):** Handled cleanly via `CONFLUENCE_NOT_CONNECTED` (`overallStatus: NEEDS_VERIFICATION`), while primary Jira issue and linked Jira issue verification remain active.
5. **R5 — Forge Consumption Billing Boundary (`G9`):** Runs on Atlassian eligibility does not guarantee zero billing; staying at `$0` relies on staying within Forge's monthly Developer Space free allowance (enforced via on-demand execution, zero triggers, bounded call/log budgets, and Developer Console Cost Dashboard checks).

### Architecture Freeze Verdict
**VERDICT: ARCHITECTURE FROZEN — READY FOR ECC IMPLEMENTATION PLANNING**
- All 10 independent architecture review findings (`G1–G10`) have been selectively resolved (`B.5.RR` / `SYSE.6`) while preserving the selected On-Demand Dual-Context Modular Monolith, live empirical API findings (`E1–E6` + Dec 18 verification), revised ADR-002, Forge-native 8-scope least-privilege manifest, and core detect → request → manual grant → re-verify MVP scope.
- Remaining verification items are strictly implementation-time / pre-submission execution gates (**Gate S2** non-admin interactive test, **Gate S3** live Forge Custom Entity conditional `kvs.transact()` smoke test, **Gate S4** production deployment + sharing + clean judge-site installation smoke test).
- No further discovery or architecture revision cycles are required before entering ECC implementation planning.

---

## 7. Package Index
- [01-adr-register.md](01-adr-register.md) — FPF `C.32.PAD` / `C.32.ADR` Architecture Decision Records (ADR-001 through ADR-006; selectively revised for G1–G10)
- [02-security-and-authorization-model.md](02-security-and-authorization-model.md) — Authorization matrix, unified output confidentiality & redaction policy, residual oracle analysis, stale-action & project-isolation rules, and Gates S1–S4
- [03-pipeline-states-and-contracts.md](03-pipeline-states-and-contracts.md) — 6-stage pipeline, unified 16-state enum & HTTP error matrix, deterministic `overallStatus` aggregation, Custom Entity conditional KVS concurrency, remediation semantics, reliability/spending budgets, manifest, scopes, and canonical DTOs
- [04-prd-acceptance-and-test-plan.md](04-prd-acceptance-and-test-plan.md) — PRD with explicit claim boundary, AC-1..AC-15 acceptance criteria, adversarial unit/security/concurrency test plan, and production delivery/judge-site smoke test plan
- [05-independent-review-closure.md](05-independent-review-closure.md) — Independent architecture review G1–G10 traceability matrix, freeze verdict, and ECC handoff gates
