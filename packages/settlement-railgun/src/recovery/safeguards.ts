import { assertChainAllowed, assertRecoverySafeguards, fail, type RecoveryCheck, type RecoveryInventory } from '@ghostpay/settlement-provider';
import { DEFAULT_MAX_BACKUP_AGE_SECONDS, isVerifiedBackupConfirmation, type MnemonicBackupConfirmation } from './backup.js';
import { isBlock, isTime } from './codec.js';
import { recoveryFail, type RecoveryDetail } from './errors.js';
import {
  checkInventoryCompleteness, checkJournalView, effectiveLastActivity, intentClass, isVerifiedInventory, type CompletenessFlag, type CompletenessReport,
  type JournalView, type ScanPlanEntry, type VerifiedRailgunInventory,
} from './inventory.js';
import { RAILGUN_RECOVERY_REQUIREMENTS } from './requirements.js';
import { RESTORE_PHASES, checkLocalState, type LocalEngineState, type RestorePhase } from './state.js';

export type { MnemonicBackupConfirmation } from './backup.js';
export { DEFAULT_MAX_BACKUP_AGE_SECONDS } from './backup.js';

export interface SpendSafeguardPolicy {
  /** Largest allowed `headBlock - scannedToBlock`. 1..100000. */
  readonly maxScanLagBlocks: number;
  /** Largest allowed `now - scannedAt` in seconds. 1..604800. */
  readonly maxScanAgeSeconds: number;
  /**
   * Largest allowed `now - confirmedAt` of the backup confirmation, in seconds, 1..315360000 (R1, RG-REC-03).
   * R2 (FV-01): omitted means {@link DEFAULT_MAX_BACKUP_AGE_SECONDS} (90 days), no longer "no limit"; there is no way
   * to switch the bound off (the ceiling is 10 years).
   */
  readonly maxBackupAgeSeconds?: number;
}

/**
 * Defaults: 32 blocks (about 6.4 minutes at 12 s), 10 minutes, and (R2, FV-01) a backup confirmation at most 90 days
 * old. Tighter values are allowed; looser need review.
 */
export const DEFAULT_SPEND_SAFEGUARD_POLICY: SpendSafeguardPolicy = Object.freeze({
  maxScanLagBlocks: 32, maxScanAgeSeconds: 600, maxBackupAgeSeconds: DEFAULT_MAX_BACKUP_AGE_SECONDS,
});

export interface SpendSafeguardInput {
  /** Must come from `decodeInventory` (integrity and version checked). */
  readonly inventory: VerifiedRailgunInventory;
  readonly chainId: number;
  /**
   * R1 (RG-REC-03): must be a verified confirmation (`confirmRailgunBackup`, the restore report's `backupConfirmation`,
   * or `decodeBackupConfirmation`); a plain object with the same fields is refused.
   */
  readonly backupConfirmation: MnemonicBackupConfirmation | null | undefined;
  /**
   * Journal records with `everSubmitted`: every unreleased record (`SettlementGuard.open()` → `record`), or every record
   * (`IntentJournalPort.list()`). R1 (RG-REC-01): an inventory intent that is not final must be listed, so pass every
   * record, or export a new inventory after releasing records, to avoid INVENTORY_INCOMPLETE for snapshot intents.
   */
  readonly openJournal: readonly JournalView[];
  /**
   * Current local engine state for `chainId`, read by the adapter just now. R1: it must carry `walletFingerprint`
   * (RG-REC-03) and `scannedFromBlock` (RG-REC-04), or the gate refuses.
   */
  readonly local: LocalEngineState;
  /** Chain head observed now by the adapter. */
  readonly headBlock: number;
  /** Unix seconds. */
  readonly now: number;
  /** Phase of the restore session for this wallet (`readRestorePhase`), or null when none exists. */
  readonly restorePhase: RestorePhase | null;
  readonly policy?: SpendSafeguardPolicy;
  readonly deploymentBlocks?: Readonly<Record<number, number>>;
  /**
   * R1 (RG-REC-01): number of records in the live journal, released ones included (`IntentJournalPort.list().length`).
   * Required when the inventory recorded `journalRecordCount`; fewer than recorded means the journal was lost or
   * replaced (INVENTORY_INCOMPLETE).
   */
  readonly journalRecordCount?: number;
}

