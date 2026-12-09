#!/usr/bin/env node
// GP-ZK-FINAL campaign: light pool-sdk fuzz (malformed arithmetic and wire serialization).
// Original work for GhostPay (UNLICENSED).
//
// Differential fuzzing of the BUILT production SDK (packages/pool-sdk/dist) against references written here from
// the specification and the functions' documented contracts. No expectation is computed by calling the production
// function under test. A disagreement is a FINDING: it is recorded (deduplicated by function, input class, expected
// and actual outcome, with the first and the smallest reproducing case) and the campaign keeps going.
//
// Sub-campaign "malformed-arithmetic" (case i = new Rng(seed, i)):
//   maxFee(value, bps)             vs floor(value*bps/10000) (checked by r*10^4 <= v*b < (r+1)*10^4, and lib/oracle feeCap)
//                                  and PoolSdkError INVALID_INPUT for negative / bps > 10000 / non-bigint arguments.
//   inField(x), assertField(x)     vs typeof x === 'bigint' && 0 <= x < P (P from lib/circuit.mjs, cross-checked with
//                                  @noble/curves bn254 Fr). nullifierHash / poseidonT3 exercise assertField publicly.
//   assertValue(v), planDeposit    vs 0 < v <= 2^128-1, through a stub WithSeed (guard reached or not); 1 in 50 valid
//                                  values runs the full plan against node:crypto HKDF + poseidon-lite + a hand-built
//                                  deposit(uint256,uint256) calldata.
//   parseChainId(v)                vs typeof v === 'number' && v in {31337, 11155111, 84532}, else WRONG_CHAIN.
//   parseAddress(v)                vs "0x" + exactly 40 ASCII hex digits, output = independent EIP-55 checksum
//                                  (keccak_256 from @noble/hashes, self-tested on the EIP-55 vectors).
// Sub-campaign "serialization" (case j = new Rng(seed, 2^30 + j)):
//   withdrawalToWire / parseWithdrawalWire round trips and JSON-level structural mutations (missing / extra /
//   duplicate / prototype keys, wrong types, non-canonical decimals, out-of-range integers, malformed addresses and
//   announce hex) vs a hand-written strict parser.
//   proofToWire / parseProofWire / toCalldataProof round trips and mutations vs a hand-written parser and the
//   INTERFACE.md section 4 G2 swap. Proof coordinates are BN254 base-field elements (bound Q); public signals are
//   scalar-field elements (bound P).
//   contextOf / encodeWithdrawal vs a hand-written abi.encode((address,address,uint256,address,uint256,address,bytes),
//   uint256) + keccak_256 mod P (encoder adapted from settlement.mjs, not imported).
//   buildSpPayAnnounce vs an independent ERC-5564 scheme-1 receiver-side derivation (viewing key x R) and canonical
//   abi.encode(bytes,bytes); validateSpPayAnnounce vs a hand-written validator of the contract's _decodeAnnounce rules
//   plus the SDK's documented canonical-encoding requirement.
//
// Usage: node scripts/zk-qualification/fuzz-sdk-light.mjs [--seed N] [--scale F | --a N --b N] [--out file]
//        [--checkpoint file] [--restart] [--replay malformed-arithmetic:<i> | serialization:<j>]
import { createHash, hkdfSync } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { bn254, bn254_Fr } from '@noble/curves/bn254.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import ts from 'typescript';
import { H, P, ROOT } from './lib/circuit.mjs';
import { feeCap } from './lib/oracle.mjs';
import { Rng } from './lib/rng.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] !== undefined && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']] : acc), []));
const SEED = Number(args.seed ?? 20261209);
if (!Number.isInteger(SEED) || SEED < 0 || SEED > 0xffffffff) throw new Error('--seed must be a uint32');
const SCALE = Number(args.scale ?? 1);
const TARGET = { A: Number(args.a ?? Math.round(1_000_000 * SCALE)), B: Number(args.b ?? Math.round(100_000 * SCALE)) };
const OUT = args.out ?? join(ROOT, 'docs/qualification/gp-zk-final/evidence/fuzz-sdk-light.json');
const CKPT = args.checkpoint ?? OUT.replace(/\.json$/, '') + '.checkpoint.json';
const SUBNAME = { A: 'malformed-arithmetic', B: 'serialization' };
const B_BASE = 0x40000000; // serialization case j uses Rng stream 2^30 + j, disjoint from malformed-arithmetic streams

const sdk = await import(join(ROOT, 'packages/pool-sdk/dist/index.js'));
const fieldMod = await import(join(ROOT, 'packages/pool-sdk/dist/field.js'));
const cc = await import(join(ROOT, 'packages/core-crypto/dist/index.js'));

// ---------------------------------------------------------------- constants (independent of the SDK) ----------
const Q = bn254.fields.Fp.ORDER; // BN254 base field: proof coordinates
const U256 = 1n << 256n;
const MAXV = (1n << 128n) - 1n;
const N_SECP = secp256k1.Point.Fn.ORDER;
const POOL_IDS = [31337, 11155111, 84532];
const BPS = 10_000n;

// ---------------------------------------------------------------- byte / hex helpers --------------------------
const HEXCH = '0123456789abcdef';
const toHex = (b) => {
  let s = '';
  for (let i = 0; i < b.length; i++) s += HEXCH[b[i] >> 4] + HEXCH[b[i] & 15];
  return s;
};
const isHexCode = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const hexVal = (c) => (c <= 57 ? c - 48 : c <= 70 ? c - 55 : c - 87);
/** Strict "0x" + even-length ASCII hex to bytes, or null. */
function strictHex(s) {
  if (typeof s !== 'string' || s.length < 2 || s.charCodeAt(0) !== 48 || s.charCodeAt(1) !== 120 || (s.length - 2) % 2 !== 0) return null;
  const out = new Uint8Array((s.length - 2) / 2);
  for (let i = 0; i < out.length; i++) {
    const a = s.charCodeAt(2 + 2 * i);
    const b = s.charCodeAt(3 + 2 * i);
    if (!isHexCode(a) || !isHexCode(b)) return null;
    out[i] = hexVal(a) * 16 + hexVal(b);
  }
  return out;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const word = (x) => {
  const out = new Uint8Array(32);
  let v = BigInt(x);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
};
const bytesToBig = (b) => {
  let r = 0n;
  for (const x of b) r = (r << 8n) | BigInt(x);
  return r;
};
const readWord = (b, off) => bytesToBig(b.subarray(off, off + 32));
const ceil32 = (n) => Math.ceil(n / 32) * 32;
const padTo32 = (b) => concat(b, new Uint8Array(ceil32(b.length) - b.length));
const u32be = (n) => Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const keccakBig = (b) => bytesToBig(keccak_256(b));

// ---------------------------------------------------------------- reference implementations --------------------
/** EIP-55 checksum of a 40-char lowercase hex body (https://eips.ethereum.org/EIPS/eip-55). */
function eip55(lowerBody) {
  const h = keccak_256(ascii(lowerBody));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const c = lowerBody[i];
    const nib = i % 2 === 0 ? h[i >> 1] >> 4 : h[i >> 1] & 15;
    out += c >= 'a' && c <= 'f' && nib >= 8 ? c.toUpperCase() : c;
  }
  return out;
}
const ZERO_ADDR = '0x' + '0'.repeat(40);
const SENTINEL_LOWER = 'ee'.repeat(20);
const SENTINEL = eip55(SENTINEL_LOWER);

/** Address field: "0x" + 40 ASCII hex digits in any case (no checksum enforcement); value = EIP-55 form. */
function refAddr(v) {
  if (typeof v !== 'string' || v.length !== 42 || v.charCodeAt(0) !== 48 || v.charCodeAt(1) !== 120) return null;
  for (let i = 2; i < 42; i++) if (!isHexCode(v.charCodeAt(i))) return null;
  return eip55(v.slice(2).toLowerCase());
}
const isMixedCase = (s) => s.slice(2) !== s.slice(2).toLowerCase() && s.slice(2) !== s.slice(2).toUpperCase();

/** Canonical decimal (ASCII digits, no sign, no leading zero) strictly below `bound`, or null. */
function refDec(v, bound) {
  if (typeof v !== 'string' || v.length === 0) return null;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  if (v.length > 1 && v.charCodeAt(0) === 48) return null;
  const x = BigInt(v);
  return x < bound ? x : null;
}

/** Announce field of the withdrawal wire: "0x" + 0..2048 bytes of hex (SDK cap), returned unchanged. */
function refAnnounceField(v) {
  const b = strictHex(v);
  return b !== null && b.length <= 2048 ? v : null;
}

const W_FIELDS = ['recipient', 'relayer', 'relayerFee', 'feeTo', 'deadline', 'aspPublisher', 'announce'];
const ADDR_FIELDS = ['recipient', 'relayer', 'feeTo', 'aspPublisher'];
const DEC_FIELDS = ['relayerFee', 'deadline'];

/** Strict withdrawal-wire parse (unknown keys ignored, as the relayer's own body parser does). */
function refParseWithdrawal(o) {
  if (typeof o !== 'object' || o === null) return null;
  const announce = refAnnounceField(o['announce']);
  if (announce === null) return null;
  const out = {};
  for (const k of W_FIELDS) {
    if (k === 'announce') out[k] = announce;
    else if (DEC_FIELDS.includes(k)) out[k] = refDec(o[k], U256);
    else out[k] = refAddr(o[k]);
    if (out[k] === null) return null;
  }
  return out;
}
const refWire = (w) => ({ recipient: w.recipient, relayer: w.relayer, relayerFee: w.relayerFee.toString(), feeTo: w.feeTo, deadline: w.deadline.toString(), aspPublisher: w.aspPublisher, announce: w.announce });

/** Strict proof-wire parse: coordinates < Q (BN254 base field), public signals < P. Records whether any coordinate is in [P, Q). */
function refParseProof(o, n, tags) {
  if (typeof o !== 'object' || o === null) return null;
  const pair = (r) => {
    if (!Array.isArray(r) || r.length !== 2) return null;
    const a = refDec(r[0], Q);
    const b = refDec(r[1], Q);
    if (a === null || b === null) return null;
    if (a >= P || b >= P) tags.add('coord-in-[P,Q)');
    return [a, b];
  };
  const pA = pair(o['pA']);
  const pC = pair(o['pC']);
  const pB = o['pB'];
  if (pA === null || pC === null || !Array.isArray(pB) || pB.length !== 2) return null;
  const b0 = pair(pB[0]);
  const b1 = pair(pB[1]);
  const ps = o['pubSignals'];
  if (b0 === null || b1 === null || !Array.isArray(ps) || ps.length !== n) return null;
  const pubSignals = [];
  for (let i = 0; i < n; i++) {
    const v = refDec(ps[i], P);
    if (v === null) return null;
    pubSignals.push(v);
  }
  return { pA, pB: [b0, b1], pC, pubSignals };
}
const refProofWire = (p) => ({ pA: p.pA.map((x) => x.toString()), pB: p.pB.map((r) => r.map((x) => x.toString())), pC: p.pC.map((x) => x.toString()), pubSignals: p.pubSignals.map((x) => x.toString()) });
/** snarkjs layout from a calldata proof (INTERFACE.md section 4, inverse of the G2 swap), projective z = 1. */
const refSnark = (p) => ({ pi_a: [p.pA[0].toString(), p.pA[1].toString(), '1'], pi_b: [[p.pB[0][1].toString(), p.pB[0][0].toString()], [p.pB[1][1].toString(), p.pB[1][0].toString()], ['1', '0']], pi_c: [p.pC[0].toString(), p.pC[1].toString(), '1'] });

