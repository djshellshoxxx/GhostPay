import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import {
  SUPPORTED_BROWSERS,
  resolveBrowserLaunch,
} from './browser-path.mjs';
import {
  createLoopbackAssetServer,
  validateBrowserEvaluateOutput,
} from './tfhe-browser.mjs';
import { PINNED_WASM, QualificationError } from './tfhe-provenance.mjs';

test('resolveBrowserLaunch resolves explicit overrides and never substitutes Chromium for Tor or Firefox', () => {
  assert.deepEqual(SUPPORTED_BROWSERS, ['chromium', 'firefox', 'webkit', 'tor-browser']);

  const exists = (...set) => (p) => set.includes(p);

  const torMissing = resolveBrowserLaunch(
    'tor-browser',
    { P13_CHROMIUM: '/usr/bin/google-chrome' },
    { exists: exists('/usr/bin/google-chrome') },
  );
  assert.equal(torMissing.available, false);
  assert.equal(torMissing.executablePath, null);
  assert.match(torMissing.reason, /never substituted/i);

  const torReal = resolveBrowserLaunch(
    'tor-browser',
    { P13_TOR_BROWSER: '/opt/tor-browser/Browser/firefox' },
    { exists: exists('/opt/tor-browser/Browser/firefox') },
  );
  assert.equal(torReal.available, true);
  assert.equal(torReal.executablePath, '/opt/tor-browser/Browser/firefox');

  const ffOnlyChromePresent = resolveBrowserLaunch(
    'firefox',
    { P13_CHROMIUM: '/usr/bin/google-chrome' },
    { exists: exists('/usr/bin/google-chrome'), listDirs: () => [] },
  );
  assert.equal(ffOnlyChromePresent.executablePath, null);

  const ffExplicit = resolveBrowserLaunch(
    'firefox',
    { P13_FIREFOX: '/custom/firefox' },
    { exists: exists('/custom/firefox'), listDirs: () => [] },
  );
  assert.equal(ffExplicit.available, true);
  assert.equal(ffExplicit.executablePath, '/custom/firefox');

  assert.throws(() => resolveBrowserLaunch('safari'), /unsupported browser/i);
});

test('validateBrowserEvaluateOutput rejects missing WASM hash, tampered bytes, and oversized responses', () => {
  const validOut = {
    initMs: 42,
    encryptProveMs: 1200,
    bytes: [1, 2, 3, 4],
    crossOriginIsolated: false,
    ua: 'TestAgent/1.0',
    wasmSha256: PINNED_WASM.sha256,
    browserNegativeTruncatedRefused: true,
  };
  assert.doesNotThrow(() => validateBrowserEvaluateOutput(validOut));

  assert.throws(
    () => validateBrowserEvaluateOutput({ ...validOut, wasmSha256: '0'.repeat(64) }),
    (e) => e instanceof QualificationError && e.code === 'WASM_HASH_MISMATCH',
  );
  assert.throws(
    () => validateBrowserEvaluateOutput({ ...validOut, bytes: new Array(1024 * 1024 + 5).fill(1) }),
    (e) => e instanceof QualificationError && e.code === 'BROWSER_PAYLOAD_INVALID',
  );
  assert.throws(
    () => validateBrowserEvaluateOutput({ ...validOut, bytes: [256] }),
    (e) => e instanceof QualificationError && e.code === 'BROWSER_PAYLOAD_INVALID',
  );
  assert.throws(
    () => validateBrowserEvaluateOutput({ ...validOut, browserNegativeTruncatedRefused: false }),
    (e) => e instanceof QualificationError && e.code === 'BROWSER_PAYLOAD_INVALID',
  );
});

test('createLoopbackAssetServer enforces GET-only, strict Host header, CSP headers, and request cap', async (t) => {
  const srv = await createLoopbackAssetServer({
    files: {
      '/': [Buffer.from('<!doctype html><title>test</title>'), 'text/html'],
      '/tfhe.js': [Buffer.from('export const x = 1;'), 'text/javascript'],
    },
    maxRequests: 3,
  });
  t.after(() => srv.close());

  const okRes = await fetch(`${srv.origin}/`, { method: 'GET' });
  assert.equal(okRes.status, 200);
  assert.match(okRes.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');

  const postRes = await fetch(`${srv.origin}/`, { method: 'POST' });
  assert.equal(postRes.status, 405);

  const notFound = await fetch(`${srv.origin}/secret.txt`);
  assert.equal(notFound.status, 404);

  const capped = await fetch(`${srv.origin}/`);
  assert.equal(capped.status, 429);
});

test('createLoopbackAssetServer.close closes keep-alive sockets promptly without hanging 5s timeout', async () => {
  const srv = await createLoopbackAssetServer({
    files: { '/': [Buffer.from('ok'), 'text/html'] },
    maxRequests: 10,
  });
  const url = new URL(srv.origin);
  await new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: '/',
        method: 'GET',
        headers: { connection: 'keep-alive' },
      },
      (res) => {
        res.resume();
        res.on('end', resolveReq);
      },
    );
    req.on('error', rejectReq);
    req.end();
  });

  const closedPromptly = await Promise.race([
    srv.close().then(() => true),
    new Promise((resolveTimeout) => setTimeout(() => resolveTimeout(false), 1000)),
  ]);
  assert.equal(closedPromptly, true);
});

test('Wave B: refuses symlinked Chromium under P13_TOR_BROWSER, forged Host headers (403), query strings (404), and adds CORP/Referrer headers', async () => {
  const torSymlink = resolveBrowserLaunch(
    'tor-browser',
    { P13_TOR_BROWSER: '/tmp/harmless-tor-link' },
    {
      exists: (p) => p === '/tmp/harmless-tor-link',
      realpath: () => '/usr/bin/chromium',
    },
  );
  assert.equal(torSymlink.available, false);
  assert.equal(torSymlink.executablePath, null);
  assert.match(torSymlink.reason, /never substituted/i);

  const srv = await createLoopbackAssetServer({
    files: { '/': [Buffer.from('ok'), 'text/html'] },
    maxRequests: 10,
  });
  try {
    const url = new URL(srv.origin);
    const hostStatus = await new Promise((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        {
          hostname: url.hostname,
          port: Number(url.port),
          path: '/',
          method: 'GET',
          headers: { host: 'evil.example' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolveStatus(res.statusCode));
        },
      );
      req.on('error', rejectStatus);
      req.end();
    });
    assert.equal(hostStatus, 403);

    const qsRes = await fetch(`${srv.origin}/?cachebust=1`);
    assert.equal(qsRes.status, 404);

    const okRes = await fetch(`${srv.origin}/`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(okRes.headers.get('referrer-policy'), 'no-referrer');
  } finally {
    await srv.close();
  }
});
