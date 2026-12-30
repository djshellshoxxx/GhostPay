#!/usr/bin/env node
// Real-SDK browser measurement on a LOCAL anvil chain (31337) with headless Chromium (pre-installed Playwright).
//
//   node src/measure.mjs --out evidence/browser-perf.json [--skip-build] [--only baseline,throttle4,...]
//
// Steps: bundle the SDK (build.mjs), build + deploy the UNMODIFIED upstream RAILGUN contracts with the harness's own
// ../src/contracts.mjs, check the mirrored circuit artifacts (wallet SHA-256 table + vkey derived from zkey), set the
// verification key on-chain, serve dist/ on loopback, then drive Chromium through shield -> 01x02 transfer and
// measure. Nothing is broadcast to any public chain. Circuit artifacts are served to the page from a local mirror of
// the exact IPFS URLs the wallet requests (downloaded once with curl through the egress proxy); the wallet in the page
// still decompresses and SHA-256-checks them itself. Evidence holds no mnemonics, keys or encryption keys.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { cpus, totalmem } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliDecompressSync } from 'node:zlib';
import { Contract, JsonRpcProvider, getAddress } from 'ethers';
import { startAnvil } from '../../src/anvil.mjs';
import * as C from '../../src/contracts.mjs';
import * as A from '../../src/artifacts.mjs';
import { walletArtifactHashTable } from '../../src/engine.mjs';
import { BROWSER_ROOT, DIST, HARNESS_ROOT, build } from './build.mjs';

const require = createRequire(import.meta.url);
/**
 * Use the PRE-INSTALLED Playwright (global NODE_PATH, matched to the browsers in PLAYWRIGHT_BROWSERS_PATH), never a
 * copy that a workspace install may have placed in an ancestor node_modules. PLAYWRIGHT_MODULE overrides the path.
 */
const PLAYWRIGHT_PATH = process.env.PLAYWRIGHT_MODULE
  ?? require.resolve('playwright', { paths: (process.env.NODE_PATH ?? '').split(':').filter(Boolean) });
const { chromium } = require(PLAYWRIGHT_PATH);
const PLAYWRIGHT_VERSION = JSON.parse(readFileSync(join(dirname(PLAYWRIGHT_PATH), 'package.json'), 'utf8')).version;

const EXPECTED_PROXY = '0x610178dA211FEF7D417bC0e6FeD39F05609AD788'; // shared-models 8.2.3 Hardhat proxyContract
const IPFS_ROOT = 'QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU';
const MIRROR = join(BROWSER_ROOT, '.cache', 'mirror');
const BPS = 10_000n;
const AMOUNTS = { mint: 10_000_000n, shield: 1_000_000n, transfer: 250_000n, transfer2: 100_000n };
/** GhostPay production CSP (apps/web/index.html meta and public/_headers @506a24d7). */
const GHOSTPAY_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' https: wss:; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'self'";
const MOBILE = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true };

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const round = (v) => (typeof v === 'number' ? Math.round(v) : v);
const jsonSafe = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : typeof x === 'number' && !Number.isInteger(x) ? Math.round(x * 10) / 10 : x)));
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length === 0 ? null : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

