import { ChainAdapterError, RpcHttpError, type RpcTransport } from '@ghostpay/chain-adapters';
import type { Purpose } from './credentials.js';
import { NetTransportError, requireConfig } from './errors.js';
import type { TorFetchDefaults, TorTransportFactory } from './torFactory.js';

/** Read-only, strictly idempotent EVM JSON-RPC methods safe to retry across fresh Tor circuits. */
export const IDEMPOTENT_RPC_METHODS: ReadonlySet<string> = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getCode',
  'eth_call',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_feeHistory',
  'eth_getBalance',
  'eth_getTransactionCount',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_getLogs',
  'net_version',
]);

/** Options for {@link createResilientTorTransport} and {@link createResilientTorFetch}. */
export interface TorResilienceOptions extends TorFetchDefaults {
  /** Maximum retries AFTER the initial attempt for idempotent requests (0..5, default 2). */
  readonly maxRetries?: number;
  /** Initial backoff delay in ms (1..30_000, default 500). */
  readonly baseDelayMs?: number;
  /** Maximum backoff delay in ms (baseDelayMs..60_000, default 5_000). */
  readonly maxDelayMs?: number;
  /** Monotonic ms clock override (tests). */
  readonly now?: () => number;
  /** Sleep implementation override (tests). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Random [0, 1) source for backoff jitter (tests). */
  readonly jitter?: () => number;
}

function isSingleIdempotentCall(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const method = (entry as { method?: unknown }).method;
  return typeof method === 'string' && IDEMPOTENT_RPC_METHODS.has(method);
}

/**
 * True ONLY when `body` parses as a JSON-RPC request (or non-empty batch) whose every method is on
 * {@link IDEMPOTENT_RPC_METHODS}. Mutating/broadcast methods (`eth_sendRawTransaction`, `eth_sendTransaction`),
 * unknown methods, non-JSON-RPC payloads, and malformed JSON ALWAYS return `false`.
 */
