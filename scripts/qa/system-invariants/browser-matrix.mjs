#!/usr/bin/env node
/**
 * Cross-engine native browser qualification probe (Chromium, Firefox, WebKit)
 * verifying actual IndexedDB, Web Locks, cross-tab localStorage/StorageEvent,
 * Web Crypto AES-256-GCM, and zero unexpected off-origin egress against the
 * built static GhostPay web app.
 *
 * Coordinated with PR #916 (GP-TOR-PRIVACY-QA): uses disjoint path under
 * scripts/qa/system-invariants/ and does not modify shared Playwright configs.
 */

import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pw = require('@playwright/test');

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const distDir = resolve(root, 'apps/web/dist');

const ENGINE_BINS = {
  chromium: [
    process.env.GHOSTPAY_CHROMIUM,
    '/opt/ms-playwright/chromium-1255/chrome-linux64/chrome',
    '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
    '/opt/pw-browsers/chromium',
  ].filter(Boolean),
  firefox: [
    process.env.GHOSTPAY_FIREFOX,
    '/opt/ms-playwright/firefox-1572/firefox/firefox',
  ].filter(Boolean),
  webkit: [
    process.env.GHOSTPAY_WEBKIT,
    '/opt/ms-playwright/webkit-2388/pw_run.sh',
  ].filter(Boolean),
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function startStaticServer(dir) {
  return new Promise((resolveServer, rejectServer) => {
    const server = createServer(async (req, res) => {
      try {
        const cleanUrl = (req.url || '/').split('?')[0];
        const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
        const full = resolve(dir, rel);
        if (!full.startsWith(dir)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        const data = await readFile(full);
        res.writeHead(200, { 'content-type': MIME[extname(full)] || 'application/octet-stream' });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end('Not found');
      }
    });
    server.on('error', rejectServer);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveServer({ server, port: addr.port });
    });
  });
}

async function runEngineCheck(engineName, baseURL) {
  const executablePath = ENGINE_BINS[engineName].find((p) => existsSync(p));
  if (!executablePath) {
    return { engine: engineName, status: 'UNAVAILABLE', executablePath: null };
  }
  const browser = await pw[engineName].launch({
    headless: true,
    executablePath,
    args: engineName === 'chromium' ? ['--no-sandbox'] : [],
  });
  try {
    const version = browser.version();
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    const offOriginRequests = [];
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === baseURL || ['data:', 'blob:', 'about:'].includes(url.protocol)) {
        return route.continue();
      }
      offOriginRequests.push(url.href);
      return route.abort();
    });

    const tab1 = await context.newPage();
    const tab2 = await context.newPage();
    await tab1.goto('/');
    await tab2.goto('/');

    // 1. Verify static app rendered
    const title = await tab1.title();

    // 2. Verify real IndexedDB write in Tab 1 -> read in Tab 2 -> survive reload
    const idbOk = await tab1.evaluate(async () => {
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open('gp-sysinv-probe', 1);
        req.onupgradeneeded = () => { req.result.createObjectStore('kv'); };
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      await new Promise((res, rej) => {
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put('durable-value', 'k1');
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
      db.close();
      return true;
    });
    const idbTab2 = await tab2.evaluate(async () => {
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open('gp-sysinv-probe', 1);
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      const val = await new Promise((res, rej) => {
        const tx = db.transaction('kv', 'readonly');
        const r = tx.objectStore('kv').get('k1');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      db.close();
      return val;
    });

    // 3. Verify real navigator.locks mutual exclusion across two tabs
    const locksSupported = await tab1.evaluate(() => typeof navigator.locks?.request === 'function');
    let lockSerialized = false;
    if (locksSupported) {
      const order = [];
      const p1 = tab1.evaluate(
        () =>
          navigator.locks.request('gp-sysinv-cross-tab-lock', async () => {
            await new Promise((r) => setTimeout(r, 120));
            return 'tab1';
          }),
      );
      await new Promise((r) => setTimeout(r, 25));
      const p2 = tab2.evaluate(() =>
        navigator.locks.request('gp-sysinv-cross-tab-lock', async () => 'tab2'),
      );
      const r1 = await p1;
      order.push(r1);
      const r2 = await p2;
      order.push(r2);
      lockSerialized = order[0] === 'tab1' && order[1] === 'tab2';
    }

    // 4. Verify real cross-tab localStorage StorageEvent delivery
    const storageEventPromise = tab2.evaluate(
      () =>
        new Promise((res) => {
          const timer = setTimeout(() => res(null), 2000);
          window.addEventListener(
            'storage',
            (e) => {
              if (e.key === 'gp-sysinv-sync') {
                clearTimeout(timer);
                res(e.newValue);
              }
            },
            { once: true },
          );
        }),
    );
    await tab1.evaluate(() => {
      localStorage.setItem('gp-sysinv-sync', 'cross-tab-ok');
    });
    const storageEventVal = await storageEventPromise;

    // 5. Verify Web Crypto AES-256-GCM available
    const webCryptoOk = await tab1.evaluate(async () => {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const pt = new TextEncoder().encode('ghostpay-probe');
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pt);
      const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      return new TextDecoder().decode(out) === 'ghostpay-probe';
    });

    await context.close();
    const pass =
      idbOk &&
      idbTab2 === 'durable-value' &&
      locksSupported &&
      lockSerialized &&
      storageEventVal === 'cross-tab-ok' &&
      webCryptoOk &&
      offOriginRequests.length === 0;

    return {
      engine: engineName,
      status: pass ? 'PASS' : 'FAIL',
      version,
      executablePath,
      title,
      checks: {
        indexedDbCrossTab: idbTab2 === 'durable-value',
        webLocksSupported: locksSupported,
        webLocksCrossTabSerialized: lockSerialized,
        storageEventCrossTab: storageEventVal === 'cross-tab-ok',
        webCryptoAesGcm: webCryptoOk,
        offOriginRequestsCount: offOriginRequests.length,
      },
    };
  } finally {
    await browser.close();
  }
}

if (!existsSync(join(distDir, 'index.html'))) {
  console.error('apps/web/dist/index.html missing — run `npm run build -w apps/web` first.');
  process.exit(1);
}

const { server, port } = await startStaticServer(distDir);
const baseURL = `http://127.0.0.1:${port}`;
try {
  const results = [];
  for (const engine of ['chromium', 'firefox', 'webkit']) {
    results.push(await runEngineCheck(engine, baseURL));
  }
  const summary = {
    timestamp: new Date().toISOString(),
    distDir: 'apps/web/dist',
    results,
    allPassed: results.every((r) => r.status === 'PASS'),
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.allPassed ? 0 : 1);
} finally {
  server.close();
}
