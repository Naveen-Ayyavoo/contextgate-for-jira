# Production Release Record — `v3.3.0` (**FEATURE FROZEN**)

**Date:** 2026-12-20  
**Status:** **`PRODUCTION RELEASED — OPERATOR CHECKS PENDING` (FEATURE FROZEN)**  
**Release Branch & Merge Commit:** `main` @ **`a9a774e`** *(merged from `feat/rovo-triage-agent`: code `cf91c37`, pre-release docs `bb6c1bc`)*  
**Actual Deployed Production Version:** **`3.3.0`** *(minor update within Major Version **`3`**, preserving existing installations and sharing link)*  
**Development Version:** **`3.20.0`** *(Major Version `3`, Runs on Atlassian eligible)*  
**Previous Production Version:** **`3.2.0`** (`07444be` / `02e93b4`)  
**Data Hygiene:** Zero account IDs, installation UUIDs, tenant hostnames, credentials, or customer payloads appear in this document.

---

## 1. Pre-Promotion Smoke Test Corroboration (`dev v3.20.0`)

- **Operator-reported smoke test:** 5 evaluated issues, 1 omitted, 3 blocked, 1 ready, 1 inaccessible; `Unknown` fields, inaccessible URL suppression, request statuses, vertical formatting, and read-only qualifications verified visually.
- **Sanitized Forge log corroboration (`forge logs -e development --since 2h`):**
  - `2026-12-20T17:36:22.700Z` — `evaluate_issue_readiness_completed`, `status: "OK"`, `httpStatus: 200`, `durationMs: 2054`, `apiCallCount: 8`, `overallStatus: "ACTION_REQUIRED"`, `discoveryStatus: "COMPLETE"`, zero PII.
  - `2026-12-20T17:36:43.045Z` — `rovo_triage_completed`, `status: "OK"`, `durationMs: 4776`, `apiCallCount: 29`, `selectedCount: 5`, **`omittedCount: 0`**, `invalidCount: 0`, `readyCount: 1`, `actionRequiredCount: 3`, `needsVerificationCount: 0`, `inaccessibleCount: 1`, zero PII.
- **Exact corroboration note (`LES-022`):** The backend log corroborates `selectedCount: 5`, `readyCount: 1`, `actionRequiredCount: 3`, `inaccessibleCount: 1`, and zero errors/PII. It records **`omittedCount: 0`** (not `1`), consistent with Rovo's LLM pre-call token normalization dropping an extra key before invoking `triage-work-items-readiness`. Backend omission counting itself remains verified in unit tests (`rovoTriage.test.mjs`, `finalAuditRemediation.test.mjs`).

---

## 2. Production `v3.3.0` Verification Matrix

| Gate | Result | Evidence |
|---|---|---|
| **Release candidate & clean Git** | **PASS** | `feat/rovo-triage-agent` (`cf91c37` code, `bb6c1bc` docs) merged cleanly into `main` as `a9a774e`. |
| **Automated tests & ESLint** | **PASS** | `npm --prefix app test`: **`189 / 189`** passed (`0` failed); `npm --prefix app run lint`: **`0` errors, `0` warnings**. |
| **Audit findings `F-01`–`F-06`, `F-09`** | **CLOSED** | Verified in `cf91c37` / `bb6c1bc` and confirmed present on `main`: `F-01` (`app/src/privacy/syncService.js:931`, `:1947`), `F-02`/`F-09` (`PRIVACY.md`, `README.md`), `F-03`–`F-06` (`app/src/rovo/triageService.js`, `app/manifest.yml`). *(Live closed-account erasure is **automated-test-verified only**, NOT live-tested.)* |
| **Forge lint & production deploy** | **PASS** | `forge lint --non-interactive`: `No issues found.`; `forge deploy -e production --non-interactive`: deployed **`[3.3.0]`** (exit `0`). |
| **Runs on Atlassian eligibility** | **PASS** | `forge eligibility -e production`: **`[3.3.0]` eligible for the Runs on Atlassian program.** |
| **Manifest invariants & dependencies** | **PASS** | Exact **`9` unchanged scopes**, **`0` app-declared external egress**, **`0` `webtrigger`**, `render: native` (`2/2` UI Kit 2 modules), **`rovo:agent` + 1 `GET` action** (`0` write verbs), **`scheduledTrigger` (`interval: day`, `timeoutSeconds: 120`)**, **`0` changes** to `app/package.json` or `app/package-lock.json` since `07444be`. |
| **Production storage indexes** | **PASS** | `forge storage entities indexes list -e production`: **`6 / 6` `ACTIVE`** (`access-request`: `by-assignee`, `by-requester`, `by-project`, `by-issue`, `by-key`; `privacy-state`: `by-key`). |
| **Production installations (Major `3`)** | **PASS** | `forge install list`: **`2 / 2` production installations** on **`Version 3` (`Up-to-date`, Jira required + Confluence connected)**; `1 / 1` development installation on **`Version 3` (`Up-to-date`)**. Existing public sharing link preserved at Major Version `3` *(Developer Console confirmation still pending below)*. |
| **Post-deploy production CLI logs** | **PASS (no errors)** | `forge logs -e production --since 30m`: exit `0`, zero errors (no user traffic or scheduled run yet immediately post-deploy). |
| **Live production browser UI check** | **NOT VERIFIED** | Interactive browser checks were **not** executed in this CLI session (distinguished from CLI evidence above). |

