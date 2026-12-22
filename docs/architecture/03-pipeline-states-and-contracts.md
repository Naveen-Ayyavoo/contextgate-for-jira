# Pipeline, Result States, Concurrency, Remediation, Budgets & API Contracts

**Date:** 2026-12-18 (Final Targeted Selective Revision — Independent Review Gaps G1–G10 Closed)  
**Covers:** Discovery & Verification Pipeline (`G1`, `G3`, `G6`), Unified 16-State Contracts & Exhaustive Error Mapping (`G3`, `G7`), Custom Entity Storage Concurrency & Stale Actions (`G4`, `G5`), Governed Remediation Semantics (`G2`, `G8`), Reliability & Spending Governance (`G9`), and Manifest, Scopes, Project Isolation & Canonical DTOs (`G2`, `G4`, `G10`).

---

## 1. Deterministic Context Discovery & Access Verification Pipeline

Every `evaluateIssueReadiness` invocation executes a strictly ordered, budget-bounded 6-stage pipeline within an **18-second soft execution deadline** (inside Forge's documented 25-second synchronous resolver timeout):

```mermaid
flowchart LR
    S1["Stage 1: Auth Guard\n(asUser issue GET +\ncontext & host binding)"] --> S2["Stage 2: Strict Discovery\n(HTTPS URLs + RemoteLinks +\nPaginated Comments + Type Filter)"]
    S2 --> S3["Stage 3: Jira Checks\n(Primary Issue + Viewer-Gated\nissuelinks via asApp/asUser)"]
    S3 --> S4["Stage 4: Confluence Checks\n(Pages ONLY: asUser self OR\nViewer-Gated decoupled asApp)"]
    S4 --> S5["Stage 5: Unified Projector\n(Redaction Policy +\nOpaque HMAC actionRef)"]
    S5 --> S6["Stage 6: KVS Reconciliation\n(Custom Entity Hydration +\nConditional State Sync)"]
```

### Stage-by-Stage Normative Rules

1. **Stage 1 — Server-Side Auth Guard & Context Binding:**
   - Derive `viewerAccountId = req.context.accountId`, `issueId = req.context.extension.issue.id` (validate `/^\d+$/`), and `currentSiteHost` from `req.context.siteUrl` (fallback: `asUser()` `GET /rest/api/3/serverInfo`, cached per warm runtime container).
   - Call `api.asUser().requestJira(route\`/rest/api/3/issue/${issueId}?fields=summary,description,issuelinks,assignee,reporter,project,security\`)`.
   - If status ≠ `200`, **ABORT immediately** with `403 FORBIDDEN` (fail closed before any `asApp()` or KVS call).
   - Record `currentProjectId = issue.fields.project.id` and `assignee = issue.fields.assignee`.
   - Determine `viewerIsAssignee = Boolean(assignee && viewerAccountId === assignee.accountId)`.

2. **Stage 2 — Strict Deterministic Context Discovery (`src/discovery/extractor.js`, `G6`):**
   - **Data sources (all fetched strictly via `api.asUser()` so Jira enforces comment visibility natively):**
     1. `GET /rest/api/3/issue/${issueId}/remotelink` — if non-`200`/timeout, set `remoteLinksFetched = false` and `discoveryComplete = false` (never silently assume 0 remote links).
     2. `issue.fields.description` ADF (`inlineCard`, `blockCard`, `embedCard`, `text` `link` marks, recursive traversal).
     3. **Paginated Jira comments:** `GET /rest/api/3/issue/${issueId}/comment?orderBy=-created&startAt=0&maxResults=50` (up to **2 pages = max 100 latest comments**). If `response.total > fetchedCount` or a comment page fetch fails, set `commentsTruncated = true`, `omittedCommentsCount = Math.max(0, total - fetchedCount)`, and `discoveryComplete = false`.
     4. `issue.fields.issuelinks` (`inwardIssue` / `outwardIssue`, already viewer-filtered by Jira on `asUser()`).
   - **Strict URL validation (applied to every extracted URL):**
     - Must parse cleanly with `new URL(rawUrl)`.
     - Must use `protocol === 'https:'` (reject `http:`, `javascript:`, `data:`, `file:`, etc. → `MALFORMED_URL`).
     - Must have empty `username` and `password`, and default port (`""` or `"443"`), else `MALFORMED_URL`.
     - Host comparison: `parsed.hostname.toLowerCase() === currentSiteHost.toLowerCase()`. Any valid HTTPS URL on a different hostname is classified **`EXTERNAL_HOST`** (outside same-site scope; never fetched).
   - **Consistent Remote Link `globalId` & `object.url` handling:**
     - If `object.url` is present, validate `object.url` FIRST:
       - If `object.url` is `EXTERNAL_HOST` → classify `EXTERNAL_HOST` and **ignore `globalId`** (prevents cross-tenant ID probing).
       - If `object.url` is `MALFORMED_URL` → classify `MALFORMED_URL`.
       - If `object.url` is valid same-site and yields a `contentId`, compare against `globalId` `pageId=(\d+)` (if present): if they **conflict**, classify as **`MALFORMED_URL`** (`reasonKey: "remotelink_id_conflict"`).
     - Only accept `globalId`-only `pageId` (validated `/^\d{1,19}$/`) when `object.url` is absent or is a canonical same-site `/wiki/...` URL without a conflicting ID.
   - **Resource-type-aware classification (MVP honest scope — no unnecessary format expansion):**
     - **Supported Confluence Page URLs (`resourceType: "confluence_page"`):**
       - `/wiki/spaces/<SPACE_KEY>/pages/<ID>(/.*)?`
       - `/wiki/spaces/<SPACE_KEY>/pages/edit-v2/<ID>(/.*)?`
       - `/wiki/pages/viewpage.action?pageId=<ID>`
       *(All `<ID>` validated strictly `/^\d{1,19}$/`.)*
     - **Confluence Shortlinks (`resourceType: "confluence_shortlink"`):** `/wiki/x/<token>` → **`UNRESOLVED_SHORTLINK`** (never followed via outbound HTTP redirect).
     - **Unsupported Same-Site Confluence Resource Types (`resourceType: "unsupported_internal"`):**
       - Blog posts (`/wiki/spaces/<K>/blog/...`), whiteboards (`/wiki/spaces/<K>/whiteboard/...`), databases (`/wiki/spaces/<K>/database/...`), folders (`/wiki/spaces/<K>/folder/...`), space overviews (`/wiki/spaces/<K>/overview`), attachments, live docs, or any other `/wiki/...` path not matching supported Page patterns → **`UNSUPPORTED_RESOURCE_TYPE`** (with explicit `resourceSubtype`, e.g., `confluence_blogpost`, `confluence_whiteboard`, `confluence_database`, `confluence_folder`, `confluence_overview`, `confluence_other`). **NEVER** passed to `GET /wiki/api/v2/pages/{id}`!
     - **Same-Site Jira URLs in ADF/Comments/RemoteLinks:**
       - Match `/browse/<ISSUE_KEY>` or `selectedIssue=<ISSUE_KEY>`.
       - If `<ISSUE_KEY>` equals the primary `issue.key` → ignore self-link (not counted as unsupported).
       - If `<ISSUE_KEY>` matches an issue already present in `issue.fields.issuelinks` → merge provenance into that `jira_issue` item (no duplicate).
       - Otherwise → classify honestly as **`UNSUPPORTED_RESOURCE_TYPE`** (`resourceSubtype: "jira_unlinked_url"`, guidance: *"Mentioned Jira URL — add as a Jira Issue Link for automated verification"*). Zero extra per-URL Jira calls and zero comment-injected Jira probing!
   - **Deduplication & Deterministic Caps:**
     - Deduplicate supported Confluence pages by numeric `contentId`, linked Jira issues by numeric `id`, and unsupported/shortlink/malformed items by normalized URL (without query/hash secret bloat).
     - Deterministic caps: max **20** unique Confluence pages + max **20** unique linked Jira issues + max **20** other internal items per evaluation. If any cap is exceeded, set `truncatedLinks = true`, record `omittedLinksCount`, and set `discoveryComplete = false`.
   - **If `assignee === null`:** Skip Stages 3–4 (no cross-user verification), still return `overallStatus: "NO_ASSIGNEE"`, `discoveryStatus`, and `coverage` counts cleanly.

3. **Stage 3 — Jira Primary Issue & Linked-Issue Verification (Symmetric Viewer Gate, `G1`, `G3`):**
   - **Hard Bans:**
     - NEVER call `GET /rest/api/3/user/permission/search` (proven false positive on `issue 47661`).
     - NEVER call `asApp()` `GET /rest/api/3/issue/{id}` to probe existence of resources the viewer cannot read.
   - **Primary Jira Issue Accessibility (`primaryIssueAccess`):**
     - If `viewerIsAssignee === true`: Stage 1 `asUser()` `GET /rest/api/3/issue/${issueId}` already returned `200`, so `primaryIssueAccess.status = "CONFIRMED_ACCESSIBLE"` (`verificationSource: "jira_asUser_self"`).
     - If `viewerIsAssignee === false`: Viewer already passed Stage 1 `asUser()` `200` (proving existence AND viewer authorization on `issueId`), so `issueId` is included in the single `asApp()` bulk check below.
   - **Linked Jira Issues (`issue.fields.issuelinks`):**
     - Because `issue.fields.issuelinks` is returned from Stage 1's **`asUser()`** call, every returned `inwardIssue`/`outwardIssue` (`id`, `key`, `fields.summary`) is **both confirmed existing AND viewer-authorized**.
     - If `viewerIsAssignee === true`: every linked issue visible in `asUser()` `issuelinks` is already accessible to the assignee (`CONFIRMED_ACCESSIBLE`, `jira_asUser_self`).
     - If `viewerIsAssignee === false`: invoke **`asApp()` `POST /rest/api/3/permissions/check` ONCE in batch** with `{ accountId: assignee.accountId, projectPermissions: [{ permissions: ["BROWSE_PROJECTS"], issues: [issueId, ...viewerAuthorizedLinkedIds] }] }`:
       - Map response strictly via Section 2's exhaustive response table (`200` validated schema → ID present = `CONFIRMED_ACCESSIBLE`, ID omitted = `CONFIRMED_RESTRICTED` because both existence AND viewer authorization were confirmed via `asUser()`; `404` unknown user → `TARGET_USER_NOT_FOUND`; malformed `200` → `CHECK_FAILED_MALFORMED_RESPONSE`; `401`/`403`/`429`/`5xx`/timeout → explicit failure enums).

4. **Stage 4 — Confluence Supported Page Verification (Decoupled & Viewer-Gated, `G1`, `G6`, `G7`):**
   - **Runs ONLY for `resourceType === "confluence_page"`** (never for blogposts, whiteboards, databases, etc.).
   - **CRITICAL PRESERVED RULE (ADR-002 — Verified 2026-12-18 on `page 4161537`):**
     - Treat `POST /wiki/rest/api/content/{id}/permission/check` **completely independently** of `asApp()` content retrieval.
     - NEVER call `asApp()` `GET /wiki/api/v2/pages/{id}`, NEVER call `/restriction*`, NEVER use `authorize().onConfluenceContent().canRead()` for cross-user checks, and **NEVER downgrade an explicit `200 OK` verdict** from `permission/check`!
   - Execute with `MAX_CONCURRENCY = 4`, `4,000 ms` per-request timeout, checking remaining budget against the **18s soft deadline** before dispatching each page:
   - **Path A — Viewer IS the Assignee (`viewerIsAssignee === true`):**
     - Call `api.asUser().requestConfluence(route\`/wiki/rest/api/content/${pageId}/permission/check\`)` with `{ subject: { type: "user", identifier: viewerAccountId }, operation: "read" }`.
     - Validate JSON schema (`typeof body?.hasPermission === 'boolean'`, else `CHECK_FAILED_MALFORMED_RESPONSE`).
     - If `200` + `hasPermission === true` → `CONFIRMED_ACCESSIBLE` (`confluence_permission_check_asUser_self`); then call `api.asUser().requestConfluence(route\`/wiki/api/v2/pages/${pageId}\`)` strictly for display metadata (`title`, `spaceId`, `ownerId`).
     - If `200` + `hasPermission === false` → `CONFIRMED_RESTRICTED` (`redacted: true`, do NOT call page GET).
     - If `404` → `NOT_FOUND_OR_INACCESSIBLE` (`redacted: true`; cannot distinguish deleted vs restricted).
   - **Path B — Viewer is NOT the Assignee (Assignor Pre-Flight with Viewer Gate):**
     - **Step 4B.1 (Viewer Authorization & Existence Gate via `asUser()` ONLY):**
       Call `api.asUser().requestConfluence(route\`/wiki/api/v2/pages/${pageId}\`)`.
       - `403` or `404` → viewer lacks read access (or page does not exist). **STOP — 0 `asApp()` calls** → `UNVERIFIABLE_VIEWER_RESTRICTED` (`redacted: true`).
       - `401` / missing Confluence site link → `CONFLUENCE_NOT_CONNECTED` (short-circuit remaining Confluence page calls cleanly).
       - Other error/timeout → map via Section 2 error table (do NOT proceed to `asApp()`).
     - **Step 4B.2 (Decoupled Target Permission Check via `asApp()`):**
       Only after Step 4B.1 returned `200 OK` (proving page existence, page resource type, AND viewer authorization), invoke `api.asApp().requestConfluence(route\`/wiki/rest/api/content/${pageId}/permission/check\`)` with `{ subject: { type: "user", identifier: assignee.accountId }, operation: "read" }`:
       - Map strictly via Section 2 response table (`200` + `hasPermission: true` → `CONFIRMED_ACCESSIBLE`; `200` + `hasPermission: false` → `CONFIRMED_RESTRICTED`; `404` `No user with id` → `TARGET_USER_NOT_FOUND`; `404` `Content not found` while viewer `asUser()` was `200` → `UNVERIFIABLE_APP_RESTRICTED`; malformed `200` → `CHECK_FAILED_MALFORMED_RESPONSE`; etc.).
     - **Step 4B.3 (Optional Suggested Contact Enrichment — `asUser()` ONLY, Budgeted):**
       Only for items classified `CONFIRMED_RESTRICTED` where viewer `asUser()` returned `200 OK`: use `page.ownerId` (fallback `authorId`) as `suggestedContact` (`confluence_page_owner`, `contactConfidence: "SUGGESTED_ONLY"`). If missing, optionally query `asUser()` `GET /wiki/api/v2/spaces/${spaceId}/permissions` (deduplicated per `spaceId`, capped at **5 unique spaces** per evaluation) to locate an individual user space admin (`confluence_space_admin`) or flag group-based space administration (`group_admin_manual`) without enumerating group members.

5. **Stage 5 — Unified Redacting Projector & Opaque `actionRef` Minting (`src/security/projector.js`, `G2`):**
   - Apply the single output confidentiality policy (see [02-security-and-authorization-model.md](02-security-and-authorization-model.md#3-unified-output-confidentiality--redaction-policy-g2)).
   - For every actionable item (`CONFIRMED_RESTRICTED` or `TARGET_USER_NOT_FOUND`, and only when permitted by viewer/assignee rules), mint an opaque HMAC-SHA256 `actionRef` bound to `(viewerAccountId, issueId, assignee.accountId, resourceType, resourceId, exp = now + 15m)`.
   - Compute deterministic `overallStatus`, `discoveryStatus`, and `coverage` using Section 2's aggregation function.

6. **Stage 6 — Custom Entity Request Hydration & Conditional Reconciliation (`src/remediation/service.js`, `G4`, `G5`):**
   - Query `access-request` Custom Entity via index `by-issue` (`partition: [issueId]`, bounded limit `50`).
   - Conditionally reconcile each `OPEN` record (using `kvs.transact()` matching `version` and `status === 'OPEN'`):
     1. If `assignee === null` or `record.targetAssigneeAccountId !== assignee.accountId` → transition to `SUPERSEDED` (`supersededReason: "ASSIGNEE_CHANGED"`).
     2. Else if `record.resourceType`/`record.resourceId` evaluated to `CONFIRMED_ACCESSIBLE` in this run → transition to `REVERIFIED_RESOLVED` (`resolvedAt = now`).
     3. Else if **`discoveryComplete === true`** AND `(record.resourceType, record.resourceId)` is no longer in the live discovered set (and is not the primary issue) → transition to `SUPERSEDED` (`supersededReason: "LINK_REMOVED"`). *(NEVER supersede due to partial discovery or truncation!)*
     4. If `record.projectId !== currentProjectId` (issue was moved to a new project) → conditionally update `projectId` to `currentProjectId` so `by-project` heals cleanly.
   - Hydrate `AccessRequestView` display titles dynamically from Stage 4/5's `asUser()` results — redacted whenever viewer lacks read access.

---

## 2. Unified State Contracts, Exhaustive Error Mapping & Deterministic Aggregation (`G3`, `G7`)

### 2.1 Canonical 16-State `ItemVerificationStatus` Enum (Single Source of Truth)

| Status Enum | Category | Authoritative Basis | UI Severity | Rollup Impact |
|---|---|---|---|---|
| `CONFIRMED_ACCESSIBLE` | Verified OK | Jira `asUser()`/`asApp()` bulk check includes ID; OR Confluence `permission/check` `200` + `hasPermission === true` | Green (`Accessible`) | Satisfies `READY` |
| `CONFIRMED_RESTRICTED` | Confirmed Blocker | Viewer-authorized confirmed-existing Jira issue omitted by bulk check; OR Confluence `permission/check` `200` + `hasPermission === false` | Red (`Blocked`) | Forces `ACTION_REQUIRED` |
| `TARGET_USER_NOT_FOUND` | Confirmed Blocker | Jira bulk check `404` unknown user; OR Confluence `permission/check` `404` matching `No user with id`. **Never infers product license tier as verified fact.** | Red (`User Not Found in Product`) | Forces `ACTION_REQUIRED` |
| `UNVERIFIABLE_APP_RESTRICTED` | Uncertain | Viewer `asUser()` page GET `200` + Confluence `permission/check` *itself* `404 Content not found` | Yellow (`Needs Assignee Check`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `UNVERIFIABLE_VIEWER_RESTRICTED` | Uncertain / Redacted | Non-assignee viewer `asUser()` `403`/`404` on Jira or Confluence resource (`asApp()` suppressed) | Gray (`Restricted to Viewer`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `NOT_FOUND_OR_INACCESSIBLE` | Uncertain | Assignee `asUser()` `404`/`403` (cannot distinguish deleted vs restricted) or unconfirmed resource existence | Yellow (`Not Found / Inaccessible`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `UNRESOLVED_SHORTLINK` | Discovery Gap | Same-site `/wiki/x/<token>` shortlink (cannot resolve without redirect egress) | Gray (`Shortlink — Manual Check`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `UNSUPPORTED_RESOURCE_TYPE` | Discovery Gap | Same-site Confluence blogpost/whiteboard/database/folder/overview/other OR same-site Jira URL outside `issuelinks` | Gray (`Unsupported Link Type`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `MALFORMED_URL` | Discovery Gap | Invalid URL syntax, non-HTTPS, URL credentials, non-default port, or `globalId`/`object.url` ID conflict | Yellow (`Invalid Link`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `EXTERNAL_HOST` | Out of Scope | Valid HTTPS URL on external hostname (`host !== currentSiteHost`) | Neutral (`External — Skipped`) | Excluded from internal readiness; surfaced in `coverage.externalSkippedCount` |
| `CONFLUENCE_NOT_CONNECTED` | Product Unavailable | Confluence app not installed/connected on site (`401` / Forge missing installation) | Yellow (`Connect Confluence`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `CHECK_FAILED_AUTH` | Auth Error | Unexpected HTTP `401` or token failure on Jira / authenticated product call | Yellow (`Auth Error`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `CHECK_FAILED_INSUFFICIENT_AUTHORITY` | Authority Error | HTTP `403` on `asApp()` permission-check endpoint or missing app scope/site authority | Yellow (`Insufficient Authority`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `CHECK_FAILED_MALFORMED_RESPONSE` | Contract Error | HTTP `200` with non-JSON body or missing/wrong-typed fields (e.g., `hasPermission` not boolean, missing `projectPermissions[]`) | Yellow (`Unexpected Response`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `CHECK_FAILED_TIMEOUT` | Timeout / Budget | Per-request 4s timeout OR 18s soft evaluation deadline reached | Yellow (`Timed Out`) | Blocks `READY` → `NEEDS_VERIFICATION` |
| `CHECK_FAILED_API_ERROR` | Transient / Runtime Error | HTTP `429` after bounded retry exhaustion, `5xx`, or network/transport failure | Yellow (`Check Error`) | Blocks `READY` → `NEEDS_VERIFICATION` |

### 2.2 Exhaustive HTTP & Failure Response Mapping Matrix (`G7`)

| Endpoint & Context | HTTP / Failure Condition | Exact Mapped `ItemVerificationStatus` | `reasonKey` | Notes |
|---|---|---|---|---|
| **Jira `POST /rest/api/3/permissions/check` (`asApp`)** | `200` + valid `projectPermissions[0].issues[]` includes ID | `CONFIRMED_ACCESSIBLE` | `null` | Authoritative |
| | `200` + valid array omits viewer-authorized confirmed ID | `CONFIRMED_RESTRICTED` | `"jira_browse_denied"` | Primary or linked issue |
| | `200` + invalid JSON / missing `projectPermissions` array | `CHECK_FAILED_MALFORMED_RESPONSE` | `"malformed_jira_permissions_body"` | Fail closed; never coerce to true/false |
| | `404` + message indicates specified user does not exist | `TARGET_USER_NOT_FOUND` | `"jira_user_not_found"` | Never claim license tier |
| | `404` (ambiguous / non-user message) | `NOT_FOUND_OR_INACCESSIBLE` | `"jira_http_404_ambiguous"` | Never claim deleted/restricted |
| | `401` | `CHECK_FAILED_AUTH` | `"http_401"` | — |
| | `403` | `CHECK_FAILED_INSUFFICIENT_AUTHORITY` | `"http_403"` | — |
| | `429` (after max 1 bounded retry) | `CHECK_FAILED_API_ERROR` | `"http_429_rate_limited"` | — |
| | `5xx` (after max 1 bounded retry) / network error | `CHECK_FAILED_API_ERROR` | `"http_5xx"` / `"network_error"` | — |
| | Abort / 4s per-call timeout / 18s soft deadline | `CHECK_FAILED_TIMEOUT` | `"request_timeout"` / `"evaluation_deadline_exceeded"` | — |
| **Confluence `POST /wiki/rest/api/content/{id}/permission/check` (`asApp` or `asUser` self)** | `200` + `typeof hasPermission === 'boolean'` (`true`) | `CONFIRMED_ACCESSIBLE` | `null` | Never downgraded on `asApp` page GET `404` |
| | `200` + `typeof hasPermission === 'boolean'` (`false`) | `CONFIRMED_RESTRICTED` | `errors[0].message.key \|\| "confluence_permission_denied"` | Redacted if `viewerIsAssignee` |
| | `200` + non-JSON or `typeof hasPermission !== 'boolean'` | `CHECK_FAILED_MALFORMED_RESPONSE` | `"malformed_confluence_permission_body"` | Fail closed |
| | `404` + body matches `/No user with id/i` | `TARGET_USER_NOT_FOUND` | `"confluence_user_not_found"` | Copy: *"Account not found in Confluence (may be unprovisioned, deactivated, or unknown). Does not confirm license tier."* |
| | `404` + body matches `/Content not found/i` (after viewer `asUser()` page GET `200`) | `UNVERIFIABLE_APP_RESTRICTED` | `"confluence_permission_check_404"` | Fallback to Assignee `asUser()` self-check |
| | `404` (during assignee `asUser()` self-check OR ambiguous `404`) | `NOT_FOUND_OR_INACCESSIBLE` | `"confluence_http_404_ambiguous"` | Cannot distinguish deleted vs restricted |
| | `401` or Forge missing-Confluence-installation error | `CONFLUENCE_NOT_CONNECTED` | `"confluence_not_connected"` | Short-circuit remaining Confluence calls |
| | `403` (on `asApp()` check when Confluence IS connected) | `CHECK_FAILED_INSUFFICIENT_AUTHORITY` | `"http_403"` | — |
| | `429` (after max 1 retry) / `5xx` / network error | `CHECK_FAILED_API_ERROR` | `"http_429_rate_limited"` / `"http_5xx"` / `"network_error"` | — |
| | Abort / 4s timeout / 18s soft deadline | `CHECK_FAILED_TIMEOUT` | `"request_timeout"` / `"evaluation_deadline_exceeded"` | — |

### 2.3 Exhaustive Deterministic `overallStatus` Aggregation Function (`G3`)

Define `internalItems = items.filter(i => i.status !== 'EXTERNAL_HOST')` and `allChecked = [primaryIssueAccess, ...internalItems]`.

Evaluate strictly in precedence order:
1. **`NO_ASSIGNEE`** — if `assignee === null`.
2. **`ACTION_REQUIRED`** — if `allChecked.some(x => x.status === 'CONFIRMED_RESTRICTED' || x.status === 'TARGET_USER_NOT_FOUND')`.
3. **`NEEDS_VERIFICATION`** — if ANY of the following holds:
   - `primaryIssueAccess.status !== 'CONFIRMED_ACCESSIBLE'`, OR
   - `discoveryStatus !== 'COMPLETE'` (i.e. `!coverage.remoteLinksFetched || coverage.commentsTruncated || coverage.truncatedLinks || coverage.deadlineReached`), OR
   - `internalItems.some(x => x.status !== 'CONFIRMED_ACCESSIBLE')` (covers all uncertain, unsupported, shortlink, malformed, not-connected, auth, authority, timeout, malformed-response, and API-error states).
4. **`NO_LINKED_CONTEXT`** — if `primaryIssueAccess.status === 'CONFIRMED_ACCESSIBLE' && discoveryStatus === 'COMPLETE' && internalItems.length === 0`. *(Even when `coverage.externalSkippedCount > 0`, external links are reported transparently without fabricating `READY`.)*
5. **`READY`** — ONLY when **ALL** hold:
   - `assignee !== null`, AND
   - `primaryIssueAccess.status === 'CONFIRMED_ACCESSIBLE'`, AND
   - `discoveryStatus === 'COMPLETE'`, AND
   - `internalItems.length >= 1`, AND
   - `internalItems.every(x => x.status === 'CONFIRMED_ACCESSIBLE')`.

---

## 3. Storage Concurrency, Stale Actions & Governed Remediation (`G4`, `G5`, `G8`)

### 3.1 Forge KVS Custom Entity Schema & Concurrency Protocol (`G4`)

Replace shared array keys (`req:issue:{id}`, `idx:project:{id}`) with a single Forge Custom Entity **`access-request`** under `app.storage.entities` (uses existing `storage:app` scope — **0 new scopes**, **0 external infra**):

- **Deterministic Slot Key:** `slot:<sha256(issueId + "|" + resourceType + "|" + resourceId + "|" + targetAssigneeAccountId)>` (69 ASCII chars, collision-free, max 1 active slot per tuple).
- **Platform-Maintained Indexes:**
  - `by-issue`: `partition: [issueId]`, `range: [updatedAt]`
  - `by-project`: `partition: [projectId]`, `range: [updatedAt]`
  *(Eliminates `idx:project:{projectId}` array races and manual index drift.)*
- **Attributes (Zero Titles, Zero Summaries, Zero Free-Text Notes, Zero Comment Provenance):**
  - `requestId` (string UUID per lifecycle cycle), `issueId` (string), `projectId` (string), `resourceType` (`"confluence_page"` | `"jira_issue"` | `"primary_jira_issue"`), `resourceId` (string), `targetAssigneeAccountId` (string), `requesterAccountId` (string), `status` (`"OPEN"` | `"REVERIFIED_RESOLVED"` | `"SUPERSEDED"` | `"CANCELLED"`), `supersededReason` (string: `""` | `"ASSIGNEE_CHANGED"` | `"LINK_REMOVED"`), `version` (integer, monotonic ≥ 1), `commentState` (`"NOT_REQUESTED"` | `"PENDING_POST"` | `"POSTED"` | `"SKIPPED_NO_PERMISSION"` | `"FAILED_DEFINITE"` | `"UNCERTAIN_TIMEOUT"`), `jiraCommentId` (string, `""` if none), `createdAt` (ISO string), `updatedAt` (ISO string), `resolvedAt` (ISO string, `""` if open).

#### Concurrency & Conflict Rules (Conditional `kvs.transact()`)
1. **Simultaneous Creation (`createAccessRequest`):**
   - Read current slot `prev = await kvs.entity('access-request').get(slotKey)`.
   - If `prev?.status === 'OPEN'`: return `{ created: false, duplicate: true, request }` immediately (no KVS write, no comment POST).
   - If `!prev`: execute conditional transaction requiring `FilterConditions.notExists()` on `version` (`version: 1`, `status: 'OPEN'`, `commentState: postComment ? 'PENDING_POST' : 'NOT_REQUESTED'`).
   - If `prev` is terminal (`CANCELLED` / `SUPERSEDED` / `REVERIFIED_RESOLVED`): execute conditional transaction requiring `version === prev.version` AND `status === prev.status` (`version: prev.version + 1`, fresh `requestId`, `status: 'OPEN'`).
   - **Loser of race:** Conditional transaction fails → re-read `slotKey` → if now `OPEN`, return `{ created: false, duplicate: true, request }` without attempting any Jira comment POST!
2. **Lifecycle Transition Conflicts (`cancelAccessRequest`, `evaluateIssueReadiness` reconciliation):**
   - Every transition from `OPEN` uses conditional `kvs.transact()` matching `version === expectedVersion` AND `status === 'OPEN'`, incrementing `version + 1`.
   - On conditional failure, re-read authoritative state and return `409 STATE_CONFLICT` (for `cancelAccessRequest`) or accept newer state without clobbering (for background reconciliation).
3. **Comment Delivery State Machine & Honest Non-Exactly-Once Semantics:**
   - **Explicit Honesty Rule:** Because Forge KVS and Jira REST (`POST /comment`) are separate systems without distributed 2PC, **exactly-once external comment delivery is NOT claimed**.
   - **Protocol:**
     1. Winning creator commits KVS `OPEN` record FIRST with `commentState: 'PENDING_POST'` (prevents concurrent double-click duplicate POSTs).
     2. Winning creator invokes `api.asUser().requestJira(POST /rest/api/3/issue/${issueId}/comment)` with `4,000 ms` timeout and **0 automatic retries**.
     3. Conditionally update `commentState` (matching `version`):
        - `201 Created` → `POSTED` + `jiraCommentId`
        - `403 Forbidden` → `SKIPPED_NO_PERMISSION`
        - `400`/`404` → `FAILED_DEFINITE`
        - `5xx` / timeout / network abort → **`UNCERTAIN_TIMEOUT`** (UI tells user: *"Request saved, but Jira comment confirmation timed out. Check the issue comments before retrying."* App never auto-retries.)
     4. If KVS update after `201` fails, record remains `PENDING_POST` and is surfaced in UI as unconfirmed comment delivery (user checks comments; never auto-reposted).

### 3.2 Stale-Action Pre-Mutation Revalidation (`G5`)

| Mutation Resolver | Mandatory Live Server-Side Revalidation Before Any Write | Deterministic Failure Response |
|---|---|---|
| `createAccessRequest({ actionRef, postComment })` | 1. Verify HMAC signature, `exp > now`, `viewerAccountId === req.context.accountId`, `issueId === req.context.extension.issue.id`.<br>2. Live `asUser()` `GET /issue/${issueId}` = `200`.<br>3. Live `issue.fields.assignee?.accountId === actionRef.targetAssigneeAccountId`.<br>4. Live Stage 2 discovery confirms `(resourceType, resourceId)` is still linked (or is primary `issueId`).<br>5. Live single-item verification confirms viewer still has access (if non-assignee) AND target status is still `CONFIRMED_RESTRICTED` or `TARGET_USER_NOT_FOUND`. | `403` if caller/viewer lost access; `409 STALE_ACTION` (expired/invalid ref), `409 ASSIGNEE_CHANGED`, `409 LINK_REMOVED`, `409 ALREADY_ACCESSIBLE` (auto-resolves any `OPEN` slot), `409 RESOURCE_NOT_BLOCKED_OR_MISSING`. UI refreshes automatically on `409`. |
| `cancelAccessRequest({ requestId, expectedVersion })` | 1. Live `asUser()` `GET /issue/${issueId}` = `200`.<br>2. Load record; verify `record.issueId === issueId`.<br>3. Verify caller is `record.requesterAccountId` OR holds `ADMINISTER_PROJECTS` on live `issue.fields.project.id`.<br>4. Conditional KVS update matching `status === 'OPEN'` AND `version === expectedVersion`. | `403` if unauthorized; `404` if missing; `409 STATE_CONFLICT` (returns current record). |
| `clearProjectRequests({ confirm: true, cursor? })` | 1. Live `asUser()` `ADMINISTER_PROJECTS` on `req.context.extension.project.id`.<br>2. Revalidate current `project.id` for each indexed `issueId` before deleting. | `403` if not Project Admin; migrates moved-issue records instead of deleting another project's requests. |

### 3.3 Governed Remediation Lifecycle & Suggested-Contact Semantics (`G8`)

```mermaid
stateDiagram-v2
    [*] --> OPEN: createAccessRequest()\n(revalidated + conditional KVS claim)
    OPEN --> REVERIFIED_RESOLVED: evaluateIssueReadiness()\nconfirms CONFIRMED_ACCESSIBLE
    OPEN --> SUPERSEDED: Assignee changed OR\nlink removed (complete discovery only)
    OPEN --> CANCELLED: cancelAccessRequest()\n(requester or current Project Admin)
    REVERIFIED_RESOLVED --> OPEN: Re-opened (version+1) if\nnewly CONFIRMED_RESTRICTED
    CANCELLED --> OPEN: Re-opened (version+1) if\nstill CONFIRMED_RESTRICTED
    SUPERSEDED --> OPEN: Re-opened (version+1) if\nassigned back & restricted
```

- **Four Distinct Remediation Milestones (`A.7`):**
  1. **Request Persisted:** KVS `access-request` status = `OPEN`.
  2. **Comment Posted:** `commentState` = `POSTED` (distinct from `SKIPPED_NO_PERMISSION`, `FAILED_DEFINITE`, `UNCERTAIN_TIMEOUT`, `NOT_REQUESTED`).
  3. **Notification Delivered:** **EXPLICITLY UNVERIFIED BY APP** — Jira `@mention` does not guarantee email or in-app delivery (especially if outgoing emails are disabled or the mentioned user cannot browse the Jira issue).
  4. **Access Verified:** `REVERIFIED_RESOLVED` occurs **ONLY** after a subsequent live permission check confirms `CONFIRMED_ACCESSIBLE`.
- **Suggested Contact ≠ Confirmed Approver:**
  - Every routing hint uses `suggestedContact` with `contactConfidence: "SUGGESTED_ONLY"` and `jiraIssueAccessVerified: false` (for Confluence-derived contacts — we do NOT run `asApp()` permission checks on non-assignee contacts, preserving `G1` anti-oracle invariants!).
  - **Confluence page owner / space admin:** Derived via `asUser()` ONLY when viewer has page read access (`confluence_page_owner` / `confluence_space_admin`).
  - **Group-based Confluence space admins:** When `GET /wiki/api/v2/spaces/{id}/permissions` shows `principal.type === 'group'`, NEVER enumerate group members or fabricate an individual accountId; emit `contactKind: "group_admin_manual"` with safe guidance to manage access natively in Confluence Space Permissions.
  - **Inaccessible recipients & `TARGET_USER_NOT_FOUND`:** UI explicitly informs the user that Jira comment `@mention` only reaches users who can view this Jira issue; for `TARGET_USER_NOT_FOUND`, recommends Org/Site Admin provisioning review (page sharing cannot fix an unknown product account).
  - **Fallback when redacted:** Route neutrally to `jira_issue_reporter` (if present) or `manual_escalation_required` without disclosing any Confluence owner identity.
  - **Zero Automatic Grants:** Human administrator/owner always grants access natively in Jira/Confluence.

---

## 4. Reliability, Execution Budgets & Spending Governance (`G9`)

### 4.1 Hard Platform Limits vs. App Budgets (Verified Against Official Forge Docs, Dec 2026)

| Dimension | Official Forge Limit | App Hard Budget / Guard | Degradation Behavior When Reached |
|---|---|---|---|
| **Synchronous Resolver Runtime** | **25 seconds** hard kill | **18 seconds** soft evaluation deadline | Stop scheduling new checks; mark remaining items `CHECK_FAILED_TIMEOUT` (`evaluation_deadline_exceeded`), set `discoveryStatus: "PARTIAL"`, `coverage.deadlineReached = true`; `overallStatus !== 'READY'`. |
| **Per-HTTP-Call Timeout** | — | **4,000 ms** (`AbortSignal.timeout(4000)`) | Maps to `CHECK_FAILED_TIMEOUT` (`request_timeout`) or triggers max 1 bounded retry for idempotent reads if ≥3s budget remains. |
| **Outbound REST Calls / Invocation** | 100 baseline external fetch limit; Atlassian API rate limits | **≤ 55 REST calls** max per `evaluateIssueReadiness` (20 Confluence pages × 2 + 5 unique spaces + 1 issue + 1 remotelink + 2 comment pages + 1 Jira bulk check + 1 optional serverInfo) | Enforced deterministically by 20-page / 20-linked-issue / 100-comment / 5-space caps. |
| **Concurrency** | Node.js 26.x single invocation | **`MAX_CONCURRENCY = 4`** for Confluence page checks | Prevents burst `429` throttling. |
| **Transient Retries** | — | **Idempotent reads/checks ONLY:** max **1 retry** on `429`/`502`/`503`/`504`/network reset (backoff ≤ `1,500 ms`, skipped if `< 3,000 ms` remaining before 18s deadline). **Mutating `POST /comment`: 0 retries.** | Surfaces `CHECK_FAILED_API_ERROR` or `UNCERTAIN_TIMEOUT` honestly. |
| **KVS Transaction & Pagination** | Max 25 ops/transaction; 240 KiB/value | ≤ 1–2 ops per request mutation; Project Hub page size **20** (max 50 scanned); cleanup batch cap **100** per call | Cursor pagination (`nextCursor`, `hasMore`) keeps every call well under 25s. |
| **Repeated-Click Protection** | — | Client: button lock while in-flight + **3s cooldown** on "Re-verify". Server: conditional `kvs.transact()` idempotency. | Zero duplicate KVS requests or duplicate comment POSTs from double-clicks. |

### 4.2 Zero-Spending Governance & Forge Pricing Clarification (`G9`)
- **Explicit Distinction:** **Runs on Atlassian** eligibility (Forge-hosted compute/storage, zero external egress, zero `webtrigger`) is a trust/architecture compliance status — it does **NOT** equate to guaranteed zero billing.
- **Verified Forge Pricing Model:** Forge uses consumption-based billing with a recurring **monthly free usage allowance per Developer Space** (documented free tier across Forge Functions compute in GB-seconds, KVS reads/writes in GB, and Logs writes in GB); consumption above free allowances is billed.
- **Concrete Zero-Spending Controls:**
  1. Zero external servers, zero external paid AI/API dependencies.
  2. Zero background Jira/Confluence event triggers or scheduled crons (0 invocations when panel is closed).
  3. Bounded per-invocation REST/KVS/deadline caps and `memoryMB: 256` minimize GB-seconds per check (~0.25–0.75 GB-seconds per typical panel open).
  4. Compact KVS entity records (<1 KiB each; zero titles/bodies/notes) minimize KVS read/write bytes.
  5. Minimal structured logging (errors & key audit events only — never verbose payload dumps) stays far inside Logs write free allowance and Forge's 100-lines/min log cap.
  6. Monitor consumption in the Atlassian Developer Console Cost Dashboard before and during Codegeist judging.

---

## 5. Forge Manifest, Least-Privilege Scopes, Project Isolation & Canonical DTOs (`G4`, `G10`)

### 5.1 Production MVP `manifest.yml` Blueprint (8 Least-Privilege Scopes — Unchanged Count!)

```yaml
modules:
  jira:issuePanel:
    - key: context-readiness-issue-panel
      resource: issue-panel
      resolver:
        function: main-resolver
      render: native
      title: Context Readiness
      icon: https://developer.atlassian.com/platform/forge/images/icons/issue-panel-icon.svg
  jira:projectPage:
    - key: context-readiness-project-hub
      resource: project-hub
      resolver:
        function: main-resolver
      render: native
      title: Context Readiness
      icon: https://developer.atlassian.com/platform/forge/images/icons/issue-panel-icon.svg
  function:
    - key: main-resolver
      handler: index.handler
resources:
  - key: issue-panel
    path: src/frontend/issuePanel.jsx
  - key: project-hub
    path: src/frontend/projectHub.jsx
permissions:
  scopes:
    - storage:app
    - read:jira-work
    - read:jira-user
    - read:permission:jira
    - write:jira-work
    - read:confluence-content.permission
    - read:page:confluence
    - read:space:confluence
app:
  runtime:
    name: nodejs26.x
    memoryMB: 256
    architecture: arm64
  compatibility:
    jira:
      required: true
    confluence:
      required: false
  storage:
    entities:
      - name: access-request
        attributes:
          requestId:
            type: string
          issueId:
            type: string
          projectId:
            type: string
          resourceType:
            type: string
          resourceId:
            type: string
          targetAssigneeAccountId:
            type: string
          requesterAccountId:
            type: string
          status:
            type: string
          supersededReason:
            type: string
          version:
            type: integer
          commentState:
            type: string
          jiraCommentId:
            type: string
          createdAt:
            type: string
          updatedAt:
            type: string
          resolvedAt:
            type: string
        indexes:
          - name: by-issue
            partition:
              - issueId
            range:
              - updatedAt
          - name: by-project
            partition:
              - projectId
            range:
              - updatedAt
```

### 5.2 Scope-to-Endpoint Traceability Matrix (Exact 8 Scopes)

| Scope | Product | Exact Validated Endpoint(s) | Execution Context |
|---|---|---|---|
| `storage:app` | Forge Platform | `@forge/kvs` Custom Entity `access-request` (`by-issue`, `by-project`, conditional `kvs.transact()`) + `sys:action-ref-key` | Backend (`asApp` KVS) |
| `read:jira-work` | Jira | `GET /rest/api/3/issue/{id}`, `GET /rest/api/3/issue/{id}?fields=project`, `GET /rest/api/3/issue/{id}/remotelink`, `GET /rest/api/3/issue/{id}/comment`, `POST /rest/api/3/search/jql`, `GET /rest/api/3/serverInfo` | **`asUser()` ONLY** (G18 removed `asApp()` `POST /rest/api/3/search/jql`; Project Hub & cleanup use `asUser()` candidate JQL + fresh direct `asUser()` `GET /issue/{id}?fields=project`) |
| `read:jira-user` | Jira | User profile fields (`assignee.accountId`, `assignee.displayName`, `reporter.accountId`, `reporter.displayName`) returned on `GET /rest/api/3/issue/{id}` *(Note: `GET /rest/api/3/user` is not called in MVP; retained alongside `read:jira-work` per official Jira Cloud classic-scope guidance so issue user attributes remain populated under Jira Cloud user-privacy rules)* | **`asUser()` ONLY** |
| `read:permission:jira` | Jira | `POST /rest/api/3/permissions/check` (viewer-gated primary + linked issues), `GET /rest/api/3/mypermissions` | `asApp()` (assignee bulk check after viewer gate) & `asUser()` (`ADMINISTER_PROJECTS` check) |
| `write:jira-work` | Jira | `POST /rest/api/3/issue/{id}/comment` (neutral ADF template ONLY; zero comment deletion) | **`asUser()` ONLY** |
| `read:confluence-content.permission` | Confluence | `POST /wiki/rest/api/content/{id}/permission/check` | `asApp()` (viewer-gated independent check) & `asUser()` (assignee self-check) |
| `read:page:confluence` | Confluence | `GET /wiki/api/v2/pages/{id}` (Confluence Pages ONLY — never blogposts) | **`asUser()` ONLY** (viewer gate, metadata, owner routing — NEVER `asApp()`) |
| `read:space:confluence` | Confluence | `GET /wiki/api/v2/spaces/{id}/permissions` (capped at 5 spaces/run) | **`asUser()` ONLY** (suggested contact / group-admin detection) |

### 5.3 Backend Resolver API Contracts (`@forge/resolver`)

| Resolver Key | Auth Guard & Revalidation | Request Payload (Untrusted) | Response Contract (Unified Redaction Applied) |
|---|---|---|---|
| `evaluateIssueReadiness` | Derive `viewerAccountId` & `issueId` from `req.context`; `asUser()` `GET /issue/{issueId}` = `200` | `{}` | `IssueReadinessResponse` |
| `createAccessRequest` | Derive `viewerAccountId` & `issueId` from `req.context`; verify opaque `actionRef` HMAC/exp/binding; live revalidation of assignee, active link, viewer access, and blocked status | `{ actionRef: string, postComment: boolean }` *(NO `resourceId`, NO `targetAccountId`, NO free-text `note`)* | `{ created: boolean, duplicate: boolean, request: AccessRequestView, commentState: CommentState }` or `409` conflict code |
| `cancelAccessRequest` | Derive `viewerAccountId` & `issueId` from `req.context`; `asUser()` `GET /issue/{issueId}` = `200`; verify requester OR current-project `ADMINISTER_PROJECTS`; conditional `version` match | `{ requestId: string, expectedVersion: number }` | `{ cancelled: boolean, request: AccessRequestView }` or `409 STATE_CONFLICT` |
| `getProjectHubData` | Derive `projectId` from `req.context.extension.project.id`; query `by-project` with bounded cursor (`pageSize = 20`); revalidate every `issueId` via `asUser()` `POST /rest/api/3/search/jql` (`id in (...) AND project = ${projectId}` — strictly numeric IDs) | `{ cursor?: string }` | `{ isProjectAdmin: boolean, openRequests: ProjectRequestSummary[], nextCursor: string \| null, hasMore: boolean, simulatedScenarios: SimulatedScenario[] }` |
| `clearProjectRequests` | Derive `projectId` from `req.context`; require `asUser()` `ADMINISTER_PROJECTS === true` (else `403`); batch-scan `by-project` (max 100/call); revalidate each issue's current `project.id`: delete ONLY records belonging to `projectId` (or deleted issues), migrate moved-issue records to their new `projectId`; **KVS-only — NEVER deletes Jira comments** | `{ confirm: true, cursor?: string }` | `{ deletedCount: number, migratedMovedCount: number, hasMore: boolean, nextCursor: string \| null, cleanupScope: "KVS_ONLY_JIRA_COMMENTS_PRESERVED" }` |

### 5.4 Canonical TypeScript DTO Contracts (Single Source of Truth)

```typescript
export type ItemVerificationStatus =
  | 'CONFIRMED_ACCESSIBLE'
  | 'CONFIRMED_RESTRICTED'
  | 'TARGET_USER_NOT_FOUND'
  | 'UNVERIFIABLE_APP_RESTRICTED'
  | 'UNVERIFIABLE_VIEWER_RESTRICTED'
  | 'NOT_FOUND_OR_INACCESSIBLE'
  | 'UNRESOLVED_SHORTLINK'
  | 'UNSUPPORTED_RESOURCE_TYPE'
  | 'MALFORMED_URL'
  | 'EXTERNAL_HOST'
  | 'CONFLUENCE_NOT_CONNECTED'
  | 'CHECK_FAILED_AUTH'
  | 'CHECK_FAILED_INSUFFICIENT_AUTHORITY'
  | 'CHECK_FAILED_MALFORMED_RESPONSE'
  | 'CHECK_FAILED_TIMEOUT'
  | 'CHECK_FAILED_API_ERROR';

export type OverallReadinessStatus =
  | 'NO_ASSIGNEE'
  | 'ACTION_REQUIRED'
  | 'NEEDS_VERIFICATION'
  | 'NO_LINKED_CONTEXT'
  | 'READY';

export type RequestStatus =
  | 'OPEN'
  | 'REVERIFIED_RESOLVED'
  | 'SUPERSEDED'
  | 'CANCELLED';

export type CommentState =
  | 'NOT_REQUESTED'
  | 'PENDING_POST'
  | 'POSTED'
  | 'SKIPPED_NO_PERMISSION'
  | 'FAILED_DEFINITE'
  | 'UNCERTAIN_TIMEOUT';

export interface SuggestedContact {
  contactKind: 'individual_user' | 'group_admin_manual' | 'site_admin_guidance' | 'manual_escalation_required';
  accountId: string | null;         // null for group_admin_manual / guidance / redacted
  roleBasis: 'confluence_page_owner' | 'confluence_space_admin' | 'jira_issue_reporter' | 'site_admin_guidance' | 'none';
  contactConfidence: 'SUGGESTED_ONLY';
  jiraIssueAccessVerified: boolean; // false for Confluence-derived contacts; true only for issue reporter if known
  guidanceText: string;
}

export interface VerificationCoverage {
  discoveredInternalCount: number;
  verifiedAccessibleCount: number;
  confirmedBlockedCount: number;
  unverifiableOrUnsupportedCount: number;
  failedOrTimeoutCount: number;
  externalSkippedCount: number;
  remoteLinksFetched: boolean;
  commentsTruncated: boolean;
  omittedCommentsCount: number;
  truncatedLinks: boolean;
  omittedLinksCount: number;
  deadlineReached: boolean;
}

export interface ReadinessItem {
  resourceType: 'confluence_page' | 'jira_issue' | 'confluence_shortlink' | 'unsupported_internal' | 'malformed' | 'external';
  resourceSubtype: string | null;   // e.g. 'confluence_blogpost', 'confluence_whiteboard', 'jira_unlinked_url'
  resourceId: string | null;        // null whenever redacted === true
  sources: string[];                // stripped to ['linked_context'] whenever redacted === true
  status: ItemVerificationStatus;
  verificationSource:
    | 'confluence_permission_check_asApp'
    | 'confluence_permission_check_asUser_self'
    | 'jira_bulk_permissions_asApp'
    | 'jira_asUser_self'
    | 'viewer_gate_redacted'
    | 'parser_static'
    | 'error';
  reasonKey: string | null;         // null whenever redacted === true
  redacted: boolean;
  displayTitle: string;             // viewer-authorized title OR neutral placeholder
  canonicalUrl: string | null;      // null whenever redacted === true
  suggestedContact: SuggestedContact | null; // null whenever redacted === true
  actionRef: string | null;         // opaque HMAC-SHA256 token for actionable blocked items only
}

export interface PrimaryIssueAccess {
  status: ItemVerificationStatus;
  verificationSource: 'jira_bulk_permissions_asApp' | 'jira_asUser_self' | 'error';
  reasonKey: string | null;
  actionRef: string | null;
}

export interface AccessRequestView {
  requestId: string;
  version: number;
  resourceType: 'confluence_page' | 'jira_issue' | 'primary_jira_issue';
  displayTitle: string;             // dynamically viewer-hydrated OR neutral placeholder
  redacted: boolean;
  status: RequestStatus;
  supersededReason: 'ASSIGNEE_CHANGED' | 'LINK_REMOVED' | null;
  commentState: CommentState;
  notificationDeliveryVerified: false; // always false — explicit honesty invariant
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  canCancel: boolean;
}

export interface IssueReadinessResponse {
  checkedAt: string;                // ISO-8601 UTC
  claimScope: 'DISCOVERED_SAME_SITE_LINKED_CONTEXT';
  issueKey: string;
  assignee: { accountId: string; displayName: string } | null;
  viewerIsAssignee: boolean;
  overallStatus: OverallReadinessStatus;
  discoveryStatus: 'COMPLETE' | 'PARTIAL';
  confluenceConnected: boolean;
  primaryIssueAccess: PrimaryIssueAccess | null;
  coverage: VerificationCoverage;
  items: ReadinessItem[];
  openRequests: AccessRequestView[];
}

export interface ProjectRequestSummary {
  requestId: string;
  issueKey: string;                 // verified in current project via asUser() search/jql
  resourceTypeLabel: 'Confluence Page' | 'Linked Jira Issue' | 'Primary Jira Issue';
  status: RequestStatus;
  commentState: CommentState;
  createdAt: string;
  updatedAt: string;
}
```
