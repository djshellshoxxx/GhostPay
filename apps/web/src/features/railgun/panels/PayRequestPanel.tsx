import { useId, useState, type ReactNode } from 'react';
import { Mono } from '../../../components/Common';
import { BusyButton, Ltr, MainPanel, Panel, Refused, TextField, onSubmit, t, timeText, useAction, useInvoice, type PanelProps } from './shared';
import { BLOCK_TEXT } from './texts';

/** Payer side, first step: the request and its invoice. */
export function OpenRequest({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const id = useId();
  const invoice = useInvoice(act);
  // The flow pays a request as a shielded transfer, so the same reason stops both.
  const blocked = view.wallet?.blocks['private-transfer'] ?? null;
  const [requestText, setRequestText] = useState('');
  return (
    <Panel title={t('railgun.h.pay')}>
      <p>{t('railgun.pay.text')}</p>
      <p className="notice notice-info">{t('railgun.pay.limits')}</p>
      <form className="stack" autoComplete="off" onSubmit={onSubmit(() => { void act.run(controller.openRequest({ requestText, invoice: invoice.take() })); })}>
        <TextField kind="long" label={t('railgun.request.label')} value={requestText} onChange={setRequestText} />
        {invoice.fields}
        <Refused of={invoice} />
        {blocked !== null && <p id={id} className="notice notice-warn">{t(BLOCK_TEXT[blocked])}</p>}
        <BusyButton type="submit" className="btn btn-primary" disabled={blocked !== null} busy={view.busy !== null} describedBy={blocked === null ? undefined : id}>{t('railgun.pay.open')}</BusyButton>
      </form>
    </Panel>
  );
}

/** Payer side, second step: the values of the request. They are fixed, so there is no field to change one. */
export function PayRequestPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const r = view.payRequest;
  return (
    <MainPanel view={view} title={t('railgun.h.pay')}>
      {r !== null && (
        <>
          <dl className="details">
            <dt>{t('railgun.compose.amount')}</dt><dd><Ltr>{r.amountText}</Ltr></dd>
            <dt>{t('railgun.compose.contract')}</dt><dd><Mono>{r.asset.address}</Mono></dd>
            <dt>{t('railgun.pay.payee')}</dt><dd><Mono>{r.recipient}</Mono></dd>
            <dt>{t('railgun.pay.expires')}</dt><dd><Ltr>{timeText(r.expiresAt)}</Ltr></dd>
            <dt>{t('railgun.pay.signer')}</dt><dd><Mono>{r.signer}</Mono></dd>
            <dt>{t('railgun.pay.invoiceDigest')}</dt><dd><Mono>{r.invoiceDigest}</Mono></dd>
            <dt>{t('railgun.pay.requestDigest')}</dt><dd><Mono>{r.requestDigest}</Mono></dd>
          </dl>
          <p className={r.trust === 'pinned' ? 'notice notice-info' : 'notice notice-warn'}>{t(r.trust === 'pinned' ? 'railgun.pay.pinned' : 'railgun.pay.notPinned')}</p>
          <p>{t('railgun.pay.limits')}</p>
        </>
      )}
      <div className="actions">
        {r !== null && <button type="button" className="btn btn-primary" disabled={view.busy !== null} onClick={() => { void act.run(controller.quote(null)); }}>{t('railgun.compose.next')}</button>}
        <button type="button" className="btn" disabled={view.busy !== null} onClick={() => { void act.run(controller.back()); }}>{t('railgun.back')}</button>
      </div>
      <Refused of={act} />
    </MainPanel>
  );
}
// i18n-use: railgun.pay.pinned railgun.pay.notPinned
