import { isAddress, isHex, numberToHex, type Address, type Hex } from 'viem';
import { ensure } from '../errors.js';

/**
 * EIP-5792 (Final) `wallet_sendCalls` request version emitted here. Shapes follow the EIP text and
 * match what viem 2.57.13 `sendCalls` sends for the same input (differential test).
 */
export const EIP5792_VERSION = '2.0.0';
/** At most eight explicitly enumerated calls per batch (P09 proposed limit). */
export const MAX_CALLS = 8;
/** At most 128 KiB of call data per batch (P09 proposed limit). */
export const MAX_CALLDATA_BYTES = 128 * 1024;
/** Longest batch identifier EIP-5792 allows (4096 bytes as `0x` hex). */
export const MAX_BATCH_ID_LENGTH = 8194;
const UINT256_MAX = 2n ** 256n - 1n;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX_KEY_RE = /^0x[0-9a-fA-F]{1,64}$/;
const BATCH_ID_RE = /^[\x21-\x7e]+$/;

/** One call exactly as the user reviewed it. Sponsorship never changes, adds or removes calls. */
export interface ReviewedCall {
  readonly to: Address;
  readonly data: Hex;
  readonly value: bigint;
}

/** ERC-7677 `paymasterService` capability parameters for `wallet_sendCalls`. */
export interface PaymasterServiceParams {
  readonly url: string;
  readonly context: Readonly<Record<string, unknown>>;
}

/** One EIP-5792 call: `to` and `data` are the reviewed strings unchanged; `value` is omitted when zero (as viem does). */
export interface WalletCall {
  readonly to: Address;
  readonly data: Hex;
  readonly value?: Hex;
}

/** EIP-5792 `wallet_sendCalls` parameter object. */
export interface SendCallsRequest {
  readonly version: typeof EIP5792_VERSION;
  readonly id: string;
  readonly from: Address;
  readonly chainId: Hex;
  readonly atomicRequired: boolean;
  readonly calls: readonly WalletCall[];
  /**
   * Present only when sponsorship is requested. `paymasterService` is deliberately NOT marked
   * `optional`: a wallet without support must reject (5700) instead of silently charging gas.
   */
  readonly capabilities?: { readonly paymasterService: PaymasterServiceParams };
}

/**
 * Checks the reviewed calls (1..{@link MAX_CALLS}, checksummed or lowercase addresses, even-length
 * hex data, uint256 values, at most {@link MAX_CALLDATA_BYTES} of data).
 *
 * @param calls Reviewed calls.
 * @throws PayerSponsorError `INVALID_ARGUMENT` on any violation.
 */
export function assertReviewedCalls(calls: readonly ReviewedCall[]): void {
  const list: unknown = calls;
  ensure(Array.isArray(list) && list.length >= 1 && list.length <= MAX_CALLS, 'between 1 and 8 calls required');
  let bytes = 0;
  for (const c of calls) {
    ensure(typeof c === 'object' && c !== null, 'call must be an object');
    ensure(typeof c.to === 'string' && isAddress(c.to), 'call.to must be an address');
    ensure(typeof c.data === 'string' && isHex(c.data, { strict: true }) && c.data.length % 2 === 0, 'call.data must be even-length hex');
    ensure(typeof c.value === 'bigint' && c.value >= 0n && c.value <= UINT256_MAX, 'call.value must be a uint256');
    bytes += (c.data.length - 2) / 2;
  }
  ensure(bytes <= MAX_CALLDATA_BYTES, 'call data too large');
}

/**
 * Builds the exact `wallet_sendCalls` parameter object. With and without `paymaster` the result
 * differs only in `capabilities`; `calls` are the reviewed `to`/`data` strings unchanged.
 *
 * @param args Chain, sender, reviewed calls, batch id and the optional paymaster capability.
 * @returns A deep-frozen request.
 * @throws PayerSponsorError `INVALID_ARGUMENT` for malformed input.
 */
