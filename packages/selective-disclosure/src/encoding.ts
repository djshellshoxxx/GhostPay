/**
 * Strict encodings shared by all P12 statements (DESIGN.md section 2). Pure; no I/O.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { canonicalize } from '@ghostpay/invoice-schema';
import { SelectiveDisclosureError, type HexString, type StatementContext } from './types.js';

export const CURVE_ORDER: bigint = secp256k1.Point.Fn.ORDER;
const HALF_ORDER = CURVE_ORDER >> 1n;
export const MAX_VALIDITY_SEC = 31_622_400; // 366 days
const HEX_RE = /^0x(?:[0-9a-f]{2})*$/;
const AUDIENCE_RE = /^[\x20-\x7e]{1,80}$/;

export type Point = InstanceType<typeof secp256k1.Point>;

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === null || proto === Object.prototype;
}

/** True iff `v` is a plain object whose own keys are exactly `keys` (order-insensitive). */
export function hasExactKeys(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  if (!isPlainObject(v)) return false;
  const own = Object.keys(v);
  if (own.length !== keys.length) return false;
  return keys.every((k) => Object.prototype.hasOwnProperty.call(v, k));
}

/** Lowercase 0x-hex of exactly `bytes` bytes, else undefined. */
export function parseHex(v: unknown, bytes: number): Uint8Array | undefined {
  if (typeof v !== 'string' || v.length !== 2 + 2 * bytes || !HEX_RE.test(v)) return undefined;
  return hexToBytes(v.slice(2));
}

export function toHex(b: Uint8Array): HexString {
  return `0x${bytesToHex(b)}`;
}

export function isSafeUint(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Parses a 33-byte compressed point (not infinity). */
export function parsePoint(v: unknown): Point | undefined {
  const b = parseHex(v, 33);
  if (b === undefined) return undefined;
  try {
    const p = secp256k1.Point.fromBytes(b);
    p.assertValidity();
    return p.is0() ? undefined : p;
  } catch {
    return undefined;
  }
}

export function pointBytes(p: Point): Uint8Array {
  return p.toBytes(true);
}

/**
 * Lowercase EVM address of a point. Throws SelectiveDisclosureError('BAD_INPUT') for infinity (it has no address).
 * Call sites either pre-check `is0()` or sit inside a try that maps failure to a fixed reason.
 */
export function addressOf(p: Point): HexString {
  if (p.is0()) throw new SelectiveDisclosureError('BAD_INPUT');
  return toHex(keccak_256(p.toBytes(false).subarray(1)).subarray(12));
}

/** Validates the shape of a signed context (not the verifier expectations). */
export function parseContext(v: unknown): StatementContext | undefined {
  if (!hasExactKeys(v, ['audience', 'challenge', 'issuedAt', 'expiresAt'])) return undefined;
  const { audience, challenge, issuedAt, expiresAt } = v;
  if (typeof audience !== 'string' || !AUDIENCE_RE.test(audience) || audience.trim() !== audience) return undefined;
  if (parseHex(challenge, 32) === undefined) return undefined;
  if (!isSafeUint(issuedAt) || !isSafeUint(expiresAt)) return undefined;
  if (!(issuedAt < expiresAt) || expiresAt - issuedAt > MAX_VALIDITY_SEC) return undefined;
  return { audience, challenge: challenge as HexString, issuedAt, expiresAt };
}

export function canonicalBytes(v: unknown): Uint8Array {
  return utf8ToBytes(canonicalize(v));
}

function assertTag(tag: string): void {
  if (!tag.endsWith('\0')) throw new SelectiveDisclosureError('BAD_INPUT');
}

/** sha256(utf8(tag) || parts). `tag` must end in "\0" (throws BAD_INPUT otherwise). */
export function taggedSha256(tag: string, ...parts: Uint8Array[]): Uint8Array {
  assertTag(tag);
  return sha256(concatBytes(utf8ToBytes(tag), ...parts));
}

export function taggedKeccak(tag: string, ...parts: Uint8Array[]): Uint8Array {
  assertTag(tag);
  return keccak_256(concatBytes(utf8ToBytes(tag), ...parts));
}

/** EIP-191 personal-message text for a statement payload. */
export function personalMessage(statement: string, version: number, payload: unknown): string {
  return `GhostPay selective disclosure\nstatement: ${statement}/v${version}\n${canonicalize(payload)}`;
}

/** keccak256("\x19Ethereum Signed Message:\n" + byteLength + message). */
export function eip191Digest(message: string): Uint8Array {
  const body = utf8ToBytes(message);
  return keccak_256(concatBytes(utf8ToBytes(`\x19Ethereum Signed Message:\n${body.length}`), body));
}

/** Signs an EIP-191 digest; returns 65-byte r||s||v with v in {27,28}, low-s. */
export function signEip191(digest: Uint8Array, secret: Uint8Array): Uint8Array {
  if (digest.length !== 32) throw new SelectiveDisclosureError('BAD_INPUT');
  // noble 'recovered' format is recovery||r||s.
  const rec = secp256k1.sign(digest, secret, { prehash: false, lowS: true, format: 'recovered' });
  const recovery = rec[0];
  if (recovery !== 0 && recovery !== 1) throw new SelectiveDisclosureError('BAD_SECRET');
  const out = new Uint8Array(65);
  out.set(rec.subarray(1, 65), 0);
  out[64] = 27 + recovery;
  return out;
}

/** Recovers the signer address of a strict 65-byte r||s||v signature over `digest`, else undefined. */
export function recoverEip191Address(digest: Uint8Array, sig: Uint8Array): HexString | undefined {
  if (sig.length !== 65 || digest.length !== 32) return undefined;
  const v = sig[64] as number;
  if (v !== 27 && v !== 28) return undefined;
  const r = bytesToNumberBE(sig.subarray(0, 32));
  const s = bytesToNumberBE(sig.subarray(32, 64));
  if (r === 0n || r >= CURVE_ORDER || s === 0n || s > HALF_ORDER) return undefined;
  try {
    const rec = concatBytes(new Uint8Array([v - 27]), sig.subarray(0, 64));
    const pub = secp256k1.recoverPublicKey(rec, digest, { prehash: false });
    return addressOf(secp256k1.Point.fromBytes(pub));
  } catch {
    return undefined;
  }
}

/** Compact 64-byte low-s secp256k1 signature over a 32-byte digest. */
export function signCompact(digest: Uint8Array, secret: Uint8Array): Uint8Array {
  if (digest.length !== 32) throw new SelectiveDisclosureError('BAD_INPUT');
  return secp256k1.sign(digest, secret, { prehash: false, lowS: true });
}

export function verifyCompact(sig: Uint8Array, digest: Uint8Array, publicKey: Uint8Array): boolean {
  if (sig.length !== 64 || digest.length !== 32 || publicKey.length !== 33) return false;
  try {
    return secp256k1.verify(sig, digest, publicKey, { prehash: false, lowS: true });
  } catch {
    return false;
  }
}

/** Best-effort wipe of a temporary secret buffer. */
export function wipe(b: Uint8Array | undefined): void {
  if (b !== undefined) b.fill(0);
}
