/** Error codes thrown by `@ghostpay/pool-sdk`. */
export type PoolSdkErrorCode =
  | 'WRONG_CHAIN'
  | 'ROOT_MISMATCH'
  /** The RPC's head is behind the local mirror (a lagging provider): retry later or use another RPC. Nothing was accepted. */
  | 'RPC_BEHIND'
  | 'ASP_SET_MISMATCH'
  | 'NOTE_SPENT'
  | 'CROWD_TOO_SMALL'
  | 'FEE_TOO_HIGH'
  | 'VECTOR_MISMATCH'
  | 'BAD_RECIPIENT'
  /** SP-EXIT self-submitter is the depositor or a forbidden address (GPZK-10). */
  | 'BAD_SUBMITTER'
  | 'INVALID_INPUT'
  | 'NOTE_NOT_FOUND'
  /** Another deposit with a larger value shares this note's nullifier (GPZK-03): spend that one instead. */
  | 'NOTE_SHADOWED'
  /** Notes continue past the recovery scan limit: the returned index could already be in use (GPZK-04). */
  | 'RECOVERY_INCOMPLETE'
  /** Ragequit of a change note without the explicit re-link acknowledgement (GPZK-13). */
  | 'RELINK_UNACKNOWLEDGED'
  | 'STORE_CORRUPT'
  | 'RELAYER_ERROR';

/**
 * Typed SDK error. Messages never contain secret material (nullifier, secret, seed).
 *
 * @security Callers may log `code` and `message`.
 */
export class PoolSdkError extends Error {
  public readonly code: PoolSdkErrorCode;

  public constructor(code: PoolSdkErrorCode, message: string) {
    super(message);
    this.name = 'PoolSdkError';
    this.code = code;
  }
}

/** Throws a {@link PoolSdkError}. */
export function fail(code: PoolSdkErrorCode, message: string): never {
  throw new PoolSdkError(code, message);
}
