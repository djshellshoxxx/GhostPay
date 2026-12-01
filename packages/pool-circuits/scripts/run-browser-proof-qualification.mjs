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

// An explicit engine must never silently fall back to Chromium.
const browserName = process.env.POOL_BROWSER_ENGINE ?? 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(browserName)) throw new Error('Unsupported qualification browser engine');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const source = '0934ea094cb1db90293b74d2d1e9d9324e09a883';
const worker = '339b9c5077a1e6d0e1c45d636999112e8a802224';
// Fail before browser startup if the independently owned transport is absent.
execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', worker, 'HEAD'], { stdio: 'ignore' });
execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', '18c88e4c80916b820db1cb2281a48eaa37e24058', 'HEAD'], { stdio: 'ignore' });
const fixtures = loadBrowserProofFixtures(root, source);
assert.deepEqual(fixtures.map(f => f.kind), ['commitment', 'withdraw']);
const { build } = await import('vite');
const { chromium, firefox, webkit } = await import('@playwright/test');
const browserType = { chromium, firefox, webkit }[browserName];
const { terminateProver } = await import('@ghostpay/pool-prover');
const out = mkdtempSync(join(tmpdir(), 'ghostpay-local-proofs-'));
let server;
let browser;
const provingMarker = 'qualification: real fullProve invoked';
let instrumented = 0;
// Only instrument the disposable worker bundle; no source/package or release build changes.
// Signal after invoking the real engine, not at fetch, worker creation or an arbitrary delay.
const provingMarkerPlugin = () => ({
  name: 'local-proof-entry-marker',
  enforce: 'pre',
  transform(code, id) {
    if (!id.replaceAll('\\', '/').endsWith('/pool-prover/dist/prover.js')) return;
    const start = 'return groth16.fullProve(';
    const end = 'undefined, undefined, singleThread === true ? { singleThread: true } : undefined);';
    assert.equal(code.split(start).length, 2, 'Expected exact fullProve entry');
    assert.equal(code.split(end).length, 2, 'Expected exact fullProve options');
    instrumented++;
    return code.replace(start, 'const pending = groth16.fullProve(')
      .replace(end, end + '\nconsole.info(' + JSON.stringify(provingMarker) + ');\nreturn pending;');
  }
});
try {
  await build({ configFile: false, root: fileURLToPath(new URL('./browser-proof-page/', import.meta.url)),
    publicDir: false, base: './', build: { outDir: out, emptyOutDir: true, target: 'es2022', sourcemap: false }, worker: { format: 'es', plugins: () => [provingMarkerPlugin()] } });
  assert.equal(instrumented, 1, 'Expected one instrumented dedicated worker module');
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
  const redirects = new Map(fixtures.flatMap(f => ['wasm', 'zkey'].map(kind =>
    [`/artifacts/${f.kind}/redirect-${kind}`, `/artifacts/${f.kind}/${kind}`])));
  const requests = [];
  const violations = [];
  server = createServer((req, res) => {
    const path = req.url === '/' ? '/index.html' : req.url;
    const file = files.get(path);
    const redirect = redirects.get(path);
    if (req.method !== 'GET' || (!file && !redirect)) { violations.push('unexpected local request'); res.writeHead(404); res.end(); return; }
    if (path.startsWith('/artifacts/')) {
      requests.push(path);
      if (req.headers.cookie || req.headers.referer || req.headers.authorization) violations.push('artifact credential/referrer');
    }
    if (redirect) {
      // The target serves the unchanged pinned bytes. Following the redirect is a
      // failure even if the loader eventually rejects response.redirected.
      res.writeHead(307, { location: redirect, 'cache-control': 'no-store' });
      res.end(); return;
    }
    res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-store', 'referrer-policy': 'unsafe-url',
      'content-security-policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; base-uri 'none'" });
    res.end(file.bytes);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await browserType.launch();
  console.log(`Qualification browser: ${browserName} ${browser.version()}`);
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', async route => {
    if (new URL(route.request().url()).origin !== origin) { violations.push('external request'); await route.abort(); }
    else await route.continue();
  });
  // Explicit second invocation: local-chain self-signing only; ordinary matrix remains unchanged.
  const chainOnly = process.env.POOL_BROWSER_CHAIN_ONLY;
  if (chainOnly !== undefined && chainOnly !== '1') throw new Error('Invalid browser chain qualification mode');
  if (chainOnly === '1') {
    assert.equal(browser.browserType().name(), browserName, 'Direct self-signing must use the selected engine');
    const { qualifyBrowserChain } = await import('./browser-chain-qualification.mjs');
    await qualifyBrowserChain({ root, browser, origin, fixtures, requests, violations });
  } else {
  // Reject wrong digests and real HTTP redirects against the same reviewed bytes.
  // A redirect must never be followed, even if the eventual response is refused.
  // The parallel sibling fetch may be interrupted when the rejected worker closes.
  function assertRedirectRequests(observed, redirected, sibling) {
    assert.equal(observed.filter(path => path === redirected).length, 1, 'Expected one redirect response');
    assert(observed.every(path => path === redirected || path === sibling), 'Unexpected request or redirect followed');
    assert(observed.filter(path => path === sibling).length <= 1, 'Duplicate sibling request');
  }
  // Separate pages keep negative worker/marker observations independent of valid proofs.
  for (const f of fixtures) for (const artifact of ['wasm', 'zkey']) for (const mode of ['digest', 'redirect']) {
    const page = await context.newPage();
    let created = 0, closed = 0, engineEntries = 0;
    page.on('worker', w => { created++; w.on('close', () => closed++); });
    page.on('pageerror', () => violations.push('artifact rejection page error'));
    page.on('console', msg => {
      if (msg.type() === 'info' && msg.text() === provingMarker) engineEntries++;
      if (msg.type() === 'error' && /content security policy/i.test(msg.text())) violations.push('artifact rejection CSP violation');
    });
    const before = requests.length;
    const canonical = `/artifacts/${f.kind}/${artifact}`;
    const redirected = `/artifacts/${f.kind}/redirect-${artifact}`;
    const sibling = `/artifacts/${f.kind}/${artifact === 'wasm' ? 'zkey' : 'wasm'}`;
    const expectedError = mode === 'digest' ? 'ARTIFACT_HASH' : 'ARTIFACT_LOAD';
    try {
      await context.addCookies([{ name: 'qualification', value: 'synthetic-cookie', url: origin }]);
      await page.goto(origin);
      await page.waitForFunction(() => typeof window.qualifyProof === 'function');
      assert((await page.evaluate(() => document.cookie)).includes('qualification=synthetic-cookie'));
      const sha256 = { wasm: f.wasm.sha256, zkey: f.zkey.sha256 };
      if (mode === 'digest') {
        // Preserve valid hex shape and change exactly one nibble of one expected hash.
        sha256[artifact] = (sha256[artifact][0] === '0' ? '1' : '0') + sha256[artifact].slice(1);
        assert.notEqual(sha256[artifact], f[artifact].sha256);
      } else {
        assert.equal(redirects.get(redirected), canonical);
      }
      const outcome = await page.evaluate(async request => {
        try { await window.qualifyProof(request); return 'unexpected-success'; }
        catch (error) {
          const code = error?.code;
          return (code === 'ARTIFACT_HASH' || code === 'ARTIFACT_LOAD') && error?.message === 'proof worker failed: ' + code
            ? code : 'unexpected-error';
        }
      }, { kind: f.kind, chainId: f.chainId, inputs: f.input, expectedSignals: f.expectedSignals,
        artifacts: { wasmUrl: mode === 'redirect' && artifact === 'wasm' ? redirected : `/artifacts/${f.kind}/wasm`,
          zkeyUrl: mode === 'redirect' && artifact === 'zkey' ? redirected : `/artifacts/${f.kind}/zkey`, sha256, label: f.label } });
      assert.equal(outcome, expectedError);
      for (let i = 0; i < 100 && closed !== 1; i++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(created, 1); assert.equal(closed, 1);
      assert.equal(engineEntries, 0, 'Artifact rejection must precede real fullProve entry');
      if (mode === 'digest') assert.deepEqual(requests.slice(before).sort(), [canonical, sibling].sort());
      else assertRedirectRequests(requests.slice(before), redirected, sibling);
      assert.deepEqual(violations, []);
    } finally { await page.close(); }
    assert.equal(engineEntries, 0);
    if (mode === 'redirect') assertRedirectRequests(requests.slice(before), redirected, sibling);
    assert.deepEqual(violations, []);
    if (mode === 'digest') console.log(`${f.kind}: wrong ${artifact} digest rejected, zero fullProve entries, worker closed`);
    else console.log(`${f.kind}: ${artifact} redirect rejected, destination not requested, zero fullProve entries, worker closed`);
  }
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
  // A separate real withdrawal request is interrupted only after the actual fullProve call
  // has returned a pending promise in the worker. This is not a claim about an inner arithmetic phase.
  const f = fixtures.find(item => item.kind === 'withdraw');
  assert(f);
  const page = await context.newPage();
  let created = 0, closed = 0;
  page.on('worker', w => { created++; w.on('close', () => closed++); });
  page.on('pageerror', () => violations.push('page error'));
  page.on('console', msg => {
    if (msg.type() === 'error' && /content security policy/i.test(msg.text())) violations.push('CSP console violation');
  });
  await page.goto(origin);
  await page.waitForFunction(() => typeof window.startCancellationProof === 'function');
  assert((await page.evaluate(() => document.cookie)).includes('qualification=synthetic-cookie'));
  const before = requests.length;
  const req = {
    kind: f.kind, chainId: f.chainId, inputs: f.input, expectedSignals: f.expectedSignals,
    artifacts: { wasmUrl: '/artifacts/withdraw/wasm', zkeyUrl: '/artifacts/withdraw/zkey',
      sha256: { wasm: f.wasm.sha256, zkey: f.zkey.sha256 }, label: f.label }
  };
  await Promise.all([
    page.waitForEvent('console', { predicate: msg => msg.type() === 'info' && msg.text() === provingMarker, timeout: 30_000 }),
    page.evaluate(request => window.startCancellationProof(request), req)
  ]);
  assert.equal(created, 1);
  assert.equal(closed, 0);
  const expectedRequests = ['/artifacts/withdraw/wasm', '/artifacts/withdraw/zkey'];
  assert.deepEqual(requests.slice(before).sort(), [...expectedRequests].sort());
  await page.evaluate(() => window.abortCancellationProof());
  await page.waitForFunction(() => window.cancellationSnapshot().outcome !== 'pending', null, { timeout: 5_000 });
  const canceled = await page.evaluate(() => window.cancellationSnapshot());
  assert.equal(canceled.outcome, 'ABORTED');
  assert.equal(canceled.replies, 0);
  assert(Number.isFinite(canceled.settledMs) && canceled.settledMs >= 0 && canceled.settledMs <= 5_000);
  for (let i = 0; i < 100 && closed !== 1; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(closed, 1);
  assert.equal(created, 1);
  assert.deepEqual(violations, []);
  // Fresh real proof in the same still-open page; the old worker's passive reply counter
  // must remain zero throughout the independent positive/negative verification and cleanup.
  const result = await page.evaluate(request => window.qualifyProof(request), req);
  await verifyBrowserProofAcceptance(f, result);
  for (let i = 0; i < 100 && closed !== 2; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(created, 2);
  assert.equal(closed, 2);
  assert.deepEqual(await page.evaluate(() => window.cancellationSnapshot()), canceled);
  assert.deepEqual(requests.slice(before).sort(), [...expectedRequests, ...expectedRequests].sort());
  assert.deepEqual(violations, []);
  await page.close();
  console.log('withdraw: real fullProve entry, ABORTED, worker close, zero replies, fresh independently verified proof passed');
  // Transfer only encrypted archives and public statements into a new browser context.
  const recoveryContext = async () => {
    const freshContext = await browser.newContext({ serviceWorkers: 'block' });
    await freshContext.route('**/*', async route => {
      if (new URL(route.request().url()).origin !== origin) { violations.push('external recovery request'); await route.abort(); }
      else await route.continue();
    });
    await freshContext.addCookies([{ name: 'qualification', value: 'synthetic-cookie', url: origin }]);
    return freshContext;
  };
  const recoveryPage = async freshContext => {
    const p = await freshContext.newPage();
    p.on('pageerror', () => violations.push('recovery page error'));
    p.on('console', msg => { if (msg.type() === 'error' && /content security policy/i.test(msg.text())) violations.push('recovery CSP violation'); });
    await p.goto(origin);
    await p.waitForFunction(() => typeof window.exportRecoveryProofArchive === 'function');
    assert((await p.evaluate(() => document.cookie)).includes('qualification=synthetic-cookie'));
    return p;
  };
  const recoverySource = await recoveryContext();
  let archive;
  const recoveryBefore = requests.length;
  try {
    const p = await recoveryPage(recoverySource);
    archive = await p.evaluate(() => window.exportRecoveryProofArchive());
    assert.equal(await p.evaluate(() => localStorage.getItem('proof-recovery-canary')), 'source');
    assert.deepEqual(Object.keys(archive).sort(), ['expected', 'notes', 'seed']);
    assert.equal(typeof archive.seed, 'string'); assert.equal(typeof archive.notes, 'string');
    assert.deepEqual(archive.expected.commitment.slice(2), ['55', '9']);
    assert.equal(archive.expected.withdraw[2], '21');
    assert.equal(archive.expected.withdraw[8], '7');
    assert.equal(requests.length, recoveryBefore, 'Export must not request proving artifacts');
  } finally { await recoverySource.close(); }
  const recoveryTarget = await recoveryContext();
  try {
    const p = await recoveryPage(recoveryTarget);
    let startedWorkers = 0, closedWorkers = 0;
    p.on('worker', w => { startedWorkers++; w.on('close', () => closedWorkers++); });
    const artifacts = Object.fromEntries(fixtures.map(f => [f.kind, { wasmUrl: `/artifacts/${f.kind}/wasm`, zkeyUrl: `/artifacts/${f.kind}/zkey`, sha256: { wasm: f.wasm.sha256, zkey: f.zkey.sha256 }, label: f.label }]));
    // Authentication and the entire recovered public statement must fail closed before
    // starting either Worker, even if only the second circuit's statement is wrong.
    function corruptCiphertext(serialized) {
      const parsed = JSON.parse(serialized);
      assert(typeof parsed.ct === 'string' && parsed.ct.length > 0);
      parsed.ct = (parsed.ct[0] === 'A' ? 'B' : 'A') + parsed.ct.slice(1);
      return JSON.stringify(parsed);
    }
    const wrongWithdraw = [...archive.expected.withdraw];
    wrongWithdraw[8] = '8'; // source context is pinned to 7 above
    for (const [invalid, expectedError] of [
      [{ ...archive, seed: corruptCiphertext(archive.seed) }, 'STORE_CORRUPT'],
      [{ ...archive, notes: corruptCiphertext(archive.notes) }, 'STORE_CORRUPT'],
      [{ ...archive, expected: { ...archive.expected, withdraw: wrongWithdraw } }, 'statement-mismatch']
    ]) {
      const outcome = await p.evaluate(async payload => {
        try { await window.proveRecoveredArchive(payload); return 'unexpected-success'; }
        catch (error) {
          if (error?.code === 'STORE_CORRUPT') return 'STORE_CORRUPT';
          if (error?.message === 'Recovered public signals differ from source') return 'statement-mismatch';
          return 'unexpected-error';
        }
      }, { archive: invalid, artifacts });
      assert.equal(outcome, expectedError);
      assert.equal(startedWorkers, 0, 'Rejected recovery must not start any proof Worker');
      assert.equal(closedWorkers, 0);
      assert.equal(requests.length, recoveryBefore, 'Rejected recovery must not request proving artifacts');
      assert.deepEqual(violations, []);
    }
    console.log('recovery: corrupted seed, corrupted notes and mismatched withdrawal statement rejected before proving');
    const results = await p.evaluate(payload => window.proveRecoveredArchive(payload), { archive, artifacts });
    for (const f of fixtures) await verifyBrowserProofAcceptance({ ...f, expectedSignals: archive.expected[f.kind] }, results[f.kind]);
    for (let i = 0; i < 100 && closedWorkers !== 2; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(startedWorkers, 2); assert.equal(closedWorkers, 2);
    assert.deepEqual(requests.slice(recoveryBefore).sort(), fixtures.flatMap(f => [`/artifacts/${f.kind}/wasm`, `/artifacts/${f.kind}/zkey`]).sort());
    assert.deepEqual(violations, []);
  } finally { await recoveryTarget.close(); }
  console.log('recovery: fresh-context encrypted note import, both real proofs, source public signals, negative controls and worker termination passed');

  // Exercise the SDK lifecycle separately from the direct witness recovery fixture.
  const sdkSource = await recoveryContext();
  const sdkBefore = requests.length;
  let sdkJourney;
  try {
    const p = await recoveryPage(sdkSource);
    let sdkWorkers = 0, sdkClosed = 0;
    p.on('worker', w => { sdkWorkers++; w.on('close', () => sdkClosed++); });
    const withdrawFixture = fixtures.find(f => f.kind === 'withdraw');
    const sdkArtifacts = { wasmUrl: '/artifacts/withdraw/wasm', zkeyUrl: '/artifacts/withdraw/zkey',
      sha256: { wasm: withdrawFixture.wasm.sha256, zkey: withdrawFixture.zkey.sha256 }, label: withdrawFixture.label };
    sdkJourney = await p.evaluate(artifacts => window.runSdkJourneyProof(artifacts), sdkArtifacts);
    assert.deepEqual(Object.keys(sdkJourney).sort(), ['expected', 'precommitment', 'proof', 'root', 'seed']);
    assert.equal(typeof sdkJourney.seed, 'string');
    assert.equal(sdkJourney.expected[2], '21');
    assert.equal(sdkJourney.expected[3], sdkJourney.root);
    await verifyBrowserProofAcceptance({ ...withdrawFixture, expectedSignals: sdkJourney.expected }, sdkJourney.proof);
    for (let i = 0; i < 100 && sdkClosed !== 1; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(sdkWorkers, 1, 'Rejected SDK preflights must not create workers');
    assert.equal(sdkClosed, 1);
    assert.equal(await p.evaluate(() => localStorage.getItem('sdk-journey-canary')), 'source');
    assert.deepEqual(requests.slice(sdkBefore).sort(), ['/artifacts/withdraw/wasm', '/artifacts/withdraw/zkey']);
    assert.deepEqual(violations, []);
  } finally { await sdkSource.close(); }
  const sdkTarget = await recoveryContext();
  try {
    const p = await recoveryPage(sdkTarget);
    let unexpectedWorkers = 0;
    p.on('worker', () => unexpectedWorkers++);
    const { seed, precommitment, root, proof } = sdkJourney;
    const recovered = await p.evaluate(payload => window.restoreSdkJourney(payload), { seed, precommitment, root, verifiedSignals: proof.publicSignals });
    assert.deepEqual(recovered, { originalSpent: true, changeValue: '34', nextIndex: 2, staleSeedAccesses: 0 });
    assert.equal(unexpectedWorkers, 0);
    assert.deepEqual(requests.slice(sdkBefore).sort(), ['/artifacts/withdraw/wasm', '/artifacts/withdraw/zkey']);
    assert.deepEqual(violations, []);
  } finally { await sdkTarget.close(); }
  console.log('SDK journey: synthetic deposit sync, wrong seed/root and malformed sync rejected, actual Worker withdrawal independently verified, fresh encrypted seed restores spent original and exact change/index; stale note refused');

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
console.log(process.env.POOL_BROWSER_CHAIN_ONLY === '1'
  ? 'Local-only browser self-signing and contract execution cleanup completed; not production qualification.'
  : 'Local-only browser proofs, cancellation and recovered-note cases passed and cleanup completed; not production qualification.');
