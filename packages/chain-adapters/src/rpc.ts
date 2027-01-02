import { sha3_256 } from '@noble/hashes/sha3.js';
import type { ChainConfig } from './config/chains.js';
import { ChainAdapterError, fail } from './errors.js';
import type { Address, Hex } from './types.js';

/** Raw JSON-RPC log object as returned by `eth_getLogs` (untrusted). */
export interface RpcLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly transactionHash?: string;
  readonly logIndex: string;
  readonly removed?: boolean;
}

/** Minimal block header view. */
export interface BlockRef {
  readonly number: bigint;
  readonly hash: Hex;
  readonly parentHash: Hex;
  /** Unix seconds when supplied by the RPC block header. */
  readonly timestamp?: bigint;
}

/** Filter for {@link RpcClient.getLogs}. */
export interface LogFilter {
  readonly address: Address;
  readonly topics: readonly (Hex | null)[];
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
}

/**
 * Low-level transport: POST `body` to `url`, return the response text. Implementations MUST enforce
 * `timeoutMs` and `maxBytes` (throwing `ChainAdapterError` `RESPONSE_TOO_LARGE`/`RPC_FAILURE`) and
 * must signal HTTP failures by throwing {@link RpcHttpError}. Injected in tests: no network is used there.
 */
export interface RpcTransport {
  /** `init.signal`, when present, must cancel the in-flight request as soon as it aborts (composed with the timeout). */
  send(url: string, body: string, init: { readonly timeoutMs: number; readonly maxBytes: number; readonly signal?: AbortSignal }): Promise<string>;
}

