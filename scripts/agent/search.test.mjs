// Regression tests for the scoped search wrapper, .rgignore opt-in/opt-out,
// hidden-dir --all search, --claims truncation reporting, and pure-Node fallback.
// Run: node --test scripts/agent/search.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildRgArgs, runSearch } from './search.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('buildRgArgs scopes default searches to code and honors --all / --include-excluded / --claims', () => {
  const codeArgs = buildRgArgs({ pattern: 'guardRouterPayment', root: ROOT });
  assert.ok(!codeArgs.includes('--no-ignore'));
  assert.ok(!codeArgs.includes('--hidden'));
  assert.ok(codeArgs.includes('apps') && codeArgs.includes('packages'));
  assert.ok(!codeArgs.includes('docs'));

  const allArgs = buildRgArgs({ pattern: 'guardRouterPayment', scope: 'all', root: ROOT });
  assert.ok(allArgs.includes('--no-ignore'));
  assert.ok(allArgs.includes('--hidden'));
  assert.ok(allArgs.includes('!.git/**'));

  const claimsArgs = buildRgArgs({ pattern: 'Pay.tsx', claims: true, root: ROOT });
  assert.ok(claimsArgs.includes('--no-ignore'));
  assert.ok(!claimsArgs.some((a) => a.startsWith('--max-count')), 'claims must not hard-cap matches inside rg');
  assert.ok(claimsArgs.includes('docs/ai/ACTIVE_WORK.md'));
});

for (const forceNodeFallback of [false, true]) {
  const label = forceNodeFallback ? 'node fallback' : 'default engine';

  test(`real repo (${label}): default docs search skips .rgignore dumps while --include-excluded finds them`, () => {
    const defaultRes = runSearch(
      { pattern: 'CHATGPT_ZERO_CODEX', scope: 'docs', filesOnly: true, limit: 200 },
      { root: ROOT, forceNodeFallback },
    );
    assert.ok(
      !defaultRes.shown.some((p) => p.startsWith('docs/handoffs/') || p.startsWith('docs/consolidation/')),
      `Expected .rgignore to exclude docs/handoffs and docs/consolidation, got: ${defaultRes.shown.join(', ')}`,
    );

    const includedRes = runSearch(
      { pattern: 'CHATGPT_ZERO_CODEX', scope: 'docs', includeExcluded: true, filesOnly: true, limit: 200 },
      { root: ROOT, forceNodeFallback },
    );
    assert.ok(
      includedRes.shown.some((p) => p.includes('docs/handoffs/')),
      'Expected --include-excluded to recover docs/handoffs/ matches',
    );
  });

  test(`real repo (${label}): --claims reports accurate totalMatches and truncation beyond 30 matches`, () => {
    const narrow = runSearch(
      { pattern: 'chore/session-context-efficiency', claims: true, limit: 20 },
      { root: ROOT, forceNodeFallback },
    );
    assert.ok(narrow.totalMatches >= 1);
    assert.ok(narrow.shown.some((line) => line.includes('chore/session-context-efficiency')));

    const broadSmallLimit = runSearch(
      { pattern: 'apps/web', claims: true, fixedStrings: true, limit: 20 },
      { root: ROOT, forceNodeFallback },
    );
    assert.ok(broadSmallLimit.totalMatches > 30, `Expected >30 claims matches, got ${broadSmallLimit.totalMatches}`);
    assert.equal(broadSmallLimit.truncated, true);
    assert.equal(broadSmallLimit.shown.length, 20);
    assert.equal(broadSmallLimit.omitted, broadSmallLimit.totalMatches - 20);

    const broadLargerLimit = runSearch(
      { pattern: 'apps/web', claims: true, fixedStrings: true, limit: 40 },
      { root: ROOT, forceNodeFallback },
    );
    assert.equal(broadLargerLimit.totalMatches, broadSmallLimit.totalMatches);
    assert.equal(broadLargerLimit.shown.length, 40);
  });

  test(`real repo (${label}): --all includes hidden directories like .github and excludes .git`, () => {
    const res = runSearch(
      { pattern: 'concurrency:', scope: 'all', filesOnly: true, fixedStrings: true, limit: 0 },
      { root: ROOT, forceNodeFallback },
    );
    assert.ok(
      res.shown.some((p) => p === '.github/workflows/ci.yml' || p === './.github/workflows/ci.yml'),
      `Expected --all to find .github/workflows/ci.yml, got: ${res.shown.slice(0, 10).join(', ')}`,
    );
    assert.ok(
      !res.shown.some((p) => p === '.git' || p.startsWith('.git/') || p.startsWith('./.git/')),
      'Expected --all to exclude .git internals',
    );
  });

  test(`real repo (${label}): --scope core finds active payment code without historical doc noise`, () => {
    const res = runSearch(
      { pattern: 'guardRouterPayment', scope: 'core', filesOnly: true, limit: 50 },
      { root: ROOT, forceNodeFallback },
    );
    assert.ok(res.shown.some((p) => p.includes('apps/web/src/lib/txGuard.ts')));
    assert.ok(!res.shown.some((p) => p.startsWith('docs/')));
  });
}
