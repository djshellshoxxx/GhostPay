import { SettlementError, type SettlementErrorCode } from '@ghostpay/settlement-provider';

/**
 * Closed set of RAILGUN adapter reasons. Each maps to one {@link SettlementErrorCode} so that every refusal is a
 * `SettlementError` (the settlement-provider contract and its conformance suite require that); `reason` keeps the
 * precise cause. README "Error codes" documents every entry.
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
  AMOUNT_MISMATCH: 'FEE_CONSERVATION',
  UNSUPPORTED_SHAPE: 'CAPABILITY_UNSUPPORTED',
  UNSUPPORTED_ASSET_TYPE: 'CAPABILITY_UNSUPPORTED',
  DEPLOYMENT_NOT_PINNED: 'PROVIDER_CHAIN_UNSUPPORTED',
  CHAIN_MISMATCH: 'CHAIN_NOT_ALLOWED',
  DEPLOYMENT_NOT_APPROVED: 'ACTIVATION_REFUSED',
  CODE_HASH_MISMATCH: 'ACTIVATION_REFUSED',
  IMPLEMENTATION_CHANGED: 'ACTIVATION_REFUSED',
  FEE_ABOVE_PIN: 'ACTIVATION_REFUSED',
  CONTRACT_PAUSED: 'CAPABILITY_BLOCKED',
  RPC_UNAVAILABLE: 'CAPABILITY_BLOCKED',
  WALLET_UNAVAILABLE: 'CAPABILITY_BLOCKED',
  SYNC_FAILED: 'CAPABILITY_BLOCKED',
  BROADCASTER_UNAVAILABLE: 'CAPABILITY_BLOCKED',
  PROOF_GENERATION_FAILED: 'CAPABILITY_BLOCKED',
  ABORTED: 'CAPABILITY_BLOCKED',
  NULLIFIER_SPENT: 'RECONCILIATION_REQUIRED',
  INSUFFICIENT_BALANCE: 'AMOUNT_OUT_OF_BOUNDS',
  BROADCASTER_FEE_TOO_HIGH: 'AMOUNT_OUT_OF_BOUNDS',
  QUOTE_EXPIRED: 'QUOTE_EXPIRED',
  ENGINE_MISMATCH: 'ACTIVATION_REFUSED',
  POSEIDON_VECTOR_MISMATCH: 'RUNTIME_UNSUPPORTED',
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
