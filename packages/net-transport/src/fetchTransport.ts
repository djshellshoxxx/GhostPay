import { ChainAdapterError, RpcFailureError, RpcHttpError, isUnroutableOnionFetch, parseRetryAfter, validateRpcUrl, type RpcTransport } from '@ghostpay/chain-adapters';
import { NetTransportError } from './errors.js';

/** Minimal fetch shape (global `fetch`, a Nym `mixFetch`, or a test double). */
export type FetchLike = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    redirect: 'error';
    credentials: 'omit';
    cache: 'no-store';
    referrerPolicy: 'no-referrer';
  },
) => Promise<{
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array> | null;
  headers?: { get(name: string): string | null } | undefined;
}>;

/** Options for {@link createFetchTransport}. */
export interface FetchTransportOptions {
  /** Fetch implementation; default resolves `globalThis.fetch` at send time. */
  readonly fetchImpl?: FetchLike | undefined;
  /** Permit `http://localhost|127.0.0.1|[::1]` (development). */
  readonly allowInsecureLocalhost?: boolean | undefined;
  /** Permit canonical Tor v3 `http://<56-base32>.onion` URLs (when reached over Tor / an onion mirror). */
  readonly allowOnionHttp?: boolean | undefined;
}

/**
 * Returns true for bare `i2p` or `*.i2p` hostnames, ignoring ASCII case and trailing dots.
 *
 * @internal
 */
export function isI2pHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.+$/, '');
  return normalized === 'i2p' || normalized.endsWith('.i2p');
}

/**
 * `RpcTransport` over a fetch implementation, honouring the contract: bounded `timeoutMs`, streamed
 * `maxBytes` cap, non-2xx -> `RpcHttpError` (with `Retry-After` on 429/503), `redirect: 'error'`, no cookies, no referrer.
 *
 * @security The URL is validated with chain-adapters `validateRpcUrl` (https, no userinfo/fragment;
 * loopback http or canonical v3 `.onion` http only with explicit flags), so it is always http(s).
 * `.i2p` destinations are rejected so non-I2P transports cannot leak them, and so are `.onion` destinations when the
 * request would go out through Node's own `fetch`.
 * @param o Options.
 */
