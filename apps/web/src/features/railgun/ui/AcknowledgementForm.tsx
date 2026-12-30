import { useId, useState, type ReactNode } from 'react';

export interface AcknowledgementFormProps {
  /** Everything the user confirms. When it changes, every tick is cleared and the form says so. */
  readonly scope: string;
  readonly items: readonly { readonly id: string; readonly text: string }[];
  /** Null: there is nothing to confirm, so no confirm button is shown (fail closed). */
  readonly confirmText: string | null;
  readonly onConfirm: () => void;
  readonly cancelText: string;
  readonly onCancel?: (() => void) | undefined;
  /** What else the confirmation needs, for example a field. It stands between the ticks and the buttons. */
  readonly children?: ReactNode;
}

function hintText(total: number, done: number): string {
  if (total === 0) return 'This cannot be confirmed here.';
  if (done === total) return 'All items confirmed.';
  const what = total === 1 ? 'the item' : total === 2 ? 'both items' : `all ${String(total)} items`;
  return `Confirm ${what} to continue (${String(done)} of ${String(total)} confirmed).`;
}

/** One tick per acknowledgement. The confirm button stays disabled until each is ticked. */
export function AcknowledgementForm({ scope, items, confirmText, onConfirm, cancelText, onCancel, children }: AcknowledgementFormProps): ReactNode {
  const ackBase = useId();
  const hintId = useId();
  const [prevScope, setPrevScope] = useState(scope);
  const [acked, setAcked] = useState<Readonly<Record<string, boolean>>>({});
  const [resetNote, setResetNote] = useState('');
  if (prevScope !== scope) {
    setPrevScope(scope);
    setAcked({});
    setResetNote('The details changed, so your confirmations were cleared. Please review again.');
  }
  const total = items.length;
  const done = items.filter((x) => acked[x.id] === true).length;
  const ready = total > 0 && done === total;
  return (
    <>
      {total > 0 && (
        <fieldset>
          <legend>Confirm each item</legend>
          {items.map((x) => {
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
      {children}
      <p id={hintId} className="hint">{hintText(total, done)}</p>
      <div className="actions">
        {confirmText !== null && (
          <button type="button" className="btn btn-primary" disabled={!ready} aria-describedby={hintId} onClick={() => { if (ready) onConfirm(); }}>
            {confirmText}
          </button>
        )}
        {onCancel !== undefined && <button type="button" className="btn" onClick={onCancel}>{cancelText}</button>}
      </div>
    </>
  );
}
