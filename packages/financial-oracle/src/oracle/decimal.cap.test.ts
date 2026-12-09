// C02: the 200-character text cap of oracleParseDecimal is an oracle domain limit, not part of D-1. A longer text that is a
// perfectly valid exact decimal must be reported as outside the oracle domain ('unsupported'), never as 'invalid'.
import { describe, expect, it } from 'vitest';
import { oracleParseDecimal } from './decimal.js';

describe('oracleParseDecimal 200-character domain limit', () => {
  it('a 201-character zero-padded valid decimal is unsupported (not invalid), naming the 200-character limit', () => {
    const text = `1.${'0'.repeat(199)}`; // 201 chars, exact value 1
    expect(text.length).toBe(201);
    const r = oracleParseDecimal(text, 0);
    expect(r.kind).toBe('unsupported');
    if (r.kind !== 'ok') expect(r.reason).toMatch(/200-character/);
  });
  it('a 200-character valid decimal is still parsed exactly', () => {
    const text = `1.${'0'.repeat(198)}`;
    expect(text.length).toBe(200);
    expect(oracleParseDecimal(text, 0)).toEqual({ kind: 'ok', baseUnits: 1n });
    const digits = '9'.repeat(200);
    expect(oracleParseDecimal(digits, 0).kind).toBe('unrepresentable');
  });
  it('very long text, malformed or not, is unsupported by length; the empty string stays invalid', () => {
    expect(oracleParseDecimal('1'.repeat(5000), 0).kind).toBe('unsupported');
    expect(oracleParseDecimal('x'.repeat(201), 0).kind).toBe('unsupported');
    expect(oracleParseDecimal('', 0)).toEqual({ kind: 'invalid', reason: 'empty or non-string text' });
    expect(oracleParseDecimal(undefined as unknown as string, 0).kind).toBe('invalid');
  });
});
