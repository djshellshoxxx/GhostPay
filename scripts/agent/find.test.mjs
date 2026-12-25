import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const find = (...args) =>
  execFileSync(process.execPath, ['scripts/agent/find.mjs', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: 'pipe',
  });

test('every route links existing files and targets its own test runner', () => {
  const index = JSON.parse(find('--json'));
  for (const [name, { entry, reference, test, workspace, check }] of Object.entries(index)) {
    for (const file of [...entry, reference, test]) assert.ok(statSync(root + file).isFile(), name);
    if (test.endsWith('.mjs')) assert.equal(check, `node --test ${test}`);
    else {
      assert.ok(test.startsWith(workspace + '/'), name);
      assert.ok(check.includes(`-w ${workspace} -- vitest run`), name);
      assert.ok(check.endsWith(' ' + test.slice(workspace.length + 1)), name);
    }
  }
  assert.ok(index.sdk.dependencies.includes(index.shared.workspace));
  assert.match(index.settlement.scope, /Exclusion checks only/);
});

test('a single topic returns a focused route, unknown names fail with available topics', () => {
  assert.match(find(), /payments/);
  assert.match(find('confidential', 'settlement'), /FHE canceled/);
  assert.equal(find('pay', '--json'), find('--json', 'payments'));
  assert.throws(() => find('constructor'), /Unknown task.*[\s\S]*payments/);
});
