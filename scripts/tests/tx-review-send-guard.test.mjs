// Grep-level send-path guard (tx-review spec section 5). The checker lives in scripts/check-tx-review-guard.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkRepo, checkSendGuard, findPrimitives, isExcludedPath, stripComments, ALLOWLIST, KNOWN_UNGUARDED } from '../check-tx-review-guard.mjs';

const GUARDED_IMPORT = "import { guardTx } from './txGuard';\n";

test('repo: every send/sign primitive in apps/web/src is allowlisted or documented as KNOWN_UNGUARDED', () => {
  const { violations, known, allowed } = checkRepo();
  assert.deepEqual(violations, [], `unlisted send/sign call sites:\n${violations.join('\n')}`);
  // The documented gaps are real: each one must still contain a primitive (stale entries are violations above).
  assert.ok(known.length > 0 && allowed.length > 0);
});

test('repo: ALLOWLIST "guarded" entries really import txGuard and call a guard', () => {
  const { violations } = checkRepo();
  assert.equal(violations.filter((v) => v.includes('listed as guarded')).length, 0);
});

test('checkout guards each approval, revocation, permit and transfer before its wallet handoff', () => {
  const path = 'apps/web/src/lib/payExec.ts';
  const source = readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
  const lists = { allowlist: { [path]: ALLOWLIST[path] }, knownUnguarded: {} };
  const check = (text) => checkSendGuard([{ path, source: text }], lists).violations;
  assert.deepEqual(check(source), []);
  for (const [fn, guard] of [
    ['grantApproval', 'guardApprove'],
    ['revokeApproval', 'guardApprove'],
    ['preparePayment', 'guardPermit'],
    ['sendPayment', 'guardRouterPayment'],
  ]) {
    const start = source.indexOf('function ' + fn + '(');
    assert.ok(start >= 0);
    const changed = source.slice(0, start) + source.slice(start).replace(guard + '(', 'omitted(');
    assert.ok(check(changed).some((v) => v.includes(fn) && v.includes(guard)), fn);
  }
  const late = source.replace('guardPermit(', 'omitted(').replace('await signTypedDataViaWallet', 'await signTypedDataViaWallet(); guardPermit(); await signTypedDataViaWallet');
  assert.ok(check(late).some((v) => v.includes('guardPermit')));
});

test('only the direct sweep review screen may sign and hand off reviewed terms', () => {
  const path = 'apps/web/src/views/Sweep.tsx';
  const source = readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
  const check = (text, file = path) => checkSendGuard([{ path: file, source: text }], {
    allowlist: {}, knownUnguarded: {},
  }).violations;
  assert.deepEqual(check(source), []);
  for (const marker of ['reviewDirectSweep(', 'review: terms', 'onBeforeHandoff: async']) {
    assert.ok(check(source.replace(marker, 'other')).some(v => v.includes('directSweep')), marker);
  }
  assert.ok(check(source + '\nawait directSweep(input);').length);
  assert.ok(check('await directSweep(input);', 'apps/web/src/views/Other.tsx').length);
  assert.deepEqual(check('// directSweep(input);', 'apps/web/src/views/Other.tsx'), []);
});

test('synthetic: guarded file that imports txGuard and calls guardTx passes when allowlisted', () => {
  const source = `${GUARDED_IMPORT}export async function go(i) {\n  guardTx(i.tx, i.expected, i.policy, i.now);\n  return rpc.request('eth_sendRawTransaction', [raw]);\n}\n`;
  const lists = { allowlist: { 'apps/x/a.ts': { kind: 'guarded', reason: 'test' } }, knownUnguarded: {} };
  const r = checkSendGuard([{ path: 'apps/x/a.ts', source }], lists);
  assert.deepEqual(r.violations, []);
  assert.deepEqual(r.allowed, ['apps/x/a.ts']);
});

test('synthetic: unguarded file with eth_sendTransaction fails and names file:line', () => {
  const source = "export async function pay(p) {\n  const h = await p.provider.request({ method: 'eth_sendTransaction', params: [p.tx] });\n  return h;\n}\n";
  const r = checkSendGuard([{ path: 'apps/x/pay.ts', source }], { allowlist: {}, knownUnguarded: {} });
  assert.equal(r.violations.length, 1);
  assert.match(r.violations[0], /apps\/x\/pay\.ts:2\b/);
  assert.match(r.violations[0], /not covered by txGuard/);
});

test('synthetic: unguarded wrapper call (sendViaWallet) fails', () => {
  const source = 'export const go = (s, tx) => sendViaWallet(s, tx);\n';
  const r = checkSendGuard([{ path: 'apps/x/go.ts', source }], { allowlist: {}, knownUnguarded: {} });
  assert.equal(r.violations.length, 1);
  assert.match(r.violations[0], /apps\/x\/go\.ts:1\b/);
});

