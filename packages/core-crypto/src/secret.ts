import { bytesToNumberBE } from '@noble/curves/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { fail } from './errors.js';

declare const secretBrand: unique symbol;
declare const pointBrand: unique symbol;

/** secp256k1 group order n. */
export const CURVE_ORDER: bigint = secp256k1.Point.Fn.ORDER;

/**
 * A 32-byte secret scalar in [1, n-1]. Instances throw on `JSON.stringify`,
 * `String()`, template interpolation, `util.inspect`/`console.log`, `slice`, `subarray`,
 * `toReversed`, `toSorted`, `with` and `toBase64`.
 *
 * @security Best-effort guardrail (audit S3-08, L4-I3), not a boundary: spread, `Array.from`, `Buffer.from`,
 * `structuredClone`, `TextDecoder`, element-wise methods such as `map` and `join`, and the native `toHex` (which
 * `@noble/curves` itself uses to read secret keys) still read the bytes. Long-lived keys belong in a
 * `@ghostpay/secret-box` `SecretBox` (apps/web `session.ts` does this); a `SecretScalar` should only be a short-lived
 * temporary, wiped with {@link zeroize}.
 */
export type SecretScalar = Uint8Array & { readonly [secretBrand]: 'SecretScalar' };

/** A validated 33-byte compressed SEC1 secp256k1 public key (not infinity). */
export type CompressedPoint = Uint8Array & { readonly [pointBrand]: 'CompressedPoint' };

const INSPECT = Symbol.for('nodejs.util.inspect.custom');
const REDACTED = 'GhostPay secret value must not be serialized, logged or stringified';

/** @internal Uint8Array whose every textual/serialization path throws. */
class SecretBytes extends Uint8Array<ArrayBuffer> {
  public constructor(length: number) {
    super(new ArrayBuffer(length));
  }
  public static get [Symbol.species](): Uint8ArrayConstructor {
    return Uint8Array;
  }
  public toJSON(): never {
    throw new TypeError(REDACTED);
  }
  public override toString(): never {
    throw new TypeError(REDACTED);
  }
  public override toLocaleString(): never {
    throw new TypeError(REDACTED);
  }
  public [INSPECT](): never {
    throw new TypeError(REDACTED);
  }
  public [Symbol.toPrimitive](): never {
    throw new TypeError(REDACTED);
  }
  // S3-08: `slice`/`subarray` used to return a plain, unprotected Uint8Array through the species override.
  // Copy a secret only through `unsafeRevealSecret`, or hold it in a `@ghostpay/secret-box` SecretBox.
  public override slice(): never {
    throw new TypeError(REDACTED);
  }
  public override subarray(): never {
    throw new TypeError(REDACTED);
  }
  // L4-I3: the ES2023 copies create a plain Uint8Array directly (no species), and `toBase64` (current browsers) is
  // text. Not `toHex`: @noble/curves reads every secret key through `bytes.toHex()` where the engine has it.
  public toReversed(): never {
    throw new TypeError(REDACTED);
  }
  public toSorted(): never {
    throw new TypeError(REDACTED);
  }
  public with(): never {
    throw new TypeError(REDACTED);
  }
  public toBase64(): never {
    throw new TypeError(REDACTED);
  }
}

const TYPED_ARRAY_PROTO = Reflect.getPrototypeOf(Uint8Array.prototype) as object;

function getIntrinsicGetter<T>(proto: object, prop: PropertyKey): (this: unknown) => T {
  return (Reflect.getOwnPropertyDescriptor(proto, prop) as { readonly get: (this: unknown) => T }).get;
}

const TYPED_ARRAY_TAG = getIntrinsicGetter<string | undefined>(TYPED_ARRAY_PROTO, Symbol.toStringTag);
const TYPED_ARRAY_LENGTH = getIntrinsicGetter<number>(TYPED_ARRAY_PROTO, 'length');
const TYPED_ARRAY_BYTE_OFFSET = getIntrinsicGetter<number>(TYPED_ARRAY_PROTO, 'byteOffset');
const TYPED_ARRAY_BUFFER = getIntrinsicGetter<ArrayBufferLike>(TYPED_ARRAY_PROTO, 'buffer');
const ARRAY_BUFFER_BYTE_LENGTH = getIntrinsicGetter<number>(ArrayBuffer.prototype, 'byteLength');

function isUnsharedArrayBuffer(buf: unknown): boolean {
  try {
    ARRAY_BUFFER_BYTE_LENGTH.call(buf);
    return true;
  } catch {
    return false;
  }
}

/** @internal True for genuine unshared `Uint8Array` views (including `SecretBytes`, `Buffer`, and cross-realm views). */
export function isByteArray(value: unknown): value is Uint8Array {
  if (!ArrayBuffer.isView(value) || TYPED_ARRAY_TAG.call(value) !== 'Uint8Array') return false;
  return isUnsharedArrayBuffer(TYPED_ARRAY_BUFFER.call(value));
}

/** @internal Reads intrinsic `%TypedArray%.prototype.length` (returns `0` on non-Uint8Array, SharedArrayBuffer, or detached buffers). */
export function byteLengthOf(bytes: unknown): number {
  if (!isByteArray(bytes)) return 0;
  return TYPED_ARRAY_LENGTH.call(bytes);
}