/** snarkjs proof to calldata per INTERFACE.md section 4: uses elements [0], [1] only; swaps G2 coordinates. */
function refCalldata(proof, pubs, n, tags) {
  if (typeof proof !== 'object' || proof === null) return null;
  const a = proof.pi_a;
  const b = proof.pi_b;
  const c = proof.pi_c;
  if (!Array.isArray(a) || a.length < 2 || !Array.isArray(c) || c.length < 2 || !Array.isArray(b) || b.length < 2) return null;
  if (!Array.isArray(b[0]) || b[0].length < 2 || !Array.isArray(b[1]) || b[1].length < 2) return null;
  if (!Array.isArray(pubs) || pubs.length !== n) return null;
  const co = (s) => {
    const v = refDec(s, Q);
    if (v !== null && v >= P) tags.add('coord-in-[P,Q)');
    return v;
  };
  const vals = [co(a[0]), co(a[1]), co(b[0][1]), co(b[0][0]), co(b[1][1]), co(b[1][0]), co(c[0]), co(c[1])];
  if (vals.some((v) => v === null)) return null;
  const pubSignals = [];
  for (let i = 0; i < n; i++) {
    const v = refDec(pubs[i], P);
    if (v === null) return null;
    pubSignals.push(v);
  }
  return { pA: [vals[0], vals[1]], pB: [[vals[2], vals[3]], [vals[4], vals[5]]], pC: [vals[6], vals[7]], pubSignals };
}

/** abi.encode(Withdrawal) tuple body (adapted from settlement.mjs encodeWithdrawalAndScope). */
function refTuple(w) {
  const ann = strictHex(w.announce);
  const addrWord = (a) => word(BigInt(a));
  return concat(addrWord(w.recipient), addrWord(w.relayer), word(w.relayerFee), addrWord(w.feeTo), word(w.deadline), addrWord(w.aspPublisher), word(224n), word(BigInt(ann.length)), padTo32(ann));
}
const refEncodeWithdrawal = (w) => '0x' + toHex(concat(word(32n), refTuple(w)));
const refContext = (w, scope) => keccakBig(concat(word(64n), word(scope), refTuple(w))) % P;

/** abi.encode(bytes a, bytes b). */
const encBytesPair = (a, b) => {
  const pa = padTo32(a);
  return concat(word(64n), word(BigInt(96 + pa.length)), word(BigInt(a.length)), pa, word(BigInt(b.length)), padTo32(b));
};
/** Canonical abi.encode(bytes, bytes) decode: null unless `bytes` equals encBytesPair of its own contents. */
function refDecodeBytesPair(bytes) {
  if (bytes.length < 128 || readWord(bytes, 0) !== 64n) return null;
  const len1 = readWord(bytes, 64);
  if (len1 > BigInt(bytes.length)) return null;
  const l1 = Number(len1);
  const off2 = 96 + ceil32(l1);
  if (readWord(bytes, 32) !== BigInt(off2) || bytes.length < off2 + 32) return null;
  const len2 = readWord(bytes, off2);
  if (len2 > BigInt(bytes.length)) return null;
  const l2 = Number(len2);
  if (bytes.length !== off2 + 32 + ceil32(l2)) return null;
  for (let i = 96 + l1; i < off2; i++) if (bytes[i] !== 0) return null;
  for (let i = off2 + 32 + l2; i < bytes.length; i++) if (bytes[i] !== 0) return null;
  return [bytes.slice(96, 96 + l1), bytes.slice(off2 + 32, off2 + 32 + l2)];
}
const MARK_ERC20 = 'a9059cbb';
const MARK_NATIVE = 'eeeeeeee';
const validNet = (v) => typeof v === 'bigint' && v > 0n && v <= MAXV;
/** validateSpPayAnnounce reference: contract _decodeAnnounce rules + canonical encoding + documented expectedAsset rules. */
function refValidateAnnounce(announce, net, expectedAsset) {
  if (!validNet(net)) return null;
  const bytes = strictHex(announce);
  if (bytes === null || bytes.length === 0) return null;
  const pair = refDecodeBytesPair(bytes);
  if (pair === null) return null;
  const [key, meta] = pair;
  if (key.length !== 33 || (key[0] !== 2 && key[0] !== 3) || meta.length !== 57) return null;
  const marker = toHex(meta.subarray(1, 5));
  const assetLower = toHex(meta.subarray(5, 25));
  const amount = bytesToBig(meta.subarray(25, 57));
  let exp = null;
  if (expectedAsset !== undefined) {
    exp = refAddr(expectedAsset);
    if (exp === null) return null; // a malformed expected asset must be refused (documented INVALID_INPUT)
  }
  if (marker === MARK_NATIVE) {
    if (assetLower !== SENTINEL_LOWER) return null;
    if (exp !== null && exp !== ZERO_ADDR) return null;
  } else if (marker === MARK_ERC20) {
    if (assetLower === '0'.repeat(40) || assetLower === SENTINEL_LOWER) return null;
    if (exp !== null && exp !== eip55(assetLower)) return null;
  } else return null;
  if (amount !== net) return null;
  return { ephemeralPublicKey: '0x' + toHex(key), metadata: '0x' + toHex(meta), marker: '0x' + marker, asset: eip55(assetLower), amount };
}

/** deriveNoteSecrets as implemented (HKDF Extract+Expand with empty salt; see GPZK-01), via node:crypto (OpenSSL). */
const NOTE_SALT = ascii('ghostpay/shielded-pool/v1');
function refDerive(seed, chainId, poolLower, index) {
  const info = concat(u32be(chainId), strictHex('0x' + poolLower));
  const poolSeed = new Uint8Array(hkdfSync('sha256', seed, NOTE_SALT, info, 32));
  const expand = (tag) => {
    for (let ctr = 0; ctr < 256; ctr++) {
      const inf = concat(ascii(tag), u32be(index), ctr === 0 ? new Uint8Array(0) : Uint8Array.of(ctr));
      const v = bytesToBig(new Uint8Array(hkdfSync('sha256', poolSeed, new Uint8Array(0), inf, 64))) % P;
      if (v !== 0n) return v;
    }
    throw new Error('reference derivation exhausted');
  };
  return { n: expand('n'), s: expand('s') };
}
const SEL_DEPOSIT = toHex(keccak_256(ascii('deposit(uint256,uint256)')).subarray(0, 4));

/** ERC-5564 scheme 1 (ADR-0001 hashing), receiver side: from the viewing secret and the announced R. */
function refStealthFromReceiver(viewPriv, spendPub, ephemeral) {
  const S = secp256k1.getSharedSecret(viewPriv, ephemeral, true);
  const sh = keccak_256(S);
  const h = bytesToBig(sh) % N_SECP;
  const q = secp256k1.Point.fromBytes(spendPub).add(secp256k1.Point.BASE.multiply(h));
  const addr = keccak_256(q.toBytes(false).subarray(1)).subarray(12);
  return { tag: sh[0], address: eip55(toHex(addr)) };
}

// ---------------------------------------------------------------- generators ------------------------------------
const edgeCache = new Map();
/** Same policy as Rng.edgy (half boundary candidates, half uniform) with the candidate list cached per range. */
function edgy(rng, lo, hi) {
  if (rng.bool()) {
    const key = `${lo}:${hi}`;
    let c = edgeCache.get(key);
    if (c === undefined) {
      c = [lo, hi];
      if (hi > lo) c.push(lo + 1n, hi - 1n);
      for (let k = 0n; 1n << k <= hi && k <= 300n; k++) {
        for (const d of [-1n, 0n, 1n]) {
          const v = (1n << k) + d;
          if (v >= lo && v <= hi) c.push(v);
        }
      }
      edgeCache.set(key, c);
    }
    return c[rng.int(c.length)];
  }
  return lo + rng.below(hi - lo + 1n);
}
/** A bigint near an interesting boundary (0, P, Q, 2^128, 2^256), random, or negative. */
function bigEdge(rng) {
  const d = BigInt(rng.int(4));
  switch (rng.int(16)) {
    case 0: return d;
    case 1: return P - 2n + d;
    case 2: return (1n << 128n) - 2n + d;
    case 3: return U256 - 2n + d;
    case 4: return Q - 2n + d;
    case 5: return -1n - d;
    case 6: return -(P - 1n + d);
    case 7: return -rng.bits(1 + rng.int(256));
    case 8:
    case 9: return rng.below(P);
    case 10: return rng.bits(1 + rng.int(256));
    case 11: return rng.bits(257 + rng.int(64));
    case 12: return edgy(rng, 0n, P - 1n);
    case 13: return edgy(rng, 0n, U256 - 1n);
    case 14: return edgy(rng, P, U256 - 1n);
    default: return rng.below(1n << 64n);
  }
}
const UNI = ['\u0000', '\t', '\n', '\r', ' ', ' ', ' ', ' ', '​', '﻿', '　', '０', '９', '٠', '٩', '०', 'а', 'е', 'ο', 'Ⅰ', '🙂', '\ud800', '\udfff', 'é', 'ß', 'İ', 'ﬀ'];
function randString(rng, maxLen = 48) {
  const n = rng.int(maxLen + 1);
  let s = '';
  for (let i = 0; i < n; i++) {
    const r = rng.int(10);
    s += r < 5 ? String.fromCharCode(32 + rng.int(95)) : r < 7 ? rng.pick('0123456789abcdefABCDEFx') : rng.pick(UNI);
  }
  return s;
}
/** A value of a type other than bigint, with a coarse class tag. */
function wrongType(rng) {
  switch (rng.int(14)) {
    case 0: return { t: 'number-int', v: rng.pick([0, 1, 5, 500, 9999, 10000, 31337, 2 ** 53, -1]) };
    case 1: return { t: 'number-frac', v: rng.pick([0.5, 5.5, 1e-9, -0.5, 1 / 3]) };
    case 2: return { t: 'number-special', v: rng.pick([NaN, Infinity, -Infinity, -0, Number.MAX_VALUE, Number.MIN_VALUE]) };
    case 3: return { t: 'string-numeric', v: rng.pick(['0', '1', '5', '500', '10000', '31337', String(P - 1n), '-1', '0x10', '1e3', ' 5', '5n']) };
    case 4: return { t: 'string-other', v: rng.bool() ? rng.pick(['', 'abc', 'NaN', 'Infinity', '\u0000', '５']) : randString(rng, 12) };
    case 5: return { t: 'null', v: null };
    case 6: return { t: 'undefined', v: undefined };
    case 7: return { t: 'boolean', v: rng.bool() };
    case 8: return { t: 'array', v: rng.pick([() => [], () => [5], () => ['5'], () => [5n], () => [1, 2]])() };
    case 9: return { t: 'object', v: rng.pick([() => ({}), () => ({ valueOf: () => 5n }), () => ({ toString: () => '5' }), () => Object.create(null)])() };
    case 10: return { t: 'boxed', v: rng.pick([() => Object(5n), () => Object(5), () => Object('5')])() };
    case 11: return { t: 'symbol', v: Symbol('x') };
    case 12: return { t: 'function', v: () => 5n };
    default: return { t: 'typed-array', v: new Uint8Array(4) };
  }
}
const bigTag = (x, lo, hi) => (x < lo ? 'bigint<lo' : x > hi ? 'bigint>hi' : 'bigint-in-range');
const randomCase = (rng, s) => {
  let o = '';
  for (const ch of s) o += rng.bool() ? ch.toUpperCase() : ch.toLowerCase();
  return o;
};
function randAddrBytes(rng) {
  switch (rng.int(24)) {
    case 0: return new Uint8Array(20);
    case 1: return new Uint8Array(20).fill(0xff);
    case 2: return new Uint8Array(20).fill(0xee);
    case 3: {
      const b = new Uint8Array(20);
      b[19] = 1;
      return b;
    }
    default: return rng.bytes(20);
  }
}
const randCs = (rng) => eip55(toHex(randAddrBytes(rng)));
const WS = [' ', '\t', '\n', '\r', ' ', ' ', '﻿', '​', '　', '\u0000'];
const LOOKALIKE = ['０', '１', '９', 'ａ', 'Ａ', 'а', 'е', 'о', 'Ο', '٠', '۱', 'ꓐ', 'İ'];
const NONHEX = ['g', 'G', 'z', 'Z', 'x', 'X', '-', '_', '.', ' ', '/', ':', '@', '`', '[', 'O', 'l'];
const replaceAt = (s, i, ch) => s.slice(0, i) + ch + s.slice(i + 1);
/** Address-field input (string forms and wrong types) with a class tag. `jsonOnly` restricts to JSON values. */
function genAddrInput(rng, jsonOnly = false) {
  const lower = toHex(randAddrBytes(rng));
  const cs = eip55(lower);
  const r = rng.int(jsonOnly ? 28 : 31);
  switch (r) {
    case 0:
    case 1:
    case 2: return { t: 'lower', v: '0x' + lower };
    case 3:
    case 4: return { t: 'upper', v: '0x' + lower.toUpperCase() };
    case 5:
    case 6:
    case 7:
    case 8: return { t: 'checksum', v: cs };
    case 9:
    case 10: {
      const letters = [...cs].map((c, i) => (i >= 2 && /[a-fA-F]/.test(c) ? i : -1)).filter((i) => i >= 0);
      if (letters.length === 0) return { t: 'checksum', v: cs };
      const i = rng.pick(letters);
      const c = cs[i];
      return { t: 'bad-checksum', v: replaceAt(cs, i, c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()) };
    }
    case 11:
    case 12: return { t: 'random-case', v: '0x' + randomCase(rng, lower) };
    case 13: return { t: 'prefix-0X', v: '0X' + (rng.bool() ? lower : cs.slice(2)) };
    case 14: return { t: 'no-prefix', v: rng.pick([lower, 'x' + lower, '00' + lower, '0' + lower, 'x0' + lower]) };
    case 15: {
      const len = rng.pick([38, 39, 41, 42, 64, 1 + rng.int(200)]);
      let body = '';
      while (body.length < len) body += toHex(rng.bytes(20));
      return { t: 'wrong-length', v: '0x' + body.slice(0, len === 40 ? 39 : len) };
    }
    case 16: {
      const ws = rng.pick(WS);
      const where = rng.int(3);
      const base = rng.bool() ? cs : '0x' + lower;
      return { t: 'whitespace', v: where === 0 ? ws + base : where === 1 ? base + ws : base.slice(0, 2 + rng.int(41)) + ws + base.slice(2 + rng.int(41)) };
    }
    case 17: return { t: 'unicode-lookalike', v: replaceAt('0x' + lower, 2 + rng.int(40), rng.pick(LOOKALIKE)) };
    case 18: return { t: 'non-hex-char', v: replaceAt(rng.bool() ? cs : '0x' + lower, 2 + rng.int(40), rng.pick(NONHEX)) };
    case 19: return { t: 'empty-ish', v: rng.pick(['', '0x', '0x0', '0', 'x']) };
    case 20: return { t: 'random-string', v: rng.bool() ? randString(rng) : '0x' + randString(rng, 44) };
    case 21: return { t: 'overlong', v: '0x' + lower + toHex(rng.bytes(1 + rng.int(30))).slice(0, 1 + rng.int(60)) };
    case 22: return { t: 'edge-bytes', v: rng.pick([ZERO_ADDR, '0x' + 'ff'.repeat(20), '0x' + 'FF'.repeat(20), eip55('ff'.repeat(20)), SENTINEL, '0x' + SENTINEL_LOWER, '0x' + SENTINEL_LOWER.toUpperCase()]) };
    case 23:
    case 24:
    case 25:
    case 26:
    case 27: return { t: 'checksum', v: cs };
    case 28: return { t: 'number', v: Number(BigInt('0x' + lower)) };
    case 29: return { t: 'non-string', v: rng.pick([() => BigInt('0x' + lower), () => null, () => undefined, () => strictHex('0x' + lower), () => [cs], () => Object(cs), () => ({ address: cs }), () => Symbol(cs)])() };
    default: return { t: 'non-string', v: rng.pick([() => true, () => 0, () => NaN])() };
  }
}

