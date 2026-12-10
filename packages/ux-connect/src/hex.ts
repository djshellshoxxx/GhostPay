/**
 * Strict hex / address / signature validators and display-text hygiene helpers
 * shared by the connect modules. Pure functions, no I/O.
 *
 * @security Every value that crosses a trust boundary (wallet responses,
 * links, imported JSON) is validated here before any other module trusts it.
 */

/** Discriminated result used by all fallible functions (never throws on bad input). */
export type Result<T, E = string> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

/** Build a success result. */
export const ok = <T>(value: T): { readonly ok: true; readonly value: T } => ({ ok: true, value });
/** Build a failure result. */
export const err = <E>(error: E): { readonly ok: false; readonly error: E } => ({ ok: false, error });

/** True for non-null, non-array objects. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** True for safe non-negative integers (suitable for timestamps, nonces, counts). */
export function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** True for safe strictly-positive integers (suitable for EVM chain IDs and positive IDs). */
export function isSafePositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

/**
 * Control, format (BiDi overrides, zero-width), private-use and Unicode tag
 * characters that can spoof hardware-wallet review lines or wallet labels.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_DISPLAY_CHAR = /[\u0000-\u001f\u007f-\u009f]|\p{Cf}|\p{Co}|[\u{E0000}-\u{E007F}]/u;
// eslint-disable-next-line no-control-regex
const UNSAFE_DISPLAY_GLOBAL = /[\u0000-\u001f\u007f-\u009f]|\p{Cf}|\p{Co}|[\u{E0000}-\u{E007F}]/gu;

/** True if a string contains control, BiDi/format, private-use, or Unicode tag characters. */
export function hasUnsafeDisplayChars(s: string): boolean {
  return UNSAFE_DISPLAY_CHAR.test(s);
}

/**
 * Strip control, newline, BiDi/format, private-use, and Unicode tag characters
 * so untrusted strings cannot inject fake review lines or reorder displayed text.
 */
export function sanitizeDisplayText(v: unknown, maxLen = 200): string {
  if (typeof v !== 'string') return '';
  const limit = isSafeNonNegativeInt(maxLen) ? maxLen : 200;
  // Bound input slice before regex work so hostile megabyte strings cannot stall.
  const bounded = v.slice(0, Math.max(limit * 4, 4096));
  const singleLine = bounded.replace(/[\r\n\t]+/g, ' ');
  return singleLine.replace(UNSAFE_DISPLAY_GLOBAL, '').slice(0, limit);
}

/** 0x-prefixed (lowercase or uppercase) hex of any even length, including "0x". */
export function isHexData(v: unknown): v is string {
  return typeof v === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(v);
}

/** 20-byte address, case-insensitive. EIP-55 checksum is NOT verified (needs keccak). */
export function isAddress(v: unknown): v is string {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
}

/** 32-byte hash. */
export function isBytes32(v: unknown): v is string {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);
}

/** JSON-RPC QUANTITY: "0x0" or 0x without leading zeros, max 32 bytes. */
export function isHexQuantity(v: unknown): v is string {
  return typeof v === 'string' && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(v);
}

/** Parse a QUANTITY to bigint, or null if invalid. */
export function quantityToBigInt(v: unknown): bigint | null {
  return isHexQuantity(v) ? BigInt(v) : null;
}

const MAX_SAFE_BI = BigInt(Number.MAX_SAFE_INTEGER);
const U256_MAX = (1n << 256n) - 1n;

/**
 * Strictly parse a positive EIP-155 chain ID (safe integer or bounded decimal/hex string)
 * without precision loss above `Number.MAX_SAFE_INTEGER` or unbounded BigInt parsing.
 */