export function isIdempotentJsonRpcBody(body: BodyInit | null | undefined): boolean {
  if (body === undefined || body === null) return false;
  let text: string;
  if (typeof body === 'string') {
    text = body;
  } else if (body instanceof Uint8Array) {
    text = new TextDecoder().decode(body);
  } else if (body instanceof ArrayBuffer) {
    text = new TextDecoder().decode(new Uint8Array(body));
  } else if (ArrayBuffer.isView(body)) {
    text = new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  } else {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  if (Array.isArray(parsed)) {
    return parsed.length > 0 && parsed.every(isSingleIdempotentCall);
  }
  return isSingleIdempotentCall(parsed);
}

/**
 * SOCKS5 CONNECT reply bytes worth retrying on a fresh circuit: general failure, network/host
 * unreachable, connection refused, TTL expired (RFC 1928) and the Tor onion-service replies F0
 * (descriptor not found), F2 (introduction failed), F3 (rendezvous failed) and F7 (introduction timed
 * out) from https://spec.torproject.org/socks-extensions. Everything else (ruleset denial 0x02, command
 * or address type unsupported, F1 invalid descriptor, F4/F5 client authorization, F6 invalid address and
 * any unlisted byte) is permanent for this destination, so retrying only repeats the same CONNECT.
 */
const TRANSIENT_SOCKS_REPLIES: ReadonlySet<number> = new Set([0x01, 0x03, 0x04, 0x05, 0x06, 0xf0, 0xf2, 0xf3, 0xf7]);

/**
 * True ONLY for transient Tor circuit, proxy connection, timeout, or upstream 429/5xx failures.
 * Configuration errors, local-DNS refusals, proxy auth failures, invalid `.onion` URLs, 3xx redirects,
 * blocked self-tests, `AbortError`, permanent or unlisted SOCKS CONNECT replies and HTTP 4xx client
 * errors are NEVER retryable. A `SOCKS_REPLY` without a reply byte (handshake violation) stays retryable.
 */
export function isTorRetryableError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return false;
  if (err instanceof NetTransportError) {
    if (err.code === 'SOCKS_REPLY' && err.socksReply !== undefined) return TRANSIENT_SOCKS_REPLIES.has(err.socksReply);
    return err.code === 'PROXY_CONNECT' || err.code === 'SOCKS_REPLY';
  }
  if (err instanceof RpcHttpError) {
    return err.status === 429 || (err.status >= 500 && err.status <= 599);
  }
  if (err instanceof ChainAdapterError) {
    return err.code === 'RPC_FAILURE';
  }
  return false;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(new DOMException('request aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('request aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultJitter(): number {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return (buf[0] as number) / 0x1_0000_0000;
}

function parsePolicy(opts: TorResilienceOptions) {
  const maxRetries = opts.maxRetries ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 500;
  const maxDelayMs = opts.maxDelayMs ?? Math.max(5_000, baseDelayMs);
  requireConfig(Number.isInteger(maxRetries) && maxRetries >= 0 && maxRetries <= 5, 'maxRetries must be 0..5');
  requireConfig(Number.isInteger(baseDelayMs) && baseDelayMs >= 1 && baseDelayMs <= 30_000, 'baseDelayMs must be 1..30000');
  requireConfig(Number.isInteger(maxDelayMs) && maxDelayMs >= baseDelayMs && maxDelayMs <= 60_000, 'maxDelayMs must be >= baseDelayMs and <= 60000');
  return {
    maxRetries,
    baseDelayMs,
    maxDelayMs,
    now: opts.now ?? Date.now,
    sleep: opts.sleep ?? defaultSleep,
    jitter: opts.jitter ?? defaultJitter,
  };
}

function backoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number, jitter: () => number): number {
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const r = Math.min(1, Math.max(0, jitter()));
  return Math.max(1, Math.round(cap * (0.5 + 0.5 * r)));
}

/**
 * Wraps `factory.rpcTransport(purpose)` with Tor-aware backoff and automatic circuit rotation on retry.
 *
 * @security ONLY retries requests verified as read-only by {@link isIdempotentJsonRpcBody}. Mutating or
 * broadcast RPCs (e.g. `eth_sendRawTransaction`) execute strictly ONCE so a transient Tor circuit drop
 * can never trigger duplicate broadcasts.
 */
export function createResilientTorTransport(
  factory: TorTransportFactory,
  purpose: Purpose,
  opts: TorResilienceOptions = {},
): RpcTransport {
  const policy = parsePolicy(opts);
  const inner = factory.rpcTransport(purpose);
  return {
    async send(url, body, init) {
      const idempotent = isIdempotentJsonRpcBody(body);
      const maxAttempts = idempotent ? 1 + policy.maxRetries : 1;
      const started = policy.now();
      let lastErr: unknown;
      const signal = init.signal;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted === true) throw new DOMException('request aborted', 'AbortError');
        const elapsed = Math.max(0, policy.now() - started);
        const remaining = init.timeoutMs - elapsed;
        if (remaining <= 0) break;
        if (attempt > 0) factory.rotateCircuit(purpose);
        try {
          return await inner.send(url, body, {
            timeoutMs: remaining,
            maxBytes: init.maxBytes,
            ...(signal === undefined ? {} : { signal }),
          });
        } catch (err) {
          lastErr = err;
          if (attempt + 1 >= maxAttempts || !isTorRetryableError(err)) throw err;
          const delay = backoffMs(attempt, policy.baseDelayMs, policy.maxDelayMs, policy.jitter);
          const leftAfter = init.timeoutMs - Math.max(0, policy.now() - started);
          if (leftAfter <= delay) throw err;
          await policy.sleep(delay, signal);
        }
      }
      throw lastErr instanceof Error ? lastErr : new ChainAdapterError('RPC_FAILURE', 'transport timeout');
    },
  };
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

/**
 * Wraps `factory.fetch(purpose)` with Tor-aware backoff and automatic circuit rotation on retry.
 *
 * @security ONLY retries `GET` requests or `POST` requests whose body passes {@link isIdempotentJsonRpcBody}.
 * Non-idempotent POSTs (e.g. `eth_sendRawTransaction`, sweep submissions, webhooks) execute strictly ONCE.
 * HTTP 3xx redirects, `AbortError`, and policy/config errors are never retried.
 */
export function createResilientTorFetch(
  factory: TorTransportFactory,
  purpose: Purpose,
  opts: TorResilienceOptions = {},
): typeof fetch {
  const policy = parsePolicy(opts);
  const timeoutMs = opts.timeoutMs ?? factory.config.requestTimeoutMs;
  const inner = factory.fetch(purpose, {
    timeoutMs,
    ...(opts.maxBytes === undefined ? {} : { maxBytes: opts.maxBytes }),
  });
  return async (input, init) => {
    const request = typeof input === 'string' || input instanceof URL ? undefined : input;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const signal = init?.signal === undefined ? request?.signal : init.signal ?? undefined;
    const idempotent =
      method === 'GET' ||
      (method === 'POST' && init?.body !== undefined && isIdempotentJsonRpcBody(init.body));
    const maxAttempts = idempotent ? 1 + policy.maxRetries : 1;
    const started = policy.now();
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted === true) throw new DOMException('request aborted', 'AbortError');
      if (attempt > 0) factory.rotateCircuit(purpose);
      try {
        const res = await inner(input, init);
        if (!isRetryableStatus(res.status) || attempt + 1 >= maxAttempts) return res;
        const delay = backoffMs(attempt, policy.baseDelayMs, policy.maxDelayMs, policy.jitter);
        if (timeoutMs - Math.max(0, policy.now() - started) <= delay) return res;
        await policy.sleep(delay, signal);
      } catch (err) {
        lastErr = err;
        if (attempt + 1 >= maxAttempts || !isTorRetryableError(err)) throw err;
        const delay = backoffMs(attempt, policy.baseDelayMs, policy.maxDelayMs, policy.jitter);
        if (timeoutMs - Math.max(0, policy.now() - started) <= delay) throw err;
        await policy.sleep(delay, signal);
      }
    }
    throw lastErr instanceof Error ? lastErr : new ChainAdapterError('RPC_FAILURE', 'transport timeout');
  };
}
