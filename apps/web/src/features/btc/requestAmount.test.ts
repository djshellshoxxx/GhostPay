import { describe, expect, it } from 'vitest';
import { MAX_REQUEST_SATS, isUnfinishedAmount, parseRequestAmount } from './requestAmount';

/** Small seeded generator (mulberry32) so a failure is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

describe('parseRequestAmount', () => {
  it('accepts plain decimals exactly and treats empty as no amount', () => {
    expect(parseRequestAmount('')).toEqual({ sats: undefined, valid: true });
    expect(parseRequestAmount('  ')).toEqual({ sats: undefined, valid: true });
    expect(parseRequestAmount('0.001')).toEqual({ sats: 100_000n, valid: true });
    expect(parseRequestAmount('0.00000001').sats).toBe(1n);
    expect(parseRequestAmount('21000000').sats).toBe(MAX_REQUEST_SATS);
  });

  it.each(['0,5', '1e2', '0x1', '0b11', '-1', '+1', '.5', '1.', '0', '0.0', '0.000000005', '21000000.00000001', '100000000', 'NaN', 'Infinity', '1 2'])(
    'marks %s invalid with no amount',
    (text) => { expect(parseRequestAmount(text)).toEqual({ sats: undefined, valid: false }); },
  );

  it('seeded fuzz: valid exactly when the text is a plain decimal in range, and then exact', () => {
    const next = rng(0xb7c8);
    const alphabet = '0123456789.,eExXbB+- ';
    for (let i = 0; i < 4000; i += 1) {
      const len = 1 + Math.floor(next() * 14);
      let text = '';
      for (let j = 0; j < len; j += 1) text += alphabet[Math.floor(next() * alphabet.length)];
      const r = parseRequestAmount(text);
      const m = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,8}))?$/.exec(text.trim());
      let expected: bigint | undefined;
      if (m !== null) {
        const sats = BigInt(m[1] as string) * 100_000_000n + BigInt((m[2] ?? '').padEnd(8, '0') || '0');
        if (sats > 0n && sats <= MAX_REQUEST_SATS) expected = sats;
      }
      if (text.trim() === '') expect(r).toEqual({ sats: undefined, valid: true });
      else if (expected === undefined) expect({ text, r }).toEqual({ text, r: { sats: undefined, valid: false } });
      else expect({ text, r }).toEqual({ text, r: { sats: expected, valid: true } });
    }
  });
});

describe('isUnfinishedAmount', () => {
  it.each(['0', '0.', '0.0', '00.0000000'])('treats %s as unfinished', (t) => { expect(isUnfinishedAmount(t)).toBe(true); });
  it.each(['', '0.00000000', '0,', '1e2', '.', '1.', '0x', '0.5.'])('treats %s as final', (t) => { expect(isUnfinishedAmount(t)).toBe(false); });
});

