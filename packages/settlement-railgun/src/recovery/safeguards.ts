import { assertChainAllowed, assertRecoverySafeguards, fail, type RecoveryCheck, type RecoveryInventory } from '@ghostpay/settlement-provider';
import { isVerifiedBackupConfirmation, type MnemonicBackupConfirmation } from './backup.js';
import { isBlock, isTime } from './codec.js';
import { recoveryFail, type RecoveryDetail } from './errors.js';
import {
  checkInventoryCompleteness, checkJournalView, effectiveLastActivity, intentClass, isVerifiedInventory, type CompletenessFlag, type CompletenessReport,
  type JournalView, type ScanPlanEntry, type VerifiedRailgunInventory,
} from './inventory.js';
import { RAILGUN_RECOVERY_REQUIREMENTS } from './requirements.js';
import { RESTORE_PHASES, checkLocalState, type LocalEngineState, type RestorePhase } from './state.js';

export type { MnemonicBackupConfirmation } from './backup.js';

export interface SpendSafeguardPolicy {
  /** Largest allowed `headBlock - scannedToBlock`. 1..100000. */
  readonly maxScanLagBlocks: number;
  /** Largest allowed `now - scannedAt` in seconds. 1..604800. */
  readonly maxScanAgeSeconds: number;
  /**
   * Largest allowed `now - confirmedAt` of the backup confirmation, in seconds, 1..315360000. Omitted (R2, FV-01):
   * {@link DEFAULT_MAX_BACKUP_AGE_SECONDS}. There is always a limit, because a stored confirmation is only as
   * trustworthy as the store it came from.
   */
  readonly maxBackupAgeSeconds?: number;
  /**
   * R2 (REG-2). Owner decision OD-18, default false: spend stays blocked for good once a journal was lost. True lets the
   * gate pass an inventory whose loss the user accepted (`RestoreArgs.journalLossAcknowledged`). Every other check
   * still applies, including a full scan from the deployment block. A copy of a payment only the lost journal knew can
   * still land, so the same payment made again can be paid twice; the caller must have told the user.
   */
  readonly allowAcceptedJournalLoss?: boolean;
}

/** R2 (FV-01, REG-3, RG-REC-03): 90 days. After that the user re-enters the seed phrase once. */
export const DEFAULT_MAX_BACKUP_AGE_SECONDS = 7_776_000;

/**
 * Defaults: 32 blocks (about 6.4 minutes at 12 s), 10 minutes, and a backup confirmation at most 90 days old. Tighter
 * values are allowed; looser need review.
 */
