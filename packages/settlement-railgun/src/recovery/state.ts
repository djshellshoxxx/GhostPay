import { fail } from '@ghostpay/settlement-provider';
import { DIGEST_RE, isBlock, isTime } from './codec.js';

/**
 * Restore state machine phases. `restore-required`: local engine state is missing or cannot be trusted.
 * `balances-unverified`: rescan in progress (checkpointed). `reconciling`: scan done, journaled intents still being
 * matched against chain evidence. `restored`: scan complete and every journaled intent has final chain evidence.
 * None of them authorizes spending by itself; {@link assertRailgunSpendSafeguards} decides.
 */
export const RESTORE_PHASES = Object.freeze(['restore-required', 'balances-unverified', 'reconciling', 'restored'] as const);
export type RestorePhase = (typeof RESTORE_PHASES)[number];

/** What the adapter reads from the upstream engine for one chain. */
export interface LocalEngineState {
  /** The wallet record exists in the engine database (false after browser storage loss). */
  readonly walletLoaded: boolean;
  /** Highest block the engine has fully scanned and decrypted for this wallet, or null. */
  readonly scannedToBlock: number | null;
  /** Unix seconds when that scan finished, or null. */
  readonly scannedAt: number | null;
  /**
   * R1 (RG-REC-03): `railgunWalletFingerprint` of the wallet the engine has loaded (the adapter computes it from the
   * engine wallet's 0zk address). Restore and the spend gate refuse state that does not name the inventory's wallet;
   * omitted = unknown, which never counts as this wallet.
   */
  readonly walletFingerprint?: string;
  /**
   * R1 (RG-REC-04, W1c D2): lowest block from which the engine decrypted continuously up to `scannedToBlock` (upstream:
   * the engine wallet's creation block, the start of its `treeScannedHeights`). Must be at or below the scan plan start;
   * omitted or null = unknown, which never counts as a full scan.
   */
  readonly scannedFromBlock?: number | null;
}

/** @throws SettlementError INVALID_INPUT. */
export function checkLocalState(v: unknown): LocalEngineState {
  const s = v as Partial<LocalEngineState> | null;
  if (typeof s !== 'object' || s === null || typeof s.walletLoaded !== 'boolean' || !(s.scannedToBlock === null || isBlock(s.scannedToBlock)) ||
    !(s.scannedAt === null || isTime(s.scannedAt))) {
    return fail('INVALID_INPUT', 'local engine state is malformed');
  }
  const fp = s.walletFingerprint;
  const from = s.scannedFromBlock;
  if ((fp !== undefined && (typeof fp !== 'string' || !DIGEST_RE.test(fp))) || !(from === undefined || from === null || isBlock(from)) ||
    (isBlock(from) && s.scannedToBlock !== null && from > s.scannedToBlock)) {
    return fail('INVALID_INPUT', 'local engine state is malformed');
  }
  return Object.freeze({
    walletLoaded: s.walletLoaded, scannedToBlock: s.scannedToBlock, scannedAt: s.scannedAt,
    ...(fp === undefined ? {} : { walletFingerprint: fp }), ...(from === undefined ? {} : { scannedFromBlock: from }),
  });
}

/**
 * Whether `local` is a loaded engine for `walletFingerprint` that decrypted continuously from at or below `startBlock`
 * (R1, RG-REC-03 and RG-REC-04). The caller checks `scannedToBlock`.
 */
export function engineCovers(local: LocalEngineState, walletFingerprint: string, startBlock: number): boolean {
  return local.walletLoaded && local.walletFingerprint === walletFingerprint && typeof local.scannedFromBlock === 'number' && local.scannedFromBlock <= startBlock;
}
