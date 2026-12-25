// node --test scripts/tests/release-ci-anvil-parity.test.mjs
// Ensures release.yml and ci.yml enforce REQUIRE_ANVIL=1 on the exact same workspace set (#209).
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

function extractReleaseStrictWorkspaces(text) {
  const arrMatch = text.match(/^\s*strict=\(([^)]+)\)$/m);
  assert.ok(arrMatch, 'release.yml strict=(...) workspace list not found');
  return arrMatch[1].trim().split(/\s+/).sort();
}

test('release.yml does not apply global REQUIRE_ANVIL=1 to all workspaces', () => {
  assert.doesNotMatch(release, /^\s*-\s*run:\s*npm test\s*\n\s*env:\s*\n\s*REQUIRE_ANVIL:\s*"?1"?/m);
});

test('release.yml enforces REQUIRE_ANVIL=1 and SOLC_BIN on the exact same workspaces as ci.yml', () => {
  const ciList = extractCiStrictWorkspaces(ci);
  const releaseList = extractReleaseStrictWorkspaces(release);
  assert.deepEqual(releaseList, ciList);
  assert.ok(release.includes('solc_bin="$HOME/.svm/0.8.28/solc-0.8.28"'));
  assert.ok(release.includes('ANVIL_BIN="$anvil_bin" SOLC_BIN="$solc_bin" REQUIRE_ANVIL=1 npm test "${strict_args[@]}" --if-present'));
  // Ensure the case exclusion list in release.yml matches strict=(...) exactly.
  const caseMatch = release.match(/^\s*([a-z0-9/_-]+(?:\|[a-z0-9/_-]+)*)\)\s*;;/m);
  assert.ok(caseMatch, 'release.yml exclusion case list not found');
  assert.deepEqual(caseMatch[1].split('|').sort(), releaseList);
});
