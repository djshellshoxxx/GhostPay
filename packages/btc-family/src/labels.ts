import { bytesToNumberBE } from '@noble/curves/utils.js';
import { encodeAddress } from './address.js';
import { compress, mulG, pointFromCompressed, ser32, strictScalar, taggedHash, type Pt } from './ecc.js';
import { fail } from './errors.js';
import {
  isRecord,
  markTrustedLabelTable,
  requireOwnProp,
  snapshotArray,
  snapshotScalar,
} from './guards.js';
import { defineChainParams, type ChainParams } from './params.js';
import { wrapSecret, zeroize, type CompressedPoint, type SecretScalar } from './secret.js';

/** Label index reserved for change outputs (BIP-352 "Creating outputs" and "Scanning"). */
export const CHANGE_LABEL = 0;

/** @internal Validates a label index. */
export function checkLabel(m: number): number {
  if (typeof m !== 'number' || !Number.isInteger(m) || m < 0 || m > 0xffffffff) {
    return fail('INVALID_LABEL');
  }
  return m === 0 ? 0 : m;
}

/**
 * Label tweak `hash_BIP0352/Label(ser_256(b_scan) || ser_32(m))`.
 *
 * @param scanSecret `b_scan`.
 * @param m Label index in [0, 2^32-1].
 * @returns The tweak as a secret scalar.
 * @throws {BtcFamilyError} `INVALID_LABEL`, `INVALID_SCALAR`, `TWEAK_INVALID` (hash is 0 or >= n).
 * @security Derived from the scan secret: treat as secret.
 */
export function labelTweak(scanSecret: SecretScalar, m: number): SecretScalar {
  const index = checkLabel(m);
  const scan = snapshotScalar(scanSecret, 'INVALID_SCALAR');
  let h: Uint8Array | undefined;
  try {
    h = taggedHash('BIP0352/Label', scan, ser32(index));
    if (strictScalar(h) === null) return fail('TWEAK_INVALID');
    return wrapSecret(h);
  } finally {
    if (h !== undefined) zeroize(h);
    zeroize(scan);
  }
}

/**
 * `B_m = B_spend + label * G`.
 *
 * @param spendPublicKey `B_spend`.
 * @param scanSecret `b_scan`.
 * @param m Label index (0 is the change label; see {@link changeAddress}).
 * @returns `B_m`.
 * @throws {BtcFamilyError} `INVALID_LABEL`, `INVALID_SCALAR`, `TWEAK_INVALID`, `INVALID_POINT`, `DERIVED_KEY_INVALID`.
 * @security Public output; the input scan secret must stay private.
 */
export function labeledSpendPublicKey(
  spendPublicKey: Uint8Array,
  scanSecret: SecretScalar,
  m: number,
): CompressedPoint {
  const tweak = labelTweak(scanSecret, m);
  try {
    const p = pointFromCompressed(spendPublicKey).add(mulG(bytesToNumberBE(tweak)));
    if (p.is0()) return fail('DERIVED_KEY_INVALID');
    return compress(p);
  } finally {
    zeroize(tweak);
  }
}

/** Keys needed to produce addresses. */
export interface AddressKeys {
  readonly scanSecret: SecretScalar;
  readonly scanPublicKey: Uint8Array;
  readonly spendPublicKey: Uint8Array;
}

/** The unlabeled silent payment address (`B_scan`, `B_spend`). */
export function silentPaymentAddress(
  params: ChainParams,
  keys: Pick<AddressKeys, 'scanPublicKey' | 'spendPublicKey'>,
): string {
  const chain = defineChainParams(params);
  if (!isRecord(keys)) return fail('INVALID_INPUT');
  const scanPublicKey = requireOwnProp(keys, 'scanPublicKey', 'INVALID_INPUT') as Uint8Array;
  const spendPublicKey = requireOwnProp(keys, 'spendPublicKey', 'INVALID_INPUT') as Uint8Array;
  return encodeAddress(chain, scanPublicKey, spendPublicKey);
}

