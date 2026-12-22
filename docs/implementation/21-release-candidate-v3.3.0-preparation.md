# Release Candidate Preparation Record — `v3.3.0` (`ContextGate Triage`, `dev v3.18.0` Historical Baseline)

> **Superseded Release Candidate Notice:** The `dev v3.18.0` (`401f1e9`) benchmark evidence and verification record below are preserved verbatim for historical accuracy. Subsequent prompt layout (`5a9c967` / `dev v3.19.0`) and final adversarial audit remediation (`F-01`–`F-06`, `F-09` / `dev v3.20.0`) are recorded in [`22-final-audit-remediation-closure.md`](./22-final-audit-remediation-closure.md). Production promotion remains suspended pending explicit operator approval.

**Date:** 2026-12-20  
**Status:** **FEATURE FROZEN — PREPARED FOR OPERATOR APPROVAL (NOT DEPLOYED TO PRODUCTION)**  
**Release Candidate Code:** `feat/rovo-triage-agent` commit `401f1e9` (`development v3.18.0`; zero `app/` code changes after `401f1e9`)  
**Current Live Production:** **`v3.2.0`** (Major Version `3`, `2/2` installations `Up-to-date`, **Runs on Atlassian eligible**)  
**Data Hygiene:** Zero account IDs, installation IDs, hostnames, resource IDs, titles, payloads, or credentials appear in this document.

---

## 1. Benchmark Evidence & Explicit Limitations (Task 1)

| Arm | Evidence Type | Time (sec) | Reduction vs. Arm B | Speedup vs. Arm B | Notes |
|---|---|---:|---:|---:|---|
| **A. Native Jira & Confluence** | **Analytical estimate only** *(not timed live)* | `160` | — | — | Native cross-user verification was **not** completed as a timed benchmark. |
| **B. ContextGate Issue Panels (`v3.2.0`)** | **1 measured trial** | `73.41` | Baseline | `1.00x` | Single-trial manual Issue Panel workflow. |
| **C. `ContextGate Triage` (`dev v3.18.0`)** | **2 measured trials** *(prepared prompts)* | `16.99`, `14.00` (**best `14.00`**, **avg `15.495`**) | **Best: `80.93%`**<br>Avg: `78.89%` | **Best: `5.24x`**<br>Avg: `4.74x` | Best vs. Arm A analytical estimate: **`91.25%` / `11.43x`** *(estimate only, not observed evidence)*. |

**Unmeasured & Explicit Limitations:**
- **Manual interaction savings (clicks/tab switches):** **Not measured** (do not claim `>=50%` reduction).
- **Sample-size limitation:** Arm B `n=1`, Arm C `n=2`, Arm A `n=0` timed (analytical estimate only); no statistical significance or counterbalanced 3-trial variance claimed.
- **Timing-boundary limitation:** Prepared prompts were used in Arm C; typing time, cold-start variability, permission approval wait time (PAWT), and separate backend vs. end-to-end stopwatch splits are not isolated across these totals.
- **Fixture & generalizability limitation:** Reflects a single 5-issue dev fixture on an environment with Rovo enabled; Jira Cloud Free lacks Rovo.

---

## 2. Release Candidate Verification (Task 3)

| Gate | Result | Evidence |
|---|---|---|
| **Automated test suite** | **PASS (`180 / 180`)** | `npm --prefix app test` (`0` failed). |
| **ESLint & Forge lint** | **PASS** | `npm --prefix app run lint` clean; `forge lint --non-interactive` -> `No issues found.` |
| **Authorization contract & Rovo read-only** | **PASS** | Frozen `v3.2.0` core unchanged (`resolvers/`, `auth/`, `discovery/`, `verification/`, `remediation/`, `privacy/`, `projector.js`, `actionRef.js`, `frontend/` untouched). `rovo:agent` holds 1 `GET` action only (`0` write verbs, `0` KVS/secret/Jira/Confluence writes). |
| **Scopes, egress, schema & trigger** | **PASS** | Exact **`9` least-privilege scopes**, **`0` external egress**, unchanged storage schema, daily `scheduledTrigger` (`interval: day`) preserved, zero temporary probe code. |
| **Eligibility & indexes (`dev` & `prod`)** | **PASS** | `development v3.18.0` and `production v3.2.0` both **Runs on Atlassian eligible**; **`6 / 6` `ACTIVE` indexes** on both environments. |
| **Installations & sharing link** | **PASS** | `3 / 3` installations on **Major Version `3` (`Up-to-date`)**; adding `rovo:agent` + `GET` `action` deployed as a **minor update** on `development`, preserving Major Version `3` installs and sharing link. *(Confirm actual assigned version upon production deploy.)* |
| **Production daily `runPrivacySync`** | **PASS — CLOSED** | Observed live in `forge logs -e production --since 48h` at **`2026-12-20T13:10:03.076Z`**: `privacy_sync_completed`, `status: "OK"`, `durationMs: 1659`, `scannedPages: 1`, `cyclePeriodDays: 7`, `orphanScannedPages: 1`, `orphanDeletedCount: 0`, `orphanCleanupStatus: "COMPLETE"`, `phase: "COMPLETE"`, **zero PII**. |

