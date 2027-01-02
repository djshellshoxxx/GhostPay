/** Create, unlock or restore the pool vault. It has its own password, separate from the seller keys. */
import { MemoryVaultStorage, Vault, type VaultKdf, type VaultStorage } from '@ghostpay/external-pools';
import { MAX_BACKUP_FILE_BYTES } from '@ghostpay/external-pools-privacypools';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Field } from '../../components/Common';
import { UserFacingError } from '../../lib/errors';
import { TaskError } from './common';
import { BusyContext, useBusyGate, usePoolText, useTask } from './hooks';
import { backupFileError } from './messages';
import { VaultNotEmptyError, createPoolVault, poolVaultHasRecords, replaceFromBackup } from './vaultStorage';

/** The vault's own minimum; checked here so the reason can be shown. */
const MIN_PASSWORD = 10;

interface VaultGateProps {
  readonly storage: VaultStorage;
  /** A new store for a vault that a restore replaces. */
  readonly aside: () => VaultStorage;
  readonly kdf: VaultKdf | undefined;
  /** Called when an unlock starts; the answer takes the vault once it is open. */
  readonly opening: () => (vault: Vault) => void;
}

function Password(props: { readonly label: string; readonly value: string; readonly onChange: (v: string) => void; readonly error?: string | undefined; readonly fresh?: boolean }): ReactNode {
  return (
    <Field label={props.label} error={props.error}>
      {(id, d) => <input id={id} aria-describedby={d} type="password" autoComplete={props.fresh === true ? 'new-password' : 'off'} value={props.value} onChange={(e) => { props.onChange(e.target.value); }} />}
    </Field>
  );
}

/** Provides its own BusyGate because PrivacyPoolsView renders VaultGate outside PoolWorkspace. */
export function VaultGate(props: VaultGateProps): ReactNode {
  const gate = useBusyGate();
  return (
    <BusyContext.Provider value={gate}>
      <VaultGateBody {...props} />
    </BusyContext.Provider>
  );
}

function VaultGateBody(props: VaultGateProps): ReactNode {
  const t = usePoolText();
  const task = useTask();
  const [exists, setExists] = useState<boolean | 'error'>();
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [problem, setProblem] = useState<'short' | 'mismatch'>();
  const [file, setFile] = useState<File>();
  const [backupPassword, setBackupPassword] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    let live = true;
    setExists(undefined);
    poolVaultHasRecords(props.storage).then((e) => { if (live) setExists(e); }, () => { if (live) setExists('error'); });
    return () => { live = false; };
  }, [props.storage, checkAttempt]);

  if (exists === undefined) return <p role="status">{t('privacyPools.checking')}</p>;
  if (exists === 'error') {
    return (
      <section className="card stack">
        <TaskError error={{ key: 'privacyPools.vault.storageUnavailable' }} />
        <button type="button" className="btn btn-secondary" onClick={() => { setExists(undefined); setCheckAttempt((n) => n + 1); }}>{t('privacyPools.retry')}</button>
      </section>
    );
  }

  const open = (e: FormEvent, job: () => Promise<Vault>): void => {
    e.preventDefault();
    void task.run(async () => {
      const accept = props.opening();
      accept(await job());
    });
  };

  const create = (e: FormEvent): void => {
    e.preventDefault();
    const wrong = password.length < MIN_PASSWORD ? 'short' : password !== repeat ? 'mismatch' : undefined;
    setProblem(wrong);
    if (wrong === undefined) {
      open(e, () => createPoolVault(props.storage, password, props.kdf).catch((err: unknown) => {
        if (err instanceof VaultNotEmptyError) {
          setExists(true);
          throw new UserFacingError({ key: 'privacyPools.error.vault' });
        }
        throw err;
      }));
    }
  };

  const restore = (e: FormEvent): void => {
    if (file === undefined || (exists && !confirmed)) {
      e.preventDefault();
      return;
    }
    open(e, async () => {
      if (file.size > MAX_BACKUP_FILE_BYTES) throw new UserFacingError({ key: 'privacyPools.error.backup' });
      const text = await file.text();
      try {
        return await replaceFromBackup(
          props.storage,
          exists ? props.aside() : new MemoryVaultStorage(),
          text,
          backupPassword,
          { requireEmpty: !exists },
        );
      } catch (err) {
        if (err instanceof VaultNotEmptyError) {
          setExists(true);
          throw new UserFacingError({ key: 'privacyPools.error.vault' });
        }
        return backupFileError(err);
      }
    });
  };
  const restoreFields = (
    <>
      <Field label={t('privacyPools.vault.restoreFile')}>
        {(id) => <input id={id} type="file" accept="application/json,.json" onChange={(e) => { setFile(e.target.files?.[0]); }} />}
      </Field>
      <Password label={t('privacyPools.vault.restorePassword')} value={backupPassword} onChange={setBackupPassword} />
    </>
  );
  const restoreReady = !task.busy && file !== undefined && backupPassword !== '';

  return (
    <section className="card stack">
      <h3>{t('privacyPools.vault.title')}</h3>
      <p>{t('privacyPools.vault.intro')}</p>
      {exists ? (
        <>
          <form className="stack" onSubmit={(e) => { open(e, () => Vault.open(props.storage, password)); }}>
            <Password label={t('privacyPools.vault.password')} value={password} onChange={setPassword} />
            <button type="submit" className="btn btn-primary" disabled={task.busy || password === ''}>{t('privacyPools.vault.unlock')}</button>
          </form>
          <form className="stack" onSubmit={restore}>
            <h4>{t('privacyPools.replace.title')}</h4>
            <p className="hint">{t('privacyPools.replace.text')}</p>
            {restoreFields}
            <label className="check">
              <input type="checkbox" checked={confirmed} onChange={(e) => { setConfirmed(e.target.checked); }} />
              <span>{t('privacyPools.replace.confirm')}</span>
            </label>
            <button type="submit" className="btn btn-danger" disabled={!restoreReady || !confirmed}>{t('privacyPools.replace.button')}</button>
          </form>
        </>
      ) : (
        <>
          <form className="stack" onSubmit={create}>
            <Password fresh label={t('privacyPools.vault.password')} value={password} onChange={setPassword} error={problem === 'short' ? t('privacyPools.vault.short') : undefined} />
            <Password fresh label={t('privacyPools.vault.repeat')} value={repeat} onChange={setRepeat} error={problem === 'mismatch' ? t('privacyPools.vault.mismatch') : undefined} />
            <button type="submit" className="btn btn-primary" disabled={task.busy}>{t('privacyPools.vault.create')}</button>
          </form>
          <form className="stack" onSubmit={restore}>
            <h4>{t('privacyPools.vault.restoreTitle')}</h4>
            {restoreFields}
            <button type="submit" className="btn btn-secondary" disabled={!restoreReady}>{t('privacyPools.vault.restore')}</button>
          </form>
        </>
      )}
      {task.running && <p role="status">{t('privacyPools.working')}</p>}
      <TaskError error={task.error} />
    </section>
  );
}