export interface SpendSafeguardResult {
  readonly walletFingerprint: string;
  readonly chainId: number;
  readonly scanPlan: ScanPlanEntry;
  readonly flags: readonly CompletenessFlag[];
  /** Status per `RAILGUN_RECOVERY_REQUIREMENTS` id, as fed to settlement-provider `assertRecoverySafeguards`. */
  readonly statuses: RecoveryInventory;
  readonly recovery: RecoveryCheck;
  /**
   * R1 (W6-04): intents abandoned after submission (inventory or journal). They do not block (settlement-provider
   * policy: a retry is allowed), but a signed copy may still land: keep reconciling them and tell the user.
   */
  readonly watchedIntents?: readonly string[];
  /**
   * R2 (REG-2): the inventory's `journalLossAcceptedAt` (Unix seconds the user accepted a journal loss), or null. When
   * set, intents of the lost journal are no longer tracked: show it with the result.
   */
  readonly journalLossAcceptedAt?: number | null;
}

/** Validated copy of a policy, each field read once; an omitted backup age gets the default (R2, FV-01). */
function policyOf(v: unknown): Required<SpendSafeguardPolicy> {
  if (typeof v !== 'object' || v === null) return fail('INVALID_INPUT', 'spend safeguard policy is out of range');
  const { maxScanLagBlocks: lag, maxScanAgeSeconds: age, maxBackupAgeSeconds: backup = DEFAULT_MAX_BACKUP_AGE_SECONDS } = v as Partial<Record<keyof SpendSafeguardPolicy, unknown>>;
  if (!isTime(lag) || lag > 100_000 || !isTime(age) || age > 604_800 || !isTime(backup) || backup > 315_360_000) {
    return fail('INVALID_INPUT', 'spend safeguard policy is out of range');
  }
  return { maxScanLagBlocks: lag, maxScanAgeSeconds: age, maxBackupAgeSeconds: backup };
}

function confirmed(c: unknown, fingerprint: string, now: number, maxAge: number): boolean {
  return isVerifiedBackupConfirmation(c) && c.walletFingerprint === fingerprint && c.confirmedAt <= now && now - c.confirmedAt <= maxAge;
}

/** R2 (REG-2): the finer cause of an incomplete inventory, most specific first (a recorded loss wins). */
function incompleteDetail(c: CompletenessReport): RecoveryDetail {
  if (c.journalLost) return 'journal-lost';
  if (c.journalBehind || c.unknownToJournal.length > 0) return 'journal-behind';
  if (c.missingIntents.length > 0) return 'journal-ahead';
  if (c.unreconcilable.length > 0) return 'unreconcilable';
  return 'scan-start-unknown';
}

/**
 * RAILGUN spend gate. Blocks unless ALL hold, checked in this order:
 * 1. inventory came from `decodeInventory` (INVENTORY_UNVERIFIED);
 * 2. verified seed-phrase backup confirmation for this fingerprint, not in the future, within the maximum age
 *    (default 90 days; BACKUP_UNCONFIRMED; R1, RG-REC-03; R2, FV-01);
 * 3. inventory covers the chain and is complete against the open journal in both directions, journal not lost, live
 *    journal record count not below the recorded one (INVENTORY_INCOMPLETE; R1, RG-REC-01);
 * 4. no unfinished restore and the engine still holds a wallet (RESTORE_REQUIRED);
 * 5. the engine names the inventory's wallet (ENGINE_WALLET_MISMATCH; R1, RG-REC-03);
 * 6. no journal or inventory intent in submitted/included/unknown or inconsistent state (UNRECONCILED_INTENTS);
 *    intents abandoned after submission do not block and are listed in `watchedIntents` (R1, W6-04);
 * 7. the engine decrypted continuously from at or below the scan plan start (R1, RG-REC-04) up to the last known
 *    activity (SCAN_INCOMPLETE), is not ahead of the head, and is within the lag and age bounds (SCAN_STALE).
 * Then the provider-neutral `assertRecoverySafeguards` runs over `RAILGUN_RECOVERY_REQUIREMENTS`. Error messages are
 * fixed text (R1, RG-PRIV-04). R2 (REG-2, REG-5): INVENTORY_INCOMPLETE and SCAN_INCOMPLETE carry a `detail`
 * (`RECOVERY_DETAILS`) naming the cause, so a caller can offer the step that clears it. Each input field is read once.
 *
 * Eligibility (PPOI) is NOT checked here: run settlement-provider `assertEligible` as well.
 * @throws SettlementError INVALID_INPUT / MAINNET_REFUSED / CHAIN_NOT_ALLOWED for malformed input; RailgunRecoveryError otherwise.
 */
