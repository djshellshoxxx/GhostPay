import type { Address } from '@ghostpay/chain-adapters';
import { getAddress, isAddress } from 'viem/utils';
import { UserFacingError, type MessageDescriptor } from './errors';

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface RelayerQuote {
  readonly fee: bigint;
  readonly feeTo: Address;
  readonly expiresAt: number;
  readonly quoteToken: string;
  /** Local clock seconds when the quote was received; lets the signer size its expiry margin to the quote's own lifetime. */
  readonly receivedAt?: number;
}

export interface QuoteRequest {
  readonly chainId: number;
  readonly token: Address;
  readonly owner: Address;
  readonly destination: Address;
  readonly amount: bigint;
}

/**
 * Error classes the GhostPay relayer only ever returns before it broadcasts (apps/relayer README "Sweep checks, in
 * order": every 4xx precedes `send`; a failed send is `send_failed` 503). `nonce_used` (409) is excluded: the order may
 * already be on chain. Field validation errors are `invalid_<field>` (400).
 */
const PRE_BROADCAST_CODES: ReadonlySet<string> = new Set([
  'unexpected_query', 'origin_not_allowed', 'not_found', 'method_not_allowed', 'body_too_large',
  'unsupported_media_type', 'rate_limited_ip', 'rate_limited_global', 'rate_limited_owner', 'owner_failure_limit',
  'loss_budget_exhausted', 'chain_not_supported', 'token_not_supported', 'permit_not_supported', 'permit_value_too_low',
  'fee_to_mismatch', 'quote_expired', 'fee_below_quote', 'fee_above_cap', 'deadline_too_soon', 'deadline_too_far',
  'amount_too_small', 'invalid_order', 'invalid_signature', 'policy_denied', 'insufficient_token_balance',
  'insufficient_allowance', 'permit_expired', 'permit_failed', 'permit_nonce_consumed', 'permit_signature_invalid',
  'permit_unsupported_token', 'expired', 'token_transfer_failed', 'simulation_reverted',
  'gas_limit_too_high', 'fee_below_gas_cost',
]);
export const RELAYER_PRE_BROADCAST_CODES: readonly string[] = [...PRE_BROADCAST_CODES];

/** The relayer, or something in front of it, answered with an HTTP error. */
export class RelayerRefusedError extends UserFacingError {
  public readonly status: number;
  /** Error class from the relayer's `{ "error": { "code" } }` envelope, if the body had one. */
  public readonly code: string | undefined;

  public constructor(message: string | MessageDescriptor, status: number, code?: string) {
    super(message);
    this.name = 'RelayerRefusedError';
    this.status = status;
    this.code = code;
  }

  /**
   * True only for a 4xx carrying the relayer's own envelope with a class it returns before broadcasting. A bare 4xx
   * (CDN, WAF, proxy) or an unknown class is not proof that nothing was sent. This still relies on the relayer's report.
   */
  public get beforeBroadcast(): boolean {
    if (this.status < 400 || this.status >= 500 || this.status === 409 || this.code === undefined) return false;
    return PRE_BROADCAST_CODES.has(this.code) || (this.status === 400 && /^invalid_[a-z_]{1,32}$/.test(this.code));
  }
}

/** Reads the error class from `{ "error": { "code": "..." } }` (relayer envelope) or a legacy `{ "error": "..." }`. */
function errorClass(text: string): string | undefined {
  try {
    const j = JSON.parse(text) as { error?: unknown };
    const e = j.error;
    const code = typeof e === 'string' ? e : typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
    if (typeof code !== 'string') return undefined;
    if (PRE_BROADCAST_CODES.has(code) || code === 'nonce_used' || code === 'send_failed' || code === 'budget_exhausted') return code;
    // Preserve the existing field-validation classification without retaining a remote field name.
    return /^invalid_[a-z_]{1,32}$/.test(code) ? 'invalid_field' : undefined;
  } catch {
    return undefined;
  }
}

const MAX_RESPONSE = 16 * 1024;
const TIMEOUT_MS = 15_000;
/** The public-settings read is optional (it fails soft), so it must never eat the quote's short lifetime. */
const INFO_TIMEOUT_MS = 4_000;

/** Enforce the response budget while receiving bytes, before a remote body can be fully buffered. */
async function readBoundedResponse(res: Response): Promise<string> {
  if (!res.body) {
    // Empty-body Responses and minimal test transports may not expose a stream.
    const text = await res.text();
    if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE) {
      throw new UserFacingError({ key: 'error.relayerClient.theRelayerResponseWasTooLargeAndWasIgnored' });
    }
    return text;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytesRead = 0;
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        return text + decoder.decode();
      }
      bytesRead += value.byteLength;
      if (bytesRead > MAX_RESPONSE) {
        throw new UserFacingError({ key: 'error.relayerClient.theRelayerResponseWasTooLargeAndWasIgnored' });
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    if (!completed) {
      // Cancellation is best-effort; never let an unresponsive remote stream hold up rejection.
      void reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

async function post(base: string, path: string, body: unknown, fetchFn: FetchFn, method: 'POST' | 'GET' = 'POST', timeoutMs: number = TIMEOUT_MS): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(() => {
    ctl.abort();
  }, timeoutMs);
  try {
    const res = await fetchFn(`${base}${path}`, {
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)) } : {}),
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: ctl.signal,
    });
    const text = await readBoundedResponse(res);
    if (!res.ok) {
      // Class only; never echo the body.
      const code = errorClass(text);
      const status = String(res.status);
      throw new RelayerRefusedError(code === undefined
        ? { key: 'error.relayerClient.theRelayerRefusedTheRequest', values: { status } }
        : { key: 'error.relayerClient.theRelayerRefusedTheRequestWithCode', values: { status, code } }, res.status, code);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new UserFacingError({ key: 'error.relayerClient.theRelayerReturnedAnInvalidResponse' });
    }
  } catch (e) {
    if (e instanceof UserFacingError) throw e;
    throw new UserFacingError({ key: 'error.relayerClient.couldNotReachTheRelayer' });
  } finally {
    clearTimeout(timer);
  }
}

