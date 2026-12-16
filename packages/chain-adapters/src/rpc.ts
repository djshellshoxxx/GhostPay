import type { ChainConfig } from './config/chains.js';
import { ChainAdapterError, fail, type RpcFailureInfo } from './errors.js';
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
  send(
    url: string,
    body: string,
    init: { readonly timeoutMs: number; readonly maxBytes: number; readonly signal?: AbortSignal },
  ): Promise<string>;
}

/** Per-request options for {@link RpcClient.request} and the typed helpers. */
export interface RpcRequestOptions {
  /** Cancels the request, its waits between retries and any chain re-check it triggered. */
  readonly signal?: AbortSignal | undefined;
  /** Overrides the client's per-attempt deadline for this request (finite and positive, else ignored). */
  readonly timeoutMs?: number | undefined;
}

/**
 * What {@link RpcClient.request} accepts as its third argument: a bare `AbortSignal` (the shape other GhostPay RPC
 * surfaces already use, e.g. `request(method, params, signal?)`), or an options object.
 */
export type RpcRequestInit = AbortSignal | RpcRequestOptions;

function isAbortSignal(v: RpcRequestInit): v is AbortSignal {
  return typeof (v as { aborted?: unknown }).aborted === 'boolean' && typeof (v as { addEventListener?: unknown }).addEventListener === 'function';
}

function requestOptions(init: RpcRequestInit | undefined): RpcRequestOptions {
  if (init === undefined) return {};
  return isAbortSignal(init) ? { signal: init } : init;
}

/** Thrown by transports for non-2xx statuses. `retryable` is true for 429 and 5xx. */
export class RpcHttpError extends Error {
  public readonly status: number;
  /** Milliseconds from the `Retry-After` header when the server sent a usable one; see {@link parseRetryAfter}. */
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

/** Options for {@link validateRpcUrl}. */
export interface UrlOptions {
  /** Permit `http://localhost`, `http://127.0.0.1` and `http://[::1]` (development only). */
  readonly allowInsecureLocalhost?: boolean;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validates an RPC endpoint URL.
 *
 * @remarks Accepts `https:` and `wss:`; `http:`/`ws:` only for loopback hosts with the explicit flag.
 * Rejects credentials in the userinfo (they leak into logs and referrers), fragments, empty hosts and
 * other schemes.
 *
 * @param raw URL string.
 * @param opts Options.
 * @returns The normalized URL string.
 * @throws {ChainAdapterError} `RPC_URL_REJECTED`; messages never echo the URL.
 */
export function validateRpcUrl(raw: string, opts: UrlOptions = {}): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return fail('RPC_URL_REJECTED', 'not a valid URL');
  }
  if (u.username !== '' || u.password !== '') return fail('RPC_URL_REJECTED', 'credentials in URL are not allowed');
  if (u.hash !== '') return fail('RPC_URL_REJECTED', 'fragment not allowed');
  if (u.hostname === '') return fail('RPC_URL_REJECTED', 'empty host');
  if (u.protocol === 'https:' || u.protocol === 'wss:') return u.toString();
  if ((u.protocol === 'http:' || u.protocol === 'ws:') && opts.allowInsecureLocalhost === true && LOCAL_HOSTS.has(u.hostname)) {
    return u.toString();
  }
  return fail('RPC_URL_REJECTED', 'only https/wss (or explicit localhost opt-in) allowed');
}

const MAX_RETRY_AFTER_MS = 24 * 3_600_000;
const IMF_DATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Reads a `Retry-After` header value (RFC 9110 section 10.2.3): whole delta-seconds or an HTTP-date.
 *
 * @remarks Anything else (negative, fractional, exponent or hex forms, non-GMT dates, a date already past, text) is
 * ignored rather than guessed at: the server is untrusted and the result only ever lengthens a wait. The result is
 * capped at 24 h.
 *
 * @param value Raw header value, or null when absent.
 * @param nowMs Current time in ms since the epoch (for the date form).
 * @returns Milliseconds to wait, or undefined when there is no usable value.
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  if (/^\d{1,9}$/.test(v)) return Math.min(Number(v) * 1000, MAX_RETRY_AFTER_MS);
  if (!IMF_DATE.test(v)) return undefined;
  const at = Date.parse(v);
  if (!Number.isFinite(at) || !Number.isFinite(nowMs)) return undefined;
  const delta = Math.floor(at - nowMs);
  return delta > 0 ? Math.min(delta, MAX_RETRY_AFTER_MS) : undefined;
}