/** Thrown by transports for non-2xx statuses. `retryable` is true for 429 and 5xx. */
export class RpcHttpError extends Error {
  public readonly status: number;
  /** Wait the server asked for before another attempt, from {@link parseRetryAfter}. */
  public readonly retryAfterMs: number | undefined;
  public constructor(status: number, retryAfterMs?: number) {
    super(`HTTP ${String(status)}`);
    this.name = 'RpcHttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
  /** Whether a retry may help. */
  public get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

const MAX_RETRY_AFTER_MS = 86_400_000;
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Reads a `Retry-After` header: whole seconds or an HTTP date (RFC 9110, section 10.2.3).
 *
 * @remarks The header is untrusted. Any other form, a date that has passed and a wait above one day are ignored.
 *
 * @param value Header value, or null when absent.
 * @param nowMs Current time in ms since the epoch, for the date form.
 * @returns Milliseconds to wait, or undefined when there is no usable value.
 */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  const text = value?.trim() ?? '';
  const ms = /^\d{1,9}$/.test(text) ? Number(text) * 1000 : HTTP_DATE.test(text) ? Date.parse(text) - nowMs : NaN;
  return ms >= 0 && ms <= MAX_RETRY_AFTER_MS ? ms : undefined;
}

/** Why an RPC request failed, reduced to facts that are safe to show: never a URL, key, header or response text. */
export type RpcFailure =
  /** No complete answer in time; no connection (a browser cannot say why); or an answer that is not usable JSON-RPC. */
  | { readonly kind: 'timeout' | 'network' | 'unusable' }
  /** HTTP 429 or a JSON-RPC rate-limit error, with the wait the server asked for when it gave a usable one. */
  | { readonly kind: 'rate-limited'; readonly retryAfterMs?: number }
  /** Another HTTP error status. */
  | { readonly kind: 'http'; readonly status: number };

/**
 * An `RPC_FAILURE` that also says why, for {@link rpcFailure}. A custom {@link RpcTransport} can throw it too.
 *
 * @remarks The client retries it only when `detail` starts with `transport`. `failure` does not decide that.
 *
 * @security `detail` must be fixed text: never a URL, key, header or response text.
 */
export class RpcFailureError extends ChainAdapterError {
  public constructor(detail: string, public readonly failure: RpcFailure) {
    super('RPC_FAILURE', detail);
  }
}

/**
 * Returns why an RPC request failed when the client knows it. `undefined` for every other error, including a wrong
 * chain, a rejected URL, a cancelled request and any other JSON-RPC error.
 */
export function rpcFailure(error: unknown): RpcFailure | undefined {
  if (error instanceof RpcFailureError) return error.failure;
  return error instanceof ChainAdapterError && error.code === 'RESPONSE_TOO_LARGE' ? { kind: 'unusable' } : undefined;
}

function unusable(detail: string): never {
  throw new RpcFailureError(detail, { kind: 'unusable' });
}

/** Options for {@link validateRpcUrl}. */
export interface UrlOptions {
  /** Permit `http://localhost`, `http://127.0.0.1` and `http://[::1]` (development only). */
  readonly allowInsecureLocalhost?: boolean;
  /**
   * Permit `http://` for canonical Tor v3 `.onion` hosts (Tor authenticates v3 onion
   * services via their Ed25519 public key). Default false.
   */
  readonly allowOnionHttp?: boolean;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ONION_B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const ONION_CHECKSUM_PREFIX = new TextEncoder().encode('.onion checksum');

/**
 * Verifies a canonical lowercase Tor v3 `.onion` hostname. THE single implementation in this repository:
 * `@ghostpay/net-transport` (Node and browser entry points) re-exports it, so the RPC URL validator and the
 * onion transport validator cannot drift apart.
 *
 * @remarks Construction per Tor rend-spec, "Encoding onion addresses"
 * (https://spec.torproject.org/rend-spec/encoding-onion-addresses.html):
 * `onion_address = base32(PUBKEY | CHECKSUM | VERSION) + ".onion"`, with
 * `CHECKSUM = SHA3-256(".onion checksum" | PUBKEY | VERSION)[:2]` and `VERSION = 0x03`. The host must be
 * exactly 56 lowercase base32 characters (35 bytes) plus `.onion`. A valid checksum proves the address is
 * well-formed, NOT that the service is the one the user intended or is online.
 *
 * @param host Bare hostname including `.onion`, exactly as `URL#hostname` produced it.
 * @returns True when well-formed.
 */
export function isValidV3OnionHost(host: string): boolean {
  if (!/^[a-z2-7]{56}\.onion$/.test(host)) return false;
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (let i = 0; i < 56; i++) {
    const v = ONION_B32.indexOf(host[i] as string);
    if (v < 0) return false;
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  if (out.length !== 35 || out[34] !== 3) return false;
  const input = new Uint8Array(15 + 32 + 1);
  input.set(ONION_CHECKSUM_PREFIX, 0);
  input.set(out.slice(0, 32), 15);
  input[47] = 3;
  const sum = sha3_256(input);
  return sum[0] === out[32] && sum[1] === out[33];
}

/** Returns true for bare `i2p` or `*.i2p` hostnames, ignoring ASCII case and trailing dots. */
function isI2pHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.+$/, '');
  return normalized === 'i2p' || normalized.endsWith('.i2p');
}

/**
 * Validates an RPC endpoint URL.
 *
 * @remarks Accepts `https:`; `http:` only for loopback hosts with `allowInsecureLocalhost` or canonical Tor v3
 * `.onion` hosts with `allowOnionHttp`. Any `.onion` host (https included) is validated strictly against the
 * canonical lowercase v3 format and SHA3-256 checksum before acceptance. Bare `i2p` and `*.i2p` hosts (any scheme,
 * including `https:`, mixed case, and trailing dots) are refused unconditionally until an approved I2P transport
 * profile exists for RPC endpoints, matching `packages/net-transport` isolation and ensuring `validateRpcUrl` does not
 * accept URLs no `RpcTransport` can route safely without leaking DNS. No `RpcTransport` speaks WebSocket,
 * so `wss:`/`ws:` are refused here rather than saved and then rejected by every request (bug hunt 2026-12-03 #3).
 * Rejects credentials in the userinfo (they leak into logs and referrers), fragments, empty hosts and
 * other schemes.
 *
 * @param raw URL string.
 * @param opts Options.
 * @returns The normalized URL string.
 * @throws {ChainAdapterError} `RPC_URL_REJECTED`; messages never echo the URL.
 */
export function validateRpcUrl(raw: string, opts: UrlOptions = {}): string {
  if (typeof raw !== 'string') return fail('RPC_URL_REJECTED', 'not a valid URL');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return fail('RPC_URL_REJECTED', 'not a valid URL');
  }
  if (u.username !== '' || u.password !== '') return fail('RPC_URL_REJECTED', 'credentials in URL are not allowed');
  if (u.hash !== '') return fail('RPC_URL_REJECTED', 'fragment not allowed');
  if (u.hostname === '') return fail('RPC_URL_REJECTED', 'empty host');
  const isOnion = u.hostname.replace(/\.+$/, '').endsWith('.onion');
  if (isOnion) {
    // Check raw authority before URL lowercasing / percent-decoding can mask non-canonical v3 onion input.
    const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw);
    const authority = m?.[1] ?? '';
    if (authority === '' || authority.includes('%') || authority.includes('@') || authority !== authority.toLowerCase()) {
      return fail('RPC_URL_REJECTED', 'invalid v3 onion host');
    }
    if (!isValidV3OnionHost(u.hostname)) return fail('RPC_URL_REJECTED', 'invalid v3 onion host');
  }
  if (isI2pHost(u.hostname)) return fail('RPC_URL_REJECTED', 'i2p destinations are not supported');
  if (u.protocol === 'https:') return u.toString();
  if (u.protocol === 'http:' && opts.allowOnionHttp === true && isOnion) return u.toString();
  if (u.protocol === 'http:' && opts.allowInsecureLocalhost === true && LOCAL_HOSTS.has(u.hostname)) {
    return u.toString();
  }
  return fail('RPC_URL_REJECTED', 'only https (or explicit localhost opt-in) allowed');
}