export function buildSendCallsRequest(args: {
  readonly chainId: number;
  readonly from: Address;
  readonly calls: readonly ReviewedCall[];
  readonly id: string;
  readonly paymaster?: PaymasterServiceParams | undefined;
}): SendCallsRequest {
  ensure(Number.isSafeInteger(args.chainId) && args.chainId > 0, 'chainId must be a positive integer');
  ensure(typeof args.from === 'string' && isAddress(args.from), 'from must be an address');
  ensure(isBatchId(args.id), 'batch id malformed');
  assertReviewedCalls(args.calls);
  const calls = args.calls.map((c): WalletCall =>
    Object.freeze(c.value === 0n ? { to: c.to, data: c.data } : { to: c.to, data: c.data, value: numberToHex(c.value) }),
  );
  const base = {
    version: EIP5792_VERSION,
    id: args.id,
    from: args.from,
    chainId: numberToHex(args.chainId),
    atomicRequired: calls.length > 1,
    calls: Object.freeze(calls),
  } as const;
  if (args.paymaster === undefined) return Object.freeze(base);
  return Object.freeze({
    ...base,
    capabilities: Object.freeze({
      paymasterService: Object.freeze({ url: args.paymaster.url, context: args.paymaster.context }),
    }),
  });
}

/** Atomic execution support a wallet reports for one chain (`absent` when it says nothing). */
export type AtomicStatus = 'supported' | 'ready' | 'unsupported' | 'absent';

/** What sponsorship needs to know from `wallet_getCapabilities` for one chain. */
export interface ChainSponsorshipCapabilities {
  readonly paymasterService: boolean;
  readonly atomic: AtomicStatus;
}

/**
 * Reads the capabilities of one chain from a `wallet_getCapabilities` result. Chain keys are hex
 * chain ids; `0x0` holds capabilities for all chains and a per-chain entry overrides it. Anything
 * malformed or ambiguous (two keys for the same chain) counts as unsupported.
 *
 * @param raw Untrusted wallet response.
 * @param chainId Chain of the payment.
 * @returns Paymaster and atomic support.
 */
export function parseChainCapabilities(raw: unknown, chainId: number): ChainSponsorshipCapabilities {
  const none: ChainSponsorshipCapabilities = { paymasterService: false, atomic: 'absent' };
  if (!isRecord(raw)) return none;
  let global: Record<string, unknown> | undefined;
  let chain: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (!HEX_KEY_RE.test(key) || !isRecord(value)) continue;
    const id = BigInt(key);
    if (id === 0n) {
      if (global !== undefined) return none;
      global = value;
    } else if (id === BigInt(chainId)) {
      if (chain !== undefined) return none;
      chain = value;
    }
  }
  const pick = (name: string): unknown => (chain !== undefined && name in chain ? chain[name] : global?.[name]);
  const pm = pick('paymasterService');
  const atomic = pick('atomic');
  const status = isRecord(atomic) ? atomic['status'] : undefined;
  return {
    paymasterService: isRecord(pm) && pm['supported'] === true,
    atomic: status === 'supported' || status === 'ready' || status === 'unsupported' ? status : 'absent',
  };
}

/** Why a wallet refused before sending anything (EIP-1193 / EIP-1474 / EIP-5792 error codes). */
export type NotSentReason =
  | 'USER_REJECTED'
  | 'UNAUTHORIZED'
  | 'NO_EIP5792'
  | 'INVALID_PARAMS'
  | 'PAYMASTER_UNSUPPORTED'
  | 'CHAIN_UNSUPPORTED'
  | 'BUNDLE_TOO_LARGE'
  | 'UPGRADE_REJECTED'
  | 'ATOMIC_UNSUPPORTED';

/**
 * Error codes after which the EIP-5792 text guarantees that no call was sent. Every other failure
 * (including 5720 duplicate id, -32603, timeouts, disconnects and errors without a code) leaves the
 * outcome unknown.
 */
