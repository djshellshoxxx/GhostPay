#!/usr/bin/env node
// Native-browser camera/decoder qualification for @ghostpay/qr-exchange (Lane C of GP-QR-OPTICAL-FINAL).
//
//   node packages/qr-exchange/qualification/native-browser.mjs [--engines chromium,firefox,webkit] [--lifecycle N]
//
// Serves the built dist/ (plus a static test page) from 127.0.0.1, drives it in desktop Chromium, Firefox and WebKit
// through Playwright, and writes a check x engine matrix (JSON + Markdown). Page requests to any non-local host are
// aborted and counted. A virtual/mock camera is NOT a physical camera: see docs/handoffs/GP-QR-OPTICAL-FINAL/
// PHYSICAL_DEVICE_CHECKLIST.md for everything this run cannot prove.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import * as os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  STATUS,
  buildY4m,
  classifyRequestUrl,
  contentType,
  findNodeModule,
  mapStaticPath,
  parseArgs,
  quantile,
  redactUrl,
  renderMatrixMarkdown,
  slope,
  summarize,
} from './native-browser/lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, '..');
const ROOT = resolve(PKG, '../..');
const PAGE_DIR = join(HERE, 'native-browser');
const ALIAS_HOST = 'insecure.test';
const DEFAULT_OUT = join(ROOT, 'docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/browser');
const VENDOR_URL = '/dist/vendor/jsqr-1.4.0.mjs';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logLines = [];
const log = (...a) => { const line = `${new Date().toISOString().slice(11, 19)} ${a.join(' ')}`; logLines.push(line); console.log(line); };

function git(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

/** Resolves with the promise or rejects after ms (the pending work is abandoned; callers then close the context). */
function withTimeout(promise, ms, label) {
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms); });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------- local server
function startServer({ distDir, qrcodeDir, nobleDir }) {
  const mounts = [
    { prefix: '/dist/', dir: distDir },
    { prefix: '/node_modules/qrcode-generator/dist/', dir: qrcodeDir },
    { prefix: '/node_modules/@noble/hashes/', dir: nobleDir },
  ];
  const pageFiles = new Set(['index.html', 'harness.mjs']);
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const entry = { ctx: String(req.headers['x-qa-ctx'] ?? ''), method: req.method, path: url.pathname, host: String(req.headers.host ?? ''), status: 0, bytes: 0, sha256: undefined };
    requests.push(entry);
    const done = (status, body, type) => {
      entry.status = status;
      entry.bytes = body.length;
      res.writeHead(status, { 'Content-Type': type ?? 'text/plain; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(body);
    };
    if (req.method !== 'GET') return done(405, Buffer.from('method not allowed'));
    let file;
    if (url.pathname === '/' || url.pathname === '/index.html') file = join(PAGE_DIR, 'index.html');
    else if (url.pathname === '/harness.mjs') file = join(PAGE_DIR, 'harness.mjs');
    else file = mapStaticPath(url.pathname, mounts);
    if (file === null || file === undefined || (file.startsWith(PAGE_DIR) && !pageFiles.has(file.slice(PAGE_DIR.length + 1)))) return done(404, Buffer.from('not found'));
    const type = contentType(file);
    if (type === undefined || !existsSync(file) || !statSync(file).isFile()) return done(404, Buffer.from('not found'));
    const body = readFileSync(file);
    entry.sha256 = sha256(body);
    const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'none'";
    entry.status = 200;
    entry.bytes = body.length;
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': csp });
    res.end(body);
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => ok({ server, port: server.address().port, requests }));
  });
}

function localGet(port, path, headers) {
  return new Promise((ok, fail) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', fail);
  });
}

// ---------------------------------------------------------------- process-tree PSS (Linux)
/**
 * Sum over the browser process tree rooted at this Node process. Uses PSS (smaps_rollup) so shared pages are not
 * double counted; falls back to RSS from /proc/<pid>/stat when smaps_rollup is unreadable.
 * Returns { totalKiB, byProcess } (byProcess groups by Chromium --type, WebKit process name, Firefox content process)
 * or undefined off Linux. The driver process itself (Playwright server, a child of this process) is included
 * under "playwright-driver" so it is visible rather than hidden in the total.
 */
function sampleProcessTree() {
  if (process.platform !== 'linux') return undefined;
  try {
    const ppid = new Map();
    const rss = new Map();
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      let stat;
      try { stat = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      ppid.set(Number(name), Number(rest[1]));
      rss.set(Number(name), Number(rest[21]) * 4);
    }
    const kids = new Map();
    for (const [pid, pp] of ppid) { if (!kids.has(pp)) kids.set(pp, []); kids.get(pp).push(pid); }
    const pss = (pid) => {
      try { const m = /^Pss:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8')); return m === null ? undefined : Number(m[1]); } catch { return undefined; }
    };
    const label = (pid) => {
      let cmd = '';
      try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' '); } catch { return 'unknown'; }
      const type = /--type=([\w-]+)/.exec(cmd);
      if (type !== null) return `chromium:${type[1]}`;
      if (/-contentproc/.test(cmd)) return 'firefox:content';
      const exe = (cmd.split(' ')[0] ?? '').split('/').at(-1) || 'unknown';
      if (/^node/.test(exe)) return 'playwright-driver';
      return exe.slice(0, 40);
    };
    let total = 0;
    const byProcess = {};
    const stack = [...(kids.get(process.pid) ?? [])];
    while (stack.length) {
      const pid = stack.pop();
      const kib = pss(pid) ?? rss.get(pid) ?? 0;
      total += kib;
      const l = label(pid);
      byProcess[l] = (byProcess[l] ?? 0) + kib;
      stack.push(...(kids.get(pid) ?? []));
    }
    return { totalKiB: total, byProcess };
  } catch {
    return undefined;
  }
}
function sampleRssKiB() { return sampleProcessTree()?.totalKiB; }

