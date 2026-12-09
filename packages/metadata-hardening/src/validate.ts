/**
 * Internal runtime-type validators. NOT re-exported from `index.ts`.
 *
 * The public API is typed, but callers cross a trust boundary (persisted settings, JSON from a
 * peer, a wallet bridge), so every entry point re-checks the runtime type and fails with a typed
 * {@link MetadataHardeningError}. Messages are fixed text: they never include caller data.
 */
import { MetadataHardeningError } from './errors.js';

/** Throws `INVALID_INPUT` with fixed text. */
export function fail(message: string): never {
  throw new MetadataHardeningError('INVALID_INPUT', message);
}

/** `%TypedArray%.prototype[@@toStringTag]`: reads the internal [[TypedArrayName]] slot, so it cannot be faked. */
// eslint-disable-next-line @typescript-eslint/unbound-method -- a getter, only ever invoked through `.call(value)`
const typedArrayName = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype) as object, Symbol.toStringTag)?.get as
  | ((this: unknown) => string | undefined)
  | undefined;

/**
 * True for a real `Uint8Array` (including a Node `Buffer`, and one from another realm such as an
 * iframe or `vm` context). Not fooled by a `Symbol.toStringTag` override or by an object that only
 * inherits from `Uint8Array.prototype`.
 */
export function isBytes(v: unknown): v is Uint8Array {
  return typedArrayName === undefined ? v instanceof Uint8Array : typedArrayName.call(v) === 'Uint8Array';
}

/** `%TypedArray%.prototype.length` getter: reads the internal length, which a subclass getter cannot change. */
const TYPED_ARRAY_LENGTH: (this: Uint8Array) => number = (() => {
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype) as object, 'length');
  const get: unknown = desc === undefined ? undefined : Reflect.get(desc, 'get');
  return get as (this: Uint8Array) => number;
})();

/** The internal length of a real (possibly cross-realm) `Uint8Array`; call only after {@link isBytes}. */
export function bytesLength(b: Uint8Array): number {
  return TYPED_ARRAY_LENGTH.call(b);
}

/**
 * Copies a (possibly cross-realm) `Uint8Array` through its internal slots only: the intrinsic
 * `length` getter and integer indexing, which an own property, iterator or subclass cannot change.
 * Call only after {@link isBytes}.
 */
export function snapshotBytes(b: Uint8Array): Uint8Array {
  const len = TYPED_ARRAY_LENGTH.call(b);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = b[i] as number;
  return out;
}

/** Asserts `v` is a `Uint8Array` of `min..max` bytes. */
export function requireBytes(v: unknown, what: string, min: number, max: number): asserts v is Uint8Array {
  if (!isBytes(v)) fail(`${what} must be a Uint8Array`);
  if (v.length < min || v.length > max) fail(`${what} length out of range`);
}

/** Asserts `v` is a bigint. */
export function requireBigint(v: unknown, what: string): asserts v is bigint {
  if (typeof v !== 'bigint') fail(`${what} must be a bigint`);
}

/** True for a non-null, non-array object (cross-realm safe; excludes Map, Date, typed arrays). */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return Object.prototype.toString.call(v) === '[object Object]';
}

/** Asserts `v` is a plain-object-like record (not null, not an array). */
export function requireRecord(v: unknown, what: string): asserts v is Record<string, unknown> {
  if (!isRecord(v)) fail(`${what} must be an object`);
}

/** Like {@link requireRecord} but does not narrow the static type (for already-typed option bags). */
export function checkRecord(v: unknown, what: string): void {
  if (!isRecord(v)) fail(`${what} must be an object`);
}

/**
 * Asserts `v` is an array of at most `max` items.
 *
 * @param overflow Error code for an over-long array (`LIMIT_EXCEEDED`, or `INVALID_INPUT` where an
 * older entry point already reported size that way).
 */
export function requireArray(
  v: unknown,
  what: string,
  max: number,
  overflow: 'LIMIT_EXCEEDED' | 'INVALID_INPUT' = 'LIMIT_EXCEEDED',
): asserts v is readonly unknown[] {
  if (!Array.isArray(v)) fail(`${what} must be an array`);
  if (v.length > max) throw new MetadataHardeningError(overflow, `${what} has too many entries`);
  for (let i = 0; i < v.length; i++) if (!(i in v)) fail(`${what} must not have holes`);
}

/** Asserts `v` is a function. */
export function requireFunction(v: unknown, what: string): asserts v is (...args: never[]) => unknown {
  if (typeof v !== 'function') fail(`${what} must be a function`);
}

/** Loopback hosts for which plain `http`/`ws` is permitted (local anvil). `URL.hostname` is lowercase. */
export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** Stands for every loopback host in {@link hostIdentity}: `<` is a forbidden host code point, so no hostname equals it. */
const LOOPBACK_IDENTITY = '<loopback>';
/** 127.0.0.0/8 and 0.0.0.0, as the URL parser writes every IPv4 spelling (`127.1`, `0x7f.1`, `2130706433`). */
const LOOPBACK_IPV4 = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)$/;
/** `[::1]` and `[::]`, as the URL parser writes IPv6. */
const LOOPBACK_IPV6 = /^\[::1?\]$/;
/** IPv4-mapped IPv6 (`[::ffff:a.b.c.d]`), which the URL parser writes as `[::ffff:hhhh:hhhh]`. */
const MAPPED_IPV4 = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/;

