import { fail, type ExternalPoolErrorCode } from '@ghostpay/external-pools';
import { getAddress, isAddress, type Address } from 'viem';

/** BN254 scalar field order `r` (circom / snarkjs). */
export const SNARK_SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/** BN254 base field prime `q`. */
export const BN254_BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

/** Maximum Solidity `uint256`. */
export const MAX_UINT256 = (1n << 256n) - 1n;

/** Zero address constant. */
export const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

/** Maximum LeanIMT tree depth supported by the circuits and contracts. */
export const MAX_TREE_DEPTH = 32;

/** Maximum LeanIMT leaf count (`2^32`). */
export const MAX_TREE_LEAVES = 2 ** MAX_TREE_DEPTH;

/** Canonical unsigned decimal integer string (no leading zeros, up to 78 digits). */
export const CANONICAL_DEC = /^(?:0|[1-9]\d{0,77})$/;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const TYPED_PROTO = Reflect.getPrototypeOf(Uint8Array.prototype) as {
  fill: (this: Uint8Array, value: number) => Uint8Array;
  set: (this: Uint8Array, source: ArrayLike<number>) => void;
};
function captureGetter<This, R>(target: object, key: string): (self: This) => R {
  const desc = Object.getOwnPropertyDescriptor(target, key) as { readonly get?: unknown } | undefined;
  const fn = desc?.get;
  if (typeof fn !== 'function') {
    throw new TypeError(`missing getter ${key}`);
  }
  const typed = fn as (this: This) => R;
  return (self: This): R => typed.call(self);
}

const getBuffer = captureGetter<Uint8Array, ArrayBufferLike>(TYPED_PROTO, 'buffer');
const getByteOffset = captureGetter<Uint8Array, number>(TYPED_PROTO, 'byteOffset');
const getByteLength = captureGetter<Uint8Array, number>(TYPED_PROTO, 'byteLength');
const getAbByteLength = captureGetter<ArrayBufferLike, number>(ArrayBuffer.prototype, 'byteLength');

/** Overwrites a `Uint8Array` with zeroes using the intrinsic `%TypedArray%.prototype.fill` captured at module load. */
export function wipeBytes(b: Uint8Array | null | undefined): void {
  if (b !== null && b !== undefined) TYPED_PROTO.fill.call(b, 0);
}

/** Validates `v` is a regular (non-`SharedArrayBuffer`, non-`Proxy`, non-detached) `Uint8Array` and returns a clean un-subclassed copy. */
export function cloneRegularUint8Array(
  v: unknown,
  what: string,
  code: ExternalPoolErrorCode = 'INVALID_INPUT',
  opts: { readonly exactLength?: number; readonly maxLength?: number } = {},
): Uint8Array {
  if (!(v instanceof Uint8Array)) return fail(code, `${what} must be a Uint8Array`);
  let buf: ArrayBufferLike;
  let byteOffset: number;
  let byteLength: number;
  try {
    buf = getBuffer(v);
    byteOffset = getByteOffset(v);
    byteLength = getByteLength(v);
  } catch {
    return fail(code, `${what} must be a regular Uint8Array`);
  }
  if (typeof SharedArrayBuffer !== 'undefined' && buf instanceof SharedArrayBuffer) {
    return fail(code, `${what} must not be backed by SharedArrayBuffer`);
  }
  try {
    getAbByteLength(buf);
  } catch {
    return fail(code, `${what} must not be backed by SharedArrayBuffer`);
  }
  if (opts.exactLength !== undefined) {
    if (byteLength !== opts.exactLength) return fail(code, `${what} must be ${String(opts.exactLength)} bytes`);
  } else if (byteLength === 0) {
    return fail(code, `${what} must be non-empty`);
  }
  if (opts.maxLength !== undefined && byteLength > opts.maxLength) {
    return fail(code, `${what} exceeds maximum length`);
  }
  const copy = new Uint8Array(byteLength);
  try {
    TYPED_PROTO.set.call(copy, new Uint8Array(buf, byteOffset, byteLength));
  } catch {
    return fail(code, `${what} must be backed by an attached ArrayBuffer`);
  }
  return copy;
}