export function createFetchTransport(o: FetchTransportOptions = {}): RpcTransport {
  return {
    async send(url, body, init) {
      // setTimeout otherwise coerces NaN/overflow/negative deadlines; an invalid cap can remove the bound entirely.
      if (!Number.isInteger(init.timeoutMs) || init.timeoutMs < 1 || init.timeoutMs > 2_147_483_647 ||
          !Number.isSafeInteger(init.maxBytes) || init.maxBytes < 1) {
        throw new NetTransportError('INVALID_CONFIG', 'invalid transport limits');
      }
      let rawHost: string | undefined;
      try {
        rawHost = new URL(url).hostname;
      } catch {
        rawHost = undefined;
      }
      if (rawHost !== undefined && isI2pHost(rawHost)) {
        throw new NetTransportError('URL_REJECTED', 'i2p destinations need the i2p-outproxy profile');
      }
      const checked = validateRpcUrl(url, {
        ...(o.allowInsecureLocalhost === true ? { allowInsecureLocalhost: true } : {}),
        ...(o.allowOnionHttp === true ? { allowOnionHttp: true } : {}),
      });
      if (!checked.startsWith('http')) throw new NetTransportError('URL_REJECTED', 'destination URL rejected');
      // Node's own fetch would resolve the name locally (a DNS leak) and never connect. An injected fetch routes itself.
      // An untyped caller can pass null, which `??` below treats like undefined, so the guard must too.
      const injected: FetchLike | null | undefined = o.fetchImpl;
      if ((injected === undefined || injected === null) && isUnroutableOnionFetch(checked)) {
        throw new NetTransportError('ONION_URL', 'onion destinations need a Tor transport');
      }
      const f = injected ?? (typeof fetch === 'function' ? fetch : undefined);
      if (f === undefined) throw new NetTransportError('UNSUPPORTED_ENV', 'no fetch implementation available');
      const ctl = new AbortController();
      let timedOut = false;
      const failure = (): RpcFailureError => new RpcFailureError('transport error or timeout', { kind: timedOut ? 'timeout' : 'network' });
      const abortError = new DOMException('request aborted', 'AbortError');
      const isCallerAborted = (): boolean => init.signal?.aborted === true;
      if (isCallerAborted()) throw abortError;
      let responseError: ChainAdapterError | RpcHttpError | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onCallerAbort: (() => void) | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          ctl.abort();
          reject(failure());
        }, init.timeoutMs);
        if (init.signal !== undefined) {
          onCallerAbort = (): void => {
            ctl.abort();
            reject(abortError);
          };
          init.signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      });
      const read = async (): Promise<string> => {
        const res = await f(checked, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body,
          signal: ctl.signal,
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
        });
        // An injected SDK may ignore AbortSignal. Discard late results without starting body consumption.
        if (ctl.signal.aborted) {
          if (res.body !== null) cancelQuietly(res.body);
          throw isCallerAborted() ? abortError : failure();
        }
        if (!Number.isInteger(res.status) || res.status < 200 || res.status > 599 || res.ok !== (res.status < 300)) {
          if (res.body !== null) cancelQuietly(res.body);
          // Something did answer, so this is not a lost connection. The message stays, and with it the retry.
          responseError = new RpcFailureError('transport error or timeout', { kind: 'unusable' });
          throw responseError;
        }
        if (!res.ok) {
          if (res.body !== null) cancelQuietly(res.body);
          const limited = res.status === 429 || res.status === 503;
          const retryAfterMs = limited ? parseRetryAfter(res.headers?.get('retry-after') ?? null, Date.now()) : undefined;
          responseError = new RpcHttpError(res.status, retryAfterMs);
          throw responseError;
        }
        if (res.body === null) {
          responseError = new RpcFailureError('empty body', { kind: 'unusable' });
          throw responseError;
        }
        const bodyReader = res.body.getReader();
        reader = bodyReader;
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await bodyReader.read();
          if (ctl.signal.aborted) throw isCallerAborted() ? abortError : failure();
          if (done) break;
          total += value.length;
          if (total > init.maxBytes) {
            responseError = new ChainAdapterError('RESPONSE_TOO_LARGE', 'response exceeds cap');
            throw responseError;
          }
          chunks.push(value);
        }
        const all = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          all.set(c, off);
          off += c.length;
        }
        return new TextDecoder().decode(all);
      };
      try {
        // Abort alone cannot settle a noncompliant fetch/stream; the deadline covers fetch AND body reads.
        const pending = read();
        void pending.catch(() => undefined);
        return await Promise.race([pending, deadline]);
      } catch (e) {
        if (isCallerAborted() || e === abortError) throw abortError;
        // Only errors constructed in this request are safe to expose. Even a real imported error class may
        // carry URL/request data when thrown by an injected fetch, stream or SDK.
        if (responseError !== undefined && e === responseError) throw e;
        throw failure();
      } finally {
        clearTimeout(timer);
        if (onCallerAbort !== undefined) init.signal?.removeEventListener('abort', onCallerAbort);
        ctl.abort();
        if (reader !== undefined) {
          cancelQuietly(reader);
          try { reader.releaseLock(); } catch { /* Cleanup errors must not replace the fixed response error. */ }
        }
      }
    },
  };
}

/** Cancellation is cleanup, never a dependency of reporting a timeout, HTTP failure or response-size refusal. */
function cancelQuietly(stream: { cancel(): Promise<void> }): void {
  try { void stream.cancel().catch(() => undefined); } catch { /* Untrusted implementations may throw synchronously. */ }
}
