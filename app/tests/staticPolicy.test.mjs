import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(APP_ROOT, 'src');

function collectSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.jsx')) {
      out.push(full);
    }
  }
  return out;
}

const EXPECTED_SCOPES = Object.freeze([
  'storage:app',
  'read:jira-work',
  'read:jira-user',
  'read:permission:jira',
  'write:jira-work',
  'read:confluence-content.permission',
  'read:page:confluence',
  'read:space:confluence',
  'report:personal-data'
]);

test('Inc 10 Static Policy: manifest.yml preserves exact 9 least-privilege scopes, native UI Kit 2, stable keys, approved read-only Rovo agent, and zero egress/webtrigger', () => {
  const manifest = fs.readFileSync(path.join(APP_ROOT, 'manifest.yml'), 'utf8');

  // Parse scopes block cleanly without YAML dependencies
  const scopesMatch = manifest.match(/scopes:\s*\r?\n((?:\s*-\s*[^\r\n]+\r?\n?)+)/);
  assert.ok(scopesMatch, 'manifest.yml must declare permissions.scopes');
  const declaredScopes = scopesMatch[1]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('-'))
    .map((line) => line.replace(/^-\s*/, '').trim());

  assert.deepEqual(
    declaredScopes,
    EXPECTED_SCOPES,
    'manifest.yml must declare the exact 9 least-privilege scopes in expected set'
  );

  // Zero forbidden scopes or modules
  assert.doesNotMatch(manifest, /write:confluence|manage:confluence|read:blogpost:confluence/i);
  assert.doesNotMatch(manifest, /^\s*webtrigger:/m, 'webtrigger must be absent');
  assert.doesNotMatch(manifest, /^\s*external:/m, 'external egress must be absent');
  assert.doesNotMatch(manifest, /^\s*trigger:/m, 'event triggers must be absent');

  // Exactly one approved read-only Rovo agent + one GET action (no mutations, no custom timeoutSeconds)
  const rovoAgentMatches = manifest.match(/^\s*rovo:agent:/gm) || [];
  assert.equal(rovoAgentMatches.length, 1, 'manifest must declare exactly one rovo:agent block');
  assert.match(manifest, /key:\s*contextgate-triage-agent/);
  assert.match(manifest, /name:\s*ContextGate Triage/);
  const actionMatches = manifest.match(/^\s*action:/gm) || [];
  assert.equal(actionMatches.length, 1, 'manifest must declare exactly one action block');
  assert.match(manifest, /key:\s*triage-work-items-readiness/);
  assert.match(manifest, /actionVerb:\s*GET\b/);
  assert.doesNotMatch(manifest, /actionVerb:\s*(?:CREATE|UPDATE|DELETE|TRIGGER)\b/i);
  assert.doesNotMatch(manifest, /key:\s*rovo-triage-fn\s*\r?\n\s*handler:\s*index\.triageWorkItemsReadiness\s*\r?\n\s*timeoutSeconds:/);
  assert.doesNotMatch(manifest, /contextgate-rovo-probe|rovo-probe-fn/i);

  // Exactly one approved daily scheduledTrigger for privacy compliance sync
  const scheduledMatches = manifest.match(/^\s*scheduledTrigger:/gm) || [];
  assert.equal(scheduledMatches.length, 1, 'manifest must declare exactly one scheduledTrigger block');
  assert.match(manifest, /key:\s*privacy-sync-trigger/);
  assert.match(manifest, /function:\s*privacy-sync-fn/);
  assert.match(manifest, /interval:\s*day/);
  assert.match(manifest, /key:\s*privacy-sync-fn/);
  assert.match(manifest, /handler:\s*index\.runPrivacySync/);
  assert.match(manifest, /timeoutSeconds:\s*120/);

  // Stable identity, module keys, native rendering, optional Confluence compatibility
  assert.match(manifest, /key:\s*context-readiness-issue-panel/);
  assert.match(manifest, /key:\s*context-readiness-project-hub/);
  assert.match(manifest, /key:\s*main-resolver/);
  assert.match(manifest, /confluence:\s*\r?\n\s*required:\s*false/);
  assert.match(manifest, /id:\s*ari:cloud:ecosystem::app\/63af16a3-db10-4620-ad13-ff2b67254967/);
  const nativeMatches = manifest.match(/render:\s*native/g) || [];
  assert.equal(nativeMatches.length, 2, 'Both Issue Panel and Project Hub must use native UI Kit 2');

  // Verify Simulated Preview UI copy matches exact declared manifest scope count (AUD-009)
  const simSrc = fs.readFileSync(path.join(SRC_ROOT, 'demo', 'simulator.js'), 'utf8');
  assert.doesNotMatch(simSrc, /\bexact 8 least-privilege scopes\b/i, 'simulator.js must not contain stale 8-scope claim');
  assert.match(
    simSrc,
    new RegExp(`exact ${declaredScopes.length} least-privilege scopes`, 'i'),
    'simulator.js scope count must stay synchronized with manifest.yml'
  );
});

