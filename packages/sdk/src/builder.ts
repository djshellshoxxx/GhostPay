import {
  createInvoice,
  encodeFragment,
  parseFragment,
  signInvoice,
  FRAGMENT_PREFIX,
  isNewerInvoiceFragment,
  MAX_LINE_ITEMS,
  SchemaError,
  type EncodeOptions,
  type Invoice,
  type NewInvoice,
  type ParsedInvoice,
  type ParseOptions,
  type RandomSource,
  type SignedInvoice,
} from '@ghostpay/invoice-schema';
import { SdkInputError, wrapInvoice, wrapInvoiceAsync } from './errors.js';

/**
 * Builds a validated, unsigned invoice.
 *
 * @param input Invoice fields (money as decimal strings).
 * @param rng Injectable random source for tests.
 * @throws {SdkInvoiceError} On any schema violation (carries the schema path).
 */
export function buildInvoice(input: NewInvoice, rng?: RandomSource): Invoice {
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

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

/** Upper bound for checkout/API base URLs before trimming, scanning, regex, or URL parsing. */
const MAX_HTTP_URL_LENGTH = 2_048;
/** Upper bound for a full invoice link or bare fragment (matches `@ghostpay/payment-uri`). */
const MAX_INVOICE_LINK_LENGTH = 22_200;

/** @internal Check checkout and API authorities before URL normalizes missing slashes, credentials or host aliases. */
export function normalizeHttpUrl(raw: string): string | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_HTTP_URL_LENGTH || raw !== raw.trim() || hasControlChar(raw) || raw.includes('\\') || raw.includes('#')) return undefined;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (authority === undefined || authority.includes('@')) return undefined;
  try {
    const url = new URL(raw);
    if (url.username || url.password) return undefined;
    if (url.protocol === 'http:' && !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority)) return undefined;
    return url.href;
  } catch { return undefined; }
}

/**
 * @internal Both public parsers accept a bare fragment or a checkout URL. Neither visits the page. A newer link is
 * returned too, so that the parser names it `NEWER_VERSION`.
 */
export function extractInvoiceFragment(link: unknown): string | undefined {
  if (typeof link !== 'string' || link.length > MAX_INVOICE_LINK_LENGTH || link !== link.trim() || hasControlChar(link)) return undefined;
  const at = link.indexOf('#');
  if (at < 0 || !(link.startsWith(FRAGMENT_PREFIX, at) || isNewerInvoiceFragment(link.slice(at)))) return undefined;
  if (at > 0 && normalizeHttpUrl(link.slice(0, at)) === undefined) return undefined;
  return link.slice(at);
}

/** @internal A mutable caller pin list must never grant trust while decryption is pending. */
export function snapshotPins(raw: readonly string[] | undefined): Pick<ParseOptions, 'pinnedSigners'> {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) throw new SdkInputError('pinnedSigners');
  const pinnedSigners: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const pin: unknown = raw[i];
    if (typeof pin !== 'string') throw new SdkInputError('pinnedSigners');
    pinnedSigners.push(pin);
  }
  return { pinnedSigners };
}

export interface LinkOptions extends EncodeOptions {
  /** Pay-page URL (HTTPS or loopback HTTP, no credentials, query or hash). Omit to get the bare fragment. */
  readonly baseUrl?: string;
}

/**
 * Encodes a signed invoice as a shareable link (or bare `#gpi=v1.` fragment).
 * Use HTTPS for full links. HTTP is limited to loopback development. For an HTTP onion mirror in Tor,
 * omit `baseUrl` and paste the bare fragment into Pay on a separately verified copy of the app.
 *
 * @security The fragment is a bearer secret (it contains the decryption key when `encrypt` is set).
 * It lives after `#`, which browsers never send to servers; do not move it into a query string or log it.
 * @throws {SdkInputError} If the pay page is unsafe or options are malformed.
 * @throws {SdkInvoiceError} Invalid signature, oversize, or crypto unavailable.
 */
export async function encodeInvoiceLink(signed: SignedInvoice, options: LinkOptions = {}): Promise<string> {
  return (await encodeCheckoutLink(signed, options)).link;
}

