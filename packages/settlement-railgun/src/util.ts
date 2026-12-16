import { SNARK_SCALAR_FIELD } from '@ghostpay/external-pools-railgun';
import { rgFail, type RailgunErrorReason } from './errors.js';

export { SNARK_SCALAR_FIELD };

/**
 * BN254 base-field modulus q (EIP-196/EIP-197 `FIELD_MODULUS`). Proof coordinates are elements of Fq; this constant is
 * used only for range checks. Curve membership is left to the injected Groth16 verifier library.
 */
export const BN254_BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ZERO_BYTES32 = `0x${'0'.repeat(64)}` as const;

export type Hex = `0x${string}`;

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Bounded, dense copy of an untrusted array; refuses holes and anything over `max` items. Reads `length` and every
 * item exactly once (R1, W6-12): a getter or Proxy cannot change a value between the check and the copy.
 */
export function list(v: unknown, max: number, reason: RailgunErrorReason, what: string): unknown[] {
  if (!Array.isArray(v)) return rgFail(reason, `${what} must be an array of at most ${String(max)} items`);
  const n: unknown = v.length;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n > max) return rgFail(reason, `${what} must be an array of at most ${String(max)} items`);
  const out: unknown[] = [];
  for (let i = 0; i < n; i++) {
    if (!Object.hasOwn(v, i)) rgFail(reason, `${what} has holes`);
    out.push(v[i]);
  }
  return out;
}

/** `0x` + exactly `2 * bytes` hex digits (any case) to bigint. */
export function hexToBigInt(v: unknown, bytes: number, reason: RailgunErrorReason, what: string): bigint {
  if (typeof v !== 'string' || v.length !== 2 + 2 * bytes || !/^0x[0-9a-fA-F]*$/.test(v)) return rgFail(reason, `${what} must be ${String(bytes)} bytes of hex`);
  return BigInt(v);
}

/** Lowercase 0x address, format check only. */
export function address(v: unknown, reason: RailgunErrorReason, what: string): Hex {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) return rgFail(reason, `${what} must be a 20-byte address`);
  return v.toLowerCase() as Hex;
}

/** Non-negative integer bigint below `bound`. */
export function uint(v: unknown, bound: bigint, reason: RailgunErrorReason, what: string): bigint {
  if (typeof v !== 'bigint' || v < 0n || v >= bound) return rgFail(reason, `${what} out of range`);
  return v;
}

export const toBytes32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, '0')}`;

/** Address as the 32-byte field element upstream uses for an unshield `npk` (`bytes32(uint256(uint160(to)))`). */
export const addressToField = (a: string): bigint => BigInt(a);

export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Circuit shape label as the RAILGUN artifact store names it, e.g. `01x02`. */
export const shapeKey = (nullifiers: number, commitments: number): string =>
  `${String(nullifiers).padStart(2, '0')}x${String(commitments).padStart(2, '0')}`;

/** Unix seconds from a millisecond clock. */
export const seconds = (ms: number): number => Math.floor(ms / 1000);
