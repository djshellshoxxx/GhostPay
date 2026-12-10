// Standalone deterministic fuzz campaign for GP-INPUT-QA (§5 targets: 735,000 total iterations).
// Run after building packages:
//   node packages/payment-uri/qualification/fuzz-input-qa.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58, bech32m, createBase58check } from '@scure/base';
import { generateKeySet, encodeMetaAddress } from '../../core-crypto/dist/index.js';
import {
  MAX_URI_LENGTH,
  PaymentUriError,
  buildBitcoinUri,
  buildChainAddress,
  buildEip681Erc20,
  buildEip681Native,
  buildSolanaPay,
  buildTronUri,
  checkText,
  parseBitcoinUri,
  parseChainAddress,
  parseDecimal,
  parseEip681,
  parseEip681Number,
  parseInvoiceLink,
  parsePaymentUri,
  parseSolanaPay,
  parseTronUri,
  pctDecode,
  pctEncode,
  toAtomic,
} from '../dist/index.js';
import {
  Assembler,
  PublicSellerError,
  QrExchangeError,
  SettingsExchangeError,
  crc32Ascii,
  encodeMultipart,
  exportDeviceSettingsExchange,
  exportSellerPairing,
  imageHeaderDimensions,
  parseChunk,
  parseDeviceSettingsExchange,
  parsePublicMetaQr,
  parseSellerPairing,
  parseSettingsExchange,
} from '../../qr-exchange/dist/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT_PATH = resolve(ROOT, 'docs/handoffs/gp-input-qa-20261208/fuzz-results.json');

// Trap network access so any accidental egress fails immediately.
let fetchAttempts = 0;
globalThis.fetch = () => {
  fetchAttempts += 1;
  throw new Error('Network access forbidden during GP-INPUT-QA fuzzing');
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

const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));

// Deterministic synthetic fixtures (no real keys/secrets).
const b58c = createBase58check(sha256);
const EVM = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const EVM2 = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const BTC_BECH32 = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SP_ADDR = bech32m.encode('sp', [0, ...bech32m.toWords(Uint8Array.from({ length: 66 }, (_, i) => (3 + i * 3) & 0xff))], 130);
const SOL = base58.encode(Uint8Array.from({ length: 32 }, (_, i) => (31 + i * 7 + 1) & 0xff));
const SOL_MINT = base58.encode(Uint8Array.from({ length: 32 }, (_, i) => (93 + i * 7 + 1) & 0xff));
const SOL_REF = base58.encode(Uint8Array.from({ length: 32 }, (_, i) => (124 + i * 7 + 1) & 0xff));
const tronRaw = new Uint8Array(21);
tronRaw[0] = 0x41;
for (let i = 1; i < 21; i++) tronRaw[i] = (17 + i * 5) & 0xff;
const TRX = b58c.encode(tronRaw);

const sellerKeys = generateKeySet();
const META = encodeMetaAddress({ spendingPublicKey: sellerKeys.spendingPublicKey, viewingPublicKey: sellerKeys.viewingPublicKey });
const SIGNER = '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc';
const ALLOWED_PAIRING = [1, 84532, 11155111];
const DEVICE_OPTS = {
  allowedChainIds: [1, 84532],
  validateRpcUrl: (u) => new URL(u).toString(),
  validateRelayerUrl: (u) => new URL(u).toString(),
};

const SENTINEL = 'SENTINEL_FUZZ_SECRET_735K';
const MAX_SINGLE_OP_MS = 500;