// ---------------------------------------------------------------------------------------------------------------
// Process-tree RSS and CPU (all Chromium processes are descendants of this Node process).
const CLK_TCK = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) || 100;
function processTree(excludeComm = /anvil/) {
  const children = new Map();
  const info = new Map();
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, 'utf8');
      const comm = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(f[1]);
      const cpuTicks = Number(f[11]) + Number(f[12]);
      const rssKb = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${d}/status`, 'utf8'))?.[1] ?? 0);
      info.set(Number(d), { comm, cpuTicks, rssKb });
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(d));
    } catch {
      // process exited
    }
  }
  const out = [];
  const walk = (pid) => {
    for (const c of children.get(pid) ?? []) {
      const i = info.get(c);
      if (i && !excludeComm.test(i.comm)) out.push({ pid: c, ...i });
      walk(c);
    }
  };
  walk(process.pid);
  return out.filter((p) => /chrom|headless|shell/i.test(p.comm));
}
const treeTotals = () => {
  const t = processTree();
  return { processes: t.length, rssBytes: t.reduce((a, p) => a + p.rssKb * 1024, 0), cpuMs: Math.round((t.reduce((a, p) => a + p.cpuTicks, 0) * 1000) / CLK_TCK) };
};

const STEP_TIMEOUT_MS = Number(process.env.STEP_TIMEOUT_MS ?? 240_000);
/** Resolve with `{ ok: false, error: { message: 'timeout ...' } }` if `p` does not settle in time (the page keeps running). */
function withTimeout(p, ms, what) {
  let timer;
  return Promise.race([
    p.catch((e) => ({ ok: false, error: { message: `driver: ${String(e?.message ?? e).slice(0, 500)}` } })),
    new Promise((r) => {
      timer = setTimeout(() => r({ ok: false, timedOut: true, error: { message: `timeout: ${what} did not finish within ${ms} ms` } }), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Sample CDP Performance.getMetrics (page main isolate) and process-tree RSS while `fn` runs (with a step timeout). */
async function sampled(cdp, fn, what = 'step') {
  const inner = fn;
  fn = () => withTimeout(Promise.resolve().then(inner), STEP_TIMEOUT_MS, what);
  let peakHeapUsed = 0;
  let peakHeapTotal = 0;
  let peakTreeRss = 0;
  let stop = false;
  const cpu0 = treeTotals().cpuMs;
  const loop = (async () => {
    while (!stop) {
      try {
        const { metrics } = await cdp.send('Performance.getMetrics');
        const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
        peakHeapUsed = Math.max(peakHeapUsed, m.JSHeapUsedSize ?? 0);
        peakHeapTotal = Math.max(peakHeapTotal, m.JSHeapTotalSize ?? 0);
      } catch {
        // page busy or closing
      }
      peakTreeRss = Math.max(peakTreeRss, treeTotals().rssBytes);
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  try {
    const value = await fn();
    return { value, cdp: { peakJSHeapUsedBytes: peakHeapUsed, peakJSHeapTotalBytes: peakHeapTotal }, chromiumTree: { peakRssBytes: peakTreeRss, cpuMs: treeTotals().cpuMs - cpu0 } };
  } finally {
    stop = true;
    await loop;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Loopback static server: /s/<scenario>/<file> serves dist/<file> with the scenario's CSP; /poi/* is the POI sentinel.
function cspFor(scenario, anvilUrl) {
  const anvil = new URL(anvilUrl).origin;
  if (scenario === 'ghostpay-csp') return GHOSTPAY_CSP.replace("connect-src 'self' https: wss:", `connect-src 'self' https: wss: ${anvil}`);
  if (scenario === 'ghostpay-csp-wasm') {
    return GHOSTPAY_CSP.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'").replace("connect-src 'self' https: wss:", `connect-src 'self' https: wss: ${anvil}`);
  }
  if (scenario === 'ghostpay-csp-wasm-blob') {
    return GHOSTPAY_CSP.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'").replace("connect-src 'self' https: wss:", `connect-src 'self' https: wss: ${anvil}`)
      .replace("worker-src 'self'", "worker-src 'self' blob:");
  }
  return null;
}
async function startServer(getAnvilUrl) {
  const poiRequests = [];
  const served = [];
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json' };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/poi/')) {
      poiRequests.push({ method: req.method, path: url.pathname });
      req.resume();
      res.writeHead(503, { 'access-control-allow-origin': '*' }).end();
      return;
    }
    const m = /^\/s\/([a-z0-9-]+)\/([A-Za-z0-9_.-]+)$/.exec(url.pathname);
    if (!m) return res.writeHead(404).end();
    const file = normalize(join(DIST, m[2]));
    if (!file.startsWith(DIST + '/') || !existsSync(file)) return res.writeHead(404).end();
    const body = readFileSync(file);
    const headers = { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    const csp = cspFor(m[1], getAnvilUrl());
    if (csp) headers['content-security-policy'] = csp;
    served.push({ scenario: m[1], file: m[2], bytes: body.length });
    res.writeHead(200, headers).end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { origin: `http://127.0.0.1:${server.address().port}`, poiRequests, served, close: () => new Promise((r) => server.close(r)) };
}

