#!/usr/bin/env node
// Speed measurements of a built lean site. Read-only: nothing is written except the JSON printed on stdout.
//
//   node e2e/experience/measure.mjs load <siteDir> [runs]     first load in Chromium on a slow phone profile
//   node e2e/experience/measure.mjs scan <siteDir> [logs]     throughput of the built scanner worker
//
// `load` serves the site gzip-compressed, cacheable for 10 minutes and with an ETag (as GitHub Pages does) and applies 1.6 Mbit/s down, 150 ms round trip and a 4x
// slower CPU through the DevTools protocol; every run starts with an empty cache. It reports medians.
// `scan` drives the real worker file with synthetic public announcements, a few of them addressed to the test key, and
// prints a digest of everything the worker answered, so two builds can be compared for identical results.
// Emulation on a shared machine: compare builds measured back to back, not absolute numbers.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';
import { deriveStealthPayment, encodeMetaAddress } from '@ghostpay/core-crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png' };
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = (n) => Math.round(n * 10) / 10;

function serve(site) {
  const cache = new Map();
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    const file = resolve(site, `.${normalize(path.endsWith('/') ? `${path}index.html` : path)}`);
    if (!file.startsWith(`${site}/`) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
    if (!cache.has(file)) cache.set(file, gzipSync(readFileSync(file)));
    const body = cache.get(file);
    const headers = { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'max-age=600', vary: 'Accept-Encoding', etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"` };
    if (req.headers['if-none-match'] === headers.etag) { res.writeHead(304, headers).end(); return; }
    res.writeHead(200, { ...headers, 'content-encoding': 'gzip', 'content-length': body.length });
    res.end(body);
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, origin: `http://localhost:${server.address().port}` })));
}

function launch() {
  const path = [process.env.GHOSTPAY_CHROMIUM, '/opt/pw-browsers/chromium'].find((p) => p !== undefined && existsSync(p));
  return chromium.launch({ ...(path === undefined ? {} : { executablePath: path }), args: ['--no-sandbox', '--enable-precise-memory-info'] });
}

async function measureLoad(origin, runs) {
  const browser = await launch();
  const samples = [];
  try {
    for (let i = 0; i < runs; i++) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 });
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      let bytes = 0;
      cdp.on('Network.loadingFinished', (e) => { bytes += e.encodedDataLength; });
      await page.addInitScript(() => {
        window.__m = { lcp: 0, cls: 0, long: 0 };
        new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__m.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
        new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__m.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
        new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__m.long += Math.max(0, e.duration - 50); }).observe({ type: 'longtask', buffered: true });
      });
      await page.goto(origin, { waitUntil: 'commit' });
      await page.getByRole('navigation').getByRole('button').first().waitFor();
      const ready = await page.evaluate(() => performance.now());
      await page.waitForLoadState('networkidle');
      const m = await page.evaluate(() => ({ ...window.__m, fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0 }));
      samples.push({ ready, bytes, ...m });
      await context.close();
    }
  } finally { await browser.close(); }
  const pick = (k) => round(median(samples.map((s) => s[k])));
  return { runs, usableMs: pick('ready'), firstPaintMs: pick('fcp'), largestPaintMs: pick('lcp'), blockingMs: pick('long'), layoutShift: Math.round(median(samples.map((s) => s.cls)) * 1000) / 1000, transferredKB: round(median(samples.map((s) => s.bytes)) / 1024) };
}

const hex = (b) => Buffer.from(b).toString('hex');
/** Deterministic key bytes, so every build is measured on the same announcements. */
const keyBytes = (label) => new Uint8Array(createHash('sha256').update(`ghostpay-measure:${label}`).digest());

function announcements(count) {
  const pub = (label) => secp256k1.getPublicKey(keyBytes(label), true);
  const mine = encodeMetaAddress({ spendingPublicKey: pub('spend'), viewingPublicKey: pub('view') });
  const other = encodeMetaAddress({ spendingPublicKey: pub('other-spend'), viewingPublicKey: pub('other-view') });
  const logs = [];
  for (let i = 0; i < count; i++) {
    const p = deriveStealthPayment(i % 997 === 0 ? mine : other, { getRandomValues: (b) => { b.set(keyBytes(`eph-${i}`)); return b; } });
    logs.push({ id: String(i), stealthAddress: p.stealthAddress, ephemeralPublicKey: `0x${hex(p.ephemeralPublicKey)}`, metadata: `0x${hex(p.viewTag)}${'00'.repeat(56)}` });
  }
  return { logs, spendHex: hex(pub('spend')) };
}

async function measureScan(origin, site, count) {
  const { logs, spendHex } = announcements(count);
  const worker = readdirSync(join(site, 'assets')).find((n) => /^scanner\.worker-.*\.js$/.test(n));
  if (worker === undefined) throw new Error('scanner worker not found');
  const browser = await launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(origin);
    const result = await page.evaluate(async ({ url, all, viewHex, spend }) => {
      const w = new Worker(url, { type: 'module' });
      const answers = [];
      const next = (type) => new Promise((ok, no) => {
        w.onerror = () => { no(new Error('worker failed')); };
        w.onmessage = (e) => { if (e.data.type === 'error') no(new Error(e.data.code)); else if (e.data.type === type) ok(e.data); };
      });
      w.postMessage({ type: 'start', viewingKey: Uint8Array.from(viewHex.match(/../g), (h) => parseInt(h, 16)), spendingPublicKey: spend });
      await next('ready');
      const started = performance.now();
      for (let i = 0, id = 1; i < all.length; i += 1000, id++) {
        w.postMessage({ type: 'batch', batchId: id, logs: all.slice(i, i + 1000).map((l) => ({ ...l, schemeId: 1n })) });
        const m = await next('matches');
        answers.push([m.batchId, m.scanned, m.matches]);
      }
      const ms = performance.now() - started;
      w.postMessage({ type: 'end' });
      return { ms, answers };
    }, { url: `${origin}/assets/${worker}`, all: logs, viewHex: hex(keyBytes('view')), spend: spendHex });
    const matches = result.answers.reduce((n, a) => n + a[2].length, 0);
    return { announcements: count, matches, seconds: round(result.ms / 1000), perSecond: Math.round(count / (result.ms / 1000)), resultDigest: createHash('sha256').update(JSON.stringify(result.answers)).digest('hex').slice(0, 16) };
  } finally { await browser.close(); }
}

const [mode, dir, amount] = process.argv.slice(2);
if ((mode !== 'load' && mode !== 'scan') || dir === undefined) { console.error('usage: measure.mjs load|scan <siteDir> [count]'); process.exit(2); }
const site = resolve(dir);
const { server, origin } = await serve(site);
try {
  console.log(JSON.stringify(mode === 'load' ? await measureLoad(origin, Number(amount ?? 5)) : await measureScan(origin, site, Number(amount ?? 6000)), null, 2));
} finally { server.close(); }
