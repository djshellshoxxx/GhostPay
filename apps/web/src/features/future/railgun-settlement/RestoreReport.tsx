import { useId, type ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import { MoreDetails, StatusBadge } from './StatusBadge';
import type { RestoreReportProps } from './types';

/**
 * Dormant restore report (R1, recovery). Read-only: it shows the phase, journal and completeness warnings and each
 * earlier payment. It never offers spending; only the recovery spend gate decides that.
 */
export function RestoreReport({ report: r }: { readonly report: RestoreReportProps }): ReactNode {
  const headingId = useId();
  const counts = [
    ...(r.watchedCount > 0 ? [`${String(r.watchedCount)} still watched`] : []),
    ...(r.unresolvedCount > 0 ? [`${String(r.unresolvedCount)} not resolved yet`] : []),
  ];
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>Restore <StatusBadge label={r.phaseLabel} tone={r.tone} /></h3>
      <p>{r.summary}</p>
      {r.journalWarning !== null && <Notice kind="warn" title="Payment record"><p>{r.journalWarning}</p></Notice>}
      {r.flags.length > 0 && (
        <>
          <h4>Scan start</h4>
          <ul className="plain-list">{r.flags.map((f, i) => <li key={String(i)}>{f}</li>)}</ul>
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
                <MoreDetails items={x.explanation.details} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
