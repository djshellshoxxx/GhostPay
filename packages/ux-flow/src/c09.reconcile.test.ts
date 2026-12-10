import { describe, expect, it } from 'vitest';
import { FlowError } from './errors.js';
import {
  assertInvoice,
  assertTolerance,
  assertTransfer,
  confirm,
  newInvoice,
  reconcile,
  transition,
  type Invoice,
  type Tolerance,
  type Transfer,
} from './reconcile.js';

const h = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const nonce = (n: number): string => n.toString(16).padStart(32, '0');
const inv = (n: number, extra: Partial<Invoice> = {}): Invoice => ({
  ...newInvoice({ nonce: nonce(n), chainId: 8453, token: 'usdc', expected: 1_000n, issuedAt: 1_000, expiresAt: 5_000 }),
  ...extra,
});
const tr = (n: number, amount = 1_000n): Transfer => ({
  txHash: h(n),
  chainId: 8453,
  token: 'usdc',
  amount,
  observedAt: 2_000,
});

function flowCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof FlowError ? error.code : 'NON_FLOW';
  }
  return undefined;
}

describe('C09 ux-flow reconcile fail-closed validation', () => {
  it('rejects null/non-object tolerance, invoice, and transfer with FlowError instead of TypeError', () => {
    expect(flowCode(() => assertTolerance(null as unknown as Tolerance))).toBe('BAD_TOLERANCE');
    expect(flowCode(() => assertTolerance([] as unknown as Tolerance))).toBe('BAD_TOLERANCE');
    expect(flowCode(() => assertInvoice(null as unknown as Invoice))).toBe('BAD_INVOICE');
    expect(flowCode(() => assertInvoice([] as unknown as Invoice))).toBe('BAD_INVOICE');
    expect(flowCode(() => assertTransfer(null as unknown as Transfer))).toBe('BAD_TX_HASH');
    expect(flowCode(() => assertTransfer([] as unknown as Transfer))).toBe('BAD_TX_HASH');
  });

  it('rejects forged invoice statuses, duplicate/non-canonical tx hashes, and malformed fields', () => {
    expect(flowCode(() => assertInvoice(inv(1, { status: 'forged' as Invoice['status'] })))).toBe('BAD_INVOICE');
    expect(flowCode(() => assertInvoice(inv(1, { txs: 'bad' as unknown as readonly string[] })))).toBe('BAD_TX_HASH');
    expect(flowCode(() => assertInvoice(inv(1, { txs: [h(1).toUpperCase()] })))).toBe('BAD_TX_HASH');
    expect(flowCode(() => assertInvoice(inv(1, { txs: [h(1), h(1)] })))).toBe('DUPLICATE_ID');
    expect(flowCode(() => assertInvoice(inv(1, { suggestedTx: h(2).toUpperCase() })))).toBe('BAD_TX_HASH');
    expect(flowCode(() => assertInvoice(inv(1, { confirmedTx: 'not-hash' })))).toBe('BAD_TX_HASH');
    expect(flowCode(() => assertInvoice(inv(1, { late: 'yes' as unknown as boolean })))).toBe('BAD_INVOICE');
  });

  it('rejects malformed events, non-array reconcile inputs, and duplicate invoice nonces', () => {
    expect(flowCode(() => transition(inv(1, { status: 'bad' as Invoice['status'] }), { type: 'cancel' }))).toBe('BAD_INVOICE');
    expect(flowCode(() => transition(inv(1), null as unknown as Parameters<typeof transition>[1]))).toBe('INVALID_TRANSITION');
    expect(flowCode(() => transition(inv(1), { type: 'unknown' } as unknown as Parameters<typeof transition>[1]))).toBe('INVALID_TRANSITION');
    expect(flowCode(() => reconcile('bad' as unknown as readonly Invoice[], []))).toBe('BAD_INVOICE');
    expect(flowCode(() => reconcile([], 'bad' as unknown as readonly Transfer[]))).toBe('BAD_TX_HASH');
    expect(flowCode(() => reconcile([inv(1), inv(1)], []))).toBe('DUPLICATE_ID');
  });

  it('excludes the expiry instant from heuristic matching and retains the preceding instant', () => {
    const invoice = inv(1);
    for (const [offset, expected] of [[-1, 'suggested'], [0, 'unmatched']] as const) {
      const transfer = { ...tr(1), observedAt: invoice.expiresAt + offset };
      expect(reconcile([invoice], [transfer]).outcomes[0]?.kind).toBe(expected);
    }
  });

  it('rejects conflicting transfer facts in both orders and accepts identical repeated observations', () => {
    const invoice = inv(1);
    const transfer = tr(1);
    const proof = { nonce: invoice.nonce, chainId: invoice.chainId, txHash: transfer.txHash };
    for (const conflict of [{ ...transfer, amount: 500n }, { ...transfer, token: 'eth' }]) {
      for (const observations of [[transfer, conflict], [conflict, transfer]]) {
        expect(flowCode(() => reconcile([invoice], observations))).toBe('DUPLICATE_ID');
        expect(confirm([invoice], proof, observations)).toEqual({ ok: false, error: 'MISMATCH' });
      }
    }
    expect(confirm([invoice], proof, [transfer, { ...transfer }])).toMatchObject({ ok: true });
  });

  it('confirm fails closed on non-array inputs, malformed object proof, or duplicate invoice nonces', () => {
    expect(flowCode(() => confirm('bad' as unknown as readonly Invoice[], { nonce: nonce(1), chainId: 8453, txHash: h(1) }, []))).toBe('BAD_INVOICE');
    expect(flowCode(() => confirm([inv(1), inv(1)], { nonce: nonce(1), chainId: 8453, txHash: h(1) }, []))).toBe('DUPLICATE_ID');
    expect(confirm([inv(1)], null as unknown as string, [tr(1)])).toEqual({ ok: false, error: 'BAD_PROOF' });
    expect(confirm([inv(1)], { nonce: nonce(1), chainId: 8453, txHash: h(1).toUpperCase() }, [tr(1)])).toEqual({
      ok: false,
      error: 'BAD_PROOF',
    });
    expect(confirm([inv(1)], { nonce: 'short', chainId: 8453, txHash: h(1) }, [tr(1)])).toEqual({
      ok: false,
      error: 'BAD_PROOF',
    });
    expect(
      confirm(
        [inv(1)],
        { nonce: nonce(1), chainId: 8453, txHash: h(1), extra: 'tampered' } as unknown as Parameters<typeof confirm>[1],
        [tr(1)],
      ),
    ).toEqual({ ok: false, error: 'BAD_PROOF' });
  });
});
