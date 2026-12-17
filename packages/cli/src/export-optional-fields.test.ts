import { describe, expect, it } from 'vitest';
import { run } from './index.js';
import { allOutput, makeIo, SIGNER, SPEC, type TestIo } from './fixtures.testutil.js';

// Synthetic fixtures only. An accounting export must either carry an optional field exactly or refuse the entry: it must
// never drop a wrong-typed field (an invoice marked paid reported as 0.00 paid) or crash on it (INTERNAL).

const FORMATS = ['csv', 'json', 'xero', 'iif'] as const;

const ledgerRow = {
  id: 'inv-1',
  currency: 'USD',
  createdAt: 1_800_000_000,
  dueAt: 1_800_086_400,
  lineItems: [{ description: 'Widget', quantity: '3', unitMinor: '1999' }],
  taxRateBps: 825,
};

async function signedInvoice(): Promise<unknown> {
  const mk = makeIo({ 'spec.json': JSON.stringify({ ...SPEC, signer: SIGNER }) });
  expect(await run(['invoice', 'create', '--in', 'spec.json'], mk)).toBe(0);
  return JSON.parse(mk.out.join('')) as unknown;
}

function exportIo(entries: unknown): TestIo {
  return makeIo({ 'in.json': JSON.stringify(entries) });
}

async function refused(entries: unknown, format: string): Promise<TestIo> {
  const io = exportIo(entries);
  const code = await run(['export', '--in', 'in.json', '--format', format, '--out', 'out.dat', '--json'], io);
  expect(code, allOutput(io)).toBe(1);
  expect(io.out.join('')).toBe('');
  expect(io.files.has('out.dat')).toBe(false);
  expect(io.err.join('')).toContain('BAD_ROW');
  expect(io.err.join('')).not.toContain('INTERNAL');
  return io;
}

describe('export refuses wrong-typed optional fields instead of dropping or passing them on', () => {
  it('wrapper form: a numeric paidMinor is refused, not exported as 0.00 paid', async () => {
    const invoice = await signedInvoice();
    for (const format of FORMATS) await refused([{ invoice, status: 'paid', paidMinor: 12345 }], format);
  });

  it('wrapper form: a non-string customer, status or null paidMinor is refused', async () => {
    const invoice = await signedInvoice();
    for (const extra of [{ customer: 5 }, { customer: { a: 1 } }, { status: 7 }, { status: ['paid'] }, { paidMinor: null }])
      await refused([{ invoice, ...extra }], 'json');
  });

  it('ledger form: a non-string customer or status is refused for every format, not crashed on or emitted as a number', async () => {
    for (const format of FORMATS)
      for (const extra of [{ customer: 5 }, { customer: { a: 1 } }, { status: 5 }, { status: null }])
        await refused([{ ...ledgerRow, ...extra }], format);
  });

  it('ledger form: a non-string paidMinor or taxMinor is refused', async () => {
    for (const extra of [{ paidMinor: 5 }, { taxMinor: 5 }, { paidMinor: null }]) await refused([{ ...ledgerRow, ...extra }], 'csv');
  });

  it('the error names the entry index and the field, never the value', async () => {
    const io = await refused([ledgerRow, { ...ledgerRow, id: 'inv-2', customer: { note: 'SECRETSECRETSECRET' } }], 'json');
    expect(io.err.join('')).toContain('entry 1');
    expect(io.err.join('')).not.toContain('SECRETSECRETSECRET');
    expect(io.err.join('')).toContain('customer');
  });

  it('positive control: string customer, status and paidMinor still export exactly (wrapper and ledger form)', async () => {
    const invoice = await signedInvoice();
    const wrapped = exportIo([{ invoice, customer: 'Acme', status: 'paid', paidMinor: '12345' }]);
    expect(await run(['export', '--in', 'in.json', '--format', 'json'], wrapped)).toBe(0);
    const [w] = JSON.parse(wrapped.out.join('')) as { customer: string; status: string; paid: string }[];
    expect(w).toMatchObject({ customer: 'Acme', status: 'paid', paid: '123.45' });

    const ledger = exportIo([{ ...ledgerRow, customer: 'Acme', status: 'open', paidMinor: '500', taxMinor: '495' }]);
    expect(await run(['export', '--in', 'in.json', '--format', 'json'], ledger)).toBe(0);
    const [l] = JSON.parse(ledger.out.join('')) as { customer: string; status: string; paid: string; tax: string }[];
    expect(l).toMatchObject({ customer: 'Acme', status: 'open', paid: '5.00', tax: '4.95' });
  });
});
