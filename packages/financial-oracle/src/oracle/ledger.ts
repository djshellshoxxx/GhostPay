/**
 * Conservation ledger: a synthetic, deterministic model of balances and invoice settlement used by the
 * stateful fuzz and cross-feature tests. It applies oracle outcomes (never production functions) and
 * checks, after every step, that value is neither created nor destroyed and no balance goes negative.
 *
 * Settlement semantics (independent statement of the requirement): an invoice of amount `A` with
 * `payer_pays` expects the recipient to receive `A` net; with `seller_pays` it expects `A - fee(A)`.
 * Each on-chain payment is credited at most once across the whole ledger (keyed by transaction hash and
 * log position): a duplicate discovery cannot double-count, and one payment cannot settle two invoices.
 * Status: nothing received -> `unpaid`; less than expected
 * -> `partial`; exactly expected -> `paid`; more -> `overpaid`.
 *
 * Original work for GhostPay (GP-FINANCIAL-ORACLE, 2026-12-09). UNLICENSED, test-only.
 */
import { expectRouterPayment, oracleGrossForNet, oracleRouterFee } from './router.js';
import { expectSweep } from './sweep.js';

export type FeePolicy = 'payer_pays' | 'seller_pays';
export type SettlementStatus = 'unpaid' | 'partial' | 'paid' | 'overpaid';

/** Net the recipient must receive for an invoice amount, or null when the router cannot carry it. */
export function expectedInvoiceNet(amount: bigint, feePolicy: FeePolicy): bigint | null {
  if (amount <= 0n) return null;
  if (feePolicy === 'payer_pays') return oracleGrossForNet(amount).kind === 'ok' ? amount : null;
  const fee = expectRouterPayment({ gross: amount, minNet: 0n, metadataNet: amount - oracleRouterFee(amount) });
  return fee.kind === 'success' ? fee.net : null;
}

/** Gross the payer is asked to authorize for an invoice amount, or null when unrepresentable. */
export function expectedInvoiceGross(amount: bigint, feePolicy: FeePolicy): bigint | null {
  if (amount <= 0n) return null;
  if (feePolicy === 'seller_pays') return expectedInvoiceNet(amount, 'seller_pays') === null ? null : amount;
  const g = oracleGrossForNet(amount);
  return g.kind === 'ok' ? g.gross : null;
}

export function settlementStatus(received: bigint, expected: bigint): SettlementStatus {
  if (received === 0n) return 'unpaid';
  if (received < expected) return 'partial';
  return received === expected ? 'paid' : 'overpaid';
}

interface InvoiceState {
  readonly expectedNet: bigint;
  received: bigint;
}

export class ConservationLedger {
  private readonly balances = new Map<string, bigint>();
  private readonly invoices = new Map<string, InvoiceState>();
  /** Ledger-wide L-2 key set: payment key -> the one invoice it was credited to. */
  private readonly creditedTo = new Map<string, string>();
  private readonly supply: bigint;
  /** Count of steps that reverted with no state change (kept for evidence). */
  reverted = 0;

  constructor(initial: Readonly<Record<string, bigint>>) {
    let s = 0n;
    for (const [k, v] of Object.entries(initial)) {
      if (v < 0n) throw new RangeError('negative initial balance');
      this.balances.set(k, v);
      s += v;
    }
    this.supply = s;
  }

  balance(account: string): bigint {
    return this.balances.get(account) ?? 0n;
  }

  private move(from: string, to: string, amount: bigint): void {
    this.balances.set(from, this.balance(from) - amount);
    this.balances.set(to, this.balance(to) + amount);
  }

  openInvoice(id: string, amount: bigint, feePolicy: FeePolicy): boolean {
    const expectedNet = expectedInvoiceNet(amount, feePolicy);
    if (expectedNet === null || this.invoices.has(id)) return false;
    this.invoices.set(id, { expectedNet, received: 0n });
    return true;
  }

  /** Router payment; all-or-nothing like the EVM. Returns true when it succeeded. */
  routerPay(p: { payer: string; stealth: string; feeRecipient: string; gross: bigint; minNet: bigint; allowance?: bigint }): boolean {
    const fee = p.gross > 0n ? oracleRouterFee(p.gross) : 0n;
    const out = expectRouterPayment({
      gross: p.gross,
      minNet: p.minNet,
      metadataNet: p.gross - fee,
      payerBalance: this.balance(p.payer),
      ...(p.allowance === undefined ? {} : { allowance: p.allowance }),
    });
    if (out.kind !== 'success') {
      this.reverted += 1;
      return false;
    }
    this.move(p.payer, p.feeRecipient, out.feeRecipientCredit);
    this.move(p.payer, p.stealth, out.stealthCredit);
    return true;
  }

  sweep(p: { owner: string; destination: string; feeTo: string; amount: bigint; fee: bigint }): boolean {
    const out = expectSweep({ amount: p.amount, fee: p.fee, ownerBalance: this.balance(p.owner) });
    if (out.kind !== 'success') {
      this.reverted += 1;
      return false;
    }
    this.move(p.owner, p.destination, out.destinationCredit);
    this.move(p.owner, p.feeTo, out.feeToCredit);
    return true;
  }

  /**
   * Records a discovered payment for an invoice. A `paymentKey` already credited to ANY invoice (this one or
   * another) is refused, so one on-chain payment never settles two invoices. A refused offer consumes no key.
   */
  credit(invoiceId: string, paymentKey: string, net: bigint): boolean {
    const inv = this.invoices.get(invoiceId);
    if (inv === undefined || net <= 0n || this.creditedTo.has(paymentKey)) return false;
    this.creditedTo.set(paymentKey, invoiceId);
    inv.received += net;
    return true;
  }

  status(invoiceId: string): SettlementStatus | null {
    const inv = this.invoices.get(invoiceId);
    return inv === undefined ? null : settlementStatus(inv.received, inv.expectedNet);
  }

  received(invoiceId: string): bigint | null {
    return this.invoices.get(invoiceId)?.received ?? null;
  }

  /** Throws when conservation or non-negativity fails. */
  assertInvariants(): void {
    let s = 0n;
    for (const [k, v] of this.balances) {
      if (v < 0n) throw new Error(`negative balance for ${k}`);
      s += v;
    }
    if (s !== this.supply) throw new Error(`conservation broken: ${s.toString()} != ${this.supply.toString()}`);
  }
}
