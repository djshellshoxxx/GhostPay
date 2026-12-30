// Standalone stress qualification suite for GP-INPUT-QA (§6 workloads).
// Usage:
//   node packages/qr-exchange/qualification/stress-input-qa.mjs [--soak-seconds 60]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58, bech32m, createBase58check } from '@scure/base';
import { encodeMetaAddress, generateKeySet } from '../../core-crypto/dist/index.js';
import {
  MAX_INVOICE_LINK_LENGTH,
  MAX_URI_LENGTH,
  PaymentUriError,
  buildBitcoinUri,
  buildChainAddress,
  buildEip681Native,
  buildSolanaPay,
  buildTronUri,
  parseBitcoinUri,
  parseDecimal,
  parseEip681Number,
  parseInvoiceLink,
  parsePaymentUri,
} from '../../payment-uri/dist/index.js';
import {
  Assembler,
  MAX_CHUNKS,
  MAX_DEVICE_SETTINGS_EXCHANGE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  MAX_PAYLOAD_BYTES,
  MAX_SELLER_PAIRING_BYTES,
  QrExchangeError,
  crc32Ascii,
  decodeQrImage,
  encodeMultipart,
  exportDeviceSettingsExchange,
  exportSellerPairing,
  exportSettingsExchange,
  parseChunk,
  parsePublicMetaQr,
  parseSellerPairing,
  parseSettingsExchange,
  scanFromVideo,
  startCamera,
} from '../dist/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT_PATH = resolve(ROOT, 'docs/handoffs/gp-input-qa-20261208/stress-results.json');

let soakSeconds = 60;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--soak-seconds' && process.argv[i + 1]) {
    soakSeconds = Math.max(1, Number(process.argv[++i]));
  }
}

