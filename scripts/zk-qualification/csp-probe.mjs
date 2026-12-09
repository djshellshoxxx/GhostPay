#!/usr/bin/env node
// GP-ZK-FINAL privacy-4 evidence: does browser proving's first step (WebAssembly compilation of the pinned witness
// generator) work under the app's real Content-Security-Policy?
//
// Serves one page and one worker from 127.0.0.1 under two policies and compiles the pinned commitment witness wasm
// in the page and in a worker:
//   app     - the exact Content-Security-Policy line of apps/web/public/_headers (script-src 'self')
//   harness - the policy the pinned browser-proof harness uses (script-src 'self' 'wasm-unsafe-eval')
// Chromium only (what this machine has). It does not touch the pinned harness. Output: evidence/csp-probe.json.
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const headers = readFileSync(join(root, 'apps/web/public/_headers'), 'utf8');
const appCsp = /^\s*Content-Security-Policy:\s*(.+)$/m.exec(headers)?.[1]?.trim();
if (appCsp === undefined) throw new Error('no Content-Security-Policy in apps/web/public/_headers');
const harnessCsp = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; base-uri 'none'";
const build = process.env.POOL_CIRCUITS_BUILD ?? join(root, 'packages/pool-circuits/build');
const wasm = readFileSync(join(build, 'commitment_js/commitment.wasm'));

const probe = `async function probe() {
  try { const r = await fetch('/w.wasm'); const m = await WebAssembly.compile(await r.arrayBuffer()); return { ok: true, imports: WebAssembly.Module.imports(m).length }; }
  catch (e) { return { ok: false, error: String(e && e.name) + ': ' + String(e && e.message).slice(0, 200) }; }
}`;
const files = {
  '/index.html': ['text/html', '<!doctype html><meta charset="utf-8"><title>csp</title><script type="module" src="/main.mjs"></script>'],
  '/main.mjs': ['text/javascript', `${probe}
window.result = (async () => {
  const main = await probe();
  const worker = await new Promise((res) => {
    try { const w = new Worker('/worker.mjs', { type: 'module' }); w.onmessage = (e) => res(e.data); w.onerror = (e) => res({ ok: false, error: 'worker error: ' + e.message }); }
    catch (e) { res({ ok: false, error: 'worker construct: ' + String(e) }); }
  });
  return { main, worker };
})();`],
  '/worker.mjs': ['text/javascript', `${probe}\nprobe().then((r) => postMessage(r));`],
  '/w.wasm': ['application/wasm', wasm],
};

async function run(name, csp) {
  const violations = [];
  const server = createServer((req, res) => {
    const f = files[req.url ?? ''];
    if (f === undefined) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': f[0], 'cache-control': 'no-store', 'content-security-policy': csp });
    res.end(f[1]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  // The repo pins a newer playwright than the preinstalled browser build; PW_CHROMIUM overrides the binary.
  const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
  try {
    const page = await browser.newPage();
    page.on('console', (m) => { if (/Content Security Policy|wasm-unsafe-eval/i.test(m.text())) violations.push(m.text().slice(0, 300)); });
    await page.goto(`${origin}/index.html`);
    const result = await page.evaluate(() => window.result);
    return { name, csp, browser: `chromium ${browser.version()}`, ...result, cspConsole: violations };
  } finally {
    await browser.close();
    server.close();
  }
}

const out = { started: new Date().toISOString(), runs: [await run('app', appCsp), await run('harness', harnessCsp)] };
const app = out.runs[0];
const harness = out.runs[1];
out.verdict = !app.main.ok && !app.worker.ok && harness.main.ok && harness.worker.ok
  ? 'CONFIRMED: app CSP blocks witness wasm compilation; harness CSP allows it'
  : 'UNEXPECTED: see runs';
const outDir = join(root, 'docs/qualification/gp-zk-final/evidence');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'csp-probe.json'), JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify({ verdict: out.verdict, app: { main: app.main, worker: app.worker }, harness: { main: harness.main, worker: harness.worker } }));
