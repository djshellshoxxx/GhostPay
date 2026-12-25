/**
 * Read-only mapping from existing source states onto the closed {@link ActivityStatus} codes.
 *
 * This is NOT a new state machine and NOT an approved lifecycle: it adds no transitions and no new facts. Five state
 * vocabularies exist today (TransactionPhase, AttemptResolution, evidenceStatus, ux-export LedgerStatus, and
 * WalletAttempt.status); this file maps three of those sources onto display codes, plus TransactionPhase for the
 * in-flight payment flow, and each row cites the source fact it rests on. `ux-export` is not imported (apps/web does
 * not depend on it).
 *
 * Each table is typed `Record<SourceUnion, ...>` against the real source type (type-only imports, erased at build), so
 * a state added upstream fails typecheck here until it is mapped on purpose. Rules, in order of precedence:
 *  1. `finalized` is produced only by {@link promoteFinalized} from an explicit verified-finality input. No current
 *     source state maps to it.
 *  2. `submitted` is only "the wallet returned a hash". It is never paid, confirmed or finalized.
 *  3. Unknown outcomes (`rpc-error`, `not-found`, `no-hash`, `broadcast-unknown`) are `unknown`: not failed, not unpaid.
 *  4. A source that says another party or a reorg changed the facts is `needs-reconciliation`.
 *  5. `reverted` (a canonical receipt with status 0) is `failed`.
 */
import type { AttemptResolution } from '../attemptStatus';
import type { WalletAttempt } from '../duplicateAttemptJournal';
import type { TransactionPhase } from '../transactionOutcome';
import type { ActivityStatus, AttemptResolutionTag, EvidenceStatus } from './types';

/** ReconciliationRecord.evidenceStatus (ux-vault portable). Incoming rows. */
export const EVIDENCE_STATUS_TO_ACTIVITY = {
  // Router-verified when scanned; the ledger itself says "historical observation, not current payment proof".
  'verified-at-scan': 'observed',
  // "Pending transfer evidence. The payment has yet to reach the required confirmations."
  'pending-at-scan': 'pending',
  // "Unverified observation. Scan again before relying on it." Its own code, so a status filter or a status-only list
  // never groups it with router-verified observations.
  'unverified-at-scan': 'unverified',
  // "Reorg invalidated earlier payment evidence. Verify again before relying on this invoice."
  'invalidated-after-reorg': 'needs-reconciliation',
} as const satisfies Readonly<Record<EvidenceStatus, ActivityStatus>>;

/** AttemptResolution.state (attemptStatus.ts): what the user's RPC says now about a recorded wallet attempt. */
export const RESOLUTION_STATE_TO_ACTIVITY = {
  // No hash was ever returned by the wallet; nothing is known about the request.
  'no-hash': 'unknown',
  // "`not-found` is not proof that nothing was broadcast."
  'not-found': 'unknown',
  // Transaction visible, account nonce not yet consumed.
  pending: 'pending',
  // Canonical receipt, status 1. Not finality: `confirmations` is a depth, not a verified-final flag.
  confirmed: 'confirmed',
  // Canonical receipt, status 0.
  reverted: 'failed',
  // The RPC returned a transaction that differs from the record (hash, from, to, chain, call digest or nonce).
  mismatch: 'needs-reconciliation',
  // A user-linked speed-up or cancel hash took the nonce; which transaction settled is for the user to confirm.
  replaced: 'needs-reconciliation',
  // The account nonce moved past this attempt without a known replacement.
  'nonce-consumed': 'needs-reconciliation',
  // Malformed, inconsistent or throwing RPC answer; nothing was learned.
  'rpc-error': 'unknown',
} as const satisfies Readonly<Record<AttemptResolution['state'], ActivityStatus>>;

/** WalletAttempt.status (duplicateAttemptJournal.ts) when no resolution is available. */
export const ATTEMPT_STATUS_TO_ACTIVITY = {
  // A wallet request was made and no hash came back.
  unknown: 'unknown',
  // The wallet returned a hash. Nothing has been observed on a chain.
  submitted: 'submitted',
} as const satisfies Readonly<Record<WalletAttempt['status'], ActivityStatus>>;

/**
 * TransactionPhase (transactionOutcome.ts), for a future source that reports an in-flight payment. `null`: the phase
 * precedes any broadcast (or is unsupported), so it is not an activity row at all.
 */
export const PHASE_TO_ACTIVITY = {
  prepared: null,
  'awaiting-authorization': null,
  signed: null,
  'broadcast-attempted': 'submitted',
  'broadcast-unknown': 'unknown',
  'pending-confirmation': 'pending',
  confirmed: 'confirmed',
  failed: 'failed',
  replaced: 'needs-reconciliation',
  reorganized: 'needs-reconciliation',
  unsupported: null,
  'verification-incomplete': 'unknown',
} as const satisfies Readonly<Record<TransactionPhase, ActivityStatus | null>>;

