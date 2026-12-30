import { describe, expect, it } from 'vitest';
import { currencyExponent } from './decimal.js';
import { LedgerError } from './errors.js';
import { exportXeroCsv, totalsOf, type ExportInvoice } from './export.js';

const base: ExportInvoice = {
  id: 'inv-1',
  currency: 'USD',
  createdAt: 1_800_000_000,
  dueAt: 1_800_086_400,
  lineItems: [{ description: 'item', quantity: '1', unitMinor: '100' }],
  taxRateBps: 500,
  taxMinor: '5',
};

describe('merchant ledger taxRateBps and currencyExponent boundaries', () => {
  it('rejects out-of-range or non-integer taxRateBps even when taxMinor is explicit', () => {
    for (const bad of [-500, 100_001, 1.5, Number.NaN]) {
      expect(() => totalsOf({ ...base, taxRateBps: bad })).toThrow(new LedgerError('bad-rate'));
      expect(() => exportXeroCsv([{ ...base, taxRateBps: bad }])).toThrow(new LedgerError('bad-rate'));
    }
    expect(totalsOf({ ...base, taxRateBps: 0, taxMinor: '0' }).taxRateBps).toBe(0);
    expect(totalsOf({ ...base, taxRateBps: 100_000, taxMinor: '1000' }).taxRateBps).toBe(100_000);
  });

  it('ignores inherited prototype properties when resolving currency exponent overrides', () => {
    expect(currencyExponent('toString', { USD: 2 })).toBe(2);
    expect(currencyExponent('constructor', { USD: 2 })).toBe(2);
    expect(currencyExponent('__proto__', { USD: 2 })).toBe(2);
    expect(currencyExponent('USD', { USD: 3 })).toBe(3);
  });
});
