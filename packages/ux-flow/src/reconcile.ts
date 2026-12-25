import { FlowError } from './errors.js';
import { assertChainId, assertNonce, decodeProof, normalizeTxHash } from './proof.js';
import type { Proof } from './proof.js';

/** Lifecycle of an issued invoice on the seller side. */
export type InvoiceStatus =
  'open' | 'suggested' | 'partial' | 'paid' | 'overpaid' | 'swept' | 'expired' | 'cancelled';

/** An invoice the seller issued. All amounts are bigint base units of `token`. Times are unix seconds. */
export interface Invoice {
  readonly nonce: string;
  readonly chainId: number;
  /** Lowercase token identifier (address or symbol); compared by exact string equality. */
  readonly token: string;
  /** Expected net amount after fee policy (PAYRE-4). Must be > 0. */
  readonly expected: bigint;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly status: InvoiceStatus;
  /** Sum of transfers applied to this invoice. */
  readonly paid: bigint;
  /** Hashes of transfers applied (lowercase). */
  readonly txs: readonly string[];
  /** Set when a payer proof bound a transfer to this invoice (PAYRE-3). */
  readonly confirmedTx?: string;
  /** Tx hash proposed by the heuristic, awaiting seller confirmation. */
  readonly suggestedTx?: string;
  /** True when money arrived after expiry. */
  readonly late?: boolean;
}

/** A transfer observed by the scanner. */
export interface Transfer {
  readonly txHash: string;
  readonly chainId: number;
  readonly token: string;
  readonly amount: bigint;
  readonly observedAt: number;
}

/** Tolerance: a payment within max(absolute, expected*bps/10000) of expected counts as settled. */
export interface Tolerance {
  readonly absolute: bigint;
  /** Integer basis points 0..10000. */
  readonly bps: number;
}

export const NO_TOLERANCE: Tolerance = { absolute: 0n, bps: 0 };

/** How a payment relates to the expected amount. */
export type AmountClass = 'exact' | 'tolerated' | 'partial' | 'over';

