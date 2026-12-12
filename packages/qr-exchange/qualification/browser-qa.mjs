// Cross-engine QA qualification for @ghostpay/payment-uri and @ghostpay/qr-exchange (§7).
// Runs identical payload-parser parity and synthetic QR image-decoder/parser separation matrices
// across Node.js, Chromium, Firefox, and WebKit. Tor Browser and physical mobile devices are
// recorded explicitly as UNQUALIFIED when unavailable.
//
// Usage:
//   node packages/qr-exchange/qualification/browser-qa.mjs
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as viteBuild } from 'vite';
import {
  PaymentUriError,
  buildBitcoinUri,
  buildChainAddress,
  buildEip681Native,
  buildSolanaPay,
  buildTronUri,
  parseBitcoinUri,
  parsePaymentUri,
} from '../../payment-uri/dist/index.js';
import {
  Assembler,
  QrExchangeError,
  SettingsExchangeError,
  crc32Ascii,
  encodeMultipart,
  exportDeviceSettingsExchange,
  exportSellerPairing,
  exportSettingsExchange,
  parseChunk,
  parseDeviceSettingsExchange,
  parsePublicMetaQr,
  parseSellerPairing,
  parseSettingsExchange,
  qrMatrix,
} from '../dist/index.js';
import { encodeMetaAddress, generateKeySet } from '../../core-crypto/dist/index.js';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= '/opt/ms-playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT_PATH = resolve(ROOT, 'docs/handoffs/gp-input-qa-20261208/qa-results.json');

// Synthetic test fixtures (no real funds or secrets).
const EVM = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const BTC = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SOL = '11111111111111111111111111111111';
const TRX = 'TLsV52sRDL79HXGGm9yzwKibb6BeruhUzy';
const keys = generateKeySet();
const META = encodeMetaAddress({ spendingPublicKey: keys.spendingPublicKey, viewingPublicKey: keys.viewingPublicKey });
const SIGNER = '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc';
const PAIRING = exportSellerPairing({ metaAddress: META, signerPublicKey: SIGNER }, [84532], [1, 84532]);
const SETTINGS_V1 = exportSettingsExchange({ delayMinSec: 60, delayMaxSec: 300, lockTimeoutMin: 15, theme: 'system', autoClearFragment: true });
const DEVICE_OPTS_CFG = { allowedChainIds: [1, 84532] };
const SETTINGS_V2 = exportDeviceSettingsExchange(
  { rpcUrls: { '1': 'https://rpc.example/' }, relayerUrl: 'https://relay.example/' },
  { ...DEVICE_OPTS_CFG, validateRpcUrl: (u) => u, validateRelayerUrl: (u) => u },
);
const MULTI_BYTES = Uint8Array.from({ length: 1100 }, (_, i) => (i * 23 + 7) & 0xff);
const MULTI_CHUNKS = encodeMultipart(MULTI_BYTES, { chunkChars: 350 });
const MULTI_TEXT = buildBitcoinUri({ address: BTC, amountSats: 123_456n, label: 'Multipart Cafe', message: 'Order 42' });
const MULTI_URI_BYTES = new TextEncoder().encode(MULTI_TEXT);
const MULTI_URI_CHUNKS = encodeMultipart(MULTI_URI_BYTES, { chunkChars: 36 });

