// CLI argument handling of verify-pages-site.mjs: only `--expect-commit <40 lowercase hex>` is accepted; every other
// shape is a usage error (exit 2) and can never be mistaken for a pass.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('./verify-pages-site.mjs', import.meta.url));
const SHA40 = 'a'.repeat(40);
const run = (...args) => spawnSync(process.execPath, [CLI, '/nonexistent-site', '/nonexistent-report.json', ...args], { encoding: 'utf8' });

for (const [name, args] of [
  ['equals form', [`--expect-commit=${SHA40}`]],
  ['misspelled flag', ['--expect-comit', SHA40]],
  ['unknown extra arg', ['--expect-commit', SHA40, 'extra']],
  ['unknown flag alone', ['--verbose']],
  ['stray positional', [SHA40]],
  ['missing value', ['--expect-commit']],
  ['empty value', ['--expect-commit', '']],
  ['non-hex value', ['--expect-commit', 'z'.repeat(40)]],
  ['short sha', ['--expect-commit', 'abc1234']],
  ['too long value', ['--expect-commit', 'a'.repeat(41)]],
  ['uppercase value', ['--expect-commit', 'A'.repeat(40)]],
  ['repeated flag', ['--expect-commit', SHA40, '--expect-commit', SHA40]],
]) {
  test(`the CLI exits 2 (usage error) for ${name}`, () => {
    const r = run(...args);
    assert.equal(r.status, 2, r.stderr);
  });
}

test('the CLI accepts exactly `--expect-commit <40-hex>` and no flag at all (gets past usage parsing)', () => {
  assert.equal(run('--expect-commit', SHA40).status, 1); // lean report unreadable, not a usage error
  assert.equal(run().status, 1);
});