/**
 * Host identity of an endpoint that `parseEndpoint` accepted: its hostname (the URL parser has
 * lowercased it and written every IPv4 and IPv6 spelling one way) without one trailing dot, with an
 * IPv4-mapped IPv6 address written as its IPv4 address, and with every loopback name
 * (`localhost`, `*.localhost`, 127.0.0.0/8, `0.0.0.0`, `[::1]`, `[::]`) folded into one value.
 * Scheme, port and path are ignored: two endpoints with one identity reach one host.
 *
 * @remarks Syntactic only, no DNS: two names of one provider (a sub-domain, a CNAME, a name and
 * its IP literal) still get different identities, as do IPv4-compatible (`[::a.b.c.d]`) and NAT64
 * (`[64:ff9b::a.b.c.d]`) spellings of an IPv4 address.
 */
export function hostIdentity(endpoint: string): string {
  const name = new URL(endpoint).hostname;
  let host = name.endsWith('.') ? name.slice(0, -1) : name;
  const mapped = MAPPED_IPV4.exec(host);
  if (mapped !== null) {
    const hi = parseInt(mapped[1] as string, 16);
    const lo = parseInt(mapped[2] as string, 16);
    host = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  const loopback = host === 'localhost' || host.endsWith('.localhost') || LOOPBACK_IPV4.test(host) || LOOPBACK_IPV6.test(host);
  return loopback ? LOOPBACK_IDENTITY : host;
}

/** Largest `uint256` value (EVM amount ceiling). */
export const UINT256_MAX = (1n << 256n) - 1n;

/** ASCII-only lowercase: HTML attribute and token matching is ASCII case-insensitive, never locale-aware. */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/** Own keys of a pristine `Object.prototype` (the same names in every realm). */
const OBJECT_PROTOTYPE_KEYS: ReadonlySet<string | symbol> = new Set(Reflect.ownKeys(Object.prototype));

/**
 * True when `p` is a pristine `Object.prototype` of some realm: no prototype of its own and exactly
 * the standard own keys. Prototype pollution (`Object.prototype.x = ...`) makes this false, so
 * callers fail closed on a polluted realm.
 */
function isPristineObjectPrototype(p: object): boolean {
  if (Object.getPrototypeOf(p) !== null) return false;
  const keys = Reflect.ownKeys(p);
  return keys.length === OBJECT_PROTOTYPE_KEYS.size && keys.every((k) => OBJECT_PROTOTYPE_KEYS.has(k));
}

/**
 * Checks that `v` carries only plain own data: every own key is a string in `allowed`, enumerable
 * and a data property (no getter, so a value cannot change between this check and a later read),
 * and nothing at all can be inherited: the prototype is `null` or a pristine `Object.prototype` of
 * any realm. A consumer that reads fields by name (viem reads `dataSuffix`, `account`, ...) then
 * sees exactly the own members. Cross-realm safe; a `Proxy` can still lie, so callers that must be
 * exact send a detached copy.
 *
 * @returns `undefined` when clean, otherwise the first offending key, or `null` for a bad prototype.
 */
export function findNonPlainMember(v: Record<string, unknown>, allowed: ReadonlySet<string>): string | symbol | null | undefined {
  for (const k of Reflect.ownKeys(v)) {
    if (typeof k !== 'string' || !allowed.has(k)) return k;
    const d = Object.getOwnPropertyDescriptor(v, k);
    if (d === undefined || d.enumerable !== true || !('value' in d)) return k;
  }
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== null && !isPristineObjectPrototype(proto as object)) return null;
  return undefined;
}

/** Own keys of a pristine `Array.prototype` (the same names in every realm). */
const ARRAY_PROTOTYPE_KEYS: ReadonlySet<string | symbol> = new Set(Reflect.ownKeys(Array.prototype));

/** True when `p` is a pristine `Array.prototype` of some realm (no added `toJSON` or other member). */
function isPristineArrayPrototype(p: object): boolean {
  const up: unknown = Object.getPrototypeOf(p);
  if (up === null || !isPristineObjectPrototype(up as object)) return false;
  const keys = Reflect.ownKeys(p);
  return keys.length === ARRAY_PROTOTYPE_KEYS.size && keys.every((k) => ARRAY_PROTOTYPE_KEYS.has(k));
}

/**
 * Copies an array by index after checking that it is plain data: a pristine `Array.prototype`, no
 * own key but indices and `length` (so no own `toJSON`), and every element an own data property
 * (no getter that could answer differently on a later read). A serialiser such as `JSON.stringify`
 * then sends exactly the copied elements. The caller has already checked it is an array without
 * holes.
 *
 * @returns The copy, or `undefined` when the array is not plain data.
 */
export function copyDataArray(list: readonly unknown[]): unknown[] | undefined {
  const proto: unknown = Object.getPrototypeOf(list);
  if (proto === null || !isPristineArrayPrototype(proto as object)) return undefined;
  for (const k of Reflect.ownKeys(list)) {
    if (k !== 'length' && !(typeof k === 'string' && /^(?:0|[1-9][0-9]*)$/.test(k))) return undefined;
  }
  const out: unknown[] = [];
  for (let i = 0; i < list.length; i++) {
    const d = Object.getOwnPropertyDescriptor(list, i);
    if (d === undefined || !('value' in d)) return undefined;
    out.push(d.value);
  }
  return out;
}
