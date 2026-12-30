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
  /**
   * Hard wall-clock cap for {@link createResilientTorTransport}: an absolute time in the SAME clock as `now`
   * (default `Date.now`). No attempt or backoff sleep may run past it: every attempt's limit is clamped to
   * the time left, no attempt starts once nothing is left, and a backoff that would not leave time for
   * another attempt is skipped (the last error is thrown). Default `Infinity` (no cap): every attempt keeps
   * its own full limit. Rejected by {@link createResilientTorFetch}, which cannot enforce it.
   */
  readonly deadlineAtMs?: number;
  /** Monotonic ms clock override (tests). Also the clock `deadlineAtMs` is measured on. */
  readonly now?: () => number;
  /** Sleep implementation override (tests). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Random [0, 1) source for backoff jitter (tests). */
  readonly jitter?: () => number;
}

const MAX_JSON_DEPTH = 64;

function isHexDigit(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

/**
 * Parses `text` strictly per RFC 8259, rejecting duplicate object keys at any nesting depth without
 * constructing JS objects for parsed keys (preventing prototype pollution). Returns the `method`
 * strings for a single top-level JSON-RPC object or non-empty batch array of objects, or `null` if
 * invalid, deeply nested, containing duplicate keys, or missing a string `method` on any entry.
 */
function parseJsonRpcMethodsStrict(text: string): string[] | null {
  const len = text.length;
  let pos = 0;

  const skipWs = (): void => {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  };

  const parseString = (): string | null => {
    if (text.charCodeAt(pos) !== 0x22) return null; // '"'
    pos++;
    let segStart = pos;
    let parts: string[] | undefined;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        const tail = text.slice(segStart, pos);
        pos++;
        return parts === undefined ? tail : `${parts.join('')}${tail}`;
      }
      if (c < 0x20) return null;
      if (c === 0x5c) {
        // '\\'
        if (parts === undefined) parts = [];
        parts.push(text.slice(segStart, pos));
        pos++;
        if (pos >= len) return null;
        const esc = text.charCodeAt(pos);
        pos++;
        switch (esc) {
          case 0x22:
          case 0x5c:
          case 0x2f:
            parts.push(String.fromCharCode(esc));
            break;
          case 0x62:
            parts.push('\b');
            break;
          case 0x66:
            parts.push('\f');
            break;
          case 0x6e:
            parts.push('\n');
            break;
          case 0x72:
            parts.push('\r');
            break;
          case 0x74:
            parts.push('\t');
            break;
          case 0x75: {
            if (pos + 4 > len) return null;
            if (
              !isHexDigit(text.charCodeAt(pos)) ||
              !isHexDigit(text.charCodeAt(pos + 1)) ||
              !isHexDigit(text.charCodeAt(pos + 2)) ||
              !isHexDigit(text.charCodeAt(pos + 3))
            ) {
              return null;
            }
            parts.push(String.fromCharCode(Number.parseInt(text.slice(pos, pos + 4), 16)));
            pos += 4;
            break;
          }
          default:
            return null;
        }
        segStart = pos;
        continue;
      }
      pos++;
    }
    return null;
  };

  const skipNumber = (): boolean => {
    if (text.charCodeAt(pos) === 0x2d) pos++; // '-'
    if (pos >= len) return false;
    const first = text.charCodeAt(pos);
    if (first === 0x30) {
      pos++;
    } else if (first >= 0x31 && first <= 0x39) {
      pos++;
      while (pos < len) {
        const d = text.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos++;
        else break;
      }
    } else {
      return false;
    }
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      // '.'
      pos++;
      const fracStart = pos;
      while (pos < len) {
        const d = text.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos++;
        else break;
      }
      if (pos === fracStart) return false;
    }
    if (pos < len) {
      const e = text.charCodeAt(pos);
      if (e === 0x65 || e === 0x45) {
        // 'e' | 'E'
        pos++;
        if (pos < len) {
          const s = text.charCodeAt(pos);
          if (s === 0x2b || s === 0x2d) pos++; // '+' | '-'
        }
        const expStart = pos;
        while (pos < len) {
          const d = text.charCodeAt(pos);
          if (d >= 0x30 && d <= 0x39) pos++;
          else break;
        }
        if (pos === expStart) return false;
      }
    }
    return true;
  };

  const skipLiteral = (lit: string): boolean => {
    if (!text.startsWith(lit, pos)) return false;
    pos += lit.length;
    return true;
  };

  const parseValue = (depth: number): boolean => {
    if (pos >= len) return false;
    const c = text.charCodeAt(pos);
    if (c === 0x7b) return parseObject(depth + 1, false) !== null; // '{'
    if (c === 0x5b) return parseArray(depth + 1); // '['
    if (c === 0x22) return parseString() !== null; // '"'
    if (c === 0x74) return skipLiteral('true'); // 't'
    if (c === 0x66) return skipLiteral('false'); // 'f'
    if (c === 0x6e) return skipLiteral('null'); // 'n'
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return skipNumber();
    return false;
  };

  const parseArray = (depth: number): boolean => {
    if (depth > MAX_JSON_DEPTH) return false;
    pos++; // '['
    skipWs();
    if (pos < len && text.charCodeAt(pos) === 0x5d) {
      pos++;
      return true;
    }
    for (;;) {
      skipWs();
      if (!parseValue(depth)) return false;
      skipWs();
      if (pos >= len) return false;
      const sep = text.charCodeAt(pos);
      if (sep === 0x5d) {
        pos++;
        return true;
      }
      if (sep !== 0x2c) return false; // ','
      pos++;
    }
  };

  const parseObject = (depth: number, captureMethod: boolean): { method: string | undefined } | null => {
    if (depth > MAX_JSON_DEPTH || text.charCodeAt(pos) !== 0x7b) return null; // '{'
    pos++;
    skipWs();
    const seen = new Set<string>();
    let method: string | undefined;
    if (pos < len && text.charCodeAt(pos) === 0x7d) {
      pos++;
      return { method };
    }
    for (;;) {
      skipWs();
      const key = parseString();
      if (key === null || seen.has(key)) return null;
      seen.add(key);
      skipWs();
      if (pos >= len || text.charCodeAt(pos) !== 0x3a) return null; // ':'
      pos++;
      skipWs();
      if (captureMethod && key === 'method') {
        if (pos < len && text.charCodeAt(pos) === 0x22) {
          const val = parseString();
          if (val === null) return null;
          method = val;
        } else if (!parseValue(depth)) {
          return null;
        }
      } else if (!parseValue(depth)) {
        return null;
      }
      skipWs();
      if (pos >= len) return null;
      const sep = text.charCodeAt(pos);
      if (sep === 0x7d) {
        pos++;
        return { method };
      }
      if (sep !== 0x2c) return null; // ','
      pos++;
    }
  };

  skipWs();
  if (pos >= len) return null;
  let methods: string[];
  const first = text.charCodeAt(pos);
  if (first === 0x7b) {
    const obj = parseObject(1, true);
    if (obj === null || obj.method === undefined) return null;
    methods = [obj.method];
  } else if (first === 0x5b) {
    pos++;
    skipWs();
    if (pos >= len || text.charCodeAt(pos) === 0x5d) return null;
    methods = [];
    for (;;) {
      skipWs();
      const obj = parseObject(2, true);
      if (obj === null || obj.method === undefined) return null;
      methods.push(obj.method);
      skipWs();
      if (pos >= len) return null;
      const sep = text.charCodeAt(pos);
      if (sep === 0x5d) {
        pos++;
        break;
      }
      if (sep !== 0x2c) return null;
      pos++;
    }
  } else {
    return null;
  }
  skipWs();
  return pos === len ? methods : null;
}

