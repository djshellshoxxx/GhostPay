import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { MessageKey } from '../i18n/catalog';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { displayMessage, type DisplayMessage } from '../lib/errors';
import { getJournalBackupService, useJournalBackup } from '../lib/journalBackup';
import { MAX_BACKUP_FILE_BYTES } from '../lib/journalBackup/classify';
import { isPaymentGateEnforced } from '../lib/journalBackup/enforcement';
import type { BackupState } from '../lib/journalBackup/machine';
import { DEFAULT_POLICY } from '../lib/journalBackup/policy';
import type { JournalBackupService, RestorePlan, ServiceSnapshot } from '../lib/journalBackup/service';
import type { FailureCode } from '../lib/journalBackup/types';
import { Field, Notice } from './Common';

/** A fixed, value-free name: a recovery file must be recognisable and must never carry a record, address or amount. */
const BACKUP_FILE_NAME = 'ghostpay-payment-journal.txt';

const FAILURE_MESSAGE = {
  'journal-unavailable': 'journalBackup.error.unavailable',
  'journal-unreadable': 'journalBackup.error.unreadable',
  'passphrase-rejected': 'journalBackup.failure.passphrase',
  'wrong-passphrase-or-modified': 'journalBackup.failure.wrongPassphraseOrModified',
  'incomplete-or-damaged': 'journalBackup.failure.incompleteOrDamaged',
  'unsupported-version': 'journalBackup.failure.unsupportedVersion',
  'not-a-journal': 'journalBackup.failure.notAJournal',
  'too-large': 'journalBackup.failure.tooLarge',
  'invalid-contents': 'journalBackup.failure.invalidContents',
  'merge-conflict': 'journalBackup.failure.mergeConflict',
  capacity: 'journalBackup.failure.capacity',
  'journal-rejected': 'journalBackup.failure.journalRejected',
  busy: 'journalBackup.failure.busy',
  unknown: 'journalBackup.failure.unknown',
} as const satisfies Record<FailureCode, MessageKey>;

type Settled = 'none' | 'verified' | 'stale';
type Outcome = { readonly kind: 'ok' | 'error'; readonly text: DisplayMessage };

/** Whether a checked backup of the journal as it is now exists, ignoring an operation that is still running. */
function settledOf(state: BackupState): Settled {
  if (state.verified === undefined) return 'none';
  return state.fresh ? 'verified' : 'stale';
}

function statusText(snapshot: ServiceSnapshot, settled: Settled, t: (key: MessageKey, values?: Record<string, string>) => string): string {
  const { backup } = snapshot;
  if (backup.phase === 'exporting') return t('journalBackup.status.exporting');
  if (backup.phase === 'exported-unverified' || backup.phase === 'verifying') return t('journalBackup.status.checking');
  if (settled === 'stale') return t('journalBackup.status.stale');
  if (settled === 'none' || backup.verified === undefined) return t('journalBackup.status.none');
  const text = backup.verified.via === 'file'
    ? t('journalBackup.status.verifiedFile', { count: String(backup.verified.count) })
    : t('journalBackup.status.verified', { count: String(backup.verified.count), submitted: String(backup.verified.submitted) });
  return snapshot.persistence === 'quota' || snapshot.persistence === 'unavailable' ? `${text} ${t('journalBackup.status.notRemembered')}` : text;
}

/**
 * Encrypted backup and restore of the payment record journal, and the plain statement of what a backup can and cannot
 * show. Browsers that discard site data on restart (Tor Browser) lose that journal; this is how it is brought back.
 * State comes from the backup service; nothing here persists a passphrase, a record or a freshness claim.
 */
