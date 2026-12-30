import { useId, type ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import { AcknowledgementForm } from './AcknowledgementForm';
import type { JournalLossReviewProps } from './types';

export interface JournalLossReviewComponentProps {
  readonly review: JournalLossReviewProps;
  /** Called with the flag for the restore once the user confirmed every item. The restore checks the wait itself. */
  readonly onAccept: (consent: NonNullable<JournalLossReviewProps['consent']>) => void;
  readonly onCancel?: () => void;
  /** A field that the confirmation needs, shown above the buttons. */
  readonly children?: ReactNode;
}

/**
 * Review for accepting a lost payment record (REG-2). Shows what the loss means and how the wait works, both in
 * full. When the loss cannot be accepted now, it says why and offers no button. The review names the recovery record it is
 * about; for another record or wallet every tick is cleared (UI-V2-04, UI-V2-07).
 */
export function JournalLossReview({ review: r, onAccept, onCancel, children }: JournalLossReviewComponentProps): ReactNode {
  const headingId = useId();
  const { consent } = r;
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>{r.title}</h3>
      {r.subject !== null && <p><strong>{r.subject.text}.</strong></p>}
      <p>{r.allowed ? r.summary : r.blockedReason ?? r.summary}</p>
      {r.warnings.length > 0 && (
        <Notice kind="warn" title="Before you accept">
          <ul className="plain-list">{r.warnings.map((w, i) => <li key={String(i)}>{w}</li>)}</ul>
        </Notice>
      )}
      {r.waitingRules.length > 0 && (
        <>
          <h4>How the wait works</h4>
          <ul className="plain-list">{r.waitingRules.map((w, i) => <li key={String(i)}>{w}</li>)}</ul>
        </>
      )}
      {r.allowed && (
        <AcknowledgementForm
          scope={JSON.stringify([r.subject, r.kind, r.title, r.summary, r.warnings, r.waitingRules, r.acknowledgements, consent, r.confirmText])}
          items={r.acknowledgements}
          confirmText={consent === null || r.subject === null ? null : r.confirmText}
          onConfirm={() => { if (consent !== null && r.subject !== null) onAccept(consent); }}
          cancelText="Not now"
          onCancel={onCancel}
        >
          {children}
        </AcknowledgementForm>
      )}
    </section>
  );
}
