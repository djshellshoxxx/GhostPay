import { SettlementError, type SettlementErrorCode } from '@ghostpay/settlement-provider';

/**
 * Why a request was refused, and the provider code of each reason. A term that differs from the invoice is
 * `INVALID_INPUT`: codes such as `CHAIN_NOT_ALLOWED` or `AMOUNT_INVALID` say that the value itself is wrong, and it can
 * be a valid one (WP4-V1).
 */
export const RAILGUN_REQUEST_REASON_CODES = Object.freeze({
  /** Not a request text, or a field that is not in its documented form or range. */
  malformed: 'INVALID_INPUT',
  /** More than `MAX_RAILGUN_REQUEST_BYTES`. */
  'too-large': 'INVALID_INPUT',
  /** The right values in another spelling (white space, key order, escapes, duplicate keys). */
  'not-canonical': 'INVALID_INPUT',
  /** The signature does not fit the content and the signer, or the object was not verified here. */
  signature: 'INVALID_INPUT',
  /** The request names another invoice, or it expires after the invoice. */
  'invoice-mismatch': 'INVALID_INPUT',
  'invoice-unsigned': 'INVALID_INPUT',
  /** The request was signed by another key than the invoice. */
  'signer-mismatch': 'INVALID_INPUT',
  /** Another chain than the invoice, or a chain that is not allowlisted. */
  'chain-mismatch': 'INVALID_INPUT',
  'token-mismatch': 'INVALID_INPUT',
  'amount-mismatch': 'INVALID_INPUT',
  /** The invoice has a `fiat_quote` amount. */
  'amount-not-fixed': 'CAPABILITY_UNSUPPORTED',
  'native-token': 'CAPABILITY_UNSUPPORTED',
  /** The request or the invoice has expired. */
  expired: 'INVALID_INPUT',
  /** Issued more than `MAX_REQUEST_CLOCK_SKEW_SECONDS` ahead of the clock. */
  'not-yet-valid': 'INVALID_INPUT',
  /** Not a valid 0zk address, or one for another chain. */
  'address-invalid': 'RECIPIENT_INVALID',
} as const satisfies Record<string, SettlementErrorCode>);

export type RailgunRequestReason = keyof typeof RAILGUN_REQUEST_REASON_CODES;

/**
 * A refused request. A `SettlementError`, so a caller that knows only the provider codes still fails closed.
 * `railgunRequestErrorView` gives the text for the user.
 *
 * @security Messages are fixed text. They never repeat an address, an amount, a digest, a signature or a key.
 */
export class RailgunRequestError extends SettlementError {
  public readonly reason: RailgunRequestReason;

  public constructor(reason: RailgunRequestReason, message: string) {
    super(RAILGUN_REQUEST_REASON_CODES[reason], message);
    this.name = 'RailgunRequestError';
    this.reason = reason;
  }
}

export const isRailgunRequestError = (e: unknown): e is RailgunRequestError => e instanceof RailgunRequestError;

/** @internal */
export function requestFail(reason: RailgunRequestReason, message: string): never {
  throw new RailgunRequestError(reason, message);
}
