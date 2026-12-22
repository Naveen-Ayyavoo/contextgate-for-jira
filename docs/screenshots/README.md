# ContextGate — screenshot guide

All images are authentic captures of the app or its installation flow. Cropping removes unrelated UI and browser chrome. Opaque masks protect two saved request references. No app status, result, or wording has been regenerated or altered. Feature captures are from the development demo site; the installation capture is from a separate production demo-site installation.

## Suggested README placement

Lead with the hidden blocker and verified readiness. Show the governed request form, saved request lifecycle and project hub under the remediation workflow. Use the Rovo summary as the main agent image and put the four continuation images in an expandable walkthrough. Place independent installation evidence under installation/testing.

| Image | Suggested caption |
| --- | --- |
| 01-access-blocker.png | A Jira issue can be accessible while its linked Confluence specification is restricted for the assignee. ContextGate surfaces the blocker and the next action before work begins. |
| 02-verified-readiness.png | The primary Jira issue and three discovered, supported same-site linked resources are verified accessible. One external resource is excluded. |
| 03a-request-access.png | A governed, duplicate-safe request can be saved, with an optional audience-safe Jira comment. Access is never granted automatically. This shows the form before submission. |
| 03b-request-tracking.png | A separate test issue demonstrates the saved request lifecycle: request recorded, comment not requested, notification unverified and access verification pending. |
| 04-project-hub.png | Authorized project users can view tracked open access requests. Linked resource titles and IDs are intentionally hidden. This is not a project-wide readiness report. |
| 05a-rovo-summary.png | ContextGate Triage evaluates five explicit work items: one READY, three ACTION_REQUIRED, and one inaccessible or not found. |
| 05b-rovo-prioritized-blockers.png | A high-priority access blocker is identified alongside the recommended governed remediation step. |
| 05c-rovo-request-awareness.png | The agent accounts for existing open requests and preserves restricted-resource redaction. |
| 05d-rovo-readiness-outcomes.png | Verified readiness is distinguished from inaccessible or missing issues without revealing hidden issue metadata. |
| 05e-rovo-safety-guardrails.png | Read-only triage preserves existing access-request state and explains supported-context and discovery limitations. |
| 06-independent-installation.png | Jira and Confluence connections succeeded together on a separately provisioned Forge demo site using the distribution installation flow. |

READY refers only to discovered, supported same-site context; it is not a guarantee of total task readiness. The installation screenshot predates the final presentation-only production update. No benchmark timings are inferred from these screenshots.

## Root README example

```markdown
### The hidden blocker

![ContextGate detects an assignee's linked-resource access blocker](docs/screenshots/01-access-blocker.png)

### Verified readiness

![Primary issue and supported linked resources verified accessible](docs/screenshots/02-verified-readiness.png)

### Governed remediation

![Governed access request form](docs/screenshots/03a-request-access.png)

![Saved request lifecycle on a separate test issue](docs/screenshots/03b-request-tracking.png)

### Project access request hub

![Permission-aware tracked access requests](docs/screenshots/04-project-hub.png)

### ContextGate Triage

![Five-issue Rovo triage summary](docs/screenshots/05a-rovo-summary.png)

<details>
<summary>Full Rovo Triage walkthrough</summary>

![Prioritized blocker and next action](docs/screenshots/05b-rovo-prioritized-blockers.png)

![Open request awareness and redaction](docs/screenshots/05c-rovo-request-awareness.png)

![Ready and inaccessible outcomes](docs/screenshots/05d-rovo-readiness-outcomes.png)

![Coverage qualifications and read-only safeguards](docs/screenshots/05e-rovo-safety-guardrails.png)

</details>

### Independent installation

![Successful Jira and Confluence installation on a fresh Forge demo site](docs/screenshots/06-independent-installation.png)
```
