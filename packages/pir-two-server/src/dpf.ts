import { sha256 } from '@noble/hashes/sha2.js';
import { PirError, requireArg } from './errors.js';
import { csprng, type RandomBytes } from './rand.js';

/** Current DPF wire format version (`dpf-pir-v1`). */
export const DPF_VERSION = 1;
/** Maximum binary tree depth supported (2^20 = 1,048,576 pages). */
export const DPF_MAX_DEPTH = 20;
/** Maximum page count supported by DPF queries. */
export const DPF_MAX_PAGES = 1 << DPF_MAX_DEPTH;

const SEED_BYTES = 16;
const CW_BYTES = 18; // sCW(16) + tLCW(1) + tRCW(1)
const HEADER_BYTES = 3 + SEED_BYTES; // version(1) + party(1) + depth(1) + rootSeed(16)
const PRG_DOMAIN = new TextEncoder().encode('ghostpay:dpf-prg:v1\0');

const u8 = (b: Uint8Array, i: number): number => b[i] ?? 0;

function invalidDpf(msg = 'malformed dpf input'): never {
  throw new PirError('INVALID_ARGUMENT', msg);
}

/** Tree depth required for `pageCount` pages (`1..20`). */
export function dpfDepth(pageCount: number): number {
  requireArg(Number.isInteger(pageCount) && pageCount >= 1 && pageCount <= DPF_MAX_PAGES, 'page count out of range');
  return pageCount === 1 ? 1 : 32 - Math.clz32(pageCount - 1);
}

/** Exact serialized DPF key length in bytes for `pageCount` pages. */
export function dpfKeyBytes(pageCount: number): number {
  return HEADER_BYTES + CW_BYTES * dpfDepth(pageCount);
}

interface PrgState {
  readonly buf: Uint8Array;
  readonly sL: Uint8Array;
  readonly sR: Uint8Array;
  tL: number;
  tR: number;
}

function makePrgScratch(): PrgState {
  const buf = new Uint8Array(PRG_DOMAIN.length + SEED_BYTES + 1);
  buf.set(PRG_DOMAIN, 0);
  return {
    buf,
    sL: new Uint8Array(SEED_BYTES),
    sR: new Uint8Array(SEED_BYTES),
    tL: 0,
    tR: 0,
  };
}

function evalPrg(st: PrgState, seed: Uint8Array, seedOffset: number): void {
  st.buf.set(seed.subarray(seedOffset, seedOffset + SEED_BYTES), PRG_DOMAIN.length);
  const tagIdx = PRG_DOMAIN.length + SEED_BYTES;
  st.buf[tagIdx] = 0;
  const h0 = sha256(st.buf);
  st.sL.set(h0.subarray(0, SEED_BYTES));
  st.tL = u8(h0, SEED_BYTES) & 1;

  st.buf[tagIdx] = 1;
  const h1 = sha256(st.buf);
  st.sR.set(h1.subarray(0, SEED_BYTES));
  st.tR = u8(h1, SEED_BYTES) & 1;
}

