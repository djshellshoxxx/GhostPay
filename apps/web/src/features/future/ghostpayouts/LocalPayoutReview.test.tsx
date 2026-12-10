// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { webcrypto } from 'node:crypto';
import { getAddress } from 'viem/utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { confirmBatch, previewBatch } from '../../../../../../packages/merchant-billing/src/payouts';
import { parseCsv } from '../../../../../../packages/merchant-billing/src/csv';
import { parseDecimal } from '../../../../../../packages/merchant-billing/src/money';
import { LocalPayoutReview } from './LocalPayoutReview';

const billing = { confirmBatch, previewBatch, parseCsv, parseDecimal };
const terms = {
  chainId: 11155111, token: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', decimals: 6,
  feeQuoteId: 'local-fixture-7', policyRevision: 'local-fixture-v1',
  limits: { minAmount: 1n, perRecipientMax: 10_000_000n, maxTotal: 20_000_000n, maxRecipients: 5 },
};
const address = getAddress('0x' + 'ab'.repeat(20));
const csv = 'destination,amount,label\n' + address + ',1.25,First\n' + address + ',2,Second';

beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('runs real CSV validation, explicit duplicate review, local acknowledgement and invalidation', async () => {
  const view = render(<LocalPayoutReview terms={terms} billing={billing} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Payout CSV' }), { target: { value: csv } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview payouts' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Check the CSV/));
  expect(screen.getByRole('status').textContent).toMatch(/Row 3, destination — duplicate destination/);
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.change(screen.getByLabelText('Duplicate destinations'), { target: { value: 'merge' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview payouts' }));
  const agree = await screen.findByRole('checkbox');
  fireEvent.click(agree);
  const confirm = screen.getByRole('button', { name: /acknowledge|confirm/i });
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.getByText('Local review acknowledged. No payment was submitted.')).toBeDefined());
  fireEvent.change(screen.getByRole('textbox', { name: 'Payout CSV' }), { target: { value: csv.replace('1.25','1.35') } });
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByText('Local review acknowledged. No payment was submitted.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Preview payouts' }));
  await screen.findByRole('checkbox');
  view.rerender(<LocalPayoutReview terms={{ ...terms, feeQuoteId: 'new-quote' }} billing={billing} />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
});

it('rejects an entire oversized paste instead of previewing a truncated list', () => {
  render(<LocalPayoutReview terms={terms} billing={billing} />);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: csv + 'é'.repeat(524_288) } });
  expect(screen.getByRole('status').textContent).toMatch(/exceeds 1 MiB/);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Preview payouts' }).disabled).toBe(true);
});

it('discards a preview that finishes after the CSV changes', async () => {
  const valid = 'destination,amount,label\n' + address + ',1,synthetic';
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const original = webcrypto.subtle.digest.bind(webcrypto.subtle);
  const digest = vi.spyOn(webcrypto.subtle, 'digest').mockImplementationOnce(async (algorithm, data) => {
    await held;
    return original(algorithm, data);
  });
  render(<LocalPayoutReview terms={terms} billing={billing} />);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: valid } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview payouts' }));
  await waitFor(() => expect(digest).toHaveBeenCalledOnce());
  fireEvent.change(screen.getByRole('textbox'), { target: { value: valid.replace(',1,', ',2,') } });
  await act(async () => {
    release();
    await digest.mock.results[0]?.value;
  });
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Preview payouts' }).disabled).toBe(false);
});