// ---------------------------------------------------------------- check plan
const P = (id, req, title, extra = {}) => ({ id, req, title, profile: 'main', origin: 'secure', timeoutMs: 90_000, ...extra });
function buildPlan(opts) {
  const plan = [
    P('a1-detector-feature', 'a', 'BarcodeDetector presence and qr_code feature detection'),
    P('a2-native-decode', 'a', 'Native BarcodeDetector decodes video frame and image file'),
    P('b1-jsqr-decode', 'b', 'Vendored jsQR decodes locally generated QR images (L/M, v1-v19+, unicode, negatives)'),
    P('b2-default-reader-fallback', 'b', 'createDefaultReader without BarcodeDetector decodes real <video> frames'),
    P('b3-detector-throw-fallback', 'b', 'Injected throwing BarcodeDetector forces jsQR fallback within the scan'),
    P('b4a-detector-empty-keeps-native', 'b', 'Empty native detections keep the native reader (no jsQR load)', { expectServed: { exclude: [VENDOR_URL] } }),
    P('b4b-detector-unusable-uses-software', 'b', 'Detector without qr_code / throwing ctor / rejecting formats uses jsQR', { expectServed: { include: [VENDOR_URL] } }),
    P('c1-permission-denied', 'c', 'Camera permission denied -> CAMERA_DENIED (real engine denial)', { profile: 'denied' }),
    P('c2a-no-device', 'c', 'No capture device -> CAMERA_NOT_FOUND (real engine, no device)', { profile: 'nodevice' }),
    P('c2b-unknown-device-id', 'c', 'Unknown exact deviceId -> CAMERA_NOT_FOUND (real OverconstrainedError)'),
    P('c3-insecure-context', 'c', 'Non-secure origin -> CAMERA_INSECURE (real http://insecure.test origin)', { origin: 'insecure' }),
    P('c3b-loopback-secure', 'c', '127.0.0.1 is a secure context with mediaDevices'),
    P('c4-error-mapping-stub', 'c', 'Every getUserMedia error name maps to a content-free code (incl. camera-in-use)'),
    P('d1-startup-failures', 'd', 'Camera startup failure/abort paths: tracks stopped, srcObject cleared, constraints'),
    P('e1-camera-interruption', 'e', 'Camera interruption (all tracks ended): scanFromVideo ends, tracks stopped', { timeoutMs: 60_000 }),
    P('f1-track-cleanup', 'f', 'Live-track and srcObject cleanup after finish/abort/error/exception/replace/double stop'),
    P('g1-canvas-grabber-video', 'g', 'createCanvasGrabber on real <video>: 800 px cap, decode, canvas not attached'),
    P('h1a-png-decode', 'h', 'decodeQrImage on a real PNG File'),
    P('h1b-jpeg-decode', 'h', 'decodeQrImage on a real JPEG Blob'),
    P('h1c-webp-decode', 'h', 'decodeQrImage on a real WebP File'),
    P('h1d-gif-decode', 'h', 'decodeQrImage accepts a GIF (raster) and finds no code'),
    P('h1e-large-image-downscale', 'h', '10 MP PNG downscaled to 1600 px and decoded; small screenshot'),
    P('h1f-dense-v19-png', 'h', 'Dense version-19 chunk decoded from PNG'),
    P('h2a-reject-svg-and-nonimage', 'h', 'SVG / non-image / empty / null refused (BAD_INPUT)'),
    P('h2b-oversize-bytes', 'h', 'File over 10 MiB refused before decoding (TOO_LARGE)'),
    P('h2c-declared-pixel-bomb', 'h', 'Header-declared > 40 MP PNG/GIF/JPEG/WebP refused before decoding'),
    P('h2d-corrupt-image', 'h', 'Corrupt / truncated images fail closed (SCAN_FAILED)'),
    P('h2e-postdecode-bmp-bomb', 'h', '42 MP 1-bpp BMP (header not probed) refused after/instead of decode', { timeoutMs: 180_000 }),
    P('i1-cancel-scan-latency', 'i', 'AbortSignal during scanFromVideo: settle latency'),
    P('i2-cancel-decode-image', 'i', 'AbortSignal during decodeQrImage at 7 stages: ABORTED, bitmap closed, canvas emptied'),
    P('l1-resource-cleanup', 'l', 'No leaked timers/frames/reads after abort, finish and error'),
    { id: 'j1-lifecycle-loop', req: 'j', title: 'Repeated start -> scan -> stop lifecycle loop (leaks, heap/PSS trend)', special: 'lifecycle' },
    { id: 'k1a-real-freeze', req: 'k', title: 'Real Page Lifecycle freeze/resume during an active scan (CDP, Chromium only)', special: 'freeze' },
    { id: 'k1b-visibility-events-emulated', req: 'k', title: 'Synthetic visibilitychange/pagehide/pageshow during a scan', special: 'visibility' },
    { id: 'k1c-real-background-tab', req: 'k', title: 'Real hidden state via a second foreground page', special: 'background' },
    { id: 'n1-vendor-lazy-load', req: 'b', title: 'Vendored jsQR emitted in dist, served 200, loaded lazily, hash matches', special: 'vendor' },
  ];
  if (!opts.skipMultipart) {
    plan.push(
      P('o1a-multipart-16KiB-55-frames', 'x', '16 KiB / 55 frames shown at 4 fps on a virtual screen, scanned and reassembled', { timeoutMs: 300_000, multipart: { bytes: 16 * 1024, displayFps: 4, timeoutMs: 240_000 } }),
      P('o1c-multipart-16KiB-55-frames-2fps', 'x', '16 KiB / 55 frames shown at 2 fps on a virtual screen, scanned and reassembled', { timeoutMs: 300_000, multipart: { bytes: 16 * 1024, displayFps: 2, timeoutMs: 240_000 } }),
      P('o1b-multipart-32KiB-64-frames', 'x', '32 KiB / 64 frames shown at 4 fps on a virtual screen, scanned and reassembled', { timeoutMs: 360_000, multipart: { bytes: 32 * 1024, displayFps: 4, timeoutMs: 300_000 } }),
    );
  }
  plan.push({ id: 'm1-network-isolation', req: 'm', title: 'No external requests; positive control proves the guard aborts and counts', special: 'network' });
  return opts.only === undefined ? plan : plan.filter((c) => opts.only.some((o) => c.id.startsWith(o)) || c.id === 'm1-network-isolation');
}