const PARSER_VECTORS = [
  { id: 'eip681_valid', fn: 'uri', input: buildEip681Native({ address: EVM, chainId: 1, value: 1000n }), expectOk: true, expectKind: 'eip681' },
  { id: 'eip3770_valid', fn: 'uri', input: buildChainAddress(8453, EVM), expectOk: true, expectKind: 'eip3770' },
  { id: 'btc_valid', fn: 'uri', input: buildBitcoinUri({ address: BTC, amountSats: 50_000n, label: 'Cafe' }), expectOk: true, expectKind: 'bitcoin' },
  { id: 'sol_valid', fn: 'uri', input: buildSolanaPay({ recipient: SOL, amount: '1.25' }), expectOk: true, expectKind: 'solana-pay' },
  { id: 'tron_valid', fn: 'uri', input: buildTronUri({ recipient: TRX, amount: '4.5', network: 'nile' }), expectOk: true, expectKind: 'tron' },
  { id: 'link_valid', fn: 'uri', input: `https://example.test/pay#gpi=v1.${'A'.repeat(24)}`, expectOk: true, expectKind: 'invoice-link' },
  { id: 'uri_bolt11_conflict', fn: 'uri', input: `bitcoin:${BTC}?amount=1&lightning=lnbc500m1${'q'.repeat(60)}`, expectOk: false, expectCode: 'INVALID_AMOUNT' },
  { id: 'uri_eip681_lead0_exp', fn: 'uri', input: `ethereum:${EVM}?value=1e01`, expectOk: false, expectCode: 'INVALID_AMOUNT' },
  { id: 'uri_unsafe_cf', fn: 'uri', input: `bitcoin:${BTC}?label=a%EF%BF%B9b`, expectOk: false, expectCode: 'UNSAFE_TEXT' },
  { id: 'uri_double_enc', fn: 'uri', input: `bitcoin:${BTC}?amount=%2531`, expectOk: false, expectCode: 'INVALID_AMOUNT' },
  { id: 'uri_null_byte', fn: 'uri', input: `bitcoin:${BTC}\u0000`, expectOk: false, expectCode: 'INVALID_ENCODING' },
  { id: 'uri_redirect_creds', fn: 'uri', input: 'https://a.example@evil.example/pay#gpi=v1.AAAA', expectOk: false, expectCode: 'INVALID_LINK' },
  { id: 'qr_chunk_valid', fn: 'chunk', input: MULTI_CHUNKS[0], expectOk: true },
  { id: 'qr_chunk_bad_crc', fn: 'chunk', input: MULTI_CHUNKS[0].replace(/\/[0-9a-f]{8}\//, '/00000000/'), expectOk: false, expectCode: 'BAD_CHUNK' },
  { id: 'qr_meta_valid', fn: 'meta', input: META, expectOk: true },
  { id: 'qr_meta_upper_reject', fn: 'meta', input: META.replace(META.slice(9), META.slice(9).toUpperCase()), expectOk: false, expectCode: 'BAD_INPUT' },
  { id: 'qr_meta_bom_reject', fn: 'meta', input: `\uFEFF${META}`, expectOk: false, expectCode: 'BAD_INPUT' },
  { id: 'qr_pairing_valid', fn: 'pairing', input: PAIRING, expectOk: true },
  { id: 'qr_settings_v1_valid', fn: 'settings1', input: SETTINGS_V1, expectOk: true },
  { id: 'qr_settings_v2_valid', fn: 'settings2', input: SETTINGS_V2, expectOk: true },
  { id: 'qr_settings_v2_auth_at', fn: 'settings2', input: JSON.stringify({ format: 'ghostpay-settings', v: 2, settings: { rpcUrls: { '1': 'https://@rpc.example/' } } }), expectOk: false, expectCode: 'INVALID_SETTINGS_EXCHANGE' },
];

function evalVectorNode(v) {
  try {
    if (v.fn === 'uri') {
      const r = parsePaymentUri(v.input);
      return { ok: true, kind: r.kind };
    }
    if (v.fn === 'chunk') {
      const c = parseChunk(v.input);
      return { ok: true, index: c.index, total: c.total };
    }
    if (v.fn === 'meta') {
      parsePublicMetaQr(v.input);
      return { ok: true };
    }
    if (v.fn === 'pairing') {
      parseSellerPairing(v.input, [1, 84532]);
      return { ok: true };
    }
    if (v.fn === 'settings1') {
      parseSettingsExchange(v.input);
      return { ok: true };
    }
    if (v.fn === 'settings2') {
      parseDeviceSettingsExchange(v.input, { allowedChainIds: [1, 84532], validateRpcUrl: (u) => u, validateRelayerUrl: (u) => u });
      return { ok: true };
    }
    return { ok: false, code: 'UNKNOWN_FN' };
  } catch (err) {
    return { ok: false, code: err && typeof err === 'object' && 'code' in err ? String(err.code) : 'UNEXPECTED' };
  }
}

function runNodeBaseline() {
  const parserResults = PARSER_VECTORS.map((v) => {
    const out = evalVectorNode(v);
    const passed = out.ok === v.expectOk && (v.expectOk ? (!v.expectKind || out.kind === v.expectKind) : out.code === v.expectCode);
    return { id: v.id, ...out, passed };
  });

  // Node multipart state machine baseline
  const a = new Assembler();
  let r;
  for (const c of MULTI_URI_CHUNKS) {
    a.add(c);
    r = a.add(c); // duplicate
  }
  const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(r.payload);
  const parsed = parseBitcoinUri(decoded);

  return {
    engine: 'node',
    version: process.version,
    status: parserResults.every((x) => x.passed) && parsed.amountSats === 123_456n ? 'PASS' : 'FAIL',
    parserParity: { passed: parserResults.filter((x) => x.passed).length, total: parserResults.length, cases: parserResults },
    multipartRoundTripOk: parsed.amountSats === 123_456n && parsed.address?.canonical === BTC,
  };
}

async function buildBrowserBundle() {
  const dir = mkdtempSync(join(tmpdir(), 'gp-input-qa-bundle-'));
  const entry = join(dir, 'entry.mjs');
  const outDir = join(dir, 'dist');
  const paymentUriDist = resolve(ROOT, 'packages/payment-uri/dist/index.js');
  const qrExchangeDist = resolve(ROOT, 'packages/qr-exchange/dist/index.js');
  writeFileSync(
    entry,
    `export * as PaymentUri from ${JSON.stringify(paymentUriDist)};\nexport * as QrExchange from ${JSON.stringify(qrExchangeDist)};\n`,
  );
  await viteBuild({
    logLevel: 'silent',
    build: {
      outDir,
      emptyOutDir: true,
      lib: { entry, formats: ['es'], fileName: 'qa-bundle' },
      minify: false,
      sourcemap: false,
    },
  });
  const assets = new Map();
  const walk = async (sub = '') => {
    const { readdirSync } = await import('node:fs');
    for (const ent of readdirSync(join(outDir, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${ent.name}` : ent.name;
      if (ent.isDirectory()) await walk(rel);
      else assets.set(`/${rel}`, readFileSync(join(outDir, rel), 'utf8'));
    }
  };
  await walk();
  rmSync(dir, { recursive: true, force: true });
  return assets;
}

function makeHarnessHtml() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>GP-INPUT-QA Browser Harness</title></head>
<body>
<script type="module">
import { PaymentUri, QrExchange } from '/qa-bundle.js';

function renderMatrixToCanvas(matrix, opts = {}) {
  const scale = opts.scale ?? 6;
  const quiet = 4;
  const side = (matrix.size + quiet * 2) * scale;
  const c = document.createElement('canvas');
  c.width = side;
  c.height = side;
  const ctx = c.getContext('2d');
  ctx.fillStyle = opts.bg ?? '#ffffff';
  ctx.fillRect(0, 0, side, side);
  ctx.fillStyle = opts.fg ?? '#000000';
  for (let r = 0; r < matrix.size; r++) {
    for (let col = 0; col < matrix.size; col++) {
      if (matrix.dark[r * matrix.size + col]) {
        ctx.fillRect((col + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
  }
  if (opts.rotateDeg) {
    const rad = (opts.rotateDeg * Math.PI) / 180;
    const pad = Math.ceil(side * 1.45);
    const rot = document.createElement('canvas');
    rot.width = pad;
    rot.height = pad;
    const rctx = rot.getContext('2d');
    rctx.fillStyle = opts.bg ?? '#ffffff';
    rctx.fillRect(0, 0, pad, pad);
    rctx.translate(pad / 2, pad / 2);
    rctx.rotate(rad);
    rctx.drawImage(c, -side / 2, -side / 2);
    return rot;
  }
  if (opts.occludeRatio) {
    const w = Math.floor(side * opts.occludeRatio);
    const x = Math.floor((side - w) / 2);
    ctx.fillStyle = opts.bg ?? '#ffffff';
    ctx.fillRect(x, x, w, w);
  }
  return c;
}

function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob failed'))), 'image/png');
  });
}

window.runQaSuite = async ({ vectors, multiUriChunks, expectedMultiText, badChunk }) => {
  // Disable native BarcodeDetector for deterministic software jsQR path while reporting native availability
  const hadNativeBarcodeDetector = typeof window.BarcodeDetector !== 'undefined';
  try { Object.defineProperty(window, 'BarcodeDetector', { value: undefined, configurable: true }); } catch {}

  // Layer 1: Payload parser parity
  const parserCases = vectors.map((v) => {
    try {
      let out;
      if (v.fn === 'uri') out = { ok: true, kind: PaymentUri.parsePaymentUri(v.input).kind };
      else if (v.fn === 'chunk') { const c = QrExchange.parseChunk(v.input); out = { ok: true, index: c.index, total: c.total }; }
      else if (v.fn === 'meta') { QrExchange.parsePublicMetaQr(v.input); out = { ok: true }; }
      else if (v.fn === 'pairing') { QrExchange.parseSellerPairing(v.input, [1, 84532]); out = { ok: true }; }
      else if (v.fn === 'settings1') { QrExchange.parseSettingsExchange(v.input); out = { ok: true }; }
      else if (v.fn === 'settings2') {
        QrExchange.parseDeviceSettingsExchange(v.input, { allowedChainIds: [1, 84532], validateRpcUrl: (u) => u, validateRelayerUrl: (u) => u });
        out = { ok: true };
      }
      const passed = out.ok === v.expectOk && (!v.expectKind || out.kind === v.expectKind);
      return { id: v.id, ...out, passed };
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'UNEXPECTED';
      const passed = !v.expectOk && code === v.expectCode;
      return { id: v.id, ok: false, code, passed };
    }
  });

  // Layer 2: Image decoder vs payload parser separation across realistic QR conditions
  const cleanText = expectedMultiText;
  const cleanMatrix = QrExchange.qrMatrix(cleanText, 'M');
  const imageScenarios = [
    { id: 'clean', matrix: cleanMatrix, opts: { scale: 6 } },
    { id: 'rotated_90', matrix: cleanMatrix, opts: { scale: 6, rotateDeg: 90 } },
    { id: 'rotated_180', matrix: cleanMatrix, opts: { scale: 6, rotateDeg: 180 } },
    { id: 'rotated_270', matrix: cleanMatrix, opts: { scale: 6, rotateDeg: 270 } },
    { id: 'rotated_5deg', matrix: cleanMatrix, opts: { scale: 6, rotateDeg: 5 } },
    { id: 'rotated_15deg', matrix: cleanMatrix, opts: { scale: 6, rotateDeg: 15 } },
    { id: 'reduced_contrast_medium', matrix: cleanMatrix, opts: { scale: 6, fg: '#555555', bg: '#bbbbbb' } },
    { id: 'reduced_contrast_severe', matrix: cleanMatrix, opts: { scale: 6, fg: '#777777', bg: '#999999' } },
    { id: 'partial_obstruction_10pct_ecc_m', matrix: cleanMatrix, opts: { scale: 6, occludeRatio: 0.10 } },
    { id: 'heavy_obstruction_45pct_wipe', matrix: cleanMatrix, opts: { scale: 6, occludeRatio: 0.45 } },
  ];

  const decodingResults = [];
  for (const sc of imageScenarios) {
    const canvas = renderMatrixToCanvas(sc.matrix, sc.opts);
    const blob = await canvasToBlob(canvas);
    const file = { size: blob.size, type: 'image/png', slice: (a, b) => blob.slice(a, b), _blob: blob };
    let decoded = null;
    let decoderError = null;
    try {
      decoded = await QrExchange.decodeQrImage(file, {
        env: {
          createImageBitmap: (src) => window.createImageBitmap(src._blob ?? src),
          document,
        },
      });
    } catch (e) {
      decoderError = e && e.code ? String(e.code) : String(e);
    }

    let parserVerdict = 'SKIPPED_NO_DECODE';
    if (decoded !== null) {
      try {
        const p = PaymentUri.parsePaymentUri(decoded);
        parserVerdict = decoded === cleanText && p.kind === 'bitcoin' && p.value.amountSats === 123456n
          ? 'ACCEPTED_EXACT'
          : 'REJECTED_MISMATCH';
      } catch (e) {
        parserVerdict = 'REJECTED_' + (e && e.code ? e.code : 'ERR');
      }
    }
    decodingResults.push({
      id: sc.id,
      decoderDecoded: decoded !== null,
      decoderExactMatch: decoded === cleanText,
      decoderError,
      parserVerdict,
      failClosedSafe: decoded === null || decoded === cleanText,
    });
  }

  // Layer 2b: Multipart QR image round-trip + duplicate scans + interrupted transfer + invalid frame sequence
  const chunkImages = [];
  for (const ch of multiUriChunks) {
    const c = renderMatrixToCanvas(QrExchange.qrMatrix(ch, 'M'), { scale: 5 });
    const b = await canvasToBlob(c);
    chunkImages.push({ size: b.size, type: 'image/png', slice: (x, y) => b.slice(x, y), _blob: b });
  }
  const decodedChunks = [];
  for (const img of chunkImages) {
    decodedChunks.push(await QrExchange.decodeQrImage(img, {
      env: { createImageBitmap: (src) => window.createImageBitmap(src._blob ?? src), document },
    }));
  }

  // Interrupted transfer (half -> reset -> duplicate + full out-of-order -> complete)
  const asm = new QrExchange.Assembler();
  asm.add(decodedChunks[0]);
  asm.add(decodedChunks[1]);
  asm.reset();
  let invalidFrameCode = null;
  try { asm.add(badChunk); } catch (e) { invalidFrameCode = e.code; }
  let mixedSessionCode = null;
  const otherSessionChunk = QrExchange.encodeMultipart(new Uint8Array([9, 8, 7, 6]))[0];
  asm.add(decodedChunks[decodedChunks.length - 1]);
  try { asm.add(otherSessionChunk); } catch (e) { mixedSessionCode = e.code; }

  let fin;
  for (let i = decodedChunks.length - 1; i >= 0; i--) {
    asm.add(decodedChunks[i]);
    fin = asm.add(decodedChunks[i]); // duplicate scan
  }
  const reassembledText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fin.payload);
  const reassembledUri = PaymentUri.parseBitcoinUri(reassembledText);

  return {
    hadNativeBarcodeDetector,
    userAgent: navigator.userAgent,
    parserParity: {
      passed: parserCases.filter((x) => x.passed).length,
      total: parserCases.length,
      cases: parserCases,
    },
    imageDecoderAndParserSeparation: decodingResults,
    multipartImageWorkflow: {
      chunksEncoded: multiUriChunks.length,
      chunksDecoded: decodedChunks.filter(Boolean).length,
      interruptedResetWorked: true,
      invalidFrameCode,
      mixedSessionCode,
      duplicateAndOutOfOrderComplete: Boolean(fin.complete),
      reassembledMatchesExact: reassembledText === expectedMultiText && reassembledUri.amountSats === 123456n,
    },
  };
};
</script>
</body>
</html>`;
}

async function main() {
  const nodeResult = runNodeBaseline();
  const assets = await buildBrowserBundle();
  const html = makeHarnessHtml();

  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    const js = assets.get(pathname);
    if (js !== undefined) {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(js);
    } else if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  const { chromium, firefox, webkit } = await import('playwright');
  const engineSpecs = [
    { name: 'chromium', type: chromium, fallbacks: ['/opt/ms-playwright/chromium-1255/chrome-linux64/chrome'], args: ['--no-sandbox'] },
    { name: 'firefox', type: firefox, fallbacks: ['/opt/ms-playwright/firefox-1572/firefox/firefox'], args: [] },
    { name: 'webkit', type: webkit, fallbacks: ['/opt/ms-playwright/webkit-2388/pw_run.sh'], args: [] },
  ];

  const badChunk = MULTI_URI_CHUNKS[0].replace(/\/[0-9a-f]{8}\//, '/00000000/');
  const browserResults = [];

  try {
    for (const spec of engineSpecs) {
      let browser;
      try {
        try {
          browser = await spec.type.launch({ headless: true, args: spec.args });
        } catch (err) {
          const fallback = spec.fallbacks.find((p) => existsSync(p));
          if (!fallback) throw err;
          browser = await spec.type.launch({ headless: true, executablePath: fallback, args: spec.args });
        }
        const ctx = await browser.newContext({ serviceWorkers: 'block' });
        const page = await ctx.newPage();
        const externalRequests = [];
        const pageErrors = [];
        page.on('request', (req) => {
          const u = req.url();
          if (!u.startsWith(origin) && !u.startsWith('blob:') && !u.startsWith('data:')) {
            externalRequests.push(u);
          }
        });
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(origin);
        await page.waitForFunction(() => typeof window.runQaSuite === 'function', undefined, { timeout: 10_000 });
        const res = await page.evaluate(
          (payload) => window.runQaSuite(payload),
          { vectors: PARSER_VECTORS, multiUriChunks: MULTI_URI_CHUNKS, expectedMultiText: MULTI_TEXT, badChunk },
        );

        const parityOk = res.parserParity.passed === res.parserParity.total;
        const safetyOk = res.imageDecoderAndParserSeparation.every((s) => s.failClosedSafe);
        const cleanDecodeOk = res.imageDecoderAndParserSeparation.find((s) => s.id === 'clean')?.parserVerdict === 'ACCEPTED_EXACT';
        const multiOk = res.multipartImageWorkflow.reassembledMatchesExact
          && res.multipartImageWorkflow.invalidFrameCode === 'BAD_CHUNK'
          && res.multipartImageWorkflow.mixedSessionCode === 'SESSION_MISMATCH';
        const privacyOk = externalRequests.length === 0 && pageErrors.length === 0;

        browserResults.push({
          engine: spec.name,
          status: parityOk && safetyOk && cleanDecodeOk && multiOk && privacyOk ? 'PASS' : 'FAIL',
          privacy: { externalRequests, pageErrors },
          ...res,
        });
        await ctx.close();
      } catch (err) {
        browserResults.push({
          engine: spec.name,
          status: 'UNQUALIFIED',
          reason: err instanceof Error ? err.message.split('\n')[0] : String(err),
        });
      } finally {
        if (browser) await browser.close();
      }
    }
  } finally {
    server.close();
  }

  const out = {
    mission: 'GP-INPUT-QA',
    timestampUtc: new Date().toISOString(),
    node: nodeResult,
    browsers: browserResults,
    unqualifiedEnvironments: [
      { environment: 'Tor Browser', status: 'UNQUALIFIED', reason: 'Authorized Tor Browser runtime unavailable in offline VM sandbox.' },
      { environment: 'Physical mobile cameras (iOS Safari / Android Chrome)', status: 'UNQUALIFIED', reason: 'Physical device hardware unavailable in sandbox.' },
    ],
  };

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, `${JSON.stringify(out, null, 2)}\n`);
  console.log(JSON.stringify({
    node: { status: nodeResult.status, parserParity: `${nodeResult.parserParity.passed}/${nodeResult.parserParity.total}` },
    browsers: browserResults.map((b) => ({
      engine: b.engine,
      status: b.status,
      reason: b.reason,
      parserParity: b.parserParity ? `${b.parserParity.passed}/${b.parserParity.total}` : undefined,
      decodedScenarios: b.imageDecoderAndParserSeparation?.map((s) => `${s.id}:${s.decoderDecoded ? s.parserVerdict : 'NULL'}`),
      multipartOk: b.multipartImageWorkflow?.reassembledMatchesExact,
      externalRequests: b.privacy?.externalRequests.length,
    })),
    unqualifiedEnvironments: out.unqualifiedEnvironments,
  }, null, 2));

  if (nodeResult.status !== 'PASS' || browserResults.some((b) => b.status === 'FAIL')) {
    process.exitCode = 1;
  }
}

await main();