---

## 3. Preserved Complete Benchmark Record (Historical `dev v3.18.0` Measurement)

| Arm | Evidence Type | Time (sec) | Reduction vs. Arm B | Speedup vs. Arm B | Notes |
|---|---|---:|---:|---:|---|
| **A. Native Jira & Confluence** | **Analytical estimate only** *(0 timed live trials)* | `160` | — | — | Not measured live; estimate only. |
| **B. ContextGate Issue Panels (`v3.2.0`)** | **1 measured trial (`n=1`)** | `73.41` | Baseline | `1.00x` | Single-trial manual Issue Panel workflow (`LOW_SAMPLE_N_1`). |
| **C. `ContextGate Triage` (`dev v3.18.0`)** | **2 measured trials (`n=2`, prepared prompts)** | `16.99`, `14.00` (**best `14.00`**, avg `15.495`) | **Best: `80.93%`**<br>Avg: `78.89%` | **Best: `5.24x`**<br>Avg: `4.74x` | Best vs. Arm A analytical estimate: **`91.25%` / `11.43x`** *(estimate only, not observed evidence)*. |

- **Use `14.00 s` strictly as the *best observed Rovo trial*, never as the average (`15.495 s`) or a universal guarantee.**
- **Prepared prompts & timing boundaries:** Typing time, cold-start variance, permission approval wait time (PAWT), and separate backend vs. LLM streaming times were not isolated.
- **Manual interaction savings:** **Not measured** (do not claim `>=50%` click/tab-switch reduction).
- **Pre-redesign timing:** Benchmark ran on `dev v3.18.0` **prior** to the sidebar formatting (`v3.19.0`) and security-hardening (`v3.20.0`) updates.

---

## 4. Developer Console Usage & Declarations Evidence (December 1–20, 2026)

Operator-reported Developer Console snapshot recorded verbatim (separate from estimates; **do not claim zero future operating cost**):

| Metric / Declaration | Recorded Value |
|---|---|
| **Reporting period** | December 1–20, 2026 |
| **Actual extra usage charges** | **`$0`** |
| **Forecasted charges** | **`$0`** |
| **Functions compute** | **`87.2366 / 200,000 GB-seconds`** |
| **KVS reads** | **`0.0002 / 0.1 GB`** |
| **KVS writes** | **`0.0001 / 0.1 GB`** |
| **Logs** | **`0.0002 / 1 GB`** |
| **Forge LLM credits** | **`0`** *(customer-side Atlassian Rovo credit usage remains **unmeasured**)* |
| **Personal data declaration** | **`Yes`** |
| **Distribution status** | **`Sharing with anyone`** *(Major Version `3`)* |

---

## 5. Remaining Operator Checklist (Submission & Post-Release)