/**
 * A labeled address for index `m >= 1`.
 *
 * @remarks `m = 0` is reserved for change and rejected here; use {@link changeAddress}.
 *
 * @throws {BtcFamilyError} `RESERVED_LABEL`, `INVALID_LABEL`.
 */
export function labeledAddress(params: ChainParams, keys: AddressKeys, m: number): string {
  const index = checkLabel(m);
  if (index === CHANGE_LABEL) return fail('RESERVED_LABEL');
  const chain = defineChainParams(params);
  if (!isRecord(keys)) return fail('INVALID_INPUT');
  const scanSecret = requireOwnProp(keys, 'scanSecret', 'INVALID_INPUT') as SecretScalar;
  const scanPublicKey = requireOwnProp(keys, 'scanPublicKey', 'INVALID_INPUT') as Uint8Array;
  const spendPublicKey = requireOwnProp(keys, 'spendPublicKey', 'INVALID_INPUT') as Uint8Array;
  return encodeAddress(chain, scanPublicKey, labeledSpendPublicKey(spendPublicKey, scanSecret, index));
}

/** The address carrying the reserved change label (`m = 0`), for a wallet paying its own change. */
export function changeAddress(params: ChainParams, keys: AddressKeys): string {
  const chain = defineChainParams(params);
  if (!isRecord(keys)) return fail('INVALID_INPUT');
  const scanSecret = requireOwnProp(keys, 'scanSecret', 'INVALID_INPUT') as SecretScalar;
  const scanPublicKey = requireOwnProp(keys, 'scanPublicKey', 'INVALID_INPUT') as Uint8Array;
  const spendPublicKey = requireOwnProp(keys, 'spendPublicKey', 'INVALID_INPUT') as Uint8Array;
  return encodeAddress(
    chain,
    scanPublicKey,
    labeledSpendPublicKey(spendPublicKey, scanSecret, CHANGE_LABEL),
  );
}

/** One precomputed label. */
export interface LabelEntry {
  readonly m: number;
  readonly tweak: SecretScalar;
  /** `label * G`. */
  readonly point: Pt;
}

/** Precomputed labels used by the receiver scan. Always contains the change label. */
export interface LabelTable {
  readonly entries: readonly LabelEntry[];
  /** Lookup by index. */
  get(m: number): LabelEntry | undefined;
}

/**
 * Precomputes label tweaks. The change label `m = 0` is always included, as BIP-352 requires
 * receivers to always check it.
 *
 * @param scanSecret `b_scan`.
 * @param labels Label indices in use (duplicates ignored).
 * @returns A frozen table for {@link scanOutputsForTweak}.
 * @throws {BtcFamilyError} `INVALID_LABEL`, `INVALID_SCALAR`, `TWEAK_INVALID`.
 * @security Holds label tweaks (derived from the scan secret).
 */
export function createLabelTable(scanSecret: SecretScalar, labels: readonly number[] = []): LabelTable {
  const scan = snapshotScalar(scanSecret, 'INVALID_SCALAR');
  const validated = snapshotArray(
    labels,
    (m) => checkLabel(m as number),
    Number.MAX_SAFE_INTEGER,
    'INVALID_LABEL',
  );
  const byIndex = new Map<number, LabelEntry>();
  try {
    for (const m of [CHANGE_LABEL, ...validated]) {
      if (byIndex.has(m)) continue;
      const tweak = labelTweak(scan as SecretScalar, m);
      byIndex.set(m, Object.freeze({ m, tweak, point: mulG(bytesToNumberBE(tweak)) }));
    }
    const table: LabelTable = Object.freeze({
      entries: Object.freeze([...byIndex.values()]),
      get: (m: number) => byIndex.get(m),
    });
    markTrustedLabelTable(table);
    return table;
  } catch (err) {
    for (const entry of byIndex.values()) zeroize(entry.tweak);
    throw err;
  } finally {
    zeroize(scan);
  }
}
