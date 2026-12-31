import { parseStrictJson } from '@ghostpay/invoice-schema';
import { normalizeHttpUrl } from './builder.js';
import { SdkAbortedError, SdkConfigError, SdkHttpError, SdkInputError, SdkNetworkError, SdkResponseError } from './errors.js';
import type { TypedEmitter } from './events.js';

interface FetchReply {
  readonly status: number;
  readonly ok: boolean;
  readonly redirected?: boolean;
  readonly headers?: Pick<Headers, 'get'>;
  readonly body?: ReadableStream<Uint8Array> | null;
  readonly text: () => Promise<string>;
}

/** Native fetch responses support incremental reads. Text-only injected adapters must bound their own reads. */
export type FetchLike = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: 'error';
    credentials?: 'omit';
    referrerPolicy?: 'no-referrer';
    cache?: 'no-store';
  },
) => Promise<FetchReply>;

/** Historical character ceiling. The response must also fit in one MiB of UTF-8. */
export const MAX_RESPONSE_CHARS = 1_048_576;
const MAX_RESPONSE_BYTES = MAX_RESPONSE_CHARS;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Matches `validateInvoice` and `schemas.ts` (`9999-12-31T23:59:59Z`). */
const MAX_INVOICE_TIME = 253_402_300_799;

export type InvoiceState = 'pending' | 'partial' | 'paid' | 'over' | 'expired';
const STATES: readonly string[] = ['pending', 'partial', 'paid', 'over', 'expired'];

/** Public, non-secret invoice facts a merchant may register for status tracking. The fragment is never sent. */
export interface RegisterInvoiceRequest {
  /** 32 lowercase hex chars (the invoice nonce). */
  readonly nonce: string;
  readonly chainId: number;
  readonly currency: string;
  /** Fiat minor units as a decimal string. */
  readonly minorUnits: string;
  readonly expiresAt: number;
}

export interface InvoiceStatus {
  readonly nonce: string;
  readonly state: InvoiceState;
  /** Fiat minor units received, decimal string. */
  readonly receivedMinorUnits: string;
  readonly updatedAt: number;
}

export interface PaymentRecord {
  readonly id: string;
  readonly txHash: string;
  readonly amountMinorUnits: string;
  readonly confirmations: number;
  readonly detectedAt: number;
}

export interface Health {
  readonly status: 'ok';
  readonly version: string;
}

export interface MerchantApi {
  health(options?: CallOptions): Promise<Health>;
  registerInvoice(request: RegisterInvoiceRequest, options?: CallOptions): Promise<InvoiceStatus>;
  getInvoiceStatus(nonce: string, options?: CallOptions): Promise<InvoiceStatus>;
  listPayments(nonce: string, options?: CallOptions): Promise<readonly PaymentRecord[]>;
}

export interface CallOptions {
  readonly signal?: AbortSignal;
}

export interface MerchantConfig {
  readonly baseUrl: string | undefined;
  readonly fetch: FetchLike | undefined;
  readonly apiKey: string | undefined;
  readonly nowMs: () => number;
  readonly emitter: TypedEmitter;
}

const NONCE_RE = /^[0-9a-f]{32}$/;
const DEC_RE = /^(?:0|[1-9][0-9]{0,29})$/;
const HASH_RE = /^0x[0-9a-f]{64}$/;

/** Normalizes and validates a merchant API base URL. https required except for loopback hosts. */
export function normalizeBaseUrl(raw: string): string {
  const url = normalizeHttpUrl(raw);
  if (url === undefined || raw.includes('?')) throw new SdkConfigError('invalid API base URL');
  return url.replace(/\/+$/, '');
}

/** Fire-and-forget cancellation so an unresponsive stream can never stall cleanup or abort handling. */
function discard(body: { cancel?: () => Promise<void> } | null | undefined): void {
  if (typeof body?.cancel !== 'function') return;
  try {
    void body.cancel().catch(() => undefined);
  } catch {
    /* Cancellation must not mask the original failure. */
  }
}

