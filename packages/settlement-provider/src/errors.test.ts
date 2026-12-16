import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SETTLEMENT_ERROR_CODES, SettlementError, fail, isSettlementError } from './errors.js';

describe('SettlementError', () => {
  it('carries a stable code from the closed enum', () => {
    const e = new SettlementError('AMOUNT_INVALID', 'amount is malformed');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('SettlementError');
    expect(e.code).toBe('AMOUNT_INVALID');
    expect(e.message).toBe('amount is malformed');
    expect(isSettlementError(e)).toBe(true);
  });

  it('fail() throws a SettlementError', () => {
    expect(() => fail('MAINNET_REFUSED', 'x')).toThrowError(SettlementError);
    try {
      fail('JOURNAL_CONFLICT', 'conflict');
    } catch (e) {
      expect(isSettlementError(e) && e.code).toBe('JOURNAL_CONFLICT');
    }
  });

  it('rejects codes outside the closed enum (fail closed to INVALID_INPUT)', () => {
    const e = new SettlementError('NOT_A_CODE' as never, 'm');
    expect(e.code).toBe('INVALID_INPUT');
  });

  it('isSettlementError rejects look-alikes', () => {
    expect(isSettlementError(new Error('x'))).toBe(false);
    expect(isSettlementError({ code: 'AMOUNT_INVALID', name: 'SettlementError' })).toBe(false);
    expect(isSettlementError(null)).toBe(false);
  });

  it('code enum is closed, unique and frozen', () => {
    expect(Object.isFrozen(SETTLEMENT_ERROR_CODES)).toBe(true);
    expect(new Set(SETTLEMENT_ERROR_CODES).size).toBe(SETTLEMENT_ERROR_CODES.length);
    for (const c of SETTLEMENT_ERROR_CODES) expect(c).toMatch(/^[A-Z][A-Z_]+$/);
  });

  it('README error table documents exactly the closed enum', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const table = readme.slice(readme.indexOf('## Error codes'), readme.indexOf('## Version compatibility'));
    const documented = [...table.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((m) => m[1]);
    expect(documented).toEqual([...SETTLEMENT_ERROR_CODES]);
  });
});
