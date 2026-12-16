/** Machine-readable failure codes for @ghostpay/chain-adapters. */
export type AdapterErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_MANIFEST'
  | 'DEPLOYMENT_UNVERIFIED'
  | 'PAYMENT_UNVERIFIED'
  | 'CHAIN_DISABLED'
  | 'CHAIN_MISMATCH'
  | 'PREVIEW_MISMATCH'
  | 'UNSUPPORTED_TOKEN'
  | 'FEE_REJECTED'
  | 'RPC_URL_REJECTED'
  | 'RPC_FAILURE'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_LOG'
  | 'QUOTE_FAILED'
  | 'SIGNING_FAILED';

/**
 * What kind of transport-level failure ended an RPC request. Sanitized: it never carries a URL, a body, a header or
 * node text, so it is safe to map to user copy.
 *
 * - `timeout`: the client's own deadline passed with no complete answer.
 * - `network`: the request could not be made or was cut off (DNS, refused or reset connection, proxy, TLS or CORS
 *   failures are indistinguishable to a browser and are reported together).
 * - `cancelled`: the caller aborted it.
 * - `rate-limited`: HTTP 429 or a JSON-RPC rate-limit error (-32005, -32097).
 * - `http`: another non-2xx status.
 * - `rpc-error`: the node answered with a JSON-RPC error object (it was reachable).
 * - `invalid-response`: something answered, but not with a usable JSON-RPC response (not JSON, wrong id or shape, too big).
 */
export type RpcFailureKind = 'timeout' | 'network' | 'cancelled' | 'rate-limited' | 'http' | 'rpc-error' | 'invalid-response';

/** Extra, sanitized facts about a failed RPC request. See {@link RpcFailureKind}. */
export interface RpcFailureInfo {
  readonly kind: RpcFailureKind;
  /** HTTP status for `rate-limited` and `http` failures. */
  readonly httpStatus?: number;
  /** Milliseconds the server asked the client to wait (`Retry-After`), when it did. */
  readonly retryAfterMs?: number;
  /** How many times the request was sent before giving up (1 = no retry). */
  readonly attempts: number;
  /**
   * True when the request was a transaction submission that may or may not have reached the node. The caller must
   * look the transaction up by its hash or nonce before deciding anything; the client never resends it.
   */
  readonly outcomeUnknown: boolean;
}

/**
 * Error thrown by every function in this package. Messages are short, fixed-form
 * descriptions of the failure site; they never embed secrets, RPC URLs with
 * credentials or raw chain payloads.
 */
export class ChainAdapterError extends Error {
  /** Machine-readable failure code. */
  public readonly code: AdapterErrorCode;
  /**
   * True only when a JSON-RPC node answered that execution failed: it reverted, ran out of gas or hit an invalid opcode
   * (see `createClient`). A sanitized boolean: the node's message and revert data are never kept, so a dry run can
   * refuse a failing call without echoing node text.
   */
  public readonly reverted: boolean;

  /** True only for a positively identified plain EVM revert, excluding gas/opcode failures and unknown halts. */
  public readonly executionReverted: boolean;

  /** Present on RPC transport failures only: sanitized facts for user-facing copy (see {@link RpcFailureInfo}). */
  public readonly failure: RpcFailureInfo | undefined;

  public constructor(
    code: AdapterErrorCode,
    detail: string,
    options: { readonly reverted?: boolean; readonly executionReverted?: boolean; readonly failure?: RpcFailureInfo } = {},
  ) {
    super(`${code}: ${detail}`);
    this.name = 'ChainAdapterError';
    this.code = code;
    this.reverted = options.reverted === true;
    this.executionReverted = this.reverted && options.executionReverted === true;
    this.failure = options.failure;
  }
}

/** @internal */
export function fail(code: AdapterErrorCode, detail: string): never {
  throw new ChainAdapterError(code, detail);
}
