// `npm test` in these workspaces is two vitest passes: one with coverage, and one without it for tests that coverage slows
// down too much. Every test file must run in exactly one of them, so a renamed or mistyped entry in the list of
// key-derivation tests cannot silently drop a file or run it twice.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const vitest = join(root, 'node_modules/vitest/vitest.mjs');
const PASSES = [['--coverage'], ['--config', 'vitest.nocov.config.ts']];

function filesOf(cwd, args) {
  const r = spawnSync(process.execPath, [vitest, 'list', '--filesOnly', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter((line) => /\.test\.tsx?$/.test(line));
}

for (const workspace of ['apps/web', 'packages/cli']) {
  test(`${workspace}: npm test runs every test file in exactly one pass`, () => {
    const cwd = join(root, workspace);
    const script = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts.test;
    assert.equal(script, PASSES.map((args) => ['vitest run', ...args].join(' ')).join(' && '));

    const [covered, uncovered] = PASSES.map((args) => filesOf(cwd, args));
    assert.deepEqual(covered.filter((file) => uncovered.includes(file)), [], 'files that run in both passes');
    assert.deepEqual([...covered, ...uncovered].sort(), globSync('src/**/*.test.{ts,tsx}', { cwd }).sort());

    const config = readFileSync(join(cwd, workspace === 'apps/web' ? 'vite.config.ts' : 'vitest.config.ts'), 'utf8');
    const listed = [...(/keyDerivationTests = \[([^\]]*)\]/.exec(config)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.ok(listed.length > 0, 'the list of key-derivation tests was not found');
    assert.deepEqual(listed.filter((file) => !uncovered.includes(file)), [], 'listed files that the second pass does not run');
  });
}