/** Bound the decoded response even for chunked, compressed, or incorrectly declared content. */
async function readResponse(res: FetchReply, signal: AbortSignal | undefined): Promise<string> {
  const body = res.body;
  const aborted = (): boolean => signal?.aborted === true;
  let length: unknown = null;
  try {
    const headers = res.headers;
    if (headers !== null && headers !== undefined && typeof headers.get === 'function') {
      length = headers.get('content-length');
    }
  } catch {
    discard(body);
    throw new SdkResponseError();
  }
  if (length !== null && length !== undefined) {
    if (typeof length !== 'string') {
      discard(body);
      throw new SdkResponseError();
    }
    const trimmed = length.replace(/^[ \t]+|[ \t]+$/g, '');
    const declared = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(declared) || declared > MAX_RESPONSE_BYTES) {
      discard(body);
      throw new SdkResponseError();
    }
  }
  if (body === null || body === undefined) {
    const text = await res.text();
    if (aborted()) throw new SdkAbortedError();
    if (typeof text !== 'string' || text.length > MAX_RESPONSE_CHARS || new TextEncoder().encode(text).length > MAX_RESPONSE_BYTES) {
      throw new SdkResponseError();
    }
    return text;
  }
  if (typeof body.getReader !== 'function') {
    discard(body);
    throw new SdkResponseError();
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    discard(body);
    throw new SdkResponseError();
  }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let canceled = false;
  const cancel = (): void => {
    if (canceled) return;
    canceled = true;
    discard(reader);
  };
  let rejectAbort: (() => void) | undefined;
  const abortRace = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => {
      reject(new SdkAbortedError());
    };
  });
  void abortRace.catch(() => undefined);
  const onAbort = (): void => {
    cancel();
    rejectAbort?.();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (aborted()) onAbort();
  let bytes = 0;
  let text = '';
  let streamDone = false;
  try {
    for (;;) {
      if (aborted()) throw new SdkAbortedError();
      const { done, value } = await Promise.race([reader.read(), abortRace]);
      if (aborted()) throw new SdkAbortedError();
      if (done) {
        streamDone = true;
        const tail = text + decoder.decode();
        if (tail.length > MAX_RESPONSE_CHARS) throw new SdkResponseError();
        return tail;
      }
      if (!ArrayBuffer.isView(value) || Object.prototype.toString.call(value) !== '[object Uint8Array]') {
        throw new SdkResponseError();
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new SdkResponseError();
      text += decoder.decode(value, { stream: true });
      if (text.length > MAX_RESPONSE_CHARS) throw new SdkResponseError();
    }
  } catch (err) {
    if (!streamDone) cancel();
    if (err instanceof SdkAbortedError || aborted()) throw new SdkAbortedError();
    throw new SdkResponseError();
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      if (typeof reader.releaseLock === 'function') reader.releaseLock();
    } catch {
      /* Stream may already be detached. */
    }
  }
}

function rec(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SdkResponseError();
  return v as Record<string, unknown>;
}

function exact(r: Record<string, unknown>, keys: readonly string[]): void {
  const present = Object.keys(r);
  if (present.length !== keys.length || !keys.every((k) => Object.hasOwn(r, k))) throw new SdkResponseError();
}

function int(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new SdkResponseError();
  return v;
}

function str(v: unknown, re: RegExp): string {
  if (typeof v !== 'string' || !re.test(v)) throw new SdkResponseError();
  return v;
}

function parseStatus(v: unknown, expectedNonce: string): InvoiceStatus {
  const r = rec(v);
  exact(r, ['nonce', 'state', 'receivedMinorUnits', 'updatedAt']);
  if (r['nonce'] !== expectedNonce) throw new SdkResponseError();
  const state = r['state'];
  if (typeof state !== 'string' || !STATES.includes(state)) throw new SdkResponseError();
  return {
    nonce: expectedNonce,
    state: state as InvoiceState,
    receivedMinorUnits: str(r['receivedMinorUnits'], DEC_RE),
    updatedAt: int(r['updatedAt']),
  };
}

function parsePayments(v: unknown): readonly PaymentRecord[] {
  const r = rec(v);
  exact(r, ['payments']);
  const list = r['payments'];
  if (!Array.isArray(list) || list.length > 1000) throw new SdkResponseError();
  return (list as unknown[]).map((raw) => {
    const p = rec(raw);
    exact(p, ['id', 'txHash', 'amountMinorUnits', 'confirmations', 'detectedAt']);
    return {
      id: str(p['id'], /^[A-Za-z0-9_-]{1,64}$/),
      txHash: str(p['txHash'], HASH_RE),
      amountMinorUnits: str(p['amountMinorUnits'], DEC_RE),
      confirmations: int(p['confirmations']),
      detectedAt: int(p['detectedAt']),
    };
  });
}