// ---------------------------------------------------------------------------------------------------------------
// Artifact mirror checks in Node, independent of the page: brotli-decompress, SHA-256 against the wallet's table,
// derive the vkey from the zkey (harness ../src/artifacts.mjs verifyShapeArtifacts).
async function checkMirror(shape) {
  const base = join(MIRROR, IPFS_ROOT);
  const zkeyBr = readFileSync(join(base, 'circuits', shape, 'zkey.br'));
  const wasmBr = readFileSync(join(base, 'prover', 'snarkjs', `${shape}.wasm.br`));
  const vkeyRaw = readFileSync(join(base, 'circuits', shape, 'vkey.json'));
  const store = join(BROWSER_ROOT, '.cache', 'node-verify');
  const dir = join(store, 'artifacts-v2.1', shape);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'zkey'), brotliDecompressSync(zkeyBr));
  writeFileSync(join(dir, 'wasm'), brotliDecompressSync(wasmBr));
  writeFileSync(join(dir, 'vkey.json'), vkeyRaw);
  const integrity = await A.verifyShapeArtifacts(store, shape);
  const { vkeyObject, ...pub } = integrity;
  return {
    shape,
    compressedBytes: { zkeyBr: zkeyBr.length, wasmBr: wasmBr.length, vkeyJson: vkeyRaw.length, total: zkeyBr.length + wasmBr.length + vkeyRaw.length },
    compressedSha256: { zkeyBr: sha256(zkeyBr), wasmBr: sha256(wasmBr), vkeyJson: sha256(vkeyRaw) },
    integrity: pub,
    ok: integrity.zkey.ok && integrity.wasm.ok && integrity.vkey.matchesKeyExportedFromZkey,
    vkeyObject,
  };
}

// ---------------------------------------------------------------------------------------------------------------
async function routeEgress(context, egress) {
  // Every https request is either the artifact host (served from the local mirror) or refused and recorded.
  await context.route(/^https:\/\//, async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'ipfs-lb.com' && url.pathname.startsWith(`/ipfs/${IPFS_ROOT}/`)) {
      const file = normalize(join(MIRROR, url.pathname.slice('/ipfs/'.length)));
      if (file.startsWith(MIRROR + '/') && existsSync(file)) {
        const body = readFileSync(file);
        egress.artifacts.push({ url: url.href, bytes: body.length });
        return route.fulfill({ status: 200, body, headers: { 'access-control-allow-origin': '*', 'content-type': file.endsWith('.json') ? 'application/json' : 'application/octet-stream' } });
      }
    }
    egress.refused.push(url.origin + url.pathname);
    return route.abort('blockedbyclient');
  });
  await context.route((u) => u.protocol === 'http:' && u.hostname !== '127.0.0.1', async (route) => {
    egress.refused.push(route.request().url());
    return route.abort('blockedbyclient');
  });
}

class Chain {
  constructor(provider, token, dep) {
    this.provider = provider;
    this.token = token;
    this.dep = dep;
  }
  async fund(addresses, mintTo = []) {
    const deployer = await this.provider.getSigner(C.HARDHAT_DEPLOYER);
    for (const a of addresses) await (await deployer.sendTransaction({ to: a, value: 10n ** 19n })).wait();
    const t = new Contract(this.token.address, this.token.abi, deployer);
    for (const [to, amount] of mintTo) await (await t.mint(to, amount)).wait();
  }
  async treasuryBalance() {
    return new Contract(this.token.address, this.token.abi, this.provider).balanceOf(this.dep.treasury);
  }
}

/**
 * One full page run: probe, SDK load, engine init, wallets, artifact fetch, shield, scan, transfer proofs (main and
 * worker), on-chain submission, rescan and balance checks. `opts.throttle` is the CDP CPU slowdown factor.
 */
