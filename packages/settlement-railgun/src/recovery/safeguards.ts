import {
  SETTLEMENT_STATES, assertChainAllowed, assertRecoverySafeguards, fail, type RecoveryCheck, type RecoveryInventory, type SettlementState,
} from '@ghostpay/settlement-provider';
import { DIGEST_RE, isBlock, isTime } from './codec.js';
import { recoveryFail } from './errors.js';
import {
  checkInventoryCompleteness, effectiveLastActivity, isVerifiedInventory, type CompletenessFlag, type JournalView, type ScanPlanEntry,
  type VerifiedRailgunInventory,
} from './inventory.js';
import { RAILGUN_RECOVERY_REQUIREMENTS } from './requirements.js';
import { RESTORE_PHASES, checkLocalState, type LocalEngineState, type RestorePhase } from './state.js';

/**
 * Record that the user re-entered the seed phrase (and passphrase, if any) and the upstream SDK re-derived a 0zk address
 * whose fingerprint equals the inventory's. Clicking "I wrote it down" is not a confirmation.
 */
export interface MnemonicBackupConfirmation {
  readonly walletFingerprint: string;
  readonly method: 'seed-reentry-fingerprint-match';
  readonly confirmedAt: number;
}

export interface SpendSafeguardPolicy {
  /** Largest allowed `headBlock - scannedToBlock`. 1..100000. */
  readonly maxScanLagBlocks: number;
  /** Largest allowed `now - scannedAt` in seconds. 1..604800. */
  readonly maxScanAgeSeconds: number;
}

/** Defaults: 32 blocks (about 6.4 minutes at 12 s) and 10 minutes. Tighter values are allowed; looser need review. */
export const DEFAULT_SPEND_SAFEGUARD_POLICY: SpendSafeguardPolicy = Object.freeze({ maxScanLagBlocks: 32, maxScanAgeSeconds: 600 });

export interface SpendSafeguardInput {
  /** Must come from `decodeInventory` (integrity and version checked). */
  readonly inventory: VerifiedRailgunInventory;
  readonly chainId: number;
  readonly backupConfirmation: MnemonicBackupConfirmation | null | undefined;
  /** Unreleased journal records (`SettlementGuard.open()` → `record`). */
  readonly openJournal: readonly JournalView[];
  /** Current local engine state for `chainId`, read by the adapter just now. */
  readonly local: LocalEngineState;
  /** Chain head observed now by the adapter. */
  readonly headBlock: number;
  /** Unix seconds. */
  readonly now: number;
  /** Phase of the restore session for this wallet (`readRestorePhase`), or null when none exists. */
  readonly restorePhase: RestorePhase | null;
  readonly policy?: SpendSafeguardPolicy;
  readonly deploymentBlocks?: Readonly<Record<number, number>>;
}

export interface SpendSafeguardResult {
  readonly walletFingerprint: string;
  readonly chainId: number;
  readonly scanPlan: ScanPlanEntry;
  readonly flags: readonly CompletenessFlag[];
  /** Status per `RAILGUN_RECOVERY_REQUIREMENTS` id, as fed to settlement-provider `assertRecoverySafeguards`. */
  readonly statuses: RecoveryInventory;
  readonly recovery: RecoveryCheck;
}

const MAY_BE_ON_CHAIN: readonly SettlementState[] = ['submitted', 'included'];

function policyOf(v: unknown): SpendSafeguardPolicy {
  const p = v as Partial<SpendSafeguardPolicy> | null;
  if (typeof p !== 'object' || p === null || !isTime(p.maxScanLagBlocks) || p.maxScanLagBlocks > 100_000 || !isTime(p.maxScanAgeSeconds) || p.maxScanAgeSeconds > 604_800) {
    return fail('INVALID_INPUT', 'spend safeguard policy is out of range');
  }
  return p as SpendSafeguardPolicy;
}

function confirmed(c: unknown, fingerprint: string, now: number): boolean {
  const b = c as Partial<MnemonicBackupConfirmation> | null | undefined;
  return typeof b === 'object' && b !== null && b.method === 'seed-reentry-fingerprint-match' && typeof b.walletFingerprint === 'string' &&
    DIGEST_RE.test(b.walletFingerprint) && b.walletFingerprint === fingerprint && isTime(b.confirmedAt) && b.confirmedAt <= now;
}