/** Best-effort stream cancellation that never blocks on an unresponsive underlying source. */
function cancelQuietly(target: { cancel(): Promise<unknown> } | null | undefined): void {
  if (target == null) return;
  try {
    void target.cancel().catch(() => undefined);
  } catch {
    /* Already locked, closed, or non-standard stream. */
  }
}

/**
 * True when `url` names a `.onion` host and this process is Node.js. There the global `fetch` would look the name up with
 * the local resolver, which RFC 7686 forbids: the lookup tells the resolver which onion service is used. Refused also where
 * a gateway routes the whole system through Tor, because Node cannot tell. Browsers are not affected: Tor Browser's own
 * `fetch` handles `.onion`.
 *
 * @param url Absolute URL about to be passed to the global `fetch`.
 */
export function isUnroutableOnionFetch(url: string): boolean {
  const g = globalThis as { readonly process?: { readonly versions?: { readonly node?: unknown } }; readonly window?: unknown };
  if (typeof g.process?.versions?.node !== 'string' || g.window !== undefined) return false;
  try {
    return new URL(url).hostname.replace(/\.+$/, '').endsWith('.onion');
  } catch {
    return false;
  }
}

/** Default transport on top of global `fetch`: HTTP(S) only, streamed size cap, abort-based timeout. No `.onion` in Node. */
export const fetchTransport: RpcTransport = {
  async send(url, body, init) {
    if (!url.startsWith('https:') && !url.startsWith('http:')) return fail('RPC_URL_REJECTED', 'fetch transport needs http(s)');
    // Before the resolver sees the name: an onion endpoint is reachable only through a Tor transport.
    if (isUnroutableOnionFetch(url)) return fail('RPC_URL_REJECTED', 'onion endpoints need a Tor transport');
    if (
      !Number.isInteger(init.timeoutMs) ||
      init.timeoutMs < 1 ||
      init.timeoutMs > 2_147_483_647 ||
      !Number.isSafeInteger(init.maxBytes) ||
      init.maxBytes < 1
    ) {
      return fail('INVALID_INPUT', 'invalid transport limits');
    }
    const aborted = (): boolean => init.signal?.aborted === true;
    if (aborted()) return fail('ABORTED', 'request aborted');
    const ctl = new AbortController();
    const abortErr = new ChainAdapterError('ABORTED', 'request aborted');
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        ctl.abort();
        reject(new RpcFailureError('transport error or timeout', { kind: 'timeout' }));
      }, init.timeoutMs);
      if (init.signal !== undefined) {
        onAbort = (): void => {
          ctl.abort();
          reject(abortErr);
        };
        init.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    void cancelled.catch(() => undefined);
    let completed = false;
    let responseBody: ReadableStream<Uint8Array> | null | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const read = async (): Promise<string> => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
        signal: ctl.signal,
        redirect: 'error',
        // Match the other egress points: no ambient cookies, no Referer, no cached RPC answers (audit C-1).
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      });
      responseBody = res.body;
      if (aborted() || timedOut) {
        cancelQuietly(res.body);
        throw aborted() ? abortErr : new RpcFailureError('transport error or timeout', { kind: 'timeout' });
      }
      if (res.redirected === true) {
        cancelQuietly(res.body);
        throw new RpcFailureError('transport error or timeout', { kind: 'network' });
      }
      if (!res.ok) {
        cancelQuietly(res.body);
        const limited = res.status === 429 || res.status === 503;
        throw new RpcHttpError(res.status, limited ? parseRetryAfter(res.headers.get('retry-after'), Date.now()) : undefined);
      }
      if (res.body === null) return unusable('empty body');
      const r = res.body.getReader();
      reader = r;
      try {
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await r.read();
          if (aborted() || timedOut) {
            throw aborted() ? abortErr : new RpcFailureError('transport error or timeout', { kind: 'timeout' });
          }
          if (done) {
            completed = true;
            break;
          }
          if (!ArrayBuffer.isView(value) || Object.prototype.toString.call(value) !== '[object Uint8Array]') {
            throw new RpcFailureError('transport error or timeout', { kind: 'network' });
          }
          total += value.byteLength;
          if (total > init.maxBytes) {
            return fail('RESPONSE_TOO_LARGE', 'response exceeds cap');
          }
          chunks.push(value);
        }
        const all = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          all.set(c, off);
          off += c.byteLength;
        }
        return new TextDecoder().decode(all);
      } finally {
        if (!completed) cancelQuietly(r);
        try {
          r.releaseLock();
        } catch {
          /* Stream may already be detached. */
        }
      }
    };
    try {
      const pending = read();
      void pending.catch(() => undefined);
      return await Promise.race([pending, cancelled]);
    } catch (e) {
      if (aborted()) return fail('ABORTED', 'request aborted');
      if (e instanceof RpcHttpError || (e instanceof Error && e.name === 'ChainAdapterError')) throw e;
      throw new RpcFailureError('transport error or timeout', { kind: timedOut ? 'timeout' : 'network' });
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) init.signal?.removeEventListener('abort', onAbort);
      ctl.abort();
      if (!completed) cancelQuietly(reader ?? responseBody);
    }
  },
};

