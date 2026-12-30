import { useId, type ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import { AcknowledgementForm } from './AcknowledgementForm';
import type { AbandonConsentProps, AbandonReviewProps } from './types';

export interface AbandonReviewComponentProps {
  readonly review: AbandonReviewProps;
  /**
   * Called with the flags for the provider's `abandon` once the user confirmed every item. The provider re-checks the
   * chain; this never replaces it.
   */
  readonly onConfirm: (consent: AbandonConsentProps) => void;
  readonly onCancel?: () => void;
}

/**
 * Dormant review for stopping an attempt (R1, W6-04). Every residual warning is shown in full before the confirm
 * button, which stays disabled until each acknowledgement is ticked. When stopping is not allowed it says why and
 * offers no button (fail closed). Any change in the review clears the ticks and says so. R2 (AB2-R3-05): the review
 * brings its own consent flags; without them nothing can be confirmed.
 */
export function AbandonReview({ review: r, onConfirm, onCancel }: AbandonReviewComponentProps): ReactNode {
  const headingId = useId();
  const { consent } = r;
  if (!r.allowed) {
    return (
      <section aria-labelledby={headingId} className="panel">
        <h3 id={headingId}>{r.title}</h3>
        <p>{r.blockedReason ?? r.summary}</p>
      </section>
    );
  }
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>{r.title}</h3>
      <p>{r.summary}</p>
      {r.warnings.length > 0 && (
        <Notice kind="warn" title="Before you stop waiting">
          <ul className="plain-list">{r.warnings.map((w, i) => <li key={String(i)}>{w}</li>)}</ul>
        </Notice>
      )}
      <AcknowledgementForm
        scope={JSON.stringify([r.kind, r.title, r.summary, r.warnings, r.acknowledgements, consent, r.confirmText])}
        items={r.acknowledgements}
        confirmText={consent === null ? null : r.confirmText}
        onConfirm={() => { if (consent !== null) onConfirm(consent); }}
        cancelText={r.kind === 'before-submission' ? 'Keep this attempt' : 'Keep waiting'}
        onCancel={onCancel}
      />
    </section>
  );
}
