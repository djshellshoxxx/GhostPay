// Re-verification bypass of CR-7/CR-8 (2026-12-03): the seed was checked through `.length` and
// indexing but copied with `Uint8Array.from`, which follows the iterator. A subclass `length` getter
// or an own `Symbol.iterator` could make the checked bytes differ from the derived ones. The seed is
// now copied once through the intrinsic length and integer indexing, and that copy is checked.
import { describe, expect, it } from 'vitest';
import { deriveChainKeys, deriveInvoiceKeyRange, deriveInvoiceKeys } from './derive.js';
import { MetadataHardeningError } from './errors.js';

const codeOf = (f: () => unknown): string => {
  try {
    f();
    return 'NO_THROW';
  } catch (e) {
    return e instanceof MetadataHardeningError ? e.code : 'OTHER';
  }
};
const plain = (): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const withIterator = (bytes: number[]): Uint8Array => {
  const s = plain();
  Object.defineProperty(s, Symbol.iterator, { value: function* () { yield* bytes; } });
  return s;
};
const entryPoints: [string, (seed: Uint8Array) => string][] = [
  ['deriveInvoiceKeys', (seed) => deriveInvoiceKeys(seed, 3, { chainId: 84532 }).metaAddress],
  ['deriveChainKeys', (seed) => deriveChainKeys(seed, 84532).metaAddress],
  ['deriveInvoiceKeyRange', (seed) => deriveInvoiceKeyRange(seed, 3, 1, { chainId: 84532 })[0]?.metaAddress ?? ''],
];

describe('the checked seed bytes are the derived seed bytes', () => {
  for (const [name, run] of entryPoints) {
    it(`${name}: an own iterator is ignored (no all-zero, short or long seed through it)`, () => {
      const expected = run(plain());
      expect(run(withIterator(new Array<number>(32).fill(0)))).toBe(expected);
      expect(run(withIterator([5]))).toBe(expected);
      expect(run(withIterator(new Array<number>(1000).fill(7)))).toBe(expected);
    });
    it(`${name}: a subclass length getter cannot widen or narrow the real length`, () => {
      class Short extends Uint8Array {
        override get length(): number {
          return 32;
        }
      }
      class Long extends Uint8Array {
        override get length(): number {
          return 40;
        }
      }
      expect(codeOf(() => run(new Short([5])))).toBe('INVALID_INPUT');
      expect(codeOf(() => run(new Long(1000).map((_, i) => i)))).toBe('INVALID_INPUT');
      expect(codeOf(() => run(new Short(plain())))).toBe('NO_THROW');
    });
  }
  it('the caller buffer is left untouched', () => {
    const s = plain();
    deriveInvoiceKeys(s, 0);
    expect(Array.from(s)).toEqual(Array.from(plain()));
  });
});