// ---------------------------------------------------------------- outcome capture and comparison ----------------
const STUB = new Error('stub WithSeed reached: value guard passed');
function run(fn) {
  try {
    return { k: 'ret', v: fn() };
  } catch (e) {
    if (e instanceof sdk.PoolSdkError) return { k: 'pse', code: e.code, msg: e.message };
    if (e instanceof cc.GhostPayCryptoError) return { k: 'gce', code: e.code, msg: e.message };
    if (e === STUB) return { k: 'stub' };
    return { k: 'other', name: e?.constructor?.name ?? typeof e, msg: String(e?.message ?? e).slice(0, 200) };
  }
}
function deepEq(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (typeof a !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEq(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEq(a[k], b[k])) return false;
  return true;
}
const actLabel = (a) => (a.k === 'ret' ? 'returned' : a.k === 'pse' ? `PoolSdkError:${a.code}` : a.k === 'gce' ? `GhostPayCryptoError:${a.code}` : a.k === 'stub' ? 'guard-passed' : `threw ${a.name}`);
const expLabel = (e) => (e.k === 'ret' ? 'return' : e.k === 'pse' ? `PoolSdkError:${e.code}` : e.k === 'stub' ? 'guard-passed' : `documented rejection (${e.classes.join('|')})`);
function mismatch(exp, act) {
  if (exp.k === 'ret') return act.k !== 'ret' ? actLabel(act) : deepEq(exp.v, act.v) ? null : 'wrong-value';
  if (exp.k === 'pse') return act.k === 'pse' && act.code === exp.code ? null : actLabel(act);
  if (exp.k === 'stub') return act.k === 'stub' ? null : actLabel(act);
  return exp.classes.includes(act.k) ? null : actLabel(act);
}
/** A check "expects acceptance" when the reference returns a value (for boolean predicates: returns true). */
const isAccept = (e) => (e.k === 'ret' ? e.v !== false : e.k === 'stub');

function desc(v, d = 0) {
  switch (typeof v) {
    case 'bigint': return `${v}n`;
    case 'number': return Object.is(v, -0) ? '-0' : String(v);
    case 'string': return v.length > 240 ? `${JSON.stringify(v.slice(0, 240))}...(len ${v.length})` : JSON.stringify(v);
    case 'undefined': return 'undefined';
    case 'boolean': return String(v);
    case 'symbol': return 'Symbol()';
    case 'function': return 'function';
    default: {
      if (v === null) return 'null';
      if (d > 4) return '...';
      if (Array.isArray(v)) {
        const items = [];
        for (let i = 0; i < Math.min(v.length, 12); i++) items.push(i in v ? desc(v[i], d + 1) : '<hole>');
        return `[${items.join(',')}${v.length > 12 ? `,...(len ${v.length})` : ''}]`;
      }
      if (ArrayBuffer.isView(v)) return `${v.constructor.name}(0x${toHex(new Uint8Array(v.buffer, v.byteOffset, Math.min(v.byteLength, 40)))})`;
      const proto = Object.getPrototypeOf(v);
      if (proto === BigInt.prototype || proto === Number.prototype || proto === String.prototype) return `Object(${desc(v.valueOf(), d + 1)})`;
      const tag = proto === null ? 'nullproto' : proto === Object.prototype ? '' : proto.constructor?.name ?? '?';
      return `${tag}{${Object.keys(v).slice(0, 12).map((k) => `${JSON.stringify(k)}:${desc(v[k], d + 1)}`).join(',')}}`;
    }
  }
}
const clip = (s, n = 900) => (s.length > n ? `${s.slice(0, n)}...(${s.length} chars)` : s);
const outDesc = (o) => (o.k === 'ret' ? `returned ${clip(desc(o.v), 600)}` : o.k === 'pse' || o.k === 'gce' ? `${actLabel(o)} "${o.msg}"` : o.k === 'other' ? `threw ${o.name}: ${o.msg}` : actLabel(o));
const expDesc = (e) => (e.k === 'ret' ? `return ${clip(desc(e.v), 600)}` : expLabel(e));

/**
 * Triage table: groups finding classes by root cause. Hints are informational and never change the verdict. Each
 * pattern also pins the expected and actual outcome of its root cause, so a different disagreement in the same input
 * class (for example the SDK accepting an input the reference rejects) stays UNTRIAGED instead of inheriting a hint.
 */
const TRIAGE = [
  { id: 'FSL-1', re: /^inField\|.*typed=false/, hint: 'low: exported inField has no runtime type guard (assertField has one): returns true for null, [], true, numbers, numeric strings, boxed and valueOf objects; throws TypeError for Symbol and null-prototype objects. TypeScript callers cannot pass these values; no production caller does.' },
  { id: 'FSL-2', re: /^toCalldataProof\|.*typed=false/, hint: 'low: toCalldataProof has no structural type checks: strings and array-likes are read as arrays (accepted), a null proof or missing array throws TypeError. Inputs violate the SnarkjsProof / string[] types; the input is local prover output, not network data.' },
  { id: 'FSL-3', re: /^(parseProofWire|toCalldataProof)\|[^|]*coord-in-\[P,Q\)[^|]*\|expected return\|got PoolSdkError:INVALID_INPUT$/, hint: 'info: parseProofWire and toCalldataProof bound Groth16 proof coordinates by the scalar field P instead of the BN254 base field Q, so a valid proof with a coordinate in [P, Q) is refused (the on-chain verifier accepts it). An honest proof hits this with probability about 8(Q-P)/Q ~ 5e-38: liveness only, no soundness impact.' },
  { id: 'FSL-4', re: /^validateSpPayAnnounce\|expectedAsset-malformed\|[^|]*\|expected PoolSdkError:INVALID_INPUT\|got threw InvalidAddressError$/, hint: 'low: validateSpPayAnnounce passes a caller-supplied malformed expectedAsset to viem getAddress unguarded, so it throws InvalidAddressError instead of the documented PoolSdkError INVALID_INPUT.' },
  { id: 'FSL-5', re: /^buildSpPayAnnounce\|token-malformed\|.*\|got threw InvalidAddressError$/, hint: 'low: buildSpPayAnnounce passes a malformed token to viem getAddress unguarded (undocumented error class instead of PoolSdkError INVALID_INPUT).' },
];

class Ctx {
  constructor(sub, local, stream, verbose) {
    this.sub = sub;
    this.local = local;
    this.stream = stream;
    this.cls = '?';
    this.fails = [];
    this.obs = [];
    this.sig = '';
    this.checks = 0;
    this.acc = 0;
    this.rej = 0;
    this.verbose = verbose;
    this.log = verbose ? [] : null;
    this.fnTally = [];
  }
  /** One differential check. `input` is a thunk (only evaluated for a finding or in replay). */
  check(fn, variant, input, exp, act, typed = true) {
    this.checks++;
    if (isAccept(exp)) this.acc++;
    else this.rej++;
    this.sig += isAccept(exp) ? 'a' : 'r';
    const m = mismatch(exp, act);
    const group = variant.endsWith(' full') ? ':full-derivation' : variant.startsWith('valid') ? ':valid' : variant.startsWith('mutation') ? ':mutation' : '';
    this.fnTally.push([fn + group, isAccept(exp), m === null]);
    if (this.log) this.log.push({ fn, variant, typed, input: input(), expected: expDesc(exp), actual: outDesc(act), agree: m === null });
    if (m !== null) this.fails.push({ fn, variant, typed, input, exp, act, m });
    return m === null;
  }
}

// ---------------------------------------------------------------- sub-campaign A: malformed arithmetic ---------
const A_WEIGHTS = [[22, 'maxFee'], [13, 'inField'], [13, 'assertField'], [12, 'assertValue'], [15, 'parseChainId'], [25, 'parseAddress']];
const pickWeighted = (rng, table) => {
  let r = rng.int(table.reduce((n, [w]) => n + w, 0));
  for (const [w, name] of table) {
    if (r < w) return name;
    r -= w;
  }
  throw new Error('unreachable');
};

function genFieldCandidate(rng) {
  if (rng.int(10) < 6) return { v: bigEdge(rng), t: null };
  const w = wrongType(rng);
  return { v: w.v, t: w.t };
}

function caseA(rng, ctx) {
  const cls = pickWeighted(rng, A_WEIGHTS);
  ctx.cls = cls;
  if (cls === 'maxFee') {
    let value;
    let vt;
    const rv = rng.int(20);
    if (rv < 15) {
      value = rv < 6 ? edgy(rng, 0n, MAXV) : rv < 10 ? rng.bits(1 + rng.int(300)) : rv < 13 ? bigEdge(rng) : -edgy(rng, 1n, U256);
      vt = bigTag(value, 0n, U256 * U256);
    } else {
      const w = wrongType(rng);
      value = w.v;
      vt = `wrong:${w.t}`;
    }
    let bps;
    let bt;
    const rb = rng.int(20);
    if (rb < 13) bps = edgy(rng, 0n, BPS);
    else if (rb < 15) bps = edgy(rng, BPS + 1n, 1n << 70n);
    else if (rb < 16) bps = -edgy(rng, 1n, 1n << 70n);
    else if (rb < 17) bps = bigEdge(rng);
    if (rb < 17) bt = bigTag(bps, 0n, BPS);
    else {
      const w = wrongType(rng);
      bps = w.v;
      bt = `wrong:${w.t}`;
    }
    const valid = typeof value === 'bigint' && typeof bps === 'bigint' && value >= 0n && bps >= 0n && bps <= BPS;
    let exp = { k: 'pse', code: 'INVALID_INPUT' };
    if (valid) {
      const num = value * bps;
      const r = num / BPS;
      if (!(r * BPS <= num && num < (r + 1n) * BPS)) throw new Error('reference floor property violated');
      if (bps <= 1000n && feeCap(value, bps) !== r) throw new Error('oracle feeCap disagrees with reference floor');
      exp = { k: 'ret', v: r };
    }
    ctx.check('maxFee', `value=${vt} bps=${bt}`, () => `maxFee(${desc(value)}, ${desc(bps)})`, exp, run(() => sdk.maxFee(value, bps)), typeof value === 'bigint' && typeof bps === 'bigint');
  } else if (cls === 'inField' || cls === 'assertField') {
    const { v, t } = genFieldCandidate(rng);
    const typed = typeof v === 'bigint';
    const ok = typed && v >= 0n && v < P;
    const variant = typed ? bigTag(v, 0n, P - 1n) : `wrong:${t}`;
    if (cls === 'inField') {
      ctx.check('inField', `${variant} typed=${typed}`, () => `inField(${desc(v)})`, { k: 'ret', v: ok }, run(() => sdk.inField(v)), typed);
    } else {
      const exp = ok ? { k: 'ret', v: undefined } : { k: 'pse', code: 'INVALID_INPUT' };
      ctx.check('assertField', `${variant} typed=${typed}`, () => `assertField(${desc(v)}, "x")`, exp, run(() => fieldMod.assertField(v, 'x')), typed);
      const pub = rng.int(8);
      if (pub === 0) {
        const e2 = ok ? { k: 'ret', v: H.nullifierHash(v) } : { k: 'pse', code: 'INVALID_INPUT' };
        ctx.check('nullifierHash', `${variant} typed=${typed}`, () => `nullifierHash(${desc(v)})`, e2, run(() => sdk.nullifierHash(v)), typed);
      } else if (pub === 1) {
        const other = rng.below(P);
        const first = rng.bool();
        const [a, b] = first ? [v, other] : [other, v];
        const e3 = ok ? { k: 'ret', v: H.node(a, b) } : { k: 'pse', code: 'INVALID_INPUT' };
        ctx.check('poseidonT3', `${variant} typed=${typed}`, () => `poseidonT3(${desc(a)}, ${desc(b)})`, e3, run(() => sdk.poseidonT3(a, b)), typed);
      }
    }
  } else if (cls === 'assertValue') {
    let v;
    let t;
    const r = rng.int(20);
    if (r < 12) {
      v = r < 5 ? edgy(rng, 1n, MAXV) : r < 7 ? MAXV - 1n + BigInt(rng.int(4)) : r < 8 ? BigInt(rng.int(3)) - 1n : r < 10 ? bigEdge(rng) : edgy(rng, MAXV, U256 + 1n);
      t = bigTag(v, 1n, MAXV);
    } else {
      const w = wrongType(rng);
      v = w.v;
      t = `wrong:${w.t}`;
    }
    const typed = typeof v === 'bigint';
    const ok = validNet(v);
    ctx.check('assertValue', `${t} typed=${typed}`, () => `assertValue(${desc(v)}, "v")`, ok ? { k: 'ret', v: undefined } : { k: 'pse', code: 'INVALID_INPUT' }, run(() => fieldMod.assertValue(v, 'v')), typed);
    const chainId = rng.pick(POOL_IDS);
    const poolLower = toHex(rng.bytes(20));
    const pool = eip55(poolLower);
    const index = rng.int(2 ** 32);
    const stub = () => {
      throw STUB;
    };
    ctx.check('planDeposit', `${t} typed=${typed} stub`, () => `planDeposit(stubWithSeed, ${chainId}, ${pool}, ${index}, ${desc(v)})`, ok ? { k: 'stub' } : { k: 'pse', code: 'INVALID_INPUT' }, run(() => sdk.planDeposit(stub, chainId, pool, index, v)), typed);
    if (ok && rng.int(50) === 0) {
      const seed = rng.bytes(16 + rng.int(33));
      const { n, s } = refDerive(seed, chainId, poolLower, index);
      const pre = H.pre(n, s);
      const data = '0x' + SEL_DEPOSIT + toHex(word(v)) + toHex(word(pre));
      ctx.check('planDeposit', `${t} full`, () => `planDeposit(withSeed(0x${toHex(seed)}), ${chainId}, ${pool}, ${index}, ${desc(v)})`, { k: 'ret', v: { precommitment: pre, index, data } }, run(() => sdk.planDeposit((f) => f(seed), chainId, pool, index, v)));
    }
  } else if (cls === 'parseChainId') {
    let v;
    let t;
    const r = rng.int(20);
    const id = rng.pick(POOL_IDS);
    if (r < 5) {
      v = id;
      t = 'valid-id';
    } else if (r < 8) {
      v = rng.pick([id + 1, id - 1, id + 2, -id, id + 0.5, id * 10, 1, 8453, 10, 137, 42161, 0, -0, 56, 100, 324, 2 ** 31, 2 ** 32 + 31337, NaN, Infinity, -Infinity, 2 ** 53 + 2, 11155111.0000001, 1 + Number.EPSILON]);
      t = 'number-invalid';
    } else if (r < 13) {
      const s = String(id);
      v = rng.pick([s, ` ${s}`, `${s}\n`, `0x${id.toString(16)}`, `${s}.0`, `+${s}`, '3.1337e4', '', [...s].map((c) => String.fromCharCode(0xff10 + Number(c))).join(''), [...s].map((c) => String.fromCharCode(0x0660 + Number(c))).join(''), `${s}n`, '0' + s]);
      t = 'string';
    } else if (r < 16) {
      v = randString(rng);
      t = 'random-string';
    } else {
      v = rng.pick([() => BigInt(id), () => Object(id), () => [id], () => ({ chainId: id }), () => null, () => undefined, () => true, () => Symbol('c'), () => ({ valueOf: () => id })])();
      t = `wrong:${v === null ? 'null' : typeof v}`;
    }
    const ok = typeof v === 'number' && (v === 31337 || v === 11155111 || v === 84532);
    ctx.check('parseChainId', t, () => `parseChainId(${desc(v)})`, ok ? { k: 'ret', v } : { k: 'pse', code: 'WRONG_CHAIN' }, run(() => sdk.parseChainId(v)));
  } else {
    const { v, t } = genAddrInput(rng);
    const ref = refAddr(v);
    if (ref !== null && isMixedCase(v) && v !== ref) ctx.obs.push('parseAddress: mixed-case input that is not a valid EIP-55 checksum accepted and normalised (viem isAddress strict:false)');
    ctx.check('parseAddress', t, () => `parseAddress(${desc(v)}, "a")`, ref !== null ? { k: 'ret', v: ref } : { k: 'pse', code: 'INVALID_INPUT' }, run(() => sdk.parseAddress(v, 'a')));
  }
}

// ---------------------------------------------------------------- sub-campaign B: serialization ----------------
const B_WEIGHTS = [[18, 'withdrawal-roundtrip'], [27, 'withdrawal-mutation'], [13, 'proof-roundtrip'], [20, 'proof-wire-mutation'], [7, 'calldata-proof-mutation'], [10, 'context'], [5, 'announce']];
const ANN_LENS = [0, 0, 1, 2, 31, 32, 33, 63, 64, 65, 96, 255, 256, 257, 1024, 2047, 2048];
function randU256(rng) {
  const r = rng.int(4);
  return r === 0 ? edgy(rng, 0n, U256 - 1n) : r === 1 ? rng.bits(1 + rng.int(256)) : r === 2 ? BigInt(rng.int(1000)) : rng.below(U256);
}
function randAnnounce(rng) {
  const len = rng.bool() ? rng.pick(ANN_LENS) : rng.int(2049);
  const h = toHex(rng.bytes(len));
  const c = rng.int(10);
  return '0x' + (c === 0 ? h.toUpperCase() : c === 1 ? randomCase(rng, h) : h);
}
function randWithdrawal(rng, lowerAddrs = false) {
  const a = () => {
    const cs = randCs(rng);
    return lowerAddrs && rng.bool() ? cs.toLowerCase() : cs;
  };
  return { recipient: a(), relayer: rng.int(5) === 0 ? ZERO_ADDR : a(), relayerFee: randU256(rng), feeTo: a(), deadline: randU256(rng), aspPublisher: rng.bool() ? ZERO_ADDR : a(), announce: randAnnounce(rng) };
}
const EXTRA_KEYS = ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', '__defineGetter__', 'recipient2', 'RECIPIENT', ' recipient', 'announce ', 'chainId', '', 'pA', 'proof'];
const NONCANON_DEC = ['01', '00', '+1', '-1', '1e3', '1E3', ' 1', '1 ', '0x10', '1.0', '1.', '.5', '1_000', '', '١', '１', '-0', '0x', 'Infinity', 'NaN', ' 1', '1\n', '\t1', '0b1', '0o7', '1n', '१'];
function randJsonValue(rng, d = 0) {
  switch (rng.int(d > 1 ? 6 : 8)) {
    case 0: return rng.pick([0, 1, -1, 1.5, 1e300, 12345678901234567890]);
    case 1: return null;
    case 2: return rng.bool();
    case 3: return rng.pick(['', '0', '0x', 'x', randString(rng, 8)]);
    case 4: return String(randU256(rng));
    case 5: return '0x' + toHex(rng.bytes(rng.int(24)));
    case 6: return [randJsonValue(rng, d + 1), randJsonValue(rng, d + 1)].slice(0, rng.int(3));
    default: return { k: randJsonValue(rng, d + 1) };
  }
}
const NONJSON = [() => 5n, () => undefined, () => NaN, () => Symbol('s'), () => () => 1, () => new Uint8Array(2), () => Object('1'), () => Object.create(null), () => [, '1'], () => -0];
/** Builds an object from [key, value] entries: as JSON text (relayer path) unless a non-JSON value is present. */
function materialise(entries, nonJson) {
  if (nonJson) return { input: Object.fromEntries(entries), text: null };
  const text = '{' + entries.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',') + '}';
  return { input: JSON.parse(text), text };
}
function genAnnounceMutation(rng) {
  const ok = toHex(rng.bytes(rng.pick([0, 1, 32, 33, 64, 256])));
  switch (rng.int(14)) {
    case 0: return '0x';
    case 1: return '';
    case 2: return '0X' + ok;
    case 3: return ok.length ? ok : 'ab';
    case 4: return '0x' + ok + rng.pick(['0', 'a', 'F']);
    case 5: return replaceAt('0x' + ok + 'ab', 2 + rng.int(ok.length + 2), rng.pick(NONHEX.concat(LOOKALIKE)));
    case 6: return '0x' + 'ab'.repeat(2049);
    case 7: return '0x' + 'Ab'.repeat(2048);
    case 8: return '0x' + ok.toUpperCase();
    case 9: return rng.pick(WS) + '0x' + ok;
    case 10: return '0x' + ok + rng.pick(WS);
    case 11: return rng.pick([5, null, true, ['0x'], { hex: '0x' }]);
    case 12: return '0x' + toHex(rng.bytes(2040 + rng.int(20)));
    default: return '0x' + randomCase(rng, ok);
  }
}

