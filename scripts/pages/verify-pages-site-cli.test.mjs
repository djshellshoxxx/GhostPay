// node --test scripts/pages/verify-pages-site-cli.test.mjs
// Rejects unknown flags, missing values, extra args, and invalid SHAs passed to verify-pages-site.mjs (#835).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./verify-pages-site.mjs', import.meta.url));

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 10_000 });
}

test('verify-pages-site CLI rejects typos, missing commit, extra args, and non-40-hex commits with exit 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-verify-cli-'));
  const report = join(dir, 'report.json');
  writeFileSync(report, '{}');
  try {
    const cases = [
      [],
      [dir],
      [dir, report, '--expect-comit', 'a'.repeat(40)],
      [dir, report, '--expect-commit'],
      [dir, report, '--expect-commit', 'deadbeef'],
      [dir, report, '--expect-commit', 'A'.repeat(40)],
      [dir, report, '--expect-commit', 'a'.repeat(40), '--extra'],
      ['', report],
      [dir, ''],
    ];
    for (const args of cases) {
      const r = runCli(args);
      assert.equal(r.status, 2, `args=${JSON.stringify(args)} stdout=${r.stdout} stderr=${r.stderr}`);
      assert.match(r.stderr, /usage:/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify-pages-site CLI accepts a valid 40-hex --expect-commit and reaches verification', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-verify-cli-ok-'));
  const report = join(dir, 'report.json');
  writeFileSync(report, '{}');
  try {
    const r = runCli([dir, report, '--expect-commit', 'a'.repeat(40)]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Pages site verification FAILED:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
