// Multi-browser TFHE WASM qualification runner with strict loopback isolation,
// active route blocking, CSP enforcement, and bounded response verification.
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolveBrowserLaunch } from './browser-path.mjs';
import { sanitizeDiagnostic, sanitizeEgressOrigin } from './tfhe-diagnostics.mjs';
import {
  PINNED_TFHE_JS_ASSETS,
  PINNED_WASM,
  QualificationError,
  verifyPinnedTfheJsAssets,
  verifyPinnedWasmBytes,
} from './tfhe-provenance.mjs';

const MAX_BROWSER_PROOF_BYTES = 1024 * 1024;
const CSP_HEADER = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; object-src 'none'; base-uri 'none'";

export function validateBrowserEvaluateOutput(out, { maxProofBytes = MAX_BROWSER_PROOF_BYTES } = {}) {
  if (!out || typeof out !== 'object' || Array.isArray(out)) {
    throw new QualificationError('BROWSER_PAYLOAD_INVALID', 'browser evaluation did not return an object');
  }
  if (out.wasmSha256 !== PINNED_WASM.sha256) {
    throw new QualificationError('WASM_HASH_MISMATCH', `browser WASM digest mismatch: ${String(out.wasmSha256)}`);
  }
  if (typeof out.initMs !== 'number' || !Number.isFinite(out.initMs) || out.initMs < 0) {
    throw new QualificationError('BROWSER_PAYLOAD_INVALID', 'invalid browser initMs timing');
  }
  if (typeof out.encryptProveMs !== 'number' || !Number.isFinite(out.encryptProveMs) || out.encryptProveMs < 0) {
    throw new QualificationError('BROWSER_PAYLOAD_INVALID', 'invalid browser encryptProveMs timing');
  }
  if (!Array.isArray(out.bytes) || out.bytes.length === 0 || out.bytes.length > maxProofBytes) {
    throw new QualificationError(
      'BROWSER_PAYLOAD_INVALID',
      `browser proof payload size out of bounds: ${Array.isArray(out.bytes) ? out.bytes.length : 'non-array'}`,
    );
  }
  for (let i = 0; i < out.bytes.length; i += 1) {
    const b = out.bytes[i];
    if (!Number.isInteger(b) || b < 0 || b > 255) {
      throw new QualificationError('BROWSER_PAYLOAD_INVALID', `non-byte element in browser proof at index ${i}`);
    }
  }
  if (out.browserNegativeTruncatedRefused !== true) {
    throw new QualificationError('BROWSER_PAYLOAD_INVALID', 'in-browser negative truncated check did not refuse truncated proof');
  }
  if (typeof out.ua !== 'string' || typeof out.crossOriginIsolated !== 'boolean') {
    throw new QualificationError('BROWSER_PAYLOAD_INVALID', 'browser metadata fields missing or malformed');
  }
}

export async function createLoopbackAssetServer({ files, maxRequests = 128 }) {
  let requestCount = 0;
  const servedPaths = new Set();
  const server = createServer((req, res) => {
    requestCount += 1;
    if (requestCount > maxRequests) {
      res.writeHead(429, { 'cache-control': 'no-store' }).end();
      return;
    }
    const addr = server.address();
    const expectedHost = addr && typeof addr === 'object' ? `127.0.0.1:${addr.port}` : null;
    if (!expectedHost || req.headers.host !== expectedHost) {
      res.writeHead(403, { 'cache-control': 'no-store' }).end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { 'cache-control': 'no-store' }).end();
      return;
    }
    if (typeof req.url !== 'string' || req.url.includes('?')) {
      res.writeHead(404, { 'cache-control': 'no-store' }).end();
      return;
    }
    const urlPath = req.url;
    if (urlPath === '/favicon.ico') {
      res.writeHead(204, { 'cache-control': 'no-store' }).end();
      return;
    }
    const entry = Object.prototype.hasOwnProperty.call(files, urlPath) ? files[urlPath] : undefined;
    if (!entry) {
      res.writeHead(404, { 'cache-control': 'no-store' }).end();
      return;
    }
    servedPaths.add(urlPath);
    res
      .writeHead(200, {
        'content-type': entry[1],
        'content-security-policy': CSP_HEADER,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
        'referrer-policy': 'no-referrer',
      })
      .end(entry[0]);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });

  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    getServedPaths: () => [...servedPaths].sort(),
    close: () =>
      new Promise((resolveClose) => {
        server.close(() => resolveClose());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      }),
  };
}

