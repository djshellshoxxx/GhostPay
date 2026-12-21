import { parseStrictJson } from '@ghostpay/invoice-schema';
import { SdkAbortedError, SdkConfigError, SdkHttpError, SdkInputError, SdkNetworkError, SdkResponseError } from './errors.js';
import type { TypedEmitter } from './events.js';

/** Minimal fetch shape (browser, Node 18+, undici, or a test double). */
export type FetchLike = (
  input: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

/** Responses larger than this many UTF-16 units are rejected. */
export const MAX_RESPONSE_CHARS = 1_048_576;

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
const MAX_API_KEY_LENGTH = 8192;
const MAX_RESPONSE_BYTES = MAX_RESPONSE_CHARS * 3;

interface ResponseWithOptionalStream {
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: { get?: (name: string) => string | null } | undefined;
  readonly body?: {
    getReader?: () => {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(reason?: unknown): Promise<void>;
      releaseLock?: () => void;
    };
    cancel?: (reason?: unknown) => Promise<void>;
  } | null;
  text(): Promise<string>;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

async function safeCancel(target: { cancel?: (reason?: unknown) => Promise<void> } | null | undefined): Promise<void> {
  if (typeof target?.cancel !== 'function') return;
  try {
    await target.cancel();
  } catch {
    // Best-effort cancellation on error paths.
  }
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

const STRICT_HTTP_PREFIX_RE = /^https?:\/\/[^/?#\\]/i;

function hasAuthorityAt(raw: string): boolean {
  const rest = raw.slice(raw.indexOf('://') + 3);
  const authEnd = rest.search(/[/?#]/);
  const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
  return authority.includes('@');
}

function validateApiKey(apiKey: string): string {
  if (typeof apiKey !== 'string' || apiKey.length === 0 || apiKey.length > MAX_API_KEY_LENGTH) {
    throw new SdkConfigError('apiKey must be a non-empty printable ASCII token without whitespace');
  }
  for (let i = 0; i < apiKey.length; i++) {
    const c = apiKey.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) {
      throw new SdkConfigError('apiKey must be a non-empty printable ASCII token without whitespace');
    }
  }
  return apiKey;
}

/** Normalizes and validates a merchant API base URL. https required except for loopback hosts. */
export function normalizeBaseUrl(raw: string): string {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw !== raw.trim() ||
    hasControlChar(raw) ||
    !STRICT_HTTP_PREFIX_RE.test(raw) ||
    raw.includes('\\')
  ) {
    throw new SdkConfigError('baseUrl is not a valid URL');
  }
  if (raw.includes('?') || raw.includes('#') || hasAuthorityAt(raw)) {
    throw new SdkConfigError('baseUrl must not contain credentials, query or fragment');
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SdkConfigError('baseUrl is not a valid URL');
  }
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new SdkConfigError('baseUrl must be https (http only for loopback)');
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') throw new SdkConfigError('baseUrl must not contain credentials, query or fragment');
  return u.href.replace(/\/+$/, '');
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
  const state = r['state'];
  if (typeof state !== 'string' || !STATES.includes(state)) throw new SdkResponseError();
  const nonce = str(r['nonce'], NONCE_RE);
  if (nonce !== expectedNonce) throw new SdkResponseError();
  return {
    nonce,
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

function sanitizeRegister(q: RegisterInvoiceRequest): RegisterInvoiceRequest {
  if (typeof q !== 'object' || q === null || Array.isArray(q)) throw new SdkInputError('request');
  const { nonce, chainId, currency, minorUnits, expiresAt } = q;
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) throw new SdkInputError('nonce');
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId < 1) throw new SdkInputError('chainId');
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new SdkInputError('currency');
  if (typeof minorUnits !== 'string' || !DEC_RE.test(minorUnits)) throw new SdkInputError('minorUnits');
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt < 0) throw new SdkInputError('expiresAt');
  return { nonce, chainId, currency, minorUnits, expiresAt };
}

async function readBoundedText(res: ResponseWithOptionalStream, signal: AbortSignal | undefined): Promise<string> {
  try {
    if (typeof res.headers?.get === 'function') {
      const cl = res.headers.get('content-length');
      if (cl !== null && /^\d+$/.test(cl.trim())) {
        const len = Number(cl.trim());
        if (!Number.isSafeInteger(len) || len > MAX_RESPONSE_BYTES) {
          throw new SdkResponseError();
        }
      }
    }
  } catch (err) {
    await safeCancel(res.body);
    throw err;
  }
  if (res.body !== null && res.body !== undefined && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let text = '';
    let totalBytes = 0;
    let streamDone = false;
    const onAbort = (): void => {
      void safeCancel(reader);
    };
    const canListen = typeof signal?.addEventListener === 'function' && typeof signal?.removeEventListener === 'function';
    if (canListen) signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        if (isAborted(signal)) throw new SdkAbortedError();
        const { done, value } = await reader.read();
        if (done) {
          streamDone = true;
          break;
        }
        if (value !== undefined) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) throw new SdkResponseError();
          text += decoder.decode(value, { stream: true });
          if (text.length > MAX_RESPONSE_CHARS) throw new SdkResponseError();
        }
      }
      if (isAborted(signal)) throw new SdkAbortedError();
      text += decoder.decode();
      if (text.length > MAX_RESPONSE_CHARS) throw new SdkResponseError();
      return text;
    } catch (err) {
      if (!streamDone) await safeCancel(reader);
      if (isAborted(signal)) throw new SdkAbortedError();
      throw err;
    } finally {
      if (canListen) signal.removeEventListener('abort', onAbort);
      reader.releaseLock?.();
    }
  }
  const text = await res.text();
  if (isAborted(signal)) throw new SdkAbortedError();
  if (typeof text !== 'string' || text.length > MAX_RESPONSE_CHARS) throw new SdkResponseError();
  return text;
}

