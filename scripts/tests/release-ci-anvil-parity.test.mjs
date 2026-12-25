// node --test scripts/tests/release-ci-anvil-parity.test.mjs
// Ensures release.yml and ci.yml enforce REQUIRE_ANVIL=1 at least as broadly at release as in CI (#209).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ci = readFileSync(`${ROOT}/.github/workflows/ci.yml`, 'utf8');
const release = readFileSync(`${ROOT}/.github/workflows/release.yml`, 'utf8');

function extractCiStrictWorkspaces(text) {
  const out = new Set();
  if (/^\s*ANVIL_BIN="\$anvil_bin" SOLC_BIN="\$solc_bin" REQUIRE_ANVIL=1 npm test -w apps\/web$/m.test(text)) {
    out.add('apps/web');
  }
  const caseMatch = text.match(/^\s*([a-z0-9/_-]+(?:\|[a-z0-9/_-]+)*)\)\s*anvil_args\+=\(-w "\$workspace"\)\s*;;/m);
  assert.ok(caseMatch, 'ci.yml strict anvil_args case list not found');
  for (const w of caseMatch[1].split('|')) out.add(w);
  return [...out].sort();
}

test('release requires Anvil for every workspace including all strict CI jobs', () => {
  const scripts = JSON.parse(readFileSync(`${ROOT}/package.json`, 'utf8')).scripts;
  assert.equal(scripts.test, 'npm run test --workspaces --if-present');
  const strict = extractCiStrictWorkspaces(ci);
  assert.deepEqual(strict, ['apps/relayer', 'apps/web', 'packages/chain-adapters', 'packages/light-indexer', 'packages/policy-scheme']);
  // No query or filter can silently drop a workspace that opts into REQUIRE_ANVIL.
  assert.match(release, /^          SOLC_BIN="\$solc_bin" REQUIRE_ANVIL=1 npm test$/m);
});

test('release checks both tool paths before running the workspace suite', () => {
  assert.ok(release.includes('echo "ANVIL_BIN=$(command -v anvil)" >> "$GITHUB_ENV"'));
  assert.ok(release.includes('solc_bin="$HOME/.svm/0.8.28/solc-0.8.28"'));
  assert.match(release, /test -x "\$ANVIL_BIN"\n +test -x "\$solc_bin"\n +SOLC_BIN=/);
});
