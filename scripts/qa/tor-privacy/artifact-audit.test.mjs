import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseCsp, evaluateCsp, classifyUrl, findUrls, findSecrets, auditHtml, auditFontFace, auditArtifact, normalizeModuleId, diffAudits } from './artifact-audit.mjs';

const GOOD_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' https: wss:; object-src 'none'; base-uri 'none'; form-action 'none'";

test('parseCsp: directives, first occurrence wins, case folded', () => {
  const c = parseCsp("Default-Src 'self'; script-src 'self' 'wasm-unsafe-eval' ; script-src https://evil.example;;");
  assert.deepEqual(c['default-src'], ["'self'"]);
  assert.deepEqual(c['script-src'], ["'self'", "'wasm-unsafe-eval'"]);
});

test('evaluateCsp: good, weak, wasm and egress notes', () => {
  const ok = evaluateCsp(parseCsp(GOOD_CSP));
  assert.equal(ok.fails.length, 0);
  assert.equal(ok.wasmAllowed, false);
  assert.ok(ok.observations.some((o) => o.includes('scheme-wide egress')));
  assert.ok(evaluateCsp(parseCsp("default-src 'self'; script-src 'self' 'unsafe-inline'")).fails.length > 0);
  assert.ok(evaluateCsp(parseCsp("script-src 'self' https:")).fails.length > 0);
  assert.equal(evaluateCsp(parseCsp("script-src 'none'")).fails.length, 0);
  assert.equal(evaluateCsp(parseCsp("default-src 'self' 'wasm-unsafe-eval'")).wasmAllowed, true);
  assert.ok(evaluateCsp(parseCsp("img-src 'self'")).fails.length > 0, 'no script-src and no default-src');
});

test('classifyUrl: html navigation vs subresource, namespace, js fetch target vs literal, css', () => {
  const html = '<a href="https://nav.example/x">n</a><script src="https://cdn.example/a.js"></script><link rel="stylesheet" href="https://cdn.example/s.css"><svg xmlns="http://www.w3.org/2000/svg"></svg>';
  const kinds = Object.fromEntries(findUrls('html', html).map((u) => [u.url, u.kind]));
  assert.equal(kinds['https://nav.example/x'], 'navigation');
  assert.equal(kinds['https://cdn.example/a.js'], 'subresource');
  assert.equal(kinds['https://cdn.example/s.css'], 'subresource');
  assert.equal(kinds['http://www.w3.org/2000/svg'], 'namespace');
  const js = 'fetch("https://api.example/v1");const d="https://docs.example/err";new WebSocket("wss://ws.example/x")';
  const jk = Object.fromEntries(findUrls('js', js).map((u) => [u.url, u.kind]));
  assert.equal(jk['https://api.example/v1'], 'fetch-target');
  assert.equal(jk['https://docs.example/err'], 'literal');
  assert.equal(jk['wss://ws.example/x'], 'fetch-target');
  // Non-ASCII punctuation after a bare scheme in translated prose is not a host; a Unicode host is kept.
  const prose = findUrls('js', '"استخدم https:// أو wss://، دون" "https://（または" "https://例え.テスト/x"');
  assert.deepEqual(prose.map((u) => [u.url, u.host]), [['wss://', ''], ['https://', ''], ['https://例え.テスト/x', 'xn--r8jz45g.xn--zckzah']]);
  const css = '@font-face{src:url(https://f.example/a.woff2)} /* https://c.example */';
  const ck = Object.fromEntries(findUrls('css', css).map((u) => [u.url, u.kind]));
  assert.equal(ck['https://f.example/a.woff2'], 'subresource');
  assert.equal(ck['https://c.example'], 'literal');
  assert.equal(findUrls('html', '<img src="//t.example/p.png">')[0].kind, 'subresource');
  assert.equal(classifyUrl('js', 'x', 0, 'http://www.w3.org/2000/svg').kind, 'namespace');
});

test('auditFontFace: local vs remote', () => {
  const r = auditFontFace('@font-face{font-family:a;src:url("./f.woff2")}@font-face{font-family:b;src:url(https://x.example/f.woff2)}');
  assert.deepEqual(r.map((x) => x.local), [true, false]);
});

