import { keccak_256 } from '@noble/hashes/sha3.js';

const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const MAX_HEX_BYTES = 1024 * 1024;
const MAX_HEX_STRING_LENGTH = 2 + 2 * MAX_HEX_BYTES;

const HEX_BYTES: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

type IntrinsicGetter = (this: unknown) => unknown;

function getGetter(proto: object | null, key: PropertyKey): IntrinsicGetter | undefined {
  if (proto === null) return undefined;
  const desc = Object.getOwnPropertyDescriptor(proto, key);
  if (desc === undefined || !Object.hasOwn(desc, 'get')) return undefined;
  const getter: unknown = Reflect.get(desc, 'get');
  return typeof getter === 'function' ? (getter as IntrinsicGetter) : undefined;
}

const typedArrayProto = Reflect.getPrototypeOf(Uint8Array.prototype);
const typedArrayTagGetter = getGetter(typedArrayProto, Symbol.toStringTag);
const typedArrayBufferGetter = getGetter(typedArrayProto, 'buffer');
const typedArrayByteOffsetGetter = getGetter(typedArrayProto, 'byteOffset');
const typedArrayByteLengthGetter = getGetter(typedArrayProto, 'byteLength');
const arrayBufferDetachedGetter = getGetter(ArrayBuffer.prototype, 'detached');
const sabByteLengthGetter =
  typeof SharedArrayBuffer === 'function' ? getGetter(SharedArrayBuffer.prototype as object, 'byteLength') : undefined;

function isSharedArrayBuffer(buf: unknown): boolean {
  if (sabByteLengthGetter === undefined) return false;
  try {
    sabByteLengthGetter.call(buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * Tests for a `0x`-prefixed, even-length hex string within the package size bound (1 MiB).
 *
 * @param s Candidate value (untrusted).
 * @returns Whether `s` is well-formed hex bytes.
 */
export function isHexBytes(s: unknown): s is string {
  return (
    typeof s === 'string' &&
    s.length >= 2 &&
    s.length <= MAX_HEX_STRING_LENGTH &&
    (s.length & 1) === 0 &&
    s.charCodeAt(0) === 0x30 &&
    s.charCodeAt(1) === 0x78 &&
    HEX_RE.test(s)
  );
}

/**
 * Decodes validated hex into bytes.
 *
 * @param s `0x`-prefixed even-length hex.
 * @returns The bytes.
 * @throws {Error} When `s` is not well-formed hex.
 */
export function hexToBytes(s: string): Uint8Array {
  if (!isHexBytes(s)) throw new Error('invalid hex bytes');
  const out = new Uint8Array((s.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 + 2 * i, 4 + 2 * i), 16);
  return out;
}

/**
 * Encodes bytes as lowercase `0x` hex.
 *
 * @security Accepts genuine same-realm and cross-realm `Uint8Array` (including Node `Buffer`);
 * rejects non-`Uint8Array` values, Proxies, `SharedArrayBuffer`, detached `ArrayBuffer`, and
 * buffers exceeding 1 MiB. Reads raw buffer memory to avoid subclass iterator/length tampering.
 * @param b Bytes.
 * @returns Hex string.
 * @throws {TypeError} On non-`Uint8Array`, `SharedArrayBuffer`, or detached `ArrayBuffer`.
 * @throws {RangeError} When `b` exceeds 1 MiB.
 */
export function bytesToHex(b: Uint8Array): string {
  if (typeof b !== 'object' || b === null || typedArrayTagGetter?.call(b) !== 'Uint8Array') {
    throw new TypeError('expected Uint8Array');
  }
  const buffer = typedArrayBufferGetter?.call(b);
  if (isSharedArrayBuffer(buffer)) throw new TypeError('SharedArrayBuffer is not supported');
  if (arrayBufferDetachedGetter?.call(buffer) === true) throw new TypeError('ArrayBuffer is detached');
  const byteOffset = typedArrayByteOffsetGetter?.call(b) as number;
  const byteLength = typedArrayByteLengthGetter?.call(b) as number;
  if (byteLength > MAX_HEX_BYTES) throw new RangeError('hex input exceeds maximum size');
  const view = new Uint8Array(buffer as ArrayBuffer, byteOffset, byteLength);
  let s = '0x';
  for (let i = 0; i < byteLength; i++) s += HEX_BYTES[view[i] as number] as string;
  return s;
}

/**
 * Keccak-256 of hex-encoded bytes.
 *
 * @param hex `0x` hex input.
 * @returns Lowercase `0x` 32-byte hash.
 * @throws {Error} When `hex` is malformed.
 */
export function keccakHex(hex: string): string {
  return bytesToHex(keccak_256(hexToBytes(hex)));
}
