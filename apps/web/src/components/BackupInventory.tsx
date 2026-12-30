import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { BACKUP_INVENTORY_FILENAME, BACKUP_INVENTORY_LIMITS } from '@ghostpay/ux-vault/portable';
import {
  compareBackupFiles, createFailureMessage, createSavedInventory, inspectFailureMessage, inspectSavedInventory,
  type BackupCheckBlocker, type BackupCheckResult,
} from '../lib/backupInventory';
import { displayMessage, type DisplayMessage } from '../lib/errors';
import type { MessageKey } from '../i18n/catalog';
import { downloadText, Field, Notice } from './Common';
import { newPassphraseProblem, useExportOperation, useExportT, type ExportMessage } from './StealthExportCommon';

/** One localized reason for each blocker. A check that fails without a reason here still shows only the lead-in sentence. */
const REASONS: Readonly<Record<BackupCheckBlocker, MessageKey>> = {
  'tampered-artifact': 'backupInventory.reason.tampered',
  'missing-required-artifact': 'backupInventory.reason.missingRequired',
  'missing-file': 'backupInventory.reason.missingFile',
  'missing-key-backup': 'backupInventory.reason.missingKeyBackup',
  'meta-address-mismatch': 'backupInventory.reason.metaAddress',
  'chain-mismatch': 'backupInventory.reason.chain',
  'extra-file': 'backupInventory.reason.extra',
  'missing-payment-journal': 'backupInventory.reason.paymentJournal',
  'journal-unreadable': 'backupInventory.reason.journalUnreadable',
  'missing-sweep-journal': 'backupInventory.reason.sweepJournal',
  'sweep-journal-unreadable': 'backupInventory.reason.sweepJournalUnreadable',
};
type Message = ExportMessage & { readonly reasons?: readonly MessageKey[] };

/** Files that differ keep the original lead-in. When every file matched, only the coverage is incomplete. */
function failedCheck(result: BackupCheckResult): Message {
  const { missing, tampered, extra } = result.counts;
  const differs = missing + tampered + extra > 0 || result.status === 'tampered' || result.status === 'mismatched';
  return {
    kind: 'error',
    text: { key: differs ? 'backupInventory.mismatch' : 'backupInventory.incomplete' },
    reasons: result.blockers.map((blocker) => REASONS[blocker]),
  };
}

