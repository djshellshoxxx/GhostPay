import { bytesToNumberBE } from '@noble/curves/utils.js';
import { createLabelTable, type LabelTable } from './labels.js';
import {
  compress,
  hasEvenY,
  K_MAX,
  MAX_HEX_BYTES,
  modN,
  mulG,
  parseHex,
  pointFromCompressed,
  scalarBytes,
  ser32,
  strictScalar,
  taggedHash,
  toHex,
  xOnly,
} from './ecc.js';
import { fail } from './errors.js';
import {
  isRecord,
  isTrustedLabelTable,
  readOwnProp,
  requireOwnProp,
  snapshotArray,
  snapshotBytes,
  snapshotLabelEntries,
  snapshotScalar,
  type SnapshotLabelEntry,
} from './guards.js';
import { extractInputPublicKey, spendsFutureSegwit } from './inputs.js';
import { defineChainParams, type ChainParams } from './params.js';
import { CURVE_ORDER, wrapSecret, zeroize, type CompressedPoint, type SecretScalar } from './secret.js';
import { smallestOutpoint, taprootOutputKey, type TxInput } from './tx.js';

/** Keys a scanner needs. The spend SECRET is not needed to find payments. */
export interface ScanKeys {
  /** `b_scan`. Used locally only; never passed to a transport. */
  readonly scanSecret: SecretScalar;
  /** `B_spend`. */
  readonly spendPublicKey: CompressedPoint;
  /** Precomputed labels (always includes the change label). Defaults to change only. */
  readonly labels?: LabelTable;
}

/** An output found by the scanner. */
export interface FoundOutput {
  /** 32-byte x-only output key. */
  readonly xOnlyPublicKey: Uint8Array;
  /** Counter `k` that matched. */
  readonly k: number;
  /** Matching label index, or `null` for the unlabeled spend key. */
  readonly label: number | null;
  /**
   * Private key tweak `t_k (+ label tweak) mod n`. The output's private key is
   * `b_spend + tweak`, parity-normalized by {@link spendPrivateKey}.
   */
  readonly spendTweak: SecretScalar;
}

/** Result of {@link computeTransactionTweak}. */
export interface TransactionTweak {
  /** `A = A_1 + ... + A_n`. */
  readonly inputPublicKeySum: CompressedPoint;
  /** `input_hash * A`: the tweak data light-client oracles publish; contains no secret. */
  readonly tweak: CompressedPoint;
}

function snapshotTxInput(raw: unknown): TxInput {
  if (!isRecord(raw)) return fail('INVALID_INPUT');
  const txid = requireOwnProp(raw, 'txid', 'INVALID_INPUT');
  const vout = requireOwnProp(raw, 'vout', 'INVALID_INPUT');
  const scriptSig = snapshotBytes(requireOwnProp(raw, 'scriptSig', 'INVALID_INPUT'), 0, MAX_HEX_BYTES, 'INVALID_INPUT');
  const witness = snapshotArray(
    requireOwnProp(raw, 'witness', 'INVALID_INPUT'),
    (item) => snapshotBytes(item, 0, MAX_HEX_BYTES, 'INVALID_INPUT'),
    Number.MAX_SAFE_INTEGER,
    'INVALID_INPUT',
  );
  const prevoutScriptPubKey = snapshotBytes(
    requireOwnProp(raw, 'prevoutScriptPubKey', 'INVALID_INPUT'),
    0,
    MAX_HEX_BYTES,
    'INVALID_INPUT',
  );
  return { txid: txid as string, vout: vout as number, scriptSig, witness, prevoutScriptPubKey };
}

