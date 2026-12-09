import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { approve, buildTx, routerPayment } from './build.testutil.js';
import { decodeTx } from './decode.js';

/**
 * Seeded fuzz of the documented contract "decodeTx never throws": random calldata, valid router/ERC-20 payloads with
 * random head words replaced (covers uint8 `v` and every other narrow integer), and random truncation or extension.
 */
const SEED = 0x20261203;
const bases = [
  buildTx(routerPayment({ method: 'payERC20WithPermit' })),
  buildTx(routerPayment({ method: 'payERC20' })),
  buildTx(approve()),
];
const word = fc.oneof(
  fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }),
  fc.bigInt({ min: 0n, max: 1n << 64n }),
  fc.constantFrom(0n, 255n, 256n, (1n << 53n) - 1n, 1n << 53n, 1n << 160n, (1n << 256n) - 1n),
);
const hexBytes = (max: number) =>
  fc
    .uint8Array({ maxLength: max })
    .map((b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''));

function decodeOrThrow(data: string, base = bases[0]!): unknown {
  return decodeTx({ ...base, data: `0x${data}` });
}

describe('decodeTx never throws (seeded fuzz)', () => {
  it('random calldata, including real selectors with random arguments', () => {
    const selectors = bases.map((b) => b.data.slice(2, 10));
    fc.assert(
      fc.property(
        fc.option(fc.constantFrom(...selectors), { nil: undefined }),
        hexBytes(400),
        (sel, rest) => {
          expect(() => decodeOrThrow(`${sel ?? ''}${rest}`)).not.toThrow();
        },
      ),
      { seed: SEED, numRuns: 400 },
    );
  });

  it('valid payloads with one head word replaced', () => {
    fc.assert(
      fc.property(fc.nat({ max: bases.length - 1 }), fc.nat({ max: 15 }), word, (b, i, w) => {
        const base = bases[b]!;
        const body = base.data.slice(10);
        const index = i % Math.max(1, Math.floor(body.length / 64));
        const data = `${base.data.slice(2, 10)}${body.slice(0, index * 64)}${w.toString(16).padStart(64, '0')}${body.slice(index * 64 + 64)}`;
        let result: unknown;
        expect(() => {
          result = decodeOrThrow(data, base);
        }).not.toThrow();
        expect(result).toBeTypeOf('object');
      }),
      { seed: SEED + 1, numRuns: 400 },
    );
  });

  it('valid payloads truncated or extended', () => {
    fc.assert(
      fc.property(fc.nat({ max: bases.length - 1 }), fc.nat({ max: 2000 }), hexBytes(64), (b, cut, extra) => {
        const base = bases[b]!;
        const data = base.data.slice(2, 2 + Math.min(cut, base.data.length - 2)) + extra;
        expect(() => decodeOrThrow(data, base)).not.toThrow();
      }),
      { seed: SEED + 2, numRuns: 300 },
    );
  });
});
