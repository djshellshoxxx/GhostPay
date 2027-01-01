import { useId, useRef, useState, type ReactNode } from 'react';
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
        {/* Every other answer is the error of the field above. */}
        {act.refusal?.why === 'error' && <Refused of={act} />}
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

/** The chosen backup file. Only the text of a file that was read completely can be sent. */
type BackupFile = { readonly title: string } & ({ readonly is: 'reading' | 'unread' | 'too-large' } | { readonly is: 'read'; readonly text: string });

function RestoreForm({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const name = useId();
  const fileId = useId();
  const [withFile, setWithFile] = useState(true);
  const [file, setFile] = useState<BackupFile | null>(null);
  const [needFile, setNeedFile] = useState(false);
  const chosen = useRef(0);
  const words = useSecret();
  const filePass = useSecret();
  const pass = useNewPassphrase(t('railgun.pass.hint'));
  const reading = withFile && file?.is === 'reading';
  const fileProblem = needFile ? 'railgun.restore.needFile' : file === null || file.is === 'read' || file.is === 'reading' ? null : file.is === 'unread' ? 'railgun.restore.fileUnread' : VAULT_TEXT.corrupt;

  // The file is read when it is chosen, before any secret leaves its field. So the restore starts in the step in which it is pressed, and
  // a lock in between leaves nothing that could start it later (V3-PANELS-3). The text of the file is encrypted.
  const choose = async (f: File | null): Promise<void> => {
    chosen.current += 1;
    const mine = chosen.current;
    setNeedFile(false);
    if (f === null) { setFile(null); return; }
    const { name: title } = f;
    if (f.size > MAX_BACKUP_BYTES) { setFile({ title, is: 'too-large' }); return; }
    setFile({ title, is: 'reading' });
    const text = await f.text().catch(() => null);
    // The answer for an earlier file says nothing about this one.
    if (chosen.current === mine) setFile(text === null ? { title, is: 'unread' } : { title, is: 'read', text });
  };

  const restore = (): void => {
    act.set(null);
    const text = withFile && file?.is === 'read' ? file.text : null;
    // A file that is still read, or that has a problem, has its own message at the field.
    if (withFile && text === null) { setNeedFile(file === null); return; }
    if (words.value.trim() === '') { act.set(NO_WORDS); return; }
    const passphrase = pass.take();
    if (passphrase === null) return;
    const [w, fp] = [words.take(), filePass.take()];
    void act.run(controller.restore(text === null ? { kind: 'words', words: w, passphrase } : { kind: 'file', words: w, passphrase, file: { text, passphrase: fp } }));
  };

  // i18n-use: railgun.restore.needFile railgun.restore.fileUnread railgun.restore.fromFile railgun.restore.fromWords
  return (
    <Panel title={t('railgun.h.restore')}>
      <form className="stack" autoComplete="off" onSubmit={onSubmit(restore)}>
        <fieldset>
          <legend>{t('railgun.restore.how')}</legend>
          {([[true, 'railgun.restore.fromFile'], [false, 'railgun.restore.fromWords']] as const).map(([value, key]) => (
            <label key={key} className="check">
              <input type="radio" name={name} checked={withFile === value} onChange={() => { setWithFile(value); setNeedFile(false); }} />
              <span>{t(key)}</span>
            </label>
          ))}
        </fieldset>
        <p className="notice notice-warn">{t('railgun.restore.viewOnly')}</p>
        {!withFile && <p className="notice notice-warn">{t('railgun.restore.wordsOnly')}</p>}
        <WordsField words={words} />
        {withFile && (
          <>
            <div className="field">
              <label htmlFor={fileId}>{t('railgun.restore.file')}</label>
              <input id={fileId} type="file" accept=".json,application/json" aria-describedby={fileProblem === null ? undefined : `${fileId}-e`} onChange={(e) => { void choose(e.currentTarget.files?.[0] ?? null); }} />
              {file !== null && <p className="hint"><SafeText value={file.title} /></p>}
              {reading && <p className="hint" role="status">{t('railgun.unlocking.import')}</p>}
              <Alert id={`${fileId}-e`}>{fileProblem === null ? null : t(fileProblem)}</Alert>
            </div>
            <TextField kind="pass" label={t('railgun.restore.filePass')} value={filePass.value} onChange={filePass.set} />
          </>
        )}
        {pass.fields}
        <button type="submit" className="btn btn-primary" disabled={view.busy !== null || reading}>{t('railgun.restore.button')}</button>
        <Refused of={act} />
      </form>
    </Panel>
  );
}
