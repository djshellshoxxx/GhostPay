/**
 * WS-11: an injected random source must honour the Web Crypto contract: `getRandomValues(buf)`
 * fills `buf` in place and returns that same object. A source that returned another array (or
 * nothing), or never wrote, left the caller's buffer at zero: `randomBelow` then answered 0 and
 * `padBody` padded with "000...", silently.
 */
import { describe, expect, it } from 'vitest';
import { MetadataHardeningError, padBody, randomBelow, randomInt, shuffle, type RandomSource } from './index.js';
import { seededRng } from './testutil.testutil.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (e) {
    return e instanceof MetadataHardeningError ? e.code : `untyped:${String(e)}`;
  }
}

/** Fills a fresh array instead of the given one (the given one stays untouched). */
const copying: RandomSource = {
  getRandomValues<T extends ArrayBufferView | null>(a: T): T {
    return new Uint8Array(a === null ? 0 : a.byteLength).fill(7) as unknown as T;
  },
};
/** Returns the given array without writing to it. */
const noop: RandomSource = {
  getRandomValues<T extends ArrayBufferView | null>(a: T): T {
    return a;
  },
};

describe('WS-11 resolveRng: every draw is checked against the Web Crypto contract', () => {
  it('a source that returns a different array is INVALID_INPUT, never a silent zero', () => {
    expect(codeOf(() => randomBelow(1000n, copying))).toBe('INVALID_INPUT');
    expect(codeOf(() => randomBelow(1n << 200n, copying))).toBe('INVALID_INPUT');
    expect(codeOf(() => padBody({ a: 1 }, undefined, copying))).toBe('INVALID_INPUT');
    expect(codeOf(() => shuffle([1, 2, 3], copying))).toBe('INVALID_INPUT');
  });

  it('a source that returns nothing is INVALID_INPUT', () => {
    expect(codeOf(() => randomInt(10, { getRandomValues: () => undefined } as never))).toBe('INVALID_INPUT');
  });

  it('a source that leaves a draw of 16 bytes or more unfilled is INVALID_INPUT', () => {
    expect(codeOf(() => padBody({ a: 1 }, undefined, noop))).toBe('INVALID_INPUT');
    expect(codeOf(() => randomBelow(1n << 200n, noop))).toBe('INVALID_INPUT');
  });

  it('a source that leaves a short draw unfilled ends in a typed failure for a bound that is not a power of two', () => {
    expect(codeOf(() => randomBelow(1000n, noop))).toBe('INVALID_INPUT');
    expect(codeOf(() => randomInt(6, noop))).toBe('INVALID_INPUT');
  });

  it('getRandomValues is read once and called on its source (a getter cannot swap it after the check)', () => {
    let reads = 0;
    const source = {
      get getRandomValues(): unknown {
        reads++;
        return reads === 1
          ? function (this: unknown, a: Uint8Array): Uint8Array {
              expect(this).toBe(source);
              return a.fill(1);
            }
          : 5;
      },
    };
    expect(codeOf(() => randomBelow(1000n, source as never))).toBe('NO_THROW');
    expect(reads).toBe(1);
  });

  it('a conforming source gives exactly the draws it gave before', () => {
    expect(randomBelow(10n ** 30n, seededRng(5))).toBe(397921880939723464378605361569n);
    expect(randomBelow(1000n, seededRng(5))).toBe(261n);
    expect(shuffle([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], seededRng(9))).toEqual([7, 3, 1, 4, 2, 8, 5, 9, 6, 10]);
    expect(padBody({ a: 1 }, [64], seededRng(3))).toBe('{"a":1,"pad":"63034749cbf343040f4f010a838acb4fb7f7a482bb5161d6"}');
    expect(randomBelow(5n)).toBeLessThan(5n); // the global Web Crypto source still works
  });
});
