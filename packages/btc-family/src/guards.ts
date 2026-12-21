import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE } from '@noble/curves/utils.js';
import { fail, type BtcFamilyErrorCode } from './errors.js';

const ORDER: bigint = secp256k1.Point.Fn.ORDER;
const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype) as object;
const ARR_IS_ARRAY = Array.isArray;
const OBJ_GET_OWN_DESC = Object.getOwnPropertyDescriptor;
const OBJ_HAS_OWN = Object.hasOwn;

function extractGetter(proto: object, key: PropertyKey): ((target: unknown) => unknown) | undefined {
  const desc = OBJ_GET_OWN_DESC(proto, key);
  if (desc === undefined) return undefined;
  const getter = OBJ_GET_OWN_DESC(desc, 'get')?.value as ((this: unknown) => unknown) | undefined;
  if (typeof getter !== 'function') return undefined;
  return (target: unknown): unknown => Reflect.apply(getter, target, []);
}

function extractMethod<A extends readonly unknown[]>(
  proto: object,
  key: PropertyKey,
): (target: unknown, ...args: A) => unknown {
  const desc = OBJ_GET_OWN_DESC(proto, key);
  const fn = (desc === undefined ? undefined : OBJ_GET_OWN_DESC(desc, 'value')?.value) as
    | ((this: unknown, ...args: A) => unknown)
    | undefined;
  return (target: unknown, ...args: A): unknown => Reflect.apply(fn!, target, args);
}

const GET_TA_TAG = extractGetter(TYPED_ARRAY_PROTO, Symbol.toStringTag);
const GET_TA_BUFFER = extractGetter(TYPED_ARRAY_PROTO, 'buffer');
const GET_TA_BYTE_LENGTH = extractGetter(TYPED_ARRAY_PROTO, 'byteLength');
const GET_TA_BYTE_OFFSET = extractGetter(TYPED_ARRAY_PROTO, 'byteOffset');
const GET_AB_BYTE_LENGTH = extractGetter(ArrayBuffer.prototype, 'byteLength');
const GET_AB_DETACHED = extractGetter(ArrayBuffer.prototype, 'detached');
const GET_SAB_BYTE_LENGTH =
  typeof SharedArrayBuffer === 'function'
    ? extractGetter(SharedArrayBuffer.prototype as object, 'byteLength')
    : undefined;
const CALL_TA_FILL = extractMethod<[number]>(TYPED_ARRAY_PROTO, 'fill');
const CALL_TA_SET = extractMethod<[Uint8Array]>(TYPED_ARRAY_PROTO, 'set');

/** @internal Non-null object check. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** @internal Result of a single own-property descriptor read. */
export type OwnPropResult =
  | { readonly present: true; readonly value: unknown }
  | { readonly present: false; readonly value: undefined };

/**
 * @internal Reads an own property ONCE via its property descriptor, ignoring
 * prototype properties and converting Proxy/getter failures into `BtcFamilyError`.
 */
export function readOwnProp(
  obj: object,
  key: PropertyKey,
  code: BtcFamilyErrorCode = 'INVALID_INPUT',
): OwnPropResult {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = OBJ_GET_OWN_DESC(obj, key);
  } catch {
    return fail(code);
  }
  if (desc === undefined) return { present: false, value: undefined };
  if (OBJ_HAS_OWN(desc, 'value')) return { present: true, value: desc.value };
  const getter = OBJ_GET_OWN_DESC(desc, 'get')?.value as (() => unknown) | undefined;
  if (getter === undefined) return { present: true, value: undefined };
  try {
    return { present: true, value: Reflect.apply(getter, obj, []) };
  } catch {
    return fail(code);
  }
}

/** @internal Reads a required own property ONCE; throws `code` if absent or inherited. */
export function requireOwnProp(
  obj: object,
  key: PropertyKey,
  code: BtcFamilyErrorCode = 'INVALID_INPUT',
): unknown {
  const entry = readOwnProp(obj, key, code);
  if (!entry.present) return fail(code);
  return entry.value;
}

