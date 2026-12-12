// Shared benchmark suite (Node + browser). Synthetic, deterministic keys and timestamps only.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { deriveStealthPayment, deriveStealthSecret, encodeMetaAddress, generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { SecretBox } from '@ghostpay/secret-box';
import {
  EphemeralTestReceiptIssuanceRegistry,
  createInvoiceFieldAttestation,
  createKeyPossession,
  createStealthReceipt,
  presentInvoiceFields,
  verifyStatement,
} from '../dist/index.js';

const NOW = 1_800_000_000;
const hex = (b) => `0x${bytesToHex(b)}`;
const CHALLENGE = `0x${'ab'.repeat(32)}`;
const AUDIENCE = 'verifier.example';
const CTX = { audience: AUDIENCE, challenge: CHALLENGE, issuedAt: NOW - 10, expiresAt: NOW + 600 };
const sk = (n) => {
  const k = new Uint8Array(32);
  k[31] = n;
  return k;
};
const box = (b) => SecretBox.copyOf(b, { wipeSource: false });
const pubHex = (n) => hex(secp256k1.getPublicKey(sk(n), true));

function seededRng(seed) {
  let counter = 0;
  return {
    getRandomValues(array) {
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      let off = 0;
      while (off < view.length) {
        const block = sha256(utf8ToBytes(`${seed}:${counter++}`));
        const n = Math.min(block.length, view.length - off);
        view.set(block.subarray(0, n), off);
        off += n;
      }
      return array;
    },
  };
}

function vctx(statement, expectations) {
  return {
    statement,
    audience: AUDIENCE,
    challenge: CHALLENGE,
    nowSec: NOW,
    challengeIssuedAtSec: NOW - 10,
    maxAgeSec: 3600,
    replay: { policy: 'reusable-evidence' },
    expectations,
  };
}

function stealthFixture() {
  const rng = seededRng('bench-s1');
  const keys = generateKeySet(rng);
  const pay = deriveStealthPayment(encodeMetaAddress(keys), rng);
  const ephemeralPublicKey = hex(pay.ephemeralPublicKey);
  const secretScalar = deriveStealthSecret(
    { schemeId: 1n, stealthAddress: pay.stealthAddress, ephemeralPublicKey, metadata: hex(pay.metadataPrefix) },
    keys,
  );
  return {
    viewingSecret: box(Uint8Array.from(unsafeRevealSecret(keys.viewingSecret))),
    stealthSecret: box(Uint8Array.from(unsafeRevealSecret(secretScalar))),
    acknowledgeSpendKeyExposureRisk: true,
    spendingPublicKey: hex(keys.spendingPublicKey),
    viewingPublicKey: hex(keys.viewingPublicKey),
    chainId: 11155111,
    txHash: hex(sha256(utf8ToBytes('bench-s1:tx'))),
    logIndex: 3,
    ephemeralPublicKey,
    context: CTX,
  };
}

const ISSUER = box(sk(21));
const HOLDER = box(sk(22));
function syntheticLeaves(n) {
  const leaves = [];
  for (let i = 0; i < n; i++) {
    const path = `field${String(i).padStart(3, '0')}`;
    leaves.push({ path, value: i % 3 === 0 ? `value-${i}` : i % 3 === 1 ? i * 1000 : i % 2 === 0 });
  }
  return leaves;
}
const INVOICE_DIGEST = hex(sha256(utf8ToBytes('bench-s2:invoice')));

function attest(leaves) {
  return createInvoiceFieldAttestation({
    issuerSecret: ISSUER,
    holderPublicKey: pubHex(22),
    invoiceDigest: INVOICE_DIGEST,
    leaves,
    issuedAt: NOW - 20,
    expiresAt: NOW + 86_400,
  });
}
const present = (c, select) =>
  presentInvoiceFields({ attestation: c.attestation, openings: c.openings, select, holderSecret: HOLDER, context: CTX });

function tamper(text, fn) {
  const o = JSON.parse(text);
  fn(o.body);
  return JSON.stringify(o);
}

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  return { min: s[0], median: (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2, p95: q(0.95), max: s[s.length - 1] };
}

/** Sync-or-async op timing. heap() returns used heap bytes or null. */
async function measure(name, op, { warmup, n, heap, bytes }) {
  for (let i = 0; i < warmup; i++) await op();
  const h0 = heap();
  const samples = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    await op();
    samples.push(performance.now() - t0);
  }
  const h1 = heap();
  return { name, n, warmup, ...stats(samples), envelopeBytes: bytes ?? null, heapDeltaBytes: h0 === null || h1 === null ? null : h1 - h0 };
}

