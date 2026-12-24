/** Stable machine-readable failure codes for `@ghostpay/chain-tron`. */
export type TronErrorCode =
  | 'INVALID_ADDRESS'
  | 'INVALID_CHECKSUM'
  | 'INVALID_PREFIX'
  | 'INVALID_LENGTH'
  | 'INVALID_PUBLIC_KEY'
  | 'INVALID_META_ADDRESS'
  | 'LEGACY_META_ADDRESS'
  | 'INVALID_AMOUNT'
  | 'INVALID_FEE_LIMIT'
  | 'INVALID_CALL_VALUE'
  | 'INVALID_ABI_DATA'
  | 'INVALID_INPUT';

const MESSAGES: Readonly<Record<TronErrorCode, string>> = {
  INVALID_ADDRESS: 'invalid Tron address',
  INVALID_CHECKSUM: 'invalid Tron address checksum',
  INVALID_PREFIX: 'invalid Tron address prefix (expected 0x41)',
  INVALID_LENGTH: 'invalid Tron address length',
  INVALID_PUBLIC_KEY: 'invalid secp256k1 public key',
  INVALID_META_ADDRESS: 'invalid TRON stealth meta-address (expected st:trx:0x...)',
  LEGACY_META_ADDRESS:
    'st:eth:0x is an EVM meta-address and is not accepted for TRON; ask the recipient for an st:trx:0x meta-address (ADR-0019)',
  INVALID_AMOUNT: 'invalid amount (must be in [1, 2^256-1])',
  INVALID_FEE_LIMIT: 'invalid fee_limit (sun out of bounds)',
  INVALID_CALL_VALUE: 'invalid call_value (sun out of bounds)',
  INVALID_ABI_DATA: 'invalid ABI-encoded data',
  INVALID_INPUT: 'invalid input',
};

/**
 * Error thrown by every function in this package.
 *
 * @security Messages are fixed strings and never embed caller-supplied values
 * (addresses, keys, amounts) so they are safe to log.
 */
export class TronError extends Error {
  /** Machine-readable failure code. */
  public readonly code: TronErrorCode;

  public constructor(code: TronErrorCode) {
    super(MESSAGES[code]);
    this.name = 'TronError';
    this.code = code;
  }
}

/** @internal */
export function fail(code: TronErrorCode): never {
  throw new TronError(code);
}

const TYPED_ARRAY_PROTO = Reflect.getPrototypeOf(Uint8Array.prototype) as object;
const TA_TAG = (Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, Symbol.toStringTag) as { readonly get: (this: unknown) => string | undefined }).get;
const TA_LEN = (Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'length') as { readonly get: (this: unknown) => number }).get;
const TA_OFF = (Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'byteOffset') as { readonly get: (this: unknown) => number }).get;
const TA_BUF = (Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'buffer') as { readonly get: (this: unknown) => ArrayBufferLike }).get;
const AB_LEN = (Reflect.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength') as { readonly get: (this: unknown) => number }).get;

/** @internal Intrinsic unshared snapshot; rejects Proxy, forged toStringTag, SharedArrayBuffer, and detached buffers across realms. */
export function snapshotUint8Array(v: unknown): Uint8Array | undefined {
  if (!ArrayBuffer.isView(v)) return undefined;
  try {
    if (TA_TAG.call(v) !== 'Uint8Array') return undefined;
    const buf = TA_BUF.call(v);
    AB_LEN.call(buf);
    if ((buf as { readonly detached?: boolean }).detached === true) return undefined;
    const len = TA_LEN.call(v);
    const off = TA_OFF.call(v);
    const copy = new Uint8Array(len);
    copy.set(new Uint8Array(buf, off, len));
    return copy;
  } catch {
    return undefined;
  }
}
