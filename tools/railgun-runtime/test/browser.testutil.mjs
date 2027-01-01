// Shared set-up of the browser tests: one local chain, one build, a server for each header mode and real Chromium.
// Nothing here skips. A missing browser, anvil, fixture or circuit file makes the tests fail.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { chromium, firefox, webkit } from 'playwright';
import { Wallet } from 'ethers';
import { build } from '../build.mjs';
import { parseManifest, serializeManifest } from '../src/manifest.mjs';
import { startLocalStack } from '../serve/local-stack.mjs';
import { startServer } from '../serve/server.mjs';

export const HEADER_MODES = Object.freeze(['none', 'hosting']);
const REPO = join(import.meta.dirname, '..', '..', '..');
/** The adapter that will use this runtime, and the provider rules, from the built packages. */
export const RG = await import(join(REPO, 'packages/settlement-railgun/dist/index.js'));
export const SP = await import(join(REPO, 'packages/settlement-provider/dist/index.js'));

/** Counts requests that reach a foreign loopback origin. */
async function startTrap() {
  let hits = 0;
  const server = createServer((_req, res) => { hits += 1; res.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'text/javascript' }).end('export default 1'); });
  server.on('upgrade', (_req, socket) => { hits += 1; socket.destroy(); });
  server.on('connection', () => { hits += 1; });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return { url: `http://127.0.0.1:${server.address().port}`, hits: () => hits, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

/** Stands between the server and anvil. It lists the methods and can answer in place of the chain. */
async function startRpcTap(url) {
  const tap = { methods: [], answer: null };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const one = async (call) => {
      tap.methods.push(call.method);
      const own = await tap.answer?.(call);
      if (own !== undefined) return { jsonrpc: '2.0', id: call.id, ...own };
      return (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) })).json();
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return Object.assign(tap, { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) });
}

/** Everything a test file needs. Call `close` in `after`. */
export async function startAll() {
  const undo = [];
  const close = async () => { for (const f of undo.splice(0).reverse()) await f(); };
  try {
    const dir = mkdtempSync(join(tmpdir(), 'rg-browser-'));
    undo.push(() => rmSync(dir, { recursive: true, force: true }));
    const runtime = join(dir, 'runtime');
    const built = await build({ out: runtime });
    // The page gets the real header file of the web app, so the hosting mode is the one of a deployment.
    const web = join(dir, 'web');
    cpSync(join(import.meta.dirname, 'page'), web, { recursive: true });
    cpSync(join(REPO, 'apps/web/public/_headers'), join(web, '_headers'));
    const stack = await startLocalStack();
    undo.push(stack.close);
    const config = join(dir, 'railgun-local.json');
    writeFileSync(config, JSON.stringify(stack.config));
    const tap = await startRpcTap(stack.url);
    undo.push(tap.close);
    const servers = {};
    for (const headers of HEADER_MODES) {
      servers[headers] = await startServer({ web, runtime, rpc: tap.url, config, headers });
      undo.push(servers[headers].close);
    }
    const trap = await startTrap();
    undo.push(trap.close);
    // RG_BROWSER names another engine of Playwright (scripts/railgun/engines.mjs). RG_CHROMIUM is for Chromium only.
    const { RG_BROWSER = 'chromium', RG_CHROMIUM } = process.env;
    const engine = { chromium, firefox, webkit }[RG_BROWSER];
    if (engine === undefined) throw new Error(`RG_BROWSER=${RG_BROWSER}: use chromium, firefox or webkit`);
    const browser = await engine.launch(engine === chromium && RG_CHROMIUM ? { executablePath: RG_CHROMIUM } : {});
    undo.push(() => browser.close());
    return { stack, servers, tap, trap, browser, built, runtime, web, config, dir, close };
  } catch (e) {
    await close();
    throw e;
  }
}

const PROBES = 'rg-probe';
export const newKey = () => randomBytes(32).toString('hex');

/**
 * Puts test functions in front of the built worker, so that they run in its realm as code of the bundle would. The rest of the
 * file keeps its bytes, and the manifest names the new hash. `worker.evaluate` of Playwright is not used for this: it fails in
 * the runtime worker of Firefox 157, and its text ("Execution context was destroyed") stands for every protocol error, so the
 * reason is not known. The channel is opened before the guards take `BroadcastChannel` away.
 */
