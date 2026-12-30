import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import { AcknowledgementForm } from './AcknowledgementForm';
import { ReviewedPayment } from './ReviewedPayment';
import type { AbandonConsentProps, AbandonReviewProps } from './types';

export interface AbandonReviewComponentProps<Consent = AbandonConsentProps> {
  readonly review: AbandonReviewProps<Consent>;
  /**
   * Called with the consent of the review (flags for the provider's `abandon`, or the list for the restore, UI-V2-10)
   * once the user confirmed every item. The provider and the restore re-check the chain; this never replaces it.
   */
  readonly onConfirm: (consent: Consent) => void;
  readonly onCancel?: () => void;
  /** A field that the confirmation needs, or the answer of the last try, shown above the buttons. */
  readonly children?: ReactNode;
  /** For a review that opens inside a panel: its heading takes the focus. A new `key` for each opening does it again. */
  readonly takesFocus?: boolean;
}

/**
 * Review for stopping an attempt (R1, W6-04). Every residual warning is shown in full before the confirm
 * button, which stays disabled until each acknowledgement is ticked. When stopping is not allowed it says why and
 * offers no button (fail closed). Any change in the review clears the ticks and says so. R2 (AB2-R3-05): the review
 * brings its own consent flags; without them nothing can be confirmed. UI-V2-07: it shows the payment it is about, and a
 * tick counts for that payment only; without a readable payment nothing can be confirmed.
 */
export function AbandonReview<Consent = AbandonConsentProps>({ review: r, onConfirm, onCancel, children, takesFocus = false }: AbandonReviewComponentProps<Consent>): ReactNode {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (takesFocus) heading.current?.focus(); }, [takesFocus]);
  const title = <h3 id={headingId} ref={heading} tabIndex={takesFocus ? -1 : undefined}>{r.title}</h3>;
  const { consent } = r;
  if (!r.allowed) {
    return (
      <section aria-labelledby={headingId} className="panel">
        {title}
        {r.payment !== null && <ReviewedPayment payment={r.payment} />}
        <p>{r.blockedReason ?? r.summary}</p>
      </section>
    );
  }
  return (
    <section aria-labelledby={headingId} className="panel">
      {title}
      {r.payment !== null && <ReviewedPayment payment={r.payment} />}
      <p>{r.summary}</p>
      {r.warnings.length > 0 && (
        <Notice kind="warn" title="Before you stop waiting">
          <ul className="plain-list">{r.warnings.map((w, i) => <li key={String(i)}>{w}</li>)}</ul>
        </Notice>
      )}
      <AcknowledgementForm
        scope={JSON.stringify([r.payment, r.kind, r.title, r.summary, r.warnings, r.acknowledgements, consent, r.confirmText])}
        items={r.acknowledgements}
        confirmText={consent === null || r.payment === null ? null : r.confirmText}
        onConfirm={() => { if (consent !== null && r.payment !== null) onConfirm(consent); }}
        cancelText={r.kind === 'before-submission' ? 'Keep this attempt' : 'Keep waiting'}
        onCancel={onCancel}
      >
        {children}
      </AcknowledgementForm>
    </section>
  );
}
