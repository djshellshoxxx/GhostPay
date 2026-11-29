// Manual test only. Run in a disposable combined checkout, never from a release build.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBrowserProofFixtures } from './browser-proof-fixtures.mjs';
import { verifyBrowserProofAcceptance } from './browser-proof-acceptance.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const source = '0934ea094cb1db90293b74d2d1e9d9324e09a883';
const worker = '339b9c5077a1e6d0e1c45d636999112e8a802224';
// Fail before browser startup if the independently owned transport is absent.
execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', worker, 'HEAD'], { stdio: 'ignore' });
const fixtures = loadBrowserProofFixtures(root, source);
assert.deepEqual(fixtures.map(f => f.kind), ['commitment', 'withdraw']);
const { build } = await import('vite');
const { chromium } = await import('@playwright/test');
const { terminateProver } = await import('@ghostpay/pool-prover');
const out = mkdtempSync(join(tmpdir(), 'ghostpay-local-proofs-'));
let server;
let browser;
try {
  await build({ configFile: false, root: fileURLToPath(new URL('./browser-proof-page/', import.meta.url)),
    publicDir: false, base: './', build: { outDir: out, emptyOutDir: true, target: 'es2022', sourcemap: false }, worker: { format: 'es' } });
  const files = new Map();
  function collect(dir, prefix = '') {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) collect(join(dir, entry.name), path);
      else if (entry.isFile()) files.set(path, { bytes: readFileSync(join(dir, entry.name)), type: extname(path) === '.html' ? 'text/html' : 'text/javascript' });
      else throw new Error('Unexpected bundle entry');
    }
  }
  collect(out);
  assert(files.has('/index.html'));
  for (const f of fixtures) for (const kind of ['wasm', 'zkey']) {
    files.set(`/artifacts/${f.kind}/${kind}`, { bytes: f[kind].bytes, type: 'application/octet-stream' });
  }
  const requests = [];
  const violations = [];
  server = createServer((req, res) => {
    const path = req.url === '/' ? '/index.html' : req.url;
    const file = files.get(path);
    if (req.method !== 'GET' || !file) { violations.push('unexpected local request'); res.writeHead(404); res.end(); return; }
    if (path.startsWith('/artifacts/')) {
      requests.push(path);
      if (req.headers.cookie || req.headers.referer || req.headers.authorization) violations.push('artifact credential/referrer');
    }
    res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-store', 'referrer-policy': 'unsafe-url',
      'content-security-policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; base-uri 'none'" });
    res.end(file.bytes);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', async route => {
    if (new URL(route.request().url()).origin !== origin) { violations.push('external request'); await route.abort(); }
    else await route.continue();
  });
  for (const f of fixtures) {
    const page = await context.newPage();
    let created = 0, closed = 0;
    page.on('worker', w => { created++; w.on('close', () => closed++); });
    page.on('pageerror', () => violations.push('page error'));
    page.on('console', msg => {
      if (msg.type() === 'error' && /content security policy/i.test(msg.text())) violations.push('CSP console violation');
    });
    await context.addCookies([{ name: 'qualification', value: 'synthetic-cookie', url: origin }]);
    await page.goto(origin);
    await page.waitForFunction(() => typeof window.qualifyProof === 'function');
    assert((await page.evaluate(() => document.cookie)).includes('qualification=synthetic-cookie'));
    const before = requests.length;
    console.log(`${f.kind}: starting browser proof`);
    const started = Date.now();
    const result = await page.evaluate(req => window.qualifyProof(req), {
      kind: f.kind, chainId: f.chainId, inputs: f.input, expectedSignals: f.expectedSignals,
      artifacts: { wasmUrl: `/artifacts/${f.kind}/wasm`, zkeyUrl: `/artifacts/${f.kind}/zkey`,
        sha256: { wasm: f.wasm.sha256, zkey: f.zkey.sha256 }, label: f.label }
    }).catch(error => {
      // Only log counts and fixed circuit names; never witness, proof, URLs or raw browser diagnostics.
      console.error(`${f.kind}: browser proof failed after ${Date.now() - started}ms; artifact requests=${requests.length - before}; workers=${created}/${closed}; violations=${violations.length}`);
      throw error;
    });
    console.log(`${f.kind}: browser proof returned in ${Date.now() - started}ms`);
    await verifyBrowserProofAcceptance(f, result);
    // Termination must be observed before page teardown can hide a leaking worker.
    for (let i = 0; i < 100 && closed !== 1; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(created, 1); assert.equal(closed, 1);
    assert.deepEqual(requests.slice(before).sort(), [`/artifacts/${f.kind}/wasm`, `/artifacts/${f.kind}/zkey`].sort());
    assert.deepEqual(violations, []);
    await page.close();
    console.log(`${f.kind}: browser proof, pinned signals, verification, negative control, termination passed`);
  }
} finally {
  // The independent Node verifier also owns ffjavascript worker threads.
  // Drain them on success and failure; do not force a successful process exit.
  try { await terminateProver(); }
  finally {
    try { if (browser) await browser.close(); }
    finally {
      try { if (server?.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } }
      finally { rmSync(out, { recursive: true, force: true }); }
    }
  }
}
console.log('Both local-only browser proof cases passed and cleanup completed; not production qualification.');