function caseB(rng, ctx) {
  const cls = pickWeighted(rng, B_WEIGHTS);
  ctx.cls = cls;
  if (cls === 'withdrawal-roundtrip') {
    const w = randWithdrawal(rng);
    const wire = refWire(w);
    ctx.check('withdrawalToWire', 'valid', () => desc(w), { k: 'ret', v: wire }, run(() => sdk.withdrawalToWire(w)));
    const text = JSON.stringify(wire);
    ctx.check('parseWithdrawalWire', 'valid-canonical', () => text, { k: 'ret', v: w }, run(() => sdk.parseWithdrawalWire(JSON.parse(text))));
    const wire2 = { ...wire };
    for (const k of ADDR_FIELDS) {
      const r = rng.int(4);
      wire2[k] = r === 0 ? wire[k].toLowerCase() : r === 1 ? '0x' + wire[k].slice(2).toUpperCase() : r === 2 ? '0x' + randomCase(rng, wire[k].slice(2)) : wire[k];
    }
    const text2 = JSON.stringify(wire2);
    const act2 = run(() => sdk.parseWithdrawalWire(JSON.parse(text2)));
    ctx.check('parseWithdrawalWire', 'valid-address-case-variants', () => text2, { k: 'ret', v: w }, act2);
    if (act2.k === 'ret') ctx.check('withdrawalToWire', 'closure-after-parse', () => text2, { k: 'ret', v: wire }, run(() => sdk.withdrawalToWire(act2.v)));
  } else if (cls === 'withdrawal-mutation') {
    const w = randWithdrawal(rng);
    let entries = Object.entries(refWire(w));
    let nonJson = false;
    let root;
    const kinds = new Set();
    const nMut = 1 + rng.int(3);
    for (let m = 0; m < nMut; m++) {
      const kind = rng.pick(['missing-key', 'extra-key', 'proto-key', 'duplicate-key', 'wrong-type', 'dec-noncanonical', 'dec-range', 'addr', 'addr', 'announce', 'announce', 'nonjson-value', 'root']);
      kinds.add(kind);
      const k = rng.pick(W_FIELDS);
      const set = (key, val) => {
        entries = entries.map(([a, b]) => (a === key ? [a, val] : [a, b]));
      };
      if (kind === 'missing-key') entries = entries.filter(([a]) => a !== k);
      else if (kind === 'extra-key') entries.push([rng.pick(EXTRA_KEYS), randJsonValue(rng)]);
      else if (kind === 'proto-key') entries.push([rng.pick(['__proto__', 'constructor']), rng.pick([() => refWire(randWithdrawal(rng)), () => ({ prototype: refWire(w) }), () => null, () => 5, () => 'x', () => ({ [k]: refWire(w)[k] })])()]);
      else if (kind === 'duplicate-key') entries.push([k, rng.bool() ? refWire(randWithdrawal(rng))[k] : randJsonValue(rng)]);
      else if (kind === 'wrong-type') set(k, rng.pick([() => 5, () => null, () => true, () => [refWire(w)[k]], () => ({ v: refWire(w)[k] }), () => 1e21, () => Number(w.relayerFee)])());
      else if (kind === 'dec-noncanonical') {
        const dk = rng.pick(DEC_FIELDS);
        const base = refWire(w)[dk];
        set(dk, rng.pick([() => rng.pick(NONCANON_DEC), () => '0' + base, () => '+' + base, () => base + ' ', () => ' ' + base, () => base.replace(/\d/, (c) => String.fromCharCode(0xff10 + Number(c))), () => '-' + base, () => base + '.0', () => '0x' + BigInt(base).toString(16)])());
      } else if (kind === 'dec-range') set(rng.pick(DEC_FIELDS), rng.pick([U256.toString(), (U256 - 1n).toString(), (U256 + rng.below(U256)).toString(), '1' + '0'.repeat(78), '9'.repeat(79 + rng.int(40)), '0', '0'.repeat(77) + '1', (U256 * 10n).toString()]));
      else if (kind === 'addr') {
        const g = genAddrInput(rng, true);
        set(rng.pick(ADDR_FIELDS), g.v);
        kinds.add(`addr:${g.t}`);
      } else if (kind === 'announce') set('announce', genAnnounceMutation(rng));
      else if (kind === 'nonjson-value') {
        set(k, rng.pick(NONJSON)());
        nonJson = true;
      } else root = rng.pick([() => null, () => [], () => 'str', () => 5, () => true, () => [refWire(w)], () => ({ withdrawal: refWire(w) }), () => JSON.stringify(refWire(w))])();
    }
    let input;
    let text = null;
    if (root !== undefined) {
      input = root;
      text = JSON.stringify(root);
    } else ({ input, text } = materialise(entries, nonJson));
    const ref = refParseWithdrawal(input);
    const kindsStr = [...kinds].sort().join('+');
    const act = run(() => sdk.parseWithdrawalWire(input));
    ctx.check('parseWithdrawalWire', `mutation:${kindsStr}`, () => text ?? desc(input), ref !== null ? { k: 'ret', v: ref } : { k: 'pse', code: 'INVALID_INPUT' }, act);
    if (ref !== null && act.k === 'ret') ctx.check('withdrawalToWire', 'closure-after-mutated-parse', () => text ?? desc(input), { k: 'ret', v: refWire(ref) }, run(() => sdk.withdrawalToWire(act.v)));
  } else if (cls === 'proof-roundtrip' || cls === 'proof-wire-mutation' || cls === 'calldata-proof-mutation') {
    const rn = rng.int(10);
    const n = rn < 6 ? 9 : rn < 9 ? 4 : rng.int(21);
    const coord = () => (rng.int(8) === 0 ? rng.pick([0n, 1n, P - 1n, P - 2n]) : rng.below(P));
    const p = { pA: [coord(), coord()], pB: [[coord(), coord()], [coord(), coord()]], pC: [coord(), coord()], pubSignals: Array.from({ length: n }, () => (rng.int(8) === 0 ? rng.pick([0n, 1n, P - 1n]) : rng.below(P))) };
    if (cls === 'proof-roundtrip') {
      let variant = 'valid';
      if (rng.int(20) === 0) {
        const v = edgy(rng, P, Q - 1n);
        const where = rng.int(8);
        if (where < 2) p.pA[where] = v;
        else if (where < 6) p.pB[(where - 2) >> 1][(where - 2) & 1] = v;
        else p.pC[where - 6] = v;
        variant = 'coord-in-[P,Q)';
      }
      const wire = refProofWire(p);
      ctx.check('proofToWire', variant, () => desc(p), { k: 'ret', v: wire }, run(() => sdk.proofToWire(p)));
      const text = JSON.stringify(wire);
      ctx.check('parseProofWire', variant, () => `${text} n=${n}`, { k: 'ret', v: p }, run(() => sdk.parseProofWire(JSON.parse(text), n)));
      const sn = refSnark(p);
      const pubs = wire.pubSignals.slice();
      ctx.check('toCalldataProof', `${variant} typed=true`, () => `${JSON.stringify(sn)} ${JSON.stringify(pubs)} n=${n}`, { k: 'ret', v: p }, run(() => sdk.toCalldataProof(sn, pubs, n)));
    } else if (cls === 'proof-wire-mutation') {
      const wire = refProofWire(p);
      let entries = Object.entries(wire).map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]);
      let nonJson = false;
      let root;
      let callN = n;
      const kinds = new Set();
      const nMut = 1 + rng.int(2);
      const get = (k) => entries.find(([a]) => a === k)?.[1];
      const containers = () => {
        const out = [];
        for (const k of ['pA', 'pC', 'pubSignals']) if (Array.isArray(get(k))) out.push(get(k));
        const pB = get('pB');
        if (Array.isArray(pB)) {
          out.push(pB);
          for (const r of pB) if (Array.isArray(r)) out.push(r);
        }
        return out;
      };
      const leafSlots = () => {
        const out = [];
        for (const k of ['pA', 'pC', 'pubSignals']) {
          const a = get(k);
          if (Array.isArray(a)) for (let i = 0; i < a.length; i++) out.push([a, i]);
        }
        const pB = get('pB');
        if (Array.isArray(pB)) for (const r of pB) if (Array.isArray(r)) for (let i = 0; i < r.length; i++) out.push([r, i]);
        return out;
      };
      for (let m = 0; m < nMut; m++) {
        const kind = rng.pick(['arr-len', 'n-mismatch', 'container-type', 'elem-type', 'dec-noncanonical', 'range', 'range', 'extra-key', 'proto-key', 'missing-key', 'duplicate-key', 'nonjson', 'root']);
        kinds.add(kind);
        const k = rng.pick(['pA', 'pB', 'pC', 'pubSignals']);
        if (kind === 'arr-len') {
          const cs = containers();
          if (cs.length) {
            const c = rng.pick(cs);
            if (rng.bool() && c.length) c.splice(rng.int(c.length), 1);
            else c.push(c === get('pB') ? ['1', '2'] : String(rng.below(P)));
          }
        } else if (kind === 'n-mismatch') callN = rng.pick([n + 1, Math.max(0, n - 1), 0, 9, 4, 2]);
        else if (kind === 'container-type') {
          const val = rng.pick([() => '12', () => 12, () => null, () => ({}), () => ({ 0: '1', 1: '2', length: 2 }), () => true, () => [['1']], () => '1'.repeat(Math.max(2, n))])();
          if (rng.bool() || !Array.isArray(get('pB'))) entries = entries.map(([a, b]) => (a === k ? [a, val] : [a, b]));
          else get('pB')[rng.int(2)] = val;
        } else if (kind === 'elem-type' || kind === 'dec-noncanonical' || kind === 'range') {
          const slots = leafSlots();
          if (slots.length) {
            const [arr, i] = rng.pick(slots);
            const cur = typeof arr[i] === 'string' ? arr[i] : '7';
            if (kind === 'elem-type') arr[i] = rng.pick([() => 5, () => null, () => true, () => [], () => ({}), () => Number(cur), () => [cur]])();
            else if (kind === 'dec-noncanonical') arr[i] = rng.pick([() => rng.pick(NONCANON_DEC), () => '0' + cur, () => '+' + cur, () => cur + ' ', () => '0x' + BigInt(/^\d+$/.test(cur) ? cur : '7').toString(16)])();
            else arr[i] = rng.pick([P, P + 1n, P - 1n, Q - 1n, Q, Q + 1n, U256 - 1n, U256, 10n ** 78n, 0n, edgy(rng, P, Q - 1n), edgy(rng, Q, U256 - 1n)]).toString();
          }
        } else if (kind === 'extra-key') entries.push([rng.pick(EXTRA_KEYS), randJsonValue(rng)]);
        else if (kind === 'proto-key') entries.push([rng.pick(['__proto__', 'constructor']), rng.pick([() => refProofWire(p), () => null, () => ({ pA: ['1', '2'] })])()]);
        else if (kind === 'missing-key') entries = entries.filter(([a]) => a !== k);
        else if (kind === 'duplicate-key') entries.push([k, JSON.parse(JSON.stringify(wire[k]))]);
        else if (kind === 'nonjson') {
          const slots = leafSlots();
          if (slots.length) {
            const [arr, i] = rng.pick(slots);
            arr[i] = rng.pick(NONJSON)();
            nonJson = true;
          }
        } else root = rng.pick([() => null, () => [], () => 'proof', () => 5, () => [wire], () => ({ proof: wire })])();
      }
      let input;
      let text = null;
      if (root !== undefined) {
        input = root;
        text = JSON.stringify(root);
      } else ({ input, text } = materialise(entries, nonJson));
      const tags = new Set();
      const ref = refParseProof(input, callN, tags);
      const kindsStr = [...kinds].sort().join('+') + (tags.size ? ` [${[...tags].join(',')}]` : '');
      ctx.check('parseProofWire', `mutation:${kindsStr}`, () => `${text ?? desc(input)} n=${callN}`, ref !== null ? { k: 'ret', v: ref } : { k: 'pse', code: 'INVALID_INPUT' }, run(() => sdk.parseProofWire(input, callN)));
    } else {
      // toCalldataProof: typed-shape mutations and type-violating inputs
      const sn = refSnark(p);
      let proof = sn;
      let pubs = p.pubSignals.map(String);
      let callN = n;
      const kind = rng.pick(['pi-len', 'z-coord', 'pi_b-len', 'pi_b-row-len', 'pub-len', 'n-mismatch', 'dec-noncanonical', 'range', 'range', 'valid', 'untyped:proof-root', 'untyped:pi-string', 'untyped:pi-nonarray', 'untyped:pub-string', 'untyped:pub-nonarray', 'untyped:pi_b-string-rows', 'untyped:elem-type']);
      const key = rng.pick(['pi_a', 'pi_c']);
      if (kind === 'pi-len') sn[key] = sn[key].slice(0, rng.int(4)).concat(rng.bool() ? [] : ['1', '5']);
      else if (kind === 'z-coord') sn[key][2] = String(rng.below(Q));
      else if (kind === 'pi_b-len') sn.pi_b = rng.bool() ? sn.pi_b.slice(0, rng.int(2)) : sn.pi_b.concat([['1', '0']]);
      else if (kind === 'pi_b-row-len') {
        const r = rng.int(2);
        sn.pi_b[r] = rng.bool() ? sn.pi_b[r].slice(0, rng.int(2)) : sn.pi_b[r].concat(['9']);
      } else if (kind === 'pub-len') pubs = rng.bool() && pubs.length ? pubs.slice(1) : pubs.concat(['1']);
      else if (kind === 'n-mismatch') callN = rng.pick([n + 1, Math.max(0, n - 1), 0, 9, 4]);
      else if (kind === 'dec-noncanonical' || kind === 'range') {
        const slots = [[sn.pi_a, 0], [sn.pi_a, 1], [sn.pi_c, 0], [sn.pi_c, 1], [sn.pi_b[0], 0], [sn.pi_b[0], 1], [sn.pi_b[1], 0], [sn.pi_b[1], 1], ...pubs.map((_, i) => [pubs, i])];
        const [arr, i] = rng.pick(slots);
        arr[i] = kind === 'range' ? rng.pick([P, P + 1n, P - 1n, Q - 1n, Q, U256 - 1n, U256, edgy(rng, P, Q - 1n)]).toString() : rng.pick(NONCANON_DEC);
      } else if (kind === 'untyped:proof-root') proof = rng.pick([null, undefined, 5, 'proof', [], true]);
      else if (kind === 'untyped:pi-string') sn[key] = rng.pick(['12', '1'.repeat(2 + rng.int(5)), String(rng.below(P))]);
      else if (kind === 'untyped:pi-nonarray') sn[key] = rng.pick([() => undefined, () => null, () => 5, () => ({ 0: '1', 1: '2', length: 2 }), () => ({})])();
      else if (kind === 'untyped:pub-string') pubs = '7'.repeat(n) || '';
      else if (kind === 'untyped:pub-nonarray') pubs = rng.pick([() => null, () => undefined, () => ({ length: n }), () => Object.fromEntries(Array.from({ length: n }, (_, i) => [i, '1']).concat([['length', n]]))])();
      else if (kind === 'untyped:pi_b-string-rows') sn.pi_b = rng.pick([['12', '34'], ['12', '34', '10'], '1234']);
      else if (kind === 'untyped:elem-type') sn[key][rng.int(2)] = rng.pick([5, null, 5n, ['1'], true]);
      const typed = !kind.startsWith('untyped:');
      const tags = new Set();
      const ref = refCalldata(proof, pubs, callN, tags);
      const variant = `${kind}${tags.size ? ` [${[...tags].join(',')}]` : ''} typed=${typed}`;
      ctx.check('toCalldataProof', variant, () => `toCalldataProof(${desc(proof)}, ${desc(pubs)}, ${callN})`, ref !== null ? { k: 'ret', v: ref } : { k: 'pse', code: 'INVALID_INPUT' }, run(() => sdk.toCalldataProof(proof, pubs, callN)), typed);
    }
  } else if (cls === 'context') {
    const w = randWithdrawal(rng, true);
    const valid = rng.int(100) < 85;
    const scope = valid ? edgy(rng, 0n, P - 1n) : rng.pick([P, P + 1n, U256 - 1n, -1n, -P, U256, -(U256 - 1n)]);
    ctx.check('contextOf', valid ? 'valid' : 'scope-out-of-field', () => `contextOf(${desc(w)}, ${desc(scope)})`, valid ? { k: 'ret', v: refContext(w, scope) } : { k: 'pse', code: 'INVALID_INPUT' }, run(() => sdk.contextOf(w, scope)));
    const enc = run(() => sdk.encodeWithdrawal(w));
    ctx.check('encodeWithdrawal', 'valid', () => desc(w), { k: 'ret', v: refEncodeWithdrawal(w) }, enc.k === 'ret' && typeof enc.v === 'string' ? { k: 'ret', v: enc.v.toLowerCase() } : enc);
  } else {
    caseAnnounce(rng, ctx);
  }
}