---

## 3. Remaining Operational Gates (`BLK-003` Updated)

- **Closed:** First normal daily `production v3.2.0` `runPrivacySync` log verified (`2026-12-20T13:10:03Z`).
- **Still Open (Operator-Only):**
  1. Spot-check rendered UI copy in browser on Jira (`Saved in ContextGate`, `Request Saved`, `Clear Saved Request History`).
  2. Publish updated [`PRIVACY.md`](../../PRIVACY.md) (after promoting `v3.3.0`; currently matches RC `3.3.0` / `dev v3.18.0`) to `contextgate-support`.
  3. Confirm Developer Console **Distribution** (`Personal Data = Yes`, Privacy Policy URL, Sharing active on Major Version `3`) and record actual measured **Forge Cost Dashboard** spend separately from estimates.
  4. Non-blocking minor follow-ups: `FND-036` (`batchGet` `EXPIRE_TIME` metadata option), live closed-account erasure & Jira-only site (automated-test-verified only), `AUD-007`/`011`/`013`.

---

## 4. Production Promotion, Rollback & Smoke-Test Runbook (Task 4 — Do Not Execute Without Approval)

### A. Merge & Deploy (Explicit Approval Required)
```powershell
git checkout main
git merge --no-ff feat/rovo-triage-agent -m "feat(release): merge ContextGate Triage v3.3.0 release candidate"
npm --prefix app test
npm --prefix app run lint
Set-Location app
forge lint --non-interactive
forge deploy -e production --non-interactive
forge eligibility -e production --non-interactive
forge storage entities indexes list -e production --non-interactive
forge install list --non-interactive
```
*Confirm:* Assigned minor version **`3.3.0`** inside Major Version `3` (no `v3 -> v4` prompt), **Runs on Atlassian eligible**, **`6/6` `ACTIVE` indexes**, **`2/2` production installations `Version 3 Up-to-date`**. Push to remote only after explicit approval.

### B. Rollback Plan (If Any Post-Deploy Anomaly Occurs)
- **Fast code rollback (keeps Major Version `3`):**
  ```powershell
  git checkout -b rollback/prod-v3.2.0 02e93b4
  Set-Location app
  forge deploy -e production --non-interactive
  ```
  Redeploys exact frozen `v3.2.0` (`07444be`) as a minor update within Major Version `3` (`v3.3.1` or next minor) with zero schema/scope/data migration needed.

### C. Minimal Post-Deploy Production Smoke Test (Read-Only First)
1. Open 1 accessible Jira issue → expand **ContextGate** → verify `overallStatus`, `discoveryStatus`, and zero console errors.
2. Open **Project Hub** → verify clean load, neutral summaries, and Simulated Preview.
3. *(Paid site with Rovo only)* Open **Ask Rovo → `ContextGate Triage`** → run `Check context readiness for <ISSUE-1>, <ISSUE-2>.` → verify compact `[ISSUE-KEY]` links, `Unknown` on any inaccessible fields, and read-only notice.
4. Run `forge logs -e production --since 15m --non-interactive` → confirm HTTP `200`, `rovo_triage_completed`, zero errors, zero PII.
5. Publish updated `PRIVACY.md` to `contextgate-support`.