1. **Publish finalized `PRIVACY.md` (`Production Release 3.3.0`) and `TERMS.md`** to `https://github.com/Naveen-Ayyavoo/contextgate-support` (requires separate approval; not published by this agent).
2. **Developer Console URL verification:** Confirm `Distribution` links the updated public `PRIVACY.md` URL (and `TERMS.md` URL if linked) alongside the already-confirmed `Personal Data = Yes` and `Sharing with anyone` settings on Major Version `3`.
3. **Actual measured costs:** December 1–20, 2026 Developer Console usage recorded above (`$0` actual / `$0` forecasted; `0` Forge LLM credits; customer-side Rovo usage remains **unmeasured**). Re-check periodically if adoption grows.
4. **Observe first normal daily `production v3.3.0` `runPrivacySync` execution:** Check `forge logs -e production --since 48h` after the next daily cycle for `privacy_sync_completed`, `status: "OK"`, `orphanCleanupStatus: "COMPLETE"`, and zero PII. *(Prior `production v3.2.0` run passed at `2026-12-20T13:10:03.076Z`.)*
5. **Production browser spot-check (read-only):** Spot-check Issue Panel copy (`Saved in ContextGate`, `Request Saved`, `Clear Saved Request History`) and, on a paid Rovo site if available, confirm `ContextGate Triage` responds cleanly in production.
6. **Codegeist 2026 Devpost submission:** Submit `< 5 min` demo video, active Major Version `3` install link, benchmark disclaimers (`14.00 s` best trial, `160 s` estimate), Jira Free notes (no Rovo; `ADMINISTER_PROJECTS: false` hides bulk cleanup), and `F-02`/`F-06` Rovo disclosures before **December 22, 2026, 12:00 PM PT**.
7. **Remote Git push:** Push `main` (and tags/branches if desired) only upon separate explicit operator approval.

---

## 6. Known Limitations & Post-Freeze Follow-Ups

- **Platform & LLM boundary:** Atlassian Rovo controls final natural-language rendering, pre-call token normalization (observed `omittedCount: 0` in the `17:36:43Z` log), conversation history, 30-day safety retention, and LLM subprocessor routing (ZDR unless org restricts to Atlassian-hosted models).
- **Automated-test-only paths (not live-verified):** Authoritative closed-account erasure (`F-01` fix included in `v3.3.0`), Jira-only (`CONFLUENCE_NOT_CONNECTED`) site degradation, non-admin non-assignee viewer-denied Confluence page in Rovo, and `clearProjectRequests` bulk cleanup on a paid Jira site (`ADMINISTER_PROJECTS: true`).
- **Documented post-freeze follow-ups (non-blocking for hackathon submission; required before general enterprise deployment):** `F-07` (`AUD-007` stateless 15m `actionRef` & rate limiting), `F-08` (`AUD-011` upstream `prosemirror-view <1.42.3` via `@forge/react@12.6.2` & dev-only `eslint@8`/`glob`), `F-10` (moved-issue key alias dedupe & `FND-036` `batchGet` `EXPIRE_TIME` option), and `AUD-003` (`> 2,000`-account `sweep:acc` sharding / `> 2,400`-key `ORPHAN_CLEANUP` basic-KVS bound).
- **Jira Cloud Free sites:** Rovo is unavailable (Issue Panel & Project Hub remain available), and bulk **Clear Saved Request History** is intentionally hidden where `/rest/api/3/mypermissions` returns `ADMINISTER_PROJECTS: false`.

---

## 7. Rollback Instructions (Keeps Major Version `3`)

If a critical post-deploy issue occurs in production `v3.3.0`, redeploy exact frozen `v3.2.0` (`07444be` / `02e93b4`) as a minor update within Major Version `3` (zero schema/scope/data migration required because `ContextGate Triage` is strictly read-only with zero KVS writes):

```powershell
git checkout -b rollback/prod-v3.2.0 02e93b4
Set-Location app
forge lint --non-interactive
forge deploy -e production --non-interactive
forge eligibility -e production --non-interactive
forge storage entities indexes list -e production --non-interactive
forge install list --non-interactive
```