function snapshotScanKeys(keys: unknown): {
  scanSecret: Uint8Array;
  spendPublicKey: CompressedPoint;
  labels: LabelTable | undefined;
} {
  if (!isRecord(keys)) return fail('INVALID_INPUT');
  const rawScan = requireOwnProp(keys, 'scanSecret', 'INVALID_INPUT');
  const rawSpend = requireOwnProp(keys, 'spendPublicKey', 'INVALID_INPUT');
  const labelsEntry = readOwnProp(keys, 'labels', 'INVALID_INPUT');
  const scanSecret = snapshotScalar(rawScan, 'INVALID_SCALAR');
  try {
    const spendPoint = pointFromCompressed(rawSpend as Uint8Array);
    const labels = labelsEntry.present ? (labelsEntry.value as LabelTable | undefined) : undefined;
    return { scanSecret, spendPublicKey: compress(spendPoint), labels };
  } catch (err) {
    zeroize(scanSecret);
    throw err;
  }
}

/**
 * Receiver-side tweak data for a transaction (`input_hash * A`).
 *
 * @remarks Returns `null` (skip the transaction) when no input is eligible, when any input
 * spends a SegWit output of version above 1, or when the eligible keys sum to infinity.
 *
 * @param params Chain parameters (input eligibility; the future-SegWit rule applies only to SegWit chains).
 * @param inputs All inputs of the transaction with the spent scripts.
 * @returns The tweak data or `null`.
 * @throws {BtcFamilyError} `INPUT_HASH_INVALID`, `INVALID_PARAMS`, `INVALID_INPUT`.
 * @security Public data only (this is what an indexer would publish).
 */
export function computeTransactionTweak(
  params: ChainParams,
  inputs: readonly TxInput[],
): TransactionTweak | null {
  const chain = defineChainParams(params);
  const snapped = snapshotArray(inputs, snapshotTxInput, Number.MAX_SAFE_INTEGER, 'INVALID_INPUT');
  if (snapped.length === 0) return null;
  if (chain.segwit && snapped.some(spendsFutureSegwit)) return null;
  let sum: ReturnType<typeof pointFromCompressed> | undefined;
  for (const input of snapped) {
    const key = extractInputPublicKey(chain, input);
    if (key === null) continue;
    const p = pointFromCompressed(key.publicKey);
    sum = sum === undefined ? p : sum.add(p);
  }
  if (sum === undefined || sum.is0()) return null;
  const A = compress(sum);
  const h = taggedHash('BIP0352/Inputs', smallestOutpoint(snapped), A);
  const scalar = strictScalar(h);
  if (scalar === null) return fail('INPUT_HASH_INVALID');
  return { inputPublicKeySum: A, tweak: compress(sum.multiply(scalar)) };
}

/** `ecdh_shared_secret = b_scan * (input_hash * A)`. @security Confidential per transaction. */
export function receiverEcdhSharedSecret(scanSecret: SecretScalar, tweak: Uint8Array): CompressedPoint {
  const scan = snapshotScalar(scanSecret, 'INVALID_SCALAR');
  try {
    return compress(pointFromCompressed(tweak).multiply(bytesToNumberBE(scan)));
  } finally {
    zeroize(scan);
  }
}

/**
 * Finds the outputs paid to this receiver given a transaction's (or a block's) tweak data.
 *
 * @remarks Implements BIP-352 "Scanning": for `k = 0, 1, ...` computes
 * `P_k = B_spend + t_k * G` and checks it, then `P_k + label * G` for every known label (always
 * including the change label), against the supplied x-only keys. Matching `P_k + label * G` by
 * x coordinate covers both output parities. The loop continues with `k + 1` after EVERY
 * cryptographic match regardless of wallet policy, stops at the first `k` without a match and
 * never goes beyond `K_max` = 2323.
 *
 * @param keys Scan secret, spend public key and optional label table.
 * @param tweak `input_hash * A` (33-byte compressed).
 * @param outputKeys 32-byte x-only keys of candidate taproot outputs.
 * @param labelTable Optional precomputed labels overriding `keys.labels`.
 * @returns Found outputs in increasing `k`.
 * @throws {BtcFamilyError} `INVALID_POINT`, `INVALID_SCALAR`, `TWEAK_INVALID`, `DERIVED_KEY_INVALID`, `INVALID_INPUT`.
 * @security Uses the scan secret locally. Not constant-time.
 */
