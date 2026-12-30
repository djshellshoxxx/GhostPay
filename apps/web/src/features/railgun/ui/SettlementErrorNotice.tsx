import type { ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import type { SettlementErrorProps, Tone } from './types';

const KIND: Readonly<Record<Tone, 'info' | 'warn' | 'error' | 'ok'>> = { neutral: 'info', info: 'info', success: 'ok', warning: 'warn', danger: 'error' };

/**
 * Refusal notice (R1). Shows only the fixed title, summary and next action; never an error message. It is announced in every
 * tone: `Notice` does that for an error only. It also takes the view of a refused payment request, which has the same texts.
 */
export function SettlementErrorNotice({ error: e }: { readonly error: Pick<SettlementErrorProps, 'title' | 'summary' | 'nextAction' | 'tone'> }): ReactNode {
  const kind = KIND[e.tone] ?? 'error';
  const notice = (
    <Notice kind={kind} title={e.title}>
      <p>{e.summary}</p>
      <p><strong>Next:</strong> {e.nextAction}</p>
    </Notice>
  );
  return kind === 'error' ? notice : <div role="alert">{notice}</div>;
}