async function pageRun({ browser, server, anvil, chain, scenario, label, throttle = 1, mobile = false, proofsMain = 2, proofsWorker = 2, proofsMainSingle = 0, submit = true }) {
  const egress = { artifacts: [], refused: [] };
  const context = await browser.newContext(mobile ? MOBILE : { viewport: { width: 1280, height: 800 } });
  await routeEgress(context, egress);
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const cspViolations = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 400));
    if (/Content Security Policy|Refused to/i.test(m.text())) cspViolations.push(m.text().slice(0, 400));
  });
  page.on('pageerror', (e) => pageErrors.push(String(e?.message ?? e).slice(0, 400)));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  const run = {
    label, scenario, cpuThrottlingRate: throttle,
    emulation: mobile ? { ...MOBILE, note: 'EMULATION ONLY: CDP CPU throttling + mobile viewport on a desktop Chromium. Not a physical mobile device. Emulation.setCPUThrottlingRate was sent to the page target only; the harness did not throttle worker targets (the prove worker and the snarkjs/ffjavascript thread pool). Worker-mode timings barely change with the rate, which suggests workers ran unthrottled [UNVERIFIED], so proof times under throttling are likely optimistic.' } : { viewport: { width: 1280, height: 800 } },
    steps: {},
  };
  const step = async (name, fn) => {
    console.error(`[${label}] ${name}`);
    const s = await sampled(cdp, fn, `${label}/${name}`);
    run.steps[name] = { ...jsonSafe(s.value), cdp: s.cdp, chromiumTree: s.chromiumTree };
    return s.value;
  };
  try {
    const tNav = Date.now();
    await page.goto(`${server.origin}/s/${scenario}/index.html`, { waitUntil: 'load' });
    run.navigationMs = Date.now() - tNav;
    run.runtimeProbe = await page.evaluate(() => globalThis.__runtimeProbe);
    const load = await step('sdkLoad', () => page.evaluate(async () => {
      const t0 = performance.now();
      try {
        await import('./rg-sdk.js');
        return { ok: true, ms: performance.now() - t0, sdkInfo: globalThis.__rg.sdkInfo() };
      } catch (e) {
        return { ok: false, ms: performance.now() - t0, error: String(e?.message ?? e).slice(0, 600) };
      }
    }));
    if (!load.ok) return run;
    const init = await step('engineInit', () => page.evaluate((o) => globalThis.__rg.init(o), { rpcUrl: anvil.url, poiUrl: `${server.origin}/poi/sentinel`, expectedProxy: chain.dep.proxy, runId: label }));
    if (!init.ok) return run;
    run.steps.walletCreate = [];
    for (const w of ['payer', 'payee']) {
      console.error(`[${label}] createWallet ${w}`);
      const r = await sampled(cdp, () => page.evaluate((l) => globalThis.__rg.createWallet(l), w), `${label}/createWallet`);
      run.steps.walletCreate.push({ wallet: w, ...jsonSafe(r.value), cdp: r.cdp });
      if (!r.value.ok) return run;
    }
    const payerEOA = await page.evaluate(() => globalThis.__rg.createEOA('payer'));
    const submitterEOA = await page.evaluate(() => globalThis.__rg.createEOA('submitter'));
    await chain.fund([payerEOA, submitterEOA], [[payerEOA, AMOUNTS.mint]]);
    const art = await step('artifactFetch01x02', () => page.evaluate(() => globalThis.__rg.fetchArtifacts(1, 2)));
    run.steps.artifactFetch01x02.bytesServedToPage = egress.artifacts.reduce((a, d) => a + d.bytes, 0);
    if (!art.ok) return run;
    const token = chain.token.address;
    const treasury0 = await chain.treasuryBalance();
    const sh = await step('shield', () => page.evaluate((o) => globalThis.__rg.shield(o), { eoa: 'payer', token, amount: AMOUNTS.shield.toString(), wallet: 'payer' }));
    if (!sh.ok) return run;
    const shieldFeeBps = BigInt(init.value.fees.shieldFeeV2);
    const shieldFee = (AMOUNTS.shield * shieldFeeBps) / BPS;
    run.checks = { shieldReceiptStatus: sh.value.status, treasuryFeeDelta: ((await chain.treasuryBalance()) - treasury0).toString(), expectedShieldFee: shieldFee.toString() };
    const sc1 = await step('scanAfterShield', () => page.evaluate(() => globalThis.__rg.scan(['payer', 'payee'])));
    if (!sc1.ok) return run;
    const expectPayer = (AMOUNTS.shield - shieldFee).toString();
    run.checks.payerAfterShield = await page.evaluate((o) => globalThis.__rg.balance(o), { wallet: 'payer', token, expect: expectPayer });
    run.checks.payerAfterShieldExpected = expectPayer;

    run.steps.proofs = [];
    const prove = async (mode, i) => {
      console.error(`[${label}] prove ${mode} #${i}`);
      const s = await sampled(cdp, () => page.evaluate((o) => globalThis.__rg.proveTransfer(o), { from: 'payer', to: 'payee', token, amount: AMOUNTS.transfer.toString(), mode }), `${label}/prove-${mode}`);
      const v = jsonSafe(s.value);
      run.steps.proofs.push({ mode, i, ...v, cdp: s.cdp, chromiumTree: s.chromiumTree });
      return v;
    };
    for (let i = 0; i < proofsWorker; i += 1) await prove('worker', i);
    for (let i = 0; i < proofsMain; i += 1) await prove('main', i);
    for (let i = 0; i < proofsMainSingle; i += 1) await prove('main-single', i);
    const lastOk = run.steps.proofs.at(-1)?.proof?.ok;
    if (submit && lastOk) {
      const sent = await step('transferSubmit', () => page.evaluate(() => globalThis.__rg.submitLast({ eoa: 'submitter' })));
      run.checks.transferReceiptStatus = sent.value?.status ?? null;
      run.checks.transferGasUsed = sent.value?.gasUsed ?? null;
      const sc2 = await step('scanAfterTransfer', () => page.evaluate(() => globalThis.__rg.scan(['payer', 'payee'])));
      if (sc2.ok) {
        run.checks.payeeAfterTransfer = await page.evaluate((o) => globalThis.__rg.balance(o), { wallet: 'payee', token, expect: AMOUNTS.transfer.toString() });
        run.checks.payeeAfterTransferExpected = AMOUNTS.transfer.toString();
        const change = (AMOUNTS.shield - shieldFee - AMOUNTS.transfer).toString();
        run.checks.payerChangeAfterTransfer = await page.evaluate((o) => globalThis.__rg.balance(o), { wallet: 'payer', token, expect: change });
        run.checks.payerChangeExpected = change;
      }
    }
    run.stats = await page.evaluate(() => globalThis.__rg.stats());
    run.sdkFlowOnChainVerified = Boolean(run.checks?.shieldReceiptStatus === 1 && run.checks?.transferReceiptStatus === 1
      && run.checks?.payeeAfterTransfer === run.checks?.payeeAfterTransferExpected && run.checks?.payerChangeAfterTransfer === run.checks?.payerChangeExpected
      && run.checks?.treasuryFeeDelta === run.checks?.expectedShieldFee);
    await page.evaluate(() => globalThis.__rg.shutdown()).catch(() => undefined);
    return run;
  } finally {
    run.egress = { artifactResponses: egress.artifacts, artifactBytesServed: egress.artifacts.reduce((a, d) => a + d.bytes, 0), refusedRequests: egress.refused };
    run.consoleErrors = consoleErrors.slice(0, 30);
    run.pageErrors = pageErrors.slice(0, 30);
    run.cspViolations = cspViolations.slice(0, 30);
    run.summary = summarize(run);
    await context.close();
  }
}