// ---------------------------------------------------------------- engines
function chromiumExecutable(opts) {
  return [opts.chromiumExecutable, process.env.GHOSTPAY_CHROMIUM, '/opt/pw-browsers/chromium'].filter(Boolean).find((p) => existsSync(p));
}
function shellExecutable() {
  return [process.env.GHOSTPAY_CHROMIUM_SHELL, '/opt/pw-browsers/chromium_headless_shell'].filter(Boolean).find((p) => existsSync(p));
}

function launchOptions(engine, profile, { y4m, opts }) {
  if (engine === 'chromium' || engine === 'chromium-shell') {
    const base = ['--use-fake-device-for-media-stream'];
    const file = `--use-file-for-fake-video-capture=${y4m}`;
    const args = profile === 'main' ? [...base, '--use-fake-ui-for-media-stream', file]
      : profile === 'denied' ? [...base, file]
        : ['--use-fake-ui-for-media-stream'];
    const executablePath = engine === 'chromium' ? chromiumExecutable(opts) : shellExecutable();
    return { headless: true, args, ...(executablePath === undefined ? (engine === 'chromium' ? { channel: 'chromium' } : {}) : { executablePath }) };
  }
  if (engine === 'firefox') {
    const prefs = profile === 'main' ? { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true }
      : profile === 'denied' ? { 'media.navigator.streams.fake': true, 'permissions.default.camera': 2 }
        : { 'media.navigator.permission.disabled': true };
    return { headless: true, firefoxUserPrefs: prefs };
  }
  return { headless: true };
}

const CAMERA_SOURCE = {
  chromium: 'virtual: --use-fake-device-for-media-stream + --use-file-for-fake-video-capture (640x480 Y4M, QR frame); canvas.captureStream where noted',
  'chromium-shell': 'virtual: same flags on chrome-headless-shell; canvas.captureStream where noted',
  firefox: 'virtual: media.navigator.streams.fake (synthetic pattern, no QR); QR-bearing camera frames are canvas.captureStream SUBSTITUTE',
  webkit: 'virtual: Playwright WebKit mock capture device (camera permission granted per context; synthetic pattern, no QR); QR-bearing frames are canvas.captureStream SUBSTITUTE',
};

function detBytes(n) { return Uint8Array.from({ length: n }, (_, i) => (i * 131 + (i >> 8) * 17 + 7) & 255); }

