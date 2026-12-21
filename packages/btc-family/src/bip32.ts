import { bytesToNumberBE } from '@noble/curves/utils.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { compress, G, modN, scalarBytes, ser32 } from './ecc.js';
import { fail } from './errors.js';
import { isRecord, requireOwnProp, snapshotArray, snapshotBytes, snapshotScalar } from './guards.js';
import { CURVE_ORDER, wrapSecret, zeroize, type SecretScalar } from './secret.js';

/** Offset added to a child index to request hardened derivation. */
export const HARDENED_OFFSET = 0x80000000;

/** A derived BIP-32 private node. */
export interface Bip32Node {
  readonly privateKey: SecretScalar;
  readonly chainCode: Uint8Array;
}

const MASTER_KEY = utf8ToBytes('Bitcoin seed');

/**
 * BIP-32 master node from a seed.
 *
 * @param seed 16 to 64 bytes (BIP-32 allows 128 to 512 bits).
 * @returns Master private key and chain code.
 * @throws {BtcFamilyError} `INVALID_SEED`, `DERIVATION_FAILED` (probability about 2^-127).
 * @security The seed and every intermediate key are secrets. Intermediates are zeroized
 * best-effort; JavaScript gives no constant-time or erasure guarantee.
 */
export function bip32Master(seed: Uint8Array): Bip32Node {
  const seedCopy = snapshotBytes(seed, 16, 64, 'INVALID_SEED');
  let i: Uint8Array | undefined;
  try {
    i = hmac(sha512, MASTER_KEY, seedCopy);
    const il = bytesToNumberBE(i.subarray(0, 32));
    if (il < 1n || il >= CURVE_ORDER) return fail('DERIVATION_FAILED');
    return { privateKey: wrapSecret(i.subarray(0, 32)), chainCode: i.slice(32) };
  } finally {
    if (i !== undefined) zeroize(i);
    zeroize(seedCopy);
  }
}

/**
 * BIP-32 private child key derivation (CKDpriv), hardened or not.
 *
 * @remarks BIP-32 says to continue with the next index when the result is invalid
 * (probability about 2^-127). This function fails closed instead, so the caller never
 * silently ends up on a different path.
 *
 * @param parent Parent node.
 * @param index Child index; add {@link HARDENED_OFFSET} for hardened derivation.
 * @returns Child node.
 * @throws {BtcFamilyError} `INVALID_INPUT`, `INVALID_SCALAR`, `DERIVATION_FAILED`.
 * @security See {@link bip32Master}.
 */
export function bip32Child(parent: Bip32Node, index: number): Bip32Node {
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 0xffffffff) {
    return fail('INVALID_INPUT');
  }
  if (!isRecord(parent)) return fail('INVALID_INPUT');
  const rawKey = requireOwnProp(parent, 'privateKey', 'INVALID_INPUT');
  const rawChainCode = requireOwnProp(parent, 'chainCode', 'INVALID_INPUT');
  const parentKey = snapshotScalar(rawKey, 'INVALID_SCALAR');
  let chainCode: Uint8Array | undefined;
  let data: Uint8Array | undefined;
  let i: Uint8Array | undefined;
  let childBytes: Uint8Array | undefined;
  try {
    chainCode = snapshotBytes(rawChainCode, 32, 32, 'INVALID_INPUT');
    const k = bytesToNumberBE(parentKey);
    data =
      index >= HARDENED_OFFSET
        ? concatBytes(Uint8Array.of(0), parentKey, ser32(index))
        : concatBytes(compress(G.multiply(k)), ser32(index));
    i = hmac(sha512, chainCode, data);
    const il = bytesToNumberBE(i.subarray(0, 32));
    const child = modN(il + k);
    if (il >= CURVE_ORDER || child === 0n) return fail('DERIVATION_FAILED');
    childBytes = scalarBytes(child);
    return { privateKey: wrapSecret(childBytes), chainCode: i.slice(32) };
  } finally {
    if (childBytes !== undefined) zeroize(childBytes);
    if (i !== undefined) zeroize(i);
    if (data !== undefined) zeroize(data);
    if (chainCode !== undefined) zeroize(chainCode);
    zeroize(parentKey);
  }
}

/**
 * Derives along a full path from a seed.
 *
 * @param seed BIP-32 seed.
 * @param path Child indices (hardened ones include {@link HARDENED_OFFSET}).
 * @returns The final node.
 * @throws {BtcFamilyError} See {@link bip32Master} and {@link bip32Child}.
 * @security See {@link bip32Master}.
 */
export function bip32Derive(seed: Uint8Array, path: readonly number[]): Bip32Node {
  const indices = snapshotArray(
    path,
    (idx) => {
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx > 0xffffffff) {
        return fail('INVALID_INPUT');
      }
      return idx;
    },
    Number.MAX_SAFE_INTEGER,
    'INVALID_INPUT',
  );
  let node = bip32Master(seed);
  try {
    for (const index of indices) {
      const next = bip32Child(node, index);
      zeroize(node.privateKey, node.chainCode);
      node = next;
    }
    return node;
  } catch (err) {
    zeroize(node.privateKey, node.chainCode);
    throw err;
  }
}
