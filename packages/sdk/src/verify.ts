import { snapshotPins } from './builder.js';
import { SdkInputError, SdkInvoiceError, wrapInvoice } from './errors.js';
import {
  checkExpiry,
  parseFragment,
  InvoiceError,
  SchemaError,
  validateInvoice,
  verifyInvoiceSignature,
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
  /** Trusted compressed signer keys, 66 hex characters without a prefix. Supply independently of the invoice. */
  readonly pinnedSigners?: readonly string[];
  /** If set, an invoice for any other chain id is blocked. */
  readonly expectedChainId?: number;
  /** `live` (default) blocks test invoices; `test` blocks live ones; `any` allows both. */
  readonly mode?: 'live' | 'test' | 'any';
}

export interface VerifyFragmentOptions extends VerifyOptions {
  /** Optional passphrase shared separately from a passphrase-protected invoice link. */
  readonly passphrase?: string;
}

/** Structured, UI-ready verification result. */
export interface Verdict {
  /** True only when there are no `block` warnings. Not a statement about the seller's identity. */
  readonly ok: boolean;
  readonly signature: 'valid' | 'invalid';
  readonly trust: TrustLevel;
  /** A trusted key matched a valid signature. This does not establish the identity of a person or business. */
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
  const { nowSeconds, expectedChainId, mode = 'live' } = options;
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

/**
 * Pure verdict over an already parsed invoice. No network, no clock, no randomness.
 *
 * @remarks Blockers: invalid signature, expired invoice, chain mismatch, and test/live
 * mixing (default mode `live` blocks reserved test chain ids). A valid signature proves
 * integrity under the embedded key only; seller identity requires a pinned key
 * (`trust === 'trusted-seller'`). `quote-expired` and `expires-soon` are warnings, not blockers.
 *
 * @param parsed Result of `parseFragment`. Its `trust` and `verification.signerPinned` flags cannot authorize a seller.
 * @param options Clock value and policy. Pass trusted pins again for this check. Without a matching pin,
 * a valid signature yields only `valid-signature`, even if a previous parser matched the signer.
 * @returns Verdict with deterministic warning order.
 * @throws {SdkInvoiceError} If `nowSeconds` is not a non-negative safe integer.
 * @throws {SdkInputError} If `parsed`, `options`, `mode`, or `expectedChainId` is malformed.
 * @security Fails closed: any invalid signature yields `ok: false`. Treat `ok: true` as "no known problem", never as "safe seller".
 * @testVector verdict-matrix
 */
export function verifyInvoice(parsed: ParsedInvoice, options: VerifyOptions): Verdict {
  const policy = validatePolicyOptions(options);
  const { pinnedSigners } = snapshotPins(options.pinnedSigners);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new SdkInputError('parsed');
  const { verification, signature, encrypted } = parsed;
  if (typeof verification !== 'object' || verification === null || Array.isArray(verification)) throw new SdkInputError('parsed');
  // A caller may have replaced the invoice and signature together since parsing. Recheck both against independent pins.
  let invoice: Invoice;
  try { invoice = validateInvoice(parsed.invoice); } catch { throw new SdkInputError('parsed'); }
  const valid = verification.signatureValid === true && typeof signature === 'string' && verifyInvoiceSignature({ invoice, signature });
  const pinned = valid && pinnedSigners?.some((pin) => pin.toLowerCase() === invoice.signer) === true;
  return verdict(invoice, policy, { valid, pinned, encrypted: encrypted === true });
}

function verdict(
  invoice: Invoice,
  policy: ReturnType<typeof validatePolicyOptions>,
  evidence: { readonly valid: boolean; readonly pinned: boolean; readonly encrypted: boolean },
): Verdict {
  const { nowSeconds, mode, expectedChainId } = policy;
  const { valid, pinned, encrypted } = evidence;
  const expiry = wrapInvoice(() => checkExpiry(invoice, nowSeconds));
  const testChain = inTestRange(invoice.chainId);
  const marked = invoice.memo?.startsWith(TEST_MEMO_PREFIX) === true;
  const test = testChain && marked;
  const w: VerdictWarning[] = [];
  const add = (code: WarningCode, severity: Severity): void => void w.push(Object.freeze({ code, severity }));

  if (!valid) add('invalid-signature', 'block');
  if (expiry.invoiceExpired) add('invoice-expired', 'block');
  if (expectedChainId !== undefined && expectedChainId !== invoice.chainId) add('chain-mismatch', 'block');
  if (testChain && mode === 'live') add('test-invoice-in-live-mode', 'block');
  if (!testChain && mode === 'test') add('live-invoice-in-test-mode', 'block');
  if (testChain && !marked) add('test-chain-without-marker', 'warn');
  if (!expiry.invoiceExpired && expiry.quoteExpired) add('quote-expired', 'warn');
  if (!expiry.invoiceExpired && expiry.secondsRemaining < EXPIRES_SOON_SECONDS) add('expires-soon', 'warn');
  if (valid && !pinned) add('unpinned-signer', 'warn');
  if (!encrypted && (invoice.lineItems.length > 0 || invoice.memo !== undefined)) add('unencrypted-private-part', 'info');

  const warnings = Object.freeze(w);
  const blockers = Object.freeze(w.filter((x) => x.severity === 'block').map((x) => x.code));
  const trust: TrustLevel = !valid ? 'invalid-signature' : pinned ? 'trusted-seller' : 'valid-signature';
  return Object.freeze<Verdict>({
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
  });
}

/**
 * Parses and verifies a `#gpi=v1.` fragment. Failure to open or parse the fragment returns a code.
 *
 * @param fragment Fragment string (bearer secret: never log it).
 * @param options Clock, pinned signers, policy and the passphrase if the link requires one.
 * @returns `parsed: false` with the invoice-schema error code, or the invoice plus its verdict.
 * @throws {SdkInvoiceError} If `nowSeconds` is invalid.
 * @throws {SdkInputError} If `options`, `mode`, or `expectedChainId` is invalid.
 * @security Parse failures (including unexpected ones, as `UNKNOWN`) are reported by code only (no input echoed) and never yield a verdict. No network is used.
 * @testVector verdict-matrix
 */
export async function verifyFragment(fragment: string, options: VerifyFragmentOptions): Promise<FragmentVerification> {
  const policy = validatePolicyOptions(options);
  let parsed: ParsedInvoice;
  try {
    const { pinnedSigners, passphrase } = options;
    parsed = await parseFragment(fragment, {
      ...snapshotPins(pinnedSigners),
      ...(passphrase === undefined ? {} : { passphrase }),
    });
  } catch (e) {
    return { parsed: false, invoiceCode: e instanceof InvoiceError ? e.code : 'UNKNOWN', verdict: undefined };
  }
  // This parse used our own pin snapshot and has not been exposed to the caller.
  const valid = parsed.verification.signatureValid === true;
  const pinned = valid && parsed.verification.signerPinned === true;
  return { parsed: true, invoice: parsed.invoice, verdict: verdict(parsed.invoice, policy, { valid, pinned, encrypted: parsed.encrypted }) };
}