async function serveProbes(context, runtime, probes) {
  const code = `{
const probes = { ${Object.entries(probes).map(([name, f]) => `${JSON.stringify(name)}: ${f}`).join(',\n')} };
const channel = new BroadcastChannel(${JSON.stringify(PROBES)});
channel.onmessage = async ({ data: { ask, name, arg } }) => {
  if (ask === undefined) return;
  const answer = await probes[name](arg).then((value) => ({ value }), (e) => ({ error: String(e) }));
  channel.postMessage({ answer: ask, ...answer });
};
}
`;
  const manifest = parseManifest(readFileSync(join(runtime, 'manifest.json'), 'utf8'));
  const body = code + readFileSync(join(runtime, manifest.worker.file), 'utf8');
  const sha256 = createHash('sha256').update(body).digest('hex');
  const worker = { file: `worker.${sha256}.js`, sha256 };
  await context.route('**/railgun-runtime/manifest.json', (route) => route.fulfill({ contentType: 'application/json', body: serializeManifest({ ...manifest, worker }) }));
  await context.route(`**/railgun-runtime/${worker.file}`, (route) => route.fulfill({ contentType: 'text/javascript', body }));
}

/** One browser profile with the test page open. `probes`: functions that `probe(name, arg)` runs inside the worker. */
export async function openPage(env, mode = 'none', { beforeOpen = async () => {}, probes } = {}) {
  const context = await env.browser.newContext();
  const page = await context.newPage();
  const requests = [];
  const consoleText = [];
  let workers = 0;
  context.on('request', (r) => requests.push(r.url()));
  page.on('console', (m) => consoleText.push(m.text()));
  page.on('worker', () => { workers += 1; });
  const { url } = env.servers[mode];
  if (probes !== undefined) await serveProbes(context, env.runtime, probes);
  await beforeOpen({ page, context, url });
  await page.goto(`${url}/`);
  await page.waitForSelector('html[data-ready]', { state: 'attached' });
  const rg = (fn, ...args) => page.evaluate(([f, a]) => window.rg[f](...a), [fn, args]);
  const call = (name, op, args) => rg('call', name, op, args);
  /** Calls and returns the value. Fails the test on a refusal. */
  const ok = async (name, op, args) => {
    const r = await call(name, op, args);
    assert.equal(r.ok, true, `${op}: ${r.code}`);
    return r.value;
  };
  const bootArgs = (storeKey) => ({ chainId: 31337, proxy: env.stack.config.deployment.proxy, deploymentBlock: env.stack.config.deploymentBlock, rpcPath: '/rpc', storeKey: { $hex: storeKey } });
  const boot = async (name, storeKey) => {
    assert.equal(await rg('start', name), 'started');
    return ok(name, 'boot', bootArgs(storeKey));
  };
  /** Runs one of `probes` in the newest runtime of this page. */
  const probe = async (name, arg) => {
    const r = await page.evaluate(([channelName, question]) => new Promise((resolve, reject) => {
      const channel = new BroadcastChannel(channelName);
      const timer = setTimeout(() => reject(new Error(`no answer of the worker: ${question.name}`)), 20_000);
      channel.onmessage = ({ data }) => {
        if (data.answer !== question.ask) return;
        clearTimeout(timer);
        channel.close();
        resolve(data);
      };
      channel.postMessage(question);
    }), [PROBES, { ask: randomBytes(8).toString('hex'), name, arg }]);
    assert.equal(r.error, undefined, name);
    return r.value;
  };
  return { page, context, url, requests, consoleText, workers: () => workers, rg, call, ok, boot, bootArgs, probe, close: () => context.close() };
}

/** A funded throwaway account that signs in this process, as an external wallet would. */
export async function newPayer(env, tokens = 0n) {
  const payer = Wallet.createRandom().connect(env.stack.provider);
  await env.stack.anvil.rpc('anvil_setBalance', [payer.address, '0x8ac7230489e80000']);
  if (tokens > 0n) await (await env.stack.token.mint(payer.address, tokens)).wait();
  return payer;
}
/** Signs one transaction from the runtime and waits for its receipt. */
export async function sendTx(payer, tx) {
  const sent = await payer.sendTransaction({
    type: 2, chainId: tx.chainId, to: tx.to, data: tx.data, value: BigInt(tx.value), gasLimit: BigInt(tx.gasLimit),
    maxFeePerGas: BigInt(tx.maxFeePerGas), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
  });
  const receipt = await sent.wait();
  assert.equal(receipt.status, 1);
  return receipt;
}
const DECIMAL = ['value', 'gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas'];
/** A transaction or an output from the wire in the form of the adapter. */
export const fromWire = (x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, DECIMAL.includes(k) ? BigInt(v) : v]));
/** What the contract keeps from a deposit or a withdrawal: 25 basis points, rounded down. */
export const feeOf = (amount) => (amount * 25n) / 10_000n;