test('findSecrets: positive control built at test time, redacted, no false positive on plain hash-like text', () => {
  const fakeKey = randomBytes(32).toString('hex'); // synthetic, never a real key
  const text = `const cfg={privateKey:"${fakeKey}"};const pem="-----BEGIN ${'EC '}PRIVATE${' '}KEY-----";const t="ghp_${'a'.repeat(36)}";`;
  const r = findSecrets(text, undefined);
  const ids = r.definite.map((d) => d.id);
  assert.ok(ids.includes('pem-private-key'));
  assert.ok(ids.includes('github-token'));
  assert.equal(r.hex64.count, 1);
  assert.equal(r.hex64.keyNamed.length, 1, '64-hex after a key-like name is flagged for review');
  assert.ok(!JSON.stringify(r).includes(fakeKey), 'full key value must never appear in the report');
  const clean = findSecrets('const x="hello world";const n=12345;', undefined);
  assert.equal(clean.definite.length + clean.hex64.count + clean.mnemonic.length, 0);
});

test('findSecrets: mnemonic run positive control with synthetic words', () => {
  const wl = new Set(['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima']);
  const run = [...wl].join(' ');
  assert.equal(findSecrets(`x "${run}" y`, wl).mnemonic.length, 1);
  assert.equal(findSecrets(`x "alpha bravo charlie" y`, wl).mnemonic.length, 0);
});

test('auditHtml: inline script/style/handler and missing CSP are FAILs; clean page passes', () => {
  const bad = '<html><head><script>alert(1)</script><style>a{}</style></head><body onclick="x()" style="color:red"><a href="javascript:void(0)">x</a></body></html>';
  const b = auditHtml('bad.html', bad);
  const ids = new Set(b.fails.map((f) => f.id));
  for (const id of ['html-no-csp', 'inline-script', 'inline-style-element', 'inline-handler', 'inline-style-attr', 'javascript-url']) assert.ok(ids.has(id), id);
  const good = `<html><head><meta http-equiv="Content-Security-Policy" content="${GOOD_CSP}"><meta name="referrer" content="no-referrer"><script type="module" src="./a.js"></script></head><body><!-- <script>x()</script> --></body></html>`;
  const g = auditHtml('good.html', good);
  assert.deepEqual(g.fails, []);
  assert.equal(g.referrer, 'no-referrer');
  assert.equal(g.sri.missing, 1);
  const late = auditHtml('late.html', `<html><head><script src="./a.js"></script><meta http-equiv="Content-Security-Policy" content="${GOOD_CSP}"></head></html>`);
  assert.ok(late.fails.some((f) => f.id === 'csp-after-loader'));
});

test('normalizeModuleId: checkout-absolute ids become source-relative', () => {
  assert.equal(normalizeModuleId('/x/y/apps/web/src/App.tsx'), 'src/App.tsx');
  assert.equal(normalizeModuleId('/x/y/packages/btc-silent-payments/dist/a.js'), '../../packages/btc-silent-payments/dist/a.js');
  assert.equal(normalizeModuleId('../../node_modules/a/b.js'), '../../node_modules/a/b.js');
});

test('auditArtifact end to end on a synthetic site: clean passes, planted violations fail, diff works', async () => {
  const root = mkdtempSync(join(tmpdir(), 'artifact-audit-'));
  try {
    const mk = (name, extra) => {
      const d = join(root, name);
      mkdirSync(join(d, 'assets'), { recursive: true });
      writeFileSync(join(d, 'index.html'), `<!doctype html><meta http-equiv="Content-Security-Policy" content="${GOOD_CSP}"><meta name="referrer" content="no-referrer"><script type="module" src="./assets/a.js"></script>`);
      writeFileSync(join(d, 'assets', 'a.js'), `const u="https://docs.example/x";${extra}`);
      writeFileSync(join(d, 'assets', 's.css'), '@font-face{font-family:a;src:url(./f.woff2)}');
      return d;
    };
    const clean = await auditArtifact(mk('clean', 'console.log(1);'));
    assert.equal(clean.summary.verdict, 'PASS', JSON.stringify(clean.findings.filter((f) => f.severity === 'FAIL')));
    const dirty = await auditArtifact(mk('dirty', 'eval("1");fetch("https://mainnet.infura.io/v3/abc");navigator.serviceWorker.register("/sw.js");WebAssembly.instantiate(x);\n//# sourceMappingURL=a.js.map'));
    const failIds = new Set(dirty.findings.filter((f) => f.severity === 'FAIL').map((f) => f.id));
    for (const id of ['dynamic-code', 'external-fetch-target', 'rpc-host-fetched', 'sourcemap']) assert.ok(failIds.has(id), id);
    const obsIds = new Set(dirty.findings.filter((f) => f.severity === 'observation').map((f) => f.id));
    assert.ok(obsIds.has('service-worker'));
    assert.ok(obsIds.has('wasm-usage'));
    assert.equal(dirty.wasm.cspAllowsWasm, false);
    const d = diffAudits(clean, dirty);
    assert.deepEqual(d.filesOnlyInFull, []);
    assert.ok(d.findingsOnlyInFull.some((x) => x.startsWith('FAIL:')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
