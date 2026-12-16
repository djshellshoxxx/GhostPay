import type { MessageKey } from '../../i18n/catalog';
import { UserFacingError } from '../errors';
import type { AttemptKind, BlockReason } from './policy';

/**
 * The single place where a payment can be held until its payer-journal backup safeguards pass. Nothing is installed by
 * default, so every payment path behaves exactly as before; the build installs a check only when it enforces the gate.
 * Deliberately free of imports from the backup service so the wallet module can depend on it cheaply.
 */
export interface PaymentSafeguardRequest {
  readonly kind: AttemptKind;
  /** The caller already holds the journal lock (Web Locks are not reentrant), so the check must not take it again. */
  readonly lockHeld: boolean;
}
export type PaymentSafeguard = (request: PaymentSafeguardRequest) => Promise<unknown>;

let installed: PaymentSafeguard | undefined;

/** Installs the check and returns its uninstaller. A newer check replaces an older one; an older uninstaller then does nothing. */
export function installPaymentSafeguard(check: PaymentSafeguard): () => void {
  installed = check;
  return () => { if (installed === check) installed = undefined; };
}

const BLOCKED = {
  'backup-required': 'journalBackup.gate.backupRequired',
  'backup-stale': 'journalBackup.gate.backupStale',
  'backup-unverified': 'journalBackup.gate.backupUnverified',
  'journal-unavailable': 'journalBackup.error.unavailable',
  'journal-unreadable': 'journalBackup.error.unreadable',
} as const satisfies Record<BlockReason, MessageKey>;

const refusal = (key: MessageKey): UserFacingError => new UserFacingError({ key });

/** Runs the installed check. Resolves when the payment may go ahead; throws a `UserFacingError` otherwise. */
async function enforce(check: PaymentSafeguard, request: PaymentSafeguardRequest): Promise<void> {
  let decision: unknown;
  try { decision = await check(request); } catch { throw refusal('journalBackup.gate.failed'); }
  if (typeof decision !== 'object' || decision === null) throw refusal('journalBackup.gate.failed');
  const { allow, reason } = decision as { readonly allow?: unknown; readonly reason?: unknown };
  if (allow === true) return;
  throw refusal(typeof reason === 'string' && Object.hasOwn(BLOCKED, reason) ? BLOCKED[reason as BlockReason] : 'journalBackup.gate.failed');
}

/**
 * `undefined` when no check is installed, returned synchronously: callers rely on no extra tick before the wallet
 * prompt, so the default path must not even create a promise. Otherwise a promise that fails closed: only a decision
 * whose `allow` is exactly `true` passes, so a throwing, rejecting or malformed check can never let a payment through.
 */
export function checkPaymentSafeguards(request: PaymentSafeguardRequest): Promise<void> | undefined {
  const check = installed;
  return check === undefined ? undefined : enforce(check, request);
}