export const DEFAULT_SPEND_SAFEGUARD_POLICY: SpendSafeguardPolicy = Object.freeze({
  maxScanLagBlocks: 32, maxScanAgeSeconds: 600, maxBackupAgeSeconds: DEFAULT_MAX_BACKUP_AGE_SECONDS, allowAcceptedJournalLoss: false,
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
   * R2 (REG-2): the gate passed on an accepted journal loss (`allowAcceptedJournalLoss`). Before each payment, tell the
   * user that an earlier copy of the same payment may still land and that paying again can pay twice.
   */
  readonly journalLossAccepted?: boolean;
}

function policyOf(v: unknown): Required<SpendSafeguardPolicy> {
  if (typeof v !== 'object' || v === null) return fail('INVALID_INPUT', 'spend safeguard policy is out of range');
  const { maxScanLagBlocks, maxScanAgeSeconds, maxBackupAgeSeconds = DEFAULT_MAX_BACKUP_AGE_SECONDS, allowAcceptedJournalLoss = false } = v as Partial<SpendSafeguardPolicy>;
  if (!isTime(maxScanLagBlocks) || maxScanLagBlocks > 100_000 || !isTime(maxScanAgeSeconds) || maxScanAgeSeconds > 604_800 ||
    !isTime(maxBackupAgeSeconds) || maxBackupAgeSeconds > 315_360_000 || typeof allowAcceptedJournalLoss !== 'boolean') {
    return fail('INVALID_INPUT', 'spend safeguard policy is out of range');
  }
  return { maxScanLagBlocks, maxScanAgeSeconds, maxBackupAgeSeconds, allowAcceptedJournalLoss };
}

/** First failed completeness condition, most basic first (R2, REG-2). */
function incompleteDetail(c: CompletenessReport): RecoveryDetail {
  if (c.journalLost) return 'journal-lost';
  if (c.journalBehind) return 'journal-behind';
  if (c.unknownToJournal.length > 0) return 'intents-missing-from-journal';
  if (c.missingIntents.length > 0) return 'intents-missing-from-inventory';
  return c.unreconcilable.length > 0 ? 'intent-unreconcilable' : 'scan-start-unknown';
}

/**
 * RAILGUN spend gate. Blocks unless ALL hold, checked in this order:
 * 1. inventory came from `decodeInventory` (INVENTORY_UNVERIFIED);
 * 2. verified seed-phrase backup confirmation for this fingerprint, not in the future, within the maximum age
 *    (BACKUP_UNCONFIRMED; R1, RG-REC-03; R2: 90 days unless the policy says otherwise);
 * 3. inventory covers the chain and is complete against the open journal in both directions, journal not lost, live
 *    journal record count not below the recorded one (INVENTORY_INCOMPLETE; R1, RG-REC-01). A lost journal passes only
 *    when the user accepted the loss and the policy allows that (R2, REG-2; default no);
 * 4. no unfinished restore and the engine still holds a wallet (RESTORE_REQUIRED);
 * 5. the engine names the inventory's wallet (ENGINE_WALLET_MISMATCH; R1, RG-REC-03);
 * 6. no journal or inventory intent in submitted/included/unknown or inconsistent state (UNRECONCILED_INTENTS);
 *    intents abandoned after submission do not block and are listed in `watchedIntents` (R1, W6-04);
 * 7. the engine decrypted continuously from at or below the scan plan start (R1, RG-REC-04) up to the last known
 *    activity (SCAN_INCOMPLETE), is not ahead of the head, and is within the lag and age bounds (SCAN_STALE).
 * Then the provider-neutral `assertRecoverySafeguards` runs over `RAILGUN_RECOVERY_REQUIREMENTS`. Error messages are
 * fixed text (R1, RG-PRIV-04); `detail` names the failed condition where a reason covers several (R2, REG-2, REG-5).
 *
 * Eligibility (PPOI) is NOT checked here: run settlement-provider `assertEligible` as well.
 * @throws SettlementError INVALID_INPUT / MAINNET_REFUSED / CHAIN_NOT_ALLOWED for malformed input; RailgunRecoveryError otherwise.
 */
export function assertRailgunSpendSafeguards(input: SpendSafeguardInput): SpendSafeguardResult {
  if (typeof input !== 'object' || input === null) return fail('INVALID_INPUT', 'spend safeguard input must be an object');
  // One read of the caller's object: a field cannot change between its check and its use.
  return assertSafeguards({ ...input });
}

function assertSafeguards(input: SpendSafeguardInput): SpendSafeguardResult {
  const chainId = assertChainAllowed(input.chainId);
  if (!isBlock(input.headBlock) || !isTime(input.now)) fail('INVALID_INPUT', 'head block or time is invalid');
  const local = checkLocalState(input.local);
  const policy = policyOf(input.policy === undefined ? DEFAULT_SPEND_SAFEGUARD_POLICY : input.policy);
  const journalList: unknown = input.openJournal;
  if (!Array.isArray(journalList)) fail('INVALID_INPUT', 'open journal must be an array');
  const openJournal = checkJournalView(journalList);
  if (input.restorePhase !== null && !RESTORE_PHASES.includes(input.restorePhase)) fail('INVALID_INPUT', 'restore phase is invalid');
  const count = input.journalRecordCount;
  if (!(count === undefined || isBlock(count))) fail('INVALID_INPUT', 'journal record count is invalid');
  const inv = input.inventory;
  if (!isVerifiedInventory(inv)) return recoveryFail('INVENTORY_UNVERIFIED', 'inventory was not decoded and verified');
  const backup: unknown = input.backupConfirmation;
  if (!isVerifiedBackupConfirmation(backup) || backup.walletFingerprint !== inv.walletFingerprint || backup.confirmedAt > input.now) {
    return recoveryFail('BACKUP_UNCONFIRMED', 'no verified seed phrase backup confirmation for this wallet');
  }
  if (input.now - backup.confirmedAt > policy.maxBackupAgeSeconds) recoveryFail('BACKUP_UNCONFIRMED', 'the seed phrase backup confirmation is too old', 'backup-too-old');

  const completeness = checkInventoryCompleteness(inv, {
    journal: openJournal, allowAcceptedJournalLoss: policy.allowAcceptedJournalLoss, ...(input.deploymentBlocks === undefined ? {} : { deploymentBlocks: input.deploymentBlocks }), ...(count === undefined ? {} : { journalRecordCount: count }),
  });
  const plan = completeness.scanPlan.find((p) => p.chainId === chainId);
  if (plan === undefined) {
    return recoveryFail('INVENTORY_INCOMPLETE', 'inventory does not cover this chain', inv.chains.some((c) => c.chainId === chainId) ? 'scan-start-unknown' : 'chain-not-covered');
  }
  if (!completeness.complete) recoveryFail('INVENTORY_INCOMPLETE', 'inventory is incomplete', incompleteDetail(completeness));
  if (input.restorePhase !== null && input.restorePhase !== 'restored') recoveryFail('RESTORE_REQUIRED', 'restore has not finished');
  if (!local.walletLoaded) recoveryFail('RESTORE_REQUIRED', 'wallet is not in local engine storage');
  if (local.walletFingerprint !== inv.walletFingerprint) recoveryFail('ENGINE_WALLET_MISMATCH', 'local engine does not hold this wallet');

  const pending = openJournal.some((r) => intentClass(r) === 'may-be-on-chain') || inv.intents.some((i) => intentClass(i) === 'may-be-on-chain');
  if (pending) recoveryFail('UNRECONCILED_INTENTS', 'an intent may still be on chain');

  const activity = effectiveLastActivity(inv, chainId);
  if (local.scannedToBlock === null) return recoveryFail('SCAN_INCOMPLETE', 'no full scan recorded');
  if (typeof local.scannedFromBlock !== 'number' || local.scannedFromBlock > plan.startBlock) {
    recoveryFail('SCAN_INCOMPLETE', 'full scan does not start at or below the scan plan start', 'scan-starts-too-late');
  }
  if (activity !== null && local.scannedToBlock < activity) recoveryFail('SCAN_INCOMPLETE', 'last full scan is before known activity');
  if (local.scannedAt === null || local.scannedAt > input.now || input.now - local.scannedAt > policy.maxScanAgeSeconds) recoveryFail('SCAN_STALE', 'last full scan is too old');
  if (local.scannedToBlock > input.headBlock || input.headBlock - local.scannedToBlock > policy.maxScanLagBlocks) recoveryFail('SCAN_STALE', 'last full scan is behind the head or inconsistent with it');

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
    watchedIntents: completeness.watched, journalLossAccepted: (inv.journalLossAcceptance ?? null) !== null,
  });
}
