import { useId, type ReactNode } from 'react';
import { Mono, Notice } from '../../../components/Common';
import { MoreDetails, StatusBadge } from './StatusBadge';
import type { UnreadableRecordsProps } from './types';

export interface UnreadableRecordsComponentProps {
  readonly records: UnreadableRecordsProps;
  /** Repairs one record: the provider's `reconcile` with the last recovery record. It sends nothing. */
  readonly onRepair?: (intentDigest: string) => void;
  /** Opens the abandon review of an attempt that was never sent; it cancels nothing itself. */
  readonly onCancelAttempt?: (intentDigest: string) => void;
  /** What stands below the button of a record: the answer of its repair, or the opened abandon review. */
  readonly below?: (record: UnreadableRecordsProps['records'][number]) => ReactNode;
}

/** List of payment records that do not open any more (REG-04, AB2-NEW-03), each with what can be done for it. */
export function UnreadableRecords({ records: r, onRepair, onCancelAttempt, below }: UnreadableRecordsComponentProps): ReactNode {
  const headingId = useId();
  const digestBase = useId();
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>Payment records</h3>
      {r.tone === 'danger' ? <Notice kind="error" title="Payment records not readable"><p>{r.summary}</p></Notice> : <p>{r.summary}</p>}
      {r.records.length > 0 && (
        <ul className="plain-list">
          {r.records.map((x, i) => {
            const digestId = `${digestBase}-${String(i)}`;
            return (
              <li key={`${x.intentDigest}-${String(i)}`}>
                <StatusBadge label={x.label} tone={x.tone} /> {x.explanation.summary}
                <br />
                <span id={digestId} className="hint"><Mono>{x.intentDigest}</Mono></span>
                {x.nextAction !== null && <p><strong>Next:</strong> {x.nextAction}</p>}
                <MoreDetails items={x.explanation.details} />
                {x.action === 'repair' && onRepair !== undefined && (
                  <button type="button" className="btn" aria-describedby={digestId} onClick={() => onRepair(x.intentDigest)}>Repair this record</button>
                )}
                {x.action === 'cancel' && onCancelAttempt !== undefined && (
                  <button type="button" className="btn" aria-describedby={digestId} onClick={() => onCancelAttempt(x.intentDigest)}>Cancel this attempt…</button>
                )}
                {below?.(x)}
              </li>
            );
          })}
        </ul>
      )}
      {r.afterRepair.length > 0 && (
        <>
          <h4>What a repair cannot bring back</h4>
          <ul className="plain-list">{r.afterRepair.map((t, i) => <li key={String(i)}>{t}</li>)}</ul>
        </>
      )}
    </section>
  );
}