export function scanOutputsForTweak(
  keys: ScanKeys,
  tweak: Uint8Array,
  outputKeys: readonly Uint8Array[],
  labelTable?: LabelTable,
): FoundOutput[] {
  const snappedOutputs = snapshotArray(
    outputKeys,
    (o) => snapshotBytes(o, 32, 32, 'INVALID_INPUT'),
    Number.MAX_SAFE_INTEGER,
    'INVALID_INPUT',
  );
  const candidates = new Set<string>();
  for (const o of snappedOutputs) candidates.add(toHex(o));
  return scanTweakAgainstSet(keys, tweak, candidates, labelTable);
}

/**
 * Same as {@link scanOutputsForTweak} but against a prebuilt set of lowercase-hex x-only keys,
 * so a block scanner can reuse one set for thousands of tweaks. The set is not modified.
 *
 * @param keys Scan keys.
 * @param tweak `input_hash * A`.
 * @param candidates Lowercase hex of 32-byte x-only output keys.
 * @param labelTable Optional precomputed labels overriding `keys.labels`.
 * @returns Found outputs in increasing `k`.
 * @throws {BtcFamilyError} See {@link scanOutputsForTweak}.
 * @security See {@link scanOutputsForTweak}.
 */
export function scanTweakAgainstSet(
  keys: ScanKeys,
  tweak: Uint8Array,
  candidates: ReadonlySet<string>,
  labelTable?: LabelTable,
): FoundOutput[] {
  if (!isRecord(candidates)) return fail('INVALID_INPUT');
  let candidateSize: unknown;
  let candidateHas: unknown;
  try {
    candidateSize = (candidates as { size?: unknown }).size;
    candidateHas = (candidates as { has?: unknown }).has;
  } catch {
    return fail('INVALID_INPUT');
  }
  if (
    typeof candidateSize !== 'number' ||
    !Number.isSafeInteger(candidateSize) ||
    candidateSize < 0 ||
    typeof candidateHas !== 'function'
  ) {
    return fail('INVALID_INPUT');
  }
  const hasCandidate = (hex: string): boolean =>
    Boolean(Reflect.apply(candidateHas as (v: string) => boolean, candidates, [hex]));

  const snappedKeys = snapshotScanKeys(keys);
  const tempTweaks: Uint8Array[] = [];
  let ecdh: Uint8Array | undefined;
  try {
    const labels =
      labelTable !== undefined
        ? labelTable
        : snappedKeys.labels !== undefined
          ? snappedKeys.labels
          : createLabelTable(snappedKeys.scanSecret as SecretScalar);
    const snappedLabels = snapshotLabelEntries(labels, isTrustedLabelTable(labels));
    tempTweaks.push(...snappedLabels.tweaks);
    const labelEntries: readonly SnapshotLabelEntry[] = snappedLabels.entries;

    const spendPoint = pointFromCompressed(snappedKeys.spendPublicKey);
    ecdh = receiverEcdhSharedSecret(snappedKeys.scanSecret as SecretScalar, tweak);
    const consumed = new Set<string>();
    const found: FoundOutput[] = [];
    for (let k = 0; k < K_MAX && consumed.size < candidateSize; k++) {
      const t = taggedHash('BIP0352/SharedSecret', ecdh, ser32(k));
      let tk: bigint | null;
      try {
        tk = strictScalar(t);
      } finally {
        zeroize(t);
      }
      if (tk === null) return fail('TWEAK_INVALID');
      const pk = spendPoint.add(mulG(tk));
      if (pk.is0()) return fail('DERIVED_KEY_INVALID');
      let hit: { x: string; label: number | null; tweak: bigint } | undefined;
      const x0 = toHex(xOnly(pk));
      if (hasCandidate(x0) && !consumed.has(x0)) hit = { x: x0, label: null, tweak: tk };
      else {
        for (const entry of labelEntries) {
          const q = pk.add(entry.point);
          if (q.is0()) continue;
          const xq = toHex(xOnly(q));
          if (hasCandidate(xq) && !consumed.has(xq)) {
            hit = { x: xq, label: entry.m, tweak: modN(tk + bytesToNumberBE(entry.tweak)) };
            break;
          }
        }
      }
      if (hit === undefined) break;
      if (hit.tweak === 0n) return fail('DERIVED_KEY_INVALID');
      consumed.add(hit.x);
      const tweakBytes = scalarBytes(hit.tweak);
      try {
        found.push({
          xOnlyPublicKey: parseHex(hit.x, 32),
          k,
          label: hit.label,
          spendTweak: wrapSecret(tweakBytes),
        });
      } finally {
        zeroize(tweakBytes);
      }
    }
    return found;
  } finally {
    if (ecdh !== undefined) zeroize(ecdh);
    for (const tw of tempTweaks) zeroize(tw);
    zeroize(snappedKeys.scanSecret);
  }
}

