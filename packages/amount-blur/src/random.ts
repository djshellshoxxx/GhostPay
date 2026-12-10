import { AmountBlurError, fail, guardRead } from './errors.js';

/** Injected CSPRNG. Same shape as `RandomSource` in invoice-schema. */
export type RandomSource = Pick<Crypto, 'getRandomValues'>;

const MAX_ATTEMPTS = 256;

function assertRandomSource(random: RandomSource): void {
  try {
    if (random === null || typeof random !== 'object' || typeof random.getRandomValues !== 'function') {
      fail('RANDOM_FAILED', 'random source failed');
    }
  } catch (err) {
    if (err instanceof AmountBlurError) throw err;
    fail('RANDOM_FAILED', 'random source failed');
  }
}

/**
 * Uniform integer in `[0, n)` by rejection sampling (no modulo bias).
 *
 * @security Only the injected source is used; a failing or stuck source throws instead of degrading.
 * @param random CSPRNG.
 * @param n Exclusive upper bound, `1 <= n <= 2^256`.
 * @returns Uniform value below `n`.
 * @throws {AmountBlurError} `INVALID_INPUT` for a bad bound, `RANDOM_FAILED` when the source throws or never yields an acceptable value.
 */
export function randomBelow(random: RandomSource, n: bigint): bigint {
  if (typeof n !== 'bigint' || n < 1n || n > 1n << 256n) fail('INVALID_INPUT', 'random bound out of range');
  assertRandomSource(random);
  if (n === 1n) return 0n;
  const bits = (n - 1n).toString(2).length;
  const bytes = Math.ceil(bits / 8);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const buf = new Uint8Array(bytes);
    try {
      random.getRandomValues(buf);
    } catch {
      return fail('RANDOM_FAILED', 'random source failed');
    }
    let v = 0n;
    for (const b of buf) v = (v << 8n) | BigInt(b);
    v &= (1n << BigInt(bits)) - 1n;
    if (v < n) return v;
  }
  return fail('RANDOM_FAILED', 'random source produced no usable value');
}

/**
 * Uniform integer in `[lo, hi]` (both safe integers).
 *
 * @param random CSPRNG.
 * @param lo Inclusive lower bound.
 * @param hi Inclusive upper bound, `>= lo`.
 * @returns Uniform value.
 */
export function randomInt(random: RandomSource, lo: number, hi: number): number {
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi < lo) fail('INVALID_INPUT', 'random range invalid');
  const span = BigInt(hi) - BigInt(lo) + 1n;
  const val = Number(BigInt(lo) + randomBelow(random, span));
  return val === 0 ? 0 : val;
}

/**
 * Fisher-Yates shuffle with rejection-sampled indices. Returns a new array.
 *
 * @param random CSPRNG.
 * @param items Input items (not modified).
 * @returns Uniformly shuffled copy.
 */
export function shuffle<T>(random: RandomSource, items: readonly T[]): T[] {
  const out = guardRead(() => {
    const check: unknown = items;
    if (!Array.isArray(check)) fail('INVALID_INPUT', 'items must be an array');
    // Copy by index into a plain array: slice() would let a subclass's Symbol.species choose the result.
    const n = items.length;
    const copy: T[] = [];
    for (let i = 0; i < n; i += 1) copy.push(items[i] as T);
    return copy;
  });
  assertRandomSource(random);
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Number(randomBelow(random, BigInt(i + 1)));
    const a = out[i] as T;
    out[i] = out[j] as T;
    out[j] = a;
  }
  return out;
}