export async function runSuite({ warmup = 20, n = 200, heap = () => null } = {}) {
  const opts = { warmup, n, heap };
  const rows = [];
  const bytesOf = (t) => new TextEncoder().encode(t).length;
  const mustValid = async (text, ctx, label) => {
    const r = await verifyStatement(text, ctx);
    if (r.status !== 'valid') throw new Error(`ASSERT FAIL: ${label} expected valid, got ${r.status}/${r.reason}`);
  };
  const mustNotValid = async (text, ctx, label) => {
    const r = await verifyStatement(text, ctx);
    if (r.status === 'valid') throw new Error(`ASSERT FAIL: ${label} tampered envelope verified valid`);
    return `${r.status}/${r.reason}`;
  };
  const tampered = {};

  // S1
  const s1 = stealthFixture();
  const s1Env = await createStealthReceipt({ ...s1, registry: new EphemeralTestReceiptIssuanceRegistry() });
  const s1Ctx = vctx('ghostpay.sd.stealth-receipt', { chainId: s1.chainId, evidence: { mode: 'crypto-only' } });
  await mustValid(s1Env, s1Ctx, 'S1');
  tampered.S1 = await mustNotValid(tamper(s1Env, (b) => { b.facts.logIndex += 1; }), s1Ctx, 'S1');
  rows.push(await measure('S1 create', // Fresh registry per call: the bounded in-memory one would fill up over the timing iterations.
    () => createStealthReceipt({ ...s1, registry: new EphemeralTestReceiptIssuanceRegistry() }), { ...opts, bytes: bytesOf(s1Env) }));
  rows.push(await measure('S1 verify', () => mustValid(s1Env, s1Ctx, 'S1'), { ...opts, bytes: bytesOf(s1Env) }));

  // S2
  for (const leafCount of [8, 32, 120]) {
    const leaves = syntheticLeaves(leafCount);
    const select = leaves.slice(0, 4).map((l) => l.path);
    const c = attest(leaves);
    const env = present(c, select);
    const ctx = vctx('ghostpay.sd.invoice-fields', { issuerPublicKey: pubHex(21), requiredPaths: select });
    await mustValid(env, ctx, `S2-${leafCount}`);
    tampered[`S2-${leafCount}`] = await mustNotValid(
      tamper(env, (b) => { b.disclosures[0].value = 'tampered'; }),
      ctx,
      `S2-${leafCount}`,
    );
    const b = bytesOf(env);
    rows.push(await measure(`S2 L=${leafCount} attest (issuer)`, () => attest(leaves), { ...opts, bytes: null }));
    rows.push(await measure(`S2 L=${leafCount} present k=4 (holder)`, () => present(c, select), { ...opts, bytes: b }));
    rows.push(await measure(`S2 L=${leafCount} verify k=4`, () => mustValid(env, ctx, `S2-${leafCount}`), { ...opts, bytes: b }));
  }

  // S3
  const s3Env = createKeyPossession(ISSUER, CTX);
  const s3Ctx = vctx('ghostpay.sd.key-possession', {});
  await mustValid(s3Env, s3Ctx, 'S3');
  tampered.S3 = await mustNotValid(tamper(s3Env, (b) => { b.address = `0x${'22'.repeat(20)}`; }), s3Ctx, 'S3');
  rows.push(await measure('S3 create', () => createKeyPossession(ISSUER, CTX), { ...opts, bytes: bytesOf(s3Env) }));
  rows.push(await measure('S3 verify', () => mustValid(s3Env, s3Ctx, 'S3'), { ...opts, bytes: bytesOf(s3Env) }));

  return { rows, tampered };
}

export function toMarkdown(rows) {
  const f = (x) => x.toFixed(3);
  const lines = ['| op | min ms | median ms | p95 ms | max ms | envelope bytes | heap delta bytes |', '|---|---:|---:|---:|---:|---:|---:|'];
  for (const r of rows) {
    lines.push(`| ${r.name} | ${f(r.min)} | ${f(r.median)} | ${f(r.p95)} | ${f(r.max)} | ${r.envelopeBytes ?? '-'} | ${r.heapDeltaBytes ?? 'n/a'} |`);
  }
  return lines.join('\n');
}
