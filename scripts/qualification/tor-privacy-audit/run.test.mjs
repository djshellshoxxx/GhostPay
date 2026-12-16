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

// F-W2-05: the W2 backup names are accepted only when an inventory carrying the W2 row is supplied.
const W2_NAMES_JS = 'localStorage.setItem("ghostpay.journal-backup.v1",m);sessionStorage.setItem("ghostpay.journal-backup.ack.v1",a);var f=[{name:"ghostpay-journal-backup-export"},{name:"ghostpay-journal-backup-restore"}];';
const withW2Names = (site) => site.files.set('assets/index-AAAA1111.js', `${site.files.get('assets/index-AAAA1111.js')}\n${W2_NAMES_JS}\n`);
const inventoryFile = (rows) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-audit-inv-'));
  const path = join(dir, 'inventory.json');
  writeFileSync(path, JSON.stringify({ surfaces: rows }));
  return { dir, path };
};
const W2_ROW = { id: 'journal-backup-state', transport: 'none', sensitiveData: [], storageNames: ['ghostpay.journal-backup.v1', 'ghostpay.journal-backup.ack.v1'], formFieldNames: ['ghostpay-journal-backup-export', 'ghostpay-journal-backup-restore'] };

test('W2 backup names: the default inventory is the runner checkout (no W2 row there), so they fail with exit 1', () => {
  const dir = writeSite(withW2Names);
  try {
    const r = cli('--site', dir, '--static');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /unclassified name: ghostpay\.journal-backup\.v1/);
    assert.match(r.stdout, /journal-backup-state/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W2 backup names: --inventory with the W2 row passes, and the report records which inventory was used', () => {
  const dir = writeSite(withW2Names);
  const inv = inventoryFile([W2_ROW]);
  const out = mkdtempSync(join(tmpdir(), 'gp-audit-out-'));
  try {
    const r = cli('--site', dir, '--static', '--inventory', inv.path, '--out', out);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const report = JSON.parse(readFileSync(join(out, 'audit-report.json'), 'utf8'));
    assert.equal(report.inventory.rows >= 1, true);
    assert.equal(report.inventory.path, inv.path);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(inv.dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test('--inventory with a missing or malformed file is a usage error (exit 2), not a silent pass', () => {
  const dir = writeSite(withW2Names);
  const bad = inventoryFile([]);
  writeFileSync(bad.path, '{ not json');
  try {
    assert.equal(cli('--site', dir, '--static', '--inventory', '/nonexistent/inventory.json').status, 2);
    assert.equal(cli('--site', dir, '--static', '--inventory', bad.path).status, 2);
    assert.equal(cli('--site', dir, '--static', '--inventory').status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(bad.dir, { recursive: true, force: true }); }
});
