import { SettlementError, type SettlementErrorCode } from '@ghostpay/settlement-provider';

/**
 * Closed set of RAILGUN adapter reasons. Each maps to one {@link SettlementErrorCode} so that every refusal is a
 * `SettlementError` (the settlement-provider contract and its conformance suite require that); `reason` keeps the
 * precise cause. README "Error codes" documents every entry. R1 (W3-D7): unavailable dependencies map to
 * `DEPENDENCY_UNAVAILABLE`; the unused `DEPLOYMENT_NOT_APPROVED` was removed (activation is settlement-provider's).
 */
export const RAILGUN_ERROR_MAP = Object.freeze({
  PORT_OUTPUT_INVALID: 'INVALID_INPUT',
  ADDRESS_INVALID: 'INVALID_INPUT',
  DEPLOYMENT_INVALID: 'INVALID_INPUT',
  CALLDATA_INVALID: 'INVALID_INPUT',
  TARGET_MISMATCH: 'INVALID_INPUT',
  VKEY_MISMATCH: 'INVALID_INPUT',
  ARTIFACT_MISMATCH: 'INVALID_INPUT',
  PROOF_INVALID: 'INVALID_INPUT',
  COMMITMENT_MISMATCH: 'INVALID_INPUT',
  RECIPIENT_MISMATCH: 'INVALID_INPUT',
  ROOT_UNKNOWN: 'INVALID_INPUT',
  RECEIPT_INVALID: 'INVALID_INPUT',
  GAS_BELOW_ESTIMATE: 'INVALID_INPUT',
  RECIPIENT_INVALID: 'RECIPIENT_INVALID',
  TOKEN_DECIMALS_MISMATCH: 'ASSET_INVALID',
  AMOUNT_MISMATCH: 'FEE_CONSERVATION',
  QUOTE_CHANGED: 'QUOTE_CHANGED',
  UNSUPPORTED_SHAPE: 'CAPABILITY_UNSUPPORTED',
  UNSUPPORTED_ASSET_TYPE: 'CAPABILITY_UNSUPPORTED',
  DEPLOYMENT_NOT_PINNED: 'PROVIDER_CHAIN_UNSUPPORTED',
  CHAIN_MISMATCH: 'CHAIN_NOT_ALLOWED',
  CODE_HASH_MISMATCH: 'ACTIVATION_REFUSED',
  IMPLEMENTATION_CHANGED: 'ACTIVATION_REFUSED',
  FEE_ABOVE_PIN: 'ACTIVATION_REFUSED',
  ENGINE_MISMATCH: 'ACTIVATION_REFUSED',
  CONTRACT_PAUSED: 'CAPABILITY_BLOCKED',
  TOKEN_BLOCKED: 'CAPABILITY_BLOCKED',
  ABORTED: 'CAPABILITY_BLOCKED',
  RPC_UNAVAILABLE: 'DEPENDENCY_UNAVAILABLE',
  WALLET_UNAVAILABLE: 'DEPENDENCY_UNAVAILABLE',
  SYNC_FAILED: 'DEPENDENCY_UNAVAILABLE',
  BROADCASTER_UNAVAILABLE: 'DEPENDENCY_UNAVAILABLE',
  PROOF_GENERATION_FAILED: 'DEPENDENCY_UNAVAILABLE',
  PORT_TIMEOUT: 'DEPENDENCY_UNAVAILABLE',
  REPEAT_PAYMENT: 'DUPLICATE_AUTHORIZATION',
  NULLIFIER_SPENT: 'RECONCILIATION_REQUIRED',
  RETRY_NOT_EXCLUSIVE: 'RECONCILIATION_REQUIRED',
  INSUFFICIENT_BALANCE: 'AMOUNT_OUT_OF_BOUNDS',
  BROADCASTER_FEE_TOO_HIGH: 'AMOUNT_OUT_OF_BOUNDS',
  QUOTE_EXPIRED: 'QUOTE_EXPIRED',
  POSEIDON_VECTOR_MISMATCH: 'RUNTIME_UNSUPPORTED',
  VERIFIER_KAT_FAILED: 'RUNTIME_UNSUPPORTED',
} as const satisfies Record<string, SettlementErrorCode>);

export type RailgunErrorReason = keyof typeof RAILGUN_ERROR_MAP;
export const RAILGUN_ERROR_REASONS = Object.freeze(Object.keys(RAILGUN_ERROR_MAP) as RailgunErrorReason[]);

/**
 * A {@link SettlementError} with the RAILGUN-specific `reason`.
 *
 * @security Messages are fixed text or public data (chain ids, shapes, counts). Never amounts, addresses, notes,
 *   nullifiers, proofs or keys.
 */
export class RailgunSettlementError extends SettlementError {
  public readonly reason: RailgunErrorReason;

  public constructor(reason: RailgunErrorReason, message: string) {
    super(RAILGUN_ERROR_MAP[reason] ?? 'INVALID_INPUT', message);
    this.name = 'RailgunSettlementError';
    this.reason = Object.hasOwn(RAILGUN_ERROR_MAP, reason) ? reason : 'PORT_OUTPUT_INVALID';
  }
}

/** Throws a {@link RailgunSettlementError}. */
export function rgFail(reason: RailgunErrorReason, message: string): never {
  throw new RailgunSettlementError(reason, message);
}

/** @returns Whether `e` is a {@link RailgunSettlementError} (instance check, not duck typing). */
export function isRailgunError(e: unknown): e is RailgunSettlementError {
  return e instanceof RailgunSettlementError;
}
