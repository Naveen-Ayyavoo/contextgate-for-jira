import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');

const EXPECTED_SCOPES = [
  'storage:app',
  'read:jira-work',
  'read:jira-user',
  'read:permission:jira',
  'write:jira-work',
  'read:confluence-content.permission',
  'read:page:confluence',
  'read:space:confluence',
  'report:personal-data'
];

test('Increment 1: manifest.yml declares exact 9 least-privilege scopes and zero webtrigger', () => {
  const manifestPath = path.join(APP_ROOT, 'manifest.yml');
  assert.equal(fs.existsSync(manifestPath), true, 'app/manifest.yml must exist');

  const raw = fs.readFileSync(manifestPath, 'utf8');
  assert.equal(/\bwebtrigger\s*:/.test(raw), false, 'Production manifest must not declare webtrigger');

  const scopeBlockMatch = raw.match(/scopes:\s*\n((?:\s+-\s+[^\n]+\n?)+)/);
  assert.ok(scopeBlockMatch, 'permissions.scopes block must exist');

  const scopes = scopeBlockMatch[1]
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim());

  assert.deepEqual(scopes, EXPECTED_SCOPES, 'Manifest must contain the exact 9 least-privilege scopes');
});

test('Increment 1: manifest.yml configures runtime, compatibility, modules, and access-request entity', () => {
  const raw = fs.readFileSync(path.join(APP_ROOT, 'manifest.yml'), 'utf8');

  assert.match(raw, /name:\s*nodejs26\.x/, 'Runtime must be verified nodejs26.x');
  assert.match(raw, /memoryMB:\s*256/, 'Memory must be 256 MB');
  assert.match(raw, /architecture:\s*arm64/, 'Architecture must be arm64');
  assert.match(raw, /jira:\s*\n\s+required:\s*true/, 'Jira compatibility must be required: true');
  assert.match(raw, /confluence:\s*\n\s+required:\s*false/, 'Confluence compatibility must be required: false');
  assert.match(raw, /jira:issuePanel:/, 'jira:issuePanel module must exist');
  assert.match(raw, /key:\s*context-readiness-issue-panel/, 'Stable issuePanel module key must be preserved');
  assert.match(raw, /jira:projectPage:/, 'jira:projectPage module must exist');
  assert.match(raw, /key:\s*context-readiness-project-hub/, 'Stable projectPage module key must be preserved');
  assert.match(raw, /title:\s*ContextGate/, 'Public UI module title must reflect ContextGate branding');
  assert.match(raw, /name:\s*access-request/, 'Custom Entity access-request must be declared');
  assert.match(raw, /name:\s*by-issue/, 'by-issue index must be declared');
  assert.match(raw, /name:\s*by-project/, 'by-project index must be declared');
  assert.match(raw, /name:\s*by-requester/, 'by-requester index must be declared');
  assert.match(raw, /name:\s*by-assignee/, 'by-assignee index must be declared');
  assert.match(raw, /name:\s*privacy-state/, 'Custom Entity privacy-state must be declared');
});

test('Increment 1: backend entrypoint exports handler and runPrivacySync functions cleanly in Node ESM', async () => {
  const mod = await import('../src/index.js');
  assert.equal(typeof mod.handler, 'function', 'src/index.js must export handler function');
  assert.equal(typeof mod.runPrivacySync, 'function', 'src/index.js must export runPrivacySync function');
});
