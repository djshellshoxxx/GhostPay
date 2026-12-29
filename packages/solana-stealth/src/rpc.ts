import { fail, SolanaStealthError } from './errors.js';
import type { BlockhashLifetime } from './tx.js';

/** Minimal JSON-RPC transport (injectable; tests use a mock). This package never sends transactions. */
export interface SolanaRpc {
  request(method: string, params: readonly unknown[], signal?: AbortSignal): Promise<unknown>;
}

/** Options of {@link createHttpRpc}. */
export interface HttpRpcOptions {
  /** `https://...`, or `http://` only for localhost / 127.0.0.1 (local validator). */
  readonly url: string;
  /** Injectable fetch (tests); defaults to global fetch. */
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /**
   * How often a read (a `get...` method) that the server answers with HTTP 429 is sent again, 0 to 10. Each time the
   * client first waits as long as the server asks, or 10 s when it does not say. Default 0. A send is never repeated.
   */
  readonly rateLimitRetries?: number;
}

/**
 * Wait after an HTTP 429 without a readable `Retry-After`. Public Solana servers count requests in windows of 10 s and
 * do not expose the header to web pages.
 */
const RATE_LIMIT_WAIT_S = 10;
const MAX_RATE_LIMIT_WAIT_S = 30;
const MAX_RATE_LIMIT_RETRIES = 10;

/** Milliseconds to wait for a `Retry-After` value in seconds (1 to 30 s), plus half a second so the window has passed. */
function rateLimitWaitMs(retryAfter: string | null): number {
  const s = retryAfter !== null && /^\d{1,6}$/.test(retryAfter) ? Number(retryAfter) : RATE_LIMIT_WAIT_S;
  return Math.min(Math.max(s, 1), MAX_RATE_LIMIT_WAIT_S) * 1000 + 500;
}

/** @internal Resolves after `ms`; an abort ends the wait at once with `ABORTED`. */
export function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SolanaStealthError('ABORTED'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (isAborted(signal)) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type ReviverContext = { source?: string } | undefined;

/** JSON parse that turns integers beyond 2^53 into bigint using the source text (V8 >= 11.4). */
export function parseJsonLossless(text: string): unknown {
  return JSON.parse(text, function reviver(this: unknown, _k: string, v: unknown, ctx?: ReviverContext) {
    if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) {
      if (ctx?.source === undefined || !/^-?\d+$/.test(ctx.source)) return fail('INVALID_RESPONSE');
      return BigInt(ctx.source);
    }
    return v;
  } as (this: unknown, key: string, value: unknown) => unknown);
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/** Largest response body read, in bytes: a hostile server must not make the tab buffer an unbounded body. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Private identity distinguishes our size refusal from an error supplied by injected transport code. */
const RESPONSE_LIMIT_FAILURE = new SolanaStealthError('INVALID_RESPONSE');

/** Cancellation is best effort; an injected stream must not delay a refusal. */
function cancelBody(body: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array> | null): void {
  try {
    void body?.cancel().catch(() => undefined);
  } catch {
    // An injected stream may also throw synchronously during cleanup.
  }
}

/** Bound fetch and each stream read even when an injected implementation ignores abort. */
function interruptible<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('RPC request aborted'));
    };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      void run().then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
        () => { signal.removeEventListener('abort', onAbort); reject(new Error('RPC request failed')); },
      );
    } catch {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('RPC request failed'));
    }
  });
}

/**
 * Reads the body as UTF-8 text through the byte cap: a declared `Content-Length` above it is refused unread, and the
 * download is cancelled as soon as the streamed bytes pass it.
 * @throws {SolanaStealthError} `INVALID_RESPONSE` past the cap; stream errors propagate as thrown.
 */