test('synthetic: guarded-listed file without a txGuard import fails', () => {
  const source = 'export async function go(rpc) {\n  return rpc.request("eth_sendRawTransaction", []);\n}\n';
  const lists = { allowlist: { 'apps/x/b.ts': { kind: 'guarded', reason: 'test' } }, knownUnguarded: {} };
  const r = checkSendGuard([{ path: 'apps/x/b.ts', source }], lists);
  assert.equal(r.violations.length, 1);
  assert.match(r.violations[0], /listed as guarded but does not import txGuard/);
});

test('synthetic: a documented KNOWN_UNGUARDED file passes and is reported as known', () => {
  const source = 'export const s = (rpc, raw) => rpc.request("eth_sendRawTransaction", [raw]);\n';
  const lists = { allowlist: {}, knownUnguarded: { 'apps/x/k.ts': 'gap: reason' } };
  const r = checkSendGuard([{ path: 'apps/x/k.ts', source }], lists);
  assert.deepEqual(r.violations, []);
  assert.deepEqual(r.known, [{ path: 'apps/x/k.ts', lines: [1] }]);
});

test('synthetic: stale allowlist and KNOWN_UNGUARDED entries are violations', () => {
  const lists = { allowlist: { 'apps/x/gone.ts': { kind: 'label-only', reason: 'r' } }, knownUnguarded: { 'apps/x/gone2.ts': 'r' } };
  const r = checkSendGuard([{ path: 'apps/x/clean.ts', source: 'export const a = 1;\n' }], lists);
  assert.equal(r.violations.length, 2);
  assert.ok(r.violations.some((v) => v.startsWith('apps/x/gone.ts') && /stale/.test(v)));
  assert.ok(r.violations.some((v) => v.startsWith('apps/x/gone2.ts') && /stale/.test(v)));
});

test('synthetic: a primitive mentioned only in a comment is not a call site', () => {
  const source = '// we never call eth_sendTransaction or sendTransaction( here\n/* signTypedData( is not used */\nexport const x = 1;\n';
  assert.deepEqual(findPrimitives(source), []);
  const r = checkSendGuard([{ path: 'apps/x/c.ts', source }], { allowlist: {}, knownUnguarded: {} });
  assert.deepEqual(r.violations, []);
});

test('synthetic: a method name in a string literal counts (conservative: RPC names are strings)', () => {
  const source = "const m = 'eth_sendTransaction';\n";
  assert.equal(findPrimitives(source).length, 1);
});

test('synthetic: a block comment does not hide code after it on the same line', () => {
  const source = '/* note */ await wallet.sendTransaction(tx);\n';
  assert.equal(findPrimitives(source).length, 1);
});

test('synthetic: test, spec, testutil, e2e and test-helper paths are ignored', () => {
  const source = "export const s = () => sendViaWallet(s, tx);\n";
  for (const path of [
    'apps/web/src/lib/pay.test.ts', 'apps/web/src/lib/pay.test.tsx', 'apps/web/src/lib/pay.spec.ts',
    'apps/web/src/features/btc/fixtures.testutil.ts', 'apps/web/src/features/btc/regtest.e2e.test.ts',
    'apps/web/e2e/flow.ts', 'apps/web/src/test/mockWallet.ts', 'apps/web/src/__tests__/x.ts',
  ]) {
    assert.equal(isExcludedPath(path), true, path);
    const r = checkSendGuard([{ path, source }], { allowlist: {}, knownUnguarded: {} });
    assert.deepEqual(r.violations, [], path);
  }
  assert.equal(isExcludedPath('apps/web/src/lib/pay.ts'), false);
});

test('stripComments keeps string literals and newline positions', () => {
  const src = "const u = 'https://x.y'; // gone\n/* a\nb */ const v = `t${1}`;\n";
  const out = stripComments(src);
  assert.ok(out.includes("'https://x.y'"));
  assert.ok(!out.includes('gone'));
  assert.equal(out.split('\n').length, src.split('\n').length);
});

test('the tracked lists are non-empty objects', () => {
  assert.ok(Object.keys(ALLOWLIST).length > 0);
  assert.ok(Object.keys(KNOWN_UNGUARDED).length > 0);
});

test('synthetic: a local-review sender must check the reviewed bytes with its review module before signing', () => {
  const lists = { allowlist: { 'apps/x/s.ts': { kind: 'local-review', reason: 'test' } }, knownUnguarded: {} };
  const check = (source) => checkSendGuard([{ path: 'apps/x/s.ts', source }], lists).violations;
  const imported = "import { assertSameTx } from './review';\n";
  const send = "  const sig = await signDigest(digest, key);\n  return rpc.request('eth_sendRawTransaction', [sig]);\n";
  assert.deepEqual(check(`${imported}export async function go(tx, ok) {\n  assertSameTx(tx, ok);\n${send}}\n`), []);
  for (const bad of [
    `export async function go(tx, ok) {\n  assertSameTx(tx, ok);\n${send}}\n`,
    `${imported}export async function go(tx, ok) {\n${send}  assertSameTx(tx, ok);\n}\n`,
    `${imported}export async function go() {\n  // assertSameTx(tx, ok);\n${send}}\n`,
  ]) {
    assert.match(check(bad)[0] ?? '', /listed as local-review/, bad);
  }
});