let fetchAttempts = 0;
globalThis.fetch = () => {
  fetchAttempts += 1;
  throw new Error('Network forbidden in GP-INPUT-QA stress suite');
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentilesUs(samplesUs) {
  const sorted = [...samplesUs].sort((a, b) => a - b);
  const at = (q) => Number((sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0).toFixed(2));
  return { count: sorted.length, p50Us: at(0.5), p95Us: at(0.95), p99Us: at(0.99), maxUs: at(1) };
}

// Synthetic fixtures
const b58c = createBase58check(sha256);
const EVM = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const BTC = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SOL = base58.encode(Uint8Array.from({ length: 32 }, (_, i) => (31 + i * 7 + 1) & 0xff));
const tronRaw = new Uint8Array(21);
tronRaw[0] = 0x41;
for (let i = 1; i < 21; i++) tronRaw[i] = (17 + i * 5) & 0xff;
const TRX = b58c.encode(tronRaw);

const sellerKeys = generateKeySet();
const META = encodeMetaAddress({ spendingPublicKey: sellerKeys.spendingPublicKey, viewingPublicKey: sellerKeys.viewingPublicKey });
const SIGNER = '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc';
const PAIRING_TEXT = exportSellerPairing({ metaAddress: META, signerPublicKey: SIGNER }, [84532], [1, 84532]);
const SETTINGS_TEXT = exportSettingsExchange({ delayMinSec: 60, delayMaxSec: 300, lockTimeoutMin: 15, theme: 'system', autoClearFragment: true });
const CHUNK_TEXT = encodeMultipart(Uint8Array.from({ length: 512 }, (_, i) => i & 0xff))[0];

const URIS = [
  buildEip681Native({ address: EVM, chainId: 1, value: 123456n }),
  buildBitcoinUri({ address: BTC, amountSats: 25_000n, label: 'Stress' }),
  buildSolanaPay({ recipient: SOL, amount: '1.25' }),
  buildTronUri({ recipient: TRX, amount: '4.5', network: 'nile' }),
  buildChainAddress(8453, EVM),
  `https://example.test/pay#gpi=v1.${'A'.repeat(40)}`,
];

const results = {
  mission: 'GP-INPUT-QA',
  timestampUtc: new Date().toISOString(),
  nodeVersion: process.version,
  platform: `${process.platform}-${process.arch}`,
  workloads: {},
};

// 1. 1,000,000 lightweight parser operations
{
  const startHeap = process.memoryUsage().heapUsed;
  const startRss = process.memoryUsage().rss;
  const t0 = performance.now();
  const samplesUs = [];
  for (let i = 0; i < 1_000_000; i++) {
    const sample = i % 100 === 0;
    const op0 = sample ? performance.now() : 0;
    switch (i % 10) {
      case 0:
      case 1:
        parseChunk(CHUNK_TEXT);
        break;
      case 2:
      case 3:
        parseDecimal('123.456789', 8, 10n ** 20n);
        break;
      case 4:
      case 5:
        parseEip681Number('2.014e18');
        break;
      case 6:
        parseSettingsExchange(SETTINGS_TEXT);
        break;
      case 7:
        parsePublicMetaQr(META);
        break;
      case 8:
        parsePaymentUri(URIS[i % URIS.length]);
        break;
      case 9:
        if (i % 50 === 9) parseSellerPairing(PAIRING_TEXT, [1, 84532]);
        else parseDecimal('0.00000001', 8, 10n ** 20n);
        break;
    }
    if (sample) samplesUs.push((performance.now() - op0) * 1000);
  }
  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  const mem = process.memoryUsage();
  results.workloads.lightweight_1m_ops = {
    operations: 1_000_000,
    elapsedMs,
    opsPerSec: Math.round(1_000_000 / (elapsedMs / 1000)),
    latency: percentilesUs(samplesUs),
    heapDeltaBytes: mem.heapUsed - startHeap,
    rssDeltaBytes: mem.rss - startRss,
  };
}

// 2. 10,000 multipart QR reconstruction attempts (including max 32 KiB / 64 chunks)
{
  const r = mulberry32(0x53545201);
  const startHeap = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const fixtures = [
    { payload: Uint8Array.from({ length: 1024 }, (_, i) => (i * 7 + 1) & 0xff), chunkChars: 400 },
    { payload: Uint8Array.from({ length: 8192 }, (_, i) => (i * 13 + 3) & 0xff), chunkChars: 400 },
    { payload: Uint8Array.from({ length: MAX_PAYLOAD_BYTES }, (_, i) => (i * 29 + 5) & 0xff), chunkChars: undefined },
  ].map((f) => ({ payload: f.payload, chunks: encodeMultipart(f.payload, f.chunkChars ? { chunkChars: f.chunkChars } : {}) }));

  let completed = 0;
  let totalFramesFed = 0;
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const fx = fixtures[attempt % fixtures.length];
    const order = fx.chunks.map((_, idx) => idx);
    for (let j = order.length - 1; j > 0; j--) {
      const k = Math.floor(r() * (j + 1));
      [order[j], order[k]] = [order[k], order[j]];
    }
    const a = new Assembler();
    let res;
    for (const idx of order) {
      res = a.add(fx.chunks[idx]);
      totalFramesFed += 1;
      if (r() < 0.1) {
        a.add(fx.chunks[idx]); // duplicate
        totalFramesFed += 1;
      }
    }
    if (!res?.complete || res.payload?.length !== fx.payload.length) {
      throw new Error(`Multipart reconstruction mismatch at attempt ${attempt}`);
    }
    completed += 1;
  }
  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  results.workloads.multipart_10k_reconstructions = {
    attempts: 10_000,
    completed,
    totalFramesFed,
    elapsedMs,
    heapDeltaBytes: process.memoryUsage().heapUsed - startHeap,
  };
}

