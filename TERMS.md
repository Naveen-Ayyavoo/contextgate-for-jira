# Terms of Service — ContextGate for Jira

**Effective Date:** December 20, 2026  
**Service Provider:** Naveen A. *(independent developer)*  
**App Name:** ContextGate for Jira *(public branding: `ContextGate`; trademark and name availability have not been independently verified)*  
**Applies To:** ContextGate for Jira — **Production Release `3.4.0`** *(presentation-only UI refinement over `v3.3.0` with zero substantive changes to functionality, scopes, or terms; Atlassian Forge app, Major Version `3`, Forge App ID `ari:cloud:ecosystem::app/63af16a3-db10-4620-ad13-ff2b67254967`)*  
**Platform:** Atlassian Forge (`nodejs26.x`, native UI Kit 2, Runs on Atlassian eligible)  
**Product Compatibility:** Jira Cloud (`required: true`), Confluence Cloud (`required: false`)  
**Privacy Policy:** [`PRIVACY.md`](./PRIVACY.md)  
**Confidential Inquiries (Privacy & Terms):** [`contextgate.privacy@gmail.com`](mailto:contextgate.privacy@gmail.com)  
**Public Non-Sensitive Support:** [https://github.com/Naveen-Ayyavoo/contextgate-support/issues](https://github.com/Naveen-Ayyavoo/contextgate-support/issues)

> **Public Issue Tracker Warning:** The GitHub support link above is a **public issue tracker**. **Do NOT post sensitive or confidential information in public issues**, including personal data, names, email addresses, Atlassian `accountId` values, Jira or Confluence URLs, tenant hostnames, issue keys or summaries, restricted page titles, screenshots containing customer data, private logs, tokens, or credentials. Use `contextgate.privacy@gmail.com` for confidential privacy, personal-data, or terms inquiries.

These Terms of Service ("Terms") govern your installation and use of **ContextGate for Jira** ("ContextGate" or the "App"), provided by **Naveen A.** ("Provider", "we", or "us"). By installing, enabling, or using ContextGate, you agree to these Terms. If you do not agree, do not install the App, or uninstall it from your Atlassian Cloud site.

**Independence from Atlassian:** ContextGate is an independent third-party Forge application and is **not** developed, sold, or warranted by Atlassian. Atlassian is not a party to these Terms. Your use of Jira Cloud, Confluence Cloud, Atlassian Forge, and Atlassian Rovo remains separately governed by your agreements with Atlassian.

---

## 1. Service Provider

ContextGate for Jira is developed and maintained by **Naveen A.**, an independent individual developer. It is an early-stage application and is not operated as an incorporated entity or certified enterprise vendor.

---

## 2. Purpose and Supported Functionality

ContextGate helps Jira users check whether a Jira issue's current assignee can access the primary Jira issue and discovered same-site linked Jira issues and supported Confluence pages, track human-controlled access requests, and manage automated retention and privacy reporting.

Supported capabilities in **Production Release `3.4.0`** *(functionality unchanged from `v3.3.0`)* include:
- **ContextGate Issue Panel (Jira Cloud):** On-demand readiness evaluation, viewer-gated redaction, duplicate-safe access-request tracking, requester/admin cancellation, and an opt-in neutral Jira comment (`asUser()`, unchecked by default).
- **ContextGate Project Hub (Jira Cloud):** Project-scoped view of tracked access requests, cursor-based pagination, live viewer-scoped revalidation, **Clear Saved Request History** for users holding effective project-scoped `ADMINISTER_PROJECTS` permission, a read-only **Simulated Preview**, and a **60-Second Live Verification Guide**.
- **`ContextGate Triage` Rovo Agent (optional, read-only `GET` action):** Evaluates **1–5 explicitly selected Jira work items**, deterministically ranks blockers, distinguishes saved `OPEN` requests from restored live access, and links to the Issue Panel. It is **never** assignable as a Jira Assignee and performs zero persistent writes. *(Available only on Atlassian Cloud plans that include Rovo — Standard, Premium, and Enterprise; unavailable on Jira Cloud Free plans.)*
- **Automated Daily Privacy Sync:** One private daily Forge `scheduledTrigger` for Atlassian Personal Data Reporting (`report:personal-data`), active-account refresh, closed-account erasure/anonymization, and 90-day retention enforcement.

ContextGate **never** automatically grants, modifies, or removes Jira or Confluence permissions, and does **not** edit or delete Jira comments.

---

## 3. User Eligibility and Authorized Use

You may install or use ContextGate only if:
- You hold a valid Atlassian Cloud subscription for Jira Cloud (and, where used, Confluence Cloud and an eligible Rovo plan).
- You are authorized by your organization or site administrator to install apps or access the Jira/Confluence resources evaluated by the App.
- Your use complies with these Terms, applicable Atlassian terms, and applicable laws.

If you install ContextGate on behalf of an organization or site, you represent that you have authority to bind that organization or site to these Terms.

---

## 4. Administrator Responsibilities and Access Approval Authority

Site and project administrators remain solely responsible for:
- Configuring and enforcing Jira and Confluence permissions, Issue Security Levels, Confluence page and space restrictions, and user provisioning/deprovisioning.
- Reviewing whether to install, keep, or uninstall ContextGate and consenting to its 9 declared least-privilege scopes.
- Determining who is authorized to approve or grant access to any Jira issue or Confluence page. Any suggested contact displayed by ContextGate is marked `SUGGESTED_ONLY` — it does **not** verify approval authority or confirm Jira issue access.
- Executing **Clear Saved Request History** when appropriate. *(On Jira Cloud Free sites where Jira reports `ADMINISTER_PROJECTS: false` even for site owners, this button is intentionally hidden.)*
- Reviewing the audience of any Jira issue before opting in to post a neutral Jira comment (comments are visible to every user who can browse that issue).

---

## 5. Limitations of Context Readiness and Permission Verification

ContextGate provides decision-support checks only and does **not** guarantee complete readiness, security, or uninterrupted access:
- **Limited scope of `READY`:** A `READY` status means **only** that the primary Jira issue and discovered same-site supported context (linked Jira issues from `issuelinks`, remote links, descriptions, up to 100 latest visible comments, and supported Confluence pages) appeared accessible to the current assignee at the time of evaluation. It does **not** guarantee total task readiness or future permission stability.
- **Excluded or unsupported items:** External/off-site links, Confluence `/wiki/x/` shortlinks, Confluence blog posts/whiteboards/databases/folders, restricted-comment-only links (for non-assignees), and truncated discovery results are not treated as verified accessible.
- **Distributed timing & platform limits:** Jira, Confluence, and Forge storage do not support distributed two-phase commit; narrow race windows can occur between live checks and subsequent actions. Optional Jira comment delivery notifications are not verified.
- **Operational ceilings & live-verification boundaries:** Background privacy sweeps are bounded (e.g., `<= 2,000` active accounts / `180 KB` accumulator, `<= 2,400` watermark keys per orphan-cleanup run, `20`-record Project Hub/cleanup batches, and platform execution timeouts). Certain edge paths (including live authoritative closed-account erasure, Jira-only disconnected sites, and paid-site bulk cleanup) are currently verified through automated tests rather than live production trials.

---

## 6. Rovo AI-Assisted Triage, Potential Inaccuracies, and Human Verification

`ContextGate Triage` is powered by **Atlassian Rovo** on top of ContextGate's read-only backend `GET` action:
- **No guarantee of AI accuracy:** Although ContextGate computes readiness statuses and issue ordering deterministically in its backend, **Atlassian Rovo** controls natural-language prose generation, formatting, and pre-call input normalization (including silently dropping or modifying tokens before invoking the action).
- **Potential inaccuracies & prompt injection:** Rovo responses may paraphrase inaccurately, synthesize incorrect URLs or labels, omit qualifications, or be affected by indirect prompt injections embedded in authorized Jira or Confluence content. Backend text sanitization reduces risk but does **not** guarantee complete immunity from phishing or prompt-injection attempts.
- **Human verification required:** Always verify critical readiness verdicts, statuses, links, assignees, and approval decisions directly in Jira, Confluence, or the **ContextGate Issue Panel** before granting access or handing off work. Read-only triage never closes a saved `OPEN` request, even when restored live access is observed.

---

## 7. Acceptable Use and Prohibited Activities

You agree not to:
- Use ContextGate for unlawful purposes or in violation of applicable Atlassian terms or organizational policies.
- Attempt to bypass authorization checks, viewer-gated redaction, tenant isolation, runtime context binding, or rate/budget limits.
- Run automated scripts, floods, or replay loops designed to degrade availability, spam Jira comments, or exhaust Atlassian Forge or Rovo quotas.
- Probe restricted resources or infer unauthorized metadata outside legitimate project workflows.
- Submit sensitive data, personal identifiers, credentials, or customer content to public issue trackers.
- Reverse engineer, copy, or redistribute ContextGate in violation of these Terms or applicable law.

---

## 8. Privacy and Personal Data Handling

ContextGate's collection, transient processing, storage, retention, erasure, and logging practices are described in detail in the [**Privacy Policy (`PRIVACY.md`)**](./PRIVACY.md). Key boundaries include:
- ContextGate declares **9 least-privilege scopes**, **zero external servers**, **zero app-declared external egress**, and **zero app-integrated third-party AI or analytics services**.
- The only personal identifiers persisted by ContextGate in Forge-hosted `storage:app` are Atlassian `accountId` strings (plus anonymized sentinel `ERASED_USER` after requester erasure). Operational logs contain zero personal identifiers (retained **30 days** in Forge Console/CLI; **14-day** programmatic Export API window).
- When `ContextGate Triage` is used, user prompts and sanitized action outputs (including authorized assignee display names without `accountId`) are processed by **Atlassian Rovo** and Atlassian-managed LLM subprocessors (under Zero Data Retention agreements unless restricted to Atlassian-hosted models by your organization), retained in your Rovo Chat conversation history and for **30 days** by Atlassian for safety/security monitoring, with residency aligned to your host Jira/Confluence region. ContextGate does **not** control Rovo's internal storage, retention, rendering, or deletion.
- ContextGate does not claim SOC 2, ISO 27001, HIPAA, or independent legal compliance certification.

---

## 9. Current Free Distribution and Atlassian / Rovo Costs

- ContextGate is currently distributed **free of charge** via an Atlassian Forge sharing link (`Sharing with anyone`, Major Version `3`).
- Free distribution today does **not** guarantee permanent free availability. The Provider may introduce pricing, usage tiers, feature changes, or discontinue distribution in the future, with notice posted alongside updated documentation or terms.
- Free use of ContextGate does **not** include free Atlassian Cloud products or Rovo capacity. Customers remain solely responsible for their Jira Cloud, Confluence Cloud, and Atlassian Rovo subscriptions, pooled credit allowances, and any pay-as-you-go overages billed by Atlassian.

---

## 10. Availability, Platform Dependencies, and No SLA

ContextGate is provided on an **"as available"** basis with **no contractual service-level agreement (SLA)**, guaranteed uptime, guaranteed maintenance schedule, or guaranteed support response time. Operation depends on Atlassian Forge, Jira Cloud, optional Confluence Cloud, Atlassian Rovo, Atlassian's Personal Data Reporting APIs, and your site configuration. Changes, throttling, quotas, outages, or deprecation of Atlassian platform services may affect or interrupt ContextGate without liability to the Provider.

---

## 11. Intellectual Property and User Data Ownership

- **Your data:** You and your organization retain all rights, title, and interest in your Jira issues, Confluence pages, comments, configurations, and personal data. ContextGate does not claim ownership of customer data.
- **Provider rights:** Naveen A. retains all rights, title, and interest in ContextGate's source code, interface, documentation, and branding (except open-source components and Atlassian platform assets governed by their respective licenses). *Note: Public product name/trademark availability has not been independently verified.*
- **License grant:** Subject to these Terms, the Provider grants you a limited, non-exclusive, non-transferable, revocable right to install and use ContextGate on your authorized Atlassian Cloud sites for internal business or evaluation purposes while properly installed.

---

## 12. Uninstallation, Termination, and Data Retention

- **Uninstallation by you:** Site administrators may stop using and uninstall ContextGate at any time via Atlassian Cloud app administration.
- **Termination or suspension by Provider:** The Provider may suspend access, revoke sharing, or discontinue ContextGate at any time for material breach, security/abuse risk, legal necessity, or app retirement.
- **Data retention & deletion:**
  - Active `access-request` records and capped `priv:acct:*` watermarks follow a uniform **90-day hard TTL** from `createdAt` (Forge asynchronous TTL removal may take up to **48 hours** after expiry).
  - Upon uninstallation, Forge-hosted app storage is soft-deleted and retained by Atlassian for **28 days** (with a **21-day** recovery request window). Reinstalling creates a separate installation and does not auto-restore prior data or reset the 28-day window.
  - Optional **Jira comments** posted via `asUser()` are native Jira Cloud data and are **never** edited or deleted by ContextGate, including during Project Hub cleanup, automated erasure, or uninstallation.

---

## 13. Warranty Disclaimer and Limitation of Liability

To the maximum extent permitted by applicable law:
- **Disclaimer:** ContextGate is provided **"AS IS"** and **"AS AVAILABLE"**, without warranties of any kind, whether express, implied, or statutory, including implied warranties of merchantability, fitness for a particular purpose, non-infringement, uninterrupted or error-free operation, guaranteed security, guaranteed context readiness, or complete AI accuracy.
- **Limitation of liability:** Naveen A. will not be liable for any indirect, incidental, consequential, special, exemplary, or punitive damages, or for loss of profits, revenue, goodwill, data, or business interruption arising out of or relating to your use of (or inability to use) ContextGate, including decisions made in reliance on readiness checks or Rovo AI outputs, unauthorized access resulting from native Atlassian permission settings, or Atlassian/Rovo platform outages, changes, or charges.
- **Non-waivable rights:** Nothing in these Terms excludes, restricts, or modifies any warranty, consumer protection, or statutory right that cannot lawfully be excluded or limited under applicable law.

---

## 14. Changes to These Terms and Contact Information

We may update these Terms from time to time to reflect changes in features, distribution, pricing, platform rules, or legal obligations. Updated Terms will carry a revised effective date. Continued use of ContextGate after updated Terms take effect indicates acceptance; if you disagree, uninstall the App.

- **Confidential Privacy, Personal-Data, and Terms Inquiries:** [`contextgate.privacy@gmail.com`](mailto:contextgate.privacy@gmail.com)
- **Public Non-Sensitive Support & Bug Reports:** [https://github.com/Naveen-Ayyavoo/contextgate-support/issues](https://github.com/Naveen-Ayyavoo/contextgate-support/issues) *(public — **never** post personal data, `accountId` values, emails, names, tenant URLs, issue keys/summaries, restricted page titles, screenshots containing customer data, private logs, tokens, or credentials)*
