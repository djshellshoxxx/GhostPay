// W4 / B4.3: user copy for RPC failures. A person on a slow, rate limited or filtered network (Tor Browser is the
// motivating case, though nothing here detects it) used to see "Blocked by a safety check" for every transport
// failure. These helpers read the sanitized `failure` facts the RPC client attaches and choose honest wording.
//
// Nothing in this file reads, keeps or renders a URL, a node message, an error message or a code: only a closed set of
// kinds and two small numbers (an HTTP status and a wait) leave it.
import { ChainAdapterError } from '@ghostpay/chain-adapters';
import type { MessageDescriptor } from '../errors';

export type NetworkFailureKind = 'timeout' | 'unreachable' | 'rate-limited' | 'http' | 'unusable' | 'cancelled';

export interface NetworkFailure {
  readonly kind: NetworkFailureKind;
  /** HTTP status for `http` failures, when the client saw one. */
  readonly httpStatus?: number;
  /** Whole seconds the provider asked the caller to wait, when it did. */
  readonly retryAfterSec?: number;
  /** True for a submission that may have reached the node: it must be looked up, never repeated. */
  readonly outcomeUnknown: boolean;
}

const KINDS: Readonly<Record<string, NetworkFailureKind>> = {
  timeout: 'timeout',
  network: 'unreachable',
  'rate-limited': 'rate-limited',
  http: 'http',
  'invalid-response': 'unusable',
  cancelled: 'cancelled',
};
const MAX_WAIT_SEC = 24 * 3600;

/**
 * Reads the transport facts off an RPC client error. `undefined` means "not a transport failure": a JSON-RPC error
 * (the node answered), a chain or URL refusal, or anything that is not a `ChainAdapterError`, so callers keep their
 * existing wording for those.
 */
export function classifyNetworkFailure(error: unknown): NetworkFailure | undefined {
  if (!(error instanceof ChainAdapterError)) return undefined;
  try {
    const info: unknown = error.failure;
    if (typeof info !== 'object' || info === null) return undefined;
    const { kind: rawKind, httpStatus, retryAfterMs, outcomeUnknown } = info as Record<string, unknown>;
    const kind = typeof rawKind === 'string' && Object.hasOwn(KINDS, rawKind) ? KINDS[rawKind] : undefined;
    if (kind === undefined) return undefined;
    const status = typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : undefined;
    const waitSec = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.min(MAX_WAIT_SEC, Math.ceil(retryAfterMs / 1000)) : undefined;
    return {
      kind,
      ...(status === undefined ? {} : { httpStatus: status }),
      ...(waitSec === undefined ? {} : { retryAfterSec: waitSec }),
      outcomeUnknown: outcomeUnknown === true,
    };
  } catch {
    return undefined;
  }
}

/** A full sentence for a failed check or read. A submission that may have gone through never says "try again". */
export function networkFailureMessage(f: NetworkFailure): MessageDescriptor {
  if (f.outcomeUnknown) return { key: 'torNetwork.failure.submissionUnknown' };
  switch (f.kind) {
    case 'timeout': return { key: 'torNetwork.failure.timeout' };
    case 'unreachable': return { key: 'torNetwork.failure.unreachable' };
    case 'cancelled': return { key: 'torNetwork.failure.cancelled' };
    case 'unusable': return { key: 'torNetwork.failure.unusable' };
    case 'http': return f.httpStatus === undefined ? { key: 'torNetwork.failure.unusable' } : { key: 'torNetwork.failure.http', values: { status: f.httpStatus } };
    case 'rate-limited': {
      const wait = f.retryAfterSec;
      if (wait === undefined) return { key: 'torNetwork.failure.rateLimited' };
      return wait >= 120
        ? { key: 'torNetwork.failure.rateLimitedMinutes', values: { count: Math.ceil(wait / 60) } }
        : { key: 'torNetwork.failure.rateLimitedSeconds', values: { count: wait } };
    }
  }
}

/**
 * A clause for "... could not be verified: {detail}" after a wallet already handed the transaction over, so that the
 * reason is not just "the RPC check failed". `undefined` keeps the caller's existing clause.
 */
export function networkFailureDetail(f: NetworkFailure): MessageDescriptor | undefined {
  switch (f.kind) {
    case 'timeout': return { key: 'torNetwork.detail.timeout' };
    case 'unreachable': return { key: 'torNetwork.detail.unreachable' };
    case 'rate-limited': return { key: 'torNetwork.detail.rateLimited' };
    case 'http': return { key: 'torNetwork.detail.http' };
    case 'unusable': return { key: 'torNetwork.detail.unusable' };
    case 'cancelled': return undefined;
  }
}

/**
 * `wss://` passes URL validation (Settings accepts it) but the only transport this app ships speaks https, so the
 * endpoint can never work. Says so, instead of the generic "unreachable". Never echoes the URL.
 */
export function rpcUrlNotice(raw: string): MessageDescriptor | undefined {
  let protocol: string;
  try { protocol = new URL(raw.trim()).protocol; } catch { return undefined; }
  return protocol === 'wss:' ? { key: 'torNetwork.rpc.wssUnusable' } : undefined;
}

// i18n-use: torNetwork.detail.http torNetwork.detail.rateLimited torNetwork.detail.timeout torNetwork.detail.unreachable torNetwork.detail.unusable torNetwork.failure.cancelled torNetwork.failure.http torNetwork.failure.rateLimited torNetwork.failure.rateLimitedMinutes torNetwork.failure.rateLimitedSeconds torNetwork.failure.submissionUnknown torNetwork.failure.timeout torNetwork.failure.unreachable torNetwork.failure.unusable torNetwork.rpc.wssUnusable
