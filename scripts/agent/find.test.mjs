import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('claim lookup reports literal mentions by heading, including repeated lines and preambles', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ghostpay-claims-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['scripts/agent', 'docs/ai']) mkdirSync(join(cwd, dir), { recursive: true });
  for (const file of ['find.mjs', 'workspaces.mjs'])
    copyFileSync(new URL(file, import.meta.url), join(cwd, 'scripts/agent', file));
  const ledger = 'docs/ai/ACTIVE_WORK.md';
  const handoff = 'docs/ai/HANDOFF.md';
  writeFileSync(join(cwd, ledger), '## QA\r\nPay.tsx\r\nPAY.TSX\r\n# Other\r\nPayXtsx');
  writeFileSync(join(cwd, handoff), 'Pay.tsx\n# Earlier\nPay.tsx');
  const output = execFileSync(process.execPath, ['scripts/agent/find.mjs', '--claims', 'Pay.tsx', '--json'], {
    cwd,
  });
  assert.deepEqual(JSON.parse(output), {
    source: 'working tree',
    matches: [
      { file: ledger, heading: '## QA', lines: [2, 3] },
      { file: handoff, heading: '(preamble)', lines: [1] },
      { file: handoff, heading: '# Earlier', lines: [3] },
    ],
  });
  assert.throws(() => find('--claims', ''), /--claims/);
  assert.throws(() => find('--claims', 'Pay.tsx', '--invalid'), /--claims/);
});