/** @internal Event details and encoded bytes must refer to one snapshot, including non-enumerable options. */
export async function encodeCheckoutLink(signed: SignedInvoice, options: LinkOptions = {}): Promise<{ link: string; encrypted: boolean }> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new SdkInputError('options');
  const { baseUrl, encrypt, passphrase, rng, scryptN } = options;
  if (encrypt !== undefined && typeof encrypt !== 'boolean') throw new SdkInputError('encrypt');
  const base = baseUrl === undefined ? undefined : normalizeHttpUrl(baseUrl);
  if (baseUrl !== undefined && (base === undefined || baseUrl.includes('?'))) throw new SdkInputError('baseUrl');
  const fragment = await wrapInvoiceAsync(() => encodeFragment(signed, {
    ...(encrypt === undefined ? {} : { encrypt }),
    ...(passphrase === undefined ? {} : { passphrase }),
    ...(rng === undefined ? {} : { rng }),
    ...(scryptN === undefined ? {} : { scryptN }),
  }));
  return { link: base === undefined ? fragment : base + fragment, encrypted: encrypt === true || passphrase !== undefined };
}

/**
 * Extracts the fragment from a link (or accepts a bare fragment) and parses + authenticates it.
 *
 * @throws {SdkInputError} If the page, fragment prefix or options are malformed.
 * @throws {SdkInvoiceError} On any parse failure; an invalid signature does not throw (see `trust`).
 * @security Treat a result with `trust: 'invalid-signature'` as a hard stop. Prefer `verifyFragment` for a full verdict.
 */
export async function parseInvoiceLink(link: string, options: ParseOptions = {}): Promise<ParsedInvoice> {
  const fragment = extractInvoiceFragment(link);
  if (fragment === undefined) throw new SdkInputError('link');
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new SdkInputError('options');
  const { pinnedSigners, passphrase, requirePinnedSigner } = options;
  return wrapInvoiceAsync(() => parseFragment(fragment, {
    ...snapshotPins(pinnedSigners),
    ...(passphrase === undefined ? {} : { passphrase }),
    ...(requirePinnedSigner === undefined ? {} : { requirePinnedSigner }),
  }));
}

/** Immutable invoice builder with defaults, convenient for merchants creating many similar invoices. */
export interface InvoiceBuilder {
  /** Returns a new builder with `patch` merged over the defaults. */
  readonly with: (patch: Partial<NewInvoice>) => InvoiceBuilder;
  /** Builds a validated unsigned invoice. */
  readonly build: (rng?: RandomSource) => Invoice;
}

/** Copy the bounded, ordinary data used by invoice fields before defaults and patches are merged. */
function copyBuilderData(source: unknown, depth: number): unknown {
  if (source === null || typeof source !== 'object') return source;
  const keys = Reflect.ownKeys(source);
  // The deepest object in an invoice is a line item inside the lineItems array.
  if (depth > 2 || keys.length > MAX_LINE_ITEMS + 1) throw new SchemaError('$');

  const read = (key: string, enumerable = true): unknown => {
    const field = Object.getOwnPropertyDescriptor(source, key);
    if (field?.enumerable !== enumerable || !Object.hasOwn(field, 'value')) throw new SchemaError('$');
    const value: unknown = Reflect.get(source, key);
    if (!Object.is(value, field.value)) throw new SchemaError('$');
    return value;
  };
  if (Array.isArray(source)) {
    const length = read('length', false);
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > MAX_LINE_ITEMS || keys.length !== length + 1) {
      throw new SchemaError('$');
    }
    return Array.from({ length }, (_, index) => copyBuilderData(read(String(index)), depth + 1));
  }

  const prototype: unknown = Object.getPrototypeOf(source);
  if (prototype !== null && prototype !== Object.prototype) throw new SchemaError('$');
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== 'string') throw new SchemaError('$');
    copy[key] = copyBuilderData(read(key), depth + 1);
  }
  return copy;
}

function snapshotBuilderFields(fields: Partial<NewInvoice>): Partial<NewInvoice> {
  return wrapInvoice(() => {
    try {
      if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) throw new SchemaError('$');
      return copyBuilderData(fields, 0) as Partial<NewInvoice>;
    } catch {
      // A caller's property lookup can throw an error containing sensitive input.
      throw new SchemaError('$');
    }
  });
}

function builderFromFields(fields: Partial<NewInvoice>): InvoiceBuilder {
  return {
    with: (patch) => builderFromFields({ ...fields, ...snapshotBuilderFields(patch) }),
    build: (rng) => buildInvoice(fields as NewInvoice, rng),
  };
}

/**
 * Creates an {@link InvoiceBuilder}. Defaults and patches must be ordinary data and are copied on entry.
 * Missing required fields surface as `SdkInvoiceError` at `build()`.
 */
export function invoiceBuilder(defaults: Partial<NewInvoice> = {}): InvoiceBuilder {
  return builderFromFields(snapshotBuilderFields(defaults));
}
