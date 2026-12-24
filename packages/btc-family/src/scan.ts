import { parseHex, toHex } from './ecc.js';
import { fail } from './errors.js';
import {
  isRecord,
  isTrustedLabelTable,
  markTrustedLabelTable,
  readOwnProp,
  requireOwnProp,
  snapshotArray,
  snapshotBytes,
  snapshotLabelEntries,
  snapshotScalar,
} from './guards.js';
import { createLabelTable, type LabelEntry, type LabelTable } from './labels.js';
import { scanTweakAgainstSet, type FoundOutput, type ScanKeys } from './receiver.js';
import { zeroize, type CompressedPoint, type SecretScalar } from './secret.js';

/** Tweak data (`input_hash * A`) and taproot outputs of one block. */
export interface BlockData {
  readonly height: number;
  /** 64 hex chars. */
  readonly blockHash: string;
  readonly tweaks: readonly CompressedPoint[];
  readonly outputs: readonly BlockOutput[];
}

/** A taproot output created in a block. */
export interface BlockOutput {
  /** 32-byte x-only output key. */
  readonly xOnlyPublicKey: Uint8Array;
  readonly txid?: string;
  readonly vout?: number;
  readonly amountSats?: bigint;
}

/**
 * Where block-level scan data comes from (an indexer, an own node or a test fake).
 *
 * @security PRIVACY CONTRACT: implementations receive only a block height and an optional
 * `AbortSignal`, never keys, labels or addresses.
 */
export interface TweakSource {
  getTipHeight(signal?: AbortSignal): Promise<number>;
  getBlock(height: number, signal?: AbortSignal): Promise<BlockData>;
}

/** An output that belongs to the receiver, with its chain position. */
export interface ReceivedOutput extends FoundOutput {
  readonly height: number;
  readonly blockHash: string;
  readonly txid?: string;
  readonly vout?: number;
  readonly amountSats?: bigint;
  /** Several outputs of this block pay the same x-only key; each is reported separately. */
  readonly duplicateKey: boolean;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  if (signal === undefined) return false;
  if (!isRecord(signal)) return fail('INVALID_INPUT');
  try {
    return Boolean(signal.aborted);
  } catch {
    return fail('INVALID_INPUT');
  }
}

function checkHeight(v: unknown, allowNegativeOne = false): number {
  const min = allowNegativeOne ? -1 : 0;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v >= Number.MAX_SAFE_INTEGER) {
    return fail('INVALID_INPUT');
  }
  return v === 0 ? 0 : v;
}

function snapshotBlockOutput(raw: unknown): BlockOutput {
  if (!isRecord(raw)) return fail('INVALID_INPUT');
  const xOnlyPublicKey = snapshotBytes(
    requireOwnProp(raw, 'xOnlyPublicKey', 'INVALID_INPUT'),
    32,
    32,
    'INVALID_INPUT',
  );
  const txidEntry = readOwnProp(raw, 'txid', 'INVALID_INPUT');
  const voutEntry = readOwnProp(raw, 'vout', 'INVALID_INPUT');
  const amountEntry = readOwnProp(raw, 'amountSats', 'INVALID_INPUT');

  let txid: string | undefined;
  if (txidEntry.present && txidEntry.value !== undefined) {
    parseHex(txidEntry.value as string, 32);
    txid = (txidEntry.value as string).toLowerCase();
  }
  let vout: number | undefined;
  if (voutEntry.present && voutEntry.value !== undefined) {
    if (
      typeof voutEntry.value !== 'number' ||
      !Number.isInteger(voutEntry.value) ||
      voutEntry.value < 0 ||
      voutEntry.value > 0xffffffff
    ) {
      return fail('INVALID_INPUT');
    }
    vout = voutEntry.value === 0 ? 0 : voutEntry.value;
  }
  let amountSats: bigint | undefined;
  if (amountEntry.present && amountEntry.value !== undefined) {
    if (typeof amountEntry.value !== 'bigint' || amountEntry.value < 0n) return fail('INVALID_INPUT');
    amountSats = amountEntry.value;
  }
  return {
    xOnlyPublicKey,
    ...(txid === undefined ? {} : { txid }),
    ...(vout === undefined ? {} : { vout }),
    ...(amountSats === undefined ? {} : { amountSats }),
  };
}

