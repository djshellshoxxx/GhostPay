import { useId, type ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import type { ProgressProps, StepState } from './types';
import './railgun-settlement.css';

const STATE_TEXT: Readonly<Record<StepState, string>> = { done: 'done', current: 'in progress', pending: 'not started', failed: 'failed' };
const STATE_MARK: Readonly<Record<StepState, string>> = { done: '✔', current: '▶', pending: '○', failed: '✖' };

/** Clamp to an integer 0..100 so a bad prop can never render an indeterminate or overflowing bar. */
const pct = (n: number): number => (Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : 0);

export interface SettlementProgressPanelProps {
  /** Heading of the panel. Leave it out when `labelledBy` names a heading that is already there. */
  readonly title?: string;
  readonly labelledBy?: string;
  readonly progress: ProgressProps;
}

/**
 * Determinate progress panel for proof generation or chain sync. The stage label is announced politely
 * (once per change); the numeric value is on the progress bar for assistive technology to read on demand.
 */
export function SettlementProgressPanel({ title, labelledBy, progress: p }: SettlementProgressPanelProps): ReactNode {
  const own = useId();
  const headingId = labelledBy ?? own;
  const value = pct(p.percent);
  const Box = title === undefined ? 'div' : 'section';
  return (
    <Box aria-labelledby={title === undefined ? undefined : headingId} className={title === undefined ? 'rg-progress' : 'panel rg-progress'}>
      {title !== undefined && <h3 id={own}>{title}</h3>}
      <progress max={100} value={value} aria-labelledby={headingId} aria-valuetext={p.valueText} />
      <p className="status" aria-live="polite" aria-atomic="true">
        {p.label}{p.estimated ? ' (estimated)' : ''}
      </p>
      {p.steps.length > 0 && (
        <ol className="rg-steps">
          {p.steps.map((s) => (
            <li key={s.id} data-state={s.state} aria-current={s.state === 'current' ? 'step' : undefined}>
              <span aria-hidden="true">{STATE_MARK[s.state]} </span>
              {s.label}
              <span className="sr-only">: {STATE_TEXT[s.state]}</span>
            </li>
          ))}
        </ol>
      )}
      {p.failed ? <Notice kind="error" title="Stopped"><p>{p.detail}</p></Notice> : <p className="hint">{p.detail}</p>}
    </Box>
  );
}
