import { PayerSponsorError } from '../errors.js';

/** Longest paymaster service URL accepted (characters). */
export const MAX_PAYMASTER_URL_LENGTH = 2048;
/** Largest serialised ERC-7677 `context` object accepted (UTF-16 code units of its JSON). */
export const MAX_PAYMASTER_CONTEXT_LENGTH = 4096;
const MAX_CONTEXT_DEPTH = 8;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A paymaster service the user configured. GhostPay never contacts it: the URL and context are only
 * handed to the user's wallet in the ERC-7677 `paymasterService` capability.
 */
export interface PaymasterEndpoint {
  /** Normalised absolute URL given to the wallet (may contain the provider's access key). */
  readonly url: string;
  /** Scheme, host and port only: the part that is safe to display. */
  readonly origin: string;
  /** Provider-defined ERC-7677 context (JSON object, deep-frozen; `{}` when none was given). */
  readonly context: Readonly<Record<string, unknown>>;
}

/**
 * Validates a user supplied paymaster service URL and optional ERC-7677 context.
 *
 * @param input Raw settings values.
 * @returns A frozen endpoint.
 * @throws PayerSponsorError `BAD_REQUEST` for anything but an `https:` URL (or `http:` on a
 *   loopback host for local testing) without credentials or fragment, or a context that is not a
 *   small plain JSON object. Messages never echo the input.
 */
export function parsePaymasterEndpoint(input: { readonly url: unknown; readonly context?: unknown }): PaymasterEndpoint {
  const raw = input.url;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_PAYMASTER_URL_LENGTH || raw.trim() !== raw) {
    throw new PayerSponsorError('BAD_REQUEST', 'paymaster URL must be a non-empty absolute URL without surrounding spaces');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PayerSponsorError('BAD_REQUEST', 'paymaster URL does not parse');
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  if (!secure) throw new PayerSponsorError('BAD_REQUEST', 'paymaster URL must use https');
  if (url.username !== '' || url.password !== '') throw new PayerSponsorError('BAD_REQUEST', 'paymaster URL must not contain credentials');
  if (url.hash !== '' || raw.includes('#')) throw new PayerSponsorError('BAD_REQUEST', 'paymaster URL must not contain a fragment');
  const context = input.context === undefined ? {} : input.context;
  if (!isPlainObject(context) || !isJsonValue(context, 0)) {
    throw new PayerSponsorError('BAD_REQUEST', 'paymaster context must be a plain JSON object');
  }
  const json = JSON.stringify(context);
  if (json.length > MAX_PAYMASTER_CONTEXT_LENGTH) throw new PayerSponsorError('BAD_REQUEST', 'paymaster context is too large');
  return Object.freeze({
    url: url.href,
    origin: url.origin,
    context: deepFreeze(JSON.parse(json) as Record<string, unknown>),
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Only null, booleans, finite numbers, strings, arrays and plain objects, at most {@link MAX_CONTEXT_DEPTH} deep. */
function isJsonValue(v: unknown, depth: number): boolean {
  if (depth > MAX_CONTEXT_DEPTH) return false;
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => isJsonValue(x, depth + 1));
  if (isPlainObject(v)) return Object.values(v).every((x) => isJsonValue(x, depth + 1));
  return false;
}

/**
 * Freezes a JSON value (objects and arrays) recursively.
 *
 * @param v Value built from plain objects and arrays.
 * @returns The same value, frozen.
 */
export function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}