/**
 * Scans a whole transaction from its raw inputs and output scripts.
 *
 * @param params Chain parameters.
 * @param keys Scan keys.
 * @param inputs All inputs with spent scripts.
 * @param outputScripts `scriptPubKey` of every output; non-taproot scripts are ignored.
 * @returns Found outputs; empty when the transaction is not eligible.
 * @throws {BtcFamilyError} See {@link computeTransactionTweak} and {@link scanOutputsForTweak}.
 * @security See {@link scanOutputsForTweak}.
 */
export function scanTransaction(
  params: ChainParams,
  keys: ScanKeys,
  inputs: readonly TxInput[],
  outputScripts: readonly Uint8Array[],
): FoundOutput[] {
  const chain = defineChainParams(params);
  const scripts = snapshotArray(
    outputScripts,
    (s) => snapshotBytes(s, 0, MAX_HEX_BYTES, 'INVALID_INPUT'),
    Number.MAX_SAFE_INTEGER,
    'INVALID_INPUT',
  );
  const tweak = computeTransactionTweak(chain, inputs);
  if (tweak === null) return [];
  const taproot: Uint8Array[] = [];
  for (const s of scripts) {
    const key = taprootOutputKey(s);
    if (key !== undefined) taproot.push(key);
  }
  return scanOutputsForTweak(keys, tweak.tweak, taproot);
}

/** Spend key material for a found output. */
export interface SpendKey {
  /** `(b_spend + tweak) mod n`, negated when its public key has odd y (BIP-340 even-y form). */
  readonly privateKey: SecretScalar;
  /** The 32-byte x-only output key this private key controls. */
  readonly xOnlyPublicKey: Uint8Array;
}

/**
 * Computes the private key that spends a BIP-341 key-path output found by the scanner.
 *
 * @remarks `d = b_spend + t_k [+ label]`; because outputs are x-only, `d` is negated when
 * `d * G` has odd y so that the key matches the even-y lift of the output key.
 *
 * @param spendSecret `b_spend`.
 * @param spendTweak {@link FoundOutput.spendTweak}.
 * @returns Parity-normalized key and its x-only public key.
 * @throws {BtcFamilyError} `INVALID_SCALAR`, `DERIVED_KEY_INVALID` when the sum is zero.
 * @security Output is a spending secret. Spending/PSBT signing is out of scope for this package.
 */
export function spendPrivateKey(spendSecret: SecretScalar, spendTweak: SecretScalar): SpendKey {
  const secretCopy = snapshotScalar(spendSecret, 'INVALID_SCALAR');
  let tweakCopy: Uint8Array | undefined;
  let bytes: Uint8Array | undefined;
  try {
    tweakCopy = snapshotScalar(spendTweak, 'INVALID_SCALAR');
    let d = modN(bytesToNumberBE(secretCopy) + bytesToNumberBE(tweakCopy));
    if (d === 0n) return fail('DERIVED_KEY_INVALID');
    const p = mulG(d);
    if (!hasEvenY(p)) d = CURVE_ORDER - d;
    bytes = scalarBytes(d);
    return { privateKey: wrapSecret(bytes), xOnlyPublicKey: xOnly(p) };
  } finally {
    if (bytes !== undefined) zeroize(bytes);
    if (tweakCopy !== undefined) zeroize(tweakCopy);
    zeroize(secretCopy);
  }
}