function summarize(run) {
  const p = run.steps.proofs ?? [];
  const pick = (mode) => p.filter((x) => x.mode === mode && x.proof?.ok);
  const s = (mode) => {
    const ok = pick(mode);
    if (ok.length === 0) return null;
    return {
      samples: ok.length,
      generateTransferProofMsMedian: round(median(ok.map((x) => x.proof.ms))),
      generateTransferProofMs: ok.map((x) => round(x.proof.ms)),
      snarkjsFullProveMsMedian: round(median(ok.map((x) => x.proof.fullProve?.ms ?? 0))),
      longTasksDuringProof: ok.map((x) => x.proof.longTasks),
      maxHeartbeatGapMs: ok.map((x) => round(x.proof.heartbeat?.maxGapMs)),
      peakJSHeapUsedBytes: Math.max(...ok.map((x) => x.cdp.peakJSHeapUsedBytes)),
      peakChromiumTreeRssBytes: Math.max(...ok.map((x) => x.chromiumTree.peakRssBytes)),
      chromiumTreeCpuMsMedian: round(median(ok.map((x) => x.chromiumTree.cpuMs))),
      gasEstimateMsMedian: round(median(ok.map((x) => x.estimate.ms))),
    };
  };
  return {
    sdkLoadMs: round(run.steps.sdkLoad?.ms),
    engineStartMs: round(run.steps.engineInit?.value?.engineStartMs),
    loadProviderMs: round(run.steps.engineInit?.value?.loadProviderMs),
    walletCreateMs: (run.steps.walletCreate ?? []).map((w) => round(w.ms)),
    artifactFetch01x02Ms: round(run.steps.artifactFetch01x02?.ms),
    artifactBytesServed: run.egress?.artifactBytesServed,
    shieldMs: round(run.steps.shield?.ms),
    scanAfterShieldMs: round(run.steps.scanAfterShield?.ms),
    scanAfterTransferMs: round(run.steps.scanAfterTransfer?.ms),
    proofMain: s('main'),
    proofWorker: s('worker'),
    proofMainSingleThread: s('main-single'),
    transferSubmitMs: round(run.steps.transferSubmit?.ms),
    sdkFlowOnChainVerified: run.sdkFlowOnChainVerified ?? false,
    failures: [
      ...Object.entries(run.steps).filter(([, v]) => v && !Array.isArray(v) && v.ok === false).map(([k, v]) => ({ step: k, error: v.error })),
      ...(run.steps.walletCreate ?? []).filter((w) => w.ok === false).map((w) => ({ step: `walletCreate/${w.wallet}`, error: w.error })),
      ...(run.steps.proofs ?? []).filter((p) => p.ok === false || p.proof?.ok === false || p.estimate?.ok === false)
        .map((p) => ({ step: `proof/${p.mode}#${String(p.i)}`, timedOut: p.timedOut === true, error: p.error ?? p.proof?.error ?? p.estimate?.error })),
    ],
  };
}

