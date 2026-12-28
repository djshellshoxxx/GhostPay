import type { ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import type { SessionBackup } from '../lib/session';

/** Ids already rendered by SellerKeys for the keystore download heading and the verify panel heading. */
export const DOWNLOAD_TARGET_ID = 'keystore-backup-h';
export const VERIFY_TARGET_ID = 'verify-backup-h';
/** This checklist's own heading: where SellerKeys puts focus when new keys need a backup. */
export const CHECKLIST_HEADING_ID = 'backup-checklist-h';

export type ChecklistStep = 'download' | 'verify' | 'complete';

/** Which required step is next, from session evidence only: a download is not a verified backup (GP-PAGES-02). */
export function nextBackupStep(backup: SessionBackup | undefined): ChecklistStep {
  if (backup?.verified === true) return 'complete';
  return backup?.backedUp === true ? 'verify' : 'download';
}

function focusTarget(id: string): void {
  const heading = document.getElementById(id);
  if (heading === null) return;
  // In the verify panel the form's first control is the next thing to do, not the heading.
  const target = id === VERIFY_TARGET_ID
    ? heading.closest('section')?.querySelector<HTMLElement>('input, button') ?? heading
    : heading;
  target.focus(); // focus() also scrolls the target into view
}

/**
 * The two required recovery steps, shown above the meta-address and the backup waiver so that making a backup is seen
 * before skipping one (docs/ux/HEURISTIC_AUDIT_BASELINE.md HA-09, HA-10). The waiver itself is unchanged.
 */
export function BackupChecklist(props: { readonly backup: SessionBackup | undefined }): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const next = nextBackupStep(props.backup);
  if (next === 'complete') {
    return (
      <p className="status-line backup-checklist-done" data-backup-step="complete">
        <span className="status-badge" data-tone="ok"><span aria-hidden="true">✔</span>{t('home.setup.verified')}</span>
      </p>
    );
  }
  const steps: readonly { readonly step: 'download' | 'verify'; readonly label: string; readonly done: boolean; readonly target: string; readonly go: string }[] = [
    { step: 'download', label: t('backupChecklist.download'), done: next === 'verify', target: DOWNLOAD_TARGET_ID, go: t('backupChecklist.goDownload') },
    { step: 'verify', label: t('backupChecklist.verify'), done: false, target: VERIFY_TARGET_ID, go: t('backupChecklist.goVerify') },
  ];
  return (
    <section className="panel backup-checklist" aria-labelledby={CHECKLIST_HEADING_ID} data-backup-step={next}>
      <h3 id={CHECKLIST_HEADING_ID} tabIndex={-1}>{t('backupChecklist.title')}</h3>
      {/* Imported spending and viewing keys already have an outside copy: only the signer is at risk (lib/session.ts). */}
      <p>{t(props.backup?.signerOnly === true ? 'backupChecklist.whySigner' : 'backupChecklist.why')}</p>
      <ol className="checklist">
        {steps.map((s) => (
          <li key={s.step} aria-current={s.step === next ? 'step' : undefined} data-done={s.done ? 'true' : 'false'}>
            <span className="checklist-label">{s.label}</span>
            <span className="status-badge" data-tone={s.done ? 'ok' : s.step === next ? 'warn' : 'neutral'}>
              <span aria-hidden="true">{s.done ? '✔' : s.step === next ? '→' : '○'}</span>
              {t(s.done ? 'backupChecklist.done' : s.step === next ? 'backupChecklist.next' : 'backupChecklist.later')}
            </span>
            {s.step === next && <button type="button" className="btn btn-primary" onClick={() => { focusTarget(s.target); }}>{s.go}</button>}
          </li>
        ))}
      </ol>
    </section>
  );
}