function runCampaign(name, seed, iterations, fn) {
  const startHeap = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const r = mulberry32(seed);
  const stats = {
    name,
    seed: `0x${seed.toString(16).padStart(8, '0')}`,
    iterations,
    accepted: 0,
    rejectedTyped: 0,
    unexpectedErrors: [],
    invariantViolations: [],
    knownReservedObservations: 0,
    maxSingleOpMs: 0,
  };
  for (let i = 0; i < iterations; i++) {
    const opT0 = performance.now();
    try {
      fn(r, i, stats);
    } catch (err) {
      stats.unexpectedErrors.push({ i, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
      if (stats.unexpectedErrors.length >= 10) break;
    }
    const opMs = performance.now() - opT0;
    if (opMs > stats.maxSingleOpMs) stats.maxSingleOpMs = opMs;
    if (opMs > MAX_SINGLE_OP_MS) {
      stats.invariantViolations.push({ i, reason: `op exceeded ${MAX_SINGLE_OP_MS}ms (${opMs.toFixed(1)}ms)` });
      break;
    }
  }
  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  const endHeap = process.memoryUsage().heapUsed;
  stats.elapsedMs = elapsedMs;
  stats.maxSingleOpMs = Number(stats.maxSingleOpMs.toFixed(3));
  stats.heapDeltaBytes = endHeap - startHeap;
  return stats;
}

// 1. 250,000 payment URI mutations
const c1 = runCampaign('payment_uri_mutations', 0x47505501, 250_000, (r, _i, stats) => {
  const uriSeeds = [
    buildEip681Native({ address: EVM, chainId: 1, value: 123456n }),
    buildEip681Erc20({ token: EVM2, recipient: EVM, chainId: 84532, amount: 777n }),
    buildBitcoinUri({ address: BTC_BECH32, amountSats: 25_000n, label: 'Cafe' }),
    `bitcoin:${BTC_BECH32}?amount=0.5&lightning=lnbc500m1${'q'.repeat(60)}`,
    buildSolanaPay({ recipient: SOL, amount: '1.25', splToken: SOL_MINT, references: [SOL_REF] }),
    buildTronUri({ recipient: TRX, amount: '4.5', network: 'nile' }),
    buildChainAddress(8453, EVM),
    `https://example.test/pay#gpi=v1.${'A'.repeat(24)}`,
  ];
  const muts = ['\u0000', '\u202e', '\uFFF9', '\u00A0', '%', '%00', '%25', '@', '?', '&', '=', '#', '+', ' ', 'e01', '9', 'x', '/', 'm', SENTINEL];
  const base = pick(r, uriSeeds);
  const pos = int(r, 0, base.length);
  const del = int(r, 0, 5);
  const mutated = base.slice(0, pos) + pick(r, muts) + base.slice(pos + del);
  try {
    const parsed = parsePaymentUri(mutated);
    stats.accepted += 1;
    // Invariant: canonical re-parse stability (no silent destination/amount substitution).
    if (parsed.kind === 'eip681') {
      const reparsed = parseEip681(mutated);
      if (reparsed.recipient.canonical !== parsed.value.recipient.canonical) {
        stats.invariantViolations.push({ reason: 'eip681 recipient drift' });
      }
    } else if (parsed.kind === 'bitcoin') {
      const reparsed = parseBitcoinUri(mutated);
      if (reparsed.amountSats !== parsed.value.amountSats) {
        stats.invariantViolations.push({ reason: 'bitcoin amount drift' });
      }
    } else if (parsed.kind === 'solana-pay') {
      if (parseSolanaPay(mutated).recipient.canonical !== parsed.value.recipient.canonical) {
        stats.invariantViolations.push({ reason: 'solana recipient drift' });
      }
    } else if (parsed.kind === 'tron') {
      if (parseTronUri(mutated).recipient.canonical !== parsed.value.recipient.canonical) {
        stats.invariantViolations.push({ reason: 'tron recipient drift' });
      }
    } else if (parsed.kind === 'eip3770') {
      if (parseChainAddress(mutated).address !== parsed.value.address) {
        stats.invariantViolations.push({ reason: 'eip3770 address drift' });
      }
    } else if (parsed.kind === 'invoice-link') {
      const u = new URL(mutated);
      if (u.hostname !== parsed.value.host || u.origin !== parsed.value.origin || u.search !== '') {
        stats.invariantViolations.push({ reason: 'invoice-link URL mismatch' });
      }
    }
  } catch (err) {
    if (!(err instanceof PaymentUriError)) throw err;
    if (err.message.includes(SENTINEL)) stats.invariantViolations.push({ reason: 'sentinel leaked in PaymentUriError' });
    stats.rejectedTyped += 1;
  }
});

// 2. 250,000 QR payload mutations
const qrChunk = encodeMultipart(Uint8Array.from({ length: 180 }, (_, i) => i))[0];
const qrPairing = exportSellerPairing({ metaAddress: META, signerPublicKey: SIGNER }, [84532], ALLOWED_PAIRING);
const qrSettingsV2 = exportDeviceSettingsExchange({ rpcUrls: { '1': 'https://rpc.example/' }, relayerUrl: 'https://relay.example/' }, DEVICE_OPTS);
const qrSeeds = [qrChunk, qrPairing, META, JSON.stringify({ format: 'ghostpay-public-meta', v: 1, metaAddress: META }), qrSettingsV2];
const qrMuts = ['\u0000', '\uFEFF', '\u00A0', '\uD800', '\\', '@', '?', '=', '/', 'A', '"', '{', '}', SENTINEL];
const c2 = runCampaign('qr_payload_mutations', 0x47505102, 250_000, (r, i, stats) => {
  const base = pick(r, qrSeeds);
  const pos = int(r, 0, base.length);
  const mutated = base.slice(0, pos) + pick(r, qrMuts) + base.slice(pos + int(r, 0, 4));
  const op = i % 5;
  try {
    if (op === 0) {
      const p = parseChunk(mutated);
      if (p.index >= p.total) stats.invariantViolations.push({ reason: 'invalid chunk bounds accepted' });
    } else if (op === 1) {
      const m = parsePublicMetaQr(mutated);
      if (m !== META) stats.invariantViolations.push({ reason: 'unexpected meta mutation accepted' });
    } else if (op === 2) {
      const s = parseSellerPairing(mutated, ALLOWED_PAIRING);
      if (s.metaAddress !== META) stats.invariantViolations.push({ reason: 'pairing meta drift' });
    } else if (op === 3) {
      parseSettingsExchange(mutated);
    } else {
      parseDeviceSettingsExchange(mutated, DEVICE_OPTS);
    }
    stats.accepted += 1;
  } catch (err) {
    if (!(err instanceof QrExchangeError || err instanceof PublicSellerError || err instanceof SettingsExchangeError)) throw err;
    if (err.message.includes(SENTINEL)) stats.invariantViolations.push({ reason: 'sentinel leaked in QR error' });
    stats.rejectedTyped += 1;
  }
});

// 3. 100,000 malformed multipart frame sequences
const poolPayloads = Array.from({ length: 16 }, (_, k) => Uint8Array.from({ length: 450 + k * 60 }, (_, j) => (j * 31 + k * 7 + 1) & 0xff));
const poolChunks = poolPayloads.map((p) => encodeMultipart(p, { chunkChars: 180 }));
const poolConflicts = poolChunks.map((chunks) =>
  chunks.map((c) => {
    const p = parseChunk(c);
    const body = `${p.data[0] === 'A' ? 'B' : 'A'}${p.data.slice(1)}`;
    const crc = crc32Ascii(`${p.session}/${String(p.index)}/${String(p.total)}/${body}`).toString(16).padStart(8, '0');
    return `GPQ1/${p.session}/${String(p.index)}/${String(p.total)}/${crc}/${body}`;
  }),
);
const c3 = runCampaign('malformed_multipart_sequences', 0x47504d03, 100_000, (r, i, stats) => {
  const sIdx = i % poolChunks.length;
  const chunks = poolChunks[sIdx];
  const conflicts = poolConflicts[sIdx];
  const other = poolChunks[(sIdx + 1) % poolChunks.length];
  let clock = 1000;
  const a = new Assembler({ now: () => clock, maxAgeMs: 200 });
  a.add(chunks[0]);
  const mode = i % 6;
  try {
    if (mode === 0) {
      a.add(conflicts[0]);
    } else if (mode === 1) {
      a.add(other[0]);
    } else if (mode === 2) {
      clock = 900; // rollback
      a.add(chunks[1]);
    } else if (mode === 3) {
      clock = 1300; // expired
      a.add(chunks[1]);
    } else if (mode === 4) {
      a.add('GPQ1/bad/chunk');
    } else {
      a.add(chunks[1]);
    }
    stats.accepted += 1;
  } catch (err) {
    if (!(err instanceof QrExchangeError)) throw err;
    stats.rejectedTyped += 1;
  }
  if (mode === 0 || mode === 1 || mode === 4) {
    for (const c of chunks) a.add(c);
    const fin = a.add(chunks[0]);
    if (!fin.complete || fin.payload.length !== poolPayloads[sIdx].length) {
      stats.invariantViolations.push({ reason: 'rejected frame corrupted live session' });
    }
  }
});

// 4. 50,000 amount & decimal boundary cases
const amtTokens = [
  '0', '0.0', '00', '01', '-1', '+1', '1e0', '1e00', '1e01', '1e003', '2.014e18', '0.5e1', '0.5e01',
  '1.5e1', '1.55e1', '1e77', '1e78', '1e-1', '1.', '.5', '0.00000001', '0.000000001',
  '21000000', '21000000.00000001', String((1n << 256n) - 1n), String(1n << 256n),
  String((1n << 64n) - 1n), String(1n << 64n), '1_000', '1,000', 'Infinity', 'NaN', '', '1.2500',
];
const c4 = runCampaign('amount_decimal_boundaries', 0x47504104, 50_000, (r, i, stats) => {
  const base = pick(r, amtTokens);
  const s = r() < 0.35 ? `${base}${pick(r, ['0', '.', 'e', 'e0', '00', '1', ' ', '-'])}` : base;
  const scale = int(r, -2, 80);
  let handled = false;
  try {
    const d = parseDecimal(s, scale, 10n ** 77n);
    if (d.mantissa <= 0n || scale < 0 || scale > 77) stats.invariantViolations.push({ reason: 'invalid decimal accepted' });
    const units = toAtomic(d, scale);
    if (units <= 0n) stats.invariantViolations.push({ reason: 'non-positive atomic units' });
    handled = true;
    stats.accepted += 1;
  } catch (err) {
    if (!(err instanceof PaymentUriError)) throw err;
    stats.rejectedTyped += 1;
  }
  try {
    const n = parseEip681Number(s);
    if (n <= 0n || n > (1n << 256n) - 1n) stats.invariantViolations.push({ reason: 'eip681 overflow accepted' });
    if (/[eE]0[0-9]/.test(s)) stats.invariantViolations.push({ reason: 'leading-zero exponent accepted' });
    if (!handled) stats.accepted += 1;
  } catch (err) {
    if (!(err instanceof PaymentUriError)) throw err;
    if (!handled) stats.rejectedTyped += 1;
  }
  if (i % 10 === 0) {
    const ln = pick(r, [`lnbc500m1${'q'.repeat(60)}`, `lnbc15n1${'q'.repeat(60)}`, `lnbc11${'q'.repeat(60)}`]);
    const btcAmt = pick(r, ['1', '0.5', '0.000001']);
    try {
      const parsed = parseBitcoinUri(`bitcoin:${BTC_BECH32}?amount=${btcAmt}&lightning=${ln}`);
      if (ln.includes('500m1') && btcAmt !== '0.5') stats.invariantViolations.push({ reason: 'conflicting BOLT11 amount accepted' });
      if (ln.includes('15n1')) stats.invariantViolations.push({ reason: 'sub-satoshi BOLT11 accepted' });
      if (ln.includes('11q') && btcAmt !== '1') stats.invariantViolations.push({ reason: 'conflicting 1 BTC BOLT11 accepted' });
      void parsed;
    } catch (err) {
      if (!(err instanceof PaymentUriError)) throw err;
    }
  }
});

// 5. 50,000 Unicode & percent-encoding cases
const uChars = [
  'a', 'Z', '0', ' ', 'é', '漢', '😀', 'а', 'α',
  '\u0000', '\u000a', '\u001f', '\u007f', '\u00a0', '\u0600', '\u070f',
  '\u1680', '\u2000', '\u200b', '\u2028', '\u202e', '\u202f', '\u205f',
  '\u2060', '\ufeff', '\ufff9', '\ufffd', '\ud800', '\udfff', 'e\u0301', '%00', '%25', '%zz', '+',
];
const c5 = runCampaign('unicode_encoding_cases', 0x47504505, 50_000, (r, i, stats) => {
  const s = Array.from({ length: int(r, 0, 20) }, () => pick(r, uChars)).join('');
  try {
    if (i % 3 === 0) {
      const t = checkText(s, 128);
      if (t !== t.normalize('NFC') || /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\uFFFD]/u.test(t)) {
        stats.invariantViolations.push({ reason: 'unsafe Unicode accepted by checkText' });
      }
    } else if (i % 3 === 1) {
      const enc = pctEncode(s);
      if (pctDecode(enc) !== s) stats.invariantViolations.push({ reason: 'pctEncode/pctDecode round-trip mismatch' });
    } else {
      const dec = pctDecode(s);
      if (s.includes('+')) stats.invariantViolations.push({ reason: 'raw + accepted by pctDecode' });
      void dec;
    }
    stats.accepted += 1;
  } catch (err) {
    if (!(err instanceof PaymentUriError)) throw err;
    stats.rejectedTyped += 1;
  }
});

// 6. 25,000 malformed invoice fragment & link cases
const hostLabels = ['example', 'xn--bcher-kva', 'xn--a', 'localhost', '127', '0x7f', '0177', 'a-b', 'bad_host', '0', 'test'];
const markers = ['#gpi=v1.', '#GPI=V1.', '#Gpi=v1.', '#gpi=v2.', '#foo=v1.', ''];
const c6 = runCampaign('malformed_invoice_fragments', 0x47504906, 25_000, (r, _i, stats) => {
  const scheme = pick(r, ['https', 'http', 'HTTPS', 'ftp', 'javascript']);
  const userinfo = r() < 0.15 ? pick(r, ['user@', 'a:b@', '@']) : '';
  const host = `${pick(r, hostLabels)}.${pick(r, hostLabels)}`;
  const port = pick(r, ['', ':443', ':80', ':8443', ':65536', ':0']);
  const path = pick(r, ['', '/pay', '/./pay', '/../pay', '/pay/.', '/pay?x=1']);
  const marker = pick(r, markers);
  const fragBody = Array.from({ length: int(r, 0, 24) }, () => pick(r, 'ABCabc019-_=/+\u0000\u202e'.split(''))).join('');
  const link = `${scheme}://${userinfo}${host}${port}${path}${marker}${fragBody}`;
  const opts = r() < 0.25 ? { allowLocalDev: true } : {};
  try {
    const p = parseInvoiceLink(link, opts);
    if (!p.fragment.startsWith('#gpi=v1.')) {
      // Reserved PR #845 bug: invoice-link.ts currently uses /i on #gpi=v1.
      if (/^#gpi=v1\./i.test(marker)) {
        stats.knownReservedObservations += 1;
      } else {
        stats.invariantViolations.push({ reason: 'unexpected fragment marker accepted' });
      }
    }
    const u = new URL(link);
    if (u.hostname !== p.host || u.origin !== p.origin || u.username !== '' || u.password !== '' || u.search !== '') {
      stats.invariantViolations.push({ reason: 'browser URL parity violation' });
    }
    stats.accepted += 1;
  } catch (err) {
    if (!(err instanceof PaymentUriError)) throw err;
    stats.rejectedTyped += 1;
  }
});

// 7. 10,000 cross-session contamination cases
const c7 = runCampaign('cross_session_contamination', 0x47505307, 10_000, (r, i, stats) => {
  const idxA = i % poolChunks.length;
  const idxB = (i + 1 + Math.floor(r() * (poolChunks.length - 1))) % poolChunks.length;
  const aChunks = poolChunks[idxA];
  const bChunks = poolChunks[idxB];
  const asmA = new Assembler();
  const asmB = new Assembler();
  asmA.add(aChunks[0]);
  asmB.add(bChunks[0]);
  for (let k = 1; k < Math.max(aChunks.length, bChunks.length); k++) {
    if (k < bChunks.length) {
      try {
        asmA.add(bChunks[k]);
        stats.invariantViolations.push({ reason: 'cross-session chunk accepted by asmA' });
      } catch (err) {
        if (!(err instanceof QrExchangeError)) throw err;
        stats.rejectedTyped += 1;
      }
    }
    if (k < aChunks.length) {
      try {
        asmB.add(aChunks[k]);
        stats.invariantViolations.push({ reason: 'cross-session chunk accepted by asmB' });
      } catch (err) {
        if (!(err instanceof QrExchangeError)) throw err;
        stats.rejectedTyped += 1;
      }
    }
    if (k < aChunks.length) {
      const ra = asmA.add(aChunks[k]);
      if (ra.complete && ra.payload.length !== poolPayloads[idxA].length) {
        stats.invariantViolations.push({ reason: 'asmA payload length corrupted' });
      }
    }
    if (k < bChunks.length) {
      const rb = asmB.add(bChunks[k]);
      if (rb.complete && rb.payload.length !== poolPayloads[idxB].length) {
        stats.invariantViolations.push({ reason: 'asmB payload length corrupted' });
      }
    }
  }
  stats.accepted += 1;
});

const campaigns = [c1, c2, c3, c4, c5, c6, c7];
const totalIterations = campaigns.reduce((n, c) => n + c.iterations, 0);
const totalUnexpected = campaigns.reduce((n, c) => n + c.unexpectedErrors.length, 0);
const totalViolations = campaigns.reduce((n, c) => n + c.invariantViolations.length, 0);

const report = {
  mission: 'GP-INPUT-QA',
  timestampUtc: new Date().toISOString(),
  nodeVersion: process.version,
  platform: `${process.platform}-${process.arch}`,
  totalIterations,
  fetchAttempts,
  totalUnexpectedErrors: totalUnexpected,
  totalInvariantViolations: totalViolations,
  knownReservedNote: 'malformed_invoice_fragments records knownReservedObservations for uppercase #GPI=V1. marker owned by reserved open draft PR #845 (packages/payment-uri/src/invoice-link.ts).',
  campaigns,
};

mkdirSync(dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({
  totalIterations,
  fetchAttempts,
  totalUnexpectedErrors: totalUnexpected,
  totalInvariantViolations: totalViolations,
  summary: campaigns.map((c) => ({
    name: c.name,
    seed: c.seed,
    iterations: c.iterations,
    accepted: c.accepted,
    rejectedTyped: c.rejectedTyped,
    knownReservedObservations: c.knownReservedObservations,
    elapsedMs: c.elapsedMs,
    maxSingleOpMs: c.maxSingleOpMs,
    heapDeltaBytes: c.heapDeltaBytes,
  })),
}, null, 2));

if (fetchAttempts > 0 || totalUnexpected > 0 || totalViolations > 0) {
  process.exitCode = 1;
}
