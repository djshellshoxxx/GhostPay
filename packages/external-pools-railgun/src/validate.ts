import { fail } from '@ghostpay/external-pools';
import { SecretBox, wipe } from '@ghostpay/secret-box';
import { getAddress, isAddress, zeroAddress, type Address } from 'viem';

interface IntrinsicDesc {
  readonly get?: (this: unknown) => unknown;
  readonly value?: unknown;
}

const TYPED_PROTO = Reflect.getPrototypeOf(Uint8Array.prototype) as object;
const TYPED_BUFFER_GET = (Object.getOwnPropertyDescriptor(TYPED_PROTO, 'buffer') as IntrinsicDesc | undefined)?.get;
const TYPED_BYTE_LENGTH_GET = (Object.getOwnPropertyDescriptor(TYPED_PROTO, 'byteLength') as IntrinsicDesc | undefined)?.get;
const TYPED_SET = (Object.getOwnPropertyDescriptor(TYPED_PROTO, 'set') as IntrinsicDesc | undefined)?.value as
  | ((this: Uint8Array, source: ArrayLike<number>, offset?: number) => void)
  | undefined;
const AB_BYTE_LENGTH_GET = (Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength') as IntrinsicDesc | undefined)?.get;
const AB_DETACHED_GET = (Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached') as IntrinsicDesc | undefined)?.get;

const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const HEX_32_RE = /^0x[0-9a-fA-F]{64}$/;
const CANONICAL_DEC_RE = /^(?:0|[1-9]\d{0,77})$/;

export const wipeBytes = (...buffers: readonly (Uint8Array | null | undefined)[]): void => {
  wipe(...buffers);
};

export function assertRegularSecretBox(seed: unknown): asserts seed is SecretBox {
  try {
    if (!SecretBox.isSecretBox(seed) || seed.disposed) {
      fail('INVALID_INPUT', 'rootSeed must be a live SecretBox');
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'ExternalPoolError') throw err;
    fail('INVALID_INPUT', 'rootSeed must be a live SecretBox');
  }
}

export function cloneRegularUint8Array(value: unknown, what = 'bytes'): Uint8Array {
  if (
    TYPED_BUFFER_GET === undefined ||
    TYPED_BYTE_LENGTH_GET === undefined ||
    TYPED_SET === undefined ||
    AB_BYTE_LENGTH_GET === undefined
  ) {
    fail('INVALID_INPUT', 'Uint8Array intrinsics unavailable');
  }
  let buf: unknown;
  let byteLength: number;
  try {
    if (!(value instanceof Uint8Array) || Reflect.getPrototypeOf(value) !== Uint8Array.prototype) {
      return fail('INVALID_INPUT', `${what} must be a regular Uint8Array`);
    }
    // Reading internal-slot getters rejects Proxy wrappers and SharedArrayBuffer views.
    buf = Reflect.apply(TYPED_BUFFER_GET, value, []);
    byteLength = Reflect.apply(TYPED_BYTE_LENGTH_GET, value, []) as number;
    if (!(buf instanceof ArrayBuffer) || Reflect.getPrototypeOf(buf) !== ArrayBuffer.prototype) {
      return fail('INVALID_INPUT', `${what} must be backed by a regular ArrayBuffer`);
    }
    const abLen = Reflect.apply(AB_BYTE_LENGTH_GET, buf, []) as number;
    const isDetached = AB_DETACHED_GET !== undefined && (Reflect.apply(AB_DETACHED_GET, buf, []) as boolean);
    if (isDetached || abLen === 0 || byteLength === 0) {
      return fail('INVALID_INPUT', `${what} must not be empty or detached`);
    }
    const out = new Uint8Array(byteLength);
    Reflect.apply(TYPED_SET, out, [value]);
    return out;
  } catch (err) {
    if (err instanceof Error && err.name === 'ExternalPoolError') throw err;
    return fail('INVALID_INPUT', `${what} is not a valid binary buffer`);
  }
}

export function checkedAddress(value: unknown, what: string, code: Parameters<typeof fail>[0] = 'INVALID_INPUT'): Address {
  if (typeof value !== 'string') {
    return fail(code, `${what} is not a valid address`);
  }
  const strict = value === value.toLowerCase() ? isAddress(value, { strict: false }) : isAddress(value, { strict: true });
  if (!strict) {
    return fail(code, `${what} is not a valid address`);
  }
  const normalized = getAddress(value.toLowerCase());
  if (normalized === zeroAddress) {
    return fail(code, `${what} must not be the zero address`);
  }
  return normalized;
}

export function isNonZeroAddress(value: unknown): value is Address {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) return false;
  return value.toLowerCase() !== zeroAddress;
}

/**
 * Checksummed form of an address the app already uses (a depositor, one of its stealth addresses). The checksum of the
 * input is not checked, so an address stored in another letter case never blocks an exit.
 */
export function normalizedAddress(value: unknown, what: string): Address {
  if (!isNonZeroAddress(value)) return fail('INVALID_INPUT', `${what} is not a valid address`);
  return getAddress(value.toLowerCase());
}

export function canonicalDec(value: unknown, what: string, max: bigint): bigint {
  if (typeof value !== 'string' || !CANONICAL_DEC_RE.test(value)) {
    return fail('INVALID_INPUT', `${what} must be a canonical decimal string`);
  }
  const parsed = BigInt(value);
  if (parsed > max) {
    return fail('INVALID_INPUT', `${what} exceeds allowed range`);
  }
  return parsed;
}

export function isHexBytes(value: unknown): value is `0x${string}` {
  return typeof value === 'string' && HEX_BYTES_RE.test(value);
}

export function isHex32(value: unknown): value is `0x${string}` {
  return typeof value === 'string' && HEX_32_RE.test(value);
}

export function parsePlainJsonObject(raw: string, allowedKeys: readonly string[]): Record<string, unknown> {
  const allowed = new Set(allowedKeys);
  const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, (key, val: unknown) => {
      if (forbidden.has(key)) throw new Error('forbidden key');
      return val;
    });
  } catch {
    return fail('INVALID_INPUT', 'malformed JSON payload');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return fail('INVALID_INPUT', 'JSON payload must be a plain object');
  }
  const keys = Object.keys(parsed);
  if (keys.length !== allowed.size || keys.some((k) => !allowed.has(k))) {
    return fail('INVALID_INPUT', 'JSON payload has unexpected or missing keys');
  }
  return parsed as Record<string, unknown>;
}