*(Note: Rolling back to `02e93b4` would reintroduce `F-01` on `>90`-account multi-chunk privacy reporting, so prefer a targeted forward fix if `F-01` matters for an active tenant.)*

---

## 8. Post-Release Installation, External Production Demo & Closure Addendum (2026-12-21 / 2026-12-22)

### 8.1 Cross-Product Installation Findings & Root Cause Closure
- **Product requirements:** Jira Cloud is required (`jira.required: true`); Confluence Cloud is optional (`confluence.required: false`) but necessary for Confluence resource verification.
- **Same-site Confluence provisioning prerequisite:** Confluence must already be provisioned on the same Atlassian site before it can be connected as a secondary product context during installation.
- **Root cause of earlier `"No activation ID found"` failure (`FND-045` resolved):** The initial `"No activation ID found"` failure occurred while Confluence was absent from the target site's app inventory. Provisioning Confluence on that site resolved the failure cleanly **without any application, manifest, or scope changes** (feature freeze preserved).
- **External Forge demo site verification (`one-atlas-n6r1x`):** Forge demo site `one-atlas-n6r1x` supported **single-attempt Jira and Confluence installation** directly through ContextGate's public Major Version `3` sharing link.
- **Rovo environment dependency:** `ContextGate Triage` (Rovo agent) availability depends on the target Atlassian environment/plan (e.g., available on Rovo-enabled sites such as `one-atlas-n6r1x`, unavailable on Jira Cloud Free sites where Issue Panel and Project Hub still operate normally).

### 8.2 Production Rovo Verification (Separate from Historical Benchmark)
- **Production `v3.3.0` Rovo observation:** Executed successfully in **11 seconds** end-to-end for **2 issues** (recorded strictly separately from the historical `dev v3.18.0` **14.00 s** best-trial / 5-issue benchmark in Section 3 — different issue count, environment, and version).
- **Outcome parity & sanitized log corroboration (`forge logs -e production --since 48h`):**
  - `2026-12-21T19:32:11.294Z` — `rovo_triage_completed`, `status: "OK"`, `durationMs: 3000` (backend time within 11 s end-to-end Rovo response), `apiCallCount: 9`, `selectedCount: 2`, `readyCount: 1`, `actionRequiredCount: 0`, `needsVerificationCount: 0`, `inaccessibleCount: 0` (second issue: `NO_ASSIGNEE`), zero PII.
  - `2026-12-21T19:34:07.284Z` & `19:34:46.880Z` — matching `evaluate_issue_readiness_completed` checks (`NO_ASSIGNEE`/`COMPLETE` in `1362 ms`, `READY`/`COMPLETE` in `801 ms`), confirming **both Rovo outcomes matched Issue Panel results**.

### 8.3 Final Production Installation & Index Inventory (CLI-Verified 2026-12-22)
- **Installations (`forge install list`):** **4 production sites** and **1 development site** (`5` total), **all Major Version `3`**, **all `Up-to-date`**, **all with Jira (required) and Confluence connected**.
- **Storage indexes (`forge storage entities indexes list -e production`):** **`6 / 6` `ACTIVE`** — **`5` `access-request` indexes** (4 explicit secondary indexes declared in `app/manifest.yml`: `by-assignee`, `by-issue`, `by-requester`, `by-project`, plus 1 built-in Forge KVS primary `by-key` index) + **`1` `privacy-state` index** (built-in Forge KVS primary `by-key` index).
- **Daily privacy sync (`production v3.3.0`):** Four normal scheduled `runPrivacySync` executions observed cleanly in `forge logs -e production --since 48h` (`2026-12-20T19:10:04Z` with `reportedCount: 2, batchCount: 1, refreshedCount: 1`, plus `2026-12-21T13:10:02Z` ×2 and `2026-12-21T19:10:02Z` — all `status: "OK"`, `orphanCleanupStatus: "COMPLETE"`, zero errors, zero PII).
- **Release code integrity:** `git diff a9a774e..HEAD -- app/` is empty — deployed production `v3.3.0` code matches release merge commit `a9a774e` verbatim; subsequent commits (`2334bdc`, `6304583`) are documentation and memory-only.
