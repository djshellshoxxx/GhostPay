import { containsAddress } from './redact.js';

/**
 * URL secrecy heuristics shared by the manifest validator and cache planner.
 *
 * @security Payment links and auth flows carry secrets in query strings and
 * fragments. Anything matching here must never be cached or put in a manifest.
 */

const SENSITIVE_SUBSTRINGS: readonly string[] = [
  'token',
  'secret',
  'key',
  'auth',
  'sig',
  'pass',
  'seed',
  'mnemonic',
  'session',
  'jwt',
  'cookie',
  'bearer',
  'code',
  'otp',
  'pin',
  'invoice',
  'payload',
  'psbt',
  'view',
  'nonce',
  'cred',
];

const EMBEDDED_JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*){1,4}(?![A-Za-z0-9_-])/;

function isSecretValue(val: string): boolean {
  if (/(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_=-]{32,}/.test(val)) return true;
  if (EMBEDDED_JWT_RE.test(val)) return true;
  if (val.length >= 32 && /^[A-Za-z0-9_=-]{8,}(?:\.[A-Za-z0-9_=-]{2,}){1,4}$/.test(val)) return true;
  if (/(?:^|[\s:])bearer\s+/i.test(val)) return true;
  return containsAddress(val);
}

/** True if a query/fragment string has a secret-looking key, opaque value, JWT/JWE, or address. */
export function hasSensitiveQuery(search: string): boolean {
  if (typeof search !== 'string') return true;
  const q = search.startsWith('?') || search.startsWith('#') ? search.slice(1) : search;
  if (q === '') return false;
  for (const part of q.split(/[&;#]/)) {
    if (part === '') continue;
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawVal = eq === -1 ? '' : part.slice(eq + 1);
    const decodedKey = safeDecode(rawKey);
    const decodedVal = safeDecode(rawVal);
    if (decodedKey.includes('\u0000') || decodedVal.includes('\u0000')) return true;
    const key = decodedKey.toLowerCase();
    if (SENSITIVE_SUBSTRINGS.some((s) => key.includes(s))) return true;
    if (eq === -1 ? isSecretValue(decodedKey) : isSecretValue(decodedVal) || containsAddress(decodedKey)) {
      return true;
    }
  }
  return false;
}

/** True if `rawUrl` contains credentials (`user:pass@`, `:pass@`, `@`) in its authority. */
export function hasUrlCredentials(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return true;
  const colon = rawUrl.indexOf(':');
  if (colon !== -1) {
    let i = colon + 1;
    while (i < rawUrl.length && rawUrl[i] === '/') i += 1;
    for (; i < rawUrl.length; i++) {
      const ch = rawUrl[i];
      if (ch === '@') return true;
      if (ch === '/' || ch === '?' || ch === '#' || ch === '\\') break;
    }
  }
  try {
    const u = new URL(rawUrl);
    return u.username !== '' || u.password !== '';
  } catch {
    return false;
  }
}

function safeDecode(s: string): string {
  let cur = s;
  for (let pass = 0; pass < 3; pass++) {
    const next = cur.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}
