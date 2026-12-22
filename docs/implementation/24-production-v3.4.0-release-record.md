# Production Release Record — `v3.4.0` (**FINAL UI RELEASE — FEATURE FROZEN**)

**Date:** 2026-12-22  
**Status:** **`PRODUCTION DEPLOYED — OPERATOR SMOKE TEST PENDING` (FEATURE FROZEN)**  
**Branch & Deployed Commit:** `main` @ **`433f6b7`** (`433f6b7967c9f1dd0bdad87f14a8ab86de5e0607`)  
**Actual Forge-Assigned Production Version:** **`3.4.0`** *(minor update within Major Version **`3`**, preserving existing installations, scopes, storage schema, and public sharing link)*  
**Previous Production Baseline:** **`3.3.0`** (`a9a774e`, recorded in [`23-production-v3.3.0-release-record.md`](./23-production-v3.3.0-release-record.md))  
**Development Verification Version:** **`3.22.0`** *(Major Version `3`, Runs on Atlassian eligible; visually approved by operator prior to promotion; preceded by `v3.21.0`)*  
**Data Hygiene:** Zero account IDs, raw installation UUIDs, personal tenant hostnames, credentials, or customer payloads appear in this document.

---

## 1. Scope of Approved Release (`a9a774e` → `433f6b7`)

Frontend presentation and corresponding frontend regression tests **only**. `git diff --name-only a9a774e -- app/` confirms **exactly 6 changed files**:

1. `app/src/frontend/components/CoverageSummary.jsx`
2. `app/src/frontend/issuePanel.jsx`
3. `app/src/frontend/issuePanelModel.js`
4. `app/src/frontend/projectHub.jsx`
5. `app/src/frontend/projectHubModel.js`
6. `app/tests/issuePanel.test.mjs`

**Unchanged relative to `v3.3.0` (`a9a774e`):** backend services, resolvers (exact 5), discovery, verification, privacy worker, Forge KVS schema & indexes, `ContextGate Triage` Rovo agent & `GET` action, `app/manifest.yml`, exact 9 least-privilege scopes, `app/package.json`, `app/package-lock.json`, and `README.md`.

### Summary of Approved Visual Refinements
- Eliminated duplicate internal `ContextGate` headings where Jira renders the outer module title: Issue Panel uses **`Context readiness`**; Project Hub uses **`Access request hub`**.
- Added **`Linked resources`** heading (`Separate from primary Jira issue`) above the aligned `Accessible`, `Blocked`, and `Needs check` native metric tiles while preserving `Includes N failed / timed out check(s)`, `External skipped: N`, incomplete discovery notices, and `NO_ASSIGNEE` behavior.
- Replaced verbose numbered saved-request milestone sentences with compact 4-row lifecycle status rows (**Request Saved**, **Jira Comment**, **Notification Delivery**, **Access Verification**), removed internal `(vN)` version copy, and kept full untruncated `Ref` and `Updated` metadata in lower visual prominence alongside the authorized `Cancel Request` control.
- Fixed guidance for linkless/redacted `CONFIRMED_RESTRICTED` resources to advise asking the resource owner or an authorized administrator to review access and re-verifying after access is granted (never asking the viewer to open a hidden link).
- Polished Project Hub header, tabs (`Open requests`, `Simulated preview`, `60-Second Live Guide`), request cards (only authorized DTO fields — zero fabricated summaries/assignees), native `EmptyState` scope disclaimer, and separated `Project administration` area with preserved confirmation safeguards.
- Removed user-facing technical jargon (`resolver`, `endpoint`, `HTTP 403`, `Product API`, `ADF`, `backend`, `Forge invocation budget`) without changing backend identifiers or persisted values.
- **Native UI Kit constraints:** Used `Inline` + `Box` metric tiles (no `Grid`/`Flex`/`Divider` in `@forge/react@12.6.2`), `color.text.*` icon colors (no `color.icon.*` tokens), and native `EmptyState` layout. Zero hardcoded hex colors.

### Removal of Unsafe Title-Based Request Correlation
- Removed the interim `partitionRequestsWithBlockedItems()` helper introduced in `dev v3.21.0` completely from `issuePanelModel.js`.
- Removed all `matchedRequest`, `canAssertNoSavedRequest`, and `"No saved request"` inference from `issuePanel.jsx`.
- Kept **Saved Access Requests** in their own dedicated section fed directly from backend `data.openRequests` in backend order.
- Added targeted regression tests in `app/tests/issuePanel.test.mjs` proving `partitionRequestsWithBlockedItems` is not exported, no title-based correlation exists, and duplicate-title, renamed, redacted, and unlinked resources remain safely independent.

