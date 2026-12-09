// Seeded deterministic PRNG (sfc32 over a sha256-derived state) plus small generators.
// Synthetic data only. Nothing here is cryptographically secure; it only makes campaigns reproducible.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export class Rng {
  /** @param {number|string} seed @param {string} [label] independent stream per label */
  constructor(seed, label = '') {
    this.seed = seed;
    this.label = label;
    const h = sha256(utf8ToBytes(`p12f/${String(seed)}/${label}`));
    const v = new DataView(h.buffer, h.byteOffset, h.byteLength);
    this.a = v.getUint32(0);
    this.b = v.getUint32(4);
    this.c = v.getUint32(8);
    this.d = v.getUint32(12);
    for (let i = 0; i < 12; i++) this.u32();
  }

  u32() {
    this.a >>>= 0; this.b >>>= 0; this.c >>>= 0; this.d >>>= 0;
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) | 0;
    return t >>> 0;
  }

  /** Uniform integer in [0, n). */
  int(n) {
    if (!(n > 0)) return 0;
    return Math.floor((this.u32() / 4294967296) * n);
  }

  range(lo, hi) { return lo + this.int(hi - lo + 1); }
  chance(p) { return this.u32() / 4294967296 < p; }
  pick(arr) { return arr[this.int(arr.length)]; }
  /** Weighted pick: entries are [weight, value]. */
  weighted(entries) {
    const total = entries.reduce((s, [w]) => s + w, 0);
    let r = this.int(total);
    for (const [w, v] of entries) { if (r < w) return v; r -= w; }
    return entries[entries.length - 1][1];
  }
  bytes(n) { const out = new Uint8Array(n); for (let i = 0; i < n; i++) out[i] = this.u32() & 0xff; return out; }
  hex(nBytes) { return bytesToHex(this.bytes(nBytes)); }
  /** Child stream, independent of how many values were drawn from the parent. */
  child(label) { return new Rng(this.seed, `${this.label}/${label}`); }
}

/** Deterministic 32-byte key material from a label. Synthetic only. */
export function syntheticKey(seed, label) {
  return sha256(utf8ToBytes(`p12f/key/${String(seed)}/${label}`));
}

/** A sha256-counter RandomSource ({ getRandomValues }) as used by the repo's own seeded test helpers. */
export function seededRandomSource(seedLabel) {
  let counter = 0;
  return {
    getRandomValues(array) {
      if (array === null) return array;
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      let off = 0;
      while (off < view.length) {
        const block = sha256(utf8ToBytes(`${seedLabel}:${counter++}`));
        const n = Math.min(block.length, view.length - off);
        view.set(block.subarray(0, n), off);
        off += n;
      }
      return array;
    },
  };
}

const NASTY_STRINGS = [
  '', ' ', '0', '-1', 'null', 'undefined', 'true', '__proto__', 'constructor', 'prototype', '0x', '0X' + 'a'.repeat(64),
  '\u0000', '\u202e', '\ufeff', '\u200b', '\u00e9', 'e\u0301', '\ud800', '\udc00', '\u{1f600}', '\uff10\uff11',
  '\u0660\u0661', '1e3', '1.0', '9'.repeat(78), '9'.repeat(79), '9'.repeat(5000), 'A'.repeat(70000),
  '0x' + 'ab'.repeat(32), '0x' + 'AB'.repeat(32), '0x' + 'ab'.repeat(20), '0x' + 'AB'.repeat(20), 'native', 'NATIVE', ' native',
  '\\u0030', '\n', '\t', '"', '\\', '{', '[', '</script>', '%00', '../../etc/passwd',
];
export function nastyString(rng) { return rng.pick(NASTY_STRINGS); }

/** Edge numbers as JSON-safe JS numbers (raw literal tokens are handled by jsonmut). */
const NASTY_NUMBERS = [0, 1, 2, 255, 256, 2 ** 31 - 1, 2 ** 31, 2 ** 32, 2 ** 53 - 1, 2 ** 53, -1, -0, 1.5, 1e21, 1e-7, Infinity, -Infinity, NaN];
export function nastyNumber(rng) { return rng.pick(NASTY_NUMBERS); }
