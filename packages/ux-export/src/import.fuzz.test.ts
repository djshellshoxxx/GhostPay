// Seeded hostile-input fuzzing of the ledger CSV import (parseLedgerCsv). Oracle: a list of rows that each pass
// validateRow and survive exportCsv -> parseLedgerCsv unchanged, or an ExportError; never a raw TypeError/RangeError,
// no prototype pollution, at most ~250 ms per input.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { exportCsv } from './encoder.js';
import { ExportError } from './errors.js';
import { parseLedgerCsv, type ImportOptions } from './import.js';
import { validateRow, type LedgerRow } from './types.js';
import { row } from './fixtures.testutil.js';

const SEED = 0x1ed6_e2c5;

function check(text: string, options: ImportOptions = {}): void {
  const started = performance.now();
  let rows: LedgerRow[] | undefined;
  try { rows = parseLedgerCsv(text, options); } catch (e) {
    expect(e, `${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`).toBeInstanceOf(ExportError);
  }
  expect(performance.now() - started).toBeLessThan(250);
  expect(Object.prototype).not.toHaveProperty('polluted');
  if (rows === undefined) return;
  rows.forEach((r, i) => { expect(() => { validateRow(r, i + 2); }).not.toThrow(); });
  expect(parseLedgerCsv(exportCsv(rows, options.columns === undefined ? {} : { columns: options.columns }), options)).toEqual(rows);
}

const validRows = fc.uniqueArray(fc.record({
  id: fc.constantFrom('tx-1', 'tx-2', '=cmd', '+1', 'Ａ', 'a,b', 'q"q', 'n\nl'),
  timestampMs: fc.integer({ min: 0, max: 253_402_300_799_999 }),
  direction: fc.constantFrom('in' as const, 'out' as const),
  amount: fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }),
  decimals: fc.integer({ min: 0, max: 38 }),
  memo: fc.constantFrom('', 'coffee, "large"', '@SUM(A1)', '\u202eevil', '-1', "'=1"),
  status: fc.constantFrom('confirmed' as const, 'pending' as const),
}), { maxLength: 5, selector: (r) => r.id }).map((rs) => rs.map((r) => row(r)));

const HOSTILE_CELLS = ['', ' ', '-0', '0x10', '1e3', '1.', '.5', '00', '1,0', 'NaN', 'Infinity', '-1', '1'.repeat(200), '9'.repeat(78),
  '2024-02-30T00:00:00Z', '0099-01-01T00:00:00Z', '2024-01-01T00:00:00+01:00', '2024-01-01T24:00:00Z', '10000-01-01T00:00:00Z',
  'IN', 'in ', 'confirmed\u200b', '__proto__', 'constructor', '\u0000', '\ud800', '"', '""', "'", "'=1", '=HYPERLINK("x")', 'x'.repeat(9000), '39', '99', '07'];

/** Replaces one cell of a valid export with a hostile token, quoted or raw. */
const cellMutation = fc.tuple(validRows.filter((r) => r.length > 0), fc.nat(), fc.nat(), fc.constantFrom(...HOSTILE_CELLS), fc.boolean()).map(([rows, ri, ci, cell, quote]) => {
  const lines = exportCsv(rows, { eol: 'lf' }).replace(/\n$/, '').split('\n');
  // Rebuild from parsed records so quoted multi-line cells stay intact.
  const header = lines[0]!.split(',');
  const r = 1 + (ri % rows.length);
  const c = ci % header.length;
  const recs = rows.map((x) => exportCsv([x], { eol: 'lf' }).replace(/\n$/, '').split('\n').slice(1).join('\n'));
  const target = recs[r - 1]!;
  const cells = target.match(/("([^"]|"")*"|[^,]*)(,|$)/g)?.filter((s) => s !== '') ?? [target];
  const replaced = quote ? `"${cell.replace(/"/g, '""')}"` : cell;
  cells[c % cells.length] = replaced + (cells[c % cells.length]!.endsWith(',') ? ',' : '');
  recs[r - 1] = cells.join('');
  return [header.join(','), ...recs].join('\n') + '\n';
});

const textMutation = fc.tuple(validRows, fc.nat(), fc.constantFrom(
  (t: string, n: number) => t.slice(0, n % (t.length + 1)),
  (t: string) => t.replace('\r\n', '\r'),
  (t: string) => `\uFEFF\uFEFF${t}`,
  (t: string) => t + t.slice(t.indexOf('\n') + 1),
  (t: string) => t.replace(/^id,/, 'ID,'),
  (t: string) => t.replace(/^id,timestamp,/, 'timestamp,id,'),
  (t: string) => t.replace(/\r\n$/, '\r\n\r\n'),
  (t: string) => t.replace(/\r\n/g, ',\r\n'),
  (t: string) => t + 'x'.repeat(70_000),
  (t: string) => `${t.split('\r\n')[0]!}\r\n${'a,'.repeat(100)}a\r\n`,
  (t: string) => t.replaceAll('"', ''),
)).map(([rows, n, f]) => f(exportCsv(rows), n));

describe('ledger CSV import under hostile input (seeded)', () => {
  it('valid exports round-trip', () => {
    fc.assert(fc.property(validRows, (rs) => { check(exportCsv(rs)); check(exportCsv(rs, { bom: true, eol: 'lf', trimZeros: true })); }), { seed: SEED, numRuns: 200 });
  });
  it('single-cell substitutions (numbers, dates, enums, formula text, control characters, huge cells)', () => {
    fc.assert(fc.property(cellMutation, (t) => { check(t); }), { seed: SEED + 1, numRuns: 800 });
  });
  it('structural text mutations', () => {
    fc.assert(fc.property(textMutation, (t) => { check(t); }), { seed: SEED + 2, numRuns: 400 });
  });
  it('arbitrary text, with and without assetDecimals', () => {
    const cols = ['id', 'timestamp', 'asset', 'signed_amount'] as const;
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 200 }), (t) => {
      check(t);
      check(`id,timestamp,asset,signed_amount\n${t}`, { columns: cols, assetDecimals: new Map([['USDC', 6]]) });
    }), { seed: SEED + 3, numRuns: 400 });
  });
  it('maximum row counts stay bounded', () => {
    const big = exportCsv(Array.from({ length: 2_000 }, (_, i) => row({ id: `tx-${i}` })));
    check(big);
    check(big, { maxRows: 100 });
  });
});