const NATIVE_META_PREFIX = strictHex('0x' + MARK_NATIVE);
const ERC20_META_PREFIX = strictHex('0x' + MARK_ERC20);
function randScalar(rng) {
  for (;;) {
    const b = rng.bytes(32);
    const v = bytesToBig(b);
    if (v >= 1n && v < N_SECP) return b;
  }
}
const makeSource = (r) => ({
  getRandomValues(buf) {
    for (let i = 0; i < buf.length; i++) buf[i] = r.u32() & 0xff;
    return buf;
  },
});
let FIXED_META;
function caseAnnounce(rng, ctx) {
  if (rng.int(5) === 0) {
    // buildSpPayAnnounce
    const t = rng.int(50);
    const srcSeed = rng.u32();
    if (t < 3) {
      const net = rng.pick([0n, -1n, MAXV + 1n, U256, 5, '5', null]);
      ctx.check('buildSpPayAnnounce', `netValue-invalid typed=${typeof net === 'bigint'}`, () => `buildSpPayAnnounce(meta, src, ZERO, ${desc(net)})`, { k: 'pse', code: 'INVALID_INPUT' }, run(() => sdk.buildSpPayAnnounce(FIXED_META, makeSource(new Rng(srcSeed, 0)), ZERO_ADDR, net)), typeof net === 'bigint');
      return;
    }
    if (t < 5) {
      const body = FIXED_META.slice('st:eth:0x'.length);
      const meta = rng.pick([FIXED_META.slice(0, -1), FIXED_META + '0', 'st:eth:0X' + body, 'ST:ETH:0x' + body, 'st:eth:' + body, ' ' + FIXED_META, FIXED_META + '\n', replaceAt(FIXED_META, 9 + rng.int(132), rng.pick(NONHEX)), 'st:eth:0x' + body.slice(0, 66), '']);
      ctx.check('buildSpPayAnnounce', 'meta-address-malformed', () => `buildSpPayAnnounce(${desc(meta)}, src, ZERO, 1n)`, { k: 'reject', classes: ['gce'] }, run(() => sdk.buildSpPayAnnounce(meta, makeSource(new Rng(srcSeed, 0)), ZERO_ADDR, 1n)));
      return;
    }
    const spendPriv = randScalar(rng);
    let viewPriv = randScalar(rng);
    while (toHex(viewPriv) === toHex(spendPriv)) viewPriv = randScalar(rng);
    const spendPub = secp256k1.getPublicKey(spendPriv, true);
    const viewPub = secp256k1.getPublicKey(viewPriv, true);
    const metaBody = toHex(spendPub) + toHex(viewPub);
    const meta = 'st:eth:0x' + (rng.int(4) === 0 ? metaBody.toUpperCase() : metaBody);
    const net = edgy(rng, 1n, MAXV);
    if (t < 6) {
      const token = rng.pick(['0x1234', '0x' + 'zz'.repeat(20), '0x' + 'a'.repeat(41), '0x' + 'a'.repeat(39)]);
      ctx.check('buildSpPayAnnounce', 'token-malformed', () => `buildSpPayAnnounce(${meta}, src, ${desc(token)}, ${net}n)`, { k: 'reject', classes: ['pse', 'gce'] }, run(() => sdk.buildSpPayAnnounce(meta, makeSource(new Rng(srcSeed, 0)), token, net)));
      return;
    }
    const native = rng.int(10) < 4;
    let assetLower = native ? null : toHex(rng.bytes(20));
    if (assetLower === '0'.repeat(40) || assetLower === SENTINEL_LOWER) assetLower = '00'.repeat(19) + '01';
    const tokenCs = native ? ZERO_ADDR : eip55(assetLower);
    const token = native ? (rng.bool() ? ZERO_ADDR : '0x' + '0'.repeat(40)) : rng.int(3) === 0 ? tokenCs.toLowerCase() : tokenCs;
    // Expected ephemeral scalar: first 32-byte draw in [1, n-1] from the injected source (documented rejection sampling).
    const replica = makeSource(new Rng(srcSeed, 0));
    let r;
    for (;;) {
      const b = replica.getRandomValues(new Uint8Array(32));
      const v = bytesToBig(b);
      if (v >= 1n && v < N_SECP) {
        r = b;
        break;
      }
    }
    const R = secp256k1.getPublicKey(r, true);
    const recv = refStealthFromReceiver(viewPriv, spendPub, R);
    const metaBytes = concat(Uint8Array.of(recv.tag), native ? NATIVE_META_PREFIX : ERC20_META_PREFIX, strictHex('0x' + (native ? SENTINEL_LOWER : assetLower)), word(net));
    const announce = '0x' + toHex(encBytesPair(R, metaBytes));
    const act = run(() => sdk.buildSpPayAnnounce(meta, makeSource(new Rng(srcSeed, 0)), token, net));
    ctx.check('buildSpPayAnnounce', native ? 'valid-native' : 'valid-erc20', () => `buildSpPayAnnounce(${meta}, Rng(${srcSeed},0), ${token}, ${net}n)`, { k: 'ret', v: { recipient: recv.address, announce } }, act);
    if (act.k === 'ret') {
      const expParsed = { ephemeralPublicKey: '0x' + toHex(R), metadata: '0x' + toHex(metaBytes), marker: '0x' + (native ? MARK_NATIVE : MARK_ERC20), asset: native ? SENTINEL : tokenCs, amount: net };
      const ann = act.v.announce;
      ctx.check('validateSpPayAnnounce', 'built-announce+expectedAsset', () => `validateSpPayAnnounce(${ann}, ${net}n, ${token})`, { k: 'ret', v: expParsed }, run(() => sdk.validateSpPayAnnounce(ann, net, token)));
      ctx.check('validateSpPayAnnounce', 'built-announce', () => `validateSpPayAnnounce(${ann}, ${net}n)`, { k: 'ret', v: expParsed }, run(() => sdk.validateSpPayAnnounce(ann, net)));
    }
    return;
  }
  // validateSpPayAnnounce on independently constructed announcements (no curve arithmetic: the SDK checks layout only)
  let key = concat(Uint8Array.of(rng.bool() ? 2 : 3), rng.bytes(32));
  const native = rng.bool();
  let assetBytes = native ? strictHex('0x' + SENTINEL_LOWER) : rng.bytes(20);
  if (!native && (toHex(assetBytes) === '0'.repeat(40) || toHex(assetBytes) === SENTINEL_LOWER)) assetBytes = strictHex('0x' + '00'.repeat(19) + '01');
  const amount = edgy(rng, 1n, MAXV);
  let marker = native ? NATIVE_META_PREFIX : ERC20_META_PREFIX;
  let metaAmount = amount;
  let net = amount;
  let expectedAsset;
  const ea = rng.int(20);
  if (ea < 8) expectedAsset = undefined;
  else if (ea < 14) expectedAsset = native ? rng.pick([ZERO_ADDR, '0x' + '0'.repeat(40)]) : rng.bool() ? eip55(toHex(assetBytes)) : '0x' + toHex(assetBytes);
  else if (ea < 18) expectedAsset = native ? randCs(rng) : rng.pick([randCs(rng), ZERO_ADDR, SENTINEL]);
  else expectedAsset = rng.pick(['0x1234', '0x' + 'zz'.repeat(20), '0x' + 'a'.repeat(41), '0x', '0x' + toHex(assetBytes).slice(0, 39)]);
  const eaMalformed = expectedAsset !== undefined && refAddr(expectedAsset) === null;
  let meta;
  let bytes;
  let hexOverride;
  let typedAnnounce = true;
  const kind = rng.int(10) < 3 ? 'valid' : rng.pick(['key-prefix', 'key-len', 'meta-len', 'marker', 'native-asset', 'erc20-asset', 'amount', 'net-invalid', 'enc-offset', 'enc-padding', 'enc-trailing', 'enc-truncate', 'enc-lenword', 'enc-swap', 'hex-case', 'hex-format', 'type']);
  if (kind === 'key-prefix') key[0] = rng.pick([0, 1, 4, 5, 6, 7, 0xff]);
  else if (kind === 'key-len') key = concat(Uint8Array.of(rng.pick([2, 4])), rng.bytes(rng.pick([0, 31, 33, 64]))).slice(0, rng.pick([1, 32, 34, 65, 0]));
  else if (kind === 'marker') marker = rng.bool() ? rng.bytes(4) : native ? ERC20_META_PREFIX : NATIVE_META_PREFIX;
  else if (kind === 'native-asset' && native) assetBytes = rng.bool() ? new Uint8Array(20) : rng.bytes(20);
  else if (kind === 'erc20-asset' && !native) assetBytes = rng.bool() ? new Uint8Array(20) : strictHex('0x' + SENTINEL_LOWER);
  else if (kind === 'amount') {
    if (rng.bool()) net = amount === MAXV ? amount - 1n : amount + 1n;
    else metaAmount = rng.pick([0n, U256 - 1n, amount ^ 1n, amount + (1n << 128n)]);
  } else if (kind === 'net-invalid') net = rng.pick([0n, -1n, MAXV + 1n, 5, '5', null, undefined]);
  meta = concat(Uint8Array.of(rng.int(256)), marker, assetBytes, word(metaAmount));
  if (kind === 'meta-len') meta = rng.bool() ? meta.slice(0, rng.pick([0, 1, 56])) : concat(meta, rng.bytes(rng.pick([1, 7])));
  bytes = kind === 'enc-swap' ? encBytesPair(meta, key) : encBytesPair(key, meta);
  if (kind === 'enc-offset') {
    const which = rng.int(2);
    bytes.set(word(rng.pick([0n, 32n, 65n, 96n, 1n << 255n, BigInt(readWord(bytes, 32 * which)) + 32n])), 32 * which);
  } else if (kind === 'enc-padding') {
    const l1 = key.length;
    const gaps = [];
    for (let i = 96 + l1; i < 96 + ceil32(l1); i++) gaps.push(i);
    const off2 = 96 + ceil32(l1);
    for (let i = off2 + 32 + meta.length; i < bytes.length; i++) gaps.push(i);
    if (gaps.length) bytes[rng.pick(gaps)] = 1 + rng.int(255);
  } else if (kind === 'enc-trailing') bytes = concat(bytes, rng.bool() ? new Uint8Array(rng.pick([1, 31, 32, 64])) : rng.bytes(1 + rng.int(64)));
  else if (kind === 'enc-truncate') bytes = bytes.slice(0, bytes.length - 1 - rng.int(40));
  else if (kind === 'enc-lenword') {
    if (rng.bool()) bytes.set(word(rng.pick([0n, 32n, 34n, 57n, 1n << 64n, U256 - 1n])), 64);
    else {
      const off2 = 96 + ceil32(key.length);
      bytes.set(word(rng.pick([0n, 33n, 56n, 58n, 1n << 255n])), off2);
    }
  }
  let announce = '0x' + toHex(bytes);
  if (kind === 'hex-case') announce = rng.bool() ? '0x' + toHex(bytes).toUpperCase() : '0x' + randomCase(rng, toHex(bytes));
  else if (kind === 'hex-format') hexOverride = rng.pick([() => '0X' + toHex(bytes), () => toHex(bytes), () => announce + '0', () => replaceAt(announce, 2 + rng.int(announce.length - 2), rng.pick(NONHEX)), () => '0x', () => '', () => ' ' + announce, () => announce + '\n']);
  else if (kind === 'type') {
    hexOverride = rng.pick([() => 5, () => null, () => undefined, () => bytes, () => [announce]]);
    typedAnnounce = false;
  }
  if (hexOverride !== undefined) announce = hexOverride();
  const ref = refValidateAnnounce(announce, net, expectedAsset);
  const typed = typedAnnounce && typeof net === 'bigint' && (expectedAsset === undefined || expectedAsset.startsWith('0x'));
  const variant = `${kind}${eaMalformed ? ' expectedAsset-malformed' : ''} typed=${typed}`;
  ctx.check('validateSpPayAnnounce', eaMalformed ? `expectedAsset-malformed|${kind}` : variant, () => `validateSpPayAnnounce(${desc(announce)}, ${desc(net)}, ${desc(expectedAsset)})`, ref !== null ? { k: 'ret', v: ref } : { k: 'pse', code: 'INVALID_INPUT' }, run(() => sdk.validateSpPayAnnounce(announce, net, expectedAsset)), typed);
}