/** Client options. */
export interface ClientOptions extends UrlOptions {
  /** Cancels only the initial chain-ID verification. Later requests have their own scope. */
  readonly openSignal?: AbortSignal;
  readonly transport?: RpcTransport;
  /** Per-request timeout, default 10 000 ms. */
  readonly timeoutMs?: number;
  /** Response size cap in bytes, default 2 MiB. */
  readonly maxResponseBytes?: number;
  /** Retries after the first attempt, default 2 (max 5). Transaction submissions are never retried. */
  readonly retries?: number;
  /** Base back-off in ms, default 200. */
  readonly baseDelayMs?: number;
  /** Injected sleep (tests). It may end early once `signal` aborts. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injected uniform random in [0,1) for jitter (tests). Default: Web Crypto. */
  readonly random?: () => number;
  /**
   * Re-verify `eth_chainId` when this many ms have passed since the last check, and always after any failed request
   * (a reconnect). Default 60 000; `0` disables the periodic check (the check after a failure stays on).
   */
  readonly chainRecheckMs?: number;
  /** Injected clock in ms (tests). Default `Date.now`. */
  readonly now?: () => number;
}

/** Verified JSON-RPC client bound to one chain. */
export interface RpcClient {
  readonly chainId: number;
  /** Generic request; returns the `result` field. */
  request(method: string, params: readonly unknown[], signal?: AbortSignal): Promise<unknown>;
  /**
   * A non-mutating view of this client whose requests are cancelled, without further retries, once `signal` aborts
   * (failing with `ABORTED`). Optional so hand-written clients stay valid; callers can use {@link withSignal}.
   */
  withSignal?(signal: AbortSignal): RpcClient;
  blockNumber(): Promise<bigint>;
  getBlock(number: bigint): Promise<BlockRef | null>;
  getLogs(filter: LogFilter): Promise<readonly RpcLog[]>;
}

function cryptoRandom(): number {
  const b = new Uint32Array(1);
  crypto.getRandomValues(b);
  return (b[0] as number) / 2 ** 32;
}

