import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import {
  MAX_ATTEMPT_JOURNAL_FILE_BYTES,
  compareAttemptBackup,
  diagnoseAttemptJournal,
  exportAttemptJournal,
  mergeAttemptBackup,
  migrateBrowserAttempts,
  openAttemptBackup,
  type AttemptBackupComparison,
  type OpenedAttemptBackup,
} from '../lib/duplicateAttemptJournal';
import { captureUserMessage, displayMessage, UserFacingError, type DisplayMessage } from '../lib/errors';
import { passphraseProblemMessage } from '../lib/keystore';
import type { WalletPrivacyScope } from '../lib/useWalletPrivacy';
import type { WalletSession } from '../lib/wallet';
import { downloadText, Field, Notice } from './Common';

interface Props {
  readonly wallet: WalletSession | undefined;
  readonly capture: () => WalletPrivacyScope;
}
interface CheckedBackup {
  readonly backup: OpenedAttemptBackup;
  readonly result: AttemptBackupComparison;
}

/**
 * A fresh/private profile can restore without contacting a wallet. Only a connected
 * account may export its own chain's records, including dismissed payment evidence.
 * A restore has two steps: compare the file without writing, then merge after an explicit confirmation.
 */
export function WalletAttemptsBackup({ wallet, capture }: Props): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const [mode, setMode] = useState<'export' | 'restore'>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ readonly error: boolean; readonly text: DisplayMessage }>();
  // Decrypted records, never the passphrase. Dropped on any change to the form, and with this view on a lock or wallet change.
  const [checked, setChecked] = useState<CheckedBackup>();
  const passphrase = useRef<HTMLInputElement>(null);
  const confirm = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  useLayoutEffect(() => () => { revision.current++; }, []);

  const select = (next: typeof mode): void => {
    revision.current++;
    setMessage(undefined);
    setChecked(undefined);
    setMode(mode === next ? undefined : next);
  };
  const refuse = (text: DisplayMessage): void => { setMessage({ error: true, text }); };
  const run = (failed: 'walletAttempts.backup.exportFailed' | 'walletAttempts.backup.invalid', operation: (check: () => void) => Promise<void>): void => {
    let scope: WalletPrivacyScope;
    try { scope = capture(); } catch { return; }
    const current = ++revision.current;
    const check = (): void => {
      scope.assertCurrent();
      if (revision.current !== current) throw new Error('Wallet attempt backup closed');
    };
    setBusy(true);
    setMessage(undefined);
    void (async () => {
      try {
        await operation(check);
      } catch (e) {
        if (scope.signal.aborted || revision.current !== current) return;
        // A full guard list or a full journal is not a bad file: say which limit refused the restore.
        if (e instanceof UserFacingError && (e.translation?.key === 'error.duplicateAttemptJournal.dismissedPaymentsFull' ||
          e.translation?.key === 'error.duplicateAttemptJournal.combinedOverLimit')) {
          return refuse(captureUserMessage(e));
        }
        const diagnostic = await diagnoseAttemptJournal().catch(() => undefined);
        if (scope.signal.aborted || revision.current !== current) return;
        refuse({ key: diagnostic?.complete ? failed : 'walletAttempts.backup.unavailable' });
      } finally {
        if (revision.current === current) setBusy(false);
      }
    })();
  };
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy || mode === undefined) return;
    const secret = passphrase.current?.value ?? '';
    const repeated = confirm.current?.value;
    const selected = file.current?.files?.[0];
    event.currentTarget.reset();
    setChecked(undefined);
    if (mode === 'export') {
      const problem = passphraseProblemMessage(secret);
      if (problem !== undefined) return refuse(problem);
      if (secret !== repeated) return refuse({ key: 'sellerKeys.passphrasesDiffer' });
      run('walletAttempts.backup.exportFailed', async (check) => {
        if (wallet === undefined) return;
        const encrypted = await exportAttemptJournal(secret, wallet, check);
        check();
        // Reopen the exact text before offering it. This says nothing about what the browser then writes to disk.
        try { await openAttemptBackup(encrypted, secret); } catch {
          check();
          return refuse({ key: 'walletAttempts.backup.reopenFailed' });
        }
        check();
        downloadText('ghostpay-wallet-attempts.txt', encrypted, 'text/plain;charset=utf-8');
        setMessage({ error: false, text: { key: 'walletAttempts.backup.downloaded' } });
      });
    } else if (!selected || !selected.size || selected.size > MAX_ATTEMPT_JOURNAL_FILE_BYTES || !secret) {
      refuse({ key: 'walletAttempts.backup.invalid' });
    } else {
      run('walletAttempts.backup.invalid', async (check) => {
        const backup = await openAttemptBackup(selected, secret, check);
        const result = await compareAttemptBackup(backup);
        check();
        setChecked({ backup, result });
      });
    }
  };
  const merge = (backup: OpenedAttemptBackup): void => {
    if (busy) return;
    setChecked(undefined);
    // The merge queues for the journal lock on this click, so a payment requested after it sees the restored records.
    run('walletAttempts.backup.invalid', async (check) => {
      await mergeAttemptBackup(backup, check);
      check();
      await migrateBrowserAttempts();
      check();
      setMessage({ error: false, text: { key: 'walletAttempts.backup.restored' } });
    });
  };

  return <div className="stack">
    <div className="actions">
      {wallet !== undefined && <button type="button" className="btn" disabled={busy} aria-expanded={mode === 'export'} onClick={() => { select('export'); }}>
        {t('walletAttempts.backup.export')}
      </button>}
      <button type="button" className="btn" disabled={busy} aria-expanded={mode === 'restore'} onClick={() => { select('restore'); }}>
        {t('walletAttempts.backup.restore')}
      </button>
    </div>
    {mode !== undefined && <form key={mode} className="stack" onSubmit={submit} onChange={() => { setChecked(undefined); }} autoComplete="off">
      <p className="hint">{t(mode === 'export' ? 'walletAttempts.backup.exportHint' : 'walletAttempts.backup.restoreHint')}</p>
      {mode === 'restore' && <Field label={t('walletAttempts.backup.file')}>
        {(id) => <input id={id} type="file" ref={file} required disabled={busy} />}
      </Field>}
      <Field label={t('walletAttempts.backup.passphrase')}>
        {(id) => <input id={id} type="password" ref={passphrase} autoComplete={mode === 'restore' ? 'off' : 'new-password'} required disabled={busy} />}
      </Field>
      {mode === 'export' && <Field label={t('walletAttempts.backup.confirm')}>
        {(id) => <input id={id} type="password" ref={confirm} autoComplete="new-password" required disabled={busy} />}
      </Field>}
      <button type="submit" className="btn" disabled={busy}>
        {t(mode === 'export' ? 'walletAttempts.backup.download' : 'walletAttempts.backup.check')}
      </button>
      {busy && <p role="status">{t('walletAttempts.backup.busy')}</p>}
      {message !== undefined && (message.error
        ? <Notice kind="error">{displayMessage(message.text, t)}</Notice>
        : <p role="status">{displayMessage(message.text, t)}</p>)}
      {checked !== undefined && <CheckResult checked={checked} merge={merge} />}
    </form>}
  </div>;
}