/** Validates a bigint is inside `[0, SNARK_SCALAR_FIELD)` (or `(0, SNARK_SCALAR_FIELD)` when `nonZero` is true). */
export function assertFieldElement(
  v: unknown,
  what: string,
  code: ExternalPoolErrorCode = 'INVALID_INPUT',
  nonZero = false,
): bigint {
  if (typeof v !== 'bigint' || v < 0n || v >= SNARK_SCALAR_FIELD || (nonZero && v === 0n)) {
    return fail(code, `${what} is outside the BN254 scalar field`);
  }
  return v;
}

/** Parses a canonical non-negative decimal integer string (or bigint) bounded by `max`. */
export function parseCanonicalUint(
  v: unknown,
  what: string,
  code: ExternalPoolErrorCode = 'INVALID_INPUT',
  max: bigint = MAX_UINT256,
): bigint {
  let n: bigint;
  if (typeof v === 'bigint') {
    n = v;
  } else if (typeof v === 'string' && CANONICAL_DEC.test(v)) {
    n = BigInt(v);
  } else {
    return fail(code, `${what} is not a canonical unsigned integer`);
  }
  if (n < 0n || n > max) return fail(code, `${what} is out of range`);
  return n;
}

/** Validates `v` is a dense (non-sparse) array. */
export function assertDenseArray<T>(
  v: unknown,
  what: string,
  code: ExternalPoolErrorCode = 'INVALID_INPUT',
): readonly T[] {
  if (!Array.isArray(v)) return fail(code, `${what} must be an array`);
  for (let i = 0; i < v.length; i++) {
    if (!Object.hasOwn(v, i)) return fail(code, `${what} must not be sparse`);
  }
  return v as readonly T[];
}

/** Validates `v` is an EVM address and not the zero address, returning checksummed address. */
export function assertNonZeroAddress(
  v: unknown,
  what: string,
  code: ExternalPoolErrorCode = 'INVALID_INPUT',
): Address {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) {
    return fail(code, `${what} is not a valid address`);
  }
  const addr = getAddress(v);
  if (addr === ZERO_ADDRESS) return fail(code, `${what} must not be the zero address`);
  return addr;
}