/** Does a launch flag actually remove WebAssembly? Checked in the page and in a dedicated worker, plus a compile attempt. */
async function wasmProbe(browser, server) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(`${server.origin}/s/none/index.html`, { waitUntil: 'load' });
    return await page.evaluate(async () => {
      let compile;
      try {
        await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
        compile = 'ok';
      } catch (e) {
        compile = String(e?.message ?? e).slice(0, 300);
      }
      const inWorker = await new Promise((res) => {
        const w = new Worker(URL.createObjectURL(new Blob(['postMessage(typeof WebAssembly)'], { type: 'text/javascript' })));
        w.onmessage = (e) => { res(e.data); w.terminate(); };
        w.onerror = (e) => res(`worker error: ${e.message}`);
        setTimeout(() => res('timeout'), 5000);
      });
      return { typeofWebAssemblyPage: typeof WebAssembly, typeofWebAssemblyWorker: inWorker, compileEmptyModule: compile, settlementProviderDetection: globalThis.__runtimeProbe };
    });
  } finally {
    await context.close();
  }
}

/**
 * WebAssembly unavailable in the JS engine. Two launch variants:
 * - `--js-flags=--noexpose_wasm` (the flag named in the brief): probe only, to record whether it has any effect.
 * - `--js-flags=--jitless`: V8 without runtime code generation, which also removes the WebAssembly global. Full flow,
 *   to record the exact failure mode and what settlement-provider runtime detection reports.
 * Neither is Tor Browser (Firefox-based; `javascript.options.wasm` / NoScript). It is an approximation only.
 */
