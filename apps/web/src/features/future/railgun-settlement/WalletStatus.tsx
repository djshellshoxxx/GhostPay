import { useId, type ReactNode } from 'react';
import { MoreDetails, StatusBadge } from './StatusBadge';
import type { BackupStatusProps, LocalStateProps } from './types';

/** Dormant status of the recovery phrase confirmation (FV-01). The button opens the re-entry step; it confirms nothing itself. */
export function BackupStatus({ backup: b, onConfirmBackup }: { readonly backup: BackupStatusProps; readonly onConfirmBackup?: () => void }): ReactNode {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>Recovery phrase backup <StatusBadge label={b.label} tone={b.tone} /></h3>
      <p>{b.explanation.summary}</p>
      <p className="hint">{b.blocksSpending ? 'Payments are blocked by this check.' : 'This check does not block payments. Other checks still apply.'}</p>
      {b.nextAction !== null && <p><strong>Next:</strong> {b.nextAction}</p>}
      <MoreDetails items={b.explanation.details} />
      {b.blocksSpending && onConfirmBackup !== undefined && (
        <div className="actions">
          <button type="button" className="btn" onClick={onConfirmBackup}>Confirm backup…</button>
        </div>
      )}
    </section>
  );
}

/** Dormant check of the wallet data on this device against the recovery record (RG-REC-04). It never allows a payment. */
export function LocalWalletState({ local: l }: { readonly local: LocalStateProps }): ReactNode {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>Wallet data on this device <StatusBadge label={l.label} tone={l.tone} /></h3>
      <p>{l.explanation.summary}</p>
      {l.nextAction !== null && <p><strong>Next:</strong> {l.nextAction}</p>}
      <MoreDetails items={l.explanation.details} />
    </section>
  );
}
