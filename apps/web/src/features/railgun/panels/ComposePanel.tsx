import { useId, useState, type ReactNode } from 'react';
import { Mono } from '../../../components/Common';
import type { ComposeInput, ComposeOperation } from '../contract';
import { MainPanel, Refused, TextField, onSubmit, t, useAction, type PanelProps } from './shared';
import { OP_TEXT, OP_TITLE, RECIPIENT_TEXT } from './texts';

/** Amount and recipient of a payment from the form, and the wait for its fees. */
export function ComposePanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const { phase } = view;
  if (phase.k === 'compose') return <ComposeForm key={phase.op} controller={controller} view={view} op={phase.op} />;
  return (
    <MainPanel view={view} title={t('railgun.h.quoting')}>
      <p>{t('railgun.compose.quoting')}</p>
      <div className="actions"><button type="button" className="btn" onClick={() => { void act.run(controller.cancelWork()); }}>{t('railgun.progress.stop')}</button></div>
      <Refused of={act} />
    </MainPanel>
  );
}

type Field = 'asset' | 'amount' | 'recipient';

function ComposeForm({ controller, view, op }: PanelProps & { readonly op: ComposeOperation }): ReactNode {
  const act = useAction();
  const id = useId();
  const before = view.compose?.input ?? null;
  const [asset, setAsset] = useState(before?.asset ?? view.assets[0]?.address ?? '');
  const [amountText, setAmount] = useState(before?.amountText ?? '');
  const [recipient, setRecipient] = useState(before?.recipient ?? '');
  // After a quote every field was seen. In a new form a problem shows only after the user left the field.
  const checked = view.compose?.check != null;
  const [seen, setSeen] = useState<Readonly<Record<Field, boolean>>>({ asset: checked, amount: checked, recipient: checked });
  const input: ComposeInput = { asset, amountText, recipient: op === 'deposit' ? null : recipient };
  const check = controller.checkInput(input);
  const show = (f: Field): void => { setSeen((s) => ({ ...s, [f]: true })); };
  const problem = (f: Field): ReactNode => {
    if (check === null || !seen[f]) return null;
    if (f === 'recipient') return check.recipient === 'ok' ? null : t(RECIPIENT_TEXT[check.recipient]);
    const text = check.selection.errors[f];
    return text === undefined ? null : <span lang="en" dir="ltr">{text}</span>;
  };
  const chosen = view.assets.find((a) => a.address === asset);
  const assetProblem = problem('asset');
  const quote = (): void => {
    setSeen({ asset: true, amount: true, recipient: true });
    void act.run(controller.quote(input));
  };
  return (
    <MainPanel view={view} title={t(OP_TITLE[op])}>
      <p>{t(OP_TEXT[op])}</p>
      {/* Shielding stays possible without the words, and nothing would come out again then (W4-PEOPLE-06). */}
      {op === 'deposit' && view.recovery !== null && view.recovery.backup.status !== 'current' && <p className="notice notice-warn">{t('railgun.compose.wordsFirst')}</p>}
      <form className="stack" autoComplete="off" onSubmit={onSubmit(quote)}>
        <div className="field">
          <label htmlFor={id}>{t('railgun.compose.token')}</label>
          <select id={id} dir="ltr" value={asset} aria-describedby={`${id}-h${assetProblem === null ? '' : ` ${id}-e`}`} aria-invalid={assetProblem === null ? undefined : true} onBlur={() => { show('asset'); }} onChange={(e) => { setAsset(e.currentTarget.value); }}>
            {view.assets.map((a) => <option key={a.address} value={a.address}>{a.symbol}</option>)}
          </select>
          {assetProblem !== null && <p className="notice notice-error" role="alert" id={`${id}-e`}>{assetProblem}</p>}
          <p className="hint" id={`${id}-h`}>{t('railgun.compose.contract')}{chosen !== undefined && <><br /><Mono>{chosen.address}</Mono></>}</p>
        </div>
        <TextField kind="amount" label={t('railgun.compose.amount')} value={amountText} onChange={setAmount} onBlur={() => { show('amount'); }} error={problem('amount')} />
        {op !== 'deposit' && (
          <TextField
            kind="address" label={t(op === 'withdrawal' ? 'railgun.compose.to0x' : 'railgun.compose.to0zk')} value={recipient} onChange={setRecipient}
            onBlur={() => { show('recipient'); }} error={problem('recipient')}
          />
        )}
        <Refused of={act} />
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={view.busy !== null}>{t('railgun.compose.next')}</button>
          <button type="button" className="btn" disabled={view.busy !== null} onClick={() => { void act.run(controller.back()); }}>{t('railgun.back')}</button>
        </div>
      </form>
    </MainPanel>
  );
}
// i18n-use: railgun.compose.to0x railgun.compose.to0zk railgun.restore.wrongFile
