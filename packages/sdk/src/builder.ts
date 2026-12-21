import {
  createInvoice,
  encodeFragment,
  parseFragment,
  signInvoice,
  FRAGMENT_PREFIX,
  type EncodeOptions,
  type Invoice,
  type NewInvoice,
  type ParsedInvoice,
  type ParseOptions,
  type RandomSource,
  type SignedInvoice,
} from '@ghostpay/invoice-schema';
import { SdkInputError, wrapInvoice, wrapInvoiceAsync } from './errors.js';

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

const MAX_CLONE_DEPTH = 8;

function clonePlain(v: unknown, field: string, depth: number, seen: WeakSet<object>): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (depth >= MAX_CLONE_DEPTH || seen.has(v)) throw new SdkInputError(field);
  if (Array.isArray(v)) {
    seen.add(v);
    const out = v.map((item) => clonePlain(item, field, depth + 1, seen));
    seen.delete(v);
    return out;
  }
  if (!isPlainRecord(v)) return v;
  seen.add(v);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) {
    Object.defineProperty(out, k, {
      value: clonePlain(v[k], field, depth + 1, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  seen.delete(v);
  return out;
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

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * Builds a validated, unsigned invoice.
 *
 * @param input Invoice fields (money as decimal strings).
 * @param rng Injectable random source for tests.
 * @throws {SdkInputError} If `input` is not an object.
 * @throws {SdkInvoiceError} On any schema violation (carries the schema path).
 */
export function buildInvoice(input: NewInvoice, rng?: RandomSource): Invoice {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new SdkInputError('input');
  return wrapInvoice(() => createInvoice(input, rng));
}

/**
 * Signs an invoice with a 32-byte secp256k1 key.
 *
 * @param invoice Validated invoice whose `signer` matches the key.
 * @param signingKey Raw 32-byte private key; the caller owns it and should zeroize it.
 * @security The SDK never stores, logs or transmits the key.
 * @throws {SdkInvoiceError} On a bad key or a signer mismatch.
 */
export function signInvoiceWith(invoice: Invoice, signingKey: Uint8Array): SignedInvoice {
  return wrapInvoice(() => signInvoice(invoice, signingKey));
}

function checkBase(baseUrl: string): string {
  if (
    typeof baseUrl !== 'string' ||
    baseUrl.length === 0 ||
    baseUrl !== baseUrl.trim() ||
    hasControlChar(baseUrl) ||
    !STRICT_HTTP_PREFIX_RE.test(baseUrl) ||
    baseUrl.includes('\\') ||
    baseUrl.includes('?') ||
    baseUrl.includes('#') ||
    hasAuthorityAt(baseUrl)
  ) {
    throw new SdkInputError('baseUrl');
  }
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new SdkInputError('baseUrl');
  }
  const allowedProtocol = u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname));
  if (!allowedProtocol || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') {
    throw new SdkInputError('baseUrl');
  }
  return u.href;
}

/**
 * Strictly extracts the `#gpi=v1.` fragment from either a bare fragment or a clean https (or loopback http) link.
 * Returns `null` for malformed links, disallowed schemes (`javascript:`, `data:`, non-loopback `http:`), credentials,
 * backslashes, control characters, or missing `#gpi=v1.` prefix.
 *
 * @internal
 */
export function extractInvoiceFragment(link: unknown): string | null {
  if (typeof link !== 'string' || link.length === 0 || link !== link.trim() || hasControlChar(link)) return null;
  if (link.startsWith(FRAGMENT_PREFIX)) return link;
  const at = link.indexOf('#');
  if (at <= 0) return null;
  const fragment = link.slice(at);
  if (!fragment.startsWith(FRAGMENT_PREFIX)) return null;
  const prefix = link.slice(0, at);
  if (
    prefix !== prefix.trim() ||
    !STRICT_HTTP_PREFIX_RE.test(prefix) ||
    prefix.includes('\\') ||
    hasAuthorityAt(prefix)
  ) {
    return null;
  }
  let u: URL;
  try {
    u = new URL(prefix);
  } catch {
    return null;
  }
  const allowedProtocol = u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname));
  if (!allowedProtocol || u.username !== '' || u.password !== '') return null;
  return fragment;
}