export interface StatusMappingRow {
  readonly source: 'reconciliation-evidence' | 'attempt-resolution' | 'wallet-attempt' | 'transaction-phase';
  readonly fact: string;
  readonly status: ActivityStatus | null;
  readonly why: string;
}

/** One documented row per table entry; README.md mirrors this table (checked by readme.test.ts). */
export const STATUS_MAPPING_ROWS: readonly StatusMappingRow[] = [
  { source: 'reconciliation-evidence', fact: 'verified-at-scan', status: EVIDENCE_STATUS_TO_ACTIVITY['verified-at-scan'], why: 'Router-verified when scanned; a historical observation, not current payment proof.' },
  { source: 'reconciliation-evidence', fact: 'pending-at-scan', status: EVIDENCE_STATUS_TO_ACTIVITY['pending-at-scan'], why: 'Transfer evidence has not yet reached the required confirmations.' },
  { source: 'reconciliation-evidence', fact: 'unverified-at-scan', status: EVIDENCE_STATUS_TO_ACTIVITY['unverified-at-scan'], why: 'Seen by a scan but not verified; the verification field carries the caveat.' },
  { source: 'reconciliation-evidence', fact: 'invalidated-after-reorg', status: EVIDENCE_STATUS_TO_ACTIVITY['invalidated-after-reorg'], why: 'A reorg replaced the block; the earlier evidence must be re-verified.' },
  { source: 'attempt-resolution', fact: 'no-hash', status: RESOLUTION_STATE_TO_ACTIVITY['no-hash'], why: 'The wallet never returned a hash; nothing is known about the request.' },
  { source: 'attempt-resolution', fact: 'not-found', status: RESOLUTION_STATE_TO_ACTIVITY['not-found'], why: 'Not found on the RPC is not proof that nothing was broadcast.' },
  { source: 'attempt-resolution', fact: 'pending', status: RESOLUTION_STATE_TO_ACTIVITY.pending, why: 'The transaction is visible and the account nonce is not yet consumed.' },
  { source: 'attempt-resolution', fact: 'confirmed', status: RESOLUTION_STATE_TO_ACTIVITY.confirmed, why: 'Canonical receipt with status 1; a depth is not verified finality.' },
  { source: 'attempt-resolution', fact: 'reverted', status: RESOLUTION_STATE_TO_ACTIVITY.reverted, why: 'Canonical receipt with status 0.' },
  { source: 'attempt-resolution', fact: 'mismatch', status: RESOLUTION_STATE_TO_ACTIVITY.mismatch, why: 'The RPC transaction differs from the recorded call.' },
  { source: 'attempt-resolution', fact: 'replaced', status: RESOLUTION_STATE_TO_ACTIVITY.replaced, why: 'A linked replacement took the nonce; the user must confirm which settled.' },
  { source: 'attempt-resolution', fact: 'nonce-consumed', status: RESOLUTION_STATE_TO_ACTIVITY['nonce-consumed'], why: 'The account nonce moved past this attempt without a known replacement.' },
  { source: 'attempt-resolution', fact: 'rpc-error', status: RESOLUTION_STATE_TO_ACTIVITY['rpc-error'], why: 'The RPC answer was unusable; nothing was learned.' },
  { source: 'wallet-attempt', fact: 'unknown', status: ATTEMPT_STATUS_TO_ACTIVITY.unknown, why: 'A wallet request was made and no hash came back.' },
  { source: 'wallet-attempt', fact: 'submitted', status: ATTEMPT_STATUS_TO_ACTIVITY.submitted, why: 'The wallet returned a hash; nothing has been observed on a chain.' },
  { source: 'transaction-phase', fact: 'prepared', status: PHASE_TO_ACTIVITY.prepared, why: 'Nothing sent; not an activity row.' },
  { source: 'transaction-phase', fact: 'awaiting-authorization', status: PHASE_TO_ACTIVITY['awaiting-authorization'], why: 'Nothing sent; not an activity row.' },
  { source: 'transaction-phase', fact: 'signed', status: PHASE_TO_ACTIVITY.signed, why: 'Signed but not broadcast; not an activity row.' },
  { source: 'transaction-phase', fact: 'broadcast-attempted', status: PHASE_TO_ACTIVITY['broadcast-attempted'], why: 'A broadcast was attempted; nothing observed yet.' },
  { source: 'transaction-phase', fact: 'broadcast-unknown', status: PHASE_TO_ACTIVITY['broadcast-unknown'], why: 'The broadcast outcome is unknown; not failed and not unpaid.' },
  { source: 'transaction-phase', fact: 'pending-confirmation', status: PHASE_TO_ACTIVITY['pending-confirmation'], why: 'Broadcast and awaiting confirmation.' },
  { source: 'transaction-phase', fact: 'confirmed', status: PHASE_TO_ACTIVITY.confirmed, why: 'Observed in a canonical block.' },
  { source: 'transaction-phase', fact: 'failed', status: PHASE_TO_ACTIVITY.failed, why: 'The transaction failed on chain.' },
  { source: 'transaction-phase', fact: 'replaced', status: PHASE_TO_ACTIVITY.replaced, why: 'Another transaction replaced this one.' },
  { source: 'transaction-phase', fact: 'reorganized', status: PHASE_TO_ACTIVITY.reorganized, why: 'A reorg changed the chain after observation.' },
  { source: 'transaction-phase', fact: 'unsupported', status: PHASE_TO_ACTIVITY.unsupported, why: 'The flow is unsupported; not an activity row.' },
  { source: 'transaction-phase', fact: 'verification-incomplete', status: PHASE_TO_ACTIVITY['verification-incomplete'], why: 'The reference could not be verified; nothing established.' },
];

