import { useId, useState, type ReactNode } from 'react';
import { SafeText } from '../../../components/Common';
import { SettlementErrorNotice } from '../ui/SettlementErrorNotice';
import { Alert, English, MainPanel, NO_WORDS, Panel, Refused, TextField, WordsField, onSubmit, refusalText, t, useAction, useNewPassphrase, useSecret, type PanelProps } from './shared';
import { LOCKED_TEXT, VAULT_TEXT } from './texts';

/** Same bound as the reader of the file. A larger file is not read at all. */
const MAX_BACKUP_BYTES = 8 * 1024 * 1024;

/** Create, restore, unlock, and the way back after a stop of the runtime. */
export function UnlockPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const { phase } = view;
  if (phase.k === 'unlocking') {
    // i18n-use: railgun.unlocking.create railgun.unlocking.open railgun.unlocking.import
    return <MainPanel view={view} title={t('railgun.h.unlocking')}><p>{t(`railgun.unlocking.${phase.doing}`)}</p></MainPanel>;
  }
  if (phase.k === 'failed') {
    // The phase brings the same view as `error`, so it is shown once.
    return (
      <MainPanel view={{ ...view, error: null }} title={t('railgun.h.failed')}>
        <English><SettlementErrorNotice error={phase.view} /></English>
        <div className="actions"><button type="button" className="btn btn-primary" onClick={() => { void act.run(controller.back()); }}>{t('railgun.failed.button')}</button></div>
        <Refused of={act} />
      </MainPanel>
    );
  }
  if (phase.k === 'no-vault') {
    return (
      <MainPanel view={view} flat title={t('railgun.h.noVault')}>
        {phase.error !== null && <Alert>{t(phase.error === 'wrong-passphrase' ? 'railgun.restore.wrongFile' : VAULT_TEXT[phase.error])}</Alert>}
        <CreateForm controller={controller} view={view} />
        <RestoreForm controller={controller} view={view} />
      </MainPanel>
    );
  }
  return <UnlockForm controller={controller} view={view} />;
}

function UnlockForm({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const pass = useSecret();
  const error = view.phase.k === 'locked' ? view.phase.error : null;
  // The reason in the phase stays when the user comes back, and the answer of the action repeats it.
  const given = error === null || (act.refusal !== null && act.refusal.why !== 'vault') ? refusalText(act.refusal) : t(LOCKED_TEXT[error]);
  return (
    <MainPanel view={view} title={t('railgun.h.locked')}>
      <form className="stack" autoComplete="off" onSubmit={onSubmit(() => { void act.run(controller.unlock(pass.take())); })}>
        <TextField
          kind="pass" label={t('railgun.pass.label')} hint={t('railgun.unlock.hint')} value={pass.value} onChange={pass.set}
          error={given}
        />
        <button type="submit" className="btn btn-primary" disabled={view.busy !== null}>{t('railgun.unlock.button')}</button>
      </form>
    </MainPanel>
  );
}

function CreateForm({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const pass = useNewPassphrase(t('railgun.pass.hint'));
  const create = (): void => {
    const p = pass.take();
    if (p !== null) void act.run(controller.createWallet(p));
  };
  return (
    <Panel title={t('railgun.h.create')}>
      <p>{t('railgun.create.text')}</p>
      <form className="stack" autoComplete="off" onSubmit={onSubmit(create)}>
        {pass.fields}
        <button type="submit" className="btn btn-primary" disabled={view.busy !== null}>{t('railgun.create.button')}</button>
        <Refused of={act} />
      </form>
    </Panel>
  );
}

function RestoreForm({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const name = useId();
  const fileId = useId();
  const [withFile, setWithFile] = useState(true);
  const [file, setFile] = useState<File | null>(null);
  const [fileProblem, setFileProblem] = useState<'needFile' | 'fileUnread' | null>(null);
  const words = useSecret();
  const filePass = useSecret();
  const pass = useNewPassphrase(t('railgun.pass.hint'));

  const restore = async (): Promise<void> => {
    setFileProblem(null);
    act.set(null);
    if (withFile && file === null) { setFileProblem('needFile'); return; }
    if (words.value.trim() === '') { act.set(NO_WORDS); return; }
    const passphrase = pass.take();
    if (passphrase === null) return;
    // Every secret leaves the page here, before the first wait.
    const [w, fp] = [words.take(), filePass.take()];
    if (!withFile || file === null) { await act.run(controller.restore({ kind: 'words', words: w, passphrase })); return; }
    if (file.size > MAX_BACKUP_BYTES) { act.set({ ok: false, why: 'vault', code: 'corrupt' }); return; }
    let text: string;
    try {
      text = await file.text();
    } catch {
      setFileProblem('fileUnread');
      return;
    }
    await act.run(controller.restore({ kind: 'file', words: w, passphrase, file: { text, passphrase: fp } }));
  };

  // i18n-use: railgun.restore.needFile railgun.restore.fileUnread railgun.restore.fromFile railgun.restore.fromWords
  return (
    <Panel title={t('railgun.h.restore')}>
      <form className="stack" autoComplete="off" onSubmit={onSubmit(() => { void restore(); })}>
        <fieldset>
          <legend>{t('railgun.restore.how')}</legend>
          {([[true, 'railgun.restore.fromFile'], [false, 'railgun.restore.fromWords']] as const).map(([value, key]) => (
            <label key={key} className="check">
              <input type="radio" name={name} checked={withFile === value} onChange={() => { setWithFile(value); setFileProblem(null); }} />
              <span>{t(key)}</span>
            </label>
          ))}
        </fieldset>
        {!withFile && <p className="notice notice-warn">{t('railgun.restore.wordsOnly')}</p>}
        <WordsField words={words} />
        {withFile && (
          <>
            <div className="field">
              <label htmlFor={fileId}>{t('railgun.restore.file')}</label>
              <input id={fileId} type="file" accept=".json,application/json" aria-describedby={fileProblem === null ? undefined : `${fileId}-e`} onChange={(e) => { setFile(e.currentTarget.files?.[0] ?? null); setFileProblem(null); }} />
              {file !== null && <p className="hint"><SafeText value={file.name} /></p>}
              <Alert id={`${fileId}-e`}>{fileProblem === null ? null : t(`railgun.restore.${fileProblem}`)}</Alert>
            </div>
            <TextField kind="pass" label={t('railgun.restore.filePass')} value={filePass.value} onChange={filePass.set} />
          </>
        )}
        {pass.fields}
        <button type="submit" className="btn btn-primary" disabled={view.busy !== null}>{t('railgun.restore.button')}</button>
        <Refused of={act} />
      </form>
    </Panel>
  );
}