export function assertRailgunSpendSafeguards(input: SpendSafeguardInput): SpendSafeguardResult {
  if (typeof input !== 'object' || input === null) return fail('INVALID_INPUT', 'spend safeguard input must be an object');
  // R2 one-read rule: every caller field is read exactly once, here.
  const {
    inventory: inv, chainId: chainIn, backupConfirmation, openJournal: journalList, local: localIn, headBlock, now, restorePhase, policy: policyIn,
    deploymentBlocks, journalRecordCount: count,
  } = input as Partial<Record<keyof SpendSafeguardInput, unknown>>;
  const chainId = assertChainAllowed(chainIn);
  if (!isBlock(headBlock) || !isTime(now)) return fail('INVALID_INPUT', 'head block or time is invalid');
  const local = checkLocalState(localIn);
  const policy = policyOf(policyIn === undefined ? DEFAULT_SPEND_SAFEGUARD_POLICY : policyIn);
  if (!Array.isArray(journalList)) fail('INVALID_INPUT', 'open journal must be an array');
  const openJournal = checkJournalView(journalList);
  if (restorePhase !== null && !RESTORE_PHASES.includes(restorePhase as RestorePhase)) fail('INVALID_INPUT', 'restore phase is invalid');
  if (!(count === undefined || isBlock(count))) fail('INVALID_INPUT', 'journal record count is invalid');
  if (!isVerifiedInventory(inv)) return recoveryFail('INVENTORY_UNVERIFIED', 'inventory was not decoded and verified');
  if (!confirmed(backupConfirmation, inv.walletFingerprint, now, policy.maxBackupAgeSeconds)) {
    recoveryFail('BACKUP_UNCONFIRMED', 'no verified seed phrase backup confirmation for this wallet');
  }

  const completeness = checkInventoryCompleteness(inv, {
    journal: openJournal, ...(deploymentBlocks === undefined ? {} : { deploymentBlocks: deploymentBlocks as Readonly<Record<number, number>> }),
    ...(count === undefined ? {} : { journalRecordCount: count }),
  });
  const plan = completeness.scanPlan.find((p) => p.chainId === chainId);
  if (plan === undefined) {
    const listed = inv.chains.some((c) => c.chainId === chainId);
    return recoveryFail('INVENTORY_INCOMPLETE', listed ? 'no scan start is known for this chain' : 'inventory does not cover this chain', listed ? 'scan-start-unknown' : 'chain-not-covered');
  }
  if (!completeness.complete) recoveryFail('INVENTORY_INCOMPLETE', 'inventory is incomplete', incompleteDetail(completeness));
  if (restorePhase !== null && restorePhase !== 'restored') recoveryFail('RESTORE_REQUIRED', 'restore has not finished');
  if (!local.walletLoaded) recoveryFail('RESTORE_REQUIRED', 'wallet is not in local engine storage');
  if (local.walletFingerprint !== inv.walletFingerprint) recoveryFail('ENGINE_WALLET_MISMATCH', 'local engine does not hold this wallet');

  const pending = openJournal.some((r) => intentClass(r) === 'may-be-on-chain') || inv.intents.some((i) => intentClass(i) === 'may-be-on-chain');
  if (pending) recoveryFail('UNRECONCILED_INTENTS', 'an intent may still be on chain');

  const activity = effectiveLastActivity(inv, chainId);
  if (local.scannedToBlock === null) return recoveryFail('SCAN_INCOMPLETE', 'no full scan recorded', 'scan-missing');
  if (typeof local.scannedFromBlock !== 'number' || local.scannedFromBlock > plan.startBlock) {
    recoveryFail('SCAN_INCOMPLETE', 'full scan does not start at or below the scan plan start', 'scan-start-above-plan');
  }
  if (activity !== null && local.scannedToBlock < activity) recoveryFail('SCAN_INCOMPLETE', 'last full scan is before known activity', 'scan-below-activity');
  if (local.scannedAt === null || local.scannedAt > now || now - local.scannedAt > policy.maxScanAgeSeconds) recoveryFail('SCAN_STALE', 'last full scan is too old');
  if (local.scannedToBlock > headBlock || headBlock - local.scannedToBlock > policy.maxScanLagBlocks) recoveryFail('SCAN_STALE', 'last full scan is behind the head or inconsistent with it');

  const v = 'verified' as const;
  const statuses: RecoveryInventory = Object.freeze({
    'wallet-seed-backup': v, 'recovery-inventory': v, 'intent-journal': v,
    'wallet-creation-blocks': plan.source === 'creation-block' ? v : 'missing',
    'engine-db-encryption-key': 'present-unverified',
    'utxo-merkletree': v, 'wallet-notes': v, 'nullifier-status': v,
    'txid-merkletree': 'present-unverified', 'poi-status': 'present-unverified',
  });
  const recovery = assertRecoverySafeguards(RAILGUN_RECOVERY_REQUIREMENTS, statuses);
  return Object.freeze({
    walletFingerprint: inv.walletFingerprint, chainId, scanPlan: plan, flags: Object.freeze(completeness.flags.filter((f) => f.chainId === chainId)), statuses, recovery,
    watchedIntents: completeness.watched, journalLossAcceptedAt: inv.journalLossAcceptedAt ?? null,
  });
}