export async function runBrowserQualification({
  browserName,
  tfheDir,
  wasmBytes,
  pkBytes,
  crsBytes,
  metaBytes,
  verifyDecrypt,
  value = 123456789n,
  env = process.env,
  repoRoot = '',
  timeoutMs = 120_000,
}) {
  const launchInfo = resolveBrowserLaunch(browserName, env);
  if (browserName === 'tor-browser' && !launchInfo.available) {
    return {
      requested: true,
      status: 'unqualified',
      browserVersion: null,
      userAgent: null,
      crossOriginIsolated: null,
      wasmVerified: false,
      wasmSha256: null,
      wasmFetchVerifyInitMs: null,
      encryptProveU64Ms: null,
      provenListBytes: null,
      nodeVerifiedAndDecrypted: false,
      nodeTamperedBrowserProofRefused: null,
      browserNegativeTruncatedRefused: null,
      jsHeapUsedMB: null,
      egressLoopbackOnly: true,
      egressBlockedCount: 0,
      egressOrigins: [],
      servedPaths: [],
      reason: launchInfo.reason,
    };
  }

  const require = createRequire(import.meta.url);
  const playwright = require('@playwright/test');
  const engine = playwright[launchInfo.playwrightEngine];
  if (!engine) {
    return {
      requested: true,
      status: 'unavailable',
      browserVersion: null,
      userAgent: null,
      crossOriginIsolated: null,
      wasmVerified: false,
      wasmSha256: null,
      wasmFetchVerifyInitMs: null,
      encryptProveU64Ms: null,
      provenListBytes: null,
      nodeVerifiedAndDecrypted: false,
      nodeTamperedBrowserProofRefused: null,
      browserNegativeTruncatedRefused: null,
      jsHeapUsedMB: null,
      egressLoopbackOnly: true,
      egressBlockedCount: 0,
      egressOrigins: [],
      servedPaths: [],
      reason: `Playwright engine ${launchInfo.playwrightEngine} unavailable`,
    };
  }

  // Fallback check: if no explicit override was found and Playwright's default binary is absent, report unavailable cleanly.
  if (!launchInfo.executablePath) {
    const defaultExec = typeof engine.executablePath === 'function' ? engine.executablePath() : null;
    if (!defaultExec || !existsSync(defaultExec)) {
      return {
        requested: true,
        status: 'unavailable',
        browserVersion: null,
        userAgent: null,
        crossOriginIsolated: null,
        wasmVerified: false,
        wasmSha256: null,
        wasmFetchVerifyInitMs: null,
        encryptProveU64Ms: null,
        provenListBytes: null,
        nodeVerifiedAndDecrypted: false,
        nodeTamperedBrowserProofRefused: null,
        browserNegativeTruncatedRefused: null,
        jsHeapUsedMB: null,
        egressLoopbackOnly: true,
        egressBlockedCount: 0,
        egressOrigins: [],
        servedPaths: [],
        reason: `Browser binary for ${browserName} is not installed`,
      };
    }
  }

  verifyPinnedWasmBytes(wasmBytes);
  const verifiedJs = verifyPinnedTfheJsAssets(tfheDir);

  const files = {
    '/tfhe.js': [verifiedJs['tfhe.js'].bytes, 'text/javascript'],
    '/tfhe_bg.wasm': [wasmBytes, 'application/wasm'],
    '/startWorkers.js': [verifiedJs['startWorkers.js'].bytes, 'text/javascript'],
    '/tfhe-worker.mjs': [verifiedJs['tfhe-worker.mjs'].bytes, 'text/javascript'],
    '/pk.bin': [pkBytes, 'application/octet-stream'],
    '/crs.bin': [crsBytes, 'application/octet-stream'],
    '/meta.bin': [Buffer.from(metaBytes), 'application/octet-stream'],
    '/': [Buffer.from('<!doctype html><meta charset="utf-8"><title>p13-07</title>'), 'text/html'],
  };

  const server = await createLoopbackAssetServer({ files, maxRequests: 128 });
  let browser = null;
  let context = null;
  const egressObserved = new Set();
  const blockedOrigins = new Set();
  let egressBlockedCount = 0;

  try {
    const launchOpts = {
      headless: true,
      timeout: Math.min(30_000, timeoutMs),
      ...(launchInfo.executablePath ? { executablePath: launchInfo.executablePath } : {}),
      ...(launchInfo.launchArgs.length > 0 ? { args: launchInfo.launchArgs } : {}),
    };
    browser = await engine.launch(launchOpts);
    context = await browser.newContext();
    context.on('request', (req) => {
      try {
        egressObserved.add(sanitizeEgressOrigin(new URL(req.url()).origin));
      } catch {
        egressObserved.add('<invalid-origin>');
      }
    });
    await context.route('**/*', async (route) => {
      const urlStr = route.request().url();
      let reqOrigin;
      try {
        reqOrigin = new URL(urlStr).origin;
      } catch {
        reqOrigin = 'invalid';
      }
      if (reqOrigin !== server.origin) {
        egressBlockedCount += 1;
        blockedOrigins.add(sanitizeEgressOrigin(reqOrigin));
        await route.abort();
        return;
      }
      await route.continue();
    });

    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);

    await page.goto(`${server.origin}/`, { waitUntil: 'domcontentloaded' });
    const out = await page.evaluate(
      async ({ pin, pinJs, plaintext }) => {
        const get = async (p) => {
          const resp = await fetch(p, { cache: 'no-store' });
          if (!resp.ok) throw new Error(`fetch failed: ${p} (${resp.status})`);
          return new Uint8Array(await resp.arrayBuffer());
        };
        const shaHex = async (bytes) => {
          const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
          return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
        };
        const t0 = performance.now();
        const w = await get('/tfhe_bg.wasm');
        const hex = await shaHex(w);
        if (w.length !== pin.size || hex !== pin.sha256) {
          throw new Error('pinned WASM mismatch in browser');
        }
        for (const [assetName, expectedAsset] of Object.entries(pinJs)) {
          const assetBytes = await get(`/${assetName}`);
          const assetHex = await shaHex(assetBytes);
          if (assetBytes.length !== expectedAsset.size || assetHex !== expectedAsset.sha256) {
            throw new Error(`pinned ${assetName} mismatch in browser`);
          }
        }
        const m = await import('/tfhe.js');
        m.initSync({ module: w });
        const tInit = performance.now() - t0;
        const lim = 1n << 32n;
        const pkB = m.TfheCompactPublicKey.safe_deserialize(await get('/pk.bin'), lim);
        const crsB = m.CompactPkeCrs.safe_deserialize(await get('/crs.bin'), lim * 4n);
        const meta = await get('/meta.bin');
        const t1 = performance.now();
        const b = m.ProvenCompactCiphertextList.builder(pkB);
        b.push_u64(BigInt(plaintext));
        const proven = b.build_with_proof_packed(crsB, meta, m.ZkComputeLoad.Verify);
        const tEnc = performance.now() - t1;
        const serialized = proven.safe_serialize(lim);

        // In-browser negative truncated check: truncated serialized proof must be refused by safe_deserialize.
        const truncatedBytes = serialized.subarray(0, serialized.length - 1);
        let browserNegativeTruncatedRefused = false;
        try {
          const badList = m.ProvenCompactCiphertextList.safe_deserialize(truncatedBytes, lim);
          badList.free?.();
          browserNegativeTruncatedRefused = false;
        } catch {
          browserNegativeTruncatedRefused = true;
        }

        return {
          initMs: Math.round(tInit),
          encryptProveMs: Math.round(tEnc),
          bytes: Array.from(serialized),
          crossOriginIsolated: self.crossOriginIsolated,
          ua: navigator.userAgent,
          wasmSha256: hex,
          browserNegativeTruncatedRefused,
        };
      },
      { pin: PINNED_WASM, pinJs: PINNED_TFHE_JS_ASSETS, plaintext: value.toString() },
    );

    validateBrowserEvaluateOutput(out);

    let jsHeapUsedMB = null;
    if (launchInfo.playwrightEngine === 'chromium') {
      try {
        const cdp = await context.newCDPSession(page);
        await cdp.send('Performance.enable');
        const metrics = await cdp.send('Performance.getMetrics');
        const heap = metrics?.metrics?.find((x) => x.name === 'JSHeapUsedSize');
        if (heap && typeof heap.value === 'number') {
          jsHeapUsedMB = Number((heap.value / 1e6).toFixed(1));
        }
      } catch {
        jsHeapUsedMB = null;
      }
    }

    const proofBytes = Uint8Array.from(out.bytes);
    let nodeVerified = false;
    let nodeTamperedBrowserProofRefused = false;
    let verifyErr = null;
    try {
      const decrypted = verifyDecrypt(proofBytes, metaBytes);
      nodeVerified = decrypted === value;
      const tampered = Uint8Array.from(proofBytes);
      tampered[Math.max(0, tampered.length - 40)] ^= 0x01;
      try {
        verifyDecrypt(tampered, metaBytes);
        nodeTamperedBrowserProofRefused = false;
      } catch {
        nodeTamperedBrowserProofRefused = true;
      }
    } catch (err) {
      verifyErr = sanitizeDiagnostic(err, { repoRoot });
      nodeVerified = false;
    }

    const origins = [...egressObserved];
    const loopbackOnly =
      egressBlockedCount === 0 &&
      origins.length > 0 &&
      origins.every((o) => o === 'http://127.0.0.1:<ephemeral>');

    const passed =
      nodeVerified &&
      nodeTamperedBrowserProofRefused &&
      loopbackOnly &&
      out.browserNegativeTruncatedRefused === true;
    return {
      requested: true,
      status: passed ? 'passed' : 'failed',
      browserVersion: browser.version(),
      userAgent: sanitizeDiagnostic(out.ua, { repoRoot, maxChars: 240 }),
      crossOriginIsolated: out.crossOriginIsolated,
      wasmVerified: out.wasmSha256 === PINNED_WASM.sha256,
      wasmSha256: out.wasmSha256,
      wasmFetchVerifyInitMs: out.initMs,
      encryptProveU64Ms: out.encryptProveMs,
      provenListBytes: proofBytes.length,
      nodeVerifiedAndDecrypted: nodeVerified,
      nodeTamperedBrowserProofRefused,
      browserNegativeTruncatedRefused: out.browserNegativeTruncatedRefused,
      jsHeapUsedMB,
      egressLoopbackOnly: loopbackOnly,
      egressBlockedCount,
      egressOrigins: origins,
      servedPaths: server.getServedPaths(),
      reason: passed
        ? null
        : verifyErr ??
          (!nodeTamperedBrowserProofRefused
            ? 'tampered browser proof was unexpectedly accepted'
            : loopbackOnly
              ? 'browser verification failed'
              : `blocked=${[...blockedOrigins].join(',')}`),
    };
  } catch (err) {
    const diag = sanitizeDiagnostic(err, { repoRoot });
    const unavailable =
      /executable doesn't exist|failed to launch|error while loading shared libraries|cannot open shared object/i.test(
        diag,
      );
    return {
      requested: true,
      status: unavailable ? 'unavailable' : 'failed',
      browserVersion: browser ? browser.version() : null,
      userAgent: null,
      crossOriginIsolated: null,
      wasmVerified: false,
      wasmSha256: null,
      wasmFetchVerifyInitMs: null,
      encryptProveU64Ms: null,
      provenListBytes: null,
      nodeVerifiedAndDecrypted: false,
      nodeTamperedBrowserProofRefused: null,
      browserNegativeTruncatedRefused: null,
      jsHeapUsedMB: null,
      egressLoopbackOnly: egressBlockedCount === 0,
      egressBlockedCount,
      egressOrigins: [...egressObserved],
      servedPaths: server.getServedPaths(),
      reason: diag,
    };
  } finally {
    if (context) {
      await context.close().catch(() => undefined);
    }
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    await server.close().catch(() => undefined);
  }
}