function lookup<V>(table: Readonly<Record<string, V>>, key: unknown): V | undefined {
  // Own keys only: `__proto__`, `constructor` and other inherited names are not states.
  return typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** `undefined` for an evidenceStatus this file does not know (the caller rejects the record). */
export function statusFromEvidence(evidence: unknown): ActivityStatus | undefined {
  return lookup<ActivityStatus>(EVIDENCE_STATUS_TO_ACTIVITY, evidence);
}

/**
 * Maps a TransactionPhase. `null`: a known phase that is not an activity row. `undefined`: not a known phase.
 */
export function statusFromPhase(phase: unknown): ActivityStatus | null | undefined {
  return lookup<ActivityStatus | null>(PHASE_TO_ACTIVITY, phase);
}

export interface AttemptStatusResult {
  readonly status: ActivityStatus;
  readonly resolution: AttemptResolutionTag;
  readonly reorged: boolean;
}

/**
 * Status of a wallet attempt. `hasHash`: the record carries a hash (status `submitted`).
 *
 * `resolution` is untrusted: a missing one leaves the attempt-only status; a malformed one, or one that contradicts the
 * record (a hashless attempt cannot have been resolved; a hashed one cannot be `no-hash`), is not used and yields
 * `unknown` (a hashed attempt) or stays `unknown` (hashless). Nothing here ever yields failed or paid from a bad answer.
 */
export function statusFromAttempt(hasHash: boolean, resolution: unknown): AttemptStatusResult {
  const attempt = ATTEMPT_STATUS_TO_ACTIVITY[hasHash ? 'submitted' : 'unknown'];
  if (resolution === undefined) return { status: attempt, resolution: 'unresolved', reorged: false };
  let state: unknown;
  let reorged: unknown;
  try {
    if (typeof resolution === 'object' && resolution !== null) {
      // Own properties only, like every other untrusted read in this layer: a prototype-supplied `state` is not a state.
      if (Object.hasOwn(resolution, 'state')) state = (resolution as { state?: unknown }).state;
      if (Object.hasOwn(resolution, 'reorged')) reorged = (resolution as { reorged?: unknown }).reorged;
    }
  } catch {
    // A throwing getter leaves `state` unset: the resolution is then untrusted like any other malformed one.
  }
  const mapped = lookup<ActivityStatus>(RESOLUTION_STATE_TO_ACTIVITY, state);
  if (mapped === undefined) return { status: 'unknown', resolution: hasHash ? 'invalid' : 'ignored', reorged: false };
  const tag = state as AttemptResolutionTag;
  if (!hasHash) return { status: 'unknown', resolution: tag === 'no-hash' ? 'no-hash' : 'ignored', reorged: false };
  if (tag === 'no-hash') return { status: 'unknown', resolution: 'ignored', reorged: false };
  if (tag === 'not-found' || tag === 'pending') {
    if (typeof reorged !== 'boolean') return { status: 'unknown', resolution: 'invalid', reorged: false };
    // A receipt was seen in a block that is no longer canonical: the facts changed, so it needs a human decision.
    if (reorged) return { status: 'needs-reconciliation', resolution: tag, reorged: true };
  }
  return { status: mapped, resolution: tag, reorged: false };
}

/**
 * The only producer of `finalized`. `eligible` must come from an explicit verified-finality input for this exact
 * transaction (see map.ts `verifiedFinalTx`); no source record carries one today.
 */
export function promoteFinalized(status: ActivityStatus, eligible: boolean): ActivityStatus {
  return eligible && (status === 'confirmed' || status === 'observed') ? 'finalized' : status;
}
