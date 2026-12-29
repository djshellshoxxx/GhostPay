import { fail } from './errors.js';
import { parseAmount, validateAsset } from './amount.js';
import { validateText } from './text.js';
import { validateMetaAddress } from './target.js';
import { isPosInt, snapshotFields } from './validate.js';

/** Maximum accepted URI length in UTF-16 units (checked before any parsing). */
export const MAX_URI_LENGTH = 2048;
/** Maximum memo length in code points. */
export const MAX_MEMO = 140;
const SCHEME = 'ghostpay:';
const SECRET = /^[A-Za-z0-9_-]{22,86}$/;
const SECRET_KEY = /(key|secret|seed|priv|token|pass|mnemonic|sig|auth)/i;
const QUERY_ORDER = ['amount', 'asset', 'chain', 'exp', 'memo'] as const;

/** Fields carried by a `ghostpay:` payment URI. */
export interface PaymentUri {
  /** Stealth meta-address (lowercase). */
  readonly target: string;
  /** Canonical decimal amount (<=18 fractional digits). */
  readonly amount?: string;
  /** Asset symbol, e.g. `USDC`. */
  readonly asset?: string;
  /** Chain id (positive integer). */
  readonly chainId?: number;
  /** Expiry, unix seconds. */
  readonly expiresAt?: number;
  /** Payer-visible memo (text only). */
  readonly memo?: string;
  /** Secret (base64url, 22-86 chars). Only ever serialised into the `#k=` fragment. */
  readonly secret?: string;
}

