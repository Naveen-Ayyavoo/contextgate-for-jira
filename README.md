<div align="center">

# ContextGate for Jira

### **Verify context. Unlock confidence.**

> **The right person. The right task. The right access.**

*Find hidden Jira and Confluence access blockers before work stalls — right inside the issue, across your project, and through Atlassian Rovo.*

[![Codegeist 2026](https://img.shields.io/badge/Codegeist-2026-0052CC?style=flat-square)](https://codegeist2026.devpost.com/)
[![Production](https://img.shields.io/badge/Production-v3.4.0-36B37E?style=flat-square)](#engineering-validation)
[![Runs on Atlassian](https://img.shields.io/badge/Runs_on_Atlassian-Eligible-0052CC?style=flat-square)](#security-and-privacy-by-design)
[![Tests](https://img.shields.io/badge/Tests-190%2F190_Pass-36B37E?style=flat-square)](#engineering-validation)
[![Scopes](https://img.shields.io/badge/Manifest_Scopes-9_Least--Privilege-5E6C84?style=flat-square)](#security-and-privacy-by-design)
[![External Egress](https://img.shields.io/badge/App--Declared_Egress-Zero-36B37E?style=flat-square)](#security-and-privacy-by-design)

**[Demo Video](https://youtu.be/KTshg2REUxQ) · [Install](#installation-guide) · [Product Experience](#product-experience) · [Measurable Impact](#measurable-impact) · [Architecture](#architecture) · [Security & Privacy](#security-and-privacy-by-design) · [Boundaries](#supported-boundaries-and-limitations)**

*Watch the [ContextGate for Jira Demo Video on YouTube](https://youtu.be/KTshg2REUxQ). Public installation link is provided on the Codegeist 2026 Devpost submission.*

</div>

---

Assigning work in Jira does not guarantee that the person receiving it can access the information required to complete it.

A developer may receive a well-documented task, only to discover that the linked Confluence specification, architecture note, or dependent Jira issue is inaccessible. The result is avoidable interruptions, manual access chasing, delayed handoffs, and stalled engineering flow.

**ContextGate identifies these hidden access blockers before they become work blockers.**

It runs natively on **Atlassian Forge** (`nodejs26.x`, UI Kit 2, **Runs on Atlassian** eligible) with **zero external servers**, **zero app-declared external egress**, and **human-controlled remediation** that never bypasses Atlassian permissions.

---

## Highlights at a Glance

| Productivity | Engineering | Privacy & Platform |
|---|---|---|
| **80.93% less triage time** in observed 5-issue triage (best Rovo trial vs. measured Issue Panel trial) | Production release **`v3.4.0`** (Major Version `3`, feature-frozen) | **9 least-privilege scopes**; **0 app-declared external egress** |
| **5.24× speedup** (`14.00 s` best observed vs. `73.41 s` — **`59.41 s` saved**) | **`190 / 190` tests passed** on clean rerun; **0 ESLint**, **0 Forge lint** issues | Native **Forge UI Kit 2**; no separate app server or external LLM APIs |
| **Production `v3.4.0` Rovo smoke test passed** (`2` issues, `2,180 ms` backend, `9` API calls, `status: "OK"`; end-to-end unmeasured) | **`6 / 6` active** production indexes (`5` `access-request` + `1` `privacy-state`); **4 prod + 1 dev** installs `Up-to-date` | Deterministic checks, anti-oracle redaction & scheduled privacy lifecycle |
| Separate `v3.3.0` prod smoke test (`11 s`, `2` issues) & Rovo/Issue Panel parity verified | Single-attempt fresh external **Jira + Confluence** install verified | **`$0` observed** extra Forge charges (Dec 1–20, 2026 snapshot) |

*Performance figures reflect specific observed trials — see [Methodology & Disclosures](#methodology-and-disclosures) before generalizing.*

---

## The Problem

**Task assignment and context readiness are not the same thing.**

In day-to-day software delivery, a typical handoff looks like this:

1. A lead assigns a Jira issue that appears ready for development.
2. Its requirements, security review, or runbook live in linked Confluence pages or dependent Jira issues.
3. Because permissions are managed separately across spaces, pages, and issue security levels, the assignee cannot open one or more linked resources.
4. Work stops *after* sprint assignment — triggering pings, triage detours, and avoidable context switching for both assignees and reviewers.

Standard Jira assignment checks do not proactively answer one simple question: **Can the current assignee actually read what this task depends on?**

---

## The Solution

ContextGate answers that question directly inside Jira and Rovo — **without weakening permissions or exposing confidential content**:

- **Discovers supported same-site context:** Extracts formal Jira Issue Links (`issuelinks`), remote links, ADF links from descriptions, and up to the 100 latest visible comments on the issue.
- **Verifies access for the current assignee:** Checks the primary Jira issue and each discovered, supported same-site Jira issue and Confluence page using authoritative Atlassian permission checks (`asUser()` first, viewer-gated `asApp()` cross-user checks only where allowed).
- **Separates blockers from unknowns:** Distinguishes confirmed access denials (`ACTION_REQUIRED`) from viewer restrictions, unresolved shortlinks, unsupported Confluence types, missing/inaccessible items, timeouts, or partial discovery (`NEEDS_VERIFICATION`).
- **Supports governed remediation:** Lets authorized users save duplicate-safe access requests, optionally post a strictly neutral Jira comment, wait for an authorized owner/admin to grant access natively in Atlassian, and re-verify resolution live.

> **Claim boundary:** A **`READY`** verdict means the primary Jira issue and discovered, supported same-site linked context appeared accessible to the current assignee at check time. It does **not** guarantee total task readiness, external/off-site links, attachments, unsupported Confluence content types, or future permission stability.

---

## Product Experience

ContextGate delivers three cohesive, native Atlassian surfaces powered by the same deterministic verification core.

> *All feature screenshots below (`01`–`05e`) are authentic captures from the **development demo site**. Cropping removes unrelated browser chrome, and opaque masks protect two saved request references. No app status, result, or wording has been altered or regenerated. **`READY`** refers only to discovered, supported same-site context — never total task readiness. No benchmark timings are inferred from screenshots.*

### 1. ContextGate Issue Panel (`jira:issuePanel`)
Verify individual work items right where handoffs happen.
- Displays a single prominent semantic status banner (`Ready`, `Action Required`, `Needs Verification`, `No Linked Context`, or `No Assignee`).
- Shows aligned **Linked resources** metric tiles (`Accessible`, `Blocked`, `Needs check`) separately from the **Primary Jira issue** status row.
- Orders confirmed blockers above unverified and accessible resources, pairs color with explicit status text, and gives tailored guidance for linkless/redacted items without revealing restricted titles, URLs, or IDs.
- Keeps **Saved Access Requests** in their own clearly separated section with compact 4-row lifecycle status (`Request Saved`, `Jira Comment`, `Notification Delivery`, `Access Verification`), complete untruncated reference IDs, and authorized cancellation.

#### The hidden blocker

![ContextGate detects an assignee's linked-resource access blocker](docs/screenshots/01-access-blocker.png)

*A Jira issue can be accessible while its linked Confluence specification is restricted for the assignee. ContextGate surfaces the blocker and the next action before work begins.* *(Development demo site capture.)*

#### Verified readiness

![Primary issue and supported linked resources verified accessible](docs/screenshots/02-verified-readiness.png)

*The primary Jira issue and three discovered, supported same-site linked resources are verified accessible. One external resource is excluded.* *(Development demo site capture.)*

### 2. ContextGate Project Hub (`jira:projectPage`)
Manage saved access requests across a project — **strictly scoped to what the current viewer can see**.
- Displays **Open requests** for Jira issues the viewer is currently authorized to browse, with live revalidation, cursor pagination, and explicit fail-closed states if authorization checks fail or hit request limits.
- Always keeps linked resource titles and IDs redacted; open an issue directly for authorized details and re-verification.
- **Not a project-wide accessibility census:** An empty request list never claims that every issue in the project is accessible or ready.
- Includes a clearly labeled read-only **Simulated preview**, a **60-Second Live Guide**, and a separated **Project administration** area (`Clear Saved Request History`) gated on effective project-scoped `ADMINISTER_PROJECTS` permission.

![Permission-aware tracked access requests](docs/screenshots/04-project-hub.png)

*Authorized project users can view tracked open access requests. Linked resource titles and IDs are intentionally hidden. This is not a project-wide readiness report.* *(Development demo site capture; saved request reference masked.)*

### 3. ContextGate Triage (`rovo:agent` — `triage-work-items-readiness`)
Triage multiple Jira work items in natural language inside **Ask Rovo**.
- Evaluates **1–5 explicitly supplied Jira issue keys** in one read-only call and ranks blockers deterministically (`status → due date → Jira priority → issue key`).
- Separates saved `OPEN` requests from restored live access and points back to the Issue Panel for any governed mutation.
- Formats output for narrow Rovo sidebars with compact issue links, explicit `Unknown` handling for inaccessible items, and zero writes to request storage.
- *Availability depends on the Atlassian Cloud plan and environment (available on Rovo-enabled plans such as Standard, Premium, and Enterprise; unavailable on Jira Cloud Free plans, where Issue Panel and Project Hub remain available).*

![Five-issue Rovo triage summary](docs/screenshots/05a-rovo-summary.png)

*ContextGate Triage evaluates five explicit work items: one `READY`, three `ACTION_REQUIRED`, and one inaccessible or not found.* *(Development demo site capture.)*

<details>
<summary><strong>Full Rovo Triage walkthrough (4 continuation screenshots)</strong></summary>

#### Prioritized blockers and next actions

![Prioritized blocker and next action](docs/screenshots/05b-rovo-prioritized-blockers.png)

*A high-priority access blocker is identified alongside the recommended governed remediation step.*

#### Open request awareness and redaction

![Open request awareness and redaction](docs/screenshots/05c-rovo-request-awareness.png)

*The agent accounts for existing open requests and preserves restricted-resource redaction.*

#### Ready and inaccessible outcomes

![Ready and inaccessible outcomes](docs/screenshots/05d-rovo-readiness-outcomes.png)

*Verified readiness is distinguished from inaccessible or missing issues without revealing hidden issue metadata.*

#### Coverage qualifications and read-only safeguards

![Coverage qualifications and read-only safeguards](docs/screenshots/05e-rovo-safety-guardrails.png)

*Read-only triage preserves existing access-request state and explains supported-context and discovery limitations.*

</details>

---

## Real Workflow

```text
Assign work in Jira
  → Discover supported same-site linked context
    → Verify current assignee access (primary issue + linked items)
      → Classify blockers vs. unverified vs. accessible
        → Submit governed access request (optional neutral Jira comment)
          → Authorized human reviews & grants access natively in Atlassian
            → Re-verify live to confirm resolution
```

**ContextGate never grants, modifies, or removes Jira or Confluence permissions automatically.**

Every saved access request reports four distinct lifecycle facts so teams never mistake a record for granted access:

| Lifecycle Row | What It Actually Means |
|---|---|
| **Request Saved** | Duplicate-safe record saved in Forge-hosted storage (`access-request`). **Does not grant access or resolve blockers.** |
| **Jira Comment** | Optional (unchecked by default) neutral, audience-safe comment posted via `asUser()` containing only an opaque reference ID, assignee `@mention`, and generic resource type — never titles, URLs, or notes. |
| **Notification Delivery** | Always shown as **Unverified** because Jira does not confirm notification delivery to recipients. |
| **Access Verification** | Transitions to **Verified accessible** (`REVERIFIED_RESOLVED`) only after a live re-check confirms the current assignee can access the resource. |

### Governed remediation in action

![Governed access request form](docs/screenshots/03a-request-access.png)

*A governed, duplicate-safe request can be saved, with an optional audience-safe Jira comment. Access is never granted automatically. This shows the form before submission.* *(Development demo site capture.)*

![Saved request lifecycle on a separate test issue](docs/screenshots/03b-request-tracking.png)

*A separate test issue demonstrates the saved request lifecycle: request recorded, comment not requested, notification unverified and access verification pending.* *(Development demo site capture; saved request reference masked.)*

---

## Rovo Integration

**Why `ContextGate Triage` is more than a chatbot:**

Ordinary AI prompts guess or hallucinate permission outcomes from issue text. **`ContextGate Triage`** invokes a single read-only Forge **`GET` action** (`triage-work-items-readiness`) that runs ContextGate's deterministic discovery, authorization, verification, and redaction pipeline. Rovo presents the verified results in natural language — it does not decide permissions itself.

- **Explicit bounded scope:** Evaluates up to **5 explicitly supplied Jira issue keys** per request (`4,096` chars / `100` raw tokens max; excess keys accounted as omitted when not truncated earlier).
- **Deterministic ranking:** Backend orders issues by `status → due date → priority → issue key` and returns structured, sanitized outputs.
- **Conservative classifications:** HTTP `403`/`404` return identical neutral `INACCESSIBLE_OR_NOT_FOUND` shapes with `Unknown` fields (never `Unassigned` or guessed URLs). Timeouts, `429`, and `5xx` errors map honestly to `NEEDS_VERIFICATION` — never `READY`.
- **Untrusted-data hygiene:** Sanitizes issue summaries, titles, and names against HTML/URL/Markdown delimiter injection in backend output.
- **Platform boundary:** Final natural-language prose rendering and pre-call input token normalization remain controlled by **Atlassian Rovo**.

**Example prompt (illustrative keys):**

> Evaluate context readiness for PROJ-1, PROJ-2 and PROJ-3. Identify confirmed blockers, unverified resources and recommended next actions.

---

## Measurable Impact

Observed five-issue triage comparison (`ContextGate Triage` vs. `ContextGate Issue Panel`):

| Workflow | Measured Time | Observed Reduction | Observed Speedup | Sample Basis |
|---|---:|---:|---:|---|
| **ContextGate Issue Panels** (`v3.2.0`) | **`73.41 s`** | Baseline | `1.00×` | 1 measured trial (`n=1`) |
| **ContextGate Triage** (`dev v3.18.0`) | **`14.00 s`** *(best observed)* | **`80.93%`** (`59.41 s` saved) | **`5.24×`** | Best of 2 measured trials (`n=2`) |

### Methodology and Disclosures

- **Fixture:** Controlled 5-issue development fixture (mix of blocked, ready, and inaccessible issues) on a Rovo-enabled environment.
- **All historical Rovo trials:** Two prepared-prompt trials recorded **`16.99 s`** and **`14.00 s`** (average **`15.495 s`**, representing a `78.89%` / `4.74×` average comparison vs. `73.41 s`). The **`14.00 s`** headline above is explicitly the **best observed trial**, not the average.
- **Native Jira/Confluence baseline:** A `160 s` native manual figure documented in earlier internal records is an **analytical estimate only** (not a timed live benchmark) and is intentionally excluded from the main comparison table.
- **Separate production smoke tests (not combined with the 5-issue benchmark):**
  - **Production `v3.4.0`:** 2 issues (`READY` and `NO_ASSIGNEE`), **`2,180 ms` backend duration**, **`9` API calls**, **`status: "OK"`** (end-to-end duration was not measured for this trial).
  - **Production `v3.3.0` (historical):** 2 issues (`READY` and `NO_ASSIGNEE`) in a separately provisioned judge-equivalent site (`one-atlas-n6r1x`), **`11 s`** end-to-end (`3,000 ms` backend duration).
- **Unmeasured factors:** Manual click/tab-switch savings were not separately measured. Typing time, cold-start variance, and permission-approval wait time were not isolated across totals. These are observed trial results, not guaranteed universal improvements.
- **Source record:** [`docs/implementation/21-release-candidate-v3.3.0-preparation.md`](docs/implementation/21-release-candidate-v3.3.0-preparation.md), [`docs/implementation/23-production-v3.3.0-release-record.md`](docs/implementation/23-production-v3.3.0-release-record.md), and [`docs/implementation/24-production-v3.4.0-release-record.md`](docs/implementation/24-production-v3.4.0-release-record.md).

---

## Architecture

ContextGate uses an **On-Demand Dual-Context Modular Monolith** deployed entirely inside Atlassian Forge (`nodejs26.x`, `arm64`, `256 MB`, native UI Kit 2).

```mermaid
flowchart TB
    subgraph Client["Atlassian Cloud Surfaces (Untrusted Client Boundary)"]
        IP["ContextGate Issue Panel<br/>(jira:issuePanel · UI Kit 2)"]
        PH["ContextGate Project Hub<br/>(jira:projectPage · UI Kit 2)"]
        ROVO["ContextGate Triage<br/>(rovo:agent · Ask Rovo)"]
    end

    subgraph Forge["Atlassian Forge Runtime (nodejs26.x · On-Demand)"]
        RES["Forge Resolver (5 handlers)<br/>evaluate · create · cancel · hub · clear"]
        ACT["Read-Only Rovo GET Action<br/>(triage-work-items-readiness · 0 writes)"]
        AUTH["Authorization Boundary<br/>(req.context binding · asUser() gate ·<br/>pre-mutation revalidation)"]
        DISC["Context Discovery<br/>(issuelinks · remotelink · ADF ·<br/>≤100 latest visible comments)"]
        VER["Deterministic Verification Engine<br/>(viewer-gated checks · bounded budgets ·<br/>16-state status taxonomy)"]
        PROJ["Confidentiality-Aware Projector<br/>(anti-oracle redaction · opaque HMAC actionRef)"]
        REM["Governed Remediation Service<br/>(conditional KVS transact · neutral comment)"]
        SYNC["Daily Scheduled Privacy Worker<br/>(privacy-sync-trigger · interval: day)"]
        KVS[("Forge KVS (storage:app)<br/>access-request (5 active indexes)<br/>privacy-state (1 active index) · capped watermarks")]
    end

    subgraph APIs["Atlassian Cloud APIs"]
        JIRA["Jira Cloud REST v3<br/>(asUser reads/comments ·<br/>asApp permissions/check & user/bulk)"]
        CONF["Confluence Cloud REST v1 & v2<br/>(asUser pages/spaces ·<br/>decoupled permission/check)"]
        PDR["Atlassian Personal Data Reporting<br/>(/app/report-accounts)"]
    end

    IP -->|"invoke (read & authorized mutations)"| RES
    PH -->|"invoke (hub read & admin cleanup)"| RES
    ROVO -->|"GET (read-only · 1–5 keys)"| ACT

    RES --> AUTH
    ACT --> AUTH
    AUTH --> DISC
    DISC --> VER
    VER --> PROJ
    PROJ -->|"sanitized DTO / redacted triage output"| RES
    PROJ -->|"sanitized read-only output"| ACT

    RES -->|"authorized mutations ONLY<br/>(never from Rovo)"| REM
    REM <-->|"conditional transact<br/>(zero titles / zero notes)"| KVS
    ACT -.->|"read-only queryByIssue"| KVS
    PROJ -.->|"viewer-gated reads"| KVS

    AUTH --> JIRA
    DISC --> JIRA
    VER --> JIRA
    VER --> CONF
    PROJ --> CONF
    REM -->|"opt-in neutral ADF comment (asUser)"| JIRA
    SYNC <--> KVS
    SYNC -->|"active check (asApp user/bulk)"| JIRA
    SYNC -->|"daily sync (report:personal-data)"| PDR
```

---

## Security and Privacy by Design

- **Fail-closed authorization:** Every resolver derives caller, issue, and project identity strictly from Forge's server-provided `req.context`, rejects forged payload keys, and confirms `asUser()` browse access before invoking Forge KVS or any `asApp()` endpoint.
- **Respects existing Atlassian permissions:** Never bypasses Jira Project Permissions, Issue Security Levels, Confluence page/space restrictions, or comment visibility.
- **Viewer-aware confidentiality & anti-oracle protections:** Non-assignee cross-user checks run only after `asUser()` confirms the viewer can read the resource. Restricted items strip titles, URLs, numeric IDs, owner details, and comment provenance across Issue Panel, Project Hub, neutral Jira comments, logs, and Rovo output.
- **No unsafe title-based request correlation:** In `v3.4.0`, Saved Access Requests remain strictly separate from blocked resource cards unless backed by an authoritative identifier — preventing false associations across duplicate titles, renamed pages, or redacted items.
- **Bounded execution & reliability:** Enforces explicit time, call, concurrency, and retry caps (`18 s` soft deadline / `55` REST calls for Issue Panel; `45 s` / `90` calls for Rovo triage; `4 s` per-request timeout; `0` automatic mutation retries).
- **Personal-data minimization & lifecycle:** Stores only opaque request metadata and Atlassian `accountId` strings (no emails, names, titles, URLs, or free-text notes) under a uniform **90-day hard TTL**, with daily `report:personal-data` sync, active-account refresh, and authoritative closed-account erasure/anonymization (`ERASED_USER`).
- **Zero app-declared external egress:** No `external:` permissions, no `webtrigger` modules, no third-party servers, and no app-integrated external AI/analytics APIs.
- **Atlassian Rovo data boundary:** When `ContextGate Triage` is invoked, prompts and sanitized action outputs are processed by Atlassian Rovo (per Atlassian documentation: chat interaction history and safety/security monitoring data retained for **30 days**; third-party LLM subprocessors — OpenAI, Anthropic via AWS Bedrock, and Google — operate under **Zero Data Retention** agreements with no customer-data training, and organization admins may restrict processing to Atlassian-hosted models). ContextGate itself stores zero Rovo prompts or triage outputs.
- **Operational logs:** Structured JSON logs allowlist non-PII fields only (`0` account IDs, names, titles, URLs, or secrets; 30-day Forge CLI/Console retention).

*These controls represent verified engineering safeguards — not a claim of independent compliance certification (such as SOC 2, ISO 27001, or HIPAA) or absolute security.*

---

## Engineering Validation

| Verification Gate | Status / Result | Notes |
|---|---|---|
| **Production release** | **`v3.4.0`** (Major Version `3`) | Deployed from `main` @ `433f6b7` over `v3.3.0` baseline (`a9a774e`); feature-frozen |
| **Automated test suite** | **`190 / 190` passed** | Clean `npm --prefix app test` rerun (`0` failed, `0` skipped). One earlier run under parallel CPU load hit a transient timing flake in `tests/g15Concurrency.test.mjs` (`10 ms` timeout / `100 ms` deadline); code unchanged |
| **Line coverage (`.js` only)** | **`93.15%` lines** | `82.04%` branches, `95.39%` functions across loaded `.js` modules via `test:coverage` (excludes `.jsx` UI rendering; same `g15Concurrency` timing sensitivity observed under instrumentation load) |
| **ESLint** | **`0` errors, `0` warnings** | `npm --prefix app run lint` |
| **Forge lint** | **`No issues found.`** | `forge lint --non-interactive` (exit `0`) |
| **Runs on Atlassian** | **Eligible** | Confirmed on both `production v3.4.0` and `development v3.22.0` |
| **Production storage indexes** | **`6 / 6` `ACTIVE`** | `access-request` (`by-assignee`, `by-issue`, `by-project`, `by-requester`, `by-key`) + `privacy-state` (`by-key`) |
| **Installation inventory** | **`4` prod + `1` dev** (`5` total) | All Major Version `3`, `Up-to-date`, Jira (required) + Confluence connected |
| **Fresh external installation** | **Passed (1 attempt)** | Jira + Confluence installed via public Major Version `3` sharing link on `one-atlas-n6r1x` |
| **Production Rovo smoke test** | **Passed (`v3.4.0` & `v3.3.0`)** | **`v3.4.0`:** 2 issues (`READY` & `NO_ASSIGNEE`), `2,180 ms` backend, `9` API calls, `status: "OK"` *(end-to-end duration not measured)*. **`v3.3.0`:** 2 issues, `11 s` end-to-end (`3,000 ms` backend), matched Issue Panel outcomes |
| **Reproducibility** | **Verified (`v3.3.0` baseline)** | Clean-checkout reproducibility verified on `v3.3.0`; `v3.4.0` subsequently passed the updated `190`-test suite |
| **Audit release blockers** | **0 P0 blockers** | Within completed engineering audit scope (`F-01`–`F-06`, `F-09` closed in `v3.3.0`) |
| **Observed Forge charges** | **`$0`** *(Dec 1–20, 2026)* | Developer Console snapshot (`$0` actual / `$0` forecast; `0` Forge LLM credits). Customer-side Rovo credit usage is unmeasured |

---

## Installation Guide

Judges and evaluators do **not** need our developer account, source-code deployment, API tokens, or internal `MOBL` test issues.

1. Open the approved public ContextGate installation link *(provided in the Codegeist 2026 Devpost submission)*.
2. Sign in as an Atlassian site administrator.
3. Select the target Atlassian Cloud site.
4. Select **Confluence** for cross-product context verification if provisioned on that site.
5. Complete installation.
6. Open any Jira issue and expand **ContextGate** to inspect context readiness.
7. Open **ContextGate** from project navigation to access the **Access request hub** (Project Hub).
8. On a Rovo-enabled site, open **Ask Rovo** and select **ContextGate Triage**.

### Installation Prerequisites & Troubleshooting
- **Jira Cloud is required** (`jira.required: true`).
- **Confluence Cloud is optional** (`confluence.required: false`) for Jira-only checks, but **must already be provisioned on the same Atlassian site** before connecting Confluence for page verification.
- **`"No activation ID found"` error:** Verify that Confluence has already been provisioned on the target site in Atlassian Administration, then retry installation.
- **Rovo availability:** `ContextGate Triage` requires an Atlassian environment/plan that includes Rovo. Forge-provisioned demo sites support full-feature evaluation including Jira, Confluence, and Rovo.

### Independent Installation Evidence

![Successful Jira and Confluence installation on a fresh Forge demo site](docs/screenshots/06-independent-installation.png)

*Jira and Confluence connections succeeded together on a separately provisioned Forge demo site using the distribution installation flow.* *(Separate **production** demo-site installation capture; predates the final presentation-only `v3.4.0` production update.)*

### Reproducible Judge Walkthrough (Using Your Own Issues)

Test ContextGate end-to-end in ~2 minutes with your own Jira project and Confluence pages:

1. **Unassigned baseline (`NO_ASSIGNEE`):** Open an unassigned Jira issue and expand **ContextGate** → confirm `No Assignee` status with no linked-resource metric tiles.
2. **Verified ready (`READY`):** Assign an issue to a teammate who can read both the issue and a linked same-site Confluence page → confirm `Primary Jira issue` is `Accessible`, `Linked resources` shows `Accessible: 1`, and overall status is `Ready` *(within discovered supported context)*.
3. **Hidden blocker (`ACTION_REQUIRED`):** Restrict a linked Confluence page so **you** can read it while the **assignee** cannot, then click **Re-verify** → confirm `Blocked: 1`, red blocker card, and `Request Access` action.
4. **Governed remediation & resolution:** Click **Request Access** (optionally check the neutral Jira comment box) → confirm the request appears in its separate **Saved Access Requests** section with **Notification Delivery: Unverified** and **Access Verification: Pending** → grant read access natively in Confluence → click **Re-verify** → confirm resolution.
5. **Project Hub & Rovo (optional):** Open **ContextGate** from project navigation to verify the open request hides linked resource titles/IDs; on a Rovo-enabled site, open **Ask Rovo → ContextGate Triage** and evaluate 2–5 of your own issue keys (e.g., `Evaluate context readiness for <KEY-1>, <KEY-2>.`) to confirm agreement with Issue Panel outcomes.

---

## Developer Quick Start

*(For developers inspecting or contributing to the codebase — judges do **not** need to deploy a new Forge app.)*

**Prerequisites:**
- **Node.js `>= 24.0.0`** (Forge runtime targets `nodejs26.x`)
- **npm** and **Atlassian Forge CLI** (for linting or deploying to your own development environment)

```bash
# Install dependencies (from repository root)
npm --prefix app ci

# Run the automated unit, contract, security & regression test suite
npm --prefix app test

# Run test suite with Node coverage (loaded .js modules only)
npm --prefix app run test:coverage

# Run ESLint across src/ and tests/
npm --prefix app run lint

# Run Forge manifest & runtime lint
cd app && forge lint --non-interactive
```

---

## Supported Boundaries and Limitations

- **Supported context:** Primary Jira issue, formal Jira `issuelinks`, remote links, ADF links from descriptions, and up to **100 latest visible comments** pointing to supported same-site Jira issues or Confluence pages.
- **Excluded / unsupported items:** External/third-party sites, attachments, Confluence `/wiki/x/` shortlinks, Confluence blog posts, whiteboards, databases, folders, overview links, and visibility-restricted comment links outside the viewer's scope.
- **Bounded discovery & verification:** Caps of `20` Confluence pages, `20` linked Jira issues, `20` other internal links, and `64` ADF nesting levels per evaluation. Truncated or failed checks never collapse into `READY`.
- **Rovo batch cap:** Maximum **5 explicitly supplied Jira issue keys** per `ContextGate Triage` call; final natural-language output and pre-call token normalization remain Atlassian-controlled.
- **Conservative classifications:** Inaccessible and nonexistent items return neutral statuses (`NOT_FOUND_OR_INACCESSIBLE` / `INACCESSIBLE_OR_NOT_FOUND`) rather than claiming confirmed restriction or deletion.
- **No automatic access grants:** Permissions are never altered by ContextGate; suggested contacts (`SUGGESTED_ONLY`) do not verify approval authority.
- **Jira Cloud Free sites:** Rovo is unavailable; where Jira reports `ADMINISTER_PROJECTS: false`, bulk **Clear Saved Request History** is intentionally hidden (automated 90-day TTL expiry, requester cancellation, closed-account erasure, and uninstall cleanup remain active).
- **Automated-test-only paths (not live-verified):** Authoritative closed-account erasure, Jira-only (`CONFLUENCE_NOT_CONNECTED`) site degradation, non-admin viewer-denied Confluence pages in Rovo, and paid-site bulk cleanup.
- **Enterprise-scale bounds (post-submission):** Basic Forge KVS bounds (`<= 2,000` active accounts / `180 KB` `sweep:acc` accumulator; `<= 2,400` keys per `ORPHAN_CLEANUP` run) and stateless 15-minute `actionRef` tokens without per-caller backend throttling (`F-07`).
- **Known upstream dependency advisory (`F-08`):** `npm audit` reports `8` transitive `prosemirror-view <1.42.3` paths under `@forge/react@12.6.2` / `@forge/bridge@7.5.1` (and `5` dev-only `eslint`/`glob` advisories). ContextGate imports zero editor/paste components; do not run `npm audit fix --force`.
- **No future stability guarantee:** Permissions can change after `checkedAt`; always re-verify before sensitive handoffs.

---

## Roadmap

*(Planned future work — **not yet implemented** in `v3.4.0`)*

- Larger-scale privacy lifecycle and verification support beyond current single-accumulator Forge basic-KVS bounds.
- Expanded project-level readiness insights where technically feasible without compromising viewer-gated confidentiality.
- Additional supported Atlassian resource types (e.g., Confluence whiteboards, databases, and blog posts as APIs/scopes permit).
- Automated JSX/UI component rendering tests alongside existing `.js` unit and regression suites.
- Modularization of `syncService.js`/`kvsStore.js`, shared fake-KVS test helpers, and dead-code pruning.
- Ongoing dependency watch for upstream `@forge/react` / `prosemirror-view` updates.

---

## Support and Legal

- **Source Code Repository:** [github.com/Naveen-Ayyavoo/contextgate-for-jira](https://github.com/Naveen-Ayyavoo/contextgate-for-jira)
- **Demo Video:** [youtu.be/KTshg2REUxQ](https://youtu.be/KTshg2REUxQ)
- **Public Support Repository:** [github.com/Naveen-Ayyavoo/contextgate-support](https://github.com/Naveen-Ayyavoo/contextgate-support)
- **Public Issue Tracker:** [github.com/Naveen-Ayyavoo/contextgate-support/issues](https://github.com/Naveen-Ayyavoo/contextgate-support/issues) *(public — **do not** post personal data, `accountId` values, emails, names, tenant URLs, issue keys, restricted titles, screenshots with customer data, private logs, or secrets)*
- **Privacy Policy:** [`PRIVACY.md`](./PRIVACY.md) *(local copy: `v3.4.0`; [published support-repo copy](https://github.com/Naveen-Ayyavoo/contextgate-support/blob/main/PRIVACY.md) currently shows `v3.3.0` — same substantive commitments)*
- **Terms of Service:** [`TERMS.md`](./TERMS.md) *(local copy: `v3.4.0`; [published support-repo copy](https://github.com/Naveen-Ayyavoo/contextgate-support/blob/main/TERMS.md) currently shows `v3.3.0` — same substantive commitments)*
- **Confidential Privacy & Terms Inquiries:** `contextgate.privacy@gmail.com`

---

<div align="center">

*Built for **Atlassian Codegeist 2026** — native to Atlassian, conservative by design, and ready for real handoffs.*

</div>
