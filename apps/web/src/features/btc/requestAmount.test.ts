import { describe, expect, it } from 'vitest';
import { parseRequestAmount } from './requestAmount';

describe('parseRequestAmount', () => {
  it('accepts plain decimals exactly and treats empty as no amount', () => {
    expect(parseRequestAmount('')).toEqual({ sats: undefined, valid: true });
    expect(parseRequestAmount('  ')).toEqual({ sats: undefined, valid: true });
    expect(parseRequestAmount('0.001')).toEqual({ sats: 100_000n, valid: true });
    expect(parseRequestAmount('0.00000001').sats).toBe(1n);
    expect(parseRequestAmount('21000000').sats).toBe(2_100_000_000_000_000n);
  });

  it.each(['0,5', '1e2', '0x1', '0b11', '-1', '+1', '.5', '1.', '0', '0.0', '0.000000005', '21000000.00000001', '100000000', 'NaN', 'Infinity', '1 2'])(
    'marks %s invalid with no amount',
    (text) => { expect(parseRequestAmount(text)).toEqual({ sats: undefined, valid: false }); },
  );
});