/** Parameters of {@link scanBlocks}. */
export interface ScanBlocksParams {
  readonly source: TweakSource;
  readonly keys: ScanKeys;
  readonly fromHeight: number;
  /** Inclusive; defaults to the source's tip. */
  readonly toHeight?: number;
  readonly signal?: AbortSignal;
}

/**
 * Scans a block range for silent payments, entirely locally.
 *
 * @remarks The source sees block heights only. A block whose reported height differs from the
 * requested one aborts with `REORG_DETECTED` (fail closed). Aborting via the signal ends the
 * iteration without error.
 *
 * @param p Source, keys and range.
 * @returns Async iterable of received outputs in block order.
 * @throws {BtcFamilyError} `INVALID_INPUT`, `INVALID_SCALAR`, `REORG_DETECTED`.
 * @security Uses the scan secret locally only.
 */
export async function* scanBlocks(p: ScanBlocksParams): AsyncGenerator<ReceivedOutput> {
  if (!isRecord(p)) return fail('INVALID_INPUT');
  const source = requireOwnProp(p, 'source', 'INVALID_INPUT');
  const rawKeys = requireOwnProp(p, 'keys', 'INVALID_INPUT');
  const fromHeight = checkHeight(requireOwnProp(p, 'fromHeight', 'INVALID_INPUT'));
  const toHeightEntry = readOwnProp(p, 'toHeight', 'INVALID_INPUT');
  const signalEntry = readOwnProp(p, 'signal', 'INVALID_INPUT');
  const signal = signalEntry.present ? (signalEntry.value as AbortSignal | undefined) : undefined;

  if (!isRecord(source)) return fail('INVALID_INPUT');
  let getTipFn: unknown;
  let getBlockFn: unknown;
  try {
    getTipFn = source['getTipHeight'];
    getBlockFn = source['getBlock'];
  } catch {
    return fail('INVALID_INPUT');
  }
  if (typeof getTipFn !== 'function' || typeof getBlockFn !== 'function') return fail('INVALID_INPUT');
  if (!isRecord(rawKeys)) return fail('INVALID_INPUT');
  const scanSecretCopy = snapshotScalar(requireOwnProp(rawKeys, 'scanSecret', 'INVALID_INPUT'), 'INVALID_SCALAR');
  const ownedLabelTweaks: Uint8Array[] = [];
  try {
    const spendPublicKey = snapshotBytes(
      requireOwnProp(rawKeys, 'spendPublicKey', 'INVALID_INPUT'),
      33,
      33,
      'INVALID_POINT',
    ) as CompressedPoint;
    const labelsEntry = readOwnProp(rawKeys, 'labels', 'INVALID_INPUT');
    const explicitLabels = labelsEntry.present ? labelsEntry.value : undefined;

    if (isAborted(signal)) return;
    const rawToHeight =
      toHeightEntry.present && toHeightEntry.value !== undefined
        ? toHeightEntry.value
        : await (Reflect.apply(getTipFn, source, [signal]) as Promise<number>);
    const toHeight = checkHeight(rawToHeight, true);
    if (toHeight < fromHeight - 1) return fail('INVALID_INPUT');

    let labels: LabelTable;
    if (explicitLabels !== undefined) {
      const snapped = snapshotLabelEntries(
        explicitLabels,
        isRecord(explicitLabels) && isTrustedLabelTable(explicitLabels),
      );
      ownedLabelTweaks.push(...snapped.tweaks);
      const frozenEntries = snapped.entries as readonly LabelEntry[];
      const byIndex = new Map<number, LabelEntry>(frozenEntries.map((e) => [e.m, e]));
      labels = Object.freeze({
        entries: frozenEntries,
        get: (m: number) => byIndex.get(m),
      });
      markTrustedLabelTable(labels);
    } else {
      labels = createLabelTable(scanSecretCopy as SecretScalar);
      for (const entry of labels.entries) ownedLabelTweaks.push(entry.tweak);
    }

    const scanKeys: ScanKeys = { scanSecret: scanSecretCopy as SecretScalar, spendPublicKey, labels };
    for (let height = fromHeight; height <= toHeight; height++) {
      if (isAborted(signal)) return;
      const block = await (Reflect.apply(getBlockFn, source, [height, signal]) as Promise<BlockData>);
      if (!isRecord(block)) return fail('INVALID_INPUT');
      const blockHeight = requireOwnProp(block, 'height', 'INVALID_INPUT');
      if (blockHeight !== height) return fail('REORG_DETECTED');
      const rawBlockHash = requireOwnProp(block, 'blockHash', 'INVALID_INPUT');
      parseHex(rawBlockHash as string, 32);
      const blockHash = (rawBlockHash as string).toLowerCase();
      const tweaks = snapshotArray(
        requireOwnProp(block, 'tweaks', 'INVALID_INPUT'),
        (tw) => snapshotBytes(tw, 33, 33, 'INVALID_POINT') as CompressedPoint,
        Number.MAX_SAFE_INTEGER,
        'INVALID_POINT',
      );
      const outputs = snapshotArray(
        requireOwnProp(block, 'outputs', 'INVALID_INPUT'),
        snapshotBlockOutput,
        Number.MAX_SAFE_INTEGER,
        'INVALID_INPUT',
      );
      // Several outputs of one block may pay the same x-only key (nothing on chain prevents it, and
      // anyone can copy a key they saw). Keep every occurrence: each is spendable by this wallet and
      // must be reported with its OWN txid/vout/amount, never another output's (as BITCOIN-02 in
      // btc-silent-payments).
      const byKey = new Map<string, BlockOutput[]>();
      for (const o of outputs) {
        const k = toHex(o.xOnlyPublicKey);
        const list = byKey.get(k);
        if (list === undefined) byKey.set(k, [o]);
        else list.push(o);
      }
      const candidates = new Set(byKey.keys());
      const seenOutpoints = new Set<string>();
      for (const tweak of tweaks) {
        const found = scanTweakAgainstSet(scanKeys, tweak, candidates, labels);
        let idx = 0;
        let currentYielded = false;
        try {
          for (; idx < found.length; idx++) {
            const f = found[idx] as FoundOutput;
            currentYielded = false;
            const metas = byKey.get(toHex(f.xOnlyPublicKey)) ?? [];
            for (const meta of metas) {
              if (meta.txid !== undefined && meta.vout !== undefined) {
                const outpoint = `${meta.txid}:${String(meta.vout)}`;
                if (seenOutpoints.has(outpoint)) continue;
                seenOutpoints.add(outpoint);
              }
              currentYielded = true;
              yield {
                ...f,
                height,
                blockHash,
                ...(meta.txid === undefined ? {} : { txid: meta.txid }),
                ...(meta.vout === undefined ? {} : { vout: meta.vout }),
                ...(meta.amountSats === undefined ? {} : { amountSats: meta.amountSats }),
                duplicateKey: metas.length > 1,
              };
            }
            if (!currentYielded) zeroize(f.spendTweak);
          }
        } finally {
          const start = currentYielded ? idx + 1 : idx;
          for (let j = start; j < found.length; j++) {
            const remaining = found[j];
            if (remaining !== undefined) zeroize(remaining.spendTweak);
          }
        }
      }
    }
  } finally {
    for (const tw of ownedLabelTweaks) zeroize(tw);
    zeroize(scanSecretCopy);
  }
}
