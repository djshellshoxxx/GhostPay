import { fail } from '@ghostpay/settlement-provider';
import { isBlock, isTime } from './codec.js';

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
}

/** @throws SettlementError INVALID_INPUT. */
export function checkLocalState(v: unknown): LocalEngineState {
  const s = v as Partial<LocalEngineState> | null;
  if (typeof s !== 'object' || s === null || typeof s.walletLoaded !== 'boolean' || !(s.scannedToBlock === null || isBlock(s.scannedToBlock)) ||
    !(s.scannedAt === null || isTime(s.scannedAt))) {
    return fail('INVALID_INPUT', 'local engine state is malformed');
  }
  return Object.freeze({ walletLoaded: s.walletLoaded, scannedToBlock: s.scannedToBlock, scannedAt: s.scannedAt });
}