/**
 * @internal Snapshots an array into a fresh dense array using own-property reads,
 * rejecting non-arrays, sparse holes, oversized arrays, and throwing Proxy traps.
 */
export function snapshotArray<T>(
  value: unknown,
  mapItem: (item: unknown) => T,
  maxLength = Number.MAX_SAFE_INTEGER,
  code: BtcFamilyErrorCode = 'INVALID_INPUT',
): T[] {
  let isArr: boolean;
  try {
    isArr = ARR_IS_ARRAY(value);
  } catch {
    return fail(code);
  }
  if (!isArr) return fail(code);
  const rawLen = readOwnProp(value as object, 'length', code);
  if (
    !rawLen.present ||
    typeof rawLen.value !== 'number' ||
    !Number.isSafeInteger(rawLen.value) ||
    rawLen.value < 0 ||
    rawLen.value > maxLength
  ) {
    return fail(code);
  }
  const len = rawLen.value;
  const out: T[] = [];
  for (let i = 0; i < len; i++) {
    out.push(mapItem(requireOwnProp(value as object, String(i), code)));
  }
  return out;
}

/**
 * @internal Validates a cross-realm-safe `Uint8Array` backed by a live
 * `ArrayBuffer` (rejecting `SharedArrayBuffer`, detached buffers, and Proxies)
 * and copies its `[byteOffset, byteOffset + byteLength)` slice into an owned buffer.
 *
 * Note: for shrunk resizable `ArrayBuffer`s whose view became out-of-bounds, ES2024
 * getters report `byteLength === 0` and `byteOffset === 0` identically to a valid
 * empty view. Callers with `minLength > 0` automatically reject those; callers
 * allowing `minLength === 0` treat them as empty without throwing.
 */
export function snapshotBytes(
  value: unknown,
  minLength: number,
  maxLength: number,
  code: BtcFamilyErrorCode = 'INVALID_INPUT',
): Uint8Array {
  if (!isRecord(value)) return fail(code);
  let buffer: unknown;
  let byteLength: unknown;
  let byteOffset: unknown;
  try {
    if (GET_TA_TAG?.(value) !== 'Uint8Array') return fail(code);
    buffer = GET_TA_BUFFER?.(value);
    if (!isRecord(buffer)) return fail(code);
    // Throws TypeError on SharedArrayBuffer (must be a non-shared ArrayBuffer).
    GET_AB_BYTE_LENGTH?.(buffer);
    if (GET_AB_DETACHED?.(buffer) === true) return fail(code);
    byteLength = GET_TA_BYTE_LENGTH?.(value);
    byteOffset = GET_TA_BYTE_OFFSET?.(value);
  } catch {
    return fail(code);
  }
  if (
    typeof byteLength !== 'number' ||
    typeof byteOffset !== 'number' ||
    byteLength < minLength ||
    byteLength > maxLength
  ) {
    return fail(code);
  }
  try {
    const view = new Uint8Array(buffer as unknown as ArrayBuffer, byteOffset, byteLength);
    const copy = new Uint8Array(byteLength);
    CALL_TA_SET(copy, view);
    return copy;
  } catch {
    return fail(code);
  }
}

/**
 * @internal Snapshots and validates a canonical 32-byte scalar in [1, n-1].
 * Caller must zeroize the returned owned buffer in a `finally` block.
 */
export function snapshotScalar(value: unknown, code: BtcFamilyErrorCode = 'INVALID_SCALAR'): Uint8Array {
  const copy = snapshotBytes(value, 32, 32, code);
  const v = bytesToNumberBE(copy);
  if (v < 1n || v >= ORDER) {
    safeZeroizeOne(copy);
    return fail(code);
  }
  return copy;
}

/** @internal Returns true if `buffer` is an ES2024 detached `ArrayBuffer`. */
export function isDetachedBuffer(buffer: ArrayBufferLike): boolean {
  try {
    return GET_AB_DETACHED?.(buffer) === true;
  } catch {
    return false;
  }
}