/**
 * True ONLY when `body` parses strictly as a JSON-RPC request (or non-empty batch) without duplicate
 * object keys at any nesting level, and whose every method is on {@link IDEMPOTENT_RPC_METHODS}.
 * Mutating/broadcast methods (`eth_sendRawTransaction`, `eth_sendTransaction`), duplicate keys,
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
  const methods = parseJsonRpcMethodsStrict(text);
  return methods !== null && methods.every((method) => IDEMPOTENT_RPC_METHODS.has(method));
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
  const deadlineAtMs = opts.deadlineAtMs ?? Number.POSITIVE_INFINITY;
  requireConfig(typeof deadlineAtMs === 'number' && !Number.isNaN(deadlineAtMs), 'deadlineAtMs must be a number (Infinity for no cap)');
  return {
    maxRetries,
    baseDelayMs,
    maxDelayMs,
    deadlineAtMs,
    now: opts.now ?? Date.now,
    sleep: opts.sleep ?? defaultSleep,
    jitter: opts.jitter ?? defaultJitter,
  };
}

/** Largest backoff `backoffMs` can return after failed attempt number `attempt` (0-based): jitter 1. */
function backoffCapMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  return Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
}

function backoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number, jitter: () => number): number {
  const cap = backoffCapMs(attempt, baseDelayMs, maxDelayMs);
  const r = Math.min(1, Math.max(0, jitter()));
  return Math.max(1, Math.round(cap * (0.5 + 0.5 * r)));
}

