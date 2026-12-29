import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import {
  MAX_ATTEMPT_JOURNAL_FILE_BYTES,
  diagnoseAttemptJournal,
  exportAttemptJournal,
  importAttemptJournal,
  migrateBrowserAttempts,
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

/**
 * A fresh/private profile can restore without contacting a wallet. Only a connected
 * account may export its own chain's records, including dismissed payment evidence.
 */
export function WalletAttemptsBackup({ wallet, capture }: Props): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const [mode, setMode] = useState<'export' | 'restore'>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ readonly error: boolean; readonly text: DisplayMessage }>();
  const passphrase = useRef<HTMLInputElement>(null);
  const confirm = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  useLayoutEffect(() => () => { revision.current++; }, []);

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
    if (mode === 'export') {
      const problem = passphraseProblemMessage(secret);
      if (problem !== undefined) return refuse(problem);
      if (secret !== repeated) return refuse({ key: 'sellerKeys.passphrasesDiffer' });
    } else if (!selected || !selected.size || selected.size > MAX_ATTEMPT_JOURNAL_FILE_BYTES || !secret) {
      return refuse({ key: 'walletAttempts.backup.invalid' });
    }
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
        if (mode === 'export') {
          if (wallet === undefined) return;
          const encrypted = await exportAttemptJournal(secret, wallet, check);
          check();
          downloadText('ghostpay-wallet-attempts.txt', encrypted, 'text/plain;charset=utf-8');
          setMessage({ error: false, text: { key: 'walletAttempts.backup.downloaded' } });
        } else if (selected !== undefined) {
          await importAttemptJournal(selected, secret, check);
          check();
          await migrateBrowserAttempts();
          check();
          setMessage({ error: false, text: { key: 'walletAttempts.backup.restored' } });
        }
      } catch (e) {
        if (scope.signal.aborted || revision.current !== current) return;
        // A full guard list or a full journal is not a bad file: say which limit refused the restore.
        if (e instanceof UserFacingError && (e.translation?.key === 'error.duplicateAttemptJournal.dismissedPaymentsFull' ||
          e.translation?.key === 'error.duplicateAttemptJournal.combinedOverLimit')) {
          return refuse(captureUserMessage(e));
        }
        const diagnostic = await diagnoseAttemptJournal().catch(() => undefined);
        if (scope.signal.aborted || revision.current !== current) return;
        if (!diagnostic?.complete) refuse({ key: 'walletAttempts.backup.unavailable' });
        else refuse({ key: mode === 'export' ? 'walletAttempts.backup.exportFailed' : 'walletAttempts.backup.invalid' });
      } finally {
        if (revision.current === current) setBusy(false);
      }
    })();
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
    {mode !== undefined && <form key={mode} className="stack" onSubmit={submit} autoComplete="off">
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
        {t(mode === 'export' ? 'walletAttempts.backup.download' : 'walletAttempts.backup.merge')}
      </button>
      {busy && <p role="status">{t('walletAttempts.backup.busy')}</p>}
      {message !== undefined && (message.error
        ? <Notice kind="error">{displayMessage(message.text, t)}</Notice>
        : <p role="status">{displayMessage(message.text, t)}</p>)}
    </form>}
  </div>;
}

// i18n-use: walletAttempts.backup.download walletAttempts.backup.downloaded walletAttempts.backup.exportFailed walletAttempts.backup.exportHint walletAttempts.backup.invalid walletAttempts.backup.merge walletAttempts.backup.restoreHint walletAttempts.backup.restored walletAttempts.backup.unavailable
