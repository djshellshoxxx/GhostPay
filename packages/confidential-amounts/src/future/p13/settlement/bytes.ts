/**
 * Intrinsic reads of caller-supplied byte arrays. `instanceof`, `.length` and iteration can all be faked (a subclass, a
 * re-prototyped BigInt64Array, a Proxy). The %TypedArray%.prototype getters captured here at module load read the
 * internal slots, so a value is accepted only when it really is a Uint8Array, and its length is known before any copy.
 */
import { check } from '../errors.js';

type Getter = (this: unknown) => unknown;
const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype) as object;
const LENGTH = Reflect.get(Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'length') as object, 'get') as Getter;
const TAG = Reflect.get(Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, Symbol.toStringTag) as object, 'get') as Getter;
check(typeof LENGTH === 'function' && typeof TAG === 'function', 'P13_INTERNAL', 'typed array intrinsics missing');
const apply = Reflect.apply;

/**
 * The internal length of a genuine Uint8Array (any prototype), or -1 for anything else: other typed-array kinds,
 * Proxies, plain objects, detached buffers report their real slot values (a detached array has length 0).
 */
export function intrinsicUint8Length(value: unknown): number {
  if (typeof value !== 'object' || value === null) return -1;
  // The tag getter returns undefined (never throws) for non-typed-arrays and Proxies; the length getter is only called
  // once the tag proves a genuine Uint8Array, so neither can throw here.
  return apply(TAG, value, []) === 'Uint8Array' ? (apply(LENGTH, value, []) as number) : -1;
}

/**
 * Copies a genuine Uint8Array of `1..max` bytes through the typed-array path (never the value's own iterator).
 *
 * @throws {P13Error} `code` when the value is not a genuine Uint8Array or its length is outside `min..max`.
 */
export function copyUint8(
  value: unknown,
  min: number,
  max: number,
  code: 'P13_RECORD_INVALID' | 'P13_RECORD_LIMIT' | 'P13_INTERNAL',
): Uint8Array {
  const length = intrinsicUint8Length(value);
  check(length >= min && length <= max, code, 'byte length out of range');
  const out = new Uint8Array(length);
  out.set(value as Uint8Array);
  return out;
}
