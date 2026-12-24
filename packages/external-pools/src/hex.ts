import type { Hex } from 'viem';
import { fail } from './errors.js';

const HEX_RE = /^0x[0-9a-fA-F]*$/;

/**
 * Validates and narrows a string to viem's `Hex` type (`0x`-prefixed hex digits).
 *
 * @param s String built as `0x...` by the caller.
 * @returns The same string typed as `Hex`.
 * @throws ExternalPoolError INVALID_INPUT when `s` is not valid `0x`-prefixed hex.
 */
export function asHex(s: string): Hex {
  if (typeof s !== 'string' || !HEX_RE.test(s)) fail('INVALID_INPUT', 'expected 0x-prefixed hex string');
  return s as Hex;
}