function readRetryAfter(res: Response): number | undefined {
  try {
    return parseRetryAfter(res.headers.get('retry-after'), Date.now());
  } catch {
    return undefined;
  }
}

function callerAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function transportFailure(kind: RpcFailureInfo['kind']): ChainAdapterError {
  return new ChainAdapterError('RPC_FAILURE', kind === 'cancelled' ? 'cancelled' : 'transport error or timeout', {
    failure: { kind, attempts: 1, outcomeUnknown: false },
  });
}

/** True when `e` is the error a caller-initiated abort produces (never a reason to doubt the endpoint). */
export function isRpcCancelled(e: unknown): boolean {
  return e instanceof Error && e.name === 'ChainAdapterError' && (e as ChainAdapterError).failure?.kind === 'cancelled';
}

/**
 * Whether `method` hands a transaction to the node. Such a request is never sent twice by this client: after a
 * timeout, a dropped connection or an HTTP error the node may already have accepted it, so the only safe next step is
 * to look the transaction up by hash or nonce. Covers `eth_send*` (raw, user operation, conditional, private) and
 * `personal_send*`.
 */
export function isSubmissionMethod(method: string): boolean {
  return /^(?:eth|personal|wallet)_send/i.test(method);
}

/** Default transport on top of global `fetch`: HTTP(S) only, streamed size cap, abort-based timeout, caller abort. */
export const fetchTransport: RpcTransport = {
  async send(url, body, init) {
    if (!url.startsWith('https:') && !url.startsWith('http:')) return fail('RPC_URL_REJECTED', 'fetch transport needs http(s)');
    if (callerAborted(init.signal)) throw transportFailure('cancelled');
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, init.timeoutMs);
    const onCallerAbort = (): void => { ctl.abort(); };
    init.signal?.addEventListener('abort', onCallerAbort, { once: true });
    try {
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
      if (!res.ok) throw new RpcHttpError(res.status, readRetryAfter(res));
      if (res.body === null) return fail('RPC_FAILURE', 'empty body');
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > init.maxBytes) {
          await reader.cancel();
          return fail('RESPONSE_TOO_LARGE', 'response exceeds cap');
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
    } catch (e) {
      if (e instanceof RpcHttpError || (e instanceof Error && e.name === 'ChainAdapterError')) throw e;
      // Only our own timer is a timeout; a caller abort is a cancellation; anything else (DNS, refused or reset
      // connection, proxy, TLS, CORS) looks the same to a browser and is reported as one network failure.
      throw transportFailure(timedOut ? 'timeout' : callerAborted(init.signal) ? 'cancelled' : 'network');
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener('abort', onCallerAbort);
    }
  },
};

/** Client options. */
export interface ClientOptions extends UrlOptions {
  readonly transport?: RpcTransport;
  /** Per-request timeout, default 10 000 ms. */
  readonly timeoutMs?: number;
  /** Response size cap in bytes, default 2 MiB. */
  readonly maxResponseBytes?: number;
  /** Retries after the first attempt, default 2 (max 5). */
  readonly retries?: number;
  /** Base back-off in ms, default 200. */
  readonly baseDelayMs?: number;
  /** Injected sleep (tests). */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Injected uniform random in [0,1) for jitter (tests). Default: Web Crypto. */
  readonly random?: () => number;
  /**
   * Re-verify `eth_chainId` when this many ms have passed since the last check, and always after any failed request
   * (a reconnect). Default 60 000; `0` disables the periodic check (the check after a failure stays on).
   */
  readonly chainRecheckMs?: number;
  /** Injected clock in ms (tests). Default `Date.now`. */
  readonly now?: () => number;
  /** Upper bound of one jittered back-off wait in ms, default 30 000. The wait is `random * min(maxDelayMs, baseDelayMs * 2^attempt)`. */
  readonly maxDelayMs?: number;
  /**
   * Longest `Retry-After` the client waits out, in ms, default 30 000. A longer request is not retried: the error
   * reports the server's figure (`failure.retryAfterMs`) so the caller can tell the person when to try again.
   */
  readonly maxRetryAfterMs?: number;
  /** Cancels the initial `eth_chainId` verification in {@link createClient}. Later requests take their own signal. */
  readonly signal?: AbortSignal;
}