/** @internal Validates `isByteArray(bytes)` and intrinsic length `expectedLen`, returning a detached-safe private copy. */
export function copyCanonicalBytes(bytes: unknown, expectedLen: number): Uint8Array | null {
  if (!isByteArray(bytes)) return null;
  const len = TYPED_ARRAY_LENGTH.call(bytes);
  if (len !== expectedLen) return null;
  const view = new Uint8Array(TYPED_ARRAY_BUFFER.call(bytes), TYPED_ARRAY_BYTE_OFFSET.call(bytes), len);
  const copy = new Uint8Array(len);
  copy.set(view);
  return copy;
}

/** @internal Wrap raw bytes (already validated) as a redacting secret. Copies. */
export function wrapSecret(bytes: Uint8Array): SecretScalar {
  const s = new SecretBytes(bytes.length);
  s.set(bytes);
  return s as unknown as SecretScalar;
}

/** @internal True when `bytes` is a canonical scalar encoding in [1, n-1]. */
export function isScalarBytes(bytes: Uint8Array): boolean {
  const copy = copyCanonicalBytes(bytes, 32);
  if (copy === null) return false;
  const v = bytesToNumberBE(copy);
  zeroize(copy);
  return v >= 1n && v < CURVE_ORDER;
}

/**
 * Wraps 32 raw bytes as a {@link SecretScalar} after range validation.
 *
 * @remarks Big-endian, must be in [1, n-1]; zero and values >= n are rejected
 * (never silently reduced). The input is copied; the caller should zeroize its
 * own copy with {@link zeroize}.
 *
 * @param bytes Exactly 32 big-endian bytes.
 * @returns A redacting secret wrapper.
 * @throws {GhostPayCryptoError} `INVALID_SCALAR` on wrong length or range.
 * @security The returned value must never be logged, serialized or sent to an RPC.
 * @testVector scheme1-001
 */
export function secretScalarFromBytes(bytes: Uint8Array): SecretScalar {
  const copy = copyCanonicalBytes(bytes, 32);
  if (copy === null) fail('INVALID_SCALAR');
  const v = bytesToNumberBE(copy);
  if (v < 1n || v >= CURVE_ORDER) {
    zeroize(copy);
    fail('INVALID_SCALAR');
  }
  const secret = wrapSecret(copy);
  zeroize(copy);
  return secret;
}

/**
 * Returns a plain, non-redacting copy of the secret bytes.
 *
 * @remarks Deliberately awkward name: use only at an explicit export boundary
 * (for example an encrypted backup), then {@link zeroize} the copy. Fails closed
 * on zeroized or otherwise non-canonical scalars; use {@link isZeroized} to verify
 * post-zeroization state.
 *
 * @param secret Secret to expose.
 * @returns A fresh plain `Uint8Array` copy.
 * @throws {GhostPayCryptoError} `INVALID_SCALAR` if `secret` is not a valid canonical scalar.
 * @security The copy is unprotected; callers own its confidentiality.
 */
export function unsafeRevealSecret(secret: SecretScalar): Uint8Array {
  const copy = copyCanonicalBytes(secret, 32);
  if (copy === null) fail('INVALID_SCALAR');
  const v = bytesToNumberBE(copy);
  if (v < 1n || v >= CURVE_ORDER) {
    zeroize(copy);
    fail('INVALID_SCALAR');
  }
  return copy;
}

/**
 * Best-effort overwrite of byte buffers with zeros.
 *
 * @remarks JavaScript engines may have copied the data (JIT, GC compaction,
 * structured clone), so this reduces but cannot eliminate residue.
 *
 * @param buffers Buffers to overwrite in place.
 * @security Not a guarantee of erasure; see README.
 */
export function zeroize(...buffers: readonly Uint8Array[]): void {
  for (const b of buffers) b.fill(0);
}

/**
 * Returns `true` when `bytes` is a non-empty `Uint8Array` whose every byte is zero.
 *
 * @remarks Use this to inspect post-{@link zeroize} state instead of calling
 * {@link unsafeRevealSecret}, which refuses zeroized or non-canonical scalars.
 *
 * @param bytes Buffer or {@link SecretScalar} to inspect.
 * @returns `true` if `bytes` is a non-empty `Uint8Array` of all zero bytes; `false` otherwise.
 * @security Never copies or returns secret bytes; scans every byte without short-circuiting.
 */
export function isZeroized(bytes: Uint8Array): boolean {
  const len = byteLengthOf(bytes);
  if (len === 0) return false;
  const view = new Uint8Array(TYPED_ARRAY_BUFFER.call(bytes), TYPED_ARRAY_BYTE_OFFSET.call(bytes), len);
  let acc = 0;
  for (let i = 0; i < len; i++) acc |= view[i] as number;
  return acc === 0;
}

/**
 * Validates and copies a 33-byte compressed secp256k1 public key.
 *
 * @remarks Accepts only prefix 02/03 with an on-curve x. Uncompressed (65-byte),
 * hybrid, infinity and wrong-length encodings are rejected.
 *
 * @param bytes Candidate SEC1 compressed encoding.
 * @returns Branded copy.
 * @throws {GhostPayCryptoError} `INVALID_POINT`.
 * @security Public data only.
 * @testVector scheme1-001
 */
export function parseCompressedPoint(bytes: Uint8Array): CompressedPoint {
  const copy = copyCanonicalBytes(bytes, 33);
  if (copy === null) fail('INVALID_POINT');
  if (copy[0] !== 0x02 && copy[0] !== 0x03) fail('INVALID_POINT');
  try {
    secp256k1.Point.fromBytes(copy);
  } catch {
    return fail('INVALID_POINT');
  }
  return copy as CompressedPoint;
}