/**
 * RAILGUN spend gate. Blocks unless ALL hold, checked in this order:
 * 1. inventory came from `decodeInventory` (INVENTORY_UNVERIFIED);
 * 2. seed-phrase backup confirmation recorded for this fingerprint, not in the future (BACKUP_UNCONFIRMED);
 * 3. inventory covers the chain and is complete against the open journal, journal not lost (INVENTORY_INCOMPLETE);
 * 4. no unfinished restore and the engine still holds the wallet (RESTORE_REQUIRED);
 * 5. no journal or inventory intent in submitted/included/unknown state (UNRECONCILED_INTENTS);
 * 6. the engine's last full scan reaches the last known activity (SCAN_INCOMPLETE), is not ahead of the head, and is
 *    within the lag and age bounds (SCAN_STALE).
 * Then the provider-neutral `assertRecoverySafeguards` runs over `RAILGUN_RECOVERY_REQUIREMENTS`.
 *
 * Eligibility (PPOI) is NOT checked here: run settlement-provider `assertEligible` as well.
 * @throws SettlementError INVALID_INPUT / MAINNET_REFUSED / CHAIN_NOT_ALLOWED for malformed input; RailgunRecoveryError otherwise.
 */
export function assertRailgunSpendSafeguards(input: SpendSafeguardInput): SpendSafeguardResult {
  if (typeof input !== 'object' || input === null) return fail('INVALID_INPUT', 'spend safeguard input must be an object');
  const chainId = assertChainAllowed(input.chainId);
  if (!isBlock(input.headBlock) || !isTime(input.now)) fail('INVALID_INPUT', 'head block or time is invalid');
  const local = checkLocalState(input.local);
  const policy = policyOf(input.policy === undefined ? DEFAULT_SPEND_SAFEGUARD_POLICY : input.policy);
  const journalList: unknown = input.openJournal;
  if (!Array.isArray(journalList)) fail('INVALID_INPUT', 'open journal must be an array');
  if (input.restorePhase !== null && !RESTORE_PHASES.includes(input.restorePhase)) fail('INVALID_INPUT', 'restore phase is invalid');
  const inv = input.inventory;
  if (!isVerifiedInventory(inv)) return recoveryFail('INVENTORY_UNVERIFIED', 'inventory was not decoded and verified');
  if (!confirmed(input.backupConfirmation, inv.walletFingerprint, input.now)) recoveryFail('BACKUP_UNCONFIRMED', 'seed phrase backup confirmation is not recorded for this wallet');

  const completeness = checkInventoryCompleteness(inv, { journal: input.openJournal, ...(input.deploymentBlocks === undefined ? {} : { deploymentBlocks: input.deploymentBlocks }) });
  const plan = completeness.scanPlan.find((p) => p.chainId === chainId);
  if (plan === undefined) return recoveryFail('INVENTORY_INCOMPLETE', `inventory does not cover chain ${String(chainId)}`);
  if (!completeness.complete) recoveryFail('INVENTORY_INCOMPLETE', 'inventory is incomplete');
  if (input.restorePhase !== null && input.restorePhase !== 'restored') recoveryFail('RESTORE_REQUIRED', `restore is ${input.restorePhase}`);
  if (!local.walletLoaded) recoveryFail('RESTORE_REQUIRED', 'wallet is not in local engine storage');

  const pendingJournal = input.openJournal.filter((r) => !SETTLEMENT_STATES.includes(r.state) || MAY_BE_ON_CHAIN.includes(r.state)).length;
  const pendingInventory = inv.intents.filter((i) => MAY_BE_ON_CHAIN.includes(i.state)).length;
  if (pendingJournal + pendingInventory > 0) recoveryFail('UNRECONCILED_INTENTS', `${String(pendingJournal + pendingInventory)} intent(s) may still be on chain`);

  const activity = effectiveLastActivity(inv, chainId);
  if (local.scannedToBlock === null) return recoveryFail('SCAN_INCOMPLETE', 'no full scan recorded');
  if (activity !== null && local.scannedToBlock < activity) recoveryFail('SCAN_INCOMPLETE', `last full scan ${String(local.scannedToBlock)} is before known activity ${String(activity)}`);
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
  });
}
