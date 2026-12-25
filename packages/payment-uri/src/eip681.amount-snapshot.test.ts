import { describe, expect, it } from 'vitest';
import {
  buildEip681Erc20,
  buildEip681Native,
  parseEip681,
  parseEip681Number,
  PaymentUriError,
} from './index.js';

const TOKEN = '0x0000000000000000000000000000000000000001';
const RECIPIENT = '0x0000000000000000000000000000000000000002';

describe('EIP-681 amount validation and serialization', () => {
  it('uses the same validated native wei amount even when a getter changes afterwards', () => {
    let reads = 0;
    const input = {
      address: RECIPIENT,
      get value(): bigint {
        reads += 1;
        return reads === 1 ? 5n : 0n;
      },
    };

    const uri = buildEip681Native(input);
    expect(uri).toBe(`ethereum:${RECIPIENT}?value=5`);
    expect(parseEip681(uri)).toMatchObject({ kind: 'native', value: 5n });
    expect(reads).toBe(1);
  });

  it('uses the same validated ERC-20 amount even when a getter changes afterwards', () => {
    let reads = 0;
    const input = {
      token: TOKEN,
      recipient: RECIPIENT,
      get amount(): bigint {
        reads += 1;
        return reads === 1 ? 7n : -1n;
      },
    };

    const uri = buildEip681Erc20(input);
    expect(uri).toBe(`ethereum:${TOKEN}/transfer?address=${RECIPIENT}&uint256=7`);
    expect(parseEip681(uri)).toMatchObject({ kind: 'erc20-transfer', amount: 7n });
    expect(reads).toBe(1);
  });

  it('preserves optional absent amounts and ordinary positive amounts', () => {
    expect(buildEip681Native({ address: RECIPIENT })).toBe(`ethereum:${RECIPIENT}`);
    expect(buildEip681Erc20({ token: TOKEN, recipient: RECIPIENT })).toBe(
      `ethereum:${TOKEN}/transfer?address=${RECIPIENT}`,
    );
    expect(parseEip681(buildEip681Native({ address: RECIPIENT, value: 1n }))).toMatchObject({
      kind: 'native',
      value: 1n,
    });
  });

  it('accepts in-range scientific numbers whose exponent alone exceeds 77', () => {
    // The documented rule is exponent >= fraction digits and result <= uint256 max; the exponent by itself is not a bound.
    expect(parseEip681Number('0.1e78')).toBe(10n ** 77n);
    expect(parseEip681Number(`0.${'0'.repeat(62)}1e78`)).toBe(10n ** 15n);
    expect(parseEip681(`ethereum:${RECIPIENT}?value=0.1e78`)).toMatchObject({ kind: 'native', value: 10n ** 77n });
    expect(
      parseEip681(`ethereum:${TOKEN}/transfer?address=${RECIPIENT}&uint256=0.${'0'.repeat(72)}5e79`),
    ).toMatchObject({ kind: 'erc20-transfer', amount: 5n * 10n ** 6n });
    const codeOf = (s: string): string => {
      try {
        parseEip681Number(s);
      } catch (error) {
        return (error as PaymentUriError).code;
      }
      return 'NO_THROW';
    };
    expect(codeOf('1e78')).toBe('AMOUNT_OVERFLOW');
    expect(codeOf('0.2e78')).toBe('AMOUNT_OVERFLOW');
    expect(codeOf('1e999')).toBe('AMOUNT_OVERFLOW');
    expect(codeOf('0e78')).toBe('INVALID_AMOUNT');
    expect(codeOf('0.0e78')).toBe('INVALID_AMOUNT');
    expect(codeOf('1.55e1')).toBe('INVALID_AMOUNT');
  });

  it('still rejects invalid initial bigint values with typed errors', () => {
    for (const invalid of [0n, -1n, 1n << 256n]) {
      for (const invoke of [
        () => buildEip681Native({ address: RECIPIENT, value: invalid }),
        () => buildEip681Erc20({ token: TOKEN, recipient: RECIPIENT, amount: invalid }),
      ]) {
        expect(invoke).toThrow(PaymentUriError);
        try { invoke(); } catch (error) {
          expect((error as PaymentUriError).code).toBe('INVALID_AMOUNT');
        }
      }
    }
  });
});