/**
 * Wraps `factory.rpcTransport(purpose)` with Tor-aware backoff and automatic circuit rotation on retry.
 *
 * Time limits: EVERY attempt gets its own limit, `init.timeoutMs` (the caller's request timeout), so one
 * hung attempt cannot consume the whole budget and starve the retries (a request-level timeout is
 * retryable and rotates the circuit like any other transient failure). The whole `send` is still bounded:
 * the overall deadline is `init.timeoutMs * (1 + maxRetries)` plus the largest possible backoff after each
 * failed attempt (`min(maxDelayMs, baseDelayMs * 2^n)`), and a later attempt is clamped to what is left of
 * it, so a stalled sleep or clock cannot extend the call either. Non-idempotent bodies have one attempt, so
 * their overall limit is exactly `init.timeoutMs`. The limit itself is enforced by the inner transport
 * (the Tor transport arms a timer from the `timeoutMs` it is given) and the caller's `AbortSignal` is
 * forwarded to every attempt and every backoff sleep, so an abort rejects at once and is never retried.
 *
 * Hard deadline: callers that run their own overall budget (the CLI command deadline) pass
 * `opts.deadlineAtMs`, an absolute time on the clock of `opts.now`. It caps the whole `send` on top of the
 * bounds above: each attempt's limit is `min(per-attempt limit, deadlineAtMs - now)`, no attempt starts
 * once that is <= 0 (the last error is thrown, or a `transport timeout` `RPC_FAILURE` when there was
 * none), and a backoff that would end at or past the deadline is not slept (the last error is thrown).
 * Without it (the default `Infinity`) a late-starting request can run to its own overall bound, so such
 * callers must budget `send` as that bound, not as a single `init.timeoutMs`.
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
      requireConfig(
        Number.isInteger(init.timeoutMs) && init.timeoutMs <= 2_147_483_647 && Number.isSafeInteger(init.maxBytes) && init.maxBytes >= 1,
        'invalid transport limits',
      );
      const idempotent = isIdempotentJsonRpcBody(body);
      const maxAttempts = idempotent ? 1 + policy.maxRetries : 1;
      const started = policy.now();
      const attemptMs = init.timeoutMs;
      let backoffBudgetMs = 0;
      for (let n = 0; n + 1 < maxAttempts; n++) backoffBudgetMs += backoffCapMs(n, policy.baseDelayMs, policy.maxDelayMs);
      const deadline = started + attemptMs * maxAttempts + backoffBudgetMs;
      let lastErr: unknown;
      const signal = init.signal;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted === true) throw new DOMException('request aborted', 'AbortError');
        // The first attempt gets the full limit; a retry gets the full limit unless the overall deadline
        // leaves less. Either is clamped to the hard deadline, if any.
        const attemptLimitMs = Math.min(
          attempt === 0 ? attemptMs : Math.min(attemptMs, Math.floor(deadline - policy.now())),
          Math.floor(policy.deadlineAtMs - policy.now()),
        );
        if (attemptLimitMs <= 0) break;
        if (attempt > 0) factory.rotateCircuit(purpose);
        try {
          return await inner.send(url, body, {
            timeoutMs: attemptLimitMs,
            maxBytes: init.maxBytes,
            ...(signal === undefined ? {} : { signal }),
          });
        } catch (err) {
          lastErr = err;
          if (attempt + 1 >= maxAttempts || !isTorRetryableError(err)) throw err;
          const delay = backoffMs(attempt, policy.baseDelayMs, policy.maxDelayMs, policy.jitter);
          // A backoff that ends at or past the hard deadline leaves no time for another attempt.
          if (policy.now() + delay >= policy.deadlineAtMs) throw err;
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

function remainingBudgetMs(timeoutMs: number, deadline: number, now: () => number): number {
  return Math.floor(Math.min(timeoutMs, deadline - now()));
}

async function runFetchAttempt(
  fetchImpl: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  callerSignal: AbortSignal | undefined,
  remainingMs: number,
): Promise<{ res: Response } | { err: unknown; timedOut: boolean }> {
  const attemptCtl = new AbortController();
  const attemptInit: RequestInit =
    init === undefined ? { signal: attemptCtl.signal } : { ...init, signal: attemptCtl.signal };
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        attemptCtl.abort();
        reject(new ChainAdapterError('RPC_FAILURE', 'transport timeout'));
      }, remainingMs);
      if (callerSignal !== undefined) {
        onAbort = (): void => {
          attemptCtl.abort();
          reject(new DOMException('request aborted', 'AbortError'));
        };
        callerSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
    void guard.catch(() => undefined);
    const pending = fetchImpl(input, attemptInit);
    void pending.catch(() => undefined);
    return { res: await Promise.race([pending, guard]) };
  } catch (err) {
    return { err, timedOut };
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) callerSignal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Wraps `factory.fetch(purpose)` with Tor-aware backoff, automatic circuit rotation on retry,
 * and a single total elapsed deadline budget across all attempts and retry sleeps.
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
  requireConfig(opts.deadlineAtMs === undefined, 'deadlineAtMs is not supported by createResilientTorFetch');
  const policy = parsePolicy(opts);
  const timeoutMs = opts.timeoutMs ?? factory.config.requestTimeoutMs;
  requireConfig(
    Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 2_147_483_647,
    'timeoutMs must be an integer between 1 and 2147483647',
  );
  const makeInner = (budgetMs: number): typeof fetch =>
    factory.fetch(purpose, {
      timeoutMs: budgetMs,
      ...(opts.maxBytes === undefined ? {} : { maxBytes: opts.maxBytes }),
    });
  const initialInner = makeInner(timeoutMs);
  return async (input, init) => {
    const request = typeof input === 'string' || input instanceof URL ? undefined : input;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const signal = init?.signal === undefined ? request?.signal : init.signal ?? undefined;
    const idempotent =
      method === 'GET' ||
      (method === 'POST' && init?.body !== undefined && isIdempotentJsonRpcBody(init.body));
    const maxAttempts = idempotent ? 1 + policy.maxRetries : 1;
    const deadline = policy.now() + timeoutMs;
    let lastErr: unknown;
    let lastRes: Response | undefined;
    const isAborted = (): boolean => signal?.aborted === true;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (isAborted()) throw new DOMException('request aborted', 'AbortError');
      const remaining = remainingBudgetMs(timeoutMs, deadline, policy.now);
      if (remaining <= 0) break;
      if (attempt > 0) factory.rotateCircuit(purpose);
      const inner = remaining === timeoutMs ? initialInner : makeInner(remaining);
      const outcome = await runFetchAttempt(inner, input, init, signal, remaining);
      if ('res' in outcome) {
        const res = outcome.res;
        lastErr = undefined;
        lastRes = res;
        if (!isRetryableStatus(res.status) || attempt + 1 >= maxAttempts) return res;
        const delay = backoffMs(attempt, policy.baseDelayMs, policy.maxDelayMs, policy.jitter);
        if (remainingBudgetMs(timeoutMs, deadline, policy.now) <= delay) return res;
        await policy.sleep(delay, signal);
        continue;
      }
      const err = outcome.err;
      if (isAborted()) throw new DOMException('request aborted', 'AbortError');
      lastErr = err;
      lastRes = undefined;
      if (outcome.timedOut || attempt + 1 >= maxAttempts || !isTorRetryableError(err)) throw err;
      const delay = backoffMs(attempt, policy.baseDelayMs, policy.maxDelayMs, policy.jitter);
      if (remainingBudgetMs(timeoutMs, deadline, policy.now) <= delay) throw err;
      await policy.sleep(delay, signal);
    }
    if (lastErr instanceof Error) throw lastErr;
    if (lastRes !== undefined) return lastRes;
    throw new ChainAdapterError('RPC_FAILURE', 'transport timeout');
  };
}