async function readCapped(res: Response, max: number, signal: AbortSignal): Promise<string> {
  if (Number(res.headers.get('content-length')) > max) {
    cancelBody(res.body);
    throw RESPONSE_LIMIT_FAILURE;
  }
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await interruptible(() => reader.read(), signal);
      if (done) { complete = true; break; }
      total += value.byteLength;
      if (total > max) throw RESPONSE_LIMIT_FAILURE;
      chunks.push(value);
    }
  } finally {
    if (!complete) cancelBody(reader);
    reader.releaseLock();
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * JSON-RPC 2.0 client over HTTP.
 *
 * @remarks No default endpoint: the caller must choose one (privacy: the RPC operator sees every
 * scanned signature and the scanner's IP). Response `id` must echo the request id. Bodies above 8 MiB
 * are refused while they stream.
 * @throws {SolanaStealthError} `INVALID_INPUT` (bad URL), `TRANSPORT_FAILURE`, `INVALID_RESPONSE`,
 * `RPC_ERROR`, `ABORTED`.
 */
export function createHttpRpc(opts: HttpRpcOptions): SolanaRpc {
  const rawUrl = opts.url;
  if (typeof rawUrl !== 'string') return fail('INVALID_INPUT');
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return fail('INVALID_INPUT');
  }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHost(url.hostname)))) {
    return fail('INVALID_INPUT');
  }
  if (url.username !== '' || url.password !== '' || rawUrl.includes('#')) return fail('INVALID_INPUT');
  const doFetch = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) return fail('INVALID_INPUT');
  const rateLimitRetries = opts.rateLimitRetries ?? 0;
  if (!Number.isInteger(rateLimitRetries) || rateLimitRetries < 0 || rateLimitRetries > MAX_RATE_LIMIT_RETRIES) return fail('INVALID_INPUT');
  let nextId = 1;
  /** One HTTP exchange: the JSON-RPC result, or with `mayWait` the time to wait when the server answers HTTP 429. */
  const exchange = async (
    method: string,
    params: readonly unknown[],
    signal: AbortSignal | undefined,
    mayWait: boolean,
  ): Promise<{ readonly result: unknown } | { readonly waitMs: number }> => {
    if (isAborted(signal)) return fail('ABORTED');
    const id = nextId++;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    let text: string;
    let received: Response | undefined;
    let refusal: { readonly httpStatus?: number } = {};
    try {
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      const res = await interruptible(() => doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        signal: controller.signal,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      }).then((value) => {
        received = value;
        if (controller.signal.aborted) cancelBody(value.body);
        return value;
      }), controller.signal);
      if (res.status === 429 && mayWait) {
        cancelBody(res.body);
        return { waitMs: rateLimitWaitMs(res.headers.get('retry-after')) };
      }
      if (!res.ok) {
        cancelBody(res.body);
        refusal = { httpStatus: res.status };
        return fail('TRANSPORT_FAILURE');
      }
      text = await readCapped(res, MAX_BODY_BYTES, controller.signal);
      if (controller.signal.aborted) return fail(isAborted(signal) ? 'ABORTED' : 'TRANSPORT_FAILURE');
    } catch (e) {
      controller.abort();
      // Abort can race the promise continuation after fetch has supplied an unread response.
      if (received !== undefined && !received.bodyUsed) cancelBody(received.body);
      if (isAborted(signal)) return fail('ABORTED');
      if (e === RESPONSE_LIMIT_FAILURE) return fail('INVALID_RESPONSE');
      throw new SolanaStealthError('TRANSPORT_FAILURE', refusal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
    let body: unknown;
    try {
      body = parseJsonLossless(text);
    } catch {
      return fail('INVALID_RESPONSE');
    }
    if (typeof body !== 'object' || body === null) return fail('INVALID_RESPONSE');
    const b = body as { id?: unknown; result?: unknown; error?: unknown };
    if (b.id !== id) return fail('INVALID_RESPONSE');
    if (b.error !== undefined && b.error !== null) {
      const rpcCode = (b.error as { code?: unknown }).code;
      throw new SolanaStealthError('RPC_ERROR', Number.isSafeInteger(rpcCode) ? { rpcCode: rpcCode as number } : {});
    }
    if (!('result' in b)) return fail('INVALID_RESPONSE');
    return { result: b.result };
  };
  return {
    async request(method, params, signal) {
      const retries = method.startsWith('get') ? rateLimitRetries : 0;
      for (let attempt = 0; ; attempt++) {
        const answer = await exchange(method, params, signal, attempt < retries);
        if ('result' in answer) return answer.result;
        await pause(answer.waitMs, signal);
      }
    },
  };
}

/** Server error number for "minimum context slot has not been reached". */
const MIN_CONTEXT_SLOT_NOT_REACHED = -32016;

/** Whether the server refused a request because it has not reached the slot that the request needs. */
export function isServerBehind(e: unknown): boolean {
  return e instanceof SolanaStealthError && e.rpcCode === MIN_CONTEXT_SLOT_NOT_REACHED;
}

/** Server error number for a transaction signature that it does not know. */
const TRANSACTION_NOT_FOUND = -32020;

/** Whether the server does not know the signature that a request starts from. */
export function isUnknownSignature(e: unknown): boolean {
  return e instanceof SolanaStealthError && e.rpcCode === TRANSACTION_NOT_FOUND;
}

/** Server error numbers for a node that is unhealthy and for long-term storage that cannot be reached. */
const TEMPORARY_ERRORS: readonly (number | undefined)[] = [-32005, -32019];

