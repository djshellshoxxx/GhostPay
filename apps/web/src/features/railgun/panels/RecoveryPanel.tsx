import { useId, useState, type ReactNode } from 'react';
import { downloadText } from '../../../components/Common';
import { AbandonReview } from '../ui/AbandonReview';
import { JournalLossReview } from '../ui/JournalLossReview';
import { RecoveryChecklist } from '../ui/RecoveryChecklist';
import { RestoreReport } from '../ui/RestoreReport';
import { SettlementProgressPanel } from '../ui/SettlementProgressPanel';
import { UnreadableRecords } from '../ui/UnreadableRecords';
import { BackupStatus, LocalWalletState } from '../ui/WalletStatus';
import type { ActionResult, RecoverySnapshot } from '../contract';
import { Alert, English, MainPanel, NO_WORDS, Panel, Refused, WordsField, onSubmit, t, useAction, useNewPassphrase, useSecret, type Action, type PanelProps } from './shared';
import { RECOVERY_TEXT } from './texts';

type Send = Action['run'];

/** Restore from the chain, the loss of the payment record, and payments that may already be paid. */
export function RecoveryPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const id = useId();
  const { phase, recovery } = view;
  const viewOnly = (
    <>
      <div className="actions"><button type="button" className="btn" disabled={view.busy !== null} onClick={() => { void act.run(controller.continueViewOnly()); }}>{t('railgun.recovery.viewOnly')}</button></div>
      <p className="hint">{t('railgun.recovery.viewOnlyHint')}</p>
    </>
  );
  if (phase.k === 'restoring') {
    return (
      <MainPanel view={view} id={id} title={t('railgun.h.restoring')}>
        {view.progress !== null && <English><SettlementProgressPanel labelledBy={id} progress={view.progress} /></English>}
        {phase.block !== null && <p>{t('railgun.recovery.atBlock', { block: String(phase.block) })}</p>}
        <div className="actions"><button type="button" className="btn" onClick={() => { void act.run(controller.cancelWork()); }}>{t('railgun.recovery.stop')}</button></div>
        <Refused of={act} />
      </MainPanel>
    );
  }
  if (phase.k === 'possibly-paid-review') return <PossiblyPaid controller={controller} view={view} />;
  if (phase.k === 'loss-review') {
    const review = recovery?.loss?.review ?? null;
    return (
      <MainPanel view={view} flat title={t('railgun.h.loss')}>
        <Refused of={act} />
        {review?.allowed === true ? <AcceptLoss controller={controller} view={view} /> : review !== null && (
          <English><JournalLossReview review={review} onAccept={() => undefined} /></English>
        )}
        {review !== null && !review.allowed && review.kind !== 'switched-off' && <RestoreAgain controller={controller} view={view} />}
        <div className="panel">{viewOnly}</div>
        <Report controller={controller} view={view} run={act.run} />
      </MainPanel>
    );
  }
  if (phase.k !== 'needs-recovery') return null;
  return (
    <MainPanel view={view} flat title={t('railgun.h.needsRecovery')}>
      <p className="notice notice-warn">{t(RECOVERY_TEXT[phase.why])}</p>
      <Refused of={act} />
      {phase.why !== 'wallet-unseen' && <RestoreAgain controller={controller} view={view} />}
      {phase.why === 'unresolved' && <div className="panel">{viewOnly}</div>}
      <Unreadable controller={controller} recovery={recovery} run={act.run} />
      <Report controller={controller} view={view} run={act.run} />
    </MainPanel>
  );
}

function Report({ controller, view, run }: PanelProps & { readonly run: Send }): ReactNode {
  const report = view.recovery?.report ?? null;
  if (report === null) return null;
  // While the owner has switched the acceptance off, a payment cannot be given up either.
  const can = (view.phase.k === 'needs-recovery' || view.phase.k === 'loss-review') && view.recovery?.loss?.review.kind !== 'switched-off';
  return <English><RestoreReport report={report} {...(can ? { onGiveUp: (d: string) => { void run(controller.openPossiblyPaid(d)); } } : {})} /></English>;
}

function Unreadable({ controller, recovery, run }: { readonly controller: PanelProps['controller']; readonly recovery: RecoverySnapshot | null; readonly run: Send }): ReactNode {
  const records = recovery?.unreadable ?? null;
  if (records === null) return null;
  return <English><UnreadableRecords records={records} onRepair={(d) => { void run(controller.repairRecord(d)); }} onCancelAttempt={(d) => { void run(controller.cancelRecord(d)); }} /></English>;
}

