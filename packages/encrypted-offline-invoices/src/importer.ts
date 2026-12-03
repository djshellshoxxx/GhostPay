/**
 * P04 importer: bounded intake and egress of invoice link text.
 *
 * Purpose: extract the `#gpi=v1.` fragment from pasted/scanned text, payment-request files and file objects, and build
 * export links, with every size bound checked before decoding or URL parsing. Pure and network-free; failures are
 * closed codes that never echo input. Dormant, default off. Licence: UNLICENSED (GhostPay).
 */
import {
  FRAGMENT_PREFIX,
  MAX_PAYMENT_REQUEST_FILE_BYTES,
  parsePaymentRequestFile,
} from '@ghostpay/invoice-schema';
import { LIMITS, fail, ok, type ModuleResult } from './types.js';

const FRAGMENT_RE = /^#gpi=v1\.[A-Za-z0-9_-]+$/;
const MAX_BASE_URL_CHARS = 2048;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** ASCII whitespace per the URL/HTML spec: space, tab, LF, VT, FF, CR. */
function isAsciiSpace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

/** Linear index-based ASCII trim (no regex backtracking on attacker input). */
function trimAscii(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isAsciiSpace(text.charCodeAt(start))) start++;
  while (end > start && isAsciiSpace(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}

/** Removes ASCII tab, CR, LF and other C0 controls, which the URL parser ignores or strips. */
function stripControls(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 0x20 && c !== 0x7f) out += text[i];
  }
  return out;
}

function hasMarker(lowered: string): boolean {
  return (
    lowered.includes('gpi=') ||
    lowered.includes('gpi%3d') ||
    lowered.includes('#gpi') ||
    lowered.includes('%23gpi')
  );
}

const MAX_DECODE_ROUNDS = 8;
const PERCENT_ESCAPE_RE = /%([0-9A-Fa-f]{2})/g;

