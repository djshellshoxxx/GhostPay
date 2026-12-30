import { useId, type ReactNode } from 'react';
import { Mono, Notice } from '../../../components/Common';
import { MoreDetails, StatusBadge } from './StatusBadge';
import type { RestoreReportProps } from './types';

export interface RestoreReportComponentProps {
  readonly report: RestoreReportProps;
  /** Opens the review for giving up one payment that may already be made (UI-V2-10); it gives up nothing itself. */
  readonly onGiveUp?: (intentDigest: string) => void;
}

/**
 * Dormant restore report (R1, recovery). It shows the phase, journal and completeness warnings and each earlier payment
 * with its next step. It never offers spending; only the recovery spend gate decides that. The one action opens the
 * review of an entry that may already be paid.
 */
export function RestoreReport({ report: r, onGiveUp }: RestoreReportComponentProps): ReactNode {
  const headingId = useId();
  const digestBase = useId();
  const counts = [
    ...(r.watchedCount > 0 ? [`${String(r.watchedCount)} still watched`] : []),
    ...(r.unresolvedCount > 0 ? [`${String(r.unresolvedCount)} not resolved yet`] : []),
  ];
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>Restore <StatusBadge label={r.phaseLabel} tone={r.tone} /></h3>
      <p>{r.summary}</p>
      {r.journalWarning !== null && (
        <Notice kind="warn" title="Payment record">
          <p>{r.journalWarning}</p>
          {r.journalNextAction !== null && <p><strong>Next:</strong> {r.journalNextAction}</p>}
        </Notice>
      )}
      {r.missingText !== null && <Notice kind="warn" title="Recovery record not complete"><p>{r.missingText}</p></Notice>}
      {r.networks.length + r.flags.length > 0 && (
        <>
          <h4>Balance scan</h4>
          <ul className="plain-list">{[...r.networks, ...r.flags].map((f, i) => <li key={String(i)}>{f}</li>)}</ul>
        </>
      )}
      {counts.length > 0 && <p className="hint">{`${counts.join(', ')}.`}</p>}
      {r.items.length > 0 && (
        <>
          <h4>Earlier payments</h4>
          <ul className="plain-list">
            {r.items.map((x, i) => (
              <li key={`${x.intentDigest}-${String(i)}`}>
                <StatusBadge label={x.label} tone={x.tone} /> {x.explanation.summary}
                {x.nextAction !== null && <p><strong>Next:</strong> {x.nextAction}</p>}
                <MoreDetails items={x.explanation.details} />
                {x.acknowledgedExit !== null && onGiveUp !== undefined && (
                  <>
                    <p className="hint">Payment id: <span id={`${digestBase}-${String(i)}`}><Mono>{x.intentDigest}</Mono></span></p>
                    <button type="button" className="btn" aria-describedby={`${digestBase}-${String(i)}`} onClick={() => onGiveUp(x.intentDigest)}>Give up this payment…</button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