function parseHealth(v: unknown): Health {
  const r = rec(v);
  exact(r, ['status', 'version']);
  if (r['status'] !== 'ok') throw new SdkResponseError();
  return { status: 'ok', version: str(r['version'], /^[0-9A-Za-z.+-]{1,32}$/) };
}

function nonceArg(nonce: string): string {
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) throw new SdkInputError('nonce');
  return nonce;
}

/** Serialize only the public fields we validated, even when the caller passed a larger object. */
function registrationFacts(q: RegisterInvoiceRequest): RegisterInvoiceRequest {
  if (typeof q !== 'object' || q === null || Array.isArray(q)) throw new SdkInputError('request');
  const { nonce, chainId, currency, minorUnits, expiresAt } = q;
  nonceArg(nonce);
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw new SdkInputError('chainId');
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new SdkInputError('currency');
  if (typeof minorUnits !== 'string' || !DEC_RE.test(minorUnits)) throw new SdkInputError('minorUnits');
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0 || expiresAt > MAX_INVOICE_TIME) throw new SdkInputError('expiresAt');
  return { nonce, chainId, currency, minorUnits, expiresAt };
}

/** True when Node's own `fetch` would send a `.onion` name to the local DNS (RFC 7686). A browser routes its own requests. */
function leaksOnionName(url: string): boolean {
  const g = globalThis as { readonly process?: { readonly versions?: { readonly node?: string } }; readonly window?: unknown };
  return g.process?.versions?.node !== undefined && g.window === undefined && new URL(url).hostname.replace(/\.+$/, '').endsWith('.onion');
}

/**
 * Creates the self-hosted merchant API client. Documented in `docs/remote/usability/openapi/ghostpay-merchant-api.yaml`.
 *
 * @remarks No network is touched at creation. Every call needs a configured `baseUrl`;
 * the fetch comes from the caller (or `globalThis.fetch` resolved lazily at call time).
 * In Node, a `.onion` `baseUrl` needs a `fetch` that goes through Tor: calls without one throw {@link SdkConfigError}.
 * Responses are strictly validated; money stays decimal strings.
 *
 * @security The API key is sent only in the `Authorization` header and never appears in
 * events, errors or logs. Invoice fragments and signing keys are never sent: only the public
 * facts in {@link RegisterInvoiceRequest}. Error messages never include response bodies.
 */
