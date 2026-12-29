import { describe, expect, it } from 'vitest';
import { confirm, newInvoice, reconcile, transition, type Invoice, type Transfer } from './reconcile.js';

const h = (n: number): string => '0x' + n.toString(16).padStart(64, '0');
const nonce = (n: number): string => n.toString(16).padStart(32, '0');
const inv = (n: number): Invoice =>
  newInvoice({ nonce: nonce(n), chainId: 8453, token: 'usdc', expected: 1_000n, issuedAt: 1_000, expiresAt: 5_000 });
const tr = (n: number, observedAt: number, amount = 1_000n): Transfer => ({
  txHash: h(n),
  chainId: 8453,
  token: 'usdc',
  amount,
  observedAt,
});

// `late` means the money arrived after expiry. It follows the transfer's observation time, not whether the seller's
// clock-driven `expire` event ran before the payment was applied.
describe('late flag follows when the money arrived', () => {
  it('an on-time transfer suggested, then expired by the clock, then confirmed by proof is not late', () => {
    const suggested = reconcile([inv(1)], [tr(1, 2_000)]).invoices[0] as Invoice;
    expect(suggested.status).toBe('suggested');
    const expired = transition(suggested, { type: 'expire', now: 6_000 });
    expect(expired.status).toBe('expired');
    const result = confirm([expired], { nonce: nonce(1), chainId: 8453, txHash: h(1) }, [tr(1, 2_000)]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.invoices[0]?.status).toBe('paid');
    expect(result.invoices[0]?.late).toBeUndefined();
  });

  it('an on-time transfer applied to an invoice the clock already expired is not late', () => {
    const expired = transition(inv(1), { type: 'expire', now: 6_000 });
    for (const observedAt of [1_000, 4_999]) {
      const paid = transition(expired, { type: 'payment', transfer: tr(1, observedAt) });
      expect(paid.status).toBe('paid');
      expect(paid.late).toBeUndefined();
    }
  });

  it('a transfer observed at or after expiry is late, and late stays set', () => {
    const expired = transition(inv(1), { type: 'expire', now: 6_000 });
    for (const observedAt of [5_000, 9_000]) {
      expect(transition(expired, { type: 'payment', transfer: tr(1, observedAt) }).late).toBe(true);
    }
    const partLate = transition(expired, { type: 'payment', transfer: tr(1, 5_000, 400n) });
    expect(partLate.late).toBe(true);
    const topUp = transition(partLate, { type: 'payment', transfer: tr(2, 2_000, 600n) });
    expect(topUp.status).toBe('paid');
    expect(topUp.late).toBe(true);
  });
});