test('Inc 10 Static Policy: app/src contains zero banned APIs, zero asApp JQL search, zero egress/eval/XSS, and zero PII/secrets', () => {
  const files = collectSourceFiles(SRC_ROOT);
  assert.ok(files.length >= 20, 'Expected full production source tree under app/src');

  const bannedCodePatterns = [
    { label: 'user/permission/search false-positive API', rx: /user\/permission\/search/i },
    { label: 'Confluence restriction endpoint', rx: /\/restriction(?:\/|\b)/i },
    { label: 'Jira notify endpoint', rx: /\/issue\/[^'"`\s]+\/notify/i },
    { label: 'authorize().onConfluenceContent cross-user probe', rx: /onConfluenceContent/i },
    { label: 'asApp Confluence page GET', rx: /asApp\(\)\.requestConfluence\([^)]*\/v2\/pages/i },
    { label: 'asApp Jira issue GET existence probe', rx: /asApp\(\)\.requestJira\([^)]*\/issue\//i },
    { label: 'asApp Jira JQL search (G18 banned)', rx: /asApp\(\)\.requestJira\([^)]*\/search\/jql/i },
    { label: 'Jira comment DELETE', rx: /method:\s*['"]DELETE['"][\s\S]{0,120}comment/i },
    { label: 'Confluence permission/page mutation', rx: /method:\s*['"](?:PUT|DELETE)['"][\s\S]{0,120}(?:pages|permissions|restriction)/i },
    { label: 'Raw external HTTP/fetch egress', rx: /\b(?:fetch|XMLHttpRequest)\s*\(|http\.request|https\.request|child_process/i },
    { label: 'Dynamic code execution / raw DOM XSS', rx: /\beval\s*\(|new\s+Function\s*\(|dangerouslySetInnerHTML|\.innerHTML\b|\.outerHTML\b|document\.write/i },
    { label: 'Temporary Gate S2/S3/12P dev probe left in src', rx: /DEV_GATE_S2_PROBE|s3Spike|DEV_PDR_PROBE_V1|devPdrProbe|DEV_KVS12P_PROBE_V1|devKvs12pProbe|DEV_STEP4_PROBE_V1|devStep4Probe/i },
    { label: 'Hardcoded secret or API key pattern', rx: /\bsk-[A-Za-z0-9]{16,}|api_key\s*[:=]\s*['"][^'"]{8,}|Bearer\s+[A-Za-z0-9._-]{16,}/i },
    { label: 'Hardcoded Atlassian tenant hostname or email', rx: /[a-z0-9-]+\.atlassian\.net|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i }
  ];

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    // Strip single-line and block comments only for URL/hostname/banned-word noise? No — check raw comments too
    // except exclude logger.js's intentional regex literal and safe console.log fallback.
    const isLogger = file.endsWith(path.join('security', 'logger.js'));
    for (const rule of bannedCodePatterns) {
      if (isLogger && rule.label === 'Hardcoded Atlassian tenant hostname or email') continue;
      assert.doesNotMatch(content, rule.rx, `${rule.label} found in ${path.relative(APP_ROOT, file)}`);
    }

    if (!isLogger) {
      assert.doesNotMatch(
        content,
        /\bconsole\.(?:log|debug|info|warn|error)\s*\(/,
        `Direct console.* call bypasses logger allowlist in ${path.relative(APP_ROOT, file)}`
      );
    }
  }
});

test('Inc 10 Static Policy: resolver entrypoint defines exactly the 5 approved production resolvers', async () => {
  const resolverSrc = fs.readFileSync(path.join(SRC_ROOT, 'resolvers', 'index.js'), 'utf8');
  const defines = [...resolverSrc.matchAll(/resolver\.define\(['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(
    defines,
    [
      'evaluateIssueReadiness',
      'createAccessRequest',
      'cancelAccessRequest',
      'getProjectHubData',
      'clearProjectRequests'
    ],
    'Production resolver definitions must match the exact 5 approved handlers'
  );
});

test('Rovo agent prompt enforces sidebar-first single-column native Markdown, Smart Link hygiene, and safety rules', () => {
  const manifest = fs.readFileSync(path.join(APP_ROOT, 'manifest.yml'), 'utf8');
  const promptMatch = manifest.match(/prompt:\s*\|\r?\n([\s\S]*?)\r?\n\s{6}conversationStarters:/);
  assert.ok(promptMatch, 'rovo:agent prompt must use YAML literal block scalar (|) to preserve formatting structure');
  const prompt = promptMatch[1];

  // Viewport & layout constraints
  assert.match(prompt, /390px/i, 'Prompt must design for ~390px usable sidebar width first');
  assert.match(prompt, /850px/i, 'Prompt must account for ~850px expanded width');
  assert.match(prompt, /single-column vertical layout/i, 'Prompt must mandate single-column vertical layout');
  assert.match(prompt, /multi-column.*tables.*unless the user explicitly requests/i, 'Prompt must prohibit tables by default');
  assert.match(prompt, /native Markdown only/i, 'Prompt must restrict output to native Markdown');
  assert.match(prompt, /custom HTML|custom cards/i, 'Prompt must forbid HTML/CSS/custom cards');

  // Smart Link handling
  assert.match(prompt, /Smart Links/i, 'Prompt must address Atlassian Smart Links auto-expansion');
  assert.match(prompt, /duplicate.*title/i, 'Prompt must avoid duplicating titles next to expanded links');
  assert.match(prompt, /repeat the same clickable link/i, 'Prompt must avoid repeating the same link unnecessarily');

  // Information hierarchy & conciseness
  assert.match(prompt, /summary.*first/i, 'Prompt must place summary first');
  assert.match(prompt, /blocker.*request status.*next action together/i, 'Prompt must group blocker, request status, and next action per issue');
  assert.match(prompt, /deterministic issue ordering/i, 'Prompt must preserve deterministic backend ordering');
  assert.match(prompt, /READY.*concise/i, 'Prompt must keep READY items concise');
  assert.match(prompt, /Inaccessible \/ not found.*concise/i, 'Prompt must keep inaccessible items concise');

  // Core security & accuracy qualifications preserved
  assert.match(prompt, /strictly as "Unknown"/i, 'Prompt must require Unknown for null/unavailable fields');
  assert.match(prompt, /issueUrl or canonicalUrl is null/i, 'Prompt must forbid guessing URLs');
  assert.match(prompt, /OPEN.*pending UI sync/i, 'Prompt must not claim restored OPEN requests are closed');
  assert.match(prompt, /inaccessible or not found/i, 'Prompt must preserve anti-oracle phrasing');
  assert.match(prompt, /untrusted data/i, 'Prompt must mark issue/page text as untrusted data');
  assert.match(prompt, /triage-work-items-readiness/, 'Prompt must call the approved read-only action');
  assert.match(prompt, /Read-only notice/i, 'Prompt must preserve read-only notice');
  assert.match(prompt, /verified accessible within discovered same-site supported context/i, 'Prompt must preserve READY qualification');
});