async function wasmDisabledRun({ server, anvil, chain }) {
  const out = { variants: {} };
  for (const [id, args, full] of [['noexposeWasm', ['--js-flags=--noexpose_wasm'], false], ['jitless', ['--js-flags=--jitless'], true]]) {
    const browser = await chromium.launch({ args });
    const v = { launchArgs: args, browserVersion: browser.version() };
    try {
      v.probe = await withTimeout(wasmProbe(browser, server), STEP_TIMEOUT_MS, `${id}/probe`);
      v.flagRemovesWebAssembly = v.probe.typeofWebAssemblyPage === 'undefined';
      if (full) {
        const run = await pageRun({ browser, server, anvil, chain, scenario: 'nowasm', label: `wasm-disabled-${id}`, proofsMain: 1, proofsWorker: 1, submit: false });
        v.run = run;
        v.settlementProviderDetection = run.runtimeProbe;
      }
    } catch (e) {
      v.error = String(e?.message ?? e).slice(0, 600);
    } finally {
      await browser.close();
    }
    out.variants[id] = v;
  }
  out.summary = out.variants.jitless?.run?.summary;
  return out;
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: 'string', default: join(BROWSER_ROOT, 'evidence', 'browser-perf.json') }, 'skip-build': { type: 'boolean', default: false }, only: { type: 'string' } } });
  const only = values.only ? new Set(values.only.split(',')) : null;
  const want = (k) => !only || only.has(k);
  const t0 = Date.now();
  const evidence = {
    schema: 1,
    kind: 'railgun-sdk-browser-perf',
    generatedAt: new Date().toISOString(),
    scope: 'Local anvil chain 31337 only. Synthetic assets and keys. Headless Chromium via pre-installed Playwright. No public-chain writes.',
    notTested: {
      firefox: 'NOT TESTED', webkitSafari: 'NOT TESTED', torBrowser: 'NOT TESTED (no Tor Browser run; the WebAssembly-disabled Chromium run (--jitless) is only an approximation)',
      physicalMobile: 'NOT TESTED (mobile numbers below are CDP EMULATION ONLY)', chromiumHeaded: 'NOT TESTED (headless only)',
    },
    environment: { node: process.version, cpus: cpus().length, cpuModel: cpus()[0]?.model, totalMemBytes: totalmem(), playwright: PLAYWRIGHT_VERSION, playwrightPath: PLAYWRIGHT_PATH },
  };
  evidence.build = values['skip-build'] ? JSON.parse(readFileSync(join(DIST, 'build-report.json'), 'utf8')) : await build();
  let anvil;
  let server;
  let browser;
  let provider;
  try {
    evidence.upstream = C.upstreamSourceProvenance();
    const cacheDir = join(BROWSER_ROOT, '.cache');
    const contractsBuild = C.buildUpstreamContracts(cacheDir);
    evidence.contractsBuild = { compiler: contractsBuild.compiler, buildMs: contractsBuild.buildMs };
    anvil = await startAnvil();
    evidence.environment.anvil = anvil.version;
    provider = new JsonRpcProvider(anvil.url, 31337, { staticNetwork: true, cacheTimeout: -1 });
    const treasury = (await import('ethers')).Wallet.createRandom().address;
    const dep = await C.deployUpstream({ provider, build: contractsBuild, expectedProxy: EXPECTED_PROXY, treasury });
    evidence.deployment = { proxy: dep.proxy, implementation: dep.implementation, runtimeCodeHashes: dep.runtimeCodeHashes, fees: dep.fees, poseidonKnownAnswer: dep.poseidonKnownAnswer };
    // Circuit artifacts: integrity of the mirror (same checks as the Node harness), then the owner sets the vkey.
    const table = await walletArtifactHashTable();
    evidence.artifacts = {};
    for (const shape of ['01x02']) {
      const m = await checkMirror(shape);
      const { vkeyObject, ...pub } = m;
      evidence.artifacts[shape] = { ...pub, walletHashTable: table[shape] };
      if (!m.ok) throw new Error(`artifact mirror integrity failed for ${shape}`);
      const vk = await C.ensureVerificationKey({ provider, proxy: dep.proxy, abi: contractsBuild.out.RailgunSmartWallet.abi, nullifiers: 1, commitments: 2, vkey: vkeyObject, artifactsIPFSHash: C.upstreamArtifactsIPFSHash(1, 2) });
      evidence.artifacts[shape].onChainVkey = vk;
    }
    const token = await C.deployTestToken({ provider, mints: [] });
    evidence.token = { address: token.address, symbol: token.symbol, decimals: token.decimals };
    const chain = new Chain(provider, token, { ...dep, treasury });
    server = await startServer(() => anvil.url);
    browser = await chromium.launch();
    evidence.browser = { name: 'chromium (headless)', version: browser.version() };
    evidence.runs = {};
    if (want('baseline')) evidence.runs.baseline = await pageRun({ browser, server, anvil, chain, scenario: 'none', label: 'baseline', proofsMain: 3, proofsWorker: 3, proofsMainSingle: 3 });
    if (want('throttle4')) evidence.runs.throttle4Mobile = await pageRun({ browser, server, anvil, chain, scenario: 'none', label: 'throttle4-mobile', throttle: 4, mobile: true, proofsMain: 1, proofsWorker: 1 });
    if (want('throttle6')) evidence.runs.throttle6Mobile = await pageRun({ browser, server, anvil, chain, scenario: 'none', label: 'throttle6-mobile', throttle: 6, mobile: true, proofsMain: 1, proofsWorker: 1, proofsMainSingle: 1 });
    if (want('csp')) {
      evidence.runs.ghostpayCsp = await pageRun({ browser, server, anvil, chain, scenario: 'ghostpay-csp', label: 'ghostpay-csp', proofsMain: 1, proofsWorker: 0, submit: false });
      evidence.runs.ghostpayCspWasm = await pageRun({ browser, server, anvil, chain, scenario: 'ghostpay-csp-wasm', label: 'ghostpay-csp-wasm', proofsMain: 1, proofsWorker: 1, submit: false });
      evidence.runs.ghostpayCspWasmBlob = await pageRun({ browser, server, anvil, chain, scenario: 'ghostpay-csp-wasm-blob', label: 'ghostpay-csp-wasm-blob', proofsMain: 1, proofsWorker: 1, submit: false });
      evidence.cspScenarios = {
        'ghostpay-csp': cspFor('ghostpay-csp', anvil.url), 'ghostpay-csp-wasm': cspFor('ghostpay-csp-wasm', anvil.url), 'ghostpay-csp-wasm-blob': cspFor('ghostpay-csp-wasm-blob', anvil.url),
        note: "Each adds only the loopback anvil origin to connect-src; the GhostPay CSP has no 'wasm-unsafe-eval' and worker-src 'self' only.",
      };
    }
    await browser.close();
    browser = undefined;
    if (want('nowasm')) evidence.runs.wasmDisabled = await wasmDisabledRun({ server, anvil, chain });
    evidence.poiSentinelRequests = server.poiRequests;
    evidence.summary = Object.fromEntries(Object.entries(evidence.runs).map(([k, r]) => [k, r.summary ?? r.run?.summary]));
    evidence.result = evidence.runs.baseline?.sdkFlowOnChainVerified ? 'baseline flow shield -> 01x02 transfer verified on-chain in Chromium' : 'baseline flow NOT verified (see runs.baseline)';
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    if (server) await server.close();
    provider?.destroy();
    if (anvil) await anvil.stop();
    // snarkjs (Node, vkey export in checkMirror) keeps ffjavascript worker threads alive; stop them like ../src/engine.mjs shutdown().
    const curve = globalThis.curve_bn128;
    if (curve && typeof curve.terminate === 'function') await curve.terminate();
    evidence.totalMs = Date.now() - t0;
    mkdirSync(dirname(resolve(values.out)), { recursive: true });
    writeFileSync(resolve(values.out), `${JSON.stringify(jsonSafe(evidence), null, 2)}\n`);
    console.log(`wrote ${values.out} (${evidence.totalMs} ms) result=${evidence.result}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

export { HARNESS_ROOT, getAddress };