/** The inventory proves file matches only. Neither path changes the seller backup gate or any payment journal. */
export function BackupInventory(): ReactNode {
  const t = useExportT();
  const titleId = useId();
  const temporaryHintId = useId();
  const details = useRef<HTMLDetailsElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const pass = useRef<HTMLInputElement>(null);
  const repeat = useRef<HTMLInputElement>(null);
  const temporary = useRef<HTMLInputElement>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [inventory, setInventory] = useState<File>();
  const [message, setMessage] = useState<Message>();
  const reset = (): void => {
    form.current?.reset();
    setFiles([]);
    setInventory(undefined);
    setBusy(false);
    setMessage(undefined);
  };
  const operation = useExportOperation(reset);
  const clear = (): void => { operation.stop(); reset(); };
  const changeMode = (next: boolean): void => { clear(); setChecking(next); };

  const chooseInventory = (file?: File): void => {
    if (!file || busy) return;
    const controller = operation.start();
    if (pass.current) pass.current.value = '';
    if (inventory) setFiles([]);
    setInventory(undefined);
    void inspectSavedInventory(file, controller.signal).then(
      () => { if (operation.current(controller)) setInventory(file); },
      (error: unknown) => {
        if (operation.current(controller)) setMessage({ kind: 'error', text: inspectFailureMessage(error) });
      },
    );
  };

  const chooseFiles = (input: HTMLInputElement, append: boolean): void => {
    const selection = input.files;
    if (!selection?.length || busy) return;
    const previous = append ? files : [];
    const maximum = checking ? BACKUP_INVENTORY_LIMITS.maxVerifyFiles : BACKUP_INVENTORY_LIMITS.maxEntries;
    if (previous.length + selection.length > maximum) {
      setFiles([]);
      setMessage({ kind: 'error', text: { key: 'backupInventory.tooMany', values: { maximum } } });
    } else setFiles([...previous, ...Array.from(selection)]);
    input.value = '';
  };

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy || !details.current?.open) return;
    const secret = pass.current?.value ?? '';
    const confirmation = repeat.current?.value ?? '';
    const profile = temporary.current?.checked === true ? 'tor-ephemeral' : 'standard';
    const reject = (text: DisplayMessage): void => { setMessage({ kind: 'error', text }); };
    if (pass.current) pass.current.value = '';
    if (repeat.current) repeat.current.value = '';
    // Release the controls even on validation or disk failure. Only this submission keeps the selected files.
    setFiles([]);
    setInventory(undefined);
    if (!files.length || (checking && !inventory)) return reject({ key: 'backupInventory.choose' });
    if (!checking) {
      const problem = newPassphraseProblem({ pass: secret, pass2: confirmation, suggested: undefined });
      if (problem) return reject(problem);
    }
    const controller = operation.start();
    const current = (): boolean => operation.current(controller) && details.current?.open === true;
    setBusy(true);
    setMessage(undefined);
    void (async () => {
      try {
        if (checking && inventory) {
          const result = await compareBackupFiles(inventory, files, secret, controller.signal);
          if (!current()) return;
          reset();
          setMessage(result.ok ? { kind: 'ok', text: { key: 'backupInventory.matches' } } : failedCheck(result));
        } else {
          const sealed = await createSavedInventory(files, profile, secret, controller.signal);
          if (!current()) return;
          downloadText(BACKUP_INVENTORY_FILENAME, sealed, 'application/json');
          reset();
          setMessage({ kind: 'ok', text: { key: 'backupInventory.downloaded' } });
        }
      } catch (error) {
        if (current()) reject(checking ? { key: 'backupInventory.checkFailed' } : createFailureMessage(error));
      } finally {
        if (current()) setBusy(false);
      }
    })();
  };

  return (
    <details ref={details} className="panel" role="group" aria-labelledby={titleId} onToggle={(e) => { if (!e.currentTarget.open) clear(); }}>
      <summary id={titleId}>{t('backupInventory.title')}</summary>
      <p>{t('backupInventory.intro')}</p>
      <Notice kind="warn">{t('backupInventory.limits')}</Notice>
      <div className="actions">
        <button type="button" className="btn" disabled={busy} aria-pressed={!checking} onClick={() => { changeMode(false); }}>{t('backupInventory.create')}</button>
        <button type="button" className="btn" disabled={busy} aria-pressed={checking} onClick={() => { changeMode(true); }}>{t('backupInventory.check')}</button>
      </div>
      <form ref={form} className="stack" key={String(checking)} onSubmit={submit} onChangeCapture={() => { setMessage(undefined); }} autoComplete="off">
        {!checking && <p className="hint">{t('backupInventory.privacy')}</p>}
        {checking && <Field label={t('backupInventory.inventoryFile')}>{(id) => <>
          <input id={id} type="file" disabled={busy} aria-describedby={inventory ? id + '-chosen' : undefined}
            onChange={(e) => { chooseInventory(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
          {inventory && <p className="hint" id={id + '-chosen'}>{t('upload.selectedFile')}</p>}
        </>}</Field>}
        <Field label={t('backupInventory.files')} hint={t('backupInventory.formats')}>{(id, hint) => <>
          <input id={id} type="file" multiple disabled={busy} aria-describedby={files.length ? hint + ' ' + id + '-chosen' : hint}
            onChange={(e) => { chooseFiles(e.currentTarget, false); }} />
          {files.length > 0 && <p role="status" id={id + '-chosen'}>{t('backupInventory.count', { count: files.length })}</p>}
        </>}</Field>
        {files.length > 0 && <Field label={t('backupInventory.addFiles')}>{(id) =>
          <input id={id} type="file" multiple disabled={busy} onChange={(e) => { chooseFiles(e.currentTarget, true); }} />
        }</Field>}
        {!checking && <div className="field">
          <label className="check"><input ref={temporary} type="checkbox" disabled={busy} aria-describedby={temporaryHintId} /> {t('backupInventory.temporary')}</label>
          <p id={temporaryHintId} className="hint">{t('backupInventory.temporaryHint')}</p>
        </div>}
        {(!checking || inventory) && <Field label={t('backupInventory.passphrase')}>{(id) =>
          <input id={id} type="password" required autoComplete={checking ? 'off' : 'new-password'} disabled={busy} ref={pass} />}</Field>}
        {!checking && <Field label={t('backupInventory.repeat')}>{(id) =>
          <input id={id} type="password" required autoComplete="new-password" disabled={busy} ref={repeat} />}</Field>}
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || (checking && !inventory)} aria-busy={busy || undefined}>{checking ? t('backupInventory.compare') : t('backupInventory.download')}</button>
          <button type="button" className="btn" onClick={clear}>{t('backupInventory.clear')}</button>
        </div>
        {busy && <p role="status">{t('walletAttempts.backup.busy')}</p>}
        {message && (message.kind === 'error' ? <Notice kind="error">
          <p>{displayMessage(message.text, t)}</p>
          {message.reasons !== undefined && message.reasons.length > 0 && <ul>{message.reasons.map((reason) => <li key={reason}>{t(reason)}</li>)}</ul>}
        </Notice> : <p role="status">{displayMessage(message.text, t)}</p>)}
      </form>
    </details>
  );
}

// i18n-use: backupInventory.choose backupInventory.matches backupInventory.mismatch backupInventory.incomplete backupInventory.downloaded backupInventory.checkFailed backupInventory.createFailed backupInventory.journalRequired backupInventory.reason.tampered backupInventory.reason.missingRequired backupInventory.reason.missingFile backupInventory.reason.missingKeyBackup backupInventory.reason.metaAddress backupInventory.reason.chain backupInventory.reason.extra backupInventory.reason.paymentJournal backupInventory.reason.journalUnreadable
