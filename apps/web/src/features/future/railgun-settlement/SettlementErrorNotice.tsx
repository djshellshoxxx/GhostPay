import type { ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import type { SettlementErrorProps, Tone } from './types';

const KIND: Readonly<Record<Tone, 'info' | 'warn' | 'error' | 'ok'>> = { neutral: 'info', info: 'info', success: 'ok', warning: 'warn', danger: 'error' };

/** Dormant refusal notice (R1). Shows only the fixed title, summary and next action; never an error message. */
export function SettlementErrorNotice({ error: e }: { readonly error: SettlementErrorProps }): ReactNode {
  return (
    <Notice kind={KIND[e.tone] ?? 'error'} title={e.title}>
      <p>{e.summary}</p>
      <p><strong>Next:</strong> {e.nextAction}</p>
    </Notice>
  );
}
