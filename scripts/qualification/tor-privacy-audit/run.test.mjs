// CLI contract of run.mjs, static part only (no browser): exit codes and the report file. The runtime parts are
// exercised by `run.mjs --runtime --controls` against a built site; see docs/qualification/tor/PRIVACY_SECURITY_AUDIT.md.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syntheticSite } from './lib/fixtures.mjs';

const RUN = join(dirname(fileURLToPath(import.meta.url)), 'run.mjs');
const cli = (...args) => spawnSync(process.execPath, [RUN, ...args], { encoding: 'utf8' });

function writeSite(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-audit-cli-'));
  const site = syntheticSite();
  if (mutate) mutate(site);
  for (const [path, text] of site.files) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
  return dir;
}

test('usage errors exit 2', () => {
  assert.equal(cli().status, 2);
  assert.equal(cli('--site', '/nonexistent/dir', '--static').status, 2);
  assert.equal(cli('--bogus').status, 2);
});

test('clean synthetic site: static part passes, exit 0, report written without storage values', () => {
  const dir = writeSite();
  const out = mkdtempSync(join(tmpdir(), 'gp-audit-out-'));
  try {
    const r = cli('--site', dir, '--static', '--out', out);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /result: PASS \(not Tor Browser evidence\)/);
    const report = JSON.parse(readFileSync(join(out, 'audit-report.json'), 'utf8'));
    assert.equal(report.notTorBrowserEvidence, true);
    assert.equal(report.static.counts.fail, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test('a planted third-party script makes the run fail with exit 1', () => {
  const dir = writeSite((site) => site.files.set('index.html', site.files.get('index.html').replace('</head>', '<script src="https://cdn.example.invalid/x.js"></script></head>')));
  try {
    const r = cli('--site', dir, '--static');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /FAIL/);
    assert.match(r.stdout, /AUD-ORIGIN-HTML/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
