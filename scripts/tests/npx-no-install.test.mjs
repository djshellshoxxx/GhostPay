// node --test scripts/tests/npx-no-install.test.mjs
// Active build/test scripts must call `npx --no --` so missing tools fail instead of downloading unpinned packages (#835).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHECKED_FILES = [
  'scripts/pages/build-pages.sh',
  'scripts/beta/browser-devnet.sh',
  'scripts/integration/run-in-runner.sh',
  'infra/devnet/Dockerfile.web',
  'apps/web/playwright.devnet.config.ts',
];

test('active build and test scripts never invoke bare npx without --no --', () => {
  const offenders = [];
  for (const rel of CHECKED_FILES) {
    const lines = readFileSync(`${ROOT}/${rel}`, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*#/.test(line) || /^\s*\/\//.test(line)) continue;
      for (const match of line.matchAll(/\bnpx\b(?!\s+--no\s+--\s)/g)) {
        offenders.push(`${rel}:${String(i + 1)}: ${line.slice(Math.max(0, (match.index ?? 0) - 8), (match.index ?? 0) + 32)}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