export function createMerchantApi(config: MerchantConfig): MerchantApi {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw new SdkConfigError('invalid configuration');
  const { baseUrl: rawUrl, apiKey, fetch: configuredFetch, nowMs, emitter } = config;
  const baseUrl = rawUrl === undefined ? undefined : normalizeBaseUrl(rawUrl);
  if (typeof nowMs !== 'function' || typeof emitter !== 'object' || emitter === null || typeof emitter.emit !== 'function') {
    throw new SdkConfigError('invalid event configuration');
  }
  if (configuredFetch !== undefined && typeof configuredFetch !== 'function') throw new SdkConfigError('fetch must be a function');
  if (apiKey !== undefined && (typeof apiKey !== 'string' || !/^[!-~]{1,8192}$/.test(apiKey))) throw new SdkConfigError('invalid bearer token');

  async function call<T>(method: string, route: string, path: string, body: unknown, options: CallOptions | undefined, parse: (v: unknown) => T): Promise<T> {
    if (baseUrl === undefined) throw new SdkConfigError('baseUrl is required for merchant API calls');
    const doFetch = configuredFetch ?? (globalThis as { fetch?: FetchLike }).fetch;
    if (typeof doFetch !== 'function') throw new SdkConfigError('no fetch implementation available');
    if (configuredFetch === undefined && leaksOnionName(baseUrl)) throw new SdkConfigError('an onion baseUrl needs a fetch that goes through Tor');
    const signal = options?.signal;
    const callerAborted = (): boolean => signal?.aborted === true;
    const fail = (error: SdkAbortedError | SdkNetworkError | SdkResponseError): never => {
      emitter.emit({ type: 'http.error', at: nowMs(), route, errorCode: error.code });
      throw error;
    };
    if (callerAborted()) return fail(new SdkAbortedError());
    const ctl = new AbortController();
    let timedOut = false;
    let rejectStop: (() => void) | undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      rejectStop = () => {
        reject(callerAborted() ? new SdkAbortedError() : new SdkNetworkError());
      };
    });
    void stopped.catch(() => undefined);
    const onCallerAbort = (): void => {
      ctl.abort();
      rejectStop?.();
    };
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
      rejectStop?.();
    }, DEFAULT_TIMEOUT_MS);
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    };
    const headers: Record<string, string> = { accept: 'application/json' };
    if (apiKey !== undefined) headers['authorization'] = `Bearer ${apiKey}`;
    const init: Parameters<FetchLike>[1] = {
      method,
      headers,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: ctl.signal,
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    emitter.emit({ type: 'http.request', at: nowMs(), method, route });
    const started = nowMs();
    let rawRes: unknown;
    try {
      if (callerAborted()) return fail(new SdkAbortedError());
      try {
        const pending = Promise.resolve().then(() => {
          if (ctl.signal.aborted) return Promise.reject(callerAborted() ? new SdkAbortedError() : new SdkNetworkError());
          return doFetch(baseUrl + path, init);
        }).then((reply) => {
          if (ctl.signal.aborted && typeof reply === 'object' && reply !== null) {
            try { discard(reply.body); } catch { /* ignore */ }
          }
          return reply;
        });
        void pending.catch(() => undefined);
        rawRes = await Promise.race([pending, stopped]);
      } catch {
        return fail(callerAborted() ? new SdkAbortedError() : new SdkNetworkError());
      }
      const rawReply = typeof rawRes === 'object' && rawRes !== null ? (rawRes as FetchReply) : undefined;
      let replyBody: FetchReply['body'];
      let replyHeaders: FetchReply['headers'];
      let statusCode: number;
      let ok: boolean;
      let redirected: boolean | undefined;
      let text: FetchReply['text'];
      try {
        if (!rawReply) throw new SdkResponseError();
        replyBody = rawReply.body;
        statusCode = rawReply.status;
        ok = rawReply.ok;
        redirected = rawReply.redirected;
        text = rawReply.text;
        replyHeaders = rawReply.headers;
      } catch {
        discard(replyBody);
        return fail(callerAborted() ? new SdkAbortedError() : timedOut ? new SdkNetworkError() : new SdkResponseError());
      }
      if (callerAborted() || timedOut || redirected === true || !Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599 ||
          typeof ok !== 'boolean' || typeof text !== 'function') {
        discard(replyBody);
        return fail(callerAborted() ? new SdkAbortedError() : timedOut ? new SdkNetworkError() : new SdkResponseError());
      }
      const at = nowMs();
      const elapsed = nowMs() - started;
      emitter.emit({ type: 'http.response', at, route, status: statusCode, durationMs: Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0 });
      if (callerAborted() || timedOut || !ok || statusCode < 200 || statusCode >= 300) {
        discard(replyBody);
        if (callerAborted()) return fail(new SdkAbortedError());
        if (timedOut) return fail(new SdkNetworkError());
        throw new SdkHttpError(statusCode);
      }
      const snapshotReply: FetchReply = {
        status: statusCode,
        ok,
        text: () => Reflect.apply(text, rawReply, []),
        ...(replyBody === undefined ? {} : { body: replyBody }),
        ...(replyHeaders === undefined ? {} : { headers: replyHeaders }),
      };
      try {
        const bodyText = await Promise.race([readResponse(snapshotReply, ctl.signal), stopped]);
        if (callerAborted()) throw new SdkAbortedError();
        if (timedOut) throw new SdkNetworkError();
        return parse(parseStrictJson(bodyText));
      } catch {
        return fail(callerAborted() ? new SdkAbortedError() : timedOut ? new SdkNetworkError() : new SdkResponseError());
      }
    } finally {
      cleanup();
      ctl.abort();
    }
  }

  return {
    async health(o) {
      return call('GET', '/v1/health', '/v1/health', undefined, o, parseHealth);
    },
    async registerInvoice(q, o) {
      const facts = registrationFacts(q);
      return call('POST', '/v1/invoices', '/v1/invoices', facts, o, (v) => parseStatus(v, facts.nonce));
    },
    async getInvoiceStatus(nonce, o) {
      const id = nonceArg(nonce);
      return call('GET', '/v1/invoices/{nonce}', `/v1/invoices/${id}`, undefined, o, (v) => parseStatus(v, id));
    },
    async listPayments(nonce, o) {
      return call('GET', '/v1/invoices/{nonce}/payments', `/v1/invoices/${nonceArg(nonce)}/payments`, undefined, o, parsePayments);
    },
  };
}