// ---------------------------------------------------------------- precheck of the references ------------------
function precheck() {
  const out = {};
  const req = (name, cond) => {
    out[name] = cond;
    if (!cond) throw new Error(`precheck failed: ${name}`);
  };
  req('P (lib/circuit.mjs) == @noble/curves bn254 Fr order', P === bn254_Fr.ORDER);
  req('Q (@noble/curves bn254 Fp order) > P', Q > P);
  req('sdk.SNARK_SCALAR_FIELD == P', sdk.SNARK_SCALAR_FIELD === P);
  req('sdk.MAX_VALUE == 2^128-1', sdk.MAX_VALUE === MAXV);
  req('keccak_256("") known answer', toHex(keccak_256(new Uint8Array(0))) === 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  // EIP-55 specification test vectors (https://eips.ethereum.org/EIPS/eip-55).
  const vec = ['0x52908400098527886E0F7030069857D2E4169EE7', '0x8617E340B3D01FA5F11F306F4090FD50E238070D', '0xde709f2102306220921060314715629080e2fb77', '0x27b1fdb04752bbc536007a920d24acb045561c26', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB', '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb'];
  req('eip55 reference reproduces the EIP-55 vectors', vec.every((a) => eip55(a.slice(2).toLowerCase()) === a));
  req('native sentinel checksum', SENTINEL === '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE');
  // Fixed valid meta-address for cheap negative build cases.
  const rng = new Rng(SEED, 0x7fffffff);
  const sp = secp256k1.getPublicKey(randScalar(rng), true);
  const vp = secp256k1.getPublicKey(randScalar(rng), true);
  FIXED_META = 'st:eth:0x' + toHex(sp) + toHex(vp);
  out.depositSelector = '0x' + SEL_DEPOSIT;
  return out;
}

// ---------------------------------------------------------------- provenance of the code under test -----------
// The dist/ files are what this campaign executes. Each is compared with a transpile (isolatedModules, the
// packages' ES2022/ESNext settings) of the same file at git HEAD, so the evidence states whether the tested code is
// exactly the committed source (concurrent uncommitted edits in the working tree are not tested).
// abi.js is on the exercised path: planDeposit encodes deposit calldata with poolAbi.
const PROV_FILES = { 'packages/pool-sdk': ['index', 'errors', 'field', 'chain', 'wire', 'withdrawal', 'announce', 'flows', 'notes', 'poseidon', 'abi'], 'packages/core-crypto': ['index', 'errors', 'stealth', 'keys', 'metadata', 'rng', 'secret', 'hex'] };
function provenance() {
  const out = {};
  for (const [pkg, files] of Object.entries(PROV_FILES)) {
    for (const f of files) {
      const distFile = join(ROOT, pkg, 'dist', `${f}.js`);
      const dist = readFileSync(distFile, 'utf8');
      let headMatch = null;
      try {
        const src = execFileSync('git', ['show', `HEAD:${pkg}/src/${f}.ts`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true, isolatedModules: true }, fileName: `${f}.ts` }).outputText;
        const norm = (t) => t.replace(/\n\/\/# sourceMappingURL=.*\n?$/, '').trimEnd();
        headMatch = norm(js) === norm(dist);
      } catch {
        headMatch = null;
      }
      out[`${pkg}/dist/${f}.js`] = { sha256: createHash('sha256').update(dist).digest('hex'), equalsTranspiledHeadSource: headMatch };
    }
  }
  return out;
}

// ---------------------------------------------------------------- driver ----------------------------------------
function execCase(sub, local, verbose = false) {
  const stream = sub === 'A' ? local : B_BASE + local;
  const rng = new Rng(SEED, stream);
  const ctx = new Ctx(sub, local, stream, verbose);
  try {
    (sub === 'A' ? caseA : caseB)(rng, ctx);
  } catch (e) {
    ctx.fails.push({ fn: 'HARNESS', variant: 'exception', typed: true, input: () => '(replay the case)', exp: { k: 'ret', v: null }, act: { k: 'other', name: e?.constructor?.name ?? 'Error', msg: String(e?.stack ?? e).slice(0, 400) }, m: 'harness-exception' });
  }
  ctx.fp = `${ctx.cls}|${rng.a}|${rng.d}|${ctx.sig};`;
  return ctx;
}

const freshSub = () => ({ next: 0, executed: 0, passed: 0, skipped: 0, checks: 0, classes: {}, functions: {}, findings: {}, observations: {}, caseDigest: '' });
const fresh = (prov) => ({ version: 1, campaign: 'fuzz-sdk-light', seed: SEED, targets: TARGET, startedAt: new Date().toISOString(), elapsedSec: 0, provenance: prov, subs: { A: freshSub(), B: freshSub() } });
const provKey = (p) => Object.entries(p).map(([k, v]) => `${k}:${v.sha256}`).join(',');

function account(S, ctx) {
  S.executed++;
  S.checks += ctx.checks;
  const c = (S.classes[ctx.cls] ??= { executed: 0, passed: 0, checks: 0, expectAccept: 0, expectReject: 0 });
  c.executed++;
  c.checks += ctx.checks;
  c.expectAccept += ctx.acc;
  c.expectReject += ctx.rej;
  for (const o of ctx.obs) S.observations[o] = (S.observations[o] ?? 0) + 1;
  for (const [k, acc, agree] of ctx.fnTally) {
    const t = (S.functions[k] ??= { checks: 0, expectAccept: 0, expectReject: 0, agree: 0 });
    t.checks++;
    if (acc) t.expectAccept++;
    else t.expectReject++;
    if (agree) t.agree++;
  }
  if (ctx.fails.length === 0) {
    S.passed++;
    c.passed++;
    return;
  }
  const seen = new Set();
  for (const f of ctx.fails) {
    const key = `${f.fn}|${f.variant}|expected ${expLabel(f.exp)}|got ${f.m}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const input = clip(f.input());
    const rec = { subCampaign: SUBNAME[ctx.sub], seed: SEED, caseIndex: ctx.stream, localIndex: ctx.local, input, expected: expDesc(f.exp), actual: outDesc(f.act), replay: `node scripts/zk-qualification/fuzz-sdk-light.mjs --seed ${SEED} --replay ${SUBNAME[ctx.sub]}:${ctx.local}` };
    const F = S.findings[key];
    if (F === undefined) {
      const tri = TRIAGE.find((t) => t.re.test(key));
      S.findings[key] = { key, rootCause: tri ? tri.id : 'UNTRIAGED', function: f.fn, inputClass: f.variant, expected: expLabel(f.exp), actual: f.m, withinTypedContract: f.typed, count: 1, first: rec, minimal: rec };
    } else {
      F.count++;
      if (input.length < F.minimal.input.length) F.minimal = rec;
    }
  }
}

function atomicWrite(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 1) + '\n');
  renameSync(tmp, file);
}

if (args.replay !== undefined) {
  const [s, i] = String(args.replay).split(':');
  const sub = s === 'A' || s === SUBNAME.A ? 'A' : s === 'B' || s === SUBNAME.B ? 'B' : null;
  if (sub === null || !/^\d+$/.test(i ?? '')) throw new Error('--replay malformed-arithmetic:<i> | serialization:<j>');
  precheck();
  const ctx = execCase(sub, Number(i), true);
  console.log(JSON.stringify({ subCampaign: SUBNAME[sub], seed: SEED, localIndex: Number(i), rngStream: ctx.stream, class: ctx.cls, checks: ctx.log, harnessErrors: ctx.fails.filter((f) => f.fn === 'HARNESS').map((f) => f.act.msg), observations: ctx.obs }, null, 1));
  process.exit(ctx.fails.length === 0 ? 0 : 1);
}

const pre = precheck();
const prov = provenance();
let st = existsSync(CKPT) && args.restart !== 'true' ? JSON.parse(readFileSync(CKPT, 'utf8')) : fresh(prov);
// A checkpoint is only resumed for the same seed, targets and byte-identical code under test.
if (st.seed !== SEED || st.targets.A !== TARGET.A || st.targets.B !== TARGET.B || st.version !== 1 || provKey(st.provenance ?? {}) !== provKey(prov)) st = fresh(prov);
const resumedFrom = { A: st.subs.A.next, B: st.subs.B.next };
const t0 = Date.now();
const elapsed0 = st.elapsedSec;
for (const sub of ['A', 'B']) {
  const S = st.subs[sub];
  const target = st.targets[sub];
  const chunk = Math.max(1, Math.ceil(target / 20));
  while (S.next < target) {
    const end = Math.min(target, S.next + chunk);
    const h = createHash('sha256');
    for (let i = S.next; i < end; i++) {
      const ctx = execCase(sub, i);
      account(S, ctx);
      h.update(ctx.fp);
    }
    S.caseDigest = createHash('sha256').update(S.caseDigest + h.digest('hex')).digest('hex');
    S.next = end;
    st.elapsedSec = elapsed0 + (Date.now() - t0) / 1000;
    atomicWrite(CKPT, st);
    const nf = Object.keys(S.findings).length;
    process.stderr.write(`[${SUBNAME[sub]}] ${end}/${target} passed=${S.passed} failedCases=${S.executed - S.passed} findingClasses=${nf} t=${st.elapsedSec.toFixed(1)}s\n`);
  }
}

const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
const provEnd = provenance();
const subOut = (sub) => {
  const S = st.subs[sub];
  const findings = Object.values(S.findings).sort((a, b) => Number(b.withinTypedContract) - Number(a.withinTypedContract) || b.count - a.count);
  return {
    target: st.targets[sub],
    executed: S.executed,
    passed: S.passed,
    failedCases: S.executed - S.passed,
    skipped: S.skipped,
    checks: S.checks,
    rngStreams: sub === 'A' ? `new Rng(seed, i), i in [0, ${st.targets.A})` : `new Rng(seed, ${B_BASE} + j), j in [0, ${st.targets.B})`,
    classes: S.classes,
    functions: S.functions,
    observations: S.observations,
    caseDigest: S.caseDigest,
    findingSummary: { classes: findings.length, withinTypedContract: findings.filter((f) => f.withinTypedContract).length, outsideTypedContract: findings.filter((f) => !f.withinTypedContract).length, affectedChecks: findings.reduce((n, f) => n + f.count, 0) },
    rootCauses: Object.fromEntries(
      [...new Set(findings.map((f) => f.rootCause))].map((id) => {
        const fs = findings.filter((f) => f.rootCause === id);
        return [id, { hint: TRIAGE.find((t) => t.id === id)?.hint ?? 'untriaged: needs manual review', findingClasses: fs.length, affectedChecks: fs.reduce((n, f) => n + f.count, 0), anyWithinTypedContract: fs.some((f) => f.withinTypedContract), functions: [...new Set(fs.map((f) => f.function))] }];
      }),
    ),
    findings,
  };
};
const subCampaigns = { [SUBNAME.A]: subOut('A'), [SUBNAME.B]: subOut('B') };
const verdict = Object.values(subCampaigns).every((s) => s.findings.length === 0 && s.executed >= s.target) ? 'PASS' : 'FAIL';
const result = {
  campaign: 'fuzz-sdk-light',
  mission: 'GP-ZK-FINAL',
  seed: SEED,
  node: process.version,
  durationSec: Math.round(st.elapsedSec * 10) / 10,
  startedAt: st.startedAt,
  finishedAt: new Date().toISOString(),
  resumedFrom,
  command: `node scripts/zk-qualification/fuzz-sdk-light.mjs --seed ${SEED}${SCALE !== 1 ? ` --scale ${SCALE}` : ''}${args.a ? ` --a ${args.a}` : ''}${args.b ? ` --b ${args.b}` : ''}`,
  gitHead: git.status === 0 ? git.stdout.trim() : null,
  productionUnderTest: {
    note: 'dist/ files executed by the campaign; equalsTranspiledHeadSource compares each with its git HEAD source transpiled with the package compiler settings.',
    files: st.provenance,
    unchangedDuringRun: provKey(provEnd) === provKey(st.provenance),
    allEqualHeadSource: Object.values(st.provenance).every((v) => v.equalsTranspiledHeadSource === true),
  },
  precheck: pre,
  subCampaigns,
  verdict,
  verdictNote: 'PASS iff zero findings and executed >= target in every sub-campaign. Each finding carries withinTypedContract (the input satisfies the TypeScript signature) and a rootCause id whose hint (subCampaigns.*.rootCauses) is a triage aid; neither changes the verdict. A case counts as passed only if every check in it agrees with the reference; affectedChecks counts disagreeing checks.',
  limitations: [
    'Tests the built dist/ files of packages/pool-sdk and packages/core-crypto at the recorded git HEAD (dist sha256 recorded); it does not rebuild them.',
    'References are hand-written from the JSDoc, INTERFACE.md section 4, the contract (_decodeAnnounce, Withdrawal ABI) and the EIP-55 / ERC-5564 specifications. Where the spec is silent the reference follows the documented SDK behaviour and the observation is counted: unknown wire keys are ignored (as the relayer body parser does); mixed-case addresses with an invalid EIP-55 checksum are accepted and normalised (viem isAddress strict:false is deliberate); the announce cap of 2048 bytes and the canonical abi.encode(bytes,bytes) requirement come from the SDK documentation, not from the contract (the contract decodes with abi.decode and is more permissive).',
    'Proof coordinates are judged against the BN254 base field Q (the verifier precompiles accept any coordinate < Q); public signals against the scalar field P (the snarkjs verifier returns false for >= P).',
    'JSON-level mutations go through JSON.parse (the relayer path), so "__proto__" is an own data property; inherited-property and Proxy/getter inputs are not generated.',
    'deriveNoteSecrets itself is not under test here: the 1-in-50 full planDeposit check uses the implemented formula (HKDF Extract+Expand, empty salt), whose departure from the spec text is tracked separately as GPZK-01 (commitment-parity.json).',
    'buildSpPayAnnounce is checked against a receiver-side ERC-5564 derivation using @noble/curves for the curve arithmetic (the same curve library core-crypto uses); the ephemeral scalar is predicted from the injected deterministic RandomSource under the documented rejection-sampling rule.',
    'Rng state is a 32-bit mix of (seed, stream): within one run all streams are distinct, but a case of one seed can rarely coincide with a case of another seed.',
    'Single-threaded, CPU-only; no network, no chain.',
  ],
};
atomicWrite(OUT, result);
rmSync(CKPT, { force: true });
console.log(JSON.stringify({ verdict, out: relative(ROOT, OUT), durationSec: result.durationSec, executed: Object.fromEntries(Object.entries(subCampaigns).map(([k, s]) => [k, `${s.executed}/${s.target} passed=${s.passed} findingClasses=${s.findings.length}`])) }));
process.exit(verdict === 'PASS' ? 0 : 1);
