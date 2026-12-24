import { SettlementError, type SettlementErrorCode } from '@ghostpay/settlement-provider';

/**
 * Recovery-specific failure reasons. Each maps to exactly one code of the closed `SettlementError` enum, so a caller
 * that only knows the provider-neutral codes still fails closed; recovery-aware callers can switch on `reason`.
 */
export const RECOVERY_REASON_CODES = Object.freeze({
  /** Inventory or session bytes are not the canonical v1 encoding (shape, field, layout, UTF-8). */
  INVENTORY_MALFORMED: 'INVALID_INPUT',
  /** SHA-256 integrity digest does not match the body (corruption, truncation, edit). */
  INVENTORY_INTEGRITY: 'INVALID_INPUT',
  /** Header names a version this code does not know. Never parsed best-effort. */
  INVENTORY_VERSION_UNSUPPORTED: 'INVALID_INPUT',
  /** Inventory lacks something recovery needs (scan start, journal coverage, reconcilable evidence). */
  INVENTORY_INCOMPLETE: 'RECOVERY_SAFEGUARD_UNMET',
  /** Inventory object did not come from {@link decodeInventory} in this process. */
  INVENTORY_UNVERIFIED: 'RECOVERY_SAFEGUARD_UNMET',
  /** Inventory is older than one a previous restore session already used. */
  INVENTORY_ROLLBACK: 'RECOVERY_SAFEGUARD_UNMET',
  /** No recorded seed-phrase backup confirmation for this wallet fingerprint. */
  BACKUP_UNCONFIRMED: 'RECOVERY_SAFEGUARD_UNMET',
  /** Re-derived wallet fingerprint differs from the inventory: wrong seed phrase, passphrase or index. */
  WRONG_CREDENTIALS: 'RECOVERY_SAFEGUARD_UNMET',
  /** Local engine state does not name the inventory's wallet (missing or different fingerprint; R1, RG-REC-03). */
  ENGINE_WALLET_MISMATCH: 'RECOVERY_SAFEGUARD_UNMET',
  /** The adapter could not re-derive the 0zk address. */
  DERIVATION_FAILED: 'RECOVERY_SAFEGUARD_UNMET',
  /** Local engine state is missing or a restore has not finished. */
  RESTORE_REQUIRED: 'RECOVERY_SAFEGUARD_UNMET',
  /** Another restore attempt holds the session lease. */
  RESTORE_IN_PROGRESS: 'JOURNAL_CONFLICT',
  /** The session changed underneath this attempt (lease expired and another attempt took over). */
  SESSION_CONFLICT: 'JOURNAL_CONFLICT',
  /** Session record is malformed, fails integrity, or belongs to another wallet. */
  SESSION_CORRUPT: 'INVALID_INPUT',
  /** Session store port failed. */
  SESSION_STORE_UNAVAILABLE: 'JOURNAL_UNAVAILABLE',
  /** Scan did not reach the required block or reported inconsistent progress. */
  SCAN_INCOMPLETE: 'RECOVERY_SAFEGUARD_UNMET',
  /** Scan threw; the last durable checkpoint is kept for resumption. */
  SCAN_INTERRUPTED: 'RECOVERY_SAFEGUARD_UNMET',
  /** Last full scan is older or further behind the head than the policy allows. */
  SCAN_STALE: 'RECOVERY_SAFEGUARD_UNMET',
  /** A chain read (head, receipt, nullifier) failed or returned malformed evidence. */
  CHAIN_READ_FAILED: 'RECOVERY_SAFEGUARD_UNMET',
  /** An intent may still be on chain (submitted, included or unknown state). */
  UNRECONCILED_INTENTS: 'RECONCILIATION_REQUIRED',
  /** WebCrypto SHA-256 is missing or misbehaves. */
  DIGEST_UNAVAILABLE: 'RUNTIME_UNSUPPORTED',
} as const satisfies Record<string, SettlementErrorCode>);

export type RecoveryReason = keyof typeof RECOVERY_REASON_CODES;

/**
 * R2 (REG-2, REG-5): finer cause of a refusal, as a fixed key next to its {@link RecoveryReason}, so a caller can show a
 * next step that can actually clear it. Each detail belongs to exactly one reason. The set is closed; an error carries
 * `detail: null` when no finer cause applies. Additive: callers that only switch on `reason` are unaffected.
 */
