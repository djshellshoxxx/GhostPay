import type { DigestPort } from '@ghostpay/settlement-provider';
import { RailgunRecoveryError, recoveryFail, type RecoveryReason } from './errors.js';

/** Largest encoded record this module will read (bounds work on hostile input). */
export const MAX_RECORD_BYTES = 1 << 20;
export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const VERSION_RE = /^[1-9][0-9]{0,5}$/;

/** Default `crypto.subtle`; `null` when absent (fail closed at use). */
export const defaultSubtle = (): DigestPort | null => (globalThis.crypto?.subtle as DigestPort | undefined) ?? null;

/**
 * `sha256:` + 64 lowercase hex over `text` (UTF-8) using WebCrypto. No other hashing is used.
 * @throws RailgunRecoveryError DIGEST_UNAVAILABLE when WebCrypto is missing or returns the wrong length.
 */
export async function sha256Text(text: string, subtle: DigestPort | null): Promise<string> {
  if (subtle === null || typeof subtle !== 'object' || typeof subtle.digest !== 'function') return recoveryFail('DIGEST_UNAVAILABLE', 'crypto.subtle is unavailable');
  let out: Uint8Array;
  try {
    out = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(text)));
  } catch {
    return recoveryFail('DIGEST_UNAVAILABLE', 'crypto.subtle digest failed');
  }
  if (out.length !== 32) recoveryFail('DIGEST_UNAVAILABLE', 'crypto.subtle returned an unexpected digest length');
  return 'sha256:' + Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Envelope v1 layout (UTF-8, `\n` separators, no trailing newline):
 *   line 1: `<tag>/v<version>`
 *   line 2: `sha256:<hex>` = SHA-256 of `line1 + "\n" + body`
 *   rest:   canonical JSON body (the caller re-encodes and compares, so only one byte sequence is accepted)
 */
export async function encodeEnvelope(tag: string, version: number, body: string, subtle: DigestPort | null): Promise<Uint8Array> {
  const head = `${tag}/v${String(version)}`;
  return new TextEncoder().encode(`${head}\n${await sha256Text(`${head}\n${body}`, subtle)}\n${body}`);
}

/**
 * Reads the header first: an unknown version is refused before the digest or body is looked at. Then the integrity
 * digest is checked before the body is parsed.
 * @returns The body text (not yet parsed).
 */
export async function decodeEnvelope(
  raw: unknown, tag: string, supportedVersion: number, subtle: DigestPort | null,
  reasons: { readonly malformed: RecoveryReason; readonly integrity: RecoveryReason; readonly version: RecoveryReason },
): Promise<string> {
  return (await decodeEnvelopeVersion(raw, tag, [supportedVersion], subtle, reasons)).body;
}

/**
 * {@link decodeEnvelope} for a record with several readable versions (R2, REG-INFO-3: restore sessions). Same checks,
 * in the same order; any version outside `versions` is refused before the digest or body is looked at.
 * @returns The version found in the header and the body text (not yet parsed).
 */
export async function decodeEnvelopeVersion(
  raw: unknown, tag: string, versions: readonly number[], subtle: DigestPort | null,
  reasons: { readonly malformed: RecoveryReason; readonly integrity: RecoveryReason; readonly version: RecoveryReason },
): Promise<{ readonly version: number; readonly body: string }> {
  if (!(raw instanceof Uint8Array) || raw.length > MAX_RECORD_BYTES) return recoveryFail(reasons.malformed, 'record must be bytes of bounded size');
  // The header is read from raw bytes (printable ASCII only) so a future version may use any body encoding.
  const end = raw.indexOf(0x0a);
  const headBytes = raw.subarray(0, end < 0 ? raw.length : end);
  if (headBytes.length > 128 || headBytes.some((b) => b < 0x20 || b > 0x7e)) return recoveryFail(reasons.malformed, 'record header is not recognised');
  const head = String.fromCharCode(...headBytes);
  const prefix = `${tag}/v`;
  if (!head.startsWith(prefix) || !VERSION_RE.test(head.slice(prefix.length))) return recoveryFail(reasons.malformed, 'record header is not recognised');
  const version = Number(head.slice(prefix.length));
  if (!versions.includes(version)) return recoveryFail(reasons.version, 'record version is not supported; refusing to parse');
  if (end < 0) return recoveryFail(reasons.malformed, 'record is truncated');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    return recoveryFail(reasons.malformed, 'record is not valid UTF-8');
  }
  const nl1 = head.length;
  const nl2 = text.indexOf('\n', nl1 + 1);
  if (nl2 < 0) return recoveryFail(reasons.malformed, 'record is truncated');
  const digest = text.slice(nl1 + 1, nl2);
  if (!DIGEST_RE.test(digest)) return recoveryFail(reasons.malformed, 'record digest line is malformed');
  const body = text.slice(nl2 + 1);
  if ((await sha256Text(`${head}\n${body}`, subtle)) !== digest) return recoveryFail(reasons.integrity, 'record integrity digest does not match');
  return { version, body };
}

/** JSON.parse that maps syntax errors to `reason` (never echoes the input). */
export function parseJson(body: string, reason: RecoveryReason): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return recoveryFail(reason, 'record body is not JSON');
  }
}

/** Plain object with exactly `keys` as own enumerable properties (no prototype tricks, no extras). */
export function exactRecord(v: unknown, keys: readonly string[], reason: RecoveryReason, what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return recoveryFail(reason, `${what} must be an object`);
  const proto = Object.getPrototypeOf(v) as unknown;
  if (proto !== Object.prototype && proto !== null) return recoveryFail(reason, `${what} must be a plain object`);
  const own = Object.keys(v);
  if (own.length !== keys.length || !keys.every((k) => Object.hasOwn(v, k))) return recoveryFail(reason, `${what} has missing or unexpected fields`);
  return v as Record<string, unknown>;
}

/**
 * Plain object with every key of `required`, any subset of `optional`, and nothing else (R1: additive optional
 * fields). An optional key present with value `undefined` counts as absent.
 */
export function shapeRecord(v: unknown, required: readonly string[], optional: readonly string[], reason: RecoveryReason, what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return recoveryFail(reason, `${what} must be an object`);
  const proto = Object.getPrototypeOf(v) as unknown;
  if (proto !== Object.prototype && proto !== null) return recoveryFail(reason, `${what} must be a plain object`);
  const rec = v as Record<string, unknown>;
  const own = Object.keys(v).filter((k) => !(optional.includes(k) && rec[k] === undefined));
  if (!required.every((k) => Object.hasOwn(v, k)) || !own.every((k) => required.includes(k) || optional.includes(k))) {
    return recoveryFail(reason, `${what} has missing or unexpected fields`);
  }
  return rec;
}

/** Dense array copy of at most `max` items. */
export function boundedArray(v: unknown, max: number, reason: RecoveryReason, what: string): unknown[] {
  if (!Array.isArray(v) || v.length > max) return recoveryFail(reason, `${what} must be an array of at most ${String(max)} items`);
  for (let i = 0; i < v.length; i++) if (!Object.hasOwn(v, i)) recoveryFail(reason, `${what} must not have holes`);
  return Array.from(v as unknown[]);
}

export const isBlock = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** Re-throws recovery errors unchanged; anything else becomes `reason` with a fixed message. */
export function rethrowAs(e: unknown, reason: RecoveryReason, message: string): never {
  if (e instanceof RailgunRecoveryError) throw e;
  return recoveryFail(reason, message);
}