const VALID_STATUSES: ReadonlySet<InvoiceStatus> = new Set([
  'open',
  'suggested',
  'partial',
  'paid',
  'overpaid',
  'swept',
  'expired',
  'cancelled',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isArrayValue(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function snapshotTolerance(t: Tolerance): Tolerance {
  if (!isPlainRecord(t)) throw new FlowError('BAD_TOLERANCE');
  let absolute: bigint;
  let bps: number;
  try {
    absolute = t.absolute;
    bps = t.bps;
  } catch {
    throw new FlowError('BAD_TOLERANCE');
  }
  if (typeof absolute !== 'bigint' || absolute < 0n) throw new FlowError('BAD_TOLERANCE');
  if (!Number.isInteger(bps) || bps < 0 || bps > 10000) throw new FlowError('BAD_TOLERANCE');
  return { absolute, bps };
}

/** Validate a tolerance. @throws FlowError BAD_TOLERANCE */
export function assertTolerance(t: Tolerance): void {
  snapshotTolerance(t);
}

/** Effective tolerance in base units for an expected amount (floor of bps share, max with absolute). */
export function toleranceAmount(expected: bigint, t: Tolerance): bigint {
  const tol = snapshotTolerance(t);
  const rel = (expected * BigInt(tol.bps)) / 10000n;
  return rel > tol.absolute ? rel : tol.absolute;
}

/** Classify a total paid amount against expected. Pure bigint math (PAYRE-4). */
export function classifyAmount(expected: bigint, paid: bigint, tol: Tolerance = NO_TOLERANCE): AmountClass {
  if (typeof expected !== 'bigint' || expected <= 0n) throw new FlowError('BAD_AMOUNT');
  if (typeof paid !== 'bigint' || paid < 0n) throw new FlowError('BAD_AMOUNT');
  const tl = toleranceAmount(expected, tol);
  if (paid === expected) return 'exact';
  const diff = paid > expected ? paid - expected : expected - paid;
  if (diff <= tl) return 'tolerated';
  return paid < expected ? 'partial' : 'over';
}

function assertTime(n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new FlowError('BAD_TIME');
}

function assertToken(t: string): void {
  if (typeof t !== 'string' || t.length === 0 || t.length > 128 || t !== t.toLowerCase())
    throw new FlowError('BAD_TOKEN');
}

function assertCanonicalHash(h: unknown): void {
  if (typeof h !== 'string' || normalizeTxHash(h) !== h) throw new FlowError('BAD_TX_HASH');
}

function snapshotInvoice(i: Invoice): Invoice {
  if (!isPlainRecord(i)) throw new FlowError('BAD_INVOICE');
  let nonce: string;
  let chainId: number;
  let token: string;
  let expected: bigint;
  let issuedAt: number;
  let expiresAt: number;
  let status: InvoiceStatus;
  let paid: bigint;
  let rawTxs: readonly unknown[];
  let suggestedTx: string | undefined;
  let confirmedTx: string | undefined;
  let late: boolean | undefined;
  try {
    nonce = i.nonce;
    chainId = i.chainId;
    token = i.token;
    expected = i.expected;
    issuedAt = i.issuedAt;
    expiresAt = i.expiresAt;
    status = i.status;
    paid = i.paid;
    const txsValue: unknown = i.txs;
    if (!isArrayValue(txsValue)) throw new FlowError('BAD_TX_HASH');
    const txsLen = txsValue.length;
    const copiedTxs: unknown[] = [];
    for (let idx = 0; idx < txsLen; idx += 1) {
      if (!Object.hasOwn(txsValue, idx)) throw new FlowError('BAD_INVOICE');
      copiedTxs.push(txsValue[idx]);
    }
    rawTxs = copiedTxs;
    suggestedTx = i.suggestedTx;
    confirmedTx = i.confirmedTx;
    late = i.late;
  } catch (e) {
    if (e instanceof FlowError) throw e;
    throw new FlowError('BAD_INVOICE');
  }
  assertNonce(nonce);
  assertChainId(chainId);
  assertToken(token);
  if (typeof expected !== 'bigint' || expected <= 0n) throw new FlowError('BAD_AMOUNT');
  assertTime(issuedAt);
  assertTime(expiresAt);
  if (expiresAt < issuedAt) throw new FlowError('BAD_INVOICE');
  if (!VALID_STATUSES.has(status)) throw new FlowError('BAD_INVOICE');
  if (typeof paid !== 'bigint' || paid < 0n) throw new FlowError('BAD_AMOUNT');
  const seenTxs = new Set<string>();
  const txs: string[] = [];
  for (const tx of rawTxs) {
    assertCanonicalHash(tx);
    const hash = tx as string;
    if (seenTxs.has(hash)) throw new FlowError('DUPLICATE_ID');
    seenTxs.add(hash);
    txs.push(hash);
  }
  if (suggestedTx !== undefined) assertCanonicalHash(suggestedTx);
  if (confirmedTx !== undefined) assertCanonicalHash(confirmedTx);
  if (late !== undefined && typeof late !== 'boolean') throw new FlowError('BAD_INVOICE');
  return {
    nonce,
    chainId,
    token,
    expected,
    issuedAt,
    expiresAt,
    status,
    paid,
    txs,
    ...(suggestedTx !== undefined ? { suggestedTx } : {}),
    ...(confirmedTx !== undefined ? { confirmedTx } : {}),
    ...(late !== undefined ? { late } : {}),
  };
}

/** Validate an invoice record. @throws FlowError */
export function assertInvoice(i: Invoice): void {
  snapshotInvoice(i);
}

function snapshotTransfer(t: Transfer): Transfer {
  if (!isPlainRecord(t)) throw new FlowError('BAD_TX_HASH');
  let txHash: string;
  let chainId: number;
  let token: string;
  let amount: bigint;
  let observedAt: number;
  try {
    txHash = t.txHash;
    chainId = t.chainId;
    token = t.token;
    amount = t.amount;
    observedAt = t.observedAt;
  } catch {
    throw new FlowError('BAD_TX_HASH');
  }
  assertCanonicalHash(txHash);
  assertChainId(chainId);
  assertToken(token);
  if (typeof amount !== 'bigint' || amount <= 0n) throw new FlowError('BAD_AMOUNT');
  assertTime(observedAt);
  return { txHash, chainId, token, amount, observedAt };
}

/** Validate a transfer. @throws FlowError */
export function assertTransfer(t: Transfer): void {
  snapshotTransfer(t);
}

/** Create a fresh open invoice. @throws FlowError on invalid fields */
export function newInvoice(p: Omit<Invoice, 'status' | 'paid' | 'txs'>): Invoice {
  if (!isPlainRecord(p)) throw new FlowError('BAD_INVOICE');
  let base: Invoice;
  try {
    base = { ...p, status: 'open', paid: 0n, txs: [] };
  } catch {
    throw new FlowError('BAD_INVOICE');
  }
  return snapshotInvoice(base);
}

/** Events accepted by {@link transition}. */
export type InvoiceEvent =
  | { readonly type: 'suggest'; readonly txHash: string }
  | { readonly type: 'payment'; readonly transfer: Transfer; readonly confirmed?: boolean }
  | { readonly type: 'expire'; readonly now: number }
  | { readonly type: 'cancel' }
  | { readonly type: 'sweep' };

function statusFor(inv: Invoice, paid: bigint, tol: Tolerance): InvoiceStatus {
  if (paid === 0n) return inv.status === 'suggested' ? 'suggested' : 'open';
  const c = classifyAmount(inv.expected, paid, tol);
  if (c === 'partial') return 'partial';
  if (c === 'over') return 'overpaid';
  return 'paid';
}

/**
 * Pure state machine for one invoice.
 *
 * - suggest: open -> suggested
 * - payment: open|suggested|partial|expired|paid|overpaid -> partial|paid|overpaid (never from cancelled/swept)
 *   A repeat of an already-applied txHash is a no-op. A transfer observed at or after expiry sets `late`; an on-time
 *   transfer applied to an already-expired invoice does not.
 * - expire: open|suggested|partial -> expired, when now >= expiresAt
 * - cancel: open|suggested -> cancelled (partial invoices hold money and cannot be cancelled)
 * - sweep: paid|overpaid -> swept
 *
 * @security Never sets `confirmedTx` unless the event carries `confirmed: true` (proof-verified by {@link confirm}).
 * @throws FlowError INVALID_TRANSITION for any other combination
 */
export function transition(inv: Invoice, ev: InvoiceEvent, tol: Tolerance = NO_TOLERANCE): Invoice {
  const sInv = snapshotInvoice(inv);
  const sTol = snapshotTolerance(tol);
  if (!isPlainRecord(ev)) throw new FlowError('INVALID_TRANSITION');
  const evObj = ev as unknown as Record<string, unknown>;
  let evType: unknown;
  let evTxHash: unknown;
  let evTransfer: unknown;
  let evConfirmed: unknown;
  let evNow: unknown;
  try {
    evType = evObj['type'];
    if (evType === 'suggest') evTxHash = evObj['txHash'];
    else if (evType === 'payment') {
      evTransfer = evObj['transfer'];
      evConfirmed = evObj['confirmed'];
    } else if (evType === 'expire') {
      evNow = evObj['now'];
    }
  } catch {
    throw new FlowError('INVALID_TRANSITION');
  }
  const bad = (): never => {
    const evLabel = typeof evType === 'string' ? evType : typeof evType;
    throw new FlowError('INVALID_TRANSITION', `${sInv.status}+${evLabel}`);
  };
  switch (evType) {
    case 'suggest': {
      if (sInv.status !== 'open') return bad();
      return { ...sInv, status: 'suggested', suggestedTx: normalizeTxHash(evTxHash as string) };
    }
    case 'payment': {
      if (sInv.status === 'cancelled' || sInv.status === 'swept') return bad();
      const t = snapshotTransfer(evTransfer as Transfer);
      if (t.chainId !== sInv.chainId || t.token !== sInv.token)
        throw new FlowError('INVALID_TRANSITION', 'mismatch');
      if (sInv.txs.includes(t.txHash)) return inv;
      const paid = sInv.paid + t.amount;
      const next: Invoice = {
        ...sInv,
        paid,
        txs: [...sInv.txs, t.txHash],
        status: statusFor(sInv, paid, sTol),
      };
      const { suggestedTx: _s, ...rest } = next;
      void _s;
      const out: Invoice = evConfirmed === true ? { ...rest, confirmedTx: t.txHash } : rest;
      // Late follows when the money arrived, not whether the clock-driven `expire` event ran first.
      return sInv.late === true || t.observedAt >= sInv.expiresAt
        ? { ...out, late: true }
        : out;
    }
    case 'expire': {
      assertTime(evNow as number);
      if (sInv.status !== 'open' && sInv.status !== 'suggested' && sInv.status !== 'partial') return bad();
      if ((evNow as number) < sInv.expiresAt) return bad();
      return { ...sInv, status: 'expired' };
    }
    case 'cancel': {
      if (sInv.status !== 'open' && sInv.status !== 'suggested') return bad();
      return { ...sInv, status: 'cancelled' };
    }
    case 'sweep': {
      if (sInv.status !== 'paid' && sInv.status !== 'overpaid') return bad();
      return { ...sInv, status: 'swept' };
    }
    default:
      return bad();
  }
}

/** Why a transfer was not proposed against any invoice. */
export type Outcome =
  | {
      readonly kind: 'suggested';
      readonly txHash: string;
      readonly nonce: string;
      readonly amountClass: AmountClass;
    }
  | {
      readonly kind: 'ambiguous';
      readonly txHash: string;
      readonly candidates: readonly { readonly nonce: string; readonly amountClass: AmountClass }[];
    }
  | { readonly kind: 'duplicate'; readonly txHash: string; readonly reason: 'repeat-tx' | 'invoice-settled' }
  | { readonly kind: 'unmatched'; readonly txHash: string };

/** Result of a reconcile pass. */
export interface ReconcileResult {
  readonly invoices: readonly Invoice[];
  readonly outcomes: readonly Outcome[];
}

function snapshotInvoicesList(invoices: readonly Invoice[]): Invoice[] {
  if (!isArrayValue(invoices)) throw new FlowError('BAD_INVOICE');
  const rawInvoices: readonly unknown[] = invoices;
  const nonces = new Set<string>();
  const snapped: Invoice[] = [];
  for (let idx = 0; idx < rawInvoices.length; idx += 1) {
    let elem: unknown;
    try {
      if (!Object.hasOwn(rawInvoices, idx)) throw new FlowError('BAD_INVOICE');
      elem = rawInvoices[idx];
    } catch {
      throw new FlowError('BAD_INVOICE');
    }
    const sInv = snapshotInvoice(elem as Invoice);
    if (nonces.has(sInv.nonce)) throw new FlowError('DUPLICATE_ID');
    nonces.add(sInv.nonce);
    snapped.push(sInv);
  }
  return snapped;
}

function snapshotTransfersList(transfers: readonly Transfer[]): Transfer[] {
  if (!isArrayValue(transfers)) throw new FlowError('BAD_TX_HASH');
  const rawTransfers: readonly unknown[] = transfers;
  const snapped: Transfer[] = [];
  for (let idx = 0; idx < rawTransfers.length; idx += 1) {
    let elem: unknown;
    try {
      if (!Object.hasOwn(rawTransfers, idx)) throw new FlowError('BAD_TX_HASH');
      elem = rawTransfers[idx];
    } catch {
      throw new FlowError('BAD_TX_HASH');
    }
    snapped.push(snapshotTransfer(elem as Transfer));
  }
  return snapped;
}

/**
 * Heuristic matching of observed transfers to open invoices (PAYRE-1, PAYRE-5).
 *
 * A transfer is a candidate for an `open` invoice with the same chainId and token, observed within
 * [issuedAt, expiresAt), whose amount is exact or within tolerance. Exactly one candidate yields a `suggested`
 * invoice (no money applied, never confirmed); several yield `ambiguous` and change nothing. Partial/over amounts are
 * never heuristically matched: they require a payer proof via {@link confirm}. Transfers are processed in
 * (observedAt, chainId, txHash) order so the result is independent of input order.
 *
 * @security Pure; does not auto-confirm. Input arrays are not mutated.
 */
export function reconcile(
  invoices: readonly Invoice[],
  transfers: readonly Transfer[],
  tol: Tolerance = NO_TOLERANCE,
): ReconcileResult {
  const sTol = snapshotTolerance(tol);
  let state = snapshotInvoicesList(invoices);
  const snappedTransfers = snapshotTransfersList(transfers);
  const observations = new Map<string, Transfer>();
  for (const transfer of snappedTransfers) {
    const key = `${transfer.chainId}:${transfer.txHash}`;
    const previous = observations.get(key);
    if (previous && (previous.amount !== transfer.amount || previous.token !== transfer.token))
      throw new FlowError('DUPLICATE_ID');
    observations.set(key, transfer);
  }
  const sorted = snappedTransfers.sort(
    (a, b) =>
      a.observedAt - b.observedAt ||
      a.chainId - b.chainId ||
      (a.txHash < b.txHash ? -1 : a.txHash > b.txHash ? 1 : 0),
  );
  const seen = new Set<string>();
  for (const i of state)
    for (const h of [...i.txs, ...(i.suggestedTx ? [i.suggestedTx] : [])]) seen.add(`${i.chainId}:${h}`);
  const outcomes: Outcome[] = [];
  for (const t of sorted) {
    const key = `${t.chainId}:${t.txHash}`;
    if (seen.has(key)) {
      outcomes.push({ kind: 'duplicate', txHash: t.txHash, reason: 'repeat-tx' });
      continue;
    }
    seen.add(key);
    const fits = (i: Invoice): AmountClass | null => {
      if (i.chainId !== t.chainId || i.token !== t.token) return null;
      if (t.observedAt < i.issuedAt || t.observedAt >= i.expiresAt) return null;
      const c = classifyAmount(i.expected, t.amount, sTol);
      return c === 'exact' || c === 'tolerated' ? c : null;
    };
    const cands: { nonce: string; amountClass: AmountClass }[] = [];
    let settled = false;
    for (const i of state) {
      const c = fits(i);
      if (c === null) continue;
      if (i.status === 'open') cands.push({ nonce: i.nonce, amountClass: c });
      else if (
        i.status === 'suggested' ||
        i.status === 'paid' ||
        i.status === 'overpaid' ||
        i.status === 'swept'
      )
        settled = true;
    }
    if (cands.length === 1) {
      const only = cands[0] as { nonce: string; amountClass: AmountClass };
      state = state.map((i) =>
        i.nonce === only.nonce ? transition(i, { type: 'suggest', txHash: t.txHash }, sTol) : i,
      );
      outcomes.push({
        kind: 'suggested',
        txHash: t.txHash,
        nonce: only.nonce,
        amountClass: only.amountClass,
      });
    } else if (cands.length > 1) {
      outcomes.push({ kind: 'ambiguous', txHash: t.txHash, candidates: cands });
    } else if (settled) {
      outcomes.push({ kind: 'duplicate', txHash: t.txHash, reason: 'invoice-settled' });
    } else {
      outcomes.push({ kind: 'unmatched', txHash: t.txHash });
    }
  }
  return { invoices: state, outcomes };
}

/** Result of {@link confirm}. */
export type ConfirmResult =
  | {
      readonly ok: true;
      readonly invoices: readonly Invoice[];
      readonly nonce: string;
      readonly amountClass: AmountClass;
      readonly warnings: readonly 'TX_BEFORE_ISSUE'[];
    }
  | {
      readonly ok: false;
      readonly error:
        | 'UNKNOWN_INVOICE'
        | 'NOT_FOUND'
        | 'ALREADY_CONFIRMED'
        | 'MISMATCH'
        | 'DUPLICATE_TX'
        | 'INVALID_TRANSITION'
        | 'BAD_PROOF';
    };

/**
 * Confirm payment with a payer proof (exact path). The proof's tx must be among the observed `transfers`
 * (NOT_FOUND otherwise), on the invoice's chain and token (MISMATCH), and not already applied to any invoice
 * (DUPLICATE_TX). A nonce confirms once (ALREADY_CONFIRMED, PAYRE-3). Partial and over payments are applied and
 * reflected in `status` and `amountClass` (PAYRE-6). A tx observed before the invoice was issued still confirms but
 * adds the TX_BEFORE_ISSUE warning (PAYRE-7).
 *
 * @security `proof` may be an untrusted string; decode failures return BAD_PROOF, never throw.
 * @security OPEN (audit D-1, 2026-11-18): the proof is unauthenticated and a tx hash is public, so any party can claim
 * another payer's observed transfer for an invoice of theirs on the same chain and token (and lock out the real payer
 * with DUPLICATE_TX). Do not expose this path to untrusted proofs or treat its `confirmed` status as payment evidence
 * until the proof is bound to the payer (sender signature, or the invoice nonce carried in calldata/metadata). An
 * ambiguity-only check was tried and rejected: it is bypassable with partial or over amounts and lets a second
 * same-amount invoice block every honest confirmation.
 */
export function confirm(
  invoices: readonly Invoice[],
  proof: Proof | string,
  transfers: readonly Transfer[],
  tol: Tolerance = NO_TOLERANCE,
): ConfirmResult {
  const sTol = snapshotTolerance(tol);
  const snappedInvoices = snapshotInvoicesList(invoices);
  const snappedTransfers = snapshotTransfersList(transfers);

  let p: Proof;
  if (typeof proof === 'string') {
    try {
      p = decodeProof(proof);
    } catch (e) {
      if (e instanceof FlowError) return { ok: false, error: 'BAD_PROOF' };
      throw e;
    }
  } else {
    if (!isPlainRecord(proof)) return { ok: false, error: 'BAD_PROOF' };
    try {
      const keys = Object.keys(proof);
      if (keys.length !== 3 || !keys.every((k) => k === 'nonce' || k === 'chainId' || k === 'txHash')) {
        return { ok: false, error: 'BAD_PROOF' };
      }
      const nonce = proof.nonce;
      const chainId = proof.chainId;
      const txHash = proof.txHash;
      assertNonce(nonce);
      assertChainId(chainId);
      assertCanonicalHash(txHash);
      p = { nonce, chainId, txHash };
    } catch {
      return { ok: false, error: 'BAD_PROOF' };
    }
  }
  const inv = snappedInvoices.find((i) => i.nonce === p.nonce);
  if (inv === undefined) return { ok: false, error: 'UNKNOWN_INVOICE' };
  if (inv.confirmedTx !== undefined) return { ok: false, error: 'ALREADY_CONFIRMED' };
  let t: Transfer | undefined;
  for (const observed of snappedTransfers) {
    if (observed.chainId !== p.chainId || observed.txHash !== p.txHash) continue;
    if (t && (observed.amount !== t.amount || observed.token !== t.token))
      return { ok: false, error: 'MISMATCH' };
    // The same transfer can be observed repeatedly. Match reconcile's earliest observation.
    if (!t || observed.observedAt < t.observedAt) t = observed;
  }
  if (t === undefined) return { ok: false, error: 'NOT_FOUND' };
  if (t.chainId !== inv.chainId || t.token !== inv.token) return { ok: false, error: 'MISMATCH' };
  if (snappedInvoices.some((i) => i.chainId === t.chainId && i.txs.includes(t.txHash)))
    return { ok: false, error: 'DUPLICATE_TX' };
  let next: Invoice;
  try {
    next = transition(inv, { type: 'payment', transfer: t, confirmed: true }, sTol);
  } catch (e) {
    if (e instanceof FlowError && e.code === 'INVALID_TRANSITION')
      return { ok: false, error: 'INVALID_TRANSITION' };
    throw e;
  }
  return {
    ok: true,
    nonce: inv.nonce,
    amountClass: classifyAmount(inv.expected, next.paid, sTol),
    warnings: t.observedAt < inv.issuedAt ? ['TX_BEFORE_ISSUE'] : [],
    invoices: snappedInvoices.map((i) => (i.nonce === inv.nonce ? next : i)),
  };
}
