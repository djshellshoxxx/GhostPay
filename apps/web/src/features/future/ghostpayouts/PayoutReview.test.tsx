// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PayoutReview } from './PayoutReview';
import type { PayoutReview as Review } from './review';

const address = '0x' + '11'.repeat(20);
const other = '0x' + '22'.repeat(20);
const review: Review = {
  digest: 'a'.repeat(64), chainId: 11155111, token: '0x' + '33'.repeat(20), decimals: 6,
  feeQuoteId: 'quote-7', policyRevision: 'policy-2', duplicates: 'merge',
  totalAtomic: '9007199254740996', mergedRows: 1,
  recipients: [
    { destination: address, kind: 'address', amountAtomic: '9007199254740995', identityStatus: 'unverified', sourceRows: [
      { row: 2, destination: address, label: 'North', amountAtomic: '9007199254740993' },
      { row: 4, destination: address, label: '<img src=x>', amountAtomic: '2' },
    ] },
    { destination: other, kind: 'address', amountAtomic: '1', identityStatus: 'unverified', sourceRows: [
      { row: 3, destination: other, label: '', amountAtomic: '1' },
    ] },
  ],
};

afterEach(cleanup);

describe('local payout review', () => {
  it('renders the bound terms, exact ordered destinations and every original source row', () => {
    render(<PayoutReview review={review} onConfirm={vi.fn()} />);
    const region = within(screen.getByRole('region', { name: 'Payout review' }));
    for (const value of [review.digest, String(review.chainId), review.token, '6',
      review.feeQuoteId, review.policyRevision, review.totalAtomic]) expect(region.getByText(value)).toBeTruthy();
    expect(region.getByText(/Public transfers can link these recipients/i)).toBeTruthy();
    expect(region.getByText(/CSV labels do not authenticate/i)).toBeTruthy();
    const list = region.getByRole('list', { name: 'Recipients in payout order' });
    const [first, second] = Array.from(list.children) as [HTMLElement, HTMLElement];
    expect(within(first).getByText('9007199254740995')).toBeTruthy();
    expect(within(first).getAllByText(address)).toHaveLength(3);
    expect(within(second).getAllByText(other)).toHaveLength(2);
    expect(within(first).getByText('Unverified')).toBeTruthy();
    expect(within(second).getByText('Unverified')).toBeTruthy();
    const source = within(first).getByRole('list', { name: 'Source rows for recipient 1' });
    const [row2, row4] = Array.from(source.children) as [HTMLElement, HTMLElement];
    expect(within(row2).getByText('CSV row 2')).toBeTruthy();
    expect(within(row2).getByText('9007199254740993')).toBeTruthy();
    expect(within(row4).getByText('CSV row 4')).toBeTruthy();
    expect(within(row4).getByText('<img src=x>')).toBeTruthy();
    expect(region.queryByRole('img')).toBeNull();
    expect(within(second).getByText('CSV row 3')).toBeTruthy();
  });

  it('requires fresh acknowledgement after review replacement and returns only the displayed ID', () => {
    const confirm = vi.fn();
    const next = { ...review, digest: 'b'.repeat(64), feeQuoteId: 'quote-8' };
    const { rerender } = render(<PayoutReview review={review} onConfirm={confirm} />);
    const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Acknowledge this review' });
    const checkbox = () => screen.getByRole<HTMLInputElement>('checkbox', { name: /I reviewed the destinations/i });
    expect(button().disabled).toBe(true);
    fireEvent.click(checkbox());
    expect(button().disabled).toBe(false);
    rerender(<PayoutReview review={next} onConfirm={confirm} />);
    expect(checkbox().checked).toBe(false);
    expect(button().disabled).toBe(true);
    fireEvent.click(button());
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(checkbox());
    fireEvent.click(button());
    expect(confirm.mock.calls).toEqual([[next.digest]]);
    expect(button().disabled).toBe(true);
  });

  it('requires fresh review after a disabled state even when the digest stays the same', () => {
    const confirm = vi.fn();
    const { rerender } = render(<PayoutReview review={review} onConfirm={confirm} />);
    fireEvent.click(screen.getByRole('checkbox'));
    rerender(<PayoutReview review={review} disabled onConfirm={confirm} />);
    fireEvent.click(screen.getByRole('button'));
    expect(confirm).not.toHaveBeenCalled();
    rerender(<PayoutReview review={review} disabled={false} onConfirm={confirm} />);
    expect(screen.getByRole<HTMLButtonElement>('button').disabled).toBe(true);
  });

  it('allows keyboard-only local acknowledgement with the full review ID', async () => {
    const user = userEvent.setup();
    const confirm = vi.fn();
    render(<PayoutReview review={review} onConfirm={confirm} />);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('checkbox'));
    await user.keyboard('[Space]');
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Acknowledge this review' }));
    await user.keyboard('[Enter]');
    expect(confirm.mock.calls).toEqual([[review.digest]]);
  });
});