/** Verified JSON-RPC client bound to one chain. */
export interface RpcClient {
  readonly chainId: number;
  /**
   * Generic request; returns the `result` field. Transaction submissions (see {@link isSubmissionMethod}) are sent at
   * most once; every other method follows the retry policy of {@link createClient}.
   */
  request(method: string, params: readonly unknown[], options?: RpcRequestInit): Promise<unknown>;
  blockNumber(options?: RpcRequestInit): Promise<bigint>;
  getBlock(number: bigint, options?: RpcRequestInit): Promise<BlockRef | null>;
  getLogs(filter: LogFilter, options?: RpcRequestInit): Promise<readonly RpcLog[]>;
}

function cryptoRandom(): number {
  const b = new Uint32Array(1);
  crypto.getRandomValues(b);
  return (b[0] as number) / 2 ** 32;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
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

/**
 * Creates a client and verifies `eth_chainId` against `chain` before returning (fail closed).
 *
 * @remarks Retries (bounded, full-jitter exponential back-off) only on transport failures,
 * retryable HTTP statuses and JSON-RPC rate-limit errors (-32005, -32097); never on malformed
 * responses. Responses larger than the cap, batch responses and id mismatches are rejected.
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
  const timeoutMs = positiveOr(opts.timeoutMs, 10_000);
  const maxBytes = opts.maxResponseBytes ?? 2 * 1024 * 1024;
  const requestedRetries = opts.retries ?? 2;
  // NaN would make `attempt >= retries` never true (unbounded loop): treat any non-finite value as 0.
  const retries = Number.isFinite(requestedRetries) ? Math.min(Math.max(requestedRetries, 0), 5) : 0;
  const base = nonNegativeOr(opts.baseDelayMs, 200);
  const maxDelay = nonNegativeOr(opts.maxDelayMs, 30_000);
  const maxRetryAfter = nonNegativeOr(opts.maxRetryAfterMs, 30_000);
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? cryptoRandom;
  let nextId = 1;

  const recheckMs = opts.chainRecheckMs ?? 60_000;
  const clock = opts.now ?? Date.now;
  let lastChainCheck = clock();
  let dirty = false;
  let failureGeneration = 0;

  /** Wait before the next attempt, or undefined when this failure must not be retried (or must not be waited out). */
  function nextWait(e: unknown, attempt: number): number | undefined {
    if (!isRetryable(e)) return undefined;
    const jittered = Math.floor(random() * Math.min(maxDelay, base * 2 ** attempt));
    const asked = e instanceof RpcHttpError ? e.retryAfterMs : undefined;
    if (asked === undefined) return jittered;
    // The server's figure is a floor, never shortened. One that is longer than a person should be made to wait stops
    // the retry instead: hammering a limiter that said "later" only extends the limit.
    return asked > maxRetryAfter ? undefined : Math.max(jittered, asked);
  }

  async function rawRequest(
    method: string,
    params: readonly unknown[],
    ro: RpcRequestOptions = {},
  ): Promise<{ readonly value: unknown; readonly generation: number }> {
    const id = nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    // A submission may already have reached the node when a failure is reported: resending it is not this layer's call.
    const submission = isSubmissionMethod(method);
    const maxRetries = submission ? 0 : retries;
    const deadline = positiveOr(ro.timeoutMs, timeoutMs);
    let reconnect = false;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(ro.signal);
      // This flag belongs to this request: another concurrent chain check must not erase its recovery requirement.
      // Chain-id requests perform their own bounded retries and never recursively verify themselves.
      if (reconnect && method !== 'eth_chainId') {
        await checkChain(ro.signal);
        reconnect = false;
      }
      const generation = failureGeneration;
      try {
        const sent = transport.send(target, body, { timeoutMs: deadline, maxBytes, ...(ro.signal === undefined ? {} : { signal: ro.signal }) });
        const text = await raceAbort(sent, ro.signal);
        if (text.length > maxBytes) return fail('RESPONSE_TOO_LARGE', 'response exceeds cap');
        return { value: parseResponse(text, id), generation };
      } catch (e) {
        const cancelled = isRpcCancelled(e);
        // A transport-level failure may mean a reconnect to a different backend: re-verify the chain before trusting
        // more. A JSON-RPC error object proves the same node answered, and a caller's own cancel proves nothing about
        // the backend, so neither does.
        if (!(e instanceof JsonRpcError) && !cancelled) {
          dirty = true;
          reconnect = true;
          failureGeneration++;
        }
        const wait = cancelled ? undefined : nextWait(e, attempt);
        if (attempt >= maxRetries || wait === undefined) return rethrow(e, { attempts: attempt + 1, submission });
        await raceAbort(sleep(wait), ro.signal);
      }
    }
  }

  async function checkChain(signal?: AbortSignal): Promise<void> {
    const response = await rawRequest('eth_chainId', [], { signal });
    const reported = parseQuantity(response.value);
    if (reported !== BigInt(chain.chainId)) return fail('CHAIN_MISMATCH', 'endpoint reports a different chain id');
    // A response from a check started before another request lost its connection cannot clear that failure.
    if (response.generation !== failureGeneration) return fail('RPC_FAILURE', 'connection changed during chain verification');
    lastChainCheck = clock();
    dirty = false;
  }

  /** Every request after the first connect is preceded by a chain id re-check when stale or after a failure. */
  async function guarded(method: string, params: readonly unknown[], init?: RpcRequestInit): Promise<unknown> {
    const ro = requestOptions(init);
    throwIfAborted(ro.signal);
    if (method !== 'eth_chainId' && (dirty || (recheckMs > 0 && clock() - lastChainCheck >= recheckMs))) await checkChain(ro.signal);
    return (await rawRequest(method, params, ro)).value;
  }

  const client = clientFromRequest(chain.chainId, guarded);
  await checkChain(opts.signal);
  dirty = false;
  return client;
}

