import { SdkInputError, SdkInvoiceError, wrapInvoice } from './errors.js';
import {
  checkExpiry,
  parseFragment,
  InvoiceError,
  SchemaError,
  type Invoice,
  type ParsedInvoice,
  type TrustLevel,
} from '@ghostpay/invoice-schema';

/** First chain id reserved for GhostPay test mode (mirrors `@ghostpay/sandbox`). */
export const TEST_CHAIN_ID_MIN = 31337;
/** Last chain id reserved for GhostPay test mode, inclusive. */
export const TEST_CHAIN_ID_MAX = 31399;
/** Memo prefix carried by branded test invoices (mirrors `@ghostpay/sandbox`). */
export const TEST_MEMO_PREFIX = '[TEST - NO REAL FUNDS] ';
/** Invoices with less time left than this get an `expires-soon` warning. */
export const EXPIRES_SOON_SECONDS = 300;

export type WarningCode =
  | 'invalid-signature'
  | 'invoice-expired'
  | 'quote-expired'
  | 'expires-soon'
  | 'unpinned-signer'
  | 'chain-mismatch'
  | 'test-invoice-in-live-mode'
  | 'live-invoice-in-test-mode'
  | 'test-chain-without-marker'
  | 'unencrypted-private-part';

export type Severity = 'info' | 'warn' | 'block';

export interface VerdictWarning {
  readonly code: WarningCode;
  readonly severity: Severity;
}

export interface VerifyOptions {
  /** Current unix time in whole seconds. Required: the function never reads a clock. */
  readonly nowSeconds: number;
  /** Lowercase 66-hex signer keys the caller trusts (only used by {@link verifyFragment}). */
  readonly pinnedSigners?: readonly string[];
  /** If set, an invoice for any other chain id is blocked. */
  readonly expectedChainId?: number;
  /** `live` (default) blocks test invoices; `test` blocks live ones; `any` allows both. */
  readonly mode?: 'live' | 'test' | 'any';
}

/** Structured, UI-ready verification result. */
export interface Verdict {
  /** True only when there are no `block` warnings. Not a statement about the seller's identity. */
  readonly ok: boolean;
  readonly signature: 'valid' | 'invalid';
  readonly trust: TrustLevel;
  /** UIs may say "verified seller" only when this is true (valid signature AND pinned key). */
  readonly mayShowVerifiedSeller: boolean;
  readonly expired: boolean;
  readonly quoteExpired: boolean;
  readonly secondsRemaining: number;
  readonly test: boolean;
  readonly warnings: readonly VerdictWarning[];
  readonly blockers: readonly WarningCode[];
}

/** Result of {@link verifyFragment}: either a verdict with the invoice, or a coarse parse failure. */
export type FragmentVerification =
  | { readonly parsed: true; readonly invoice: Invoice; readonly verdict: Verdict }
  | { readonly parsed: false; readonly invoiceCode: string; readonly verdict: undefined };

function inTestRange(chainId: number): boolean {
  return chainId >= TEST_CHAIN_ID_MIN && chainId <= TEST_CHAIN_ID_MAX;
}

function validatePolicyOptions(options: Omit<VerifyOptions, 'pinnedSigners'>): {
  readonly nowSeconds: number;
  readonly mode: 'live' | 'test' | 'any';
  readonly expectedChainId?: number;
} {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new SdkInputError('options');
  }
  const { nowSeconds, expectedChainId } = options;
  const mode = options.mode === undefined ? 'live' : options.mode;
  if (typeof nowSeconds !== 'number' || !Number.isSafeInteger(nowSeconds) || nowSeconds < 0) {
    throw new SdkInvoiceError(new SchemaError('now'));
  }
  if (mode !== 'live' && mode !== 'test' && mode !== 'any') {
    throw new SdkInputError('mode');
  }
  if (
    expectedChainId !== undefined &&
    (typeof expectedChainId !== 'number' || !Number.isSafeInteger(expectedChainId) || expectedChainId < 1)
  ) {
    throw new SdkInputError('expectedChainId');
  }
  return expectedChainId === undefined ? { nowSeconds, mode } : { nowSeconds, mode, expectedChainId };
}

interface ParsedSnapshot {
  readonly chainId: number;
  readonly expiresAt: number;
  readonly quoteExpiresAt: number;
  readonly lineItemsLength: number;
  readonly memo: string | undefined;
  readonly valid: boolean;
  readonly pinned: boolean;
  readonly encrypted: boolean;
}

function snapshotParsedInvoice(parsed: ParsedInvoice): ParsedSnapshot {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SdkInputError('parsed');
  }
  const { invoice, verification, encrypted } = parsed;
  if (
    typeof invoice !== 'object' ||
    invoice === null ||
    Array.isArray(invoice) ||
    typeof verification !== 'object' ||
    verification === null ||
    Array.isArray(verification)
  ) {
    throw new SdkInputError('parsed');
  }
  const { chainId, expiresAt, quote, lineItems, memo } = invoice;
  if (
    typeof chainId !== 'number' ||
    !Number.isSafeInteger(chainId) ||
    chainId < 1 ||
    typeof expiresAt !== 'number' ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt < 0 ||
    typeof quote !== 'object' ||
    quote === null ||
    Array.isArray(quote)
  ) {
    throw new SdkInputError('parsed');
  }
  const { expiresAt: quoteExpiresAt } = quote;
  if (
    typeof quoteExpiresAt !== 'number' ||
    !Number.isSafeInteger(quoteExpiresAt) ||
    quoteExpiresAt < 0 ||
    !Array.isArray(lineItems) ||
    (memo !== undefined && typeof memo !== 'string')
  ) {
    throw new SdkInputError('parsed');
  }
  const valid = verification.signatureValid === true;
  const pinned = valid && verification.signerPinned === true;
  return {
    chainId,
    expiresAt,
    quoteExpiresAt,
    lineItemsLength: lineItems.length,
    memo,
    valid,
    pinned,
    encrypted: encrypted === true,
  };
}

