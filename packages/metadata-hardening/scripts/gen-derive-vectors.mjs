// Generates test-vectors/mh-derive-v1.json: known-answer vectors for deriveInvoiceKeys and deriveChainKeys
// (MH-ID-1, MH-ID-2).
//
// Independent of the code under test: it never imports @ghostpay/metadata-hardening, @ghostpay/core-crypto or
// @noble/*. HKDF-SHA256 and secp256k1 come from node:crypto (OpenSSL), so the expected values are not derived from
// the implementation they check. The derivation is restated below from the spec and src/derive.ts.
//
//   node scripts/gen-derive-vectors.mjs           # from packages/metadata-hardening: rewrite the JSON
//   node scripts/gen-derive-vectors.mjs --check   # exit 1 unless the committed JSON equals a fresh run
//
// Deterministic: no timestamps, no randomness, no tool versions in the output, so --check is an exact comparison.
// The seeds are public test patterns. NO REAL KEYS: never fund anything derived from them.
import { createECDH, createHash, hkdfSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const OUT = new URL('../test-vectors/mh-derive-v1.json', import.meta.url);
/** secp256k1 group order n (SEC 2, section 2.4.1). */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** Compressed generator point G (SEC 2): self-check that OpenSSL's curve is the one meant. */
const G_COMPRESSED = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const U32_MAX = 0xffffffff;

function check(ok, what) {
  if (!ok) throw new Error(`generator self-check failed: ${what}`);
}

function u32be(n) {
  check(Number.isInteger(n) && n >= 0 && n <= U32_MAX, 'u32 range');
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/** info = label || 0x00 || role || 0x00 || chainPart || indexPart; `null` means "absent". */
function info(role, chainId, index) {
  const label = chainId === null ? 'ghostpay/mh/id/v1' : 'ghostpay/mh/chain/v1';
  const chainPart = chainId === null ? Buffer.of(0) : Buffer.concat([Buffer.of(1), u32be(chainId)]);
  const indexPart = index === null ? Buffer.of(0) : Buffer.concat([Buffer.of(1), u32be(index)]);
  return Buffer.concat([Buffer.from(label, 'ascii'), Buffer.of(0), Buffer.from(role, 'ascii'), Buffer.of(0), chainPart, indexPart]);
}

/** First `count` scalars in [1, n-1] of block_j = HKDF-SHA256(IKM = seed, salt = 32 zero bytes, info || u32be(j), 32). */
function scalars(seed, inf, count) {
  const out = [];
  for (let j = 0; out.length < count; j++) {
    const block = Buffer.from(hkdfSync('sha256', seed, Buffer.alloc(32), Buffer.concat([inf, u32be(j)]), 32));
    const v = BigInt(`0x${block.toString('hex')}`);
    if (v >= 1n && v < N) out.push(block);
  }
  return out;
}

function publicKey(scalar) {
  const ecdh = createECDH('secp256k1');
  ecdh.setPrivateKey(scalar);
  return ecdh.getPublicKey('hex', 'compressed');
}

function stealthMeta(seed, chainId, index) {
  const [spend, view] = scalars(seed, info('stealth', chainId, index), 2);
  check(!spend.equals(view), 'spend != view (core-crypto KEY_REUSE)');
  const meta = `st:eth:0x${publicKey(spend)}${publicKey(view)}`;
  check(meta.length === 141, 'meta-address length');
  return meta;
}

/** Signer = first scalar of its own 'signer' stream, scoped by the signer mode. */
function signerPublicKey(seed, signerMode, chainId, index) {
  const scope = { 'per-invoice': [chainId, index], 'per-chain': [chainId, null], 'long-lived': [null, null] }[signerMode];
  check(scope !== undefined, 'signer mode');
  const [g] = scalars(seed, info('signer', scope[0], scope[1]), 1);
  return publicKey(g);
}

function build() {
  check(publicKey(Buffer.from('01'.padStart(64, '0'), 'hex')) === G_COMPRESSED, 'OpenSSL secp256k1 generator');
  const seeds = {
    s32: Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)),
    s64: createHash('sha512').update('ghostpay/mh/derive-v1/test-seed-64', 'ascii').digest(),
  };
  // Indices: 0 and 1 (smallest), 258 and 0x01020304 (byte order visible), 2^32-1 (largest u32).
  const plan = [
    { seed: 's32', indices: [0, 1, 258, 0x01020304, U32_MAX], chains: [null, 31337, 11155111, 84532] },
    { seed: 's64', indices: [0, 0x01020304], chains: [null, 84532] },
  ];
  const invoice = [];
  for (const { seed, indices, chains } of plan) {
    for (const index of indices) {
      for (const chainId of chains) {
        const modes = chainId === null ? ['per-invoice', 'long-lived'] : ['per-invoice', 'per-chain', 'long-lived'];
        for (const signerMode of modes) {
          invoice.push({
            seed,
            index,
            chainId,
            signerMode,
            metaAddress: stealthMeta(seeds[seed], chainId, index),
            signerPublicKey: signerPublicKey(seeds[seed], signerMode, chainId, index),
          });
        }
      }
    }
  }
  // deriveChainKeys: the chain-level key k_c of the spec, with the invoice index absent from the info.
  const chain = [];
  for (const seed of Object.keys(seeds)) {
    for (const chainId of [31337, 11155111, 84532]) {
      chain.push({
        seed,
        chainId,
        metaAddress: stealthMeta(seeds[seed], chainId, null),
        signerPublicKey: signerPublicKey(seeds[seed], 'per-chain', chainId, null),
      });
    }
  }
  return {
    name: 'mh-derive-v1',
    about: 'Known-answer vectors for @ghostpay/metadata-hardening deriveInvoiceKeys and deriveChainKeys (MH-ID-1, MH-ID-2). Test values only: never fund anything derived from these seeds.',
    generator: 'packages/metadata-hardening/scripts/gen-derive-vectors.mjs: node:crypto HKDF and secp256k1 only; never imports the package, core-crypto or @noble',
    derivation: [
      'info(role, chain, index) = label || 0x00 || role || 0x00 || chainPart || indexPart (label and role in ASCII)',
      "label = 'ghostpay/mh/id/v1' without a chain, 'ghostpay/mh/chain/v1' with one",
      'chainPart = 0x00 without a chain, else 0x01 || u32be(chainId); indexPart = 0x00 without an index, else 0x01 || u32be(index)',
      'block_j = HKDF-SHA256(IKM = seed, salt = 32 zero bytes, info = info(...) || u32be(j), L = 32) for j = 0, 1, ...',
      'scalars: blocks read big-endian, kept when 1 <= v < n (secp256k1 group order), skipped otherwise',
      "stealth keys: spend = 1st, view = 2nd scalar of info('stealth', chain, index); metaAddress = 'st:eth:0x' || spendPub || viewPub (33-byte compressed, lowercase hex)",
      "signerPublicKey = 1st scalar of info('signer', chain, index) for per-invoice, info('signer', chain, none) for per-chain, info('signer', none, none) for long-lived",
      'chainId null = option not set (chain-agnostic keys)',
      "chain (deriveChainKeys): stealth keys of info('stealth', chain, none), index absent, and the per-chain signer",
    ],
    seeds: Object.fromEntries(Object.entries(seeds).map(([k, v]) => [k, v.toString('hex')])),
    invoice,
    chain,
  };
}

