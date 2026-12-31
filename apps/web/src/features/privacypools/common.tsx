import type { ReactNode } from 'react';
import { Field, Notice } from '../../components/Common';
import { displayMessage, type DisplayMessage } from '../../lib/errors';
import { usePoolText, type StepUp } from './hooks';

export function TaskError({ error }: { readonly error: DisplayMessage | undefined }): ReactNode {
  const t = usePoolText();
  return error === undefined ? null : <Notice kind="error">{displayMessage(error, t)}</Notice>;
}

export function StepUpField({ stepUp }: { readonly stepUp: StepUp }): ReactNode {
  const t = usePoolText();
  if (!stepUp.needed) return null;
  return (
    <Field label={t('privacyPools.stepup.label')} hint={t('privacyPools.stepup.hint')}>
      {(id, d) => <input id={id} aria-describedby={d} type="password" autoComplete="off" value={stepUp.password} onChange={(e) => { stepUp.setPassword(e.target.value); }} />}
    </Field>
  );
}