/**
 * Pure verdict over an already parsed invoice. No network, no clock, no randomness.
 *
 * @remarks Blockers: invalid signature, expired invoice, chain mismatch, and test/live
 * mixing (default mode `live` blocks reserved test chain ids). A valid signature proves
 * integrity under the embedded key only; seller identity requires a pinned key
 * (`trust === 'trusted-seller'`). `quote-expired` and `expires-soon` are warnings, not blockers.
 *
 * @param parsed Result of `parseFragment` (its `trust` is re-derived, never assumed).
 * @param options Clock value and policy.
 * @returns Verdict with deterministic warning order.
 * @throws {SdkInvoiceError} If `nowSeconds` is not a non-negative safe integer.
 * @throws {SdkInputError} If `parsed`, `options`, `mode`, or `expectedChainId` is malformed.
 * @security Fails closed: any invalid signature yields `ok: false`. Treat `ok: true` as "no known problem", never as "safe seller".
 * @testVector verdict-matrix
 */
export function verifyInvoice(parsed: ParsedInvoice, options: Omit<VerifyOptions, 'pinnedSigners'>): Verdict {
  const { nowSeconds, mode, expectedChainId } = validatePolicyOptions(options);
  const snap = snapshotParsedInvoice(parsed);
  const expiry = wrapInvoice(() =>
    checkExpiry({ expiresAt: snap.expiresAt, quote: { expiresAt: snap.quoteExpiresAt } } as Invoice, nowSeconds),
  );
  const testChain = inTestRange(snap.chainId);
  const marked = snap.memo?.startsWith(TEST_MEMO_PREFIX) === true;
  const test = testChain && marked;
  const w: VerdictWarning[] = [];
  const add = (code: WarningCode, severity: Severity): void => void w.push(Object.freeze({ code, severity }));

  const { valid, pinned, encrypted } = snap;
  if (!valid) add('invalid-signature', 'block');
  if (expiry.invoiceExpired) add('invoice-expired', 'block');
  if (expectedChainId !== undefined && expectedChainId !== snap.chainId) add('chain-mismatch', 'block');
  if (testChain && mode === 'live') add('test-invoice-in-live-mode', 'block');
  if (!testChain && mode === 'test') add('live-invoice-in-test-mode', 'block');
  if (testChain && !marked) add('test-chain-without-marker', 'warn');
  if (!expiry.invoiceExpired && expiry.quoteExpired) add('quote-expired', 'warn');
  if (!expiry.invoiceExpired && expiry.secondsRemaining < EXPIRES_SOON_SECONDS) add('expires-soon', 'warn');
  if (valid && !pinned) add('unpinned-signer', 'warn');
  if (!encrypted && snap.lineItemsLength > 0) add('unencrypted-private-part', 'info');

  const warnings = Object.freeze(w);
  const blockers = Object.freeze(w.filter((x) => x.severity === 'block').map((x) => x.code));
  const trust: TrustLevel = !valid ? 'invalid-signature' : pinned ? 'trusted-seller' : 'valid-signature';
  return {
    ok: blockers.length === 0,
    signature: valid ? 'valid' : 'invalid',
    trust,
    mayShowVerifiedSeller: trust === 'trusted-seller',
    expired: expiry.invoiceExpired,
    quoteExpired: expiry.quoteExpired,
    secondsRemaining: expiry.secondsRemaining,
    test,
    warnings,
    blockers,
  };
}

/**
 * Parses a `#gpi=v1.` fragment and verifies it in one step, without throwing on bad input.
 *
 * @param fragment Fragment string (bearer secret: never log it).
 * @param options Clock, pinned signers and policy.
 * @returns `parsed: false` with the invoice-schema error code, or the invoice plus its verdict.
 * @throws {SdkInvoiceError} If `nowSeconds` is invalid.
 * @throws {SdkInputError} If `options`, `mode`, or `expectedChainId` is invalid.
 * @security Parse failures (including unexpected ones, as `UNKNOWN`) are reported by code only (no input echoed) and never yield a verdict. No network is used.
 * @testVector verdict-matrix
 */
export async function verifyFragment(fragment: string, options: VerifyOptions): Promise<FragmentVerification> {
  const policy = validatePolicyOptions(options);
  const rawPins = options.pinnedSigners;
  let parsed: ParsedInvoice;
  try {
    let parseOpts: { readonly pinnedSigners?: readonly string[] } = {};
    if (rawPins !== undefined) {
      if (!Array.isArray(rawPins)) throw new TypeError('invalid pinnedSigners');
      const pins: string[] = [];
      for (let i = 0; i < rawPins.length; i++) {
        const pin: unknown = rawPins[i];
        if (typeof pin !== 'string') throw new TypeError('invalid pinnedSigner');
        pins.push(pin);
      }
      parseOpts = { pinnedSigners: pins };
    }
    parsed = await parseFragment(fragment, parseOpts);
  } catch (e) {
    return { parsed: false, invoiceCode: e instanceof InvoiceError ? e.code : 'UNKNOWN', verdict: undefined };
  }
  return { parsed: true, invoice: parsed.invoice, verdict: verifyInvoice(parsed, policy) };
}
