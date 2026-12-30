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
 * R2 (REG-2, REG-5, FV-01): which condition of a shared {@link RecoveryReason} failed, so the caller can name the step
 * that clears it. The reasons and their codes are unchanged. See README "Error details" for the next step of each.
 */
export type RecoveryDetail =
  /** BACKUP_UNCONFIRMED: verified, but older than `maxBackupAgeSeconds`. */
  | 'backup-too-old'
  /** INVENTORY_INCOMPLETE: the inventory does not list the chain, or no scan start is known for a chain. */
  | 'chain-not-covered' | 'scan-start-unknown'
  /** INVENTORY_INCOMPLETE: the inventory records a lost journal, or the live journal is missing or holds fewer records. */
  | 'journal-lost' | 'journal-behind'
  /** INVENTORY_INCOMPLETE: the live journal does not hold an inventory intent that is not final. */
  | 'intents-missing-from-journal'
  /** INVENTORY_INCOMPLETE: the inventory does not hold a journal intent that may be on chain (stale inventory). */
  | 'intents-missing-from-inventory'
  /** INVENTORY_INCOMPLETE: an intent that may be on chain has nothing to look for. */
  | 'intent-unreconcilable'
  /** SCAN_INCOMPLETE: the engine did not decrypt from the scan plan start. Repeating the same scan never clears it. */
  | 'scan-starts-too-late'
  /** SCAN_INCOMPLETE: accepting a journal loss needs more blocks scanned after the restore that found it with this inventory. */
  | 'journal-loss-too-recent';

/**
 * `SettlementError` subclass carrying a recovery {@link RecoveryReason}.
 *
 * @security Messages are fixed text (R1, RG-PRIV-04): never block numbers, chain ids, counts, seed words, passphrases,
 *   keys, addresses, amounts or upstream error text. Block numbers say when the user transacted; read them from the
 *   structured report or session instead.
 */
export class RailgunRecoveryError extends SettlementError {
  public readonly reason: RecoveryReason;
  /** R2: the failed condition, or null when the reason has only one meaning at that point. */
  public readonly detail: RecoveryDetail | null;

  public constructor(reason: RecoveryReason, message: string, detail: RecoveryDetail | null = null) {
    super(RECOVERY_REASON_CODES[reason], message);
    this.name = 'RailgunRecoveryError';
    this.reason = reason;
    this.detail = detail;
  }
}

/** Throws a {@link RailgunRecoveryError}. */
export function recoveryFail(reason: RecoveryReason, message: string, detail: RecoveryDetail | null = null): never {
  throw new RailgunRecoveryError(reason, message, detail);
}

/** @returns Whether `e` is a {@link RailgunRecoveryError}, optionally with the given reason. */
export function isRecoveryError(e: unknown, reason?: RecoveryReason): e is RailgunRecoveryError {
  return e instanceof RailgunRecoveryError && (reason === undefined || e.reason === reason);
}
