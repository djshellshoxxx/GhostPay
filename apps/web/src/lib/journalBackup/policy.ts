/**
 * Payment safeguard policy: a pure function from observed state to allow or block. It performs no I/O and holds no state,
 * so every combination can be tested. Callers must treat a thrown error, a missing input or an unknown value as a block.
 *
 * OWNER DECISIONS (see docs/qualification/tor/W2_EVIDENCE.md):
 *  - `allowAcknowledgement`: whether a user may proceed without a verified fresh backup after an explicit, informed,
 *    recorded acknowledgement. The default is true (never silent, expires, session scoped).
 *  - `requireFileConfirmation`: whether an in-memory verified export suffices (default) or the user must also have
 *    re-opened the saved file. A cancelled download is not observable by the page.
 *  - `gatedKinds`: which wallet request kinds are gated. Default: payments only.
 */

export type AttemptKind = 'payment' | 'approval' | 'registry' | 'transaction';
export type JournalStoreState = 'readable' | 'unreadable' | 'unavailable';
/** `none` includes the state after a restart, when nothing is known about earlier backups. */
export type BackupSafeguardState = 'verified-fresh' | 'verified-stale' | 'exported-unverified' | 'none';
export type AckState = 'valid' | 'expired' | 'absent' | 'unavailable';

export interface SafeguardPolicy {
  readonly gatedKinds: readonly AttemptKind[];
  readonly allowAcknowledgement: boolean;
  readonly requireFileConfirmation: boolean;
}

export const DEFAULT_POLICY: SafeguardPolicy = Object.freeze({
  gatedKinds: Object.freeze(['payment'] as const),
  allowAcknowledgement: true,
  requireFileConfirmation: false,
});

export interface SafeguardInput {
  readonly kind: AttemptKind;
  readonly store: JournalStoreState;
  readonly backup: BackupSafeguardState;
  /** How the verified backup was verified; only relevant when `backup` is `verified-fresh`. */
  readonly backupVia?: 'export' | 'file';
  readonly ack: AckState;
}

export type BlockReason = 'journal-unavailable' | 'journal-unreadable' | 'backup-required' | 'backup-stale' | 'backup-unverified';

export type SafeguardDecision =
  | { readonly allow: true; readonly via: 'not-gated' | 'verified-backup' | 'acknowledged' }
  | { readonly allow: false; readonly reason: BlockReason; readonly waivable: boolean };

/** An acknowledgement is consent only for a bounded time in the session that recorded it. */
export const ACK_TTL_MS = 15 * 60 * 1000;

export function acknowledgementState(record: { readonly at: number } | undefined, now: number): 'valid' | 'expired' | 'absent' {
  if (record === undefined) return 'absent';
  const age = now - record.at;
  return Number.isFinite(age) && age >= 0 && age < ACK_TTL_MS ? 'valid' : 'expired';
}

export function evaluateSafeguards(input: SafeguardInput, policy: SafeguardPolicy = DEFAULT_POLICY): SafeguardDecision {
  if (!policy.gatedKinds.includes(input.kind)) return { allow: true, via: 'not-gated' };
  // A journal that cannot be read or written can neither refuse a duplicate nor record this payment. Never waivable.
  if (input.store === 'unavailable') return { allow: false, reason: 'journal-unavailable', waivable: false };
  if (input.store === 'unreadable') return { allow: false, reason: 'journal-unreadable', waivable: false };
  const confirmed = !policy.requireFileConfirmation || input.backupVia === 'file';
  if (input.backup === 'verified-fresh' && confirmed) return { allow: true, via: 'verified-backup' };
  const reason: BlockReason = input.backup === 'verified-stale' ? 'backup-stale'
    : input.backup === 'exported-unverified' || input.backup === 'verified-fresh' ? 'backup-unverified' : 'backup-required';
  const waivable = policy.allowAcknowledgement && input.ack !== 'unavailable';
  if (waivable && input.ack === 'valid') return { allow: true, via: 'acknowledged' };
  return { allow: false, reason, waivable };
}
