import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { captureUserMessage, displayMessage, UserFacingError, type DisplayMessage } from '../lib/errors';
import { passphraseProblemMessage } from '../lib/keystore';
import { getSessionPublic } from '../lib/session';
import { exportSweepBackup, openSweepBackup, SWEEP_BACKUP_FILENAME, sweepBackupScope } from '../lib/sweepJournalBackup';
import { readUnresolvedSweepAttempts, restoreSweepAttempts } from '../state';
import { downloadText, Field, Notice } from './Common';

/**
 * Pending sweep locks of the unlocked seller keys on this network, as an encrypted file. A restore checks the whole file
 * before it changes anything, and merges under the sweep journal lock. Closing the form or a change of seller keys or
 * network retires the operation: no download, no restore and no message.
 */
export function SweepAttemptsBackup({ chainId }: { readonly chainId: number }): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const [mode, setMode] = useState<'export' | 'restore'>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ readonly error: boolean; readonly text: DisplayMessage }>();
  const passphrase = useRef<HTMLInputElement>(null);
  const confirm = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  useLayoutEffect(() => () => { revision.current++; }, [chainId]);

  const select = (next: typeof mode): void => {
    revision.current++;
    setMessage(undefined);
    setMode(mode === next ? undefined : next);
  };
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy || mode === undefined) return;
    const secret = passphrase.current?.value ?? '';
    const repeated = confirm.current?.value;
    const selected = file.current?.files?.[0];
    event.currentTarget.reset();
    const refuse = (text: DisplayMessage): void => { setMessage({ error: true, text }); };
    const session = getSessionPublic();
    if (session === undefined) return refuse({ key: 'sweep.keysGone' });
    if (mode === 'export') {
      const problem = passphraseProblemMessage(secret);
      if (problem !== undefined) return refuse(problem);
      if (secret !== repeated) return refuse({ key: 'sellerKeys.passphrasesDiffer' });
    } else if (selected === undefined || !secret) {
      return refuse({ key: 'sweep.backup.invalid' });
    }
    const scope = sweepBackupScope(session, chainId);
    const current = ++revision.current;
    const check = (): void => {
      const now = getSessionPublic();
      if (revision.current !== current || now === undefined || sweepBackupScope(now, chainId).seller !== scope.seller) {
        throw new Error('Sweep record backup closed');
      }
    };
    setBusy(true);
    setMessage(undefined);
    void (async () => {
      try {
        if (mode === 'export') {
          const encrypted = await exportSweepBackup(secret, scope, readUnresolvedSweepAttempts);
          check();
          downloadText(SWEEP_BACKUP_FILENAME, encrypted, 'text/plain;charset=utf-8');
          setMessage({ error: false, text: { key: 'sweep.backup.downloaded' } });
        } else if (selected !== undefined) {
          const locks = await openSweepBackup(selected, secret, scope);
          check();
          await restoreSweepAttempts(locks);
          if (revision.current !== current) return;
          setMessage({ error: false, text: { key: 'sweep.backup.restored' } });
        }
      } catch (e) {
        if (revision.current !== current) return;
        refuse(e instanceof UserFacingError ? captureUserMessage(e) : { key: 'sweep.backup.failed' });
      } finally {
        if (revision.current === current) setBusy(false);
      }
    })();
  };

  return <div className="stack">
    <div className="actions">
      <button type="button" className="btn" disabled={busy} aria-expanded={mode === 'export'} onClick={() => { select('export'); }}>
        {t('sweep.backup.export')}
      </button>
      <button type="button" className="btn" disabled={busy} aria-expanded={mode === 'restore'} onClick={() => { select('restore'); }}>
        {t('sweep.backup.restore')}
      </button>
    </div>
    {mode !== undefined && <form key={mode} className="stack" onSubmit={submit} autoComplete="off">
      <p className="hint">{t(mode === 'export' ? 'sweep.backup.exportHint' : 'sweep.backup.restoreHint')}</p>
      {mode === 'restore' && <Field label={t('sweep.backup.file')}>
        {(id) => <input id={id} type="file" ref={file} required disabled={busy} />}
      </Field>}
      <Field label={t('sweep.backup.passphrase')}>
        {(id) => <input id={id} type="password" ref={passphrase} autoComplete={mode === 'restore' ? 'off' : 'new-password'} required disabled={busy} />}
      </Field>
      {mode === 'export' && <Field label={t('sweep.backup.confirm')}>
        {(id) => <input id={id} type="password" ref={confirm} autoComplete="new-password" required disabled={busy} />}
      </Field>}
      <button type="submit" className="btn" disabled={busy}>
        {t(mode === 'export' ? 'sweep.backup.download' : 'sweep.backup.merge')}
      </button>
      {busy && <p role="status">{t('sweep.backup.busy')}</p>}
      {message !== undefined && (message.error
        ? <Notice kind="error">{displayMessage(message.text, t)}</Notice>
        : <p role="status">{displayMessage(message.text, t)}</p>)}
    </form>}
  </div>;
}

// i18n-use: sweep.backup.download sweep.backup.downloaded sweep.backup.exportHint sweep.backup.failed sweep.backup.invalid sweep.backup.merge sweep.backup.restoreHint sweep.backup.restored sweep.keysGone sellerKeys.passphrasesDiffer
