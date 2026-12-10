/**
 * Strict hex / address / signature validators, secp256k1 scalar bounds,
 * safe object-graph cloning, and display-text hygiene helpers shared by the
 * connect modules. Pure functions, no I/O.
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

/** True for non-null plain objects (Object.prototype or null prototype). */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!isRecord(v)) return false;
  try {
    const proto: unknown = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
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
 * Control, Unicode line/paragraph separators (U+2028/U+2029), format (BiDi
 * overrides, zero-width), unpaired surrogates, private-use, blank fillers, and
 * Unicode tag characters that can spoof hardware-wallet review lines or labels.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_DISPLAY_CHAR = /[\u0000-\u001f\u007f-\u009f]|\p{Cf}|\p{Co}|\p{Zl}|\p{Zp}|\p{Cs}|[\u115f\u1160\u2800\u3164\uffa0]|[\u{E0000}-\u{E007F}]/u;
// eslint-disable-next-line no-control-regex
const UNSAFE_DISPLAY_GLOBAL = /[\u0000-\u001f\u007f-\u009f]|\p{Cf}|\p{Co}|\p{Zl}|\p{Zp}|\p{Cs}|[\u115f\u1160\u2800\u3164\uffa0]|[\u{E0000}-\u{E007F}]/gu;

/** True if a string contains control, line-separator, BiDi/format, surrogate, private-use, or tag characters. */
export function hasUnsafeDisplayChars(s: string): boolean {
  return UNSAFE_DISPLAY_CHAR.test(s);
}

/**
 * Strip control, newline, Unicode line/paragraph separators, BiDi/format,
 * private-use, unpaired surrogates, and tag characters so untrusted strings
 * cannot inject fake review lines or reorder displayed text.
 */
export function sanitizeDisplayText(v: unknown, maxLen = 200): string {
  if (typeof v !== 'string') return '';
  const limit = isSafeNonNegativeInt(maxLen) ? Math.min(maxLen, 4096) : 200;
  // Bound input slice before regex work so hostile megabyte strings cannot stall,
  // while staying large enough (>= 64 KiB) that valid EIP-712 fields cannot hide text via padding.
  const bounded = v.slice(0, Math.max(limit * 4, 65_536));
  const singleLine = bounded.replace(/[\r\n\t\u2028\u2029]+/g, ' ');
  const cleaned = singleLine.replace(UNSAFE_DISPLAY_GLOBAL, '');
  return Array.from(cleaned).slice(0, limit).join('');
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
 * decimal string, or 0x/0X-prefixed hex string. Returns null on overflow or malformed input.
 */
export function parseStrictUint256(v: unknown): bigint | null {
  if (typeof v === 'bigint') return v >= 0n && v <= U256_MAX ? v : null;
  if (typeof v === 'number') return isSafeNonNegativeInt(v) ? BigInt(v) : null;
  if (typeof v !== 'string') return null;
  if (/^[0-9]{1,78}$/.test(v)) {
    const bi = BigInt(v);
    return bi <= U256_MAX ? bi : null;
  }
  if (/^0[xX][0-9a-fA-F]{1,64}$/.test(v)) {
    const bi = BigInt('0x' + v.slice(2));
    return bi <= U256_MAX ? bi : null;
  }
  return null;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Validate and deep-clone an untrusted object graph into a clean, deeply frozen
 * plain-object structure:
 * - rejects cycles, depth > maxDepth, node count > maxNodes, cumulative string length > maxStringChars
 * - rejects non-plain prototypes, getter/setter accessors, throwing proxies
 * - rejects `__proto__`, `constructor`, `prototype` own keys
 * - rejects non-finite numbers (`NaN`, `Infinity`), functions, and symbols
 */
export function cloneFrozenObjectGraph(
  root: unknown,
  maxDepth = 16,
  maxNodes = 2048,
  maxStringChars = 64 * 1024,
): Result<unknown> {
  if (!isSafeNonNegativeInt(maxDepth) || !isSafePositiveInt(maxNodes) || !isSafePositiveInt(maxStringChars)) {
    return err('bad graph bounds');
  }
  let nodes = 0;
  let stringChars = 0;
  const ancestors = new Set<object>();

  function walk(node: unknown, depth: number): Result<unknown> {
    if (depth > maxDepth) return err('max depth exceeded');
    nodes += 1;
    if (nodes > maxNodes) return err('max nodes exceeded');
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'bigint') {
      return ok(node);
    }
    if (typeof node === 'number') {
      return Number.isFinite(node) ? ok(node) : err('non-finite number');
    }
    if (typeof node === 'string') {
      stringChars += node.length;
      if (stringChars > maxStringChars) return err('max string size exceeded');
      return ok(node);
    }
    if (typeof node !== 'object') return err('unsupported value type');
    if (ancestors.has(node)) return err('circular structure');
    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        const clonedArr: unknown[] = [];
        for (let i = 0; i < node.length; i += 1) {
          if (!Object.hasOwn(node, i)) return err('sparse array');
          const desc = Object.getOwnPropertyDescriptor(node, i);
          if (desc === undefined || 'get' in desc || 'set' in desc) return err('accessor property');
          const child = walk(desc.value, depth + 1);
          if (!child.ok) return child;
          clonedArr.push(child.value);
        }
        return ok(Object.freeze(clonedArr));
      }
      const proto: unknown = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) return err('non-plain prototype');
      const keys = Object.keys(node);
      const clonedObj: Record<string, unknown> = {};
      for (const key of keys) {
        if (FORBIDDEN_KEYS.has(key)) return err('forbidden key');
        stringChars += key.length;
        if (stringChars > maxStringChars) return err('max string size exceeded');
        const desc = Object.getOwnPropertyDescriptor(node, key);
        if (desc === undefined || 'get' in desc || 'set' in desc) return err('accessor property');
        const child = walk(desc.value, depth + 1);
        if (!child.ok) return child;
        clonedObj[key] = child.value;
      }
      return ok(Object.freeze(clonedObj));
    } catch {
      return err('hostile object access');
    } finally {
      ancestors.delete(node);
    }
  }

  return walk(root, 0);
}

/**
 * Verify an untrusted JSON/object value is acyclic, within depth/node/string bounds,
 * has no accessor properties or throwing proxies, and carries no prototype-polluting own keys.
 */
export function validateObjectGraph(root: unknown, maxDepth = 16, maxNodes = 2048): boolean {
  return cloneFrozenObjectGraph(root, maxDepth, maxNodes).ok;
}

/** secp256k1 group order `n`. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;
const SECP256K1_N_BYTES = new Uint8Array([
  0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
  0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
  0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b,
  0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x41,
]);

/**
 * Check whether a 32-byte buffer encodes a valid secp256k1 scalar (`1 <= key < n`)
 * bytewise without allocating a long-lived `BigInt` copy of the secret.
 */
export function isValidSecp256k1PrivateKey(bytes: Uint8Array): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return false;
  let nonZero = false;
  let cmp = 0; // -1 if < N, 0 if equal so far, 1 if > N
  for (let i = 0; i < 32; i += 1) {
    const b = bytes[i] as number;
    const nb = SECP256K1_N_BYTES[i] as number;
    if (b !== 0) nonZero = true;
    if (cmp === 0 && b !== nb) cmp = b < nb ? -1 : 1;
  }
  return nonZero && cmp === -1;
}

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
