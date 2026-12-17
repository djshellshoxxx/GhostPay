import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkRequirementIds, emittedIds, auditIds, parseLaneCases, splitTopLevel, DEFAULT_ROOT, DEFAULT_REQ } from './check-requirement-ids.mjs';

const SCRIPT = fileURLToPath(new URL('./check-requirement-ids.mjs', import.meta.url));

/** Minimal fake repository with one emitter per harness shape and one torqa test. */
function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reqids-'));
  const put = (rel, text) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
  put('scripts/qa/tor-privacy/lib/level-run.mjs', "export const BASE_CASES = ['LOAD', 'PREFS'];\n");
  put('scripts/qa/tor-privacy/native-stress.mjs', "const STEP_IDS = { 1: 'ST-LAUNCH-CYCLES' };\n");
  put('scripts/qa/tor-privacy/i2p-assess.mjs', "const IDS = ['BACKUP'];\nadd('X', 1);\n");
  put('scripts/qa/tor-privacy/chromium-session.mjs', "await kase('CH-LOAD', async () => {});\n");
  put('scripts/qa/tor-privacy/artifact-audit.mjs', "obs('csp-note', 'x');\nfail('font-remote', 'y');\nconst r = { id: 'sri-absent' };\n");
  put('scripts/qa/tor-privacy/only-in-test.mjs', "export const x = 1;\n");
  put('scripts/qa/tor-privacy/only-in-test.test.mjs', "const id = 'TB-ONLYTEST';\n");
  put('apps/web/src/lib/a.torqa.test.ts', "// FINDING TORQA-1: example\n");
  put('apps/web/src/lib/b.test.ts', 'export {};\n');
  return root;
}

const req = (rows) => [
  '# fixture', '', '## 1. Mission requirements mapped to evidence', '',
  '| Req | Requirement | Main evidence | Gap | Lane case(s) |', '|---|---|---|---|---|',
  ...rows.map(([id, lane]) => `| ${id} | text | ev | gap | ${lane} |`),
  '', '## 2. Existing evidence inventory', '| A | B | 2 | 3 | NOT-A-CASE |',
].join('\n');

function check(rows) {
  const root = fixtureRoot();
  const file = 'REQ.md';
  fs.writeFileSync(path.join(root, file), req(rows));
  return checkRequirementIds({ root, file });
}

test('phantom ID fails and is listed as an offender', () => {
  const r = check([['B1', 'FZ-NOPE']]);
  assert.equal(r.offenders.length, 1);
  assert.equal(r.offenders[0].req, 'B1');
  assert.equal(r.offenders[0].token, 'FZ-NOPE');
});

test('IDs only asserted in a unit test file are not emitted', () => {
  const r = check([['B1', 'TB-ONLYTEST']]);
  assert.equal(r.offenders.length, 1);
});

test('marked tokens pass: NOT RUN, BLOCKED and external with a reason', () => {
  const r = check([['B1', 'NOT RUN (no harness)'], ['B2', 'BLOCKED (waiting on a device, see note)'], ['B3', 'external: GitHub run 123 (mobile, emulated)']]);
  assert.deepEqual(r.offenders, []);
  assert.equal(r.checked, 3);
});

test('a marker without a reason fails', () => {
  assert.equal(check([['B1', 'NOT RUN']]).offenders.length, 1);
  assert.equal(check([['B1', 'BLOCKED ()']]).offenders.length, 1);
});

test('wildcard prefix matches an emitted ID; an unmatched prefix fails', () => {
  assert.deepEqual(check([['H1', 'ST-*']]).offenders, []);
  const bad = check([['H1', 'AUD-*']]);
  assert.equal(bad.offenders.length, 1);
  assert.match(bad.offenders[0].why, /no emitted ID matches AUD-\*/);
});

test('runtime-built prefixes are expanded: BASE_CASES for TB and FF, IDS for I2P', () => {
  const r = check([['B1', 'TB-LOAD, TB-PREFS, FF-PREFS, I2P-BACKUP, CH-LOAD, ST-LAUNCH-CYCLES, FF-*, I2P-*']]);
  assert.deepEqual(r.offenders, []);
});

test('a trailing parenthetical note on an ID token is ignored', () => {
  assert.deepEqual(check([['B1', 'TB-PREFS (run once per level)']]).offenders, []);
  assert.deepEqual(check([['B1', 'CH-* (chromium-session.mjs)']]).offenders, []);
});

test('torqa path must exist and be a torqa test file', () => {
  assert.deepEqual(check([['G1', 'torqa:apps/web/src/lib/a.torqa.test.ts']]).offenders, []);
  assert.equal(check([['G1', 'torqa:apps/web/src/lib/missing.torqa.test.ts']]).offenders.length, 1);
  assert.equal(check([['G1', 'torqa:apps/web/src/lib/b.test.ts']]).offenders.length, 1);
});

test('artifact-audit tokens must name an id the audit emits', () => {
  assert.deepEqual(check([['D1', 'artifact-audit:csp-note, artifact-audit:sri-absent, artifact-audit:font-remote']]).offenders, []);
  assert.equal(check([['D1', 'artifact-audit:not-a-check']]).offenders.length, 1);
});

test('an empty lane cell is an offender', () => {
  assert.equal(check([['B1', '']]).offenders.length, 1);
});

test('helpers: top-level comma split keeps parenthetical commas; emitted and audit sets', () => {
  assert.deepEqual(splitTopLevel('TB-A, NOT RUN (x, y), external: z (a, b)'), ['TB-A', 'NOT RUN (x, y)', 'external: z (a, b)']);
  const root = fixtureRoot();
  const ids = emittedIds(root);
  for (const id of ['TB-LOAD', 'FF-PREFS', 'I2P-BACKUP', 'CH-LOAD', 'ST-LAUNCH-CYCLES', 'TORQA-1']) assert.ok(ids.has(id), id);
  assert.ok(!ids.has('TB-ONLYTEST'));
  assert.ok(auditIds(root).has('sri-absent'));
  const rows = parseLaneCases('## 1. x\n| B1 | t | e | g | TB-LOAD, ST-* |\n## 2. y\n| C9 | t | e | g | IGNORED |');
  assert.deepEqual(rows.map((r) => r.req), ['B1']);
});

test('the committed REQUIREMENTS.md passes the check', () => {
  const r = checkRequirementIds({ root: DEFAULT_ROOT, file: DEFAULT_REQ });
  assert.ok(r.checked > 40, `expected at least 40 tokens, got ${r.checked}`);
  assert.deepEqual(r.offenders, []);
});

test('CLI exits 1 and lists offenders for a phantom ID, 0 when clean', () => {
  const root = fixtureRoot();
  fs.writeFileSync(path.join(root, 'bad.md'), req([['B1', 'FZ-NOPE']]));
  fs.writeFileSync(path.join(root, 'good.md'), req([['B1', 'TB-LOAD']]));
  const bad = spawnSync(process.execPath, [SCRIPT, '--root', root, '--file', 'bad.md'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /B1: FZ-NOPE/);
  const good = spawnSync(process.execPath, [SCRIPT, '--root', root, '--file', 'good.md'], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
});
