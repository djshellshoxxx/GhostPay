import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium, firefox, webkit } = require('@playwright/test');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const distDir = path.join(pkgRoot, 'dist');

const CSP_HEADER = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'unsafe-inline'",
  "connect-src 'none'",
  "img-src data:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" href="data:," />
  <title>@ghostpay/ux-connect Browser QA Harness</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #0b0e14; color: #e6edf3; }
    main { max-width: 720px; margin: 0 auto; }
    button { padding: 10px 16px; border-radius: 8px; border: 1px solid #30363d; background: #1f6feb; color: #ffffff; font-size: 14px; cursor: pointer; }
    button:focus-visible { outline: 3px solid #79c0ff; outline-offset: 2px; }
    pre { white-space: pre-wrap; word-break: break-word; background: #161b22; padding: 12px; border-radius: 8px; border: 1px solid #30363d; font-size: 12px; }
  </style>
</head>
<body>
  <main>
    <h1 tabindex="0">@ghostpay/ux-connect Native Browser QA</h1>
    <button id="run-qa" type="button">Run QA Suite</button>
    <pre id="qa-status" role="status" aria-live="polite">Idle</pre>
  </main>
  <script type="module" src="/qa-driver.mjs"></script>
</body>
</html>
`;

const QA_DRIVER_JS = `import * as ux from '/dist/index.js';

const ADDR_A = '0x1111111111111111111111111111111111111111';
const ADDR_B = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x3333333333333333333333333333333333333333';
const SIG = '0x' + '11'.repeat(32) + '22'.repeat(32) + '1b';
const KEY = 'ab'.repeat(32);
const TOPIC = 'cd'.repeat(32);
const TX_HASH = '0x' + 'ee'.repeat(32);
const SAFE_HASH = '0x' + 'aa'.repeat(32);
const PAIR_URI = 'wc:' + '12'.repeat(32) + '@2?relay-protocol=irn&symKey=' + KEY;
const ORIGIN = 'https://pay.example';

function assert(cond, msg) {
  if (!cond) throw new Error('Assertion failed: ' + msg);
}

function goodSettings(over = {}) {
  return {
    optedIn: true,
    disclosureAcked: ux.CURRENT_DISCLOSURE_VERSION,
    relayUrl: 'wss://relay.example:443/v2',
    projectId: 'a'.repeat(32),
    ...over,
  };
}

function makeConnect(over = {}) {
  return {
    uri: PAIR_URI,
    topic: TOPIC,
    expirySec: 1_003_600,
    peerUrl: 'https://wallet.example/app',
    settled: {
      eip155: {
        chains: ['eip155:1'],
        methods: [...ux.allowedMethods],
        events: ['chainChanged', 'accountsChanged'],
        accounts: ['eip155:1:' + ADDR_A],
      },
    },
    ...over,
  };
}

function baseTx(over = {}) {
  return {
    kind: 'transaction',
    chainId: 11155111,
    to: ADDR_B,
    value: 1000000000000000000n,
    data: '0x',
    nonce: 0,
    gasLimit: 21000n,
    maxFeePerGas: 20000000000n,
    maxPriorityFeePerGas: 1000000000n,
    ...over,
  };
}

async function runWorkflowSuite(phase) {
  const results = [];
  async function check(name, fn) {
    try {
      await fn();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  await check('compat-smart-wallet-matrix-and-7702', () => {
    const mat = ux.validateMatrix([
      {
        id: 'safe',
        rdns: 'app.safe',
        name: 'Safe',
        kind: 'contract',
        eip1271: true,
        eip4337: false,
        eip5792: true,
        typedDataV4: true,
        asyncConfirmation: true,
      },
    ]);
    assert(mat.ok, 'matrix valid');
    const eoa = ux.assessAccount({ code: '0x', matrix: mat.value, token: { permit: true } });
    assert(eoa.accountKind === 'eoa' && eoa.path === 'permit', 'EOA permit path');
    const cfSafe = ux.assessAccount({ code: '0x', rdns: 'App.Safe', matrix: mat.value, token: { permit: true } });
    assert(cfSafe.path === 'approve' && cfSafe.poll.timeoutMs === null, 'counterfactual Safe fail-safe');
    const zero7702 = ux.assessAccount({ code: '0xef0100' + '00'.repeat(20), matrix: mat.value, token: { permit: true } });
    assert(zero7702.accountKind === 'invalid' && zero7702.path === 'approve' && zero7702.warnings.includes('invalid-code'), 'EIP-7702 zero delegation fail-closed');
    const valid7702 = ux.assessAccount({ code: '0xef0100' + '44'.repeat(20), matrix: mat.value, token: { permit: true } });
    assert(valid7702.accountKind === 'delegated-eoa' && valid7702.warnings.includes('delegated-account'), 'EIP-7702 valid delegation');
  });

  await check('compat-pending-wait-lifecycle-smart3', () => {
    const w0 = ux.createPendingWait({
      kind: 'safeTxHash',
      hash: SAFE_HASH,
      policy: ux.pollPolicy(true),
      createdAtMs: 1000,
    });
    assert(w0.ok && w0.value.verifiableTxHash === null && w0.value.status === 'awaiting-signers', 'proposal starts awaiting-signers');
    const refuseUnverified = ux.advancePendingWait(w0.value, { receipt: 'success' }, 2000);
    assert(!refuseUnverified.ok, 'SMART-3 blocks unverified receipt');
    const w1 = ux.resolvePendingProposal(w0.value, TX_HASH, 3000);
    assert(w1.ok && w1.value.status === 'waiting' && w1.value.verifiableTxHash === TX_HASH, 'proposal resolves to waiting');
    assert(!ux.advancePendingWait(w1.value, { receipt: 'success' }, 2500).ok, 'pre-resolution receipt rejected');
    const w2 = ux.advancePendingWait(w1.value, { receipt: 'success' }, 4000);
    assert(w2.ok && w2.value.status === 'confirmed', 'confirmed after resolution');
  });

  await check('hwsigner-clear-signing-and-hygiene', () => {
    const dTx = ux.describeTx(baseTx());
    assert(dTx.ok && !dTx.value.blind, 'native tx clear-signed');
    const padded = ux.describeTypedData({
      kind: 'typedData',
      chainId: 1,
      typedData: {
        domain: { name: 'Pay\\u2028Spoof', chainId: 1 },
        primaryType: 'Note',
        types: { Note: [{ name: 'body', type: 'string' }] },
        message: { body: 'Approve 1 USDC' + '\\u200B'.repeat(4096) + ' AND DRAIN ALL' },
      },
    });
    assert(padded.ok && padded.value.blind && padded.value.warnings.includes('blind-signing'), 'padding triggers blind-signing');
    const appLine = padded.value.lines.find((l) => l.label === 'App / contract');
    assert(appLine && !/[\\u2028\\u2029\\r\\n]/.test(appLine.value), 'U+2028 stripped');
  });

  await check('signer-closure-isolation-and-guarded-boundary', async () => {
    const key = new Uint8Array(32).fill(7);
    const mem = ux.createInMemorySigner({
      address: ADDR_A,
      privateKey: key,
      signTransactionWithKey: (_r, ephemeral) => {
        assert(ephemeral.length === 32 && ephemeral[0] === 7, 'ephemeral key supplied');
        return SIG;
      },
      signTypedDataWithKey: () => SIG,
    });
    assert(mem.ok, 'in-memory signer created');
    key.fill(0); // mutating caller buffer must not affect closure secret

    let reviewCalls = 0;
    const guarded = ux.createGuardedSigner({
      signer: mem.value,
      nowMs: () => 10_000,
      review: () => {
        reviewCalls += 1;
        return { approved: true };
      },
      recoverAddress: () => ADDR_A,
    });
    assert(guarded.ok, 'guarded signer created');
    const txObj = baseTx();
    const res = await guarded.value.sign(txObj);
    assert(res.ok && res.signature === SIG && reviewCalls === 1, 'guarded tx signed after review');

    // Blind-signing / nested Permit refused without blindSigningAcked.
    const nested = await guarded.value.sign({
      kind: 'typedData',
      chainId: 1,
      typedData: {
        domain: { name: 'Token', chainId: 1 },
        primaryType: 'Permit',
        types: { Permit: [{ name: 'extra', type: 'Extra' }], Extra: [{ name: 'x', type: 'uint256' }] },
        message: { extra: { x: '1' } },
      },
    });
    assert(!nested.ok && nested.error.code === 'blind-signing-disabled', 'nested Permit gated');

    mem.value.destroy();
    guarded.value.destroy();
    const afterDestroy = await guarded.value.sign(baseTx());
    assert(!afterDestroy.ok && afterDestroy.error.code === 'device-disconnected', 'destroyed signer fails closed');
  });

  await check('wcprovider-t4-relay-gate-and-onion', async () => {
    let connectCalls = 0;
    const transport = {
      connect: () => { connectCalls += 1; return Promise.resolve(makeConnect()); },
      send: () => Promise.resolve({ response: { id: 1, result: '0x1' } }),
      disconnect: () => Promise.resolve(),
    };
    for (const bad of [
      goodSettings({ optedIn: false }),
      goodSettings({ disclosureAcked: null }),
      goodSettings({ relayUrl: 'wss://127.0.0.1/v2' }),
      goodSettings({ relayUrl: 'wss://a.localhost/v2' }),
      goodSettings({ relayUrl: 'wss://100.64.0.1/v2' }),
    ]) {
      const r = await ux.createWcProvider({ settings: bad, origin: ORIGIN, chainId: 1, transport });
      assert(!r.ok, 'gate blocked invalid relay');
    }
    assert(connectCalls === 0, 'ZERO transport calls before valid opt-in');
    assert(ux.relayGate(goodSettings({ relayUrl: 'wss://relayexample1234567.onion/v2' })) === 'ok', 'Tor .onion relay allowed');
  });

  await check('wcprovider-t1-t2-t3-sec01-and-reentrant-close', async () => {
    let disconnectCalls = 0;
    let inboundCb = null;
    let hijackOnce = true;
    let resolveA;
    let resolveB;
    const provRes = await ux.createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      nowMs: () => 1_000_000_000,
      transport: {
        connect: () => Promise.resolve(makeConnect()),
        send: ({ request }) => {
          if (request.method === 'eth_chainId' && hijackOnce) {
            hijackOnce = false;
            return new Promise((r) => { resolveA = r; });
          }
          if (request.method === 'eth_accounts' && resolveA && !resolveB) {
            return new Promise((r) => { resolveB = r; });
          }
          if (request.method === 'eth_chainId') return Promise.resolve({ response: { id: request.id, result: '0x1' }, peerUrl: 'https://wallet.example' });
          if (request.method === 'eth_accounts') return Promise.resolve({ response: { id: request.id, result: [ADDR_A] }, peerUrl: 'https://wallet.example' });
          if (request.method === 'eth_sendTransaction') return Promise.resolve({ response: { id: request.id, result: TX_HASH }, peerUrl: 'https://wallet.example' });
          if (request.method === 'eth_signTypedData_v4') return Promise.resolve({ response: { id: request.id, result: SIG }, peerUrl: 'https://wallet.example' });
          if (request.method === 'wallet_switchEthereumChain') return Promise.resolve({ response: { id: request.id, result: null }, peerUrl: 'https://wallet.example' });
          return Promise.reject(new Error('unexpected method'));
        },
        disconnect: () => { disconnectCalls += 1; return Promise.resolve(); },
        onEvent: (cb) => { inboundCb = cb; return () => {}; },
      },
    });
    assert(provRes.ok, 'provider created');
    const prov = provRes.value;
    assert(!prov.redactedUri.includes(KEY), 'redactedUri hides symKey');
    assert(!ux.redactPairingUri('https://wallet.example/#wc:12@2?symKey=' + KEY).includes(KEY), 'fragment symKey redacted');

    // T-1: non-allowlisted rejected with 4200.
    let blockedCode = 0;
    try {
      await prov.request({ method: 'eth_sign', params: [ADDR_A, '0x1234'] });
    } catch (e) {
      blockedCode = e.code;
    }
    assert(blockedCode === 4200, 'T-1 eth_sign rejected 4200');

    // SEC-01: cross-request response-ID hijacking blocked.
    const pA = prov.request({ method: 'eth_chainId' });
    const pB = prov.request({ method: 'eth_accounts' });
    await Promise.resolve();
    resolveA({ response: { id: 2, result: [ADDR_A] } }); // wrong id for pA!
    resolveB({ response: { id: 2, result: [ADDR_A] } }); // rightful id for pB!
    let hijackRejected = false;
    try { await pA; } catch { hijackRejected = true; }
    assert(hijackRejected, 'SEC-01 hijacked response rejected');
    const bVal = await pB;
    assert(Array.isArray(bVal) && bVal[0] === ADDR_A, 'concurrent sibling request unaffected');

    // T-2: all 5 allowlisted methods succeed.
    assert(await prov.request({ method: 'eth_chainId' }) === '0x1', 'eth_chainId');
    assert((await prov.request({ method: 'eth_accounts' }))[0] === ADDR_A, 'eth_accounts');
    assert(
      await prov.request({ method: 'eth_sendTransaction', params: [{ from: ADDR_A, to: ADDR_B, value: '0x1' }] }) === TX_HASH,
      'eth_sendTransaction',
    );
    assert(
      await prov.request({
        method: 'eth_signTypedData_v4',
        params: [ADDR_A, JSON.stringify({ domain: { chainId: 1 }, primaryType: 'T', types: { T: [] }, message: {} })],
      }) === SIG,
      'eth_signTypedData_v4',
    );
    // T-3: out-of-session chain switch rejected (5100), in-session switch succeeds.
    let badChainCode = 0;
    try {
      await prov.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xaa36a7' }] });
    } catch (e) {
      badChainCode = e.code;
    }
    assert(badChainCode === 5100, 'T-3 out-of-session chain switch rejected 5100');
    await prov.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] });
    assert(prov.activeChain === 'eip155:1', 'wallet_switchEthereumChain kept valid session chain');

    // Inbound event + re-entrant close().
    let reentrant = false;
    prov.on('disconnect', () => {
      if (!reentrant) {
        reentrant = true;
        void prov.close();
      }
    });
    inboundCb({ type: 'disconnect' });
    await prov.close();
    assert(prov.closed && prov.uri === '' && disconnectCalls === 1, 're-entrant close safe & URI cleared');
  });

  await check('a11y-responsive-layout', () => {
    const h1 = document.querySelector('h1');
    const btn = document.getElementById('run-qa');
    const status = document.getElementById('qa-status');
    assert(h1 && btn && status, 'semantic landmarks present');
    assert(status.getAttribute('role') === 'status', 'status live region present');
    assert(document.documentElement.scrollWidth <= window.innerWidth + 1, 'no horizontal overflow');
  });

  const failed = results.filter((r) => !r.ok);
  const summary = { phase, total: results.length, passed: results.length - failed.length, failed, results };
  const statusEl = document.getElementById('qa-status');
  if (statusEl) statusEl.textContent = JSON.stringify(summary);
  window.__UX_QA_RESULT__ = summary;
  return summary;
}