export interface LinkOptions extends EncodeOptions {
  /** Pay-page URL (https, or loopback http, with no credentials, query or hash). Omit to get the bare fragment. */
  readonly baseUrl?: string;
}

/**
 * Encodes a signed invoice as a shareable link (or bare `#gpi=v1.` fragment).
 *
 * @security The fragment is a bearer secret (it contains the decryption key when `encrypt` is set).
 * It lives after `#`, which browsers never send to servers; do not move it into a query string or log it.
 * Non-loopback `http://` base URLs are refused to prevent active MITM extraction of `location.hash`.
 * @throws {SdkInputError} If `signed`/`options` is invalid or `baseUrl` is not a clean https (or loopback http) URL.
 * @throws {SdkInvoiceError} Invalid signature, oversize, or crypto unavailable.
 */
export async function encodeInvoiceLink(signed: SignedInvoice, options: LinkOptions = {}): Promise<string> {
  if (typeof signed !== 'object' || signed === null || Array.isArray(signed)) throw new SdkInputError('signed');
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new SdkInputError('options');
  const base = options.baseUrl === undefined ? undefined : checkBase(options.baseUrl);
  const { baseUrl: _unused, ...encodeOptions } = options;
  void _unused;
  const fragment = await wrapInvoiceAsync(() => encodeFragment(signed, encodeOptions));
  return base === undefined ? fragment : base + fragment;
}

/**
 * Extracts the fragment from a link (or accepts a bare fragment) and parses + authenticates it.
 *
 * @throws {SdkInputError} If no `#gpi=v1.` fragment is present, the link prefix is unsafe, or `options`/`pinnedSigners` is invalid.
 * @throws {SdkInvoiceError} On any parse failure; an invalid signature does not throw (see `trust`).
 * @security Treat a result with `trust: 'invalid-signature'` as a hard stop. Prefer `verifyFragment` for a full verdict.
 */
export async function parseInvoiceLink(link: string, options: ParseOptions = {}): Promise<ParsedInvoice> {
  const fragment = extractInvoiceFragment(link);
  if (fragment === null) throw new SdkInputError('link');
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new SdkInputError('options');
  }
  const rawPins: unknown = options.pinnedSigners;
  const cleanOptions: Record<string, unknown> = {};
  for (const k of Object.keys(options)) {
    if (k === 'pinnedSigners') continue;
    Object.defineProperty(cleanOptions, k, {
      value: (options as Record<string, unknown>)[k],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (rawPins !== undefined) {
    if (!Array.isArray(rawPins)) throw new SdkInputError('pinnedSigners');
    const pins: string[] = [];
    const len = rawPins.length;
    for (let i = 0; i < len; i++) {
      const pin: unknown = rawPins[i];
      if (typeof pin !== 'string') throw new SdkInputError('pinnedSigners');
      pins.push(pin);
    }
    cleanOptions['pinnedSigners'] = pins;
  }
  return wrapInvoiceAsync(() => parseFragment(fragment, cleanOptions as ParseOptions));
}

/** Immutable invoice builder with defaults, convenient for merchants creating many similar invoices. */
export interface InvoiceBuilder {
  /** Returns a new builder with `patch` merged over the defaults. */
  readonly with: (patch: Partial<NewInvoice>) => InvoiceBuilder;
  /** Builds a validated unsigned invoice. */
  readonly build: (rng?: RandomSource) => Invoice;
}

/**
 * Creates an {@link InvoiceBuilder}. Missing required fields surface as `SdkInvoiceError` at `build()`.
 */
export function invoiceBuilder(defaults: Partial<NewInvoice> = {}): InvoiceBuilder {
  if (!isPlainRecord(defaults)) throw new SdkInputError('defaults');
  const snapshot = clonePlain(defaults, 'defaults', 0, new WeakSet()) as Partial<NewInvoice>;
  return {
    with: (patch) => {
      if (!isPlainRecord(patch)) throw new SdkInputError('patch');
      const clonedPatch = clonePlain(patch, 'patch', 0, new WeakSet()) as Partial<NewInvoice>;
      return invoiceBuilder({ ...snapshot, ...clonedPatch });
    },
    build: (rng) => buildInvoice(clonePlain(snapshot, 'defaults', 0, new WeakSet()) as NewInvoice, rng),
  };
}
