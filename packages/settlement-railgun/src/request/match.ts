import type { Hex } from '../util.js';
import { requestFail } from './errors.js';
import { dataFields, isVerifiedRailgunRequest, time, type SignedRailgunRequest } from './request.js';

/** How far the issue time may be ahead of the local clock, in seconds. */
export const MAX_REQUEST_CLOCK_SKEW_SECONDS = 300;

/** What the caller knows about the invoice after `@ghostpay/invoice-schema` opened and validated it. Extra fields are ignored. */
export interface InvoiceFacts {
  /** `invoiceDigest(invoice)` as 0x + 64 lowercase hex. */
  readonly digest: Hex;
  /** `verifyInvoiceSignature` or `verification.signatureValid`. Anything but `true` is refused. */
  readonly signatureValid: boolean;
  /** 66 lowercase hex, no 0x. */
  readonly signer: string;
  readonly chainId: number;
  /** 0x address or `'native'`. */
  readonly token: string;
  readonly amountPolicy: { readonly mode: string; readonly tokenAmount?: string };
  /** Unix seconds. Expired at and after this instant. */
  readonly expiresAt: number;
}

/** The payment that both the invoice and the request ask for. */
export interface MatchedRailgunRequest {
  /** The payee's 0zk address. */
  readonly recipient: string;
  readonly token: Hex;
  /** Base units, exactly the fixed amount of the invoice. */
  readonly amount: bigint;
  /** Unix seconds. Never later than the invoice expiry. */
  readonly expiresAt: number;
}

const FACT_KEYS = ['digest', 'signatureValid', 'signer', 'chainId', 'token', 'amountPolicy', 'expiresAt'] as const;

/**
 * Binds a verified request to one invoice: same digest, same signer, same chain, token and fixed amount, and neither is
 * expired. Values are compared as exact text or number, because both sides are canonical.
 *
 * @param r The object that `decodeRailgunRequest` or `signRailgunRequest` returned. A copy is refused with `signature`:
 *   after storage or `structuredClone`, decode the text again.
 * @param i Facts of the validated invoice.
 * @param nowSeconds Current unix time in whole seconds.
 * @throws RailgunRequestError
 * @security A match means that the invoice signer also signed this 0zk address. It does not say who the seller is.
 *   The clock is read once, here. Nothing on the chain knows the expiry: give the payment intent an `expiresAt` that is
 *   not later than the returned one, and match again with a fresh clock before `authorize` and before each wallet hand-off.
 */
export function matchRequestToInvoice(r: SignedRailgunRequest, i: InvoiceFacts, nowSeconds: number): MatchedRailgunRequest {
  if (!isVerifiedRailgunRequest(r)) return requestFail('signature', 'request was not verified; decode its text first');
  const now = time(nowSeconds, 'clock');
  const f = dataFields(i, FACT_KEYS, false);
  const mode = dataFields(f['amountPolicy'], ['mode'], false)['mode'];
  const invoiceExpiry = time(f['expiresAt'], 'invoice expiry');
  if (f['signatureValid'] !== true) requestFail('invoice-unsigned', 'invoice has no valid signature');
  if (f['digest'] !== r.invoiceDigest) requestFail('invoice-mismatch', 'request belongs to another invoice');
  if (f['signer'] !== r.signer) requestFail('signer-mismatch', 'request and invoice have different signers');
  if (f['chainId'] !== r.chainId) requestFail('chain-mismatch', 'request and invoice name different chains');
  if (f['token'] === 'native') requestFail('native-token', 'invoice asks for the native token');
  if (f['token'] !== r.token) requestFail('token-mismatch', 'request and invoice name different tokens');
  if (mode !== 'fixed_token') requestFail('amount-not-fixed', 'invoice has no fixed token amount');
  if (dataFields(f['amountPolicy'], ['tokenAmount'], false)['tokenAmount'] !== r.amount) requestFail('amount-mismatch', 'request and invoice name different amounts');
  if (r.expiresAt > invoiceExpiry) requestFail('invoice-mismatch', 'request outlives the invoice');
  // The request never outlives the invoice, so this covers both.
  if (now >= r.expiresAt) requestFail('expired', 'request or invoice has expired');
  if (r.issuedAt > now + MAX_REQUEST_CLOCK_SKEW_SECONDS) requestFail('not-yet-valid', 'request was issued in the future');
  return Object.freeze({ recipient: r.railgunAddress, token: r.token, amount: BigInt(r.amount), expiresAt: r.expiresAt });
}