// 3. Concurrent isolated parsing sessions (128 Assembler + 64 async camera/image sessions)
{
  const startHeap = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const sessions = Array.from({ length: 128 }, (_, s) => {
    const p = Uint8Array.from({ length: 600 + s * 4 }, (_, i) => (i + s) & 0xff);
    return { expected: p, chunks: encodeMultipart(p, { chunkChars: 150 }), asm: new Assembler() };
  });
  const maxChunks = Math.max(...sessions.map((s) => s.chunks.length));
  for (let idx = 0; idx < maxChunks; idx++) {
    for (let s = 0; s < sessions.length; s++) {
      const cur = sessions[s];
      if (idx >= cur.chunks.length) continue;
      // Cross-contaminate from neighbor session every 4th step
      if (idx === 1 && s % 4 === 0) {
        const neighbor = sessions[(s + 1) % sessions.length];
        let rejected = false;
        try {
          cur.asm.add(neighbor.chunks[0]);
        } catch (err) {
          if (err instanceof QrExchangeError && err.code === 'SESSION_MISMATCH') rejected = true;
        }
        if (!rejected) throw new Error('Cross-session contamination not rejected');
      }
      const r = cur.asm.add(cur.chunks[idx]);
      if (idx === cur.chunks.length - 1) {
        if (!r.complete || r.payload.length !== cur.expected.length || r.payload[0] !== cur.expected[0]) {
          throw new Error(`Concurrent Assembler session ${s} payload mismatch`);
        }
      }
    }
  }

  let closedBitmaps = 0;
  let stoppedTracks = 0;
  let zeroedCanvases = 0;
  await Promise.all([
    ...Array.from({ length: 32 }, (_, idx) => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: () => undefined,
          getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
        }),
      };
      return decodeQrImage(
        { size: 256, type: 'image/png' },
        {
          env: {
            createImageBitmap: async () => ({ width: 64, height: 64, close: () => { closedBitmaps += 1; } }),
            document: { createElement: () => canvas },
          },
          decoder: { decode: () => `decoded-${idx}` },
        },
      ).then((out) => {
        if (out !== `decoded-${idx}`) throw new Error('Concurrent image decode mixup');
        if (canvas.width === 0 && canvas.height === 0) zeroedCanvases += 1;
      });
    }),
    ...Array.from({ length: 32 }, (_, idx) => {
      const stream = { getTracks: () => [{ stop: () => { stoppedTracks += 1; } }] };
      const video = { srcObject: null, readyState: 4, videoWidth: 100, videoHeight: 100, play: async () => undefined };
      return startCamera(video, { getUserMedia: async () => stream }).then(() =>
        scanFromVideo(
          video,
          (txt) => {
            if (txt !== `cam-${idx}`) throw new Error('Concurrent camera mixup');
            return true;
          },
          { reader: { read: async () => `cam-${idx}` }, wait: async () => undefined },
        ),
      );
    }),
  ]);

  results.workloads.concurrent_isolated_sessions = {
    assemblerSessions: 128,
    asyncImageSessions: 32,
    asyncCameraSessions: 32,
    closedBitmaps,
    zeroedCanvases,
    stoppedTracks,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    heapDeltaBytes: process.memoryUsage().heapUsed - startHeap,
  };
}