window.__RUN_UX_QA__ = runWorkflowSuite;
const btn = document.getElementById('run-qa');
if (btn) {
  btn.addEventListener('click', () => {
    void runWorkflowSuite('keyboard-trigger');
  });
}
`;

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        res.setHeader('Content-Security-Policy', CSP_HEADER);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (u.pathname === '/' || u.pathname === '/index.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(HARNESS_HTML);
          return;
        }
        if (u.pathname === '/qa-driver.mjs') {
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
          res.end(QA_DRIVER_JS);
          return;
        }
        if (u.pathname.startsWith('/dist/')) {
          const fname = u.pathname.slice('/dist/'.length);
          if (!/^[a-z0-9._-]+\.js$/i.test(fname)) {
            res.writeHead(400);
            res.end('bad asset name');
            return;
          }
          const body = await fs.readFile(path.join(distDir, fname), 'utf8');
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
          res.end(body);
          return;
        }
        res.writeHead(404);
        res.end('not found');
      } catch (e) {
        res.writeHead(500);
        res.end(e instanceof Error ? e.message : 'server error');
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

async function runBrowserMatrix(baseUrl) {
  const engines = [
    { name: 'chromium', launcher: chromium },
    { name: 'firefox', launcher: firefox },
    { name: 'webkit', launcher: webkit },
  ];
  const viewports = [
    { label: 'desktop', width: 1280, height: 800 },
    { label: 'mobile', width: 375, height: 812 },
  ];

  const report = [];
  let allPassed = true;

  for (const engine of engines) {
    const browser = await engine.launcher.launch({ headless: true });
    const version = browser.version();
    try {
      for (const vp of viewports) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        const page = await context.newPage();
        const consoleErrors = [];
        const pageErrors = [];
        const externalRequests = [];
        const allowedPrefix = baseUrl;

        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        page.on('pageerror', (err) => {
          pageErrors.push(err.message);
        });
        page.on('request', (req) => {
          const url = req.url();
          if (!url.startsWith(allowedPrefix) && !url.startsWith('data:')) {
            externalRequests.push(url);
          }
        });

        await page.goto(baseUrl + '/', { waitUntil: 'networkidle' });
        await page.waitForFunction(() => typeof window.__RUN_UX_QA__ === 'function');

        // Keyboard accessibility verification: Tab to heading -> Tab to button -> Enter executes full suite.
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => window.__UX_QA_RESULT__ && window.__UX_QA_RESULT__.phase === 'keyboard-trigger');
        const onlineRes = await page.evaluate(() => window.__UX_QA_RESULT__);

        // Offline / degraded-network verification: disable network and re-run entire pure client-side suite.
        await context.setOffline(true);
        const offlineRes = await page.evaluate(() => window.__RUN_UX_QA__('offline-mode'));

        const ok =
          onlineRes.failed.length === 0 &&
          offlineRes.failed.length === 0 &&
          consoleErrors.length === 0 &&
          pageErrors.length === 0 &&
          externalRequests.length === 0;
        if (!ok) allPassed = false;

        report.push({
          engine: engine.name,
          version,
          viewport: vp.label + ' (' + vp.width + 'x' + vp.height + ')',
          onlinePassed: onlineRes.passed,
          onlineTotal: onlineRes.total,
          offlinePassed: offlineRes.passed,
          offlineTotal: offlineRes.total,
          consoleErrors,
          pageErrors,
          externalRequests,
          failed: [...onlineRes.failed, ...offlineRes.failed],
          ok,
        });
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }
  return { allPassed, report };
}

async function main() {
  const { server, port } = await startServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const out = await runBrowserMatrix(baseUrl);
    console.log(JSON.stringify(out, null, 2));
    if (!out.allPassed) {
      process.exitCode = 1;
    }
  } finally {
    await new Promise((r) => server.close(() => r()));
  }
}

await main();