/** Validates `v` is an ordinary plain object (no custom prototype, symbols, accessors, or forbidden proto keys). */
export function assertSafePlainObject(
  v: unknown,
  what: string,
  code: ExternalPoolErrorCode = 'INVALID_INPUT',
): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return fail(code, `${what} is not an object`);
  }
  const proto = Object.getPrototypeOf(v) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return fail(code, `${what} must be a plain object`);
  }
  if (Object.getOwnPropertySymbols(v).length > 0) {
    return fail(code, `${what} must not contain symbol properties`);
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(v)) {
    if (FORBIDDEN_KEYS.has(key)) return fail(code, `${what} contains forbidden key ${key}`);
    const desc = Object.getOwnPropertyDescriptor(v, key);
    if (desc === undefined || !('value' in desc)) {
      return fail(code, `${what} must not contain accessor properties`);
    }
    Object.defineProperty(out, key, { value: desc.value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

type JsonFrame =
  | { kind: 'obj'; keys: Set<string>; expect: 'key_or_end' | 'key' | 'colon' | 'value' | 'comma_or_end' }
  | { kind: 'arr'; expect: 'value_or_end' | 'value' | 'comma_or_end' };

function skipWs(text: string, pos: number): number {
  while (pos < text.length) {
    const ch = text.charCodeAt(pos);
    if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0a && ch !== 0x0d) break;
    pos += 1;
  }
  return pos;
}

function scanStringEnd(text: string, start: number): number {
  let pos = start + 1;
  while (pos < text.length) {
    const ch = text.charCodeAt(pos++);
    if (ch === 0x5c) {
      if (pos >= text.length) throw new Error('unterminated escape');
      pos += 1;
    } else if (ch === 0x22) {
      return pos;
    }
  }
  throw new Error('unterminated string');
}

function scanPrimitiveEnd(text: string, start: number): number {
  let pos = start;
  while (pos < text.length) {
    const ch = text.charCodeAt(pos);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d || ch === 0x2c || ch === 0x5d || ch === 0x7d) break;
    if (ch === 0x22 || ch === 0x5b || ch === 0x7b || ch === 0x3a) throw new Error('unexpected token');
    pos += 1;
  }
  if (pos === start) throw new Error('empty token');
  return pos;
}

/**
 * Parses JSON text in linear time while rejecting duplicate object keys (including Unicode-escaped duplicates),
 * prototype-pollution keys (`__proto__`, `constructor`, `prototype`), and excessive nesting depth.
 */
export function parseSafeJson(
  text: string,
  code: ExternalPoolErrorCode,
  message: string,
  maxDepth = 32,
): unknown {
  try {
    const stack: JsonFrame[] = [];
    let pos = skipWs(text, 0);
    let rootDone = false;

    const advanceParent = (): void => {
      const top = stack[stack.length - 1];
      if (top === undefined) rootDone = true;
      else top.expect = 'comma_or_end';
    };

    const consumeValue = (ch: number, parent: JsonFrame | undefined): number => {
      if (ch === 0x7b || ch === 0x5b) {
        if (stack.length >= maxDepth) throw new Error('depth');
        if (parent !== undefined) parent.expect = 'comma_or_end';
        stack.push(
          ch === 0x7b
            ? { kind: 'obj', keys: new Set(), expect: 'key_or_end' }
            : { kind: 'arr', expect: 'value_or_end' },
        );
        return pos + 1;
      }
      const next = ch === 0x22 ? scanStringEnd(text, pos) : scanPrimitiveEnd(text, pos);
      if (parent === undefined) rootDone = true;
      else parent.expect = 'comma_or_end';
      return next;
    };

    while (pos < text.length) {
      pos = skipWs(text, pos);
      if (pos >= text.length) break;
      const top = stack[stack.length - 1];
      const ch = text.charCodeAt(pos);

      if (top === undefined) {
        if (rootDone) throw new Error('trailing tokens');
        pos = consumeValue(ch, undefined);
      } else if (top.kind === 'obj') {
        if (top.expect === 'key_or_end' || top.expect === 'key') {
          if (ch === 0x7d && top.expect === 'key_or_end') {
            stack.pop();
            pos += 1;
            advanceParent();
          } else if (ch === 0x22) {
            const end = scanStringEnd(text, pos);
            const key = JSON.parse(text.slice(pos, end)) as unknown;
            if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key) || top.keys.has(key)) throw new Error('bad key');
            top.keys.add(key);
            top.expect = 'colon';
            pos = end;
          } else {
            throw new Error('expected key');
          }
        } else if (top.expect === 'colon') {
          if (ch !== 0x3a) throw new Error('expected colon');
          top.expect = 'value';
          pos += 1;
        } else if (top.expect === 'value') {
          pos = consumeValue(ch, top);
        } else if (ch === 0x2c) {
          top.expect = 'key';
          pos += 1;
        } else if (ch === 0x7d) {
          stack.pop();
          pos += 1;
          advanceParent();
        } else {
          throw new Error('expected comma or end');
        }
      } else if (top.expect === 'value_or_end' || top.expect === 'value') {
        if (ch === 0x5d && top.expect === 'value_or_end') {
          stack.pop();
          pos += 1;
          advanceParent();
        } else {
          pos = consumeValue(ch, top);
        }
      } else if (ch === 0x2c) {
        top.expect = 'value';
        pos += 1;
      } else if (ch === 0x5d) {
        stack.pop();
        pos += 1;
        advanceParent();
      } else {
        throw new Error('expected comma or ]');
      }
    }

    if (stack.length !== 0 || !rootDone) throw new Error('incomplete JSON');
    return JSON.parse(text) as unknown;
  } catch {
    return fail(code, message);
  }
}