function obj(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new UserFacingError({ key: 'error.relayerClient.theRelayerReturnedAnInvalidResponse' });
  return v as Record<string, unknown>;
}

/** POST /v1/quote. The caller must still check the fee against the published cap before signing. */
export async function requestQuote(base: string, q: QuoteRequest, fetchFn: FetchFn = (u, i) => fetch(u, i)): Promise<RelayerQuote> {
  const o = obj(await post(base, '/v1/quote', { chainId: q.chainId, token: q.token, owner: q.owner, destination: q.destination, amount: q.amount.toString() }, fetchFn));
  const fee = o['fee'];
  const feeTo = o['feeTo'];
  const expiresAt = o['expiresAt'];
  const quoteToken = o['quoteToken'];
  if (typeof fee !== 'string' || !/^(?:0|[1-9][0-9]{0,77})$/.test(fee)) throw new UserFacingError({ key: 'error.relayerClient.theRelayerReturnedAnInvalidFee' });
  if (typeof feeTo !== 'string' || !isAddress(feeTo, { strict: false })) throw new UserFacingError({ key: 'error.relayerClient.theRelayerReturnedAnInvalidFeeAddress' });
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw new UserFacingError({ key: 'error.relayerClient.theRelayerReturnedAnInvalidExpiry' });
  if (typeof quoteToken !== 'string' || quoteToken.length === 0 || quoteToken.length > 2048 || !/^[A-Za-z0-9._~+/=-]+$/.test(quoteToken)) {
    throw new UserFacingError({ key: 'error.relayerClient.theRelayerReturnedAnInvalidQuoteToken' });
  }
  return { fee: BigInt(fee), feeTo: getAddress(feeTo), expiresAt, quoteToken };
}

/** `POST /v1/sweep` body, exactly as the relayer's `parseSweepRequest` (apps/relayer/src/validate.ts) reads it. */
export interface SweepSubmission {
  /** Chain the order is signed for; the relayer requires it at the top level and binds the sweep to it. */
  readonly chainId: number;
  readonly sweep: {
    readonly token: Address;
    readonly owner: Address;
    readonly destination: Address;
    readonly feeTo: Address;
    readonly amount: bigint;
    readonly fee: bigint;
    readonly deadline: bigint;
    readonly nonce: bigint;
  };
  readonly sweepSig: string;
  readonly permit?: { readonly value: bigint; readonly deadline: bigint; readonly v: number; readonly r: string; readonly s: string };
  readonly quoteToken: string;
}

/** POST /v1/sweep. Returns the transaction hash the relayer reports (verify it on your own RPC). */
export async function submitSweep(base: string, s: SweepSubmission, fetchFn: FetchFn = (u, i) => fetch(u, i)): Promise<string> {
  const o = obj(await post(base, '/v1/sweep', s, fetchFn));
  const h = o['txHash'];
  if (typeof h !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(h)) throw new UserFacingError({ key: 'error.relayerClient.theRelayerReturnedAnInvalidTransactionHash' });
  return h.toLowerCase();
}

// i18n-use: error.relayerClient.theRelayerResponseWasTooLargeAndWasIgnored error.relayerClient.theRelayerReturnedAnInvalidResponse error.relayerClient.couldNotReachTheRelayer error.relayerClient.theRelayerReturnedAnInvalidFee error.relayerClient.theRelayerReturnedAnInvalidFeeAddress error.relayerClient.theRelayerReturnedAnInvalidExpiry error.relayerClient.theRelayerReturnedAnInvalidQuoteToken error.relayerClient.theRelayerReturnedAnInvalidTransactionHash error.relayerClient.theRelayerRefusedTheRequest error.relayerClient.theRelayerRefusedTheRequestWithCode

/** The order-deadline window a relayer accepts, in seconds from now. */
export interface DeadlineWindow {
  readonly min: number;
  readonly max: number;
}

/**
 * GET /v1/info, reduced to the deadline window (`feePolicy.deadlineWindowSeconds`). A public configuration read that
 * carries no payment data. Anything unreadable or implausible is `undefined`: the caller then keeps its default, and a
 * relayer that still disagrees refuses the order before broadcast.
 */
export async function requestDeadlineWindow(base: string, fetchFn: FetchFn = (u, i) => fetch(u, i)): Promise<DeadlineWindow | undefined> {
  try {
    const feePolicy = obj(obj(await post(base, '/v1/info', undefined, fetchFn, 'GET', INFO_TIMEOUT_MS))['feePolicy']);
    const w = obj(feePolicy['deadlineWindowSeconds']);
    const min = w['min'];
    const max = w['max'];
    if (typeof min !== 'number' || typeof max !== 'number' || !Number.isSafeInteger(min) || !Number.isSafeInteger(max)) return undefined;
    if (min < 1 || max > 86_400 || min >= max) return undefined;
    return { min, max };
  } catch {
    return undefined;
  }
}