/** @internal Best-effort wipe of one buffer slice; never throws. */
export function safeZeroizeOne(bufferLike: unknown): void {
  if (!isRecord(bufferLike)) return;
  try {
    if (GET_TA_TAG?.(bufferLike) === undefined) return;
    const buffer = GET_TA_BUFFER?.(bufferLike);
    if (!isRecord(buffer)) return;
    let isDetached = false;
    try {
      GET_AB_BYTE_LENGTH?.(buffer);
      isDetached = GET_AB_DETACHED?.(buffer) === true;
    } catch {
      try {
        GET_SAB_BYTE_LENGTH?.(buffer);
      } catch {
        return;
      }
    }
    if (isDetached) return;
    const byteLength = GET_TA_BYTE_LENGTH?.(bufferLike) as number;
    const byteOffset = GET_TA_BYTE_OFFSET?.(bufferLike) as number;
    const view = new Uint8Array(buffer as unknown as ArrayBufferLike, byteOffset, byteLength);
    CALL_TA_FILL(view, 0);
  } catch {
    // Best-effort wiping must never throw or abort clearing remaining buffers.
  }
}

const TRUSTED_LABEL_TABLES = new WeakSet<object>();

/** @internal Records a frozen label table created by `createLabelTable`. */
export function markTrustedLabelTable(table: object): void {
  TRUSTED_LABEL_TABLES.add(table);
}

/** @internal True only for tables previously created and frozen by `createLabelTable`. */
export function isTrustedLabelTable(table: object): boolean {
  return TRUSTED_LABEL_TABLES.has(table);
}

/** @internal Validated, owned label entry snapshot. */
export interface SnapshotLabelEntry {
  readonly m: number;
  readonly tweak: Uint8Array;
  readonly point: ReturnType<typeof secp256k1.Point.fromBytes>;
}

/**
 * @internal Validates and copies every label entry's tweak (even for trusted
 * tables, defending against post-creation `zeroize(entry.tweak)`). Reuses the
 * precomputed frozen point when `trusted` is true; recomputes `tweak * G` otherwise.
 * Caller must zeroize every returned tweak in a `finally` block.
 */
export function snapshotLabelEntries(
  rawTable: unknown,
  trusted: boolean,
): { readonly entries: readonly SnapshotLabelEntry[]; readonly tweaks: readonly Uint8Array[] } {
  if (!isRecord(rawTable)) return fail('INVALID_INPUT');
  const tweaks: Uint8Array[] = [];
  try {
    const rawEntries = requireOwnProp(rawTable, 'entries', 'INVALID_INPUT');
    const entries = snapshotArray<SnapshotLabelEntry>(
      rawEntries,
      (entry) => {
        if (!isRecord(entry)) return fail('INVALID_INPUT');
        const rawM = requireOwnProp(entry, 'm', 'INVALID_LABEL');
        if (typeof rawM !== 'number' || !Number.isInteger(rawM) || rawM < 0 || rawM > 0xffffffff) {
          return fail('INVALID_LABEL');
        }
        const m = rawM === 0 ? 0 : rawM;
        const tweakCopy = snapshotScalar(requireOwnProp(entry, 'tweak', 'INVALID_INPUT'), 'INVALID_SCALAR');
        tweaks.push(tweakCopy);
        const point = trusted
          ? (requireOwnProp(entry, 'point', 'INVALID_INPUT') as ReturnType<typeof secp256k1.Point.fromBytes>)
          : secp256k1.Point.BASE.multiply(bytesToNumberBE(tweakCopy));
        return Object.freeze({ m, tweak: tweakCopy, point });
      },
      Number.MAX_SAFE_INTEGER,
      'INVALID_INPUT',
    );
    return { entries: Object.freeze(entries), tweaks };
  } catch (err) {
    for (const tw of tweaks) safeZeroizeOne(tw);
    throw err;
  }
}