/** Whether the same request can succeed a little later on the same server. */
export function isTemporaryRefusal(e: unknown): boolean {
  return e instanceof SolanaStealthError && TEMPORARY_ERRORS.includes(e.rpcCode);
}

const U64_MAX = (1n << 64n) - 1n;

/** @internal number|bigint -> bigint, non-negative integer only. */
export function toU64(v: unknown): bigint {
  if (typeof v === 'bigint' && v >= 0n && v <= U64_MAX) return v;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  return fail('INVALID_RESPONSE');
}

function obj(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail('INVALID_RESPONSE');
  return v as Record<string, unknown>;
}

function str(v: unknown): string {
  if (typeof v !== 'string') return fail('INVALID_RESPONSE');
  return v;
}

/** RPC commitment level. */
export type Commitment = 'processed' | 'confirmed' | 'finalized';

/** `getLatestBlockhash`. */
export async function getLatestBlockhash(
  rpc: SolanaRpc,
  commitment: Commitment = 'finalized',
  signal?: AbortSignal,
): Promise<BlockhashLifetime> {
  const r = obj(await rpc.request('getLatestBlockhash', [{ commitment }], signal));
  const value = obj(r['value']);
  return { blockhash: str(value['blockhash']), lastValidBlockHeight: toU64(value['lastValidBlockHeight']) };
}

/** `getMinimumBalanceForRentExemption(dataLength)`. */
export async function getMinimumBalanceForRentExemption(
  rpc: SolanaRpc,
  dataLength: number,
  signal?: AbortSignal,
): Promise<bigint> {
  if (!Number.isSafeInteger(dataLength) || dataLength < 0) return fail('INVALID_INPUT');
  return toU64(await rpc.request('getMinimumBalanceForRentExemption', [dataLength], signal));
}

/** `getSlot`. */
export async function getSlot(
  rpc: SolanaRpc,
  commitment: Commitment = 'finalized',
  signal?: AbortSignal,
): Promise<bigint> {
  return toU64(await rpc.request('getSlot', [{ commitment }], signal));
}

/** A slot as a JSON number; slots beyond 2^53 do not exist. */
function slotParam(slot: bigint): number {
  if (typeof slot !== 'bigint' || slot < 0n || slot > BigInt(Number.MAX_SAFE_INTEGER)) return fail('INVALID_INPUT');
  return Number(slot);
}

/** `getBlocks`: slots from `from` to `to` (inclusive) that hold a finalized block, oldest first. */
export async function getBlocks(rpc: SolanaRpc, from: bigint, to: bigint, signal?: AbortSignal): Promise<bigint[]> {
  const r = await rpc.request('getBlocks', [slotParam(from), slotParam(to), { commitment: 'finalized' }], signal);
  if (!Array.isArray(r)) return fail('INVALID_RESPONSE');
  return r.map(toU64);
}

/** `getBlock` with signatures only: the transaction signatures of a finalized block, in block order. */
export async function getBlockSignatures(rpc: SolanaRpc, slot: bigint, signal?: AbortSignal): Promise<string[]> {
  const cfg = { transactionDetails: 'signatures', rewards: false, commitment: 'finalized', maxSupportedTransactionVersion: 1 };
  const r = await rpc.request('getBlock', [slotParam(slot), cfg], signal);
  return r === null ? [] : strArray(obj(r)['signatures']);
}

/** `getFirstAvailableBlock`: the oldest slot whose block the server still keeps. */
export async function getFirstAvailableBlock(rpc: SolanaRpc, signal?: AbortSignal): Promise<bigint> {
  return toU64(await rpc.request('getFirstAvailableBlock', [], signal));
}

/** One `getSignaturesForAddress` entry. */
export interface SignatureInfo {
  readonly signature: string;
  readonly slot: bigint;
  readonly failed: boolean;
  /**
   * The memo text the server lists, each memo as `[<bytes>] <text>`, joined with `; `. `null`: the server says that
   * the transaction has no memo. `undefined`: the server sent no usable memo field.
   */
  readonly memo: string | null | undefined;
}

/**
 * `getSignaturesForAddress` (newest first). With `minContextSlot` a server that has not reached that slot answers with an
 * error ({@link isServerBehind}) instead of a list without the newest entries.
 */
