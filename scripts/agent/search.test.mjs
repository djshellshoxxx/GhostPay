// Regression tests for the scoped search wrapper and .rgignore opt-in/opt-out behavior.
// Run: node --test scripts/agent/search.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildRgArgs, runSearch } from './search.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('buildRgArgs scopes default searches to code and honors --all / --include-excluded / --claims', () => {
  const codeArgs = buildRgArgs({ pattern: 'guardRouterPayment', root: ROOT });
  assert.ok(!codeArgs.includes('--no-ignore'));
  assert.ok(codeArgs.includes('apps') && codeArgs.includes('packages'));
  assert.ok(!codeArgs.includes('docs'));

  const allArgs = buildRgArgs({ pattern: 'guardRouterPayment', scope: 'all', root: ROOT });
  assert.ok(allArgs.includes('--no-ignore'));

  const claimsArgs = buildRgArgs({ pattern: 'Pay.tsx', claims: true, root: ROOT });
  assert.ok(claimsArgs.includes('--no-ignore'));
  assert.ok(claimsArgs.includes('docs/ai/ACTIVE_WORK.md'));
});

test('real repo: default docs search skips .rgignore historical dumps while --include-excluded finds them', () => {
  // CHATGPT_ZERO_CODEX_LATEST.md lives in docs/handoffs/ (excluded by .rgignore).
  const defaultRes = runSearch(
    { pattern: 'CHATGPT_ZERO_CODEX', scope: 'docs', filesOnly: true, limit: 200 },
    { root: ROOT },
  );
  assert.ok(
    !defaultRes.shown.some((p) => p.startsWith('docs/handoffs/') || p.startsWith('docs/consolidation/')),
    `Expected .rgignore to exclude docs/handoffs and docs/consolidation, got: ${defaultRes.shown.join(', ')}`,
  );

  const includedRes = runSearch(
    { pattern: 'CHATGPT_ZERO_CODEX', scope: 'docs', includeExcluded: true, filesOnly: true, limit: 200 },
    { root: ROOT },
  );
  assert.ok(
    includedRes.shown.some((p) => p.includes('docs/handoffs/')),
    'Expected --include-excluded to recover docs/handoffs/ matches',
  );
});

test('real repo: --claims searches docs/ai/ACTIVE_WORK.md with bounded output', () => {
  const res = runSearch({ pattern: 'chore/session-context-efficiency', claims: true, limit: 20 }, { root: ROOT });
  assert.ok(res.totalMatches >= 1);
  assert.ok(res.shown.some((line) => line.includes('chore/session-context-efficiency')));
});

test('real repo: --scope core finds active payment code without historical doc noise', () => {
  const res = runSearch(
    { pattern: 'guardRouterPayment', scope: 'core', filesOnly: true, limit: 50 },
    { root: ROOT },
  );
  assert.ok(res.shown.some((p) => p.includes('apps/web/src/lib/txGuard.ts')));
  assert.ok(!res.shown.some((p) => p.startsWith('docs/')));
});