export function JournalBackup({ service = getJournalBackupService(), gateEnforced = isPaymentGateEnforced() }: {
  readonly service?: JournalBackupService;
  /** Whether payments are paused until a backup is checked or acknowledged. Off unless the build enforces the gate. */
  readonly gateEnforced?: boolean;
}): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const snapshot = useJournalBackup(service);
  const headingId = useId();
  const exportId = useId();
  const restoreId = useId();
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<DisplayMessage>();
  const [url, setUrl] = useState<string>();
  const current = useRef<string | undefined>(undefined);
  const replaceUrl = (next: string): void => {
    if (current.current !== undefined) URL.revokeObjectURL(current.current);
    current.current = next;
    setUrl(next);
  };
  // The link stays valid until it is replaced or the page is left: no timer, because the user may take minutes to save.
  useEffect(() => () => { if (current.current !== undefined) URL.revokeObjectURL(current.current); }, []);

  const [file, setFile] = useState<File>();
  const [fileKey, setFileKey] = useState(0);
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [plan, setPlan] = useState<RestorePlan>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [restoring, setRestoring] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [ackRefused, setAckRefused] = useState(false);

  if (snapshot.health === 'unknown') return null;

  const records = snapshot.live?.count ?? 0;
  const settled = settledOf(snapshot.backup);
  const readable = snapshot.health === 'readable';
  const attention = readable && records > 0 && settled !== 'verified';
  const working = snapshot.backup.phase === 'exporting' || snapshot.backup.phase === 'exported-unverified' || snapshot.backup.phase === 'verifying';
  // With the gate on, payments wait for a checked backup or this choice even when the journal is empty.
  const needsChoice = gateEnforced && DEFAULT_POLICY.allowAcknowledgement && readable && settled !== 'verified';

  const onExport = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || passphrase === '') return;
    const secret = passphrase;
    setPassphrase('');
    setBusy(true);
    setMessage(undefined);
    try {
      const result = await service.exportBackup(secret);
      if (!mounted.current) return;
      if (!result.ok) { setMessage(result.message ?? { key: FAILURE_MESSAGE[result.code] }); return; }
      // A backup that no longer matches the journal is not offered: it would look current and not be.
      if (!result.matchesJournal) { setMessage({ key: 'journalBackup.status.changedDuring' }); return; }
      replaceUrl(URL.createObjectURL(new Blob([result.text], { type: 'text/plain' })));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const forgetPreview = (): void => { setPlan(undefined); setOutcome(undefined); };
  const failed = (code: FailureCode): void => { setRestorePassphrase(''); setOutcome({ kind: 'error', text: { key: FAILURE_MESSAGE[code] } }); };
  const finished = (next: Outcome): void => { setPlan(undefined); setRestorePassphrase(''); setFile(undefined); setFileKey((key) => key + 1); setOutcome(next); };

  const onCheck = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (file === undefined || restorePassphrase === '' || restoring) return;
    setRestoring(true);
    forgetPreview();
    try {
      // The size is known without reading: a file that cannot be a backup is never loaded into memory.
      if (file.size > MAX_BACKUP_FILE_BYTES) { failed('too-large'); return; }
      const result = await service.previewRestore(await file.text(), restorePassphrase);
      if (!mounted.current) return;
      if (result.ok) setPlan(result.plan); else failed(result.code);
    } catch {
      if (mounted.current) failed('unknown');
    } finally {
      if (mounted.current) setRestoring(false);
    }
  };

  const onRestore = async (): Promise<void> => {
    if (plan === undefined || restoring) return;
    const secret = restorePassphrase;
    setRestoring(true);
    setOutcome(undefined);
    try {
      const result = await service.restore(plan, secret);
      if (!mounted.current) return;
      if (!result.ok) { finished({ kind: 'error', text: { key: FAILURE_MESSAGE[result.code] } }); return; }
      finished({ kind: 'ok', text: { key: result.backupIsCurrent ? 'journalBackup.restore.done' : result.journalCoversBackup ? 'journalBackup.restore.doneNotCurrent' : 'journalBackup.restore.doneUnchecked' } });
    } finally {
      if (mounted.current) setRestoring(false);
    }
  };

  const onConfirm = async (): Promise<void> => {
    if (plan === undefined || restoring) return;
    setRestoring(true);
    try {
      const result = await service.confirmFile(plan);
      if (!mounted.current) return;
      finished(result === 'verified' ? { kind: 'ok', text: { key: 'journalBackup.restore.confirmed' } }
        : { kind: 'error', text: { key: result === 'unreadable' ? 'journalBackup.error.unreadable' : 'journalBackup.restore.confirmNot' } });
    } finally {
      if (mounted.current) setRestoring(false);
    }
  };

  const onAcknowledge = async (): Promise<void> => {
    const result = await service.acknowledge();
    if (mounted.current) setAckRefused(result !== 'saved');
  };

  return (
    <section className="panel" aria-labelledby={headingId} data-testid="journal-backup">
      <h3 id={headingId}>{t('journalBackup.heading')}</h3>
      {snapshot.health === 'unavailable' && <Notice kind="error">{t('journalBackup.error.unavailable')}</Notice>}
      {snapshot.health === 'unreadable' && <Notice kind="error">{t('journalBackup.error.unreadable')}</Notice>}
      {attention && <Notice kind="warn">{t('journalBackup.warn.keep')}</Notice>}
      {readable && records > 0 && <p>{t('journalBackup.records', { count: String(records) })}</p>}
      {/* aria-live, not role="status": the page already uses that role for its own results and tests select by it. */}
      <p aria-live="polite" data-testid="journal-backup-status">{readable && (records > 0 || snapshot.backup.verified !== undefined) ? statusText(snapshot, settled, t) : ''}</p>
      {/* A backup made before a payment cannot contain it: say what a checked backup holds so "checked" is never read as "covers my latest payment". */}
      {readable && settled === 'verified' && !working && <p className="hint">{t('journalBackup.status.coverage')}</p>}
      {readable && (
        <details open={attention || needsChoice}>
          <summary>{t('journalBackup.summary')}</summary>
          <p>{t('journalBackup.explain')}</p>
          <p className="hint">{t('journalBackup.limits')}</p>
          <form className="stack" aria-labelledby={exportId} autoComplete="off" onSubmit={(event) => { void onExport(event); }}>
            <h4 id={exportId}>{t('journalBackup.export.heading')}</h4>
            <Field label={t('journalBackup.export.passphrase')} hint={t('journalBackup.export.hint')}>
              {(id, describedBy) => (
                <input id={id} aria-describedby={describedBy} type="password" autoComplete="off" spellCheck={false} name="ghostpay-journal-backup-export" disabled={busy} value={passphrase} onChange={(event) => { setPassphrase(event.target.value); }} />
              )}
            </Field>
            <button type="submit" className="btn btn-primary" disabled={busy || working || passphrase === ''}>
              {busy ? t('journalBackup.export.busy') : t('journalBackup.export.button')}
            </button>
            {url !== undefined && settled === 'verified' && (
              <p>
                <a className="btn" href={url} download={BACKUP_FILE_NAME}>{t('journalBackup.export.download')}</a>
                {' '}<span className="hint">{t('journalBackup.export.downloadNote')}</span>
              </p>
            )}
          </form>
          {message !== undefined && <Notice kind="error">{displayMessage(message, t)}</Notice>}
          <form className="stack" aria-labelledby={restoreId} autoComplete="off" onSubmit={(event) => { void onCheck(event); }}>
            <h4 id={restoreId}>{t('journalBackup.restore.heading')}</h4>
            <Field label={t('journalBackup.restore.file')}>
              {(id) => (
                <input key={fileKey} id={id} type="file" accept=".txt,text/plain" disabled={restoring} onChange={(event) => { setFile(event.target.files?.[0]); forgetPreview(); }} />
              )}
            </Field>
            <Field label={t('journalBackup.restore.passphrase')}>
              {(id) => (
                <input id={id} type="password" autoComplete="off" spellCheck={false} name="ghostpay-journal-backup-restore" disabled={restoring} value={restorePassphrase} onChange={(event) => { setRestorePassphrase(event.target.value); forgetPreview(); }} />
              )}
            </Field>
            <button type="submit" className="btn" disabled={restoring || file === undefined || restorePassphrase === ''}>{t('journalBackup.restore.check')}</button>
            {plan !== undefined && (
              <div className="stack">
                <p>{t('journalBackup.restore.preview', {
                  count: String(plan.backup.count),
                  added: String(plan.merge.added),
                  updated: String(plan.merge.upgraded + plan.merge.merged),
                  unchanged: String(plan.merge.identical + plan.merge.keptExisting),
                })}</p>
                {plan.relation === 'equal' ? (
                  <>
                    <p>{t('journalBackup.restore.matches')}</p>
                    <button type="button" className="btn" disabled={restoring} onClick={() => { void onConfirm(); }}>{t('journalBackup.restore.confirm')}</button>
                  </>
                ) : plan.merge.conflicts > 0 ? (
                  <Notice kind="error">{t('journalBackup.failure.mergeConflict')}</Notice>
                ) : !plan.merge.withinLimits ? (
                  <Notice kind="error">{t('journalBackup.failure.capacity')}</Notice>
                ) : (
                  <button type="button" className="btn btn-primary" disabled={restoring} onClick={() => { void onRestore(); }}>{t('journalBackup.restore.button')}</button>
                )}
              </div>
            )}
          </form>
          {outcome !== undefined && <Notice kind={outcome.kind}>{displayMessage(outcome.text, t)}</Notice>}
          {needsChoice && (
            <fieldset className="stack">
              <legend>{t('journalBackup.ack.heading')}</legend>
              <p>{t('journalBackup.ack.body')}</p>
              <label>
                <input type="checkbox" checked={acknowledged} onChange={(event) => { setAcknowledged(event.target.checked); }} />{' '}
                {t('journalBackup.ack.checkbox')}
              </label>
              <button type="button" className="btn" disabled={!acknowledged} onClick={() => { void onAcknowledge(); }}>{t('journalBackup.ack.button')}</button>
              {snapshot.ack === 'valid' && <p className="hint">{t('journalBackup.ack.recorded')}</p>}
              {(ackRefused || snapshot.ack === 'unavailable') && <p className="hint">{t('journalBackup.ack.unavailable')}</p>}
            </fieldset>
          )}
        </details>
      )}
    </section>
  );
}