/** Two-space JSON with one vector object per line, so a diff names the vector that changed. */
function format(doc) {
  const keys = Object.keys(doc);
  const body = keys.map((k, i) => {
    const v = doc[k];
    const comma = i < keys.length - 1 ? ',' : '';
    if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'object') {
      return `  ${JSON.stringify(k)}: [\n${v.map((item) => `    ${JSON.stringify(item)}`).join(',\n')}\n  ]${comma}`;
    }
    return `  ${JSON.stringify(k)}: ${JSON.stringify(v, null, 2).replace(/\n/g, '\n  ')}${comma}`;
  });
  return `{\n${body.join('\n')}\n}\n`;
}

const text = format(build());
if (process.argv.includes('--check')) {
  let committed = '';
  try {
    committed = readFileSync(OUT, 'utf8');
  } catch {
    // reported below as a mismatch
  }
  if (committed !== text) {
    console.error('test-vectors/mh-derive-v1.json differs from a fresh run: regenerate with node scripts/gen-derive-vectors.mjs and investigate, never hand-edit');
    process.exit(1);
  }
  console.log('OK: test-vectors/mh-derive-v1.json equals a fresh run of the generator');
} else {
  writeFileSync(OUT, text);
  console.log(`wrote test-vectors/mh-derive-v1.json`);
}