function positiveOr(v: number | undefined, fallback: number): number {
  return v !== undefined && Number.isFinite(v) && v > 0 ? v : fallback;
}

function nonNegativeOr(v: number | undefined, fallback: number): number {
  return v !== undefined && Number.isFinite(v) && v >= 0 ? v : fallback;
}

function cancelledError(attempts: number): ChainAdapterError {
  return new ChainAdapterError('RPC_FAILURE', 'cancelled', { failure: { kind: 'cancelled', attempts, outcomeUnknown: false } });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw cancelledError(0);
}

/** Settles with `p`, or rejects as soon as `signal` aborts (a transport that ignores the signal cannot stall a cancel). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(cancelledError(1)); };
    if (signal.aborted) {
      // The caller left while `p` was being created: its eventual failure is already answered by the cancel.
      p.catch(() => undefined);
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e instanceof Error ? e : new Error('transport failure')); },
    );
  });
}

/** Builds the typed client surface on top of a raw `request` function. */
function clientFromRequest(chainId: number, request: RpcClient['request']): RpcClient {
  return {
    chainId,
    request,
    async blockNumber(options) {
      return parseQuantity(await request('eth_blockNumber', [], options));
    },
    async getBlock(number, options) {
      const r = await request('eth_getBlockByNumber', [toQuantity(number), false], options);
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
    async getLogs(f, options) {
      const r = await request('eth_getLogs', [
        { address: f.address, topics: f.topics, fromBlock: toQuantity(f.fromBlock), toBlock: toQuantity(f.toBlock) },
      ], options);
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
}

/** @internal Normalizes every failure into a ChainAdapterError, adding the sanitized facts of {@link RpcFailureInfo}. */
function rethrow(e: unknown, ctx: { readonly attempts: number; readonly submission: boolean }): never {
  const info = (kind: RpcFailureInfo['kind'], extra: { readonly httpStatus?: number; readonly retryAfterMs?: number } = {}, node = false): RpcFailureInfo => ({
    kind,
    ...(extra.httpStatus === undefined ? {} : { httpStatus: extra.httpStatus }),
    ...(extra.retryAfterMs === undefined ? {} : { retryAfterMs: extra.retryAfterMs }),
    attempts: ctx.attempts,
    // A JSON-RPC error object is the node's own answer to this call. Anything else about a submission proves nothing.
    outcomeUnknown: ctx.submission && !node,
  });
  if (e instanceof Error && e.name === 'ChainAdapterError') {
    const err = e as ChainAdapterError;
    // Only transport and response-shape failures gain the facts; URL and chain-identity refusals stay as they were.
    if (err.code !== 'RPC_FAILURE' && err.code !== 'RESPONSE_TOO_LARGE') throw err;
    const kind = err.failure?.kind ?? (err.message.startsWith('RPC_FAILURE: transport') ? 'network' : 'invalid-response');
    const detail = err.message.slice(err.code.length + 2);
    throw new ChainAdapterError(err.code, detail, {
      reverted: err.reverted, executionReverted: err.executionReverted,
      failure: info(kind, { ...(err.failure?.httpStatus === undefined ? {} : { httpStatus: err.failure.httpStatus }), ...(err.failure?.retryAfterMs === undefined ? {} : { retryAfterMs: err.failure.retryAfterMs }) }),
    });
  }
  if (e instanceof RpcHttpError) {
    throw new ChainAdapterError('RPC_FAILURE', `http status ${String(e.status)}`, {
      failure: info(e.status === 429 ? 'rate-limited' : 'http', { httpStatus: e.status, ...(e.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs }) }),
    });
  }
  if (e instanceof JsonRpcError) {
    throw new ChainAdapterError('RPC_FAILURE', `json-rpc error ${String(e.rpcCode)}`, {
      reverted: e.reverted, executionReverted: e.executionReverted,
      failure: info(e.rpcCode === -32005 || e.rpcCode === -32097 ? 'rate-limited' : 'rpc-error', {}, true),
    });
  }
  throw new ChainAdapterError('RPC_FAILURE', 'transport failure', { failure: info('network') });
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
  if (e instanceof JsonRpcError) return e.rpcCode === -32005 || e.rpcCode === -32097;
  // Transport-level ChainAdapterError RPC_FAILURE (timeout / network) is retryable; size/shape errors and a caller's
  // cancellation are not.
  if (e instanceof Error && e.name === 'ChainAdapterError') return e.message.startsWith('RPC_FAILURE: transport');
  return true; // unknown thrown value from a custom transport: treat as transport failure
}

function parseResponse(text: string, id: number): unknown {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return fail('RPC_FAILURE', 'response is not JSON');
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return fail('RPC_FAILURE', 'response is not an object');
  const o = j as Record<string, unknown>;
  if (o['jsonrpc'] !== '2.0' || o['id'] !== id) return fail('RPC_FAILURE', 'bad envelope or id');
  if ('error' in o) {
    const err = o['error'];
    const fields = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : {};
    const code = typeof fields['code'] === 'number' ? fields['code'] : 0;
    throw new JsonRpcError(code, reportsRevert(code, fields), reportsExecutionRevert(code, fields));
  }
  if (!('result' in o)) return fail('RPC_FAILURE', 'missing result');
  return o['result'];
}

/**
 * Cross-checks one request against two independent endpoints and requires identical results.
 *
 * @remarks Use for high-value reads (block hash at a finalized height, manifest-adjacent calls).
 * Comparison is on canonical JSON of the `result`; any difference or failure on either side throws.
 *
 * @param a Primary client.
 * @param b Secondary client (must be on the same chain id).
 * @param method JSON-RPC method.
 * @param params Params.
 * @returns The agreed result.
 * @throws {ChainAdapterError} `CHAIN_MISMATCH` for different chains, `RPC_FAILURE` on disagreement.
 */
export async function requestWithFallbackCheck(
  a: RpcClient,
  b: RpcClient,
  method: string,
  params: readonly unknown[],
  options?: RpcRequestInit,
): Promise<unknown> {
  if (a.chainId !== b.chainId) return fail('CHAIN_MISMATCH', 'clients target different chains');
  const [ra, rb] = await Promise.all([a.request(method, params, options), b.request(method, params, options)]);
  if (stableStringify(ra) !== stableStringify(rb)) return fail('RPC_FAILURE', 'providers disagree');
  return ra;
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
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
 * @throws {ChainAdapterError} `CHAIN_MISMATCH` when the clients are on different chains.
 */
export function createReconciledClient(primary: RpcClient, secondary: RpcClient, opts: ReconcileOptions = {}): RpcClient {
  if (primary.chainId !== secondary.chainId) return fail('CHAIN_MISMATCH', 'clients target different chains');
  const methods = new Set(opts.methods ?? DEFAULT_RECONCILED_METHODS);
  const sleep = opts.sleep ?? defaultSleep;
  const delay = opts.retryDelayMs ?? 1000;
  const request = async (method: string, params: readonly unknown[], options?: RpcRequestInit): Promise<unknown> => {
    if (!methods.has(method)) return primary.request(method, params, options);
    try {
      return await requestWithFallbackCheck(primary, secondary, method, params, options);
    } catch (e) {
      if (!(e instanceof Error) || e.message !== 'RPC_FAILURE: providers disagree') throw e;
      await sleep(delay);
      return requestWithFallbackCheck(primary, secondary, method, params, options);
    }
  };
  return clientFromRequest(primary.chainId, request);
}
