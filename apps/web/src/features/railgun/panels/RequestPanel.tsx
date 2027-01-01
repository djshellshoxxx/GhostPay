import { useId, useState, type ReactNode } from 'react';
import { downloadText } from '../../../components/Common';
import type { MadeRequest } from '../contract';
import { Alert, BusyButton, Copy, English, Panel, Refused, TextField, onSubmit, t, timeText, useAction, useInvoice, type PanelProps } from './shared';

/** Payee side: a signed request for an own invoice. What it gives away stands above the text, open to read (T19). */
export function RequestPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const id = useId();
  const invoice = useInvoice(act);
  const [made, setMade] = useState<MadeRequest | null>(null);
  const [notSaved, setNotSaved] = useState(false);
  const off = view.wallet?.canRequest !== true;
  const make = async (): Promise<void> => {
    setMade(null);
    setNotSaved(false);
    const r = await act.run(controller.makeRequest(invoice.take()));
    if (r.ok) setMade(r.value);
  };
  const save = (text: string): void => {
    setNotSaved(false);
    try {
      downloadText('ghostpay-railgun-request.json', text, 'application/json');
    } catch {
      setNotSaved(true);
    }
  };
  return (
    <Panel title={t('railgun.h.request')}>
      <p>{t('railgun.request.text')}</p>
      <p className="notice notice-info">{t('railgun.request.limits')}</p>
      {off && <p className="notice notice-warn">{t('railgun.request.off')}</p>}
      <form className="stack" autoComplete="off" onSubmit={onSubmit(() => { void make(); })}>
        {invoice.fields}
        <Refused of={invoice} />
        <BusyButton type="submit" className="btn btn-primary" disabled={off} busy={view.busy !== null}>{t('railgun.request.make')}</BusyButton>
      </form>
      {made !== null && (
        <>
          <English>
            <p><strong>{made.disclosure.summary}</strong></p>
            <ul className="plain-list">{made.disclosure.details.map((d, i) => <li key={String(i)}>{d}</li>)}</ul>
          </English>
          <p>{t('railgun.request.expires', { amount: made.amountText, time: timeText(made.expiresAt) })}</p>
          <TextField id={id} kind="long" readOnly label={t('railgun.request.label')} value={made.text} />
          <div className="actions">
            <Copy text={made.text} of={`${id}-l`} />
            <button type="button" className="btn" onClick={() => { save(made.text); }}>{t('railgun.request.save')}</button>
          </div>
          <Alert>{notSaved ? t('railgun.downloadFailed') : null}</Alert>
        </>
      )}
    </Panel>
  );
}
