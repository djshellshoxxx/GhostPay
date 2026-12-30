/** Stable error codes thrown by `@ghostpay/external-pools` and its adapter packages. */
export type ExternalPoolErrorCode =
  | 'CHAIN_NOT_ALLOWED'
  | 'MANIFEST_INVALID'
  | 'MANIFEST_MISMATCH'
  | 'CODE_HASH_MISMATCH'
  | 'POOL_NOT_ACTIVE'
  | 'ROUTE_REQUIRED'
  | 'ROUTE_UNKNOWN'
  | 'ROUTE_NOT_AVAILABLE'
  | 'ACCOUNTING_MISMATCH'
  | 'KEY_REQUIRED_FOR_NOTE'
  | 'SCOPE_INCOMPLETE'
  | 'VAULT_LOCKED'
  | 'VAULT_CORRUPT'
  | 'VAULT_BAD_PASSPHRASE'
  | 'NOTE_NOT_FOUND'
  | 'NOTE_STATE'
  | 'INVALID_INPUT'
  | 'DEPOSITOR_MISMATCH'
  | 'ARTIFACT_HASH_MISMATCH'
  | 'RELAYER_SCHEMA_DRIFT'
  | 'RELAYER_REJECTED'
  | 'RELAYER_NOT_ALLOWED'
  | 'FEE_TOO_HIGH'
  | 'PROOF_INVALID'
  | 'PRECOMMITMENT_EXHAUSTED'
  | 'RECEIPT_INVALID'
  | 'ASP_UNAVAILABLE'
  | 'STATE_UNAVAILABLE'
  | 'SDK_OUTPUT_REJECTED'
  | 'ACK_REQUIRED'
  | 'NOT_SUPPORTED';

/**
 * Error with a stable {@link ExternalPoolErrorCode}.
 *
 * @security Messages are fixed text or contain only public data (chain ids, addresses, hashes).
 *   Callers MUST NOT put secret material into `message` or `detail` (EP-VAULT-1).
 */
export class ExternalPoolError extends Error {
  /** Machine-readable code. */
  public readonly code: ExternalPoolErrorCode;

  /**
   * @param code Stable code.
   * @param message Human-readable text without secrets.
   */
  public constructor(code: ExternalPoolErrorCode, message: string) {
    super(message);
    this.name = 'ExternalPoolError';
    this.code = code;
  }
}

/**
 * Throws an {@link ExternalPoolError}.
 *
 * @param code Stable code.
 * @param message Text without secrets.
 */
export function fail(code: ExternalPoolErrorCode, message: string): never {
  throw new ExternalPoolError(code, message);
}

/** Reads a field of a foreign object. A getter or a proxy that throws gives `undefined`. */
export function safeReadProp(obj: unknown, key: string): unknown {
  try {
    if (typeof obj !== 'object' || obj === null) return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** An error and up to four nested causes. */
export function causeChain(error: unknown): object[] {
  const chain: object[] = [];
  for (let e = error; chain.length < 5 && typeof e === 'object' && e !== null; e = safeReadProp(e, 'cause')) chain.push(e);
  return chain;
}

/** EIP-1193 `4001` and its ethers name: the user refused in the wallet, so nothing was signed or sent. */
const REFUSAL_CODES: readonly unknown[] = [4001, '4001', 'ACTION_REJECTED'];

/** True when the error or one of its causes has the code of a refusal in the wallet. Texts do not count. */
export function isUserRefusal(error: unknown): boolean {
  return causeChain(error).some((e) => REFUSAL_CODES.includes(safeReadProp(e, 'code')));
}
