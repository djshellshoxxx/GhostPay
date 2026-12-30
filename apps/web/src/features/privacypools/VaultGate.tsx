/** Create, unlock or restore the pool vault. It has its own password, separate from the seller keys. */
import { Vault, type VaultKdf, type VaultStorage } from '@ghostpay/external-pools';
import { restoreBackup } from '@ghostpay/external-pools-privacypools';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Field } from '../../components/Common';
import { TaskError } from './common';
import { usePoolText, useTask } from './hooks';
import { backupFileError } from './messages';
import { poolVaultExists } from './vaultStorage';

/** The vault's own minimum; checked here so the reason can be shown. */
const MIN_PASSWORD = 10;

function Password(props: { readonly label: string; readonly value: string; readonly onChange: (v: string) => void; readonly error?: string | undefined; readonly fresh?: boolean }): ReactNode {
  return (
    <Field label={props.label} error={props.error}>
      {(id, d) => <input id={id} aria-describedby={d} type="password" autoComplete={props.fresh === true ? 'new-password' : 'off'} value={props.value} onChange={(e) => { props.onChange(e.target.value); }} />}
    </Field>
  );
}

export function VaultGate(props: {
  readonly storage: VaultStorage;
  readonly kdf: VaultKdf | undefined;
  /** Called when an unlock starts; the answer takes the vault once it is open. */
  readonly opening: () => (vault: Vault) => void;
}): ReactNode {
  const t = usePoolText();
  const task = useTask();
  const [exists, setExists] = useState<boolean | 'error'>();
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [problem, setProblem] = useState<'short' | 'mismatch'>();
  const [file, setFile] = useState<File>();
  const [backupPassword, setBackupPassword] = useState('');

  useEffect(() => {
    let live = true;
    poolVaultExists(props.storage).then((e) => { if (live) setExists(e); }, () => { if (live) setExists('error'); });
    return () => { live = false; };
  }, [props.storage]);

  if (exists === undefined) return <p role="status">{t('privacyPools.checking')}</p>;
  if (exists === 'error') return <TaskError error={{ key: 'privacyPools.error.vault' }} />;

  const open = (e: FormEvent, job: () => Promise<Vault>): void => {
    e.preventDefault();
    const accept = props.opening();
    void task.run(async () => { accept(await job()); });
  };

  const create = (e: FormEvent): void => {
    e.preventDefault();
    const wrong = password.length < MIN_PASSWORD ? 'short' : password !== repeat ? 'mismatch' : undefined;
    setProblem(wrong);
    if (wrong === undefined) open(e, () => Vault.create(props.storage, password, props.kdf));
  };

  return (
    <section className="card stack">
      <h3>{t('privacyPools.vault.title')}</h3>
      <p>{t('privacyPools.vault.intro')}</p>
      {exists ? (
        <form className="stack" onSubmit={(e) => { open(e, () => Vault.open(props.storage, password)); }}>
          <Password label={t('privacyPools.vault.password')} value={password} onChange={setPassword} />
          <button type="submit" className="btn btn-primary" disabled={task.busy || password === ''}>{t('privacyPools.vault.unlock')}</button>
        </form>
      ) : (
        <>
          <form className="stack" onSubmit={create}>
            <Password fresh label={t('privacyPools.vault.password')} value={password} onChange={setPassword} error={problem === 'short' ? t('privacyPools.vault.short') : undefined} />
            <Password fresh label={t('privacyPools.vault.repeat')} value={repeat} onChange={setRepeat} error={problem === 'mismatch' ? t('privacyPools.vault.mismatch') : undefined} />
            <button type="submit" className="btn btn-primary" disabled={task.busy}>{t('privacyPools.vault.create')}</button>
          </form>
          <form className="stack" onSubmit={(e) => { if (file !== undefined) open(e, async () => restoreBackup(props.storage, await file.text(), backupPassword).catch(backupFileError)); else e.preventDefault(); }}>
            <h4>{t('privacyPools.vault.restoreTitle')}</h4>
            <Field label={t('privacyPools.vault.restoreFile')}>
              {(id) => <input id={id} type="file" accept="application/json,.json" onChange={(e) => { setFile(e.target.files?.[0]); }} />}
            </Field>
            <Password label={t('privacyPools.vault.restorePassword')} value={backupPassword} onChange={setBackupPassword} />
            <button type="submit" className="btn btn-secondary" disabled={task.busy || file === undefined || backupPassword === ''}>{t('privacyPools.vault.restore')}</button>
          </form>
        </>
      )}
      {task.running && <p role="status">{t('privacyPools.working')}</p>}
      <TaskError error={task.error} />
    </section>
  );
}