/** Reads the chain again. The words are needed each time, because the app does not keep them. */
function RestoreAgain({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const words = useSecret();
  const send = (): void => {
    if (words.value.trim() === '') { act.set(NO_WORDS); return; }
    void act.run(controller.restore({ kind: 'again', words: words.take() }));
  };
  return (
    <Panel title={t('railgun.restore.again')}>
      <p>{t('railgun.restore.againText')}</p>
      <form className="stack" autoComplete="off" onSubmit={onSubmit(send)}>
        <WordsField words={words} />
        <Refused of={act} />
        <button type="submit" className="btn btn-primary" disabled={view.busy !== null}>{t('railgun.restore.again')}</button>
      </form>
    </Panel>
  );
}

/** Asks for the words and sends them with the consent. Without words nothing is sent. */
function useWithWords(): { readonly field: ReactNode; readonly send: (run: (words: string) => Promise<ActionResult>) => void } {
  const act = useAction();
  const words = useSecret();
  return {
    field: <><WordsField words={words} /><Refused of={act} /></>,
    send: (run) => {
      if (words.value.trim() === '') { act.set(NO_WORDS); return; }
      void act.run(run(words.take()));
    },
  };
}

function AcceptLoss({ controller, view }: PanelProps): ReactNode {
  const words = useWithWords();
  const review = view.recovery?.loss?.review;
  if (review === undefined) return null;
  return <English><JournalLossReview review={review} onAccept={(consent) => { words.send((w) => controller.acceptLoss({ words: w, consent })); }}>{words.field}</JournalLossReview></English>;
}

function PossiblyPaid({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const words = useWithWords();
  const review = view.recovery?.possiblyPaid ?? null;
  const back = (): void => { void act.run(controller.back()); };
  const allowed = review?.allowed === true;
  const needWords = allowed && !review.needsLossAcceptance;
  return (
    <MainPanel view={view} flat title={t('railgun.h.possiblyPaid')}>
      <Refused of={act} />
      {review !== null && (
        <English>
          <AbandonReview
            review={review} onCancel={back}
            onConfirm={(consent) => {
              if (needWords) words.send((w) => controller.confirmPossiblyPaid({ words: w, consent }));
              else void act.run(controller.confirmPossiblyPaid({ words: null, consent }));
            }}
          >
            {needWords && words.field}
          </AbandonReview>
        </English>
      )}
      {!allowed && <div className="actions"><button type="button" className="btn" onClick={back}>{t('railgun.back')}</button></div>}
    </MainPanel>
  );
}

/** Backup, unreadable records and the last restore, below the open wallet. */
export function RecoverySection({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const { recovery, wallet } = view;
  if (recovery === null) return null;
  const lost = wallet !== null && Object.values(wallet.blocks).some((b) => b === 'journal-lost' || b === 'restore-unfinished');
  return (
    <section className="rg-flat" aria-labelledby="railgun-recovery">
      <h3 id="railgun-recovery">{t('railgun.h.recovery')}</h3>
      <Refused of={act} />
      <English><BackupStatus backup={recovery.backup} onConfirmBackup={() => { void act.run(controller.recheckBackup()); }} /></English>
      <BackupFile controller={controller} view={view} file={recovery.file} />
      <Unreadable controller={controller} recovery={recovery} run={act.run} />
      <details open={lost}>
        <summary>{t('railgun.recovery.more')}</summary>
        <RestoreAgain controller={controller} view={view} />
        <Report controller={controller} view={view} run={act.run} />
        <English>
          <RecoveryChecklist checklist={recovery.checklist} />
          {recovery.local !== null && <LocalWalletState local={recovery.local} />}
        </English>
      </details>
    </section>
  );
}

function BackupFile({ controller, view, file }: PanelProps & { readonly file: RecoverySnapshot['file'] }): ReactNode {
  const act = useAction();
  const pass = useNewPassphrase(t('railgun.backup.passHint'));
  const [saved, setSaved] = useState<'yes' | 'refused' | null>(null);
  const save = async (): Promise<void> => {
    setSaved(null);
    const passphrase = pass.take();
    if (passphrase === null) return;
    const r = await act.run(controller.exportBackup(passphrase));
    if (!r.ok) return;
    try {
      // A fixed name, not the one that came with the text: the browser copies it into its history.
      downloadText('ghostpay-railgun-backup.json', r.value.text, 'application/json');
      setSaved('yes');
    } catch {
      setSaved('refused');
    }
  };
  const { currentSequence: current, exportedSequence: exported } = file;
  return (
    <Panel title={t('railgun.h.backupFile')}>
      <p>{t('railgun.backup.text')}</p>
      <p className={file.behind ? 'notice notice-warn' : 'hint'}>{exported === null ? t('railgun.backup.never') : file.behind ? t('railgun.backup.behind', { exported, current }) : t('railgun.backup.current', { current })}</p>
      <form className="stack" autoComplete="off" onSubmit={onSubmit(() => { void save(); })}>
        {pass.fields}
        <Refused of={act} />
        <button type="submit" className="btn btn-primary" disabled={view.busy !== null}>{t('railgun.backup.button')}</button>
      </form>
      {saved === 'yes' && <p role="status">{t('railgun.backup.saved')}</p>}
      <Alert>{saved === 'refused' ? t('railgun.downloadFailed') : null}</Alert>
      <p className="hint">{t('railgun.backup.rollback')}</p>
    </Panel>
  );
}