export const RECOVERY_DETAILS = Object.freeze({
  /** The inventory does not list the chain. Next: export an inventory that covers it. */
  'chain-not-covered': 'INVENTORY_INCOMPLETE',
  /** The inventory recorded a lost journal (`journalCoverage: 'lost'`, sticky). Next: restore, then `acceptJournalLoss`. */
  'journal-lost': 'INVENTORY_INCOMPLETE',
  /**
   * The live journal holds fewer records than the inventory recorded, or misses an inventory intent that is not final:
   * the journal was lost or replaced. Next: restore (the next inventory records the loss), then `acceptJournalLoss`.
   */
  'journal-behind': 'INVENTORY_INCOMPLETE',
  /** The live journal holds an intent that may be on chain which the inventory lacks: the inventory is stale. Next: re-export it. */
  'journal-ahead': 'INVENTORY_INCOMPLETE',
  /** No usable creation block and no known deployment block for the chain. */
  'scan-start-unknown': 'INVENTORY_INCOMPLETE',
  /** An inventory intent may be on chain but has no tx hash, nullifiers or note public key. */
  unreconcilable: 'INVENTORY_INCOMPLETE',
  /** The engine reports no finished scan. Next: run the scan. */
  'scan-missing': 'SCAN_INCOMPLETE',
  /**
   * The engine decrypted from above the scan plan start (for example a receive-only wallet with a creation block but no
   * recorded first activity: the plan starts at the deployment block). Rescanning from the same engine wallet cannot fix
   * it. Next: `restoreRailgunWallet`, which scans from the plan start (REG-5).
   */
  'scan-start-above-plan': 'SCAN_INCOMPLETE',
  /** The scan ends below the last known activity. Next: run the scan to the head. */
  'scan-below-activity': 'SCAN_INCOMPLETE',
  /**
   * `acceptJournalLoss`: an earlier intent has chain evidence that is not settled (included or reverted below the
   * finality depth, depth not read) or is contradictory. Next: wait for the depth, then restore again; or reconcile.
   */
  'unsettled-evidence': 'UNRECONCILED_INTENTS',
  /**
   * `acceptJournalLoss`: an earlier spend reverted at depth with its nullifiers unspent, so its public proof can still
   * be replayed. Next: tell the user, then accept with `acknowledgeReplayable: true`.
   */
  'replayable-unacknowledged': 'UNRECONCILED_INTENTS',
} as const satisfies Record<string, RecoveryReason>);

export type RecoveryDetail = keyof typeof RECOVERY_DETAILS;

/**
 * `SettlementError` subclass carrying a recovery {@link RecoveryReason}.
 *
 * @security Messages are fixed text (R1, RG-PRIV-04): never block numbers, chain ids, counts, seed words, passphrases,
 *   keys, addresses, amounts or upstream error text. Block numbers say when the user transacted; read them from the
 *   structured report or session instead.
 */
export class RailgunRecoveryError extends SettlementError {
  public readonly reason: RecoveryReason;
  /** R2: finer cause ({@link RECOVERY_DETAILS}); null when none applies or when it does not belong to `reason`. */
  public readonly detail: RecoveryDetail | null;

  public constructor(reason: RecoveryReason, message: string, detail?: RecoveryDetail) {
    super(RECOVERY_REASON_CODES[reason], message);
    this.name = 'RailgunRecoveryError';
    this.reason = reason;
    this.detail = detail !== undefined && Object.hasOwn(RECOVERY_DETAILS, detail) && RECOVERY_DETAILS[detail] === reason ? detail : null;
  }
}

/** Throws a {@link RailgunRecoveryError}, optionally with a finer {@link RecoveryDetail}. */
export function recoveryFail(reason: RecoveryReason, message: string, detail?: RecoveryDetail): never {
  throw new RailgunRecoveryError(reason, message, detail);
}

/** @returns Whether `e` is a {@link RailgunRecoveryError}, optionally with the given reason. */
export function isRecoveryError(e: unknown, reason?: RecoveryReason): e is RailgunRecoveryError {
  return e instanceof RailgunRecoveryError && (reason === undefined || e.reason === reason);
}
