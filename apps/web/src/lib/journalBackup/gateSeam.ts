import type { MessageKey } from '../../i18n/catalog';
import type { AttemptStorage } from '../duplicateAttemptJournal';
import { UserFacingError } from '../errors';
import type { AttemptKind, BlockReason } from './policy';

/**
 * The single place where a payment can be held until its payer-journal backup safeguards pass. Nothing is installed by
 * default, so every payment path behaves exactly as before; the build installs a check only when it enforces the gate.
 * Deliberately free of imports from the backup service so the wallet module can depend on it cheaply.
 *
 * The inputs of the installed check (the backup marker and the acknowledgement) are unauthenticated same-origin
 * state, see `marker.ts` (F-W2-04): this gate guards against honest mistakes, not against a hostile script on the origin.
 */
export interface PaymentSafeguardRequest {
  readonly kind: AttemptKind;
  /** The caller already holds the journal lock (Web Locks are not reentrant), so the check must not take it again. */
  readonly lockHeld: boolean;
}
export type PaymentSafeguard = (request: PaymentSafeguardRequest) => Promise<unknown>;

/**
 * The second look, taken inside the journal lock immediately before the attempt record is written (F-W2-01). The first
 * look runs before the approval prompt and can be minutes old by then: an acknowledgement can lapse and another tab can
 * change the journal. It is synchronous because the journal operation under the lock is one synchronous step, and it
 * reads the journal through the locked `storage` so it never asks for the lock again.
 */
export interface LockedPaymentSafeguardRequest {
  readonly kind: AttemptKind;
  readonly storage: AttemptStorage;
}
export type LockedPaymentSafeguard = (request: LockedPaymentSafeguardRequest) => unknown;

interface Installed {
  readonly check: PaymentSafeguard;
  readonly locked: LockedPaymentSafeguard | undefined;
}
let installed: Installed | undefined;

/**
 * Installs the checks and returns the uninstaller. A newer pair replaces an older one; an older uninstaller then does
 * nothing. A check installed without a locked check refuses every payment at the locked step: an answer that may be
 * minutes old is never enough on its own.
 */
export function installPaymentSafeguard(check: PaymentSafeguard, locked?: LockedPaymentSafeguard): () => void {
  const entry: Installed = { check, locked };
  installed = entry;
  return () => { if (installed === entry) installed = undefined; };
}

const BLOCKED = {
  'backup-required': 'journalBackup.gate.backupRequired',
  'backup-stale': 'journalBackup.gate.backupStale',
  'backup-unverified': 'journalBackup.gate.backupUnverified',
  'journal-unavailable': 'journalBackup.error.unavailable',
  'journal-unreadable': 'journalBackup.error.unreadable',
} as const satisfies Record<BlockReason, MessageKey>;

const refusal = (key: MessageKey): UserFacingError => new UserFacingError({ key });

/** Only a decision whose `allow` is exactly `true` passes; anything else throws the matching refusal. */
function requireAllow(decision: unknown): void {
  if (typeof decision !== 'object' || decision === null) throw refusal('journalBackup.gate.failed');
  const { allow, reason } = decision as { readonly allow?: unknown; readonly reason?: unknown };
  if (allow === true) return;
  throw refusal(typeof reason === 'string' && Object.hasOwn(BLOCKED, reason) ? BLOCKED[reason as BlockReason] : 'journalBackup.gate.failed');
}

/** Runs the installed check. Resolves when the payment may go ahead; throws a `UserFacingError` otherwise. */
async function enforce(check: PaymentSafeguard, request: PaymentSafeguardRequest): Promise<void> {
  let decision: unknown;
  try { decision = await check(request); } catch { throw refusal('journalBackup.gate.failed'); }
  requireAllow(decision);
}

/**
 * `undefined` when no check is installed, returned synchronously: callers rely on no extra tick before the wallet
 * prompt, so the default path must not even create a promise. Otherwise a promise that fails closed: only a decision
 * whose `allow` is exactly `true` passes, so a throwing, rejecting or malformed check can never let a payment through.
 */
export function checkPaymentSafeguards(request: PaymentSafeguardRequest): Promise<void> | undefined {
  const entry = installed;
  return entry === undefined ? undefined : enforce(entry.check, request);
}

/**
 * The locked re-check. Returns nothing when no check is installed (the default path is untouched) and throws a
 * `UserFacingError` unless the installed locked check answers an explicit allow. A throwing check, a missing locked
 * check and an answer that is a promise (it cannot be awaited inside the lock) all refuse.
 */
export function checkPaymentSafeguardsLocked(request: LockedPaymentSafeguardRequest): void {
  const entry = installed;
  if (entry === undefined) return;
  let decision: unknown;
  try {
    if (entry.locked === undefined) throw new Error('no locked safeguard');
    decision = entry.locked(request);
  } catch { throw refusal('journalBackup.gate.failed'); }
  requireAllow(decision);
}