/** Decodes each `%XX` escape to one Latin-1 code unit. Never throws; enough to expose an ASCII marker. */
function percentDecodeBytes(text: string): string {
  return text.replace(PERCENT_ESCAPE_RE, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * True when the parsed pre-fragment part (origin, path, query) carries the marker or the envelope body, raw or after
 * repeated percent-decoding. Decoding runs to a fixed point; input still changing after the round cap fails closed.
 */
function parsedPartIsSensitive(url: URL, body: string): boolean {
  return textIsSensitive(url.origin + url.pathname + url.search, body);
}

/** Fixed-point decode loop shared by the importer and `containsSensitiveUrlPart`. */
function textIsSensitive(text: string, body: string): boolean {
  let current = text;
  for (let round = 0; round <= MAX_DECODE_ROUNDS; round++) {
    const visible = stripControls(current);
    if (hasMarker(visible.toLowerCase()) || (body !== '' && visible.includes(body))) return true;
    const next = percentDecodeBytes(current);
    if (next === current) return false;
    current = next;
  }
  return true;
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * True when the envelope marker appears outside the fragment (path or query), raw, after NFKC normalization, or
 * after repeated percent-decoding (input still changing after the round cap, or a pre-fragment part longer than
 * `LIMITS.maxImportTextChars`, counts as sensitive).
 *
 * @param url Any string; need not parse as a URL.
 * @security Envelope keys must live only in the fragment, which browsers never send to servers. Case-insensitive.
 */
export function containsSensitiveUrlPart(url: string): boolean {
  // Fail closed on a non-string from untyped callers instead of throwing.
  if (typeof url !== 'string') return true;
  const hash = url.indexOf('#');
  const pre = hash === -1 ? url : url.slice(0, hash);
  // Bounded work: an oversize pre-fragment part is treated as sensitive instead of decoded repeatedly.
  if (pre.length > LIMITS.maxImportTextChars) return true;
  // NFKC like the URL host parser, so full-width look-alikes of the marker count too; and, when it parses, the
  // parsed URL itself (the host is percent-decoded, then normalized), exactly as the importer checks it.
  if (textIsSensitive(pre, '') || textIsSensitive(pre.normalize('NFKC'), '')) return true;
  let parsed: URL;
  try {
    parsed = new URL(pre);
  } catch {
    return false;
  }
  return parsedPartIsSensitive(parsed, '');
}

/**
 * Extracts the exact `#gpi=v1.` fragment from a bare fragment or an http(s) link.
 *
 * @param text Untrusted pasted or scanned text.
 * @security Length is bounded before trim or URL parsing. Never throws; never echoes input; the envelope is not decoded.
 */
export function extractFragmentFromText(text: unknown): ModuleResult<string> {
  if (typeof text !== 'string') return fail('ARTIFACT_MALFORMED');
  if (text.length > LIMITS.maxImportTextChars) return fail('ARTIFACT_TOO_LARGE');
  const trimmed = trimAscii(text);
  if (trimmed.startsWith(FRAGMENT_PREFIX)) {
    return FRAGMENT_RE.test(trimmed) ? ok(trimmed) : fail('ARTIFACT_MALFORMED');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return fail('URL_INVALID');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return fail('URL_INVALID');
  if (url.username !== '' || url.password !== '') return fail('URL_INVALID');
  const body = url.hash.startsWith('#gpi=') ? url.hash.slice('#gpi='.length) : '';
  if (containsSensitiveUrlPart(trimmed) || parsedPartIsSensitive(url, body))
    return fail('SENSITIVE_URL_PART');
  return FRAGMENT_RE.test(url.hash) ? ok(url.hash) : fail('ARTIFACT_MALFORMED');
}

/**
 * Extracts the fragment from a `.gpr.json` payment-request file text.
 *
 * @param text Untrusted file text already decoded as UTF-8.
 * @security Size is checked in characters and UTF-8 bytes first; any parser failure maps to `ARTIFACT_MALFORMED`.
 */
export function extractFragmentFromRequestFile(text: unknown): ModuleResult<string> {
  if (typeof text !== 'string') return fail('ARTIFACT_MALFORMED');
  if (text.length > MAX_PAYMENT_REQUEST_FILE_BYTES || utf8Length(text) > MAX_PAYMENT_REQUEST_FILE_BYTES) {
    return fail('ARTIFACT_TOO_LARGE');
  }
  try {
    return ok(parsePaymentRequestFile(text).fragment);
  } catch {
    // Every parser failure, whatever its class, is the same closed code; the underlying message is never retained.
    return fail('ARTIFACT_MALFORMED');
  }
}

/**
 * Reads a file's text only when its declared size fits, then re-checks the real UTF-8 length.
 *
 * @security `text()` is never called for an oversize declared size. The re-check covers a file that grew meanwhile.
 */
export async function readBoundedFileText(
  file: { readonly size: number; text(): Promise<string> },
  maxBytes: number,
): Promise<ModuleResult<string>> {
  let text: unknown;
  try {
    // Hostile file-likes (null, throwing getters, non-functions) are a closed failure, never a throw.
    const size: unknown = file.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
      return fail('ARTIFACT_MALFORMED');
    if (size > maxBytes) return fail('ARTIFACT_TOO_LARGE');
    text = await file.text();
  } catch {
    return fail('ARTIFACT_MALFORMED');
  }
  if (typeof text !== 'string') return fail('ARTIFACT_MALFORMED');
  // Every UTF-16 code unit encodes to at least one UTF-8 byte: refuse long text before allocating its encoding.
  if (text.length > maxBytes || utf8Length(text) > maxBytes) return fail('ARTIFACT_TOO_LARGE');
  return ok(text);
}

/**
 * Validates a link base: https, or http only on loopback; no credentials, query or fragment.
 *
 * @returns The normalized `href`.
 */
export function validateLinkBaseUrl(baseUrl: unknown): ModuleResult<string> {
  if (typeof baseUrl !== 'string' || baseUrl.length > MAX_BASE_URL_CHARS) return fail('URL_INVALID');
  if (baseUrl.includes('#') || baseUrl.includes('?')) return fail('URL_INVALID');
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return fail('URL_INVALID');
  }
  const secure = url.protocol === 'https:';
  if (!secure && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) return fail('URL_INVALID');
  if (url.username !== '' || url.password !== '') return fail('URL_INVALID');
  return ok(url.href);
}

/**
 * Builds `<base><#gpi=v1.…>` for export.
 *
 * @security The envelope is appended only as a fragment; a result with a marker in path or query is refused.
 */
export function buildFragmentUrl(baseUrl: string, fragment: string): ModuleResult<string> {
  const base = validateLinkBaseUrl(baseUrl);
  if (!base.ok) return base;
  if (typeof fragment !== 'string' || !FRAGMENT_RE.test(fragment)) return fail('ARTIFACT_MALFORMED');
  const result = base.value + fragment;
  if (containsSensitiveUrlPart(result)) return fail('SENSITIVE_URL_PART');
  return ok(result);
}