/** Generates a 2-party BGI-16 DPF key pair `(kA, kB)` selecting `index` out of `pageCount`. */
export function dpfGen(
  pageCount: number,
  index: number,
  rng: RandomBytes = csprng,
): { readonly kA: Uint8Array; readonly kB: Uint8Array } {
  const depth = dpfDepth(pageCount);
  requireArg(Number.isInteger(index) && index >= 0 && index < pageCount, 'index out of range');
  const s0Init = rng(SEED_BYTES);
  const s1Init = rng(SEED_BYTES);
  if (
    !(s0Init instanceof Uint8Array) ||
    !(s1Init instanceof Uint8Array) ||
    s0Init.length !== SEED_BYTES ||
    s1Init.length !== SEED_BYTES
  ) {
    throw new PirError('RNG_FAILURE', 'rng returned wrong byte count');
  }

  const keyLen = HEADER_BYTES + CW_BYTES * depth;
  const kA = new Uint8Array(keyLen);
  const kB = new Uint8Array(keyLen);
  kA[0] = DPF_VERSION;
  kA[1] = 0;
  kA[2] = depth;
  kA.set(s0Init, 3);

  kB[0] = DPF_VERSION;
  kB[1] = 1;
  kB[2] = depth;
  kB.set(s1Init, 3);

  const s0 = Uint8Array.from(s0Init);
  const s1 = Uint8Array.from(s1Init);
  let t0 = 0;
  let t1 = 1;
  const g0 = makePrgScratch();
  const g1 = makePrgScratch();

  try {
    for (let lvl = 0; lvl < depth; lvl++) {
      const bit = (index >>> (depth - 1 - lvl)) & 1;
      evalPrg(g0, s0, 0);
      evalPrg(g1, s1, 0);

      const keepL = bit === 0;
      const g0LoseS = keepL ? g0.sR : g0.sL;
      const g1LoseS = keepL ? g1.sR : g1.sL;
      const tLCW = g0.tL ^ g1.tL ^ (bit === 0 ? 1 : 0);
      const tRCW = g0.tR ^ g1.tR ^ (bit === 1 ? 1 : 0);

      const cwOff = HEADER_BYTES + lvl * CW_BYTES;
      for (let i = 0; i < SEED_BYTES; i++) {
        const sCwByte = u8(g0LoseS, i) ^ u8(g1LoseS, i);
        kA[cwOff + i] = sCwByte;
        kB[cwOff + i] = sCwByte;
      }
      kA[cwOff + SEED_BYTES] = tLCW;
      kA[cwOff + SEED_BYTES + 1] = tRCW;
      kB[cwOff + SEED_BYTES] = tLCW;
      kB[cwOff + SEED_BYTES + 1] = tRCW;

      const sKeep0 = keepL ? g0.sL : g0.sR;
      const sKeep1 = keepL ? g1.sL : g1.sR;
      const tKeep0 = keepL ? g0.tL : g0.tR;
      const tKeep1 = keepL ? g1.tL : g1.tR;
      const tKeepCW = keepL ? tLCW : tRCW;

      for (let i = 0; i < SEED_BYTES; i++) {
        const cwByte = u8(kA, cwOff + i);
        s0[i] = u8(sKeep0, i) ^ (t0 === 1 ? cwByte : 0);
        s1[i] = u8(sKeep1, i) ^ (t1 === 1 ? cwByte : 0);
      }
      t0 = tKeep0 ^ (t0 & tKeepCW);
      t1 = tKeep1 ^ (t1 & tKeepCW);
    }
    return { kA, kB };
  } finally {
    s0.fill(0);
    s1.fill(0);
    g0.buf.fill(0);
    g1.buf.fill(0);
    g0.sL.fill(0);
    g0.sR.fill(0);
    g1.sL.fill(0);
    g1.sR.fill(0);
  }
}

function validateWireKey(keyBytes: Uint8Array, pageCount: number): { party: number; depth: number } {
  const depth = dpfDepth(pageCount);
  if (!(keyBytes instanceof Uint8Array)) invalidDpf('invalid dpf key');
  if (keyBytes.length !== HEADER_BYTES + CW_BYTES * depth) invalidDpf('dpf key length mismatch');
  if (keyBytes[0] !== DPF_VERSION) invalidDpf('unsupported dpf version');
  const party = keyBytes[1];
  if (party !== 0 && party !== 1) invalidDpf('invalid dpf party');
  if (keyBytes[2] !== depth) invalidDpf('dpf depth mismatch');
  for (let lvl = 0; lvl < depth; lvl++) {
    const off = HEADER_BYTES + lvl * CW_BYTES;
    if (u8(keyBytes, off + SEED_BYTES) > 1 || u8(keyBytes, off + SEED_BYTES + 1) > 1) {
      invalidDpf('invalid dpf control bit');
    }
  }
  return { party, depth };
}