/** Waits `ms` with `sleep`, but ends at once with `ABORTED` when `signal` fires (the backoff must not outlive a cancel). */
async function abortableSleep(sleep: NonNullable<ClientOptions['sleep']>, ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return sleep(ms);
  if (signal.aborted) return fail('ABORTED', 'request aborted');
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => { reject(new ChainAdapterError('ABORTED', 'request aborted')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([sleep(ms, signal), aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
  if (signal.aborted) return fail('ABORTED', 'request aborted');
}

function combineSignals(signals: readonly (AbortSignal | undefined)[]): { readonly signal: AbortSignal | undefined; readonly cleanup: () => void } {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (active.length === 0) return { signal: undefined, cleanup: () => undefined };
  if (active.length === 1) return { signal: active[0], cleanup: () => undefined };
  const ctl = new AbortController();
  const listeners: Array<{ readonly sig: AbortSignal; readonly fn: () => void }> = [];
  for (const sig of active) {
    if (sig.aborted) {
      for (const l of listeners) l.sig.removeEventListener('abort', l.fn);
      ctl.abort();
      return { signal: ctl.signal, cleanup: () => undefined };
    }
    const fn = (): void => { ctl.abort(); };
    sig.addEventListener('abort', fn, { once: true });
    listeners.push({ sig, fn });
  }
  return {
    signal: ctl.signal,
    cleanup: () => {
      for (const l of listeners) l.sig.removeEventListener('abort', l.fn);
    },
  };
}

async function runWithAbort<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  if (signal === undefined) return fn();
  if (signal.aborted) return fail('ABORTED', 'request aborted');
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => { reject(new ChainAdapterError('ABORTED', 'request aborted')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const pending = fn();
    void pending.catch(() => undefined);
    const value = await Promise.race([pending, aborted]);
    if (signal.aborted) return fail('ABORTED', 'request aborted');
    return value;
  } catch (e) {
    if (signal.aborted) return fail('ABORTED', 'request aborted');
    throw e;
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

// Preserve source identity across adapter signal views and reconciled clients.
// A negative result alone cannot establish operator independence.
const rpcSources = new WeakMap<object, readonly object[]>();

function sourcesOf(client: { readonly request: object }): readonly object[] {
  // Compare function identity only. Never invoke a detached method.
  return rpcSources.get(client.request) ?? [Object.hasOwn(client, 'request') ? client.request : client];
}

/** True when both reads would rely on at least one known common client. */
export function sharesRpcSource(a: RpcClient, b: RpcClient): boolean {
  const sources = sourcesOf(a);
  return a === b || sourcesOf(b).some((source) => sources.includes(source));
}

function wrapPlainClientWithSignals(client: RpcClient, boundSignals: readonly AbortSignal[]): RpcClient {
  const run = <T>(callSignal: AbortSignal | undefined, fn: (combined: AbortSignal | undefined) => Promise<T>): Promise<T> => {
    const { signal, cleanup } = combineSignals([...boundSignals, callSignal]);
    return runWithAbort(signal, () => fn(signal)).finally(cleanup);
  };
  const scoped: RpcClient['request'] = (method, params, callSignal) =>
    run(callSignal, (combined) => client.request(method, params, combined));
  rpcSources.set(scoped, sourcesOf(client));
  return {
    chainId: client.chainId,
    request: scoped,
    withSignal: (next) => wrapPlainClientWithSignals(client, [...boundSignals, next]),
    blockNumber: () => run(undefined, () => client.blockNumber()),
    getBlock: (number) => run(undefined, () => client.getBlock(number)),
    getLogs: (filter) => run(undefined, () => client.getLogs(filter)),
  };
}

/**
 * Returns a non-mutating view of `client` scoped to `signal` without altering the underlying client.
 * When `signal` is `undefined`, returns `client` unchanged.
 */
export function withSignal(client: RpcClient, signal?: AbortSignal): RpcClient {
  if (signal === undefined) return client;
  if (client.withSignal !== undefined) return client.withSignal(signal);
  return wrapPlainClientWithSignals(client, [signal]);
}

/** Clears its timer on abort: a server may ask for a wait of many seconds. */
const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  const done = (): void => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/;
const HASH = /^0x[0-9a-f]{64}$/;

/**
 * Parses a canonical JSON-RPC quantity.
 *
 * @param v Untrusted value.
 * @returns bigint.
 * @throws {ChainAdapterError} `RPC_FAILURE` for anything but a canonical lowercase hex quantity.
 */
export function parseQuantity(v: unknown): bigint {
  if (typeof v !== 'string' || !QUANTITY.test(v)) return fail('RPC_FAILURE', 'malformed quantity');
  return BigInt(v);
}

function toQuantity(n: bigint): string {
  return `0x${n.toString(16)}`;
}

// A provider may have accepted the transaction even if its reply was lost. Only the caller can resolve the outcome.
const SUBMISSION = /^(?:eth|personal|wallet)_send/i;

/**
 * Creates a client and verifies `eth_chainId` against `chain` before returning (fail closed).
 *
 * @remarks Retries (bounded, full-jitter exponential back-off) only on transport failures,
 * retryable HTTP statuses and JSON-RPC rate-limit errors (-32005, -32097); never on malformed
 * responses or transaction submissions. A `Retry-After` on HTTP 429 or 503 lengthens the wait before the next attempt
 * while it fits in the time the request already had; it never adds an attempt.
 * Responses larger than the cap, batch responses and id mismatches are rejected.
 * A JSON-RPC error keeps only its code, plus `reverted` on the thrown error when the node
 * reported failed execution (code 3, or -32000/-32003/-32015 with a revert, out-of-gas,
 * invalid-opcode or EVM-halt text). `executionReverted` distinguishes a positively identified plain revert
 * from those other execution failures; no node text is kept.
 *
 * @param chain Expected chain (must be known; enablement is checked by callers that build payments).
 * @param url Endpoint; validated by {@link validateRpcUrl}.
 * @param opts Options.
 * @returns A verified client.
 * @throws {ChainAdapterError} `RPC_URL_REJECTED`, `CHAIN_MISMATCH`, `RPC_FAILURE`, `RESPONSE_TOO_LARGE`.
 */
export async function createClient(chain: ChainConfig, url: string, opts: ClientOptions = {}): Promise<RpcClient> {
  const target = validateRpcUrl(url, opts);
  const transport = opts.transport ?? fetchTransport;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxBytes = opts.maxResponseBytes ?? 2 * 1024 * 1024;
  const requestedRetries = opts.retries ?? 2;
  // NaN would make `attempt >= retries` never true (unbounded loop): treat any non-finite value as 0.
  const retries = Number.isFinite(requestedRetries) ? Math.min(Math.max(requestedRetries, 0), 5) : 0;
  const base = opts.baseDelayMs ?? 200;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? cryptoRandom;
  let nextId = 1;

  const recheckMs = opts.chainRecheckMs ?? 60_000;
  const clock = opts.now ?? Date.now;
  let lastChainCheck = clock();
  let dirty = false;
  let failureGeneration = 0;

  const checkAborted = (signal?: AbortSignal): void => {
    if (signal?.aborted === true) fail('ABORTED', 'request aborted');
  };

  /**
   * Wait after a failed `attempt` (from 0): the back-off, plus what the server asked for while that fits in the time the
   * attempts so far were allowed and did not use. So a request never outlasts its own timeouts and back-offs.
   */
  const retryWait = (e: unknown, attempt: number, elapsedMs: number): number => {
    const backoff = Math.floor(random() * base * 2 ** attempt);
    const asked = e instanceof RpcHttpError ? e.retryAfterMs ?? 0 : 0;
    const unusedMs = (attempt + 1) * timeoutMs + base * (2 ** attempt - 1) - elapsedMs;
    return asked <= unusedMs ? asked + backoff : backoff;
  };

  async function rawRequest(method: string, params: readonly unknown[], signal?: AbortSignal): Promise<{ readonly value: unknown; readonly generation: number }> {
    const id = nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    let reconnect = false;
    const startedAt = clock();
    let waitedMs = 0;
    for (let attempt = 0; ; attempt++) {
      checkAborted(signal);
      // This flag belongs to this request: another concurrent chain check must not erase its recovery requirement.
      // Chain-id requests perform their own bounded retries and never recursively verify themselves.
      if (reconnect && method !== 'eth_chainId') {
        await checkChain(signal);
        checkAborted(signal);
        reconnect = false;
      }
      const generation = failureGeneration;
      try {
        const text = await transport.send(target, body, { timeoutMs, maxBytes, ...(signal === undefined ? {} : { signal }) });
        checkAborted(signal);
        if (text.length > maxBytes || (text.length * 3 > maxBytes && new TextEncoder().encode(text).byteLength > maxBytes)) {
          return fail('RESPONSE_TOO_LARGE', 'response exceeds cap');
        }
        return { value: parseResponse(text, id), generation };
      } catch (e) {
        checkAborted(signal);
        // A transport-level failure may mean a reconnect to a different backend: re-verify the chain before trusting
        // more. A JSON-RPC error object proves the same node answered, so it does not.
        if (!(e instanceof JsonRpcError)) {
          dirty = true;
          reconnect = true;
          failureGeneration++;
        }
        if (SUBMISSION.test(method) || attempt >= retries || !isRetryable(e)) return rethrow(e);
        // The device clock may stand still or step back, so waits count on their own too.
        const wait = retryWait(e, attempt, Math.max(clock() - startedAt, waitedMs));
        await abortableSleep(sleep, wait, signal);
        waitedMs += wait;
      }
    }
  }

  async function checkChain(signal?: AbortSignal): Promise<void> {
    const response = await rawRequest('eth_chainId', [], signal);
    checkAborted(signal);
    const reported = parseQuantity(response.value);
    if (reported !== BigInt(chain.chainId)) return fail('CHAIN_MISMATCH', 'endpoint reports a different chain id');
    // A response from a check started before another request lost its connection cannot clear that failure.
    if (response.generation !== failureGeneration) return fail('RPC_FAILURE', 'connection changed during chain verification');
    lastChainCheck = clock();
    dirty = false;
  }

  /** Every request after the first connect is preceded by a chain id re-check when stale or after a failure. */
  async function guarded(method: string, params: readonly unknown[], signal?: AbortSignal): Promise<unknown> {
    checkAborted(signal);
    if (method !== 'eth_chainId' && (dirty || (recheckMs > 0 && clock() - lastChainCheck >= recheckMs))) {
      await checkChain(signal);
      checkAborted(signal);
    }
    return (await rawRequest(method, params, signal)).value;
  }

  const client = clientFromRequest(chain.chainId, guarded);
  await checkChain(opts.openSignal);
  dirty = false;
  return client;
}

/** Builds the typed client surface on top of a raw `request` function. */
function clientFromRequest(
  chainId: number,
  request: (method: string, params: readonly unknown[], signal?: AbortSignal) => Promise<unknown>,
  boundSignals: readonly AbortSignal[] = [],
): RpcClient {
  const scoped = async (method: string, params: readonly unknown[], callSignal?: AbortSignal): Promise<unknown> => {
    const { signal, cleanup } = combineSignals([...boundSignals, callSignal]);
    try {
      return await request(method, params, signal);
    } finally {
      cleanup();
    }
  };
  rpcSources.set(scoped, rpcSources.get(request) ?? [request]);
  return {
    chainId,
    request: scoped,
    withSignal: (s) => clientFromRequest(chainId, request, [...boundSignals, s]),
    async blockNumber() {
      return parseQuantity(await scoped('eth_blockNumber', []));
    },
    async getBlock(number) {
      const r = await scoped('eth_getBlockByNumber', [toQuantity(number), false]);
      if (r === null) return null;
      if (typeof r !== 'object' || Array.isArray(r)) return fail('RPC_FAILURE', 'malformed block');
      const o = r as Record<string, unknown>;
      const hash = o['hash'];
      const parentHash = o['parentHash'];
      if (typeof hash !== 'string' || !HASH.test(hash) || typeof parentHash !== 'string' || !HASH.test(parentHash)) {
        return fail('RPC_FAILURE', 'malformed block hash');
      }
      const n = parseQuantity(o['number']);
      if (n !== number) return fail('RPC_FAILURE', 'block number mismatch');
      const timestamp = o['timestamp'] === undefined ? undefined : parseQuantity(o['timestamp']);
      return { number: n, hash: hash as Hex, parentHash: parentHash as Hex, ...(timestamp === undefined ? {} : { timestamp }) };
    },
    async getLogs(f) {
      const r = await scoped('eth_getLogs', [
        { address: f.address, topics: f.topics, fromBlock: toQuantity(f.fromBlock), toBlock: toQuantity(f.toBlock) },
      ]);
      if (!Array.isArray(r)) return fail('RPC_FAILURE', 'logs not an array');
      return r as RpcLog[];
    },
  };
}

class JsonRpcError extends Error {
  public constructor(
    public readonly rpcCode: number,
    public readonly reverted: boolean,
    public readonly executionReverted: boolean,
  ) {
    super(`JSON-RPC error ${String(rpcCode)}`);
    this.name = 'JsonRpcError';
  }
  public get rateLimited(): boolean {
    return this.rpcCode === -32005 || this.rpcCode === -32097;
  }
}

/** @internal Normalizes every failure into a ChainAdapterError. */
function rethrow(e: unknown): never {
  if (e instanceof Error && e.name === 'ChainAdapterError') throw e;
  if (e instanceof RpcHttpError) {
    const failure: RpcFailure = e.status === 429
      ? { kind: 'rate-limited', ...(e.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs }) }
      : { kind: 'http', status: e.status };
    throw new RpcFailureError(`http status ${String(e.status)}`, failure);
  }
  if (e instanceof JsonRpcError && e.rateLimited) throw new RpcFailureError(`json-rpc error ${String(e.rpcCode)}`, { kind: 'rate-limited' });
  if (e instanceof JsonRpcError) throw new ChainAdapterError('RPC_FAILURE', `json-rpc error ${String(e.rpcCode)}`, { reverted: e.reverted, executionReverted: e.executionReverted });
  return fail('RPC_FAILURE', 'transport failure');
}

/**
 * Codes that mean failed execution only together with a failure text: geth without revert data (-32000),
 * Nethermind/OpenEthereum (-32015), and reth/op-reth (-32003), which also use it for rejections before execution,
 * such as insufficient funds.
 */
const REVERT_WITH_TEXT_CODES: ReadonlySet<number> = new Set([-32000, -32003, -32015]);

/**
 * Failure texts of those codes: a revert, or the call running out of its gas, hitting an invalid opcode (Nethermind:
 * "invalid instruction") or halting otherwise (reth: "EVM error: ..."). A dry run carries the gas limit that will be
 * signed, so the others mean the signed transaction would fail as well.
 */
const FAILED_EXECUTION_TEXT = /revert|out of gas|invalid opcode|invalid instruction|EVM error/i;

/**
 * Whether a JSON-RPC error object reports failed execution: code 3 (sent with revert data), or -32000/-32003/-32015
 * whose message (or string `data`, where Nethermind and OpenEthereum put it) says it reverted, ran out of gas, hit an
 * invalid opcode or otherwise halted. Only sanitized flags leave here.
 */
function reportsRevert(code: number, err: Readonly<Record<string, unknown>>): boolean {
  if (code === 3) return true;
  if (!REVERT_WITH_TEXT_CODES.has(code)) return false;
  return [err['message'], err['data']].some((v) => typeof v === 'string' && FAILED_EXECUTION_TEXT.test(v));
}

/** A plain revert may mean an older contract lacks a selector; other or unknown halts are never that evidence. */
function reportsExecutionRevert(code: number, err: Readonly<Record<string, unknown>>): boolean {
  if (code !== 3 && !REVERT_WITH_TEXT_CODES.has(code)) return false;
  const texts = [err['message'], err['data']].filter((v): v is string => typeof v === 'string');
  if (texts.some((v) => /out of gas|invalid opcode|invalid instruction|EVM error/i.test(v))) return false;
  return texts.some((v) => /^(?:execution )?revert(?:ed)?(?:\b|$)/i.test(v.trim()));
}

function isRetryable(e: unknown): boolean {
  if (e instanceof RpcHttpError) return e.retryable;
  if (e instanceof JsonRpcError) return e.rateLimited;
  // Transport-level ChainAdapterError RPC_FAILURE (timeout / network) is retryable; size/shape errors are not.
  if (e instanceof Error && e.name === 'ChainAdapterError') return e.message.startsWith('RPC_FAILURE: transport');
  return true; // unknown thrown value from a custom transport: treat as transport failure
}

function parseResponse(text: string, id: number): unknown {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return unusable('response is not JSON');
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return unusable('response is not an object');
  const o = j as Record<string, unknown>;
  if (o['jsonrpc'] !== '2.0' || o['id'] !== id) return unusable('bad envelope or id');
  if ('error' in o) {
    const err = o['error'];
    const fields = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : {};
    const code = typeof fields['code'] === 'number' ? fields['code'] : 0;
    throw new JsonRpcError(code, reportsRevert(code, fields), reportsExecutionRevert(code, fields));
  }
  if (!('result' in o)) return unusable('missing result');
  return o['result'];
}

/**
 * Cross-checks one read against two independent endpoints and requires identical results.
 *
 * @remarks Use for high-value reads (block hash at a finalized height, manifest-adjacent calls).
 * Comparison is on canonical JSON of the `result`; any difference or failure on either side throws.
 *
 * @param a Primary client.
 * @param b Secondary client (must be on the same chain id).
 * @param method JSON-RPC method.
 * @param params Params.
 * @param signal Optional cancellation signal.
 * @returns The agreed result.
 * @throws {ChainAdapterError} `CHAIN_MISMATCH` for different chains, `RPC_FAILURE` on shared sources or disagreement, `ABORTED` on cancellation.
 */
export async function requestWithFallbackCheck(
  a: RpcClient,
  b: RpcClient,
  method: string,
  params: readonly unknown[],
  signal?: AbortSignal,
): Promise<unknown> {
  if (a.chainId !== b.chainId) return fail('CHAIN_MISMATCH', 'clients target different chains');
  const isAborted = (): boolean => signal?.aborted === true;
  if (isAborted()) return fail('ABORTED', 'request aborted');
  if (SUBMISSION.test(method)) return fail('RPC_FAILURE', 'cannot cross-check a transaction submission');
  if (sharesRpcSource(a, b)) return fail('RPC_FAILURE', 'independent RPC clients required');
  const ca = signal === undefined ? a : withSignal(a, signal);
  const cb = signal === undefined ? b : withSignal(b, signal);
  const [ra, rb] = await Promise.all([ca.request(method, params, signal), cb.request(method, params, signal)]);
  if (isAborted()) return fail('ABORTED', 'request aborted');
  if (stableStringify(ra) !== stableStringify(rb)) return fail('RPC_FAILURE', 'providers disagree');
  return ra;
}

const MAX_STABLE_STRINGIFY_DEPTH = 64;

function stableStringify(v: unknown, depth = 0): string {
  if (depth > MAX_STABLE_STRINGIFY_DEPTH) return fail('RPC_FAILURE', 'malformed response nesting');
  if (Array.isArray(v)) return `[${v.map((item) => stableStringify(item, depth + 1)).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k], depth + 1)}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Methods whose result is deterministic for a given block and safe to demand from two providers. */
export const DEFAULT_RECONCILED_METHODS: readonly string[] = Object.freeze([
  'eth_getCode',
  'eth_call',
  'eth_getBalance',
  'eth_getTransactionCount',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_getBlockByNumber',
  'eth_getLogs',
]);

/** Options for {@link createReconciledClient}. */
export interface ReconcileOptions {
  /** Methods that must return identical results from both providers. Default {@link DEFAULT_RECONCILED_METHODS}. */
  readonly methods?: readonly string[];
  /** Sleep used between the first disagreement and the single re-try (tip races). Default 1000 ms. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly retryDelayMs?: number;
}

/**
 * Wraps two verified clients so that every security-relevant read must be identical on both providers.
 *
 * @remarks Reads outside the reconciled set (`eth_blockNumber`, `eth_gasPrice`, `eth_sendRawTransaction`, ...) go to
 * the primary only. A disagreement is re-tried once after a short pause (providers may differ by one block at the
 * tip); a second disagreement throws `RPC_FAILURE: providers disagree`. This detects a single lying or omitting
 * provider (S3-14); it does not help when both providers are the same backend or collude.
 *
 * @param primary Primary client.
 * @param secondary Independent second client on the same chain.
 * @param opts Options.
 * @returns A client with the same interface.
 * @throws {ChainAdapterError} `CHAIN_MISMATCH` when the clients are on different chains, `RPC_FAILURE` for shared sources.
 */
export function createReconciledClient(primary: RpcClient, secondary: RpcClient, opts: ReconcileOptions = {}): RpcClient {
  if (primary.chainId !== secondary.chainId) return fail('CHAIN_MISMATCH', 'clients target different chains');
  if (sharesRpcSource(primary, secondary)) return fail('RPC_FAILURE', 'independent RPC clients required');
  const methods = new Set(opts.methods ?? DEFAULT_RECONCILED_METHODS);
  const sleep = opts.sleep ?? defaultSleep;
  const delay = opts.retryDelayMs ?? 1000;
  const request = async (method: string, params: readonly unknown[], signal?: AbortSignal): Promise<unknown> => {
    const isAborted = (): boolean => signal?.aborted === true;
    if (isAborted()) return fail('ABORTED', 'request aborted');
    // Both providers' requests (and the retry delay) are scoped to the caller's signal, so a cancel reaches both.
    const p = signal === undefined ? primary : withSignal(primary, signal);
    const q = signal === undefined ? secondary : withSignal(secondary, signal);
    if (!methods.has(method)) return p.request(method, params, signal);
    try {
      return await requestWithFallbackCheck(p, q, method, params, signal);
    } catch (e) {
      if (isAborted()) return fail('ABORTED', 'request aborted');
      if (!(e instanceof Error) || e.message !== 'RPC_FAILURE: providers disagree') throw e;
      await abortableSleep(sleep, delay, signal);
      return requestWithFallbackCheck(p, q, method, params, signal);
    }
  };
  rpcSources.set(request, [...new Set([...sourcesOf(primary), ...sourcesOf(secondary)])]);
  return clientFromRequest(primary.chainId, request);
}
