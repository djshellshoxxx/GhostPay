import type { ReactNode } from 'react';
import type { Tone } from './types';
import './railgun-settlement.css';

/** Text badge. The text is the signal; `data-tone` only adds colour. */
export function StatusBadge({ label, tone }: { readonly label: ReactNode; readonly tone: Tone }): ReactNode {
  return <span className="rg-badge" data-tone={tone}>{label}</span>;
}

/** Progressive disclosure: a native, keyboard-operable "More details" toggle. Renders nothing for an empty list. */
export function MoreDetails({ items, label = 'More details' }: { readonly items: readonly string[]; readonly label?: string }): ReactNode {
  if (items.length === 0) return null;
  return (
    <details>
      <summary>{label}</summary>
      <ul className="plain-list">
        {items.map((d, i) => <li key={String(i)}>{d}</li>)}
      </ul>
    </details>
  );
}
