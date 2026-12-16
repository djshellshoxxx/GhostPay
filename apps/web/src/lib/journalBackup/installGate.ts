import { isPaymentGateEnforced } from './enforcement';
import { installPaymentSafeguard } from './gateSeam';
import { ensureJournalBackupStarted, getJournalBackupService } from './index';
import type { JournalBackupService } from './service';

/**
 * Wires the backup service into the payment safeguard seam, but only when the build enforces the gate; otherwise
 * nothing is installed and payments are untouched. Returns the uninstaller.
 */
export function installPaymentBackupGate(options: { readonly env?: Readonly<Record<string, unknown>>; readonly service?: JournalBackupService } = {}): () => void {
  if (!(options.env === undefined ? isPaymentGateEnforced() : isPaymentGateEnforced(options.env))) return () => undefined;
  return installPaymentSafeguard(
    async (request) => {
      const service = options.service ?? getJournalBackupService();
      await ensureJournalBackupStarted(service);
      return service.evaluate(request.kind, { lockHeld: request.lockHeld });
    },
    // Asked again under the journal lock, right before the attempt is written: the early answer may be minutes old.
    (request) => (options.service ?? getJournalBackupService()).evaluateLocked(request.kind, request.storage),
  );
}
