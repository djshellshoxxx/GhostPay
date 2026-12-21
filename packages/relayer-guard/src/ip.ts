import { isIPv4, isIPv6 } from 'node:net';
import { GuardError, requireConfig } from './errors.js';

/** A parsed IP address. IPv4-mapped IPv6 (`::ffff:a.b.c.d`) is normalised to family 4. */
export interface ParsedIp {
  readonly family: 4 | 6;
  /** 4 or 16 network-order bytes. */
  readonly bytes: Uint8Array;
}

const MAX_TEXT = 64;
const MAX_CIDR_TEXT = 256;

const TYPED_ARRAY_PROTO = Reflect.getPrototypeOf(Uint8Array.prototype) as object;
function getIntrinsicGetter<T>(proto: object, prop: PropertyKey): (this: unknown) => T {
  return (Reflect.getOwnPropertyDescriptor(proto, prop) as { readonly get: (this: unknown) => T }).get;
}
const TYPED_ARRAY_TAG = getIntrinsicGetter<string | undefined>(TYPED_ARRAY_PROTO, Symbol.toStringTag);
const TYPED_ARRAY_LENGTH = getIntrinsicGetter<number>(TYPED_ARRAY_PROTO, 'length');
const TYPED_ARRAY_BYTE_OFFSET = getIntrinsicGetter<number>(TYPED_ARRAY_PROTO, 'byteOffset');
const TYPED_ARRAY_BUFFER = getIntrinsicGetter<ArrayBufferLike>(TYPED_ARRAY_PROTO, 'buffer');
const ARRAY_BUFFER_BYTE_LENGTH = getIntrinsicGetter<number>(ArrayBuffer.prototype, 'byteLength');
const ARRAY_BUFFER_DETACHED = (
  Reflect.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached') as
    | { readonly get?: (this: unknown) => boolean }
    | undefined
)?.get;

function ownProp(obj: object, key: string): unknown {
  return Object.hasOwn(obj, key) ? (obj as Readonly<Record<string, unknown>>)[key] : undefined;
}

function copyBytes(rawBytes: unknown, expectedLen: number): Uint8Array | null {
  try {
    if (!ArrayBuffer.isView(rawBytes) || TYPED_ARRAY_TAG.call(rawBytes) !== 'Uint8Array') return null;
    const buf = TYPED_ARRAY_BUFFER.call(rawBytes);
    ARRAY_BUFFER_BYTE_LENGTH.call(buf);
    if (ARRAY_BUFFER_DETACHED?.call(buf)) return null;
    if (TYPED_ARRAY_LENGTH.call(rawBytes) !== expectedLen) return null;
    const copy = new Uint8Array(expectedLen);
    copy.set(new Uint8Array(buf, TYPED_ARRAY_BYTE_OFFSET.call(rawBytes), expectedLen));
    return copy;
  } catch {
    return null;
  }
}

/** @internal Snapshots and validates a {@link ParsedIp} once; returns `null` if malformed. */
export function readParsedIp(ip: unknown): ParsedIp | null {
  try {
    if (typeof ip !== 'object' || ip === null || Array.isArray(ip) || ArrayBuffer.isView(ip)) return null;
    const family = ownProp(ip, 'family');
    const rawBytes = ownProp(ip, 'bytes');
    if (family !== 4 && family !== 6) return null;
    const bytes = copyBytes(rawBytes, family === 4 ? 4 : 16);
    return bytes === null ? null : { family, bytes };
  } catch {
    return null;
  }
}

function readCidr(block: unknown): Cidr | null {
  try {
    if (typeof block !== 'object' || block === null || Array.isArray(block) || ArrayBuffer.isView(block)) return null;
    const family = ownProp(block, 'family');
    const rawBytes = ownProp(block, 'bytes');
    const prefix = ownProp(block, 'prefix');
    if (family !== 4 && family !== 6) return null;
    const maxPrefix = family === 4 ? 32 : 128;
    if (typeof prefix !== 'number' || !Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return null;
    const bytes = copyBytes(rawBytes, family === 4 ? 4 : 16);
    return bytes === null ? null : { family, bytes, prefix };
  } catch {
    return null;
  }
}

function parseV4(s: string): Uint8Array {
  return Uint8Array.from(s.split('.').map(Number));
}

/** Expands an IPv6 literal already accepted by `net.isIPv6` (lower-case, no zone id). */
function parseV6(s: string): Uint8Array {
  let text = s;
  const embedded: number[] = [];
  if (text.includes('.')) {
    const i = text.lastIndexOf(':');
    const v4 = parseV4(text.slice(i + 1));
    embedded.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
    text = text.slice(0, i + 1);
    if (!text.endsWith('::')) text = text.slice(0, -1);
  }
  const halves = text.split('::');
  const hex = (part: string | undefined): number[] =>
    part === undefined || part === '' ? [] : part.split(':').map((g) => parseInt(g, 16));
  const head = hex(halves[0]);
  const back = [...hex(halves[1]), ...embedded];
  const zeros = halves.length === 2 ? 8 - head.length - back.length : 0;
  const all = [...head, ...new Array<number>(zeros).fill(0), ...back];
  const out = new Uint8Array(16);
  all.forEach((g, i) => {
    out[i * 2] = (g >> 8) & 0xff;
    out[i * 2 + 1] = g & 0xff;
  });
  return out;
}

/**
 * Parses an IPv4 or IPv6 literal (no zone id, no brackets, no port).
 *
 * @param text Untrusted text, for example one `X-Forwarded-For` entry.
 * @returns The address, or `null` if `text` is not a valid literal.
 * @security Validation is delegated to Node's `net.isIPv4`/`isIPv6`; anything they reject (including
 *   zone ids `fe80::1%eth0`, which Node accepts, are rejected here explicitly) yields `null`.
 */
export function parseIp(text: string): ParsedIp | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT || text.includes('%')) return null;
  if (isIPv4(text)) return { family: 4, bytes: parseV4(text) };
  if (!isIPv6(text)) return null;
  const b = parseV6(text.toLowerCase());
  const mapped = b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;
  if (mapped) return { family: 4, bytes: b.slice(12) };
  return { family: 6, bytes: b };
}