function evalDfs(
  keyBytes: Uint8Array,
  pageCount: number,
  onLeaf: (idx: number, t: number) => void,
): void {
  const { party, depth } = validateWireKey(keyBytes, pageCount);
  const stackCap = depth * 2 + 2;
  const seeds = new Uint8Array(stackCap * SEED_BYTES);
  const ts = new Uint8Array(stackCap);
  const lvls = new Uint8Array(stackCap);
  const idxs = new Uint32Array(stackCap);
  const prg = makePrgScratch();

  seeds.set(keyBytes.subarray(3, HEADER_BYTES), 0);
  ts[0] = party;
  lvls[0] = 0;
  idxs[0] = 0;
  let sp = 1;

  try {
    while (sp > 0) {
      sp--;
      const lvl = lvls[sp]!;
      const t = ts[sp]!;
      const idx = idxs[sp]!;
      const startLeaf = idx << (depth - lvl);
      if (startLeaf >= pageCount) continue;

      if (lvl === depth) {
        onLeaf(idx, t);
        continue;
      }

      evalPrg(prg, seeds, sp * SEED_BYTES);
      const cwOff = HEADER_BYTES + lvl * CW_BYTES;
      const tLCW = u8(keyBytes, cwOff + SEED_BYTES);
      const tRCW = u8(keyBytes, cwOff + SEED_BYTES + 1);

      const rightSlot = sp;
      const rightOff = rightSlot * SEED_BYTES;
      for (let i = 0; i < SEED_BYTES; i++) {
        seeds[rightOff + i] = u8(prg.sR, i) ^ (t === 1 ? u8(keyBytes, cwOff + i) : 0);
      }
      ts[rightSlot] = prg.tR ^ (t & tRCW);
      lvls[rightSlot] = lvl + 1;
      idxs[rightSlot] = idx * 2 + 1;

      const leftSlot = sp + 1;
      const leftOff = leftSlot * SEED_BYTES;
      for (let i = 0; i < SEED_BYTES; i++) {
        seeds[leftOff + i] = u8(prg.sL, i) ^ (t === 1 ? u8(keyBytes, cwOff + i) : 0);
      }
      ts[leftSlot] = prg.tL ^ (t & tLCW);
      lvls[leftSlot] = lvl + 1;
      idxs[leftSlot] = idx * 2;

      sp += 2;
    }
  } finally {
    seeds.fill(0);
    prg.buf.fill(0);
    prg.sL.fill(0);
    prg.sR.fill(0);
  }
}

/** Evaluates a single-party DPF key into a packed bitset (`ceil(pageCount / 8)` bytes, LSB-first). */
export function dpfEvalFull(keyBytes: Uint8Array, pageCount: number): Uint8Array {
  const out = new Uint8Array(Math.ceil(pageCount / 8));
  evalDfs(keyBytes, pageCount, (idx, t) => {
    if (t === 1) {
      out[idx >> 3] = u8(out, idx >> 3) | (1 << (idx & 7));
    }
  });
  return out;
}

/** Streaming O(depth)-memory evaluation of a DPF key against equal-length `pages`. */
export function dpfAnswer(pages: readonly Uint8Array[], keyBytes: Uint8Array): Uint8Array {
  requireArg(pages.length >= 1 && pages.length <= DPF_MAX_PAGES, 'empty or oversized page list');
  const pageBytes = pages[0]?.length ?? 0;
  requireArg(pageBytes >= 1, 'empty page');
  for (let i = 1; i < pages.length; i++) {
    if (pages[i]?.length !== pageBytes) invalidDpf('inconsistent page size');
  }
  const out = new Uint8Array(pageBytes);
  evalDfs(keyBytes, pages.length, (idx, t) => {
    if (t === 1) {
      const page = pages[idx]!;
      for (let b = 0; b < pageBytes; b++) {
        out[b] = u8(out, b) ^ u8(page, b);
      }
    }
  });
  return out;
}

/** Combines two equal-length server DPF answers (`a ^ b`). */
export function dpfCombine(a: Uint8Array, b: Uint8Array): Uint8Array {
  requireArg(a instanceof Uint8Array && b instanceof Uint8Array && a.length >= 1 && a.length === b.length, 'answer size mismatch');
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = u8(a, i) ^ u8(b, i);
  }
  return out;
}
