// GP-ZK-FINAL qualification harness: deterministic PRNG.
// Original work for GhostPay (UNLICENSED). sfc32 (public-domain algorithm by Chris Doty-Humphrey) seeded via
// splitmix32 so every campaign case is reproducible from (seed, caseIndex).

/** splitmix32 step, used only to expand a 32-bit seed into the sfc32 state. */
function splitmix32(a) {
  return () => {
    a = (a + 0x9e3779b9) | 0;
    let t = a ^ (a >>> 16);
    t = Math.imul(t, 0x21f0aaad);
    t ^= t >>> 15;
    t = Math.imul(t, 0x735a2d97);
    t ^= t >>> 15;
    return t >>> 0;
  };
}

/**
 * Deterministic generator. `seed` and `stream` are uint32; the pair (seed, stream) gives an independent sequence,
 * so case `i` of a campaign is `new Rng(seed, i)` and can be replayed alone.
 */
export class Rng {
  constructor(seed, stream = 0) {
    if (!Number.isInteger(seed) || !Number.isInteger(stream)) throw new TypeError('seed and stream must be integers');
    const sm = splitmix32((seed ^ Math.imul(stream + 1, 0x85ebca6b)) >>> 0);
    this.a = sm();
    this.b = sm();
    this.c = sm();
    this.d = sm();
    for (let i = 0; i < 12; i++) this.u32();
  }

  /** Next uint32. */
  u32() {
    let { a, b, c, d } = this;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    return t >>> 0;
  }

  /** Uniform integer in [0, n) for n <= 2^32 (rejection sampling, no modulo bias). */
  int(n) {
    if (!Number.isInteger(n) || n <= 0 || n > 2 ** 32) throw new RangeError('int(n) needs 0 < n <= 2^32');
    const limit = 2 ** 32 - (2 ** 32 % n);
    for (;;) {
      const x = this.u32();
      if (x < limit) return x % n;
    }
  }

  bool() {
    return (this.u32() & 1) === 1;
  }

  pick(arr) {
    return arr[this.int(arr.length)];
  }

  /** Uniform bigint with exactly `bits` random bits (value in [0, 2^bits)). */
  bits(bits) {
    let r = 0n;
    let left = bits;
    while (left > 0) {
      const take = Math.min(32, left);
      r = (r << BigInt(take)) | BigInt(this.u32() >>> (32 - take));
      left -= take;
    }
    return r;
  }

  /** Uniform bigint in [0, n) for bigint n > 0 (rejection sampling). */
  below(n) {
    if (typeof n !== 'bigint' || n <= 0n) throw new RangeError('below(n) needs bigint n > 0');
    const bits = n.toString(2).length;
    for (;;) {
      const x = this.bits(bits);
      if (x < n) return x;
    }
  }

  /**
   * Boundary-biased bigint in [lo, hi]: half the draws land on or next to an edge (lo, lo+1, hi-1, hi, powers of two
   * inside the range), the rest are uniform. Used to concentrate fuzz cases where off-by-one defects live.
   */
  edgy(lo, hi) {
    if (hi < lo) throw new RangeError('edgy: hi < lo');
    if (this.bool()) {
      const span = hi - lo;
      const cands = [lo, hi];
      if (span >= 1n) cands.push(lo + 1n, hi - 1n);
      for (let k = 0n; (1n << k) <= hi; k++) {
        for (const d of [-1n, 0n, 1n]) {
          const v = (1n << k) + d;
          if (v >= lo && v <= hi) cands.push(v);
        }
        if (k > 300n) break;
      }
      return cands[this.int(cands.length)];
    }
    return lo + this.below(hi - lo + 1n);
  }

  bytes(n) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = this.u32() & 0xff;
    return out;
  }
}
