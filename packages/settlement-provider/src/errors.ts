/**
 * Closed set of error codes. Every code is documented in README.md ("Error codes"). Adding a code is a minor
 * interface change; removing or renaming one is a breaking change.
 */
export const SETTLEMENT_ERROR_CODES = Object.freeze([
  'INVALID_INPUT',
  'CHAIN_NOT_ALLOWED',
  'MAINNET_REFUSED',
  'PROVIDER_CHAIN_UNSUPPORTED',
  'ASSET_INVALID',
  'ASSET_UNKNOWN',
  'ASSET_CHAIN_MISMATCH',
  'ASSET_NOT_APPROVED',
  'AMOUNT_INVALID',
  'AMOUNT_OUT_OF_BOUNDS',
  'FEE_DISCLOSURE_INCOMPLETE',
  'FEE_CONSERVATION',
  'QUOTE_EXPIRED',
  'ELIGIBILITY_NOT_MET',
  'CAPABILITY_UNSUPPORTED',
  'CAPABILITY_BLOCKED',
  'CONSENT_REQUIRED',
  'ILLEGAL_TRANSITION',
  'RECONCILIATION_REQUIRED',
  'DUPLICATE_AUTHORIZATION',
  'JOURNAL_CONFLICT',
  'JOURNAL_UNAVAILABLE',
  'RECOVERY_SAFEGUARD_UNMET',
  'RUNTIME_UNSUPPORTED',
  'PROVIDER_DISABLED',
  'ACTIVATION_REFUSED',
  'QUOTE_CHANGED',
  'DEPENDENCY_UNAVAILABLE',
  'RECIPIENT_INVALID',
] as const);

export type SettlementErrorCode = (typeof SETTLEMENT_ERROR_CODES)[number];

const KNOWN: ReadonlySet<string> = new Set(SETTLEMENT_ERROR_CODES);

/**
 * Error with a stable {@link SettlementErrorCode}.
 *
 * @security Messages are fixed text or public data only (chain ids, capability names, state names). Never put
 *   amounts tied to a person, addresses of a user, keys, notes or proofs into a message.
 */
export class SettlementError extends Error {
  public readonly code: SettlementErrorCode;

  /**
   * @param code Stable code; an unknown code is replaced by `INVALID_INPUT` (fail closed, enum stays closed).
   * @param message Text without secrets.
   */
  public constructor(code: SettlementErrorCode, message: string) {
    super(message);
    this.name = 'SettlementError';
    this.code = KNOWN.has(code) ? code : 'INVALID_INPUT';
  }
}

/** Throws a {@link SettlementError}. */
export function fail(code: SettlementErrorCode, message: string): never {
  throw new SettlementError(code, message);
}

/** @returns Whether `e` is a {@link SettlementError} instance (not a look-alike object). */
export function isSettlementError(e: unknown): e is SettlementError {
  return e instanceof SettlementError;
}