export function parseSafePositiveChainId(v: unknown): number | null {
  if (typeof v === 'number') return isSafePositiveInt(v) ? v : null;
  if (typeof v !== 'string') return null;
  if (/^[1-9][0-9]{0,15}$/.test(v)) {
    const bi = BigInt(v);
    return bi > 0n && bi <= MAX_SAFE_BI ? Number(bi) : null;
  }
  if (/^0x[0-9a-fA-F]{1,16}$/.test(v)) {
    const bi = BigInt(v);
    return bi > 0n && bi <= MAX_SAFE_BI ? Number(bi) : null;
  }
  return null;
}

/**
 * Strictly parse a uint256 scalar from bigint, safe non-negative integer,
 * decimal string, or 0x-prefixed hex string. Returns null on overflow or malformed input.
 */
export function parseStrictUint256(v: unknown): bigint | null {
  if (typeof v === 'bigint') return v >= 0n && v <= U256_MAX ? v : null;
  if (typeof v === 'number') return isSafeNonNegativeInt(v) ? BigInt(v) : null;
  if (typeof v !== 'string') return null;
  if (/^[0-9]{1,78}$/.test(v)) {
    const bi = BigInt(v);
    return bi <= U256_MAX ? bi : null;
  }
  if (/^0x[0-9a-fA-F]{1,64}$/.test(v)) {
    const bi = BigInt(v);
    return bi <= U256_MAX ? bi : null;
  }
  return null;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Verify an untrusted JSON/object value is acyclic, within depth and node bounds,
 * and carries no prototype-polluting own keys (`__proto__`, `constructor`, `prototype`).
 */
export function validateObjectGraph(root: unknown, maxDepth = 16, maxNodes = 2048): boolean {
  let nodes = 0;
  const ancestors = new Set<object>();

  function walk(node: unknown, depth: number): boolean {
    if (depth > maxDepth) return false;
    nodes += 1;
    if (nodes > maxNodes) return false;
    if (typeof node !== 'object' || node === null) return true;
    if (ancestors.has(node)) return false;
    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (!walk(node[i], depth + 1)) return false;
        }
        return true;
      }
      const proto: unknown = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) return false;
      for (const key of Object.keys(node)) {
        if (FORBIDDEN_KEYS.has(key)) return false;
        if (!walk((node as Record<string, unknown>)[key], depth + 1)) return false;
      }
      return true;
    } finally {
      ancestors.delete(node);
    }
  }

  return walk(root, 0);
}

/** secp256k1 group order. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;

/**
 * Validate a 65-byte r||s||v signature. Rejects zero r/s, r/s >= n, high-s
 * (malleable) and v outside {0,1,27,28}. Anything that is not exactly 65
 * bytes (e.g. a 32-byte private key) is rejected.
 *
 * @security Enforces HWSIG-2: only signatures, never key material, pass the
 * signer boundary. Does NOT prove the signature matches a message (that needs
 * ecrecover, done by the host app with its existing crypto).
 */
export function validateSignature(sig: unknown): Result<string> {
  if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(sig))
    return err('signature must be 65 bytes of hex');
  const r = BigInt('0x' + sig.slice(2, 66));
  const s = BigInt('0x' + sig.slice(66, 130));
  const v = parseInt(sig.slice(130, 132), 16);
  if (r === 0n || r >= N) return err('r out of range');
  if (s === 0n || s >= N) return err('s out of range');
  if (s > HALF_N) return err('s is not in the lower half (malleable)');
  if (v !== 0 && v !== 1 && v !== 27 && v !== 28) return err('invalid v');
  return ok(sig.toLowerCase());
}

/** Format an integer amount with `decimals` as an exact decimal string (no rounding). */
export function formatUnits(value: bigint, decimals: number): string {
  if (typeof value !== 'bigint') throw new TypeError('value must be a bigint');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77)
    throw new RangeError('decimals out of range');
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const s = abs.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const fractionStart = s.length - decimals;
  let fractionEnd = s.length;
  while (fractionEnd > fractionStart && s[fractionEnd - 1] === '0') fractionEnd -= 1;
  const frac = s.slice(fractionStart, fractionEnd);
  return (neg ? '-' : '') + whole + (frac ? '.' + frac : '');
}