export async function getSignaturesForAddress(
  rpc: SolanaRpc,
  address: string,
  opts: { readonly before?: string; readonly limit: number; readonly commitment?: Commitment; readonly minContextSlot?: bigint },
  signal?: AbortSignal,
): Promise<SignatureInfo[]> {
  const before = opts.before;
  const cfg: Record<string, unknown> = { limit: opts.limit, commitment: opts.commitment ?? 'finalized' };
  if (before !== undefined) cfg['before'] = before;
  if (opts.minContextSlot !== undefined) cfg['minContextSlot'] = slotParam(opts.minContextSlot);
  const r = await rpc.request('getSignaturesForAddress', [address, cfg], signal);
  if (!Array.isArray(r)) return fail('INVALID_RESPONSE');
  return r.map((e) => {
    const o = obj(e);
    const memo = o['memo'];
    return {
      signature: str(o['signature']),
      slot: toU64(o['slot']),
      failed: o['err'] != null,
      memo: typeof memo === 'string' || memo === null ? memo : undefined,
    };
  });
}

/** Parsed subset of a `getTransaction` (encoding `json`) response. */
export interface RpcTransaction {
  readonly slot: bigint;
  readonly signature: string;
  readonly failed: boolean;
  /** Static keys followed by loaded writable then readonly keys (v0 lookup tables). */
  readonly accountKeys: readonly string[];
  readonly instructions: readonly {
    readonly programIdIndex: number;
    readonly accounts: readonly number[];
    /** base58 instruction data. */
    readonly data: string;
  }[];
  readonly preBalances: readonly bigint[];
  readonly postBalances: readonly bigint[];
  readonly postTokenBalances: readonly TokenBalance[];
  readonly preTokenBalances: readonly TokenBalance[];
}

/** Token balance entry (`uiTokenAmount.amount` as bigint). */
export interface TokenBalance {
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner: string | undefined;
  readonly amount: bigint;
}

function strArray(v: unknown): string[] {
  if (!Array.isArray(v)) return fail('INVALID_RESPONSE');
  return v.map(str);
}

function index(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 255) return fail('INVALID_RESPONSE');
  return v;
}

function tokenBalances(v: unknown): TokenBalance[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return fail('INVALID_RESPONSE');
  return v.map((e) => {
    const o = obj(e);
    const ui = obj(o['uiTokenAmount']);
    const amt = str(ui['amount']);
    if (!/^\d{1,20}$/.test(amt)) return fail('INVALID_RESPONSE');
    const amount = BigInt(amt);
    if (amount > U64_MAX) return fail('INVALID_RESPONSE');
    return {
      accountIndex: index(o['accountIndex']),
      mint: str(o['mint']),
      owner: o['owner'] === undefined ? undefined : str(o['owner']),
      amount,
    };
  });
}

/**
 * `getTransaction(signature, {encoding:'json', maxSupportedTransactionVersion: 1})`; `null` if unknown. Version 1
 * transactions exist on public devnet and have the same fields here; with 0 the server refuses them (-32015).
 */
export async function getTransaction(
  rpc: SolanaRpc,
  signature: string,
  commitment: Commitment = 'finalized',
  signal?: AbortSignal,
): Promise<RpcTransaction | null> {
  const r = await rpc.request(
    'getTransaction',
    [signature, { encoding: 'json', commitment, maxSupportedTransactionVersion: 1 }],
    signal,
  );
  if (r === null) return null;
  const o = obj(r);
  const tx = obj(o['transaction']);
  const msg = obj(tx['message']);
  const meta = obj(o['meta']);
  const loaded = meta['loadedAddresses'] == null ? undefined : obj(meta['loadedAddresses']);
  const accountKeys = [
    ...strArray(msg['accountKeys']),
    ...(loaded === undefined ? [] : [...strArray(loaded['writable']), ...strArray(loaded['readonly'])]),
  ];
  const ixRaw = msg['instructions'];
  if (!Array.isArray(ixRaw)) return fail('INVALID_RESPONSE');
  const instructions = ixRaw.map((e) => {
    const i = obj(e);
    const accounts = i['accounts'];
    if (!Array.isArray(accounts)) return fail('INVALID_RESPONSE');
    return {
      programIdIndex: index(i['programIdIndex']),
      accounts: accounts.map(index),
      data: str(i['data']),
    };
  });
  const bal = (v: unknown): bigint[] => {
    if (!Array.isArray(v)) return fail('INVALID_RESPONSE');
    return v.map(toU64);
  };
  const sigs = strArray(tx['signatures']);
  if (sigs[0] === undefined || sigs[0] !== signature) return fail('INVALID_RESPONSE');
  return {
    slot: toU64(o['slot']),
    signature,
    failed: meta['err'] != null,
    accountKeys,
    instructions,
    preBalances: bal(meta['preBalances']),
    postBalances: bal(meta['postBalances']),
    preTokenBalances: tokenBalances(meta['preTokenBalances']),
    postTokenBalances: tokenBalances(meta['postTokenBalances']),
  };
}