const NOT_SENT_CODES: ReadonlyMap<number, NotSentReason> = new Map([
  [4001, 'USER_REJECTED'],
  [4100, 'UNAUTHORIZED'],
  [4200, 'NO_EIP5792'],
  [-32601, 'NO_EIP5792'],
  [-32004, 'NO_EIP5792'],
  [-32602, 'INVALID_PARAMS'],
  [5700, 'PAYMASTER_UNSUPPORTED'],
  [5710, 'CHAIN_UNSUPPORTED'],
  [5740, 'BUNDLE_TOO_LARGE'],
  [5750, 'UPGRADE_REJECTED'],
  [5760, 'ATOMIC_UNSUPPORTED'],
]);

/** EIP-5792 5730: the wallet does not know this batch id (it was never submitted). */
export const UNKNOWN_BUNDLE_ID_CODE = 5730;

/**
 * Reads the numeric `code` of a provider error without trusting the object (hostile getters).
 *
 * @param e Thrown value.
 * @returns The integer code, if any.
 */
export function providerErrorCode(e: unknown): number | undefined {
  try {
    const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
    return typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Classifies a `wallet_sendCalls` failure.
 *
 * @param e Thrown value.
 * @returns The not-sent reason, or undefined when the wallet may have sent the batch.
 */
export function notSentReason(e: unknown): NotSentReason | undefined {
  const code = providerErrorCode(e);
  return code === undefined ? undefined : NOT_SENT_CODES.get(code);
}

/**
 * Reads the batch id from a `wallet_sendCalls` result (`{ id }`, or a bare string from older wallets).
 *
 * @param raw Untrusted wallet response.
 * @returns The id, or undefined when malformed.
 */
export function parseSendCallsResult(raw: unknown): string | undefined {
  const id = typeof raw === 'string' ? raw : isRecord(raw) ? raw['id'] : undefined;
  return isBatchId(id) ? id : undefined;
}

/** Wallet-reported batch state. Never proof of payment: callers verify receipts on their own RPC. */
export type WalletBatchState = 'pending' | 'confirmed' | 'not-included' | 'reverted' | 'partially-reverted' | 'unknown';

/** Parsed `wallet_getCallsStatus` result. */
export interface WalletBatchStatus {
  readonly state: WalletBatchState;
  /** Transaction hashes from the wallet's receipts, for independent verification. */
  readonly transactionHashes: readonly Hex[];
}

const STATUS_CODES: ReadonlyMap<number, WalletBatchState> = new Map([
  [200, 'confirmed'],
  [400, 'not-included'],
  [500, 'reverted'],
  [600, 'partially-reverted'],
]);

/**
 * Parses a `wallet_getCallsStatus` result. Codes 100..199 are pending; 200, 400, 500 and 600 map as
 * in EIP-5792; any other code, a different chain id or a malformed receipt yields `unknown`.
 *
 * @param raw Untrusted wallet response.
 * @param chainId Chain the batch was sent on.
 * @returns State and receipt transaction hashes.
 */
export function parseCallsStatus(raw: unknown, chainId: number): WalletBatchStatus {
  const unknown: WalletBatchStatus = { state: 'unknown', transactionHashes: [] };
  if (!isRecord(raw)) return unknown;
  const reportedChain = raw['chainId'];
  if (reportedChain !== undefined && (typeof reportedChain !== 'string' || !HEX_KEY_RE.test(reportedChain) || BigInt(reportedChain) !== BigInt(chainId))) {
    return unknown;
  }
  const code = raw['status'];
  if (typeof code !== 'number' || !Number.isSafeInteger(code)) return unknown;
  const state = code >= 100 && code < 200 ? 'pending' : STATUS_CODES.get(code);
  if (state === undefined) return unknown;
  const receipts = raw['receipts'];
  if (receipts === undefined) return { state, transactionHashes: [] };
  if (!Array.isArray(receipts)) return unknown;
  const hashes: Hex[] = [];
  for (const r of receipts as unknown[]) {
    const hash = isRecord(r) ? r['transactionHash'] : undefined;
    if (typeof hash !== 'string' || !TX_HASH_RE.test(hash)) return unknown;
    hashes.push(hash as Hex);
  }
  return { state, transactionHashes: hashes };
}

function isBatchId(id: unknown): id is string {
  return typeof id === 'string' && id.length >= 1 && id.length <= MAX_BATCH_ID_LENGTH && BATCH_ID_RE.test(id);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