---

## 2. Pre-Deployment & Post-Deployment Verification Matrix

| Gate | Result | Evidence |
|---|---|---|
| **Git branch / candidate HEAD** | **PASS** | `main` @ `433f6b7` (`433f6b7967c9f1dd0bdad87f14a8ab86de5e0607`). Exact 6 approved `app/` files changed vs. `a9a774e`. |
| **Title-correlation removal scan** | **PASS** | `0` matches for `partitionRequestsWithBlockedItems`, `matchedRequest`, `canAssertNoSavedRequest`, or `No saved request` across `app/src/frontend/**`. |
| **Hardcoded hex & jargon scans** | **PASS** | `0` hex color literals; `0` remaining user-visible technical jargon hits in `app/src/frontend/**`. |
| **Automated test suite** | **PASS** | `npm --prefix app test`: **`190 / 190` passed** (`0` failed, `0` skipped) on clean gate rerun (`5.38 s`). *Note: One earlier gate run under parallel CPU load hit a transient timing flake in `tests/g15Concurrency.test.mjs` (`10ms` timeout / `100ms` deadline); code was unchanged and the clean rerun passed `190 / 190`.* |
| **ESLint** | **PASS** | `npm --prefix app run lint`: **`0` errors, `0` warnings**. |
| **Forge lint** | **PASS** | `forge lint --non-interactive`: **`No issues found.`** (exit `0`). |
| **Pre-deploy development check** | **PASS** | `dev v3.22.0`: `Runs on Atlassian` eligible; `6 / 6` storage indexes `ACTIVE`. |
| **Production deploy** | **PASS** | `forge deploy -e production --non-interactive`: deployed **`[3.4.0]`** (exit `0`, Major Version `3`). |
| **Production eligibility** | **PASS** | `forge eligibility -e production --non-interactive`: **`[3.4.0]` eligible for the Runs on Atlassian program.** |
| **Production storage indexes** | **PASS** | `forge storage entities indexes list -e production --non-interactive`: **`6 / 6` `ACTIVE`** (`access-request`: `by-assignee`, `by-issue`, `by-requester`, `by-project`, `by-key`; `privacy-state`: `by-key`). |
| **Installation inventory** | **PASS** | `forge install list --non-interactive`: **`4` production + `1` development = `5` total**, all **Major Version `3`**, all **`Up-to-date`**, all with **Jira (required) + Confluence** connected. Public sharing link preserved. |
| **Post-deploy logs (`--since 30m`)** | **NO ERRORS (NO TRAFFIC YET)** | `forge logs -e production --since 30m --non-interactive`: exit `0`, zero errors, zero log lines emitted yet. Absence of traffic is **not** counted as runtime verification. |
| **Scheduled `runPrivacySync` on `v3.4.0`** | **PENDING** | No scheduled run has executed on `v3.4.0` yet (next daily cycle pending). Prior 4 normal daily runs executed cleanly on `v3.3.0`. |
| **Production browser smoke test** | **PENDING** | Awaiting operator read-only smoke test on `one-atlas-n6r1x.atlassian.net` and log corroboration below. |

---

## 3. Minimal Production Smoke Test Checklist (Operator — Read-Only)

Primary target: **`one-atlas-n6r1x.atlassian.net`** (do **not** create unnecessary access requests or change permissions):

- [ ] **Issue Panel design:** Confirm updated native UI Kit layout renders cleanly in dark/light mode with `Context readiness` header (no duplicate `ContextGate`), `Linked resources` heading above metric tiles, and clean wrapping.
- [ ] **`ENGS-28`:** Retains `NO_ASSIGNEE` (no linked resource metric tiles shown).
- [ ] **`ENGS-29`:** Retains `READY` with correct discovered linked context counts and distinct `Primary Jira issue (ENGS-29)` row.
- [ ] **`Re-verify`:** Click `Re-verify` once and confirm refresh completes cleanly with cooldown behavior.
- [ ] **Project Hub:** Confirm `Access request hub` header (no duplicate `ContextGate`), tabs (`Open requests`, `Simulated preview`, `60-Second Live Guide`), empty-state scope disclaimer if empty, and zero leaked titles/IDs.
- [ ] **`ContextGate Triage`:** Confirm read-only Rovo agent remains discoverable and returns accurate results matching Issue Panel outcomes.
- [ ] **Confidentiality check:** Confirm no restricted resource titles, IDs, URLs, or hidden metadata appear.
- [ ] **Log corroboration:** After running the smoke test, run `forge logs -e production --since 30m --non-interactive` to confirm matching sanitized backend events (`evaluate_issue_readiness_completed`, `rovo_triage_completed`) with `status: "OK"` and zero PII/errors.

