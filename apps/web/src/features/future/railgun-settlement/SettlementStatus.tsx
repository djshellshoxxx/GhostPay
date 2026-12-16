import { useId, type ReactNode } from 'react';
import { MoreDetails, StatusBadge } from './StatusBadge';
import type { EligibilityProps, TransactionStatusProps } from './types';

/** Dormant eligibility badge with a plain explanation and whether spending is allowed. */
export function EligibilityStatus({ eligibility: e }: { readonly eligibility: EligibilityProps }): ReactNode {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>Eligibility <StatusBadge label={e.label} tone={e.tone} /></h3>
      <p>{e.explanation.summary}</p>
      <p className="hint">{e.canSpend ? 'Spending is allowed by this check.' : 'Spending is blocked by this check.'}</p>
      <MoreDetails items={e.explanation.details} />
    </section>
  );
}

/** Dormant transaction status with the one next action, announced politely when it changes. */
export function TransactionStatus({ status: s }: { readonly status: TransactionStatusProps }): ReactNode {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>Transaction <StatusBadge label={s.label} tone={s.tone} /></h3>
      <div aria-live="polite" aria-atomic="true">
        <p>{s.explanation.summary}</p>
        {s.nextAction !== null && <p><strong>Next:</strong> {s.nextAction}</p>}
      </div>
      <MoreDetails items={s.explanation.details} />
    </section>
  );
}
