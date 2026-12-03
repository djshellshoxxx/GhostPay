// Browser leg of the TFHE compact-PKE + ZK proof benchmark. Chromium is driven by the preinstalled Playwright
// (no download, chromium.launch() with no options). A node:http server on 127.0.0.1 serves the page, the @fhevm/sdk
// TFHE wasm module and the locally generated synthetic keys/CRS from the Node bench cache. No external URLs.
//
// Usage: node bench/tfhe-zkpok.browser.mjs --cache <dir with ck.bin/pk.bin/crs.bin> --out <evidence.json>
//        [--iters 3] [--no-node-verify]
// Run bench/tfhe-zkpok.bench.mjs with the same --cache first. If --out already exists it is extended with a
// "browser" section; otherwise the browser section is written on its own.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--'))
      acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
    return acc;
  }, []),
);
const CACHE = args.cache;
const OUT = args.out;
const ITERS = Number(args.iters ?? 3);
if (!CACHE) throw new Error('--cache is required');
const sdkPkg = require.resolve('@fhevm/sdk/package.json');
const tfheDir = path.join(path.dirname(sdkPkg), 'wasm', 'tfhe', 'v1.6.2');
const { chromium } = require('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));

const PAGE = `<!doctype html><meta charset="utf-8"><title>tfhe-zkpok bench</title><body><pre id="o">idle</pre>
<script type="module">
import * as t from '/wasm/tfhe.js';
const LIMIT = 1n << 30n;
const ms = () => performance.now();
const bytes = async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer());
function metadata(seed) { const b = new Uint8Array(72); for (let i = 0; i < 72; i++) b[i] = (seed * 131 + i * 7 + 1) & 0xff; b.fill(0, 40, 64); b[71] = 0x7a; return b; }
window.runBench = async (iters) => {
  const r = { crossOriginIsolated: self.crossOriginIsolated, sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined' };
  let s = ms();
  await t.initAsync({ module_or_path: fetch('/wasm/tfhe_bg.wasm') });
  r.wasm_init_ms = ms() - s;
  s = ms();
  const [pkB, crsB] = await Promise.all([bytes('/keys/pk.bin'), bytes('/keys/crs.bin')]);
  r.fetch_keys_ms = ms() - s;
  s = ms();
  const pk = t.TfheCompactPublicKey.safe_deserialize(pkB, LIMIT);
  const crs = t.CompactPkeCrs.safe_deserialize(crsB, LIMIT);
  r.deserialize_pk_crs_ms = ms() - s;
  r.pk_bytes = pkB.length; r.crs_bytes = crsB.length;
  const run = (seed) => {
    const b = t.CompactCiphertextList.builder(pk); b.push_u64(0x123456789abcn + BigInt(seed));
    const s0 = ms(); const l = b.build_with_proof_packed(crs, metadata(seed), t.ZkComputeLoad.Verify); const dt = ms() - s0; b.free();
    return { l, dt };
  };
  { const w = run(99); w.l.free(); }
  r.prove_ms = []; r.sizes = []; r.heap = [];
  for (let i = 0; i < iters; i++) {
    const { l, dt } = run(i);
    const ser = l.safe_serialize(LIMIT);
    r.prove_ms.push(dt); r.sizes.push(ser.length);
    r.heap.push(performance.memory ? performance.memory.usedJSHeapSize : null);
    if (i === iters - 1) { let bin = ''; for (const x of ser) bin += String.fromCharCode(x); r.lastProofB64 = btoa(bin); r.lastSeed = i; }
    l.free();
  }
  r.perf_memory = performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize, jsHeapSizeLimit: performance.memory.jsHeapSizeLimit } : null;
  const info = t.getWasmInfo(); r.wasm_memory = info && info.memory;
  return r;
};
document.getElementById('o').textContent = 'ready'; window.ready = true;
</script>`;

const mime = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
};
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const h = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  let file = null;
  if (u.pathname === '/') {
    res.writeHead(200, { ...h, 'Content-Type': 'text/html' });
    res.end(PAGE);
    return;
  }
  if (u.pathname.startsWith('/wasm/')) file = path.join(tfheDir, path.basename(u.pathname));
  else if (u.pathname === '/keys/pk.bin' || u.pathname === '/keys/crs.bin')
    file = path.join(CACHE, path.basename(u.pathname));
  if (!file || !fs.existsSync(file)) {
    res.writeHead(404, h);
    res.end('nf');
    return;
  }
  res.writeHead(200, { ...h, 'Content-Type': mime[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// Default: chromium.launch() with no options. If Playwright's expected browser revision is not installed in this
// container (no download is attempted), fall back to a preinstalled Chromium found under PLAYWRIGHT_BROWSERS_PATH
// or /opt/pw-browsers (root needs --no-sandbox) and record the fallback.
let launchMode = 'chromium.launch() with no options';
let browser;
try {
  browser = await chromium.launch();
} catch (e) {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  const dir = fs
    .readdirSync(root)
    .filter((d) => /^chromium-\d+$/.test(d))
    .sort()
    .pop();
  if (!dir) throw e;
  const exe = path.join(root, dir, 'chrome-linux64', 'chrome');
  launchMode = `fallback: chromium.launch({ executablePath: ${exe}, args: ['--no-sandbox'] }) because the Playwright-expected revision is not installed`;
  browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
}
const out = {
  label: '[MEAS local, this container, synthetic keys, not Zama production keys]',
  chromium: browser.version(),
  launchMode,
  serverHost: `127.0.0.1:${port} (node:http, loopback only)`,
  threadMode: 'single-threaded (main thread of the page; initThreadPool not called)',
};
try {
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(0);
  const external = [];
  page.on('request', (rq) => {
    if (!rq.url().startsWith(`http://127.0.0.1:${port}/`)) external.push(rq.url());
  });
  page.on('pageerror', (e) => {
    out.pageerror = String(e);
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction('window.ready === true');
  const r = await page.evaluate((n) => window.runBench(n), ITERS);
  const s = [...r.prove_ms].sort((a, b) => a - b);
  const med = s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  Object.assign(out, {
    iterations: ITERS,
    crossOriginIsolated: r.crossOriginIsolated,
    wasm_init_ms: Math.round(r.wasm_init_ms * 100) / 100,
    fetch_keys_ms: Math.round(r.fetch_keys_ms * 100) / 100,
    deserialize_pk_crs_ms: Math.round(r.deserialize_pk_crs_ms * 100) / 100,
    artifact_bytes: { compact_public_key: r.pk_bytes, crs: r.crs_bytes },
    proof_generation: {
      median_ms: Math.round(med * 100) / 100,
      p95_ms: Math.round(s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] * 100) / 100,
      samples_ms: r.prove_ms.map((x) => Math.round(x * 100) / 100),
    },
    proven_list_safe_serialized_bytes: [...new Set(r.sizes)],
    performance_memory: r.perf_memory,
    wasm_memory: r.wasm_memory,
    keys_source:
      'generated in Node (WASM), serialized, fetched by the page from loopback; CRS not generated in-browser',
    external_requests: external,
  });
  if (args['no-node-verify'] === undefined && r.lastProofB64) {
    // Verify the browser-produced proof in Node with the cached synthetic keys.
    const t = await import(pathToFileURL(path.join(tfheDir, 'tfhe.js')).href);
    t.initSync({ module: fs.readFileSync(path.join(tfheDir, 'tfhe_bg.wasm')) });
    const L = 1n << 30n;
    const ck = t.TfheClientKey.safe_deserialize(fs.readFileSync(path.join(CACHE, 'ck.bin')), L);
    const pk = t.TfheCompactPublicKey.safe_deserialize(fs.readFileSync(path.join(CACHE, 'pk.bin')), L);
    const crs = t.CompactPkeCrs.safe_deserialize(fs.readFileSync(path.join(CACHE, 'crs.bin')), L);
    t.set_server_key(t.TfheServerKey.new(ck));
    const seed = r.lastSeed;
    const md = new Uint8Array(72);
    for (let i = 0; i < 72; i++) md[i] = (seed * 131 + i * 7 + 1) & 0xff;
    md.fill(0, 40, 64);
    md[71] = 0x7a;
    const list = t.ProvenCompactCiphertextList.safe_deserialize(Buffer.from(r.lastProofB64, 'base64'), L);
    const s0 = performance.now();
    let ok = false,
      err = null;
    try {
      const ex = list.verify_and_expand(crs, pk, md);
      const ct = ex.get_uint64(0);
      ok = ct.decrypt(ck) === 0x123456789abcn + BigInt(seed);
    } catch (e) {
      err = String(e?.message ?? e).slice(0, 160);
    }
    out.browser_proof_verified_in_node = {
      accepted: ok,
      error: err,
      verify_ms: Math.round((performance.now() - s0) * 100) / 100,
      proofSha256: crypto.createHash('sha256').update(Buffer.from(r.lastProofB64, 'base64')).digest('hex'),
    };
  }
} finally {
  await browser.close();
  server.close();
}
let doc = {};
if (OUT && fs.existsSync(OUT)) doc = JSON.parse(fs.readFileSync(OUT, 'utf8'));
doc.browser = out;
if (OUT) fs.writeFileSync(OUT, JSON.stringify(doc, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
void here;
