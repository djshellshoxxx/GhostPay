import { useId, type ReactNode } from 'react';
import { MoreDetails, StatusBadge } from './StatusBadge';
import type { ProviderEntryProps } from './types';

export interface ProviderSelectorProps {
  readonly entries: readonly ProviderEntryProps[];
  /** Id of the chosen provider, or null. A value that is not selectable is shown as not chosen. */
  readonly value: string | null;
  readonly onChange: (id: string) => void;
  readonly legend?: string;
}

/**
 * Dormant provider picker (radio group). Entries that cannot be chosen stay visible, disabled, with their badge and
 * the reason in plain text, so the user can see why. Not imported by App, AppLean or any view.
 */
export function ProviderSelector({ entries, value, onChange, legend = 'Settlement provider' }: ProviderSelectorProps): ReactNode {
  const name = useId();
  const chosen = entries.some((e) => e.selectable && e.id === value) ? value : null;
  return (
    <fieldset className="panel">
      <legend>{legend}</legend>
      {entries.length === 0 && <p className="hint">No settlement providers are available in this build.</p>}
      {entries.map((e) => {
        const inputId = `${name}-${e.id}`;
        const whyId = `${inputId}-why`;
        return (
          <div key={e.id} className="rg-option">
            <label className="check" htmlFor={inputId}>
              <input
                id={inputId}
                type="radio"
                name={name}
                value={e.id}
                checked={chosen === e.id}
                disabled={!e.selectable}
                aria-describedby={whyId}
                onChange={() => onChange(e.id)}
              />
              <span>
                <strong>{e.name}</strong> <StatusBadge label={e.badgeText} tone={e.tone} />
                <br />
                <span className="hint">{e.maturityText}</span>
              </span>
            </label>
            <p id={whyId} className="hint">{e.why.summary}</p>
            <MoreDetails items={e.why.details} label={`Why: ${e.name}`} />
          </div>
        );
      })}
    </fieldset>
  );
}
