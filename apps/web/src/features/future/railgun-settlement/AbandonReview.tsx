import { useId, useState, type ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import type { AbandonReviewProps } from './types';

export interface AbandonReviewComponentProps {
  readonly review: AbandonReviewProps;
  /** Called once the user confirmed every item. The provider's `abandon` re-checks the chain; this never replaces it. */
  readonly onConfirm: () => void;
  readonly onCancel?: () => void;
}

function hintText(total: number, done: number): string {
  if (total === 0) return 'This cannot be confirmed here.';
  if (done === total) return 'All items confirmed.';
  const what = total === 1 ? 'the item' : total === 2 ? 'both items' : `all ${String(total)} items`;
  return `Confirm ${what} to continue (${String(done)} of ${String(total)} confirmed).`;
}

/**
 * Dormant review for stopping an attempt (R1, W6-04). Every residual warning is shown in full before the confirm
 * button, which stays disabled until each acknowledgement is ticked. When stopping is not allowed it says why and
 * offers no button (fail closed). Any change in the review clears the ticks and says so.
 */
export function AbandonReview({ review: r, onConfirm, onCancel }: AbandonReviewComponentProps): ReactNode {
  const headingId = useId();
  const ackBase = useId();
  const hintId = useId();
  const key = JSON.stringify([r.allowed, r.kind, r.title, r.summary, r.warnings, r.acknowledgements, r.confirmText]);
  const [prevKey, setPrevKey] = useState(key);
  const [acked, setAcked] = useState<Readonly<Record<string, boolean>>>({});
  const [resetNote, setResetNote] = useState('');
  if (prevKey !== key) {
    setPrevKey(key);
    setAcked({});
    setResetNote('The details changed, so your confirmations were cleared. Please review again.');
  }
  if (!r.allowed) {
    return (
      <section aria-labelledby={headingId} className="panel">
        <h3 id={headingId}>{r.title}</h3>
        <p>{r.blockedReason ?? r.summary}</p>
      </section>
    );
  }
  const total = r.acknowledgements.length;
  const done = r.acknowledgements.filter((x) => acked[x.id] === true).length;
  const ready = total > 0 && done === total;
  const hint = hintText(total, done);
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>{r.title}</h3>
      <p>{r.summary}</p>
      {r.warnings.length > 0 && (
        <Notice kind="warn" title="Before you stop waiting">
          <ul className="plain-list">{r.warnings.map((w, i) => <li key={String(i)}>{w}</li>)}</ul>
        </Notice>
      )}
      {total > 0 && (
        <fieldset>
          <legend>Confirm each item</legend>
          {r.acknowledgements.map((x) => {
            const id = `${ackBase}-${x.id}`;
            return (
              <label key={x.id} className="check" htmlFor={id}>
                <input
                  id={id}
                  type="checkbox"
                  checked={acked[x.id] === true}
                  onChange={(e) => {
                    const checked = e.currentTarget.checked;
                    setAcked((prev) => ({ ...prev, [x.id]: checked }));
                    setResetNote('');
                  }}
                />
                <span>{x.text}</span>
              </label>
            );
          })}
        </fieldset>
      )}
      <p className="status" aria-live="polite">{resetNote}</p>
      <p id={hintId} className="hint">{hint}</p>
      <div className="actions">
        {r.confirmText !== null && (
          <button type="button" className="btn btn-primary" disabled={!ready} aria-describedby={hintId} onClick={() => { if (ready) onConfirm(); }}>
            {r.confirmText}
          </button>
        )}
        {onCancel !== undefined && (
          <button type="button" className="btn" onClick={onCancel}>{r.kind === 'before-submission' ? 'Keep this attempt' : 'Keep waiting'}</button>
        )}
      </div>
    </section>
  );
}
