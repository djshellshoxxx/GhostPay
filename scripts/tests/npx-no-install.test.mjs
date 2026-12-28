// node --test scripts/tests/npx-no-install.test.mjs
// Devnet, integration and regtest runners must call `npx --no --` so missing tools fail instead of downloading unpinned packages (#835).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHECKED_FILES = [
  'scripts/beta/browser-devnet.sh',
  'scripts/integration/run-in-runner.sh',
  'scripts/devnet/e2e.mjs',
  'scripts/regtest/e2e.mjs',
];

// Check both shell commands and child_process argument arrays.
function bareInvocations(line) {
  return Array.from(line.matchAll(/\bnpx\b/g)).filter(({ index }) => {
    const after = line.slice(index + 'npx'.length);
    return !/^\s+--no\s+--\s/.test(after) && !/^['"]\s*,\s*\[\s*['"]--no['"]\s*,\s*['"]--['"]\s*,/.test(after);
  });
}

test('the guard rejects unprotected shell commands and argument arrays', () => {
  assert.equal(bareInvocations('npx --no -- tsc && npx vite').length, 1);
  assert.equal(bareInvocations("spawnSync('npx', ['--no', '--', 'vitest'])").length, 0);
  assert.equal(bareInvocations("run('npx', ['playwright', 'test'])").length, 1);
  assert.equal(bareInvocations("execFileSync('npx', ['--no', 'tsc'])").length, 1);
});

test('devnet, integration and regtest runners never invoke bare npx without --no --', () => {
  const offenders = [];
  for (const rel of CHECKED_FILES) {
    const lines = readFileSync(`${ROOT}/${rel}`, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*#/.test(line) || /^\s*\/\//.test(line)) continue;
      for (const match of bareInvocations(line)) {
        offenders.push(`${rel}:${String(i + 1)}: ${line.slice(Math.max(0, (match.index ?? 0) - 8), (match.index ?? 0) + 32)}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