*(No browser verification is claimed for `production v3.4.0` in this session; operator evidence is pending.)*

---

## 4. Preserved Installation Guidance, Benchmarks & Known Limitations

### Verified Cross-Product Installation Guidance
- **Jira Cloud:** Required (`jira.required: true`).
- **Confluence Cloud:** Optional (`confluence.required: false`), **must already be provisioned on the same Atlassian site** for Confluence resource verification and cross-product connection (prior `"No activation ID found"` failure root cause `FND-045` resolved without code changes).
- **Rovo (`ContextGate Triage`):** Availability depends on the Atlassian environment/plan (available on Rovo-enabled plans such as Standard/Premium/Enterprise and demo site `one-atlas-n6r1x`; unavailable on Jira Cloud Free sites where Issue Panel and Project Hub remain available).

### Preserved Benchmark Qualifications (Do Not Conflate)
- **`14.00 seconds`:** **Best** historical 5-issue Rovo trial (`dev v3.18.0`, `n=2`; average was `15.495 s`) — **not** the average or a universal guarantee.
- **`11 seconds`:** Separate **2-issue** production `v3.3.0` smoke test (end-to-end; `3000 ms` backend duration).
- **`73.41 seconds`:** Measured Issue Panel comparison (`n=1`, `v3.2.0`).
- **`160 seconds`:** Analytical native Jira & Confluence workflow estimate — **not** a timed live trial.
- **Manual interaction savings:** **Not measured** (do not claim click/tab-switch reduction percentages).

### Preserved Audit Findings & Post-Submission Backlog
- All prior security/privacy findings (`F-01`–`F-06`, `F-09`) remain **CLOSED** from `v3.3.0` (`a9a774e`); live authoritative closed-account erasure, Jira-only disconnected sites, non-admin viewer-denied Confluence in Rovo, and paid-site bulk cleanup remain **automated-test-verified only**.
- Post-submission maintenance backlog retained (non-blocking for Codegeist submission): `F-07` (`AUD-007`), `F-08` (`AUD-011` upstream `prosemirror-view` via `@forge/react`), `F-10` (moved-issue alias dedupe / `FND-036`), `AUD-003` (`sweep:acc` / `ORPHAN_CLEANUP` basic-KVS bounds), `syncService`/`kvsStore` modularization, shared fakeKVS test helper, JSX render tests, and dead-code pruning.
- `PRIVACY.md` and `TERMS.md` updated for **version reference only** (`3.4.0`, presentation-only update within Major Version `3`); zero substantive privacy, scope, retention, or legal commitments changed.

---

## 5. Rollback Procedure (Keeps Major Version `3`)

If a critical visual or runtime issue appears in `production v3.4.0`, redeploy exact frozen `v3.3.0` (`a9a774e`) as a minor update within Major Version `3` (zero schema, scope, or data migration required):

```powershell
git checkout -b rollback/prod-v3.3.0 a9a774e
Set-Location app
forge lint --non-interactive
forge deploy -e production --non-interactive
forge eligibility -e production --non-interactive
forge storage entities indexes list -e production --non-interactive
forge install list --non-interactive
```

---

## 6. Final Operator Submission Checklist

1. Complete the read-only `production v3.4.0` smoke test checklist in Section 3 (especially `one-atlas-n6r1x.atlassian.net`) and verify corroborating Forge logs.
2. Observe the next normal daily `production v3.4.0` `runPrivacySync` run (`forge logs -e production --since 48h` → `privacy_sync_completed`, `status: "OK"`, `orphanCleanupStatus: "COMPLETE"`).
3. Publish updated `PRIVACY.md` and `TERMS.md` version references to `https://github.com/Naveen-Ayyavoo/contextgate-support` (if desired; substantive commitments are unchanged from `3.3.0`) and verify Developer Console URLs + `Personal Data = Yes` + `Sharing with anyone`.
4. Finish `README.md` separately for submission (untouched in this release).
5. Submit Devpost entry + `< 5 min` demo video before **December 22, 2026, 12:00 PM PT** (preserving all benchmark and Jira Free disclaimers).
6. Approve any remote `git push` separately (no remote push has been performed).