// 4. Maximum permitted payload sizes + boundary (+1 rejection) + 40 MP header bombs
{
  const t0 = performance.now();
  const baseBtc = {
    address: BTC,
    silentPayment: bech32m.encode('sp', [0, ...bech32m.toWords(Uint8Array.from({ length: 66 }, (_, i) => (3 + i * 3) & 0xff))], 130),
    amountSats: 1n,
    label: 'é'.repeat(64),
  };
  const btcPrefix = `${buildBitcoinUri(baseBtc)}&message=`;
  const rem = MAX_URI_LENGTH - btcPrefix.length;
  let maxMsg = '';
  for (let multi = 0; multi <= 256; multi++) {
    const ascii = rem - 6 * multi;
    if (ascii >= 2 && 2 * multi + ascii <= 510) {
      maxMsg = 'é'.repeat(multi) + 'a'.repeat(ascii);
      break;
    }
  }
  const maxUri = buildBitcoinUri({ ...baseBtc, message: maxMsg });
  if (maxUri.length !== MAX_URI_LENGTH) throw new Error(`Expected MAX_URI_LENGTH, got ${maxUri.length}`);
  if (parsePaymentUri(maxUri).kind !== 'bitcoin') throw new Error('MAX_URI_LENGTH parse failed');
  let uriTooLong = false;
  try { parsePaymentUri(`${maxUri}a`); } catch (e) { uriTooLong = e instanceof PaymentUriError && e.code === 'TOO_LONG'; }

  const linkPrefix = 'https://a.example/pay#gpi=v1.';
  const maxLink = linkPrefix + 'A'.repeat(MAX_INVOICE_LINK_LENGTH - linkPrefix.length);
  if (parseInvoiceLink(maxLink).payload.length !== MAX_INVOICE_LINK_LENGTH - linkPrefix.length) throw new Error('MAX_INVOICE_LINK_LENGTH failed');

  const maxChunks = encodeMultipart(new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xab));
  if (maxChunks.length > MAX_CHUNKS) throw new Error('MAX_CHUNKS exceeded');
  const asmMax = new Assembler();
  let maxRes;
  for (const c of maxChunks) maxRes = asmMax.add(c);
  if (!maxRes?.complete || maxRes.payload?.length !== MAX_PAYLOAD_BYTES) throw new Error('MAX_PAYLOAD_BYTES round-trip failed');

  // Max device settings export (2900 bytes limit)
  const devJson = exportDeviceSettingsExchange(
    { rpcUrls: { '1': `https://rpc.example/${'k'.repeat(900)}`, '84532': `https://rpc2.example/${'k'.repeat(900)}` }, relayerUrl: 'https://relay.example/' },
    { allowedChainIds: [1, 84532], validateRpcUrl: (u) => u, validateRelayerUrl: (u) => u },
  );
  if (new TextEncoder().encode(devJson).byteLength > MAX_DEVICE_SETTINGS_EXCHANGE_BYTES) throw new Error('Max device settings exceeded');

  const maxPairingPad = ' '.repeat(MAX_SELLER_PAIRING_BYTES - PAIRING_TEXT.length) + PAIRING_TEXT;
  if (parseSellerPairing(maxPairingPad, [1, 84532]).metaAddress !== META) throw new Error('MAX_SELLER_PAIRING_BYTES failed');

  // 40 MP PNG/JPEG/GIF/WebP header decompression bombs must fail BEFORE createImageBitmap
  let bombCalled = false;
  const be32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const pngBomb = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...be32(10_000), ...be32(10_000), 8, 6, 0, 0, 0]);
  let bombCode = '';
  try {
    await decodeQrImage(
      { size: MAX_IMAGE_BYTES, type: 'image/png', slice: () => ({ arrayBuffer: async () => pngBomb.buffer }) },
      { env: { createImageBitmap: async () => { bombCalled = true; return { width: 1, height: 1, close: () => undefined }; } } },
    );
  } catch (e) {
    bombCode = e instanceof QrExchangeError ? e.code : '';
  }
  if (bombCalled || bombCode !== 'TOO_LARGE') throw new Error('Decompression bomb was not stopped before decode');

  results.workloads.maximum_payload_boundaries = {
    maxUriLength: MAX_URI_LENGTH,
    uriOverLimitRejected: uriTooLong,
    maxInvoiceLinkLength: MAX_INVOICE_LINK_LENGTH,
    maxMultipartPayloadBytes: MAX_PAYLOAD_BYTES,
    maxMultipartChunks: maxChunks.length,
    maxDeviceSettingsBytes: new TextEncoder().encode(devJson).byteLength,
    maxSellerPairingBytes: maxPairingPad.length,
    maxImageBytesLimit: MAX_IMAGE_BYTES,
    maxImagePixelsLimit: MAX_IMAGE_PIXELS,
    decompressionBombBlockedPreDecode: !bombCalled && bombCode === 'TOO_LARGE',
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
}

// 5. 10,000 repeated cancellation and reset cycles
{
  const startHeap = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const payload = Uint8Array.from({ length: 900 }, (_, i) => i & 0xff);
  const chunks = encodeMultipart(payload, { chunkChars: 200 });
  const a = new Assembler();
  let aborts = 0;
  let trackStops = 0;
  for (let i = 0; i < 10_000; i++) {
    a.add(chunks[0]);
    a.add(chunks[1]);
    a.reset();
    if (a.session !== null || a.missing().length !== 0) throw new Error('Assembler reset leak');
    if (i < 500) {
      const ac = new AbortController();
      ac.abort();
      const video = { srcObject: { getTracks: () => [{ stop: () => { trackStops += 1; } }] }, readyState: 4, videoWidth: 100, videoHeight: 100, play: async () => undefined };
      await scanFromVideo(video, () => true, { signal: ac.signal, reader: { read: async () => 'x' }, wait: async () => undefined });
      try {
        await decodeQrImage({ size: 100, type: 'image/png' }, { signal: ac.signal, env: { createImageBitmap: async () => ({ width: 10, height: 10, close: () => undefined }) } });
      } catch (e) {
        if (e instanceof QrExchangeError && e.code === 'ABORTED') aborts += 1;
      }
    }
  }
  results.workloads.repeated_cancel_reset = {
    assemblerResetCycles: 10_000,
    asyncAbortCycles: 500,
    abortsObserved: aborts,
    trackStops,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    heapDeltaBytes: process.memoryUsage().heapUsed - startHeap,
  };
}