function enc(v: string): string {
  // encodeURIComponent throws URIError on lone surrogates; text.ts rejects them earlier.
  return encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function validateSecret(v: unknown): string {
  if (typeof v !== 'string' || !SECRET.test(v)) return fail('FRAGMENT', 'secret');
  return v;
}

/**
 * Builds a canonical `ghostpay:` URI.
 *
 * @remarks Format: `ghostpay:<meta-address>[?amount=..&asset=..&chain=..&exp=..&memo=..][#k=<secret>]`.
 * Parameter order is fixed so equal inputs give byte-identical URIs. Secrets
 * are written to the fragment only, which browsers never send to servers.
 * @throws {LinkError} For any invalid field. Output length is always below {@link MAX_URI_LENGTH}.
 * @security Never place secrets in the query. Do not log the full URI; use {@link redactUri}.
 * @testVector uri-canonical
 */
export function buildPaymentUri(p: PaymentUri): string {
  const s = snapshotFields(p, ['target', 'amount', 'asset', 'chainId', 'expiresAt', 'memo', 'secret'], 'URI_FORMAT', 'uri');
  const target = validateMetaAddress(s['target']);
  const q: Record<(typeof QUERY_ORDER)[number], string | undefined> = {
    amount: s['amount'] === undefined ? undefined : (parseAmount(s['amount'], 18), s['amount'] as string),
    asset: s['asset'] === undefined ? undefined : validateAsset(s['asset']),
    chain:
      s['chainId'] === undefined ? undefined : isPosInt(s['chainId']) ? String(s['chainId']) : fail('PARAM', 'chain'),
    exp:
      s['expiresAt'] === undefined
        ? undefined
        : isPosInt(s['expiresAt'])
          ? String(s['expiresAt'])
          : fail('PARAM', 'exp'),
    memo: s['memo'] === undefined ? undefined : validateText(s['memo'], MAX_MEMO, 'TEXT', 'memo'),
  };
  const parts: string[] = [];
  for (const k of QUERY_ORDER) {
    const v = q[k];
    if (v !== undefined) parts.push(`${k}=${enc(v)}`);
  }
  let out = SCHEME + target;
  if (parts.length > 0) out += `?${parts.join('&')}`;
  if (s['secret'] !== undefined) out += `#k=${validateSecret(s['secret'])}`;
  // Worst case (140 four-byte code points + all params + secret) is < 2048 by construction; see tests.
  return out;
}

function decodeParam(raw: string, path: string): string {
  if (raw.length === 0 || !/^(?:[A-Za-z0-9\-._~]|%[0-9A-F]{2})+$/.test(raw)) return fail('PARAM', path);
  let dec: string;
  try {
    dec = decodeURIComponent(raw);
  } catch {
    return fail('PARAM', path);
  }
  if (enc(dec) !== raw) return fail('PARAM', path); // non-canonical escaping
  return dec;
}

function parseUint(s: string, path: string): number {
  if (!/^[1-9][0-9]{0,15}$/.test(s)) return fail('PARAM', path);
  const n = Number(s);
  return isPosInt(n) ? n : fail('PARAM', path);
}

/**
 * Strictly parses a `ghostpay:` URI.
 *
 * @remarks Rejects: non-strings, over-length input (before parsing), anything
 * outside printable ASCII, unknown/duplicate/empty parameters, non-canonical
 * percent-encoding, raw `+`, secret-looking parameter names in the query
 * (`SECRET_IN_QUERY`), and any fragment other than `k=<secret>`. Scheme match
 * is case-insensitive; everything else is exact. Errors never echo input.
 * @param uri Untrusted link or QR payload.
 * @throws {LinkError}
 * @security Untrusted input. Secrets are accepted only from the fragment.
 * @testVector uri-reject
 */
export function parsePaymentUri(uri: unknown): PaymentUri {
  if (typeof uri !== 'string') return fail('URI_FORMAT');
  if (uri.length > MAX_URI_LENGTH) return fail('URI_TOO_LARGE');
  if (!/^[\x21-\x7e]+$/.test(uri)) return fail('URI_FORMAT');
  if (uri.slice(0, SCHEME.length).toLowerCase() !== SCHEME) return fail('URI_FORMAT');
  let rest = uri.slice(SCHEME.length);

  let fragment: string | undefined;
  const h = rest.indexOf('#');
  if (h >= 0) {
    fragment = rest.slice(h + 1);
    rest = rest.slice(0, h);
  }
  let query: string | undefined;
  const qi = rest.indexOf('?');
  if (qi >= 0) {
    query = rest.slice(qi + 1);
    rest = rest.slice(0, qi);
  }

  const target = validateMetaAddress(rest);
  const seen = new Map<string, string>();
  if (query !== undefined) {
    if (query.length === 0) return fail('URI_FORMAT');
    for (const pair of query.split('&')) {
      const eq = pair.indexOf('=');
      if (eq <= 0) return fail('PARAM');
      const key = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (SECRET_KEY.test(key) || key === 'k' || key === 'gpi') return fail('SECRET_IN_QUERY');
      if (!(QUERY_ORDER as readonly string[]).includes(key)) return fail('PARAM');
      if (seen.has(key)) return fail('PARAM', key);
      seen.set(key, value);
    }
  }

  const out: { -readonly [K in keyof PaymentUri]: PaymentUri[K] } = { target };
  const amount = seen.get('amount');
  if (amount !== undefined) {
    const v = decodeParam(amount, 'amount');
    parseAmount(v, 18);
    out.amount = v;
  }
  const asset = seen.get('asset');
  if (asset !== undefined) out.asset = validateAsset(decodeParam(asset, 'asset'));
  const chain = seen.get('chain');
  if (chain !== undefined) out.chainId = parseUint(decodeParam(chain, 'chain'), 'chain');
  const exp = seen.get('exp');
  if (exp !== undefined) out.expiresAt = parseUint(decodeParam(exp, 'exp'), 'exp');
  const memo = seen.get('memo');
  if (memo !== undefined) out.memo = validateText(decodeParam(memo, 'memo'), MAX_MEMO, 'TEXT', 'memo');

  if (fragment !== undefined) {
    if (!fragment.startsWith('k=')) return fail('FRAGMENT');
    out.secret = validateSecret(fragment.slice(2));
  }
  return out;
}

const SECRET_PARAM_NAME = /^(?:k|gpi)(?:\[[^\]]*\])?$|(?:key|secret|seed|priv|token|pass|mnemonic|sig|auth)/i;
const SCHEME_CHAR_RE = /^[A-Za-z0-9+.-]$/;
const ALPHA_RE = /^[A-Za-z]$/;
const AUTHORITY_SEP_RE = /:\/\/|%3a%2f%2f|%253a%252f%252f/gi;
const QUERY_CONTEXT_RE = /[?&;=]|%3[fFbBdD]|%26|%253[fFbBdD]|%2526/i;

function encodedDelimiterLength(s: string, index: number, encodedSep: boolean): number {
  const lower = s.slice(index, index + 5).toLowerCase();
  if (encodedSep && (lower.startsWith('%252f') || lower.startsWith('%253f'))) return 5;
  if (encodedSep && (lower.startsWith('%2f') || lower.startsWith('%3f'))) return 3;
  return 0;
}

