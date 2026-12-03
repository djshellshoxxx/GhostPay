#!/usr/bin/env node
// P06 browser qualification: bundles browser/harness.ts with Vite, serves it from 127.0.0.1 with a self-only CSP and
// runs the key-role provider in Chromium with synthetic keys: view/invoice/receipt flows, handle non-serializability
// (A03), single-use and role refusals (A02), revocation/lock (A05), abort, and zero third-party egress (A07).
// Local only; no network beyond loopback. Usage: npm run test:browser -w @ghostpay/key-roles
// (GHOSTPAY_CHROMIUM=/path/to/chrome to override)
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'p06-browser-'));
const CSP = "default-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";

const candidates = [process.env.GHOSTPAY_CHROMIUM, '/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium'];
const executablePath = candidates.find((p) => typeof p === 'string' && existsSync(p));

let server;
let browser;
try {
  await build({
    configFile: false,
    root: here,
    logLevel: 'warn',
    build: {
      outDir: out,
      emptyOutDir: true,
      minify: false,
      target: 'es2022',
      lib: { entry: join(here, 'harness.ts'), formats: ['es'], fileName: () => 'harness.js' },
    },
  });
  const files = {
    '/': ['text/html', '<!doctype html><meta charset="utf-8"><title>P06</title><script type="module" src="/harness.js"></script>'],
    '/harness.js': ['text/javascript', readFileSync(join(out, 'harness.js'), 'utf8')],
  };
  server = createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    const f = files[req.url ?? ''];
    if (f === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': f[0], 'content-security-policy': CSP, 'cache-control': 'no-store' }).end(f[1]);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  const page = await (await browser.newContext()).newPage();
  const requests = [];
  const problems = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));

  await page.goto(`${origin}/`);
  await page.waitForFunction(() => globalThis.p06Ready === true);
  const r = await page.evaluate(() => globalThis.p06.run());

  const foreign = requests.filter((u) => !u.startsWith(`${origin}/`));
  const result = { browser: browser.version(), ...r, requests: requests.length, foreign, problems };
  console.log(JSON.stringify(result, null, 2));

  assert.deepEqual(r.view, { ok: true, matches: true, stealthAddressEqualsVector: true });
  assert.deepEqual(r.invoice, { signOk: true, verified: true });
  assert.deepEqual(r.receipt, { signOk: true, verified: true });
  assert.notEqual(r.a03.jsonStringify, 'NO_THROW', 'JSON.stringify(handle) must throw');
  assert.equal(r.a03.structuredClone, 'DataCloneError');
  assert.equal(r.a03.messagePort, 'DataCloneError');
  assert.equal(r.a03.historyReplaceState, 'DataCloneError');
  assert.equal(r.a03.indexedDbPut, 'DataCloneError');
  assert.equal(r.a03.spreadCode, 'HANDLE_UNKNOWN');
  assert.equal(r.a03.assignCode, 'HANDLE_UNKNOWN');
  assert.equal(r.a02.viewHandleSignInvoice, 'ROLE_MISMATCH');
  assert.equal(r.a02.spendFirstUse, 'OK');
  assert.equal(r.a02.spendSecondUse, 'HANDLE_CONSUMED');
  assert.equal(r.a05.useAfterRevokeAll, 'HANDLE_REVOKED');
  assert.ok(['KEY_UNAVAILABLE', 'EPOCH_MISMATCH'].includes(r.a05.acquireAfterLockStaleCtx));
  assert.ok(['KEY_UNAVAILABLE', 'EPOCH_MISMATCH'].includes(r.a05.acquireAfterLockFreshCtx));
  assert.equal(r.abort.code, 'ABORTED');
  assert.equal(r.abort.lyingProxyCode, 'INVALID_INPUT');
  assert.equal(r.abort.lyingProxyTraps, 0);
  assert.equal(r.abort.transparentProxyCode, 'INVALID_INPUT');
  assert.deepEqual(foreign, [], 'no request may leave the local origin');
  assert.deepEqual(problems, []);
  console.log('P06 browser qualification: PASS');
} finally {
  await browser?.close();
  server?.close();
  rmSync(out, { recursive: true, force: true });
}
