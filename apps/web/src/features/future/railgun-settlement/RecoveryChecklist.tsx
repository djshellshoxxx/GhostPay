import { useId, type ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import type { RecoveryChecklistProps } from './types';

/** Dormant recovery checklist. Read-only: it shows what is checked; spending stays blocked until all required are. */
export function RecoveryChecklist({ checklist: c }: { readonly checklist: RecoveryChecklistProps }): ReactNode {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>Recovery checklist</h3>
      {c.error !== null ? (
        <Notice kind="error" title="Checklist unavailable"><p>{c.summary}</p></Notice>
      ) : (
        <p>{c.summary}</p>
      )}
      {c.watchedText !== null && <Notice kind="info" title="Still watched"><p>{c.watchedText}</p></Notice>}
      {c.items.length > 0 && (
        <ul className="plain-list">
          {c.items.map((x) => (
            <li key={x.id}>
              <span aria-hidden="true">{x.done ? '✔ ' : '○ '}</span>
              <strong>{x.title}</strong>: {x.statusText}
              <br />
              <span className="hint">
                {x.kindText}. {x.mandatory ? 'Required' : 'Optional'}. {x.needsNetwork ? 'Needs a network connection to restore.' : 'Can be restored offline.'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