/**
 * Creates the self-hosted merchant API client. Documented in `docs/remote/usability/openapi/ghostpay-merchant-api.yaml`.
 *
 * @remarks No network is touched at creation. Every call needs a configured `baseUrl`;
 * the fetch comes from the caller (or `globalThis.fetch` resolved lazily at call time).
 * Responses are strictly validated; money stays decimal strings.
 *
 * @security The API key is sent only in the `Authorization` header and never appears in
 * events, errors or logs. Invoice fragments and signing keys are never sent: only the public
 * facts in {@link RegisterInvoiceRequest}. Error messages never include response bodies.
 */
export function createMerchantApi(config: MerchantConfig): MerchantApi {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new SdkConfigError('config must be an object');
  }
  if (typeof config.nowMs !== 'function') {
    throw new SdkConfigError('nowMs must be a function');
  }
  if (typeof config.emitter !== 'object' || config.emitter === null || typeof config.emitter.emit !== 'function') {
    throw new SdkConfigError('emitter must provide an emit function');
  }
  const baseUrl = config.baseUrl === undefined ? undefined : normalizeBaseUrl(config.baseUrl);
  const apiKey = config.apiKey === undefined ? undefined : validateApiKey(config.apiKey);
  const configuredFetch = config.fetch;
  if (configuredFetch !== undefined && typeof configuredFetch !== 'function') {
    throw new SdkConfigError('fetch must be a function');
  }
  const nowMs = config.nowMs;
  const emitter = config.emitter;

  async function call<T>(
    method: string,
    route: string,
    path: string,
    body: unknown,
    options: CallOptions | undefined,
    parse: (v: unknown) => T,
  ): Promise<T> {
    if (baseUrl === undefined) throw new SdkConfigError('baseUrl is required for merchant API calls');
    const doFetch = configuredFetch ?? (globalThis as { fetch?: FetchLike }).fetch;
    if (typeof doFetch !== 'function') throw new SdkConfigError('no fetch implementation available');
    const signal = options?.signal;
    if (isAborted(signal)) {
      emitter.emit({ type: 'http.error', at: nowMs(), route, errorCode: 'ABORTED' });
      throw new SdkAbortedError();
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if (apiKey !== undefined) headers['authorization'] = `Bearer ${apiKey}`;
    const init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal } = { method, headers };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (signal !== undefined) init.signal = signal;
    emitter.emit({ type: 'http.request', at: nowMs(), method, route });
    const started = nowMs();
    let rawRes: unknown;
    try {
      rawRes = await doFetch(baseUrl + path, init);
    } catch {
      const aborted = isAborted(signal);
      emitter.emit({ type: 'http.error', at: nowMs(), route, errorCode: aborted ? 'ABORTED' : 'NETWORK' });
      throw aborted ? new SdkAbortedError() : new SdkNetworkError();
    }
    if (isAborted(signal)) {
      if (typeof rawRes === 'object' && rawRes !== null) {
        await safeCancel((rawRes as ResponseWithOptionalStream).body);
      }
      emitter.emit({ type: 'http.error', at: nowMs(), route, errorCode: 'ABORTED' });
      throw new SdkAbortedError();
    }
    if (typeof rawRes !== 'object' || rawRes === null) {
      emitter.emit({ type: 'http.error', at: nowMs(), route, errorCode: 'RESPONSE' });
      throw new SdkResponseError();
    }
    const res = rawRes as ResponseWithOptionalStream;
    if (
      typeof res.status !== 'number' ||
      !Number.isInteger(res.status) ||
      res.status < 100 ||
      res.status > 599 ||
      typeof res.ok !== 'boolean' ||
      typeof res.text !== 'function'
    ) {
      await safeCancel(res.body);
      emitter.emit({ type: 'http.error', at: nowMs(), route, errorCode: 'RESPONSE' });
      throw new SdkResponseError();
    }
    const at = nowMs();
    const finished = nowMs();
    const durationMs = Number.isFinite(finished) && Number.isFinite(started) ? Math.max(0, finished - started) : 0;
    emitter.emit({ type: 'http.response', at, route, status: res.status, durationMs });
    if (!res.ok || res.status < 200 || res.status >= 300) {
      await safeCancel(res.body);
      throw new SdkHttpError(res.status);
    }
    try {
      const text = await readBoundedText(res, signal);
      return parse(parseStrictJson(text));
    } catch (e) {
      if (e instanceof SdkAbortedError || isAborted(signal)) {
        emitter.emit({ type: 'http.error', at: nowMs(), route, errorCode: 'ABORTED' });
        throw new SdkAbortedError();
      }
      emitter.emit({ type: 'http.error', at: nowMs(), route, errorCode: 'RESPONSE' });
      throw new SdkResponseError();
    }
  }

  const nonceArg = (n: string): string => {
    if (typeof n !== 'string' || !NONCE_RE.test(n)) throw new SdkInputError('nonce');
    return n;
  };

  return {
    async health(o) {
      return call('GET', '/v1/health', '/v1/health', undefined, o, parseHealth);
    },
    async registerInvoice(q, o) {
      const clean = sanitizeRegister(q);
      return call('POST', '/v1/invoices', '/v1/invoices', clean, o, (v) => parseStatus(v, clean.nonce));
    },
    async getInvoiceStatus(nonce, o) {
      const cleanNonce = nonceArg(nonce);
      return call('GET', '/v1/invoices/{nonce}', `/v1/invoices/${cleanNonce}`, undefined, o, (v) => parseStatus(v, cleanNonce));
    },
    async listPayments(nonce, o) {
      return call('GET', '/v1/invoices/{nonce}/payments', `/v1/invoices/${nonceArg(nonce)}/payments`, undefined, o, parsePayments);
    },
  };
}