/** Counts only. A file with a conflict, or with nothing to add, offers no merge. */
function CheckResult({ checked: { backup, result }, merge }: {
  readonly checked: CheckedBackup;
  readonly merge: (backup: OpenedAttemptBackup) => void;
}): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const { records, added, updated, same, conflicts, notInFile } = result;
  return <>
    <p role="status">{t('walletAttempts.backup.checked', { records, added, same, updated, conflicts })}</p>
    {conflicts > 0 ? <Notice kind="error">{t('walletAttempts.backup.conflicts')}</Notice>
      : notInFile > 0 ? <Notice kind="warn">{t('walletAttempts.backup.behind', { count: notInFile })}</Notice>
        : same > 0 && same === records && <p>{t('walletAttempts.backup.matches')}</p>}
    {conflicts === 0 && added + updated > 0 && <>
      <p>{t('walletAttempts.backup.confirmMerge')}</p>
      <button type="button" className="btn btn-primary" onClick={() => { merge(backup); }}>{t('walletAttempts.backup.merge')}</button>
    </>}
  </>;
}

// i18n-use: walletAttempts.backup.check walletAttempts.backup.download walletAttempts.backup.downloaded walletAttempts.backup.exportFailed walletAttempts.backup.exportHint walletAttempts.backup.invalid walletAttempts.backup.reopenFailed walletAttempts.backup.restoreHint walletAttempts.backup.restored walletAttempts.backup.unavailable