// ---------------------------------------------------------------- main
async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`error: ${e.message}`); return 2; }
  if (opts.help) { console.log(opts.usage); return 0; }
  const out = resolve(opts.out ?? DEFAULT_OUT);

  if (!opts.skipBuild && opts.dist === undefined) {
    log('building @ghostpay/qr-exchange');
    const b = spawnSync('npm', ['run', 'build', '-w', '@ghostpay/qr-exchange'], { cwd: ROOT, stdio: 'inherit' });
    if (b.status !== 0) { console.error('error: build failed'); return 2; }
  }
  const distDir = resolve(opts.dist ?? join(PKG, 'dist'));
  const vendorDist = join(distDir, 'vendor/jsqr-1.4.0.mjs');
  if (!existsSync(join(distDir, 'camera.js')) || !existsSync(vendorDist)) { console.error('error: dist/ is missing camera.js or vendor/jsqr-1.4.0.mjs; build first'); return 2; }
  const qrcodePkg = findNodeModule('qrcode-generator', PKG);
  const qrcodeDir = qrcodePkg === undefined ? undefined : join(qrcodePkg, 'dist');
  const nobleDir = findNodeModule('@noble/hashes', PKG);
  if (qrcodeDir === undefined || nobleDir === undefined) { console.error('error: qrcode-generator or @noble/hashes not found in node_modules; run npm ci'); return 2; }

  // Node side uses the same built modules as the pages.
  const { qrMatrix } = await import(pathToFileURL(join(distDir, 'generate.js')).href);
  const { encodeMultipart } = await import(pathToFileURL(join(distDir, 'multipart.js')).href);
  const y4mText = encodeMultipart(detBytes(16 * 1024))[0];
  const tmp = mkdtempSync(join(tmpdir(), 'ghostpay-native-browser-'));
  const y4m = join(tmp, 'qr.y4m');
  const y4mBuf = buildY4m([qrMatrix(y4mText, 'M')]);
  writeFileSync(y4m, y4mBuf, { mode: 0o600 });

  const { server, port, requests } = await startServer({ distDir, qrcodeDir, nobleDir });
  const origins = { secure: `http://127.0.0.1:${port}`, insecure: `http://${ALIAS_HOST}:${port}` };
  const guard = { external: [], control: [], local: 0 };
  let ctxCounter = 0;

  const pw = await import('playwright-core');
  const pwVersion = JSON.parse(readFileSync(findNodeModule('playwright-core', PKG) + '/package.json', 'utf8')).version;
  const types = { chromium: pw.chromium, 'chromium-shell': pw.chromium, firefox: pw.firefox, webkit: pw.webkit };
  const plan = buildPlan(opts);
  const report = {
    schema: 'ghostpay.qr-exchange.native-browser.v1',
    generatedAt: new Date().toISOString(),
    date: new Date().toISOString().slice(0, 10),
    command: `node packages/qr-exchange/qualification/native-browser.mjs ${process.argv.slice(2).join(' ')}`.trim(),
    source: { sha: git(['rev-parse', 'HEAD']) ?? 'unknown', base: git(['merge-base', 'HEAD', 'origin/main']) ?? 'unknown' },
    node: process.version,
    dist: opts.dist === undefined ? 'packages/qr-exchange/dist (built by npm run build -w @ghostpay/qr-exchange)' : `OVERRIDE ${opts.dist}`,
    playwright: pwVersion,
    os: `${os.type()} ${os.release()} ${os.arch()} (${os.cpus().length} cpu, ${Math.round(os.totalmem() / 2 ** 20)} MiB)`,
    scope: 'desktop Linux headless engines; virtual/mock cameras; NOT iOS Safari, Android Chrome, Firefox Android, Samsung Internet or any physical camera',
    engineOrder: opts.engines,
    engines: {},
    checks: plan.map((c) => ({ id: c.id, req: c.req, title: c.title, engines: {} })),
    lifecycle: {},
    fixture: { y4mText: undefined, y4mSha256: sha256(y4mBuf), y4mBytes: y4mBuf.length, y4mTextChars: y4mText.length, y4mQrVersion: qrMatrix(y4mText, 'M').version },
    vendor: {},
    limitations: [
      'Desktop engines on a headless Linux VM. No iOS Safari (standalone/PWA), Android Chrome, Firefox Android or Samsung Internet; see PHYSICAL_DEVICE_CHECKLIST.md (all UNVERIFIED).',
      'Chromium camera = fake capture device playing a Y4M file; Firefox camera = built-in synthetic pattern; WebKit camera = Playwright mock device. None has autofocus, exposure, glare, motion blur, low light, real permission UI or real unplug.',
      'Where a check needs QR content in a camera frame and the engine device cannot show it, canvas.captureStream() replaces getUserMedia (labelled SUBSTITUTE). That proves decode/lifecycle logic on a real MediaStream/<video>, not a camera.',
      'Camera-in-use, unplug and OS-level revocation cannot be produced here: those paths use injected getUserMedia errors (stub) or hand-fired track events (emulated).',
      'Memory trend: Chromium uses CDP (forced GC + Runtime.getHeapUsage, flat-heap/DOM/listener criteria); every engine also gets post-GC browser-process-tree PSS (smaps_rollup) from /proc. The PSS criterion is the slope over the last 40 % of the run (<= 0.25 MiB/iteration), because browsers fill bounded caches during warm-up (see LANE_C_BROWSER.md: drawImage(<video>) ramps the Chromium renderer by about 0.19 MiB per call to a ceiling, with no @ghostpay code involved). Thresholds are coarse leak detectors, not a memory budget.',
      'Page-level network guard only: browser-internal traffic (updates, telemetry, safe-browsing) is not visible to page.route.',
    ],
  };
  report.fixture.y4mText = `${y4mText.slice(0, 24)}... (${y4mText.length} chars, GPQ1 chunk 0 of a deterministic 16 KiB payload)`;
  const srcVendor = join(PKG, 'src/vendor/jsqr-1.4.0.mjs');
  report.vendor = { distBytes: statSync(vendorDist).size, distSha256: sha256(readFileSync(vendorDist)), srcBytes: existsSync(srcVendor) ? statSync(srcVendor).size : undefined, srcSha256: existsSync(srcVendor) ? sha256(readFileSync(srcVendor)) : undefined };
  report.vendor.distEqualsSrcByteForByte = report.vendor.distSha256 === report.vendor.srcSha256;

  const setRes = (checkId, engine, res) => {
    const entry = report.checks.find((c) => c.id === checkId);
    entry.engines[engine] = res;
    log(`  ${engine.padEnd(14)} ${checkId.padEnd(38)} ${res.status.toUpperCase()}${res.fidelity && res.fidelity !== 'real' ? ` (${res.fidelity})` : ''}${res.failures?.length ? `  <- ${res.failures[0]}` : ''}`);
  };
  const unavailable = (notes) => ({ status: STATUS.UNAVAILABLE, notes, fidelity: 'real', failures: [], assertions: 0, data: {} });

  async function openContext(browser, engine, profile, kind, grant = true) {
    const ctxId = `c${++ctxCounter}`;
    let ctx;
    const want = profile === 'main' && engine === 'webkit' && grant ? { permissions: ['camera'] } : profile === 'main' && engine === 'chromium' && grant ? { permissions: ['camera'] } : {};
    try { ctx = await browser.newContext(want); } catch { ctx = await browser.newContext(); }
    await ctx.setExtraHTTPHeaders({ 'x-qa-ctx': ctxId });
    await ctx.route('**/*', async (route, request) => {
      const url = request.url();
      const cls = classifyRequestUrl(url, { port, aliasHosts: [ALIAS_HOST] });
      if (cls === 'non-network') return route.continue();
      if (cls === 'external') {
        (ctx.__control ? guard.control : guard.external).push({ ctx: ctxId, host: redactUrl(url) });
        return route.abort('blockedbyclient');
      }
      guard.local++;
      const u = new URL(url);
      if (u.hostname === ALIAS_HOST) {
        try {
          const r = await localGet(port, u.pathname + u.search, { 'x-qa-ctx': ctxId, host: `${ALIAS_HOST}:${port}` });
          const headers = {};
          for (const [k, v] of Object.entries(r.headers)) if (typeof v === 'string' && k !== 'transfer-encoding') headers[k] = v;
          return route.fulfill({ status: r.status, headers, body: r.body });
        } catch {
          return route.abort('connectionrefused');
        }
      }
      return route.continue();
    });
    const page = await ctx.newPage();
    const errors = [];
    const consoleErrors = [];
    let crashed = false;
    page.on('pageerror', (e) => errors.push(String(e.message ?? e).slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 160)); });
    page.on('crash', () => { crashed = true; });
    await page.goto(`${origins[kind]}/`, { waitUntil: 'load', timeout: 30_000 });
    try {
      await page.waitForFunction(() => window.QA?.ready === true, null, { timeout: 30_000 });
    } catch (e) {
      throw new Error(`test page did not become ready: ${e.message.split('\n')[0]}; page errors: ${[...errors, ...consoleErrors].slice(0, 3).join(' | ') || 'none'}; failed requests: ${requests.filter((r) => r.ctx === ctxId && r.status !== 200).map((r) => `${r.path}:${r.status}`).slice(0, 4).join(', ') || 'none'}`);
    }
    return { ctx, page, ctxId, errors, consoleErrors, isCrashed: () => crashed };
  }

  async function probeCamera(browser, engine) {
    const h = await openContext(browser, engine, 'main', 'secure');
    try {
      const env = await h.page.evaluate(() => window.QA.env());
      const cam = await withTimeout(h.page.evaluate(() => window.QA.cameraProbe()), 30_000, 'cameraProbe');
      return { env, cam };
    } finally { await h.ctx.close().catch(() => {}); }
  }

  async function runEngine(engine) {
    const info = { browserName: undefined, version: undefined, headless: true, cameraSource: CAMERA_SOURCE[engine], launch: {}, camera: 'none' };
    report.engines[engine] = info;
    const launched = new Map();
    const launch = async (profile) => {
      if (launched.has(profile)) return launched.get(profile);
      const lo = launchOptions(engine, profile, { y4m, opts });
      const p = types[engine].launch({ ...lo, timeout: 60_000 });
      launched.set(profile, p);
      return p;
    };
    let main;
    try {
      main = await launch('main');
    } catch (e) {
      info.unavailableReason = `launch failed: ${String(e.message).split('\n').filter((l) => l.trim() && !/^[╔║╚]/.test(l.trim())).slice(0, 4).join(' | ').slice(0, 600)}`;
      log(`${engine}: UNAVAILABLE (${info.unavailableReason})`);
      for (const c of plan) setRes(c.id, engine, unavailable(info.unavailableReason));
      return;
    }
    info.version = main.version();
    info.browserName = engine === 'chromium' ? 'Chromium (full build, new headless)' : engine === 'chromium-shell' ? 'Chromium headless shell' : engine === 'firefox' ? 'Firefox (Playwright build)' : 'WebKit (Playwright build, Linux)';
    info.executable = engine.startsWith('chromium') ? (launchOptions(engine, 'main', { y4m, opts }).executablePath ?? 'playwright-default') : 'playwright-registry';
    info.launch = { main: launchOptions(engine, 'main', { y4m: '<fixture.y4m>', opts }) };
    log(`${engine}: ${info.browserName} ${info.version}`);

    const probe = await probeCamera(main, engine).catch((e) => ({ env: undefined, cam: { ok: false, error: String(e.message).slice(0, 200) } }));
    info.env = probe.env;
    info.userAgent = probe.env?.userAgent;
    info.cameraProbe = probe.cam;
    info.camera = !probe.cam.ok ? 'none' : engine.startsWith('chromium') ? 'native-qr' : 'native-pattern';
    log(`${engine}: camera probe ${JSON.stringify(probe.cam)} -> ${info.camera}`);
    const lifeN = engine === 'chromium' ? opts.lifecycle : opts.lifecycleOther;
    const params = { engine, camera: info.camera, y4mText, lifeVariant: opts.lifecycleVariant };

    for (const c of plan) {
      const started = Date.now();
      let res;
      try {
        res = await runOne(c, engine, info, params, launch, lifeN);
      } catch (e) {
        res = { status: STATUS.FAIL, notes: `runner error: ${String(e.message).slice(0, 300)}`, fidelity: 'real', failures: [`runner error: ${String(e.message).slice(0, 300)}`], assertions: 0, data: {} };
      }
      res.durationMs = Date.now() - started;
      setRes(c.id, engine, res);
    }
    for (const p of launched.values()) await (await p.catch(() => undefined))?.close().catch(() => {});
  }

  async function runOne(c, engine, info, params, launch, lifeN) {
    if (c.special === 'network') return networkCheck(engine, await launch('main'));
    if (c.special === 'lifecycle') return lifecycleCheck(engine, info, params, await launch('main'), lifeN);
    if (c.special === 'freeze') return engine === 'chromium' || engine === 'chromium-shell' ? freezeCheck(engine, info, params, await launch('main')) : unavailable('Page Lifecycle freeze/resume is Chromium-only; Firefox and WebKit expose no automation hook to freeze a page.');
    if (c.special === 'visibility') return visibilityCheck(engine, info, params, await launch('main'));
    if (c.special === 'background') return backgroundCheck(engine, info, params, await launch('main'));
    if (c.special === 'vendor') return vendorCheck(engine, await launch('main'));
    if (c.profile === 'nodevice' && engine === 'webkit') return unavailable('Playwright WebKit always exposes mock capture devices once camera permission is granted and answers NotAllowedError otherwise; a "no camera present" state cannot be produced. Unknown-deviceId (c2b) covers CAMERA_NOT_FOUND for real.');
    if (c.profile === 'denied' && info.camera === 'none' && engine.startsWith('chromium')) return unavailable('Fake capture device unavailable in this Chromium build; denial path cannot be isolated from the no-device path.');
    const browser = await launch(c.profile);
    const h = await openContext(browser, engine, c.profile, c.origin, c.profile === 'main');
    try {
      if (c.origin === 'secure') await h.page.evaluate(() => window.QA.installGum());
      const p = { ...params, ...(c.multipart ?? {}) };
      const call = c.multipart ? h.page.evaluate((q) => window.QA.multipart(q), p) : h.page.evaluate(([id, q]) => window.QA.run(id, q), [c.id, p]);
      const res = await withTimeout(call, c.timeoutMs, c.id);
      const state = await h.page.evaluate(() => window.QA.state()).catch(() => ({ pageErrors: [] }));
      const pageErrors = [...h.errors, ...(state.pageErrors ?? [])];
      if (pageErrors.length > 0 && res.status === STATUS.PASS) { res.status = STATUS.FAIL; res.failures.push(`uncaught page error(s): ${pageErrors.slice(0, 3).join(' | ')}`); }
      if (h.isCrashed()) { res.status = STATUS.FAIL; res.failures.push('page crashed'); }
      res.pageErrors = pageErrors.length;
      res.consoleErrors = h.consoleErrors.length;
      if (c.expectServed) {
        const mine = requests.filter((r) => r.ctx === h.ctxId);
        for (const path of c.expectServed.include ?? []) {
          const hit = mine.find((r) => r.path === path && r.status === 200);
          res.assertions++;
          if (!hit) { res.status = STATUS.FAIL; res.failures.push(`server log: ${path} was not served (200) to this page`); }
        }
        for (const path of c.expectServed.exclude ?? []) {
          res.assertions++;
          if (mine.some((r) => r.path === path)) { res.status = STATUS.FAIL; res.failures.push(`server log: ${path} was requested but must stay unloaded`); }
        }
        res.served = mine.filter((r) => r.path.startsWith('/dist/')).map((r) => `${r.path}:${r.status}`);
      }
      return res;
    } finally {
      await h.ctx.close().catch(() => {});
    }
  }

  // ---- special checks
  async function vendorCheck(engine, browser) {
    const h = await openContext(browser, engine, 'main', 'secure');
    try {
      const before = requests.filter((r) => r.ctx === h.ctxId && r.path === VENDOR_URL).length;
      const decoded = await h.page.evaluate(async () => {
        const m = await import('/dist/readers.js');
        const dec = await m.loadJsQrDecoder();
        return typeof dec.decode === 'function';
      });
      const after = requests.filter((r) => r.ctx === h.ctxId && r.path === VENDOR_URL);
      const fails = [];
      if (before !== 0) fails.push('vendored jsQR was requested before any software decode (not lazy)');
      if (!decoded) fails.push('loadJsQrDecoder did not return a decoder');
      if (after.length !== 1 || after[0].status !== 200) fails.push(`expected exactly one 200 for ${VENDOR_URL}, got ${JSON.stringify(after.map((r) => r.status))}`);
      if (after[0] && after[0].sha256 !== report.vendor.distSha256) fails.push('served bytes differ from dist/vendor/jsqr-1.4.0.mjs');
      return { status: fails.length ? STATUS.FAIL : STATUS.PASS, notes: `dist/vendor/jsqr-1.4.0.mjs emitted (${report.vendor.distBytes} bytes, sha256 ${report.vendor.distSha256.slice(0, 16)}...), requested lazily after first software decode, served 200 with identical bytes. dist copy ${report.vendor.distEqualsSrcByteForByte ? 'is' : 'is NOT'} byte-identical to src/vendor (tsc re-emits the .mjs; provenance test covers src).`, fidelity: 'real', failures: fails, assertions: 5, data: { requestedBeforeDecode: before, served: after.map((r) => ({ status: r.status, bytes: r.bytes })) } };
    } finally { await h.ctx.close().catch(() => {}); }
  }

  async function networkCheck(engine, browser) {
    const h = await openContext(browser, engine, 'main', 'secure');
    try {
      // The qualification page carries a CSP (connect-src 'self') that would stop the control fetch before it reaches
      // the network; probe from an about:blank page in the same routed context so the route guard itself is exercised.
      const blank = await h.ctx.newPage();
      await blank.goto('about:blank');
      h.ctx.__control = true;
      const probeRes = await blank.evaluate(async () => { try { await fetch('http://external-control.invalid/ping', { mode: 'no-cors' }); return 'fetched'; } catch (e) { return `blocked:${e?.name}`; } });
      h.ctx.__control = false;
      await blank.close();
      const attempted = guard.control.length;
      const fails = [];
      if (probeRes === 'fetched') fails.push('positive control: deliberate external fetch was NOT blocked');
      if (attempted !== 1) fails.push(`positive control: expected exactly 1 counted blocked request, got ${attempted}`);
      if (guard.external.length !== 0) fails.push(`${guard.external.length} external request(s) attempted during checks: ${[...new Set(guard.external.map((e) => e.host))].join(', ')}`);
      return { status: fails.length ? STATUS.FAIL : STATUS.PASS, notes: `External requests during all checks so far: ${guard.external.length}. Positive control (fetch to http://external-control.invalid) was ${probeRes} and counted ${attempted} time(s) separately. Local requests served: ${guard.local}.`, fidelity: 'real', failures: fails, assertions: 3, data: { externalRequests: guard.external.length, control: probeRes } };
    } finally { await h.ctx.close().catch(() => {}); guard.control.length = 0; }
  }

  async function lifecycleCheck(engine, info, params, browser, n) {
    if (n === 0) return unavailable('Lifecycle loop disabled for this engine (--lifecycle 0 / --lifecycle-other 0); not run, not counted as pass.');
    const h = await openContext(browser, engine, 'main', 'secure');
    const samples = [];
    const iterMs = [];
    const failures = [];
    let cdp;
    let last;
    try {
      await h.page.evaluate(() => window.QA.installGum());
      if (engine.startsWith('chromium')) { try { cdp = await h.ctx.newCDPSession(h.page); await cdp.send('Performance.enable'); } catch { cdp = undefined; } }
      const sample = async (done) => {
        // Pre-GC reading shows what the browser holds while garbage is still pending; the reported figure (rssKiB) is
        // taken after a forced GC (Chromium) and a short settle, so it is the memory the page really retains.
        const s = { done, rssKiBPreGc: sampleRssKiB() };
        if (cdp) {
          try {
            await cdp.send('HeapProfiler.collectGarbage');
            s.heapUsed = (await cdp.send('Runtime.getHeapUsage')).usedSize;
            const m = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value]));
            s.nodes = m.Nodes; s.listeners = m.JSEventListeners; s.documents = m.Documents;
            await sleep(300);
          } catch (e) { s.cdpError = String(e.message).slice(0, 100); }
        }
        const tree = sampleProcessTree();
        s.rssKiB = tree?.totalKiB;
        if (tree !== undefined) s.pssMiBByProcess = Object.fromEntries(Object.entries(tree.byProcess).map(([k, v]) => [k, Math.round(v / 1024)]));
        samples.push(s);
      };
      const t0 = Date.now();
      const chunk = Math.min(50, n);
      await sample(0);
      let done = 0;
      while (done < n) {
        const take = Math.min(chunk, n - done);
        last = await withTimeout(h.page.evaluate(([q, k]) => window.QA.lifeChunk(q, k), [{ ...params }, take]), Math.max(120_000, take * 15_000), `lifecycle chunk @${done}`);
        iterMs.push(...last.iterMs);
        failures.push(...last.failures);
        done = last.done;
        await sample(done);
        if (done % 200 < take || done === n) log(`  ${engine} lifecycle ${done}/${n} (${((Date.now() - t0) / 1000).toFixed(0)} s) live=${last.liveTracks} fails=${last.failureCount}`);
        if (last.failureCount > 20) break;
      }
      const durationMs = Date.now() - t0;
      const fails = [];
      if (last.done !== n) fails.push(`only ${last.done} of ${n} iterations completed`);
      if (last.failureCount > 0) fails.push(`${last.failureCount} iteration failure(s), first: ${failures[0]}`);
      if (last.liveTracks !== 0) fails.push(`${last.liveTracks} live track(s) after loop`);
      if (last.videosInDom !== 0) fails.push(`${last.videosInDom} <video> element(s) left`);
      if (last.gumCalls !== last.done) fails.push(`getUserMedia calls ${last.gumCalls} != iterations ${last.done}`);
      const post = samples.slice(1);
      const first = post[0];
      const final = post.at(-1);
      let trend = cdp ? '' : 'no JS-heap API in this engine';
      let pssTail = NaN;
      if (cdp && first?.heapUsed !== undefined && final?.heapUsed !== undefined) {
        const growth = final.heapUsed - first.heapUsed;
        const sl = slope(post.map((s) => s.done), post.map((s) => s.heapUsed));
        trend = `JS heap after GC: ${(first.heapUsed / 2 ** 20).toFixed(1)} -> ${(final.heapUsed / 2 ** 20).toFixed(1)} MiB (slope ${(sl / 1024).toFixed(2)} KiB/iter); DOM nodes ${first.nodes} -> ${final.nodes}; listeners ${first.listeners} -> ${final.listeners}`;
        if (growth > 8 * 2 ** 20) fails.push(`JS heap grew ${(growth / 2 ** 20).toFixed(1)} MiB after GC (> 8 MiB)`);
        if (final.nodes - first.nodes > 20) fails.push(`DOM nodes grew by ${final.nodes - first.nodes} (> 20)`);
        if (final.listeners - first.listeners > 50) fails.push(`JS event listeners grew by ${final.listeners - first.listeners} (> 50)`);
      }
      if (first?.rssKiB !== undefined && final?.rssKiB !== undefined) {
        // Browser-side native memory (post-GC process-tree PSS). A browser ramps up while its caches fill, so total
        // growth since the start is reported but is not the criterion: the criterion is the slope over the last 40 %
        // of the run (at least the last 3 samples). A leak keeps growing; a bounded cache stops.
        const g = (final.rssKiB - first.rssKiB) / 1024;
        const tailFrom = 0.6 * last.done;
        let tail = post.filter((s) => s.done >= tailFrom);
        if (tail.length < 3) tail = post.slice(-3);
        pssTail = tail.length >= 3 ? slope(tail.map((s) => s.done), tail.map((s) => s.rssKiB / 1024)) : NaN;
        trend += `${trend ? '; ' : ''}browser process-tree PSS after GC ${(first.rssKiB / 1024).toFixed(0)} -> ${(final.rssKiB / 1024).toFixed(0)} MiB (${g >= 0 ? '+' : ''}${g.toFixed(0)} MiB since iteration ${first.done}); tail slope ${Number.isFinite(pssTail) ? pssTail.toFixed(3) : 'n/a'} MiB/iteration over iterations ${tail[0]?.done}-${tail.at(-1)?.done}`;
        if (Number.isFinite(pssTail) && pssTail > 0.25) fails.push(`browser process-tree PSS still growing at the end of the run: ${pssTail.toFixed(2)} MiB/iteration over iterations ${tail[0].done}-${tail.at(-1).done} (> 0.25); leak or warm-up not finished, run more cycles and compare --lifecycle-variant raw`);
      }
      report.lifecycle[engine] = {
        iterations: last.done, requested: n, durationMs,
        iterMs: { p50: quantile(iterMs, 0.5), p95: quantile(iterMs, 0.95), max: Math.max(...iterMs) },
        liveTracksAfter: last.liveTracks, failures: last.failureCount, firstFailures: failures.slice(0, 5),
        tracksCreated: last.tracksCreated, gumCalls: last.gumCalls, videosInDom: last.videosInDom,
        mode: info.camera === 'native-qr' ? 'real getUserMedia on the virtual camera; even iterations end on a decoded QR, odd ones by abort after 2 reads' : info.camera === 'native-pattern' ? 'real getUserMedia on the engine fake/mock device (pattern, no QR); every iteration ends by abort after 2 reads' : 'canvas.captureStream SUBSTITUTE; even iterations end on a decoded QR, odd by abort',
        pssTailSlopeMiBPerIteration: Number.isFinite(pssTail) ? +pssTail.toFixed(4) : null, variant: params.lifeVariant,
        trendSummary: trend, samples,
      };
      return {
        status: fails.length ? STATUS.FAIL : STATUS.PASS,
        notes: `${last.done} start->scan->stop cycles in ${(durationMs / 1000).toFixed(1)} s (p50 ${quantile(iterMs, 0.5).toFixed(0)} ms, p95 ${quantile(iterMs, 0.95).toFixed(0)} ms). Live tracks after loop ${last.liveTracks}; videos left ${last.videosInDom}; getUserMedia calls ${last.gumCalls}. ${trend}.`,
        fidelity: info.camera === 'none' ? 'SUBSTITUTE' : 'virtual-camera', failures: fails, assertions: 6, data: { iterations: last.done },
      };
    } finally { await h.ctx.close().catch(() => {}); }
  }

  async function freezeCheck(engine, info, params, browser) {
    const h = await openContext(browser, engine, 'main', 'secure');
    try {
      await h.page.evaluate(() => window.QA.installGum());
      const cdp = await h.ctx.newCDPSession(h.page);
      await h.page.evaluate((q) => window.QA.k1Begin(q), params);
      await sleep(800);
      const s0 = await h.page.evaluate(() => window.QA.k1Snapshot());
      await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
      await sleep(2500);
      await cdp.send('Page.setWebLifecycleState', { state: 'active' });
      await sleep(1200);
      const s1 = await h.page.evaluate(() => window.QA.k1Snapshot());
      const end = await h.page.evaluate(() => window.QA.k1End());
      const freezeEv = s1.events.find((e) => e.type === 'freeze');
      const resumeEv = s1.events.find((e) => e.type === 'resume');
      const data = { before: s0, after: s1, end, freezeEvent: freezeEv, resumeEvent: resumeEv };
      if (!freezeEv || !resumeEv) return { status: STATUS.UNAVAILABLE, notes: `Page.setWebLifecycleState was accepted but the page saw no freeze/resume events (events: ${JSON.stringify(s1.events.map((e) => e.type))}), so a real freeze was not observed; not counted as pass. Scan cleanup after end: live=${end.live}.`, fidelity: 'real', failures: [], assertions: 0, data };
      const readsDuring = s1.reads - s0.reads;
      const fails = [];
      if (end.live !== 0 || !end.srcObjectNull || !end.ok) fails.push(`cleanup after resume failed: ${JSON.stringify(end)}`);
      if (s1.live !== s0.live) data.liveTracksChangedAcrossFreeze = `${s0.live} -> ${s1.live}`;
      if (readsDuring <= 0) fails.push('no frame reads recorded across freeze/resume (scan loop did not run after resume or stalled)');
      return { status: fails.length ? STATUS.FAIL : STATUS.PASS, notes: `Real CDP Page Lifecycle freeze (${freezeEv.at}) and resume (${resumeEv.at}) events observed. Live tracks ${s0.live} before, ${s1.live} after resume; reads ${s0.reads} -> ${s1.reads}; abort after resume settled in ${end.settleMs} ms with ${end.live} live tracks.`, fidelity: 'virtual-camera', failures: fails, assertions: 3, data };
    } finally { await h.ctx.close().catch(() => {}); }
  }

  async function visibilityCheck(engine, info, params, browser) {
    const h = await openContext(browser, engine, 'main', 'secure');
    try {
      await h.page.evaluate(() => window.QA.installGum());
      await h.page.evaluate((q) => window.QA.k1Begin(q), params);
      await sleep(600);
      const em = await h.page.evaluate(() => window.QA.k1Emulate());
      const end = await h.page.evaluate(() => window.QA.k1End());
      const fails = [];
      if (em.readsAfterEmulatedShow <= 0) fails.push('scan produced no reads after synthetic pageshow/visible');
      if (end.live !== 0 || !end.srcObjectNull || !end.ok) fails.push(`cleanup failed: ${JSON.stringify(end)}`);
      return { status: fails.length ? STATUS.FAIL : STATUS.PASS, notes: `Events are SYNTHETIC (dispatched by the page; document.visibilityState overridden), not a real tab hide. The library has no visibility handling: ${em.readsWhileEmulatedHidden} read(s) happened while emulated-hidden, ${em.readsAfterEmulatedShow} after emulated-visible; callers (apps/web CameraImporter) own the stop-on-hidden policy. Abort afterwards settled in ${end.settleMs} ms with ${end.live} live tracks.`, fidelity: 'emulated+virtual-camera', failures: fails, assertions: 2, data: { em, end } };
    } finally { await h.ctx.close().catch(() => {}); }
  }

  async function backgroundCheck(engine, info, params, browser) {
    const h = await openContext(browser, engine, 'main', 'secure');
    let other;
    try {
      await h.page.evaluate(() => window.QA.installGum());
      await h.page.evaluate((q) => window.QA.k1Begin(q), params);
      await sleep(500);
      other = await h.ctx.newPage();
      await other.goto('about:blank');
      await other.bringToFront();
      await sleep(1500);
      const hidden = await h.page.evaluate(() => ({ vis: document.visibilityState, hidden: document.hidden }));
      const snap = await h.page.evaluate(() => window.QA.k1Snapshot());
      await h.page.bringToFront();
      await sleep(500);
      const end = await h.page.evaluate(() => window.QA.k1End());
      if (!hidden.hidden) return { status: STATUS.UNAVAILABLE, notes: `Opening and focusing a second page did not change document.visibilityState (stayed "${hidden.vis}"): this headless ${engine} never reports a real hidden tab, so real background suspension could not be observed. Cleanup after the scan: live=${end.live}.`, fidelity: 'virtual-camera', failures: [], assertions: 0, data: { hidden, snap, end } };
      const fails = [];
      if (end.live !== 0 || !end.srcObjectNull || !end.ok) fails.push(`cleanup failed: ${JSON.stringify(end)}`);
      return { status: fails.length ? STATUS.FAIL : STATUS.PASS, notes: `Real hidden state observed (visibilityState ${hidden.vis}); reads so far ${snap.reads}; live tracks while hidden ${snap.live}; abort afterwards settled in ${end.settleMs} ms with ${end.live} live tracks.`, fidelity: 'virtual-camera', failures: fails, assertions: 1, data: { hidden, snap, end } };
    } finally { await other?.close().catch(() => {}); await h.ctx.close().catch(() => {}); }
  }

  // ---- run
  let exitCode = 0;
  try {
    for (const engine of opts.engines) {
      log(`=== ${engine}`);
      try { await runEngine(engine); } catch (e) {
        report.engines[engine] ??= {};
        report.engines[engine].unavailableReason ??= `engine run aborted: ${String(e.message).slice(0, 300)}`;
        for (const c of plan) if (report.checks.find((x) => x.id === c.id).engines[engine] === undefined) setRes(c.id, engine, unavailable(report.engines[engine].unavailableReason));
      }
    }
    report.totals = summarize(report.checks, opts.engines);
    report.network = { externalRequests: guard.external.length, externalHosts: [...new Set(guard.external.map((e) => e.host))], localRequests: guard.local, controlAttempted: 0, controlBlocked: 0 };
    for (const c of report.checks) if (c.id === 'm1-network-isolation') for (const e of opts.engines) if (c.engines[e]?.status === STATUS.PASS) { report.network.controlAttempted++; report.network.controlBlocked++; }
    report.lifecycleTotal = Object.values(report.lifecycle).reduce((s, l) => s + l.iterations, 0);
    const perPath = {};
    for (const r of requests) { const k = `${r.method} ${r.path} ${r.status}`; perPath[k] = (perPath[k] ?? 0) + 1; }
    report.serverRequests = { total: requests.length, byPathStatus: perPath };
    const c = report.totals.overall;
    log(`DONE pass=${c.pass} fail=${c.fail} unavailable=${c.unavailable} not-applicable=${c['not-applicable']} external-requests=${guard.external.length} lifecycle-cycles=${report.lifecycleTotal}`);
    log(`writing ${join(out, 'browser-matrix.json')}, browser-matrix.md, run.log`);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'browser-matrix.json'), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(out, 'browser-matrix.md'), `${renderMatrixMarkdown(report)}\n`);
    writeFileSync(join(out, 'run.log'), `${logLines.join('\n')}\n`);
    exitCode = c.fail > 0 ? 1 : 0;
  } finally {
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
  return exitCode;
}

main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(2); });