// 6. Corrupted frame floods (100,000 hostile frames against live Assembler)
{
  const startHeap = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const payload = Uint8Array.from({ length: 1200 }, (_, i) => (i * 11 + 3) & 0xff);
  const chunks = encodeMultipart(payload, { chunkChars: 250 });
  const otherChunk = encodeMultipart(Uint8Array.from({ length: 1200 }, (_, i) => (i * 17 + 9) & 0xff), { chunkChars: 250 })[0];
  const p0 = parseChunk(chunks[0]);
  const badBody = `${p0.data[0] === 'A' ? 'B' : 'A'}${p0.data.slice(1)}`;
  const badCrc = crc32Ascii(`${p0.session}/0/${String(p0.total)}/${badBody}`).toString(16).padStart(8, '0');
  const conflictChunk = `GPQ1/${p0.session}/0/${String(p0.total)}/${badCrc}/${badBody}`;
  const flood = [
    conflictChunk,
    otherChunk,
    'not-a-chunk',
    `GPQ1/${p0.session}/0/${String(p0.total)}/00000000/${p0.data}`,
    'A'.repeat(1500),
  ];

  let clock = 0;
  const a = new Assembler({ now: () => clock, maxAgeMs: 1000 });
  a.add(chunks[0]);
  let rejected = 0;
  for (let i = 0; i < 100_000; i++) {
    try {
      a.add(flood[i % flood.length]);
    } catch (e) {
      if (!(e instanceof QrExchangeError)) throw e;
      rejected += 1;
    }
  }
  clock = 900; // within maxAgeMs because rejected flood must not advance nor break completion
  let final;
  for (let i = 1; i < chunks.length; i++) final = a.add(chunks[i]);
  if (!final?.complete || final.payload?.length !== payload.length) throw new Error('Corrupted flood broke completion');

  results.workloads.corrupted_frame_flood = {
    corruptedFrames: 100_000,
    rejected,
    completedAfterFlood: true,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    heapDeltaBytes: process.memoryUsage().heapUsed - startHeap,
  };
}

// 7. Sustained mixed parser workload (default 60s; 1h explicitly marked INCOMPLETE_RESOURCE_BOUNDED unless --soak-seconds >= 3600)
{
  const soakTargetMs = soakSeconds * 1000;
  const startHeap = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  let lastSample = t0;
  const samples = [{ tSec: 0, ...process.memoryUsage() }];
  let ops = 0;
  while (performance.now() - t0 < soakTargetMs) {
    parsePaymentUri(URIS[ops % URIS.length]);
    parseChunk(CHUNK_TEXT);
    parseDecimal('99.123456', 8, 10n ** 20n);
    if (ops % 20 === 0) parseSettingsExchange(SETTINGS_TEXT);
    if (ops % 50 === 0) parsePublicMetaQr(META);
    ops += 3;
    const now = performance.now();
    if (now - lastSample >= 10_000) {
      samples.push({ tSec: Number(((now - t0) / 1000).toFixed(1)), ...process.memoryUsage() });
      lastSample = now;
    }
  }
  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  const endMem = process.memoryUsage();
  samples.push({ tSec: Number((elapsedMs / 1000).toFixed(1)), ...endMem });
  results.workloads.sustained_workload = {
    configuredSeconds: soakSeconds,
    elapsedMs,
    operations: ops,
    opsPerSec: Math.round(ops / (elapsedMs / 1000)),
    heapDeltaBytes: endMem.heapUsed - startHeap,
    samples: samples.map((s) => ({ tSec: s.tSec, heapUsedMb: Number((s.heapUsed / (1024 * 1024)).toFixed(2)), rssMb: Number((s.rss / (1024 * 1024)).toFixed(2)) })),
    oneHourSoakStatus: soakSeconds >= 3600 ? 'COMPLETED' : 'INCOMPLETE_RESOURCE_BOUNDED',
    continuationCommand: 'node packages/qr-exchange/qualification/stress-input-qa.mjs --soak-seconds 3600',
  };
}

results.fetchAttempts = fetchAttempts;
mkdirSync(dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, `${JSON.stringify(results, null, 2)}\n`);
console.log(JSON.stringify(results, null, 2));

if (fetchAttempts > 0) process.exitCode = 1;