/** A parsed CIDR block. */
export interface Cidr {
  readonly family: 4 | 6;
  readonly bytes: Uint8Array;
  readonly prefix: number;
}

/**
 * Parses `addr/prefix` (or a bare address = full-length prefix).
 *
 * @param text Operator configuration.
 * @throws GuardError INVALID_ADDRESS on malformed input.
 */
export function parseCidr(text: string): Cidr {
  if (typeof text !== 'string' || text.length > MAX_CIDR_TEXT) {
    throw new GuardError('INVALID_ADDRESS', 'invalid CIDR block');
  }
  const [addr, pfx, extra] = text.trim().split('/');
  const ip = parseIp(addr ?? '');
  const max = ip?.family === 4 ? 32 : 128;
  const prefix = pfx === undefined ? max : /^\d{1,3}$/.test(pfx) ? Number(pfx) : NaN;
  if (ip === null || extra !== undefined || !(prefix >= 0 && prefix <= max)) {
    throw new GuardError('INVALID_ADDRESS', 'invalid CIDR block');
  }
  return { family: ip.family, bytes: maskBytes(ip.bytes, prefix), prefix };
}

function maskBytes(bytes: Uint8Array, prefix: number): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const bits = Math.max(0, Math.min(8, prefix - i * 8));
    out[i] = (bytes[i] ?? 0) & ((0xff << (8 - bits)) & 0xff);
  }
  return out;
}

/** @returns Whether `ip` lies inside `block`. */
export function cidrContains(block: Cidr, ip: ParsedIp): boolean {
  const safeBlock = readCidr(block);
  const safeIp = readParsedIp(ip);
  if (safeBlock === null || safeIp === null || safeBlock.family !== safeIp.family) return false;
  const masked = maskBytes(safeIp.bytes, safeBlock.prefix);
  return masked.every((b, i) => b === safeBlock.bytes[i]);
}

function formatMasked(ip: ParsedIp, prefix: number): string {
  const m = maskBytes(ip.bytes, prefix);
  if (ip.family === 4) return `4:${Array.from(m).join('.')}/${prefix}`;
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((((m[i] ?? 0) << 8) | (m[i + 1] ?? 0)).toString(16));
  return `6:${groups.join(':')}/${prefix}`;
}

/** Prefix lengths used to aggregate addresses into rate-limit buckets. */
export interface BucketPrefixes {
  /** IPv4 prefix, 1..32 (default 32). */
  readonly v4?: number;
  /** IPv6 prefix, 1..128 (default 64: one end-site subnet, audit S3-07). */
  readonly v6?: number;
}

/**
 * Canonical rate-limit bucket key for an address: the masked network in a fixed textual form, so
 * every spelling of one address (and every address of one IPv6 /64) maps to the same key.
 *
 * @param ip Parsed address.
 * @param prefixes Aggregation prefixes.
 * @returns A key such as `4:203.0.113.7/32` or `6:2001:db8:0:0:0:0:0:0/64`.
 * @security The key is a raw network identifier: hash it with a rotating secret before storing it
 *   if the operator's privacy notice promises hashed IPs (the relayer's `KeyHasher` does this).
 */
export function bucketKey(ip: ParsedIp, prefixes: BucketPrefixes = {}): string {
  const safeIp = readParsedIp(ip);
  if (safeIp === null) throw new GuardError('INVALID_ADDRESS', 'invalid IP address');
  let v4Raw: unknown;
  let v6Raw: unknown;
  try {
    requireConfig(
      typeof prefixes === 'object' && prefixes !== null && !Array.isArray(prefixes) && !ArrayBuffer.isView(prefixes),
      'prefixes must be an object',
    );
    v4Raw = ownProp(prefixes, 'v4');
    v6Raw = ownProp(prefixes, 'v6');
  } catch (e) {
    if (e instanceof GuardError) throw e;
    throw new GuardError('INVALID_CONFIG', 'invalid bucket prefixes');
  }
  const v4 = v4Raw === undefined ? 32 : v4Raw;
  const v6 = v6Raw === undefined ? 64 : v6Raw;
  requireConfig(typeof v4 === 'number' && Number.isInteger(v4) && v4 >= 1 && v4 <= 32, 'v4 prefix must be 1..32');
  requireConfig(typeof v6 === 'number' && Number.isInteger(v6) && v6 >= 1 && v6 <= 128, 'v6 prefix must be 1..128');
  return formatMasked(safeIp, safeIp.family === 4 ? (v4 as number) : (v6 as number));
}

/** Abuse group for client addresses: IPv4 /24 or IPv6 /48. */
export function groupKey(ip: ParsedIp): string {
  return bucketKey(ip, { v4: 24, v6: 48 });
}

/** Derives a network abuse group from a canonical {@link bucketKey}; opaque keys group by themselves. */
export function groupOfBucketKey(key: string): string {
  requireConfig(typeof key === 'string', 'bucket key must be a string');
  if (key.length > 80 || (!key.startsWith('4:') && !key.startsWith('6:'))) return key;
  const slash = key.indexOf('/', 2);
  const ip = parseIp(slash === -1 ? key.slice(2) : key.slice(2, slash));
  return ip === null ? key : groupKey(ip);
}
