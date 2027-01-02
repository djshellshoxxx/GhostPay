/** D5: deposits stay off until a saved backup has been read back and compared with the vault. */
import { useState, type ReactNode } from 'react';
import { Field, Notice, downloadText } from '../../components/Common';
import { UserFacingError } from '../../lib/errors';
import { TaskError } from './common';
import { usePoolText, useTask } from './hooks';
import { backupExportError, backupFileError } from './messages';
import { useWorkspace } from './workspace';

/** Matches `MAX_FILE` in `@ghostpay/external-pools-privacypools` `backup.ts`. */
const MAX_BACKUP_FILE_BYTES = 16 * 1024 * 1024;

export function BackupSection(): ReactNode {
  const t = usePoolText();
  const ws = useWorkspace();
  const task = useTask();
  const [password, setPassword] = useState('');
  const [file, setFile] = useState<File>();

  const save = (): void => {
    void task.run(async () => {
      downloadText('ghostpay-pool-backup.json', await ws.session.exportBackup(password).catch(backupExportError), 'application/json');
    });
  };
  const verify = (): void => {
    void task.run(async () => {
      if (file === undefined) return;
      if (file.size > MAX_BACKUP_FILE_BYTES) throw new UserFacingError({ key: 'privacyPools.error.backup' });
      await ws.session.verifyBackup(await file.text(), password).catch(backupFileError);
      setPassword('');
      await ws.refresh();
    });
  };

  return (
    <section className="card stack">
      <h3>{t('privacyPools.backup.title')}</h3>
      {ws.data.backedUp
        ? <p role="status">{t('privacyPools.backup.done')}</p>
        : <Notice kind="warn">{t('privacyPools.backup.required')}</Notice>}
      <Field label={t('privacyPools.backup.password')}>
        {(id) => <input id={id} type="password" autoComplete="off" value={password} onChange={(e) => { setPassword(e.target.value); }} />}
      </Field>
      <button type="button" className="btn btn-secondary" disabled={task.busy || password === ''} onClick={save}>{t('privacyPools.backup.export')}</button>
      <Field label={t('privacyPools.backup.file')}>
        {(id) => <input id={id} type="file" accept="application/json,.json" onChange={(e) => { setFile(e.target.files?.[0]); }} />}
      </Field>
      <button type="button" className="btn btn-secondary" disabled={task.busy || password === '' || file === undefined} onClick={verify}>{t('privacyPools.backup.verify')}</button>
      {task.running && <p role="status">{t('privacyPools.working')}</p>}
      <TaskError error={task.error} />
    </section>
  );
}