function encodedAtLength(s: string, index: number): number {
  const lower = s.slice(index, index + 5).toLowerCase();
  if (lower.startsWith('%2540')) return 5;
  if (lower.startsWith('%40')) return 3;
  return 0;
}

function redactAuthorityUserinfo(s: string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    AUTHORITY_SEP_RE.lastIndex = pos;
    const match = AUTHORITY_SEP_RE.exec(s);
    if (match === null) {
      out += s.slice(pos);
      break;
    }
    const sep = match.index;
    const sepLen = match[0].length;
    const encodedSep = sepLen > 3;
    let schemeStart = sep;
    while (schemeStart > pos && SCHEME_CHAR_RE.test(s.charAt(schemeStart - 1))) {
      schemeStart--;
    }
    const authStart = sep + sepLen;
    if (schemeStart === sep || !ALPHA_RE.test(s.charAt(schemeStart))) {
      out += s.slice(pos, authStart);
      pos = authStart;
      continue;
    }
    const inQuery = QUERY_CONTEXT_RE.test(s.slice(0, schemeStart));
    let cursor = authStart;
    let atEnd = -1;
    while (cursor < s.length) {
      const ch = s.charAt(cursor);
      if (ch === '/' || ch === '?' || ch === '#' || /\s/.test(ch)) break;
      if (inQuery && (ch === '&' || ch === ';')) break;
      if (ch === '%') {
        if (encodedDelimiterLength(s, cursor, encodedSep) > 0) break;
        const encAt = encodedAtLength(s, cursor);
        if (encAt > 0) {
          atEnd = cursor + encAt;
          cursor += encAt;
          continue;
        }
      }
      if (ch === '@') atEnd = cursor + 1;
      cursor++;
    }
    if (atEnd > authStart) {
      out += s.slice(pos, authStart) + '[redacted]@';
      pos = atEnd;
    } else {
      out += s.slice(pos, authStart);
      pos = authStart;
    }
  }
  return out;
}

function decodeKeyName(raw: string): string {
  let decoded = raw;
  for (let pass = 0; pass < 8; pass++) {
    const next = decoded.replace(/%[0-9A-Fa-f]{2}/g, (match) =>
      String.fromCharCode(Number.parseInt(match.slice(1), 16)),
    );
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function redactQuerySecrets(s: string): string {
  const re =
    /([?&;]|%3[fFbB]|%26|%253[fFbB]|%2526)((?:[A-Za-z0-9_.[\]-]|%(?!23|26|3[bBdDfF]|25(?:23|26|3[bBdDfF]))[0-9A-Fa-f]{2})+)(=|%3[dD]|%253[dD])/g;
  let out = '';
  let pos = 0;
  for (;;) {
    re.lastIndex = pos;
    const m = re.exec(s);
    if (m === null) {
      out += s.slice(pos);
      break;
    }
    const name = m[2] as string;
    if (!SECRET_PARAM_NAME.test(decodeKeyName(name))) {
      const end = m.index + m[0].length;
      out += s.slice(pos, end);
      pos = end;
      continue;
    }
    const valStart = m.index + m[0].length;
    const rem = s.slice(valStart);
    // Only end masking at a literal semicolon followed by a new name=value pair.
    // An encoded semicolon can be part of the secret, even when its suffix contains '='.
    const stopMatch = /(?:&|;(?=[A-Za-z0-9_.[\]-]+=)|#|%26|%23|%2526|%2523|\s)/.exec(rem);
    const valEnd = stopMatch === null ? s.length : valStart + stopMatch.index;
    out += s.slice(pos, m.index + (m[1] as string).length + name.length) + '=[redacted]';
    pos = valEnd;
  }
  return out;
}

/**
 * Returns the URI with its authority credentials (including encoded forms), fragment (including `%23`/`%2523`),
 * and query secret parameters removed, safe for logs and analytics-free diagnostics. Does not validate.
 * @security Use before displaying or storing a link anywhere that is not the payer's own device.
 */
export function redactUri(uri: string): string {
  if (typeof uri !== 'string') return '';
  // Redact authority userinfo before fragment stripping so `%23` inside a password does not leak the prefix.
  const withoutAuth = redactAuthorityUserinfo(uri);
  const fragIdx = withoutAuth.search(/#|%(?:25){0,4}23/i);
  const stripped = fragIdx === -1 ? withoutAuth : `${withoutAuth.slice(0, fragIdx)}#[redacted]`;
  return redactQuerySecrets(stripped);
}
