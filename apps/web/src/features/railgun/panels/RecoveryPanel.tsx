import { useContext, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { LOCAL_CHAIN_ID, parseAmount } from '@ghostpay/settlement-provider';
import { abandonReviewView, type AbandonReviewInput } from '@ghostpay/settlement-railgun';
import { BrowserStorage } from '../../../components/BrowserStorage';
import { downloadText } from '../../../components/Common';
import { AbandonReview } from '../ui/AbandonReview';
import { JournalLossReview } from '../ui/JournalLossReview';
import { RecoveryChecklist } from '../ui/RecoveryChecklist';
import { RestoreReport } from '../ui/RestoreReport';
import { SettlementProgressPanel } from '../ui/SettlementProgressPanel';
import { UnreadableRecords } from '../ui/UnreadableRecords';
import { BackupStatus, LocalWalletState } from '../ui/WalletStatus';
import type { ActionResult, ComposeOperation, PaymentSnapshot, RecoverySnapshot } from '../contract';
import { Alert, BusyButton, English, Local, MainHeading, MainPanel, NO_WORDS, Panel, Refused, WordsField, onSubmit, t, useAction, useNewPassphrase, useSecret, type PanelProps } from './shared';
import { RECOVERY_TEXT } from './texts';

/** Restore from the chain, the loss of the payment record, and payments that may already be paid. */
export function RecoveryPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const id = useId();
  const main = useContext(MainHeading);
  const { phase, recovery } = view;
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
    if (review?.kind === 'switched-off') {
      // Nothing can be accepted here, so the page does not speak of it, and another restore would change nothing (W4-PEOPLE-01).
      return (
        <MainPanel view={view} flat title={t('railgun.h.viewOnly')}>
          <div className="panel">
            <p>{t('railgun.restore.viewOnly')}</p>
            <English><p>{review.blockedReason ?? review.summary}</p></English>
          </div>
          <ViewOnly controller={controller} view={view} />
          <Report controller={controller} view={view} />
        </MainPanel>
      );
    }
    return (
      <MainPanel view={view} flat title={t('railgun.h.loss')}>
        {review?.allowed === true ? <AcceptLoss controller={controller} view={view} /> : review !== null && (
          <English><JournalLossReview review={review} onAccept={() => undefined} /></English>
        )}
        {review !== null && !review.allowed && <RestoreAgain controller={controller} view={view} />}
        <ViewOnly controller={controller} view={view} />
        <Report controller={controller} view={view} />
      </MainPanel>
    );
  }
  if (phase.k !== 'needs-recovery') return null;
  return (
    <MainPanel view={view} flat title={t('railgun.h.needsRecovery')}>
      <p className="notice notice-warn">{t(RECOVERY_TEXT[phase.why])}</p>
      {phase.why === 'import-unfinished' && <StartOver controller={controller} view={view} />}
      {phase.why !== 'wallet-unseen' && phase.why !== 'import-unfinished' && <RestoreAgain controller={controller} view={view} />}
      {phase.why === 'unresolved' && <ViewOnly controller={controller} view={view} />}
      <Unreadable controller={controller} view={view} home={main} />
      <Report controller={controller} view={view} />
    </MainPanel>
  );
}

/**
 * The way on after a restore that stopped before the app knew the address. What it left cannot be used and is only a copy, so there is no
 * second question. Then the restore form is there again.
 */
function StartOver({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  return (
    <div className="panel">
      <div className="actions"><button type="button" className="btn btn-primary" disabled={view.busy !== null} onClick={() => { void act.run(controller.wipeAll({ understood: true })); }}>{t('railgun.recovery.startOver')}</button></div>
      <Refused of={act} />
    </div>
  );
}

/** Opens the wallet to look at. Payments stay blocked. */
function ViewOnly({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  return (
    <div className="panel">
      <div className="actions"><button type="button" className="btn" disabled={view.busy !== null} onClick={() => { void act.run(controller.continueViewOnly()); }}>{t('railgun.recovery.viewOnly')}</button></div>
      <Refused of={act} />
      <p className="hint">{t('railgun.recovery.viewOnlyHint')}</p>
    </div>
  );
}

function Report({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const report = view.recovery?.report ?? null;
  if (report === null) return null;
  // While the owner has switched the acceptance off, a payment cannot be given up either.
  const can = (view.phase.k === 'needs-recovery' || view.phase.k === 'loss-review') && view.recovery?.loss?.review.kind !== 'switched-off';
  return (
    <>
      <English><RestoreReport report={report} {...(can ? { onGiveUp: (d: string) => { void act.run(controller.openPossiblyPaid(d)); } } : {})} /></English>
      <Refused of={act} />
    </>
  );
}

/** Amount of a listed payment for the review model, which takes base units. Null when it is not known. */
function amountOf(p: PaymentSnapshot): AbandonReviewInput['payment']['amount'] {
  if (p.asset === null || p.amountText === null) return null;
  try {
    return { value: parseAmount(p.amountText.split(' ')[0] ?? '', p.asset.decimals), asset: { id: p.asset.address, symbol: p.asset.symbol, decimals: p.asset.decimals } };
  } catch {
    return null;
  }
}

/**
 * Review of an attempt that was never sent, from the same model as every other review. The snapshot has one only in its own phase, so it is
 * made here. This view works on the local chain only. A payment that is not in the list has no operation, and the model then refuses:
 * nothing can be confirmed.
 */
const cancelReview = (intentDigest: string, p: PaymentSnapshot | undefined): ReturnType<typeof abandonReviewView> => abandonReviewView({
  payment: { intentDigest, chainId: LOCAL_CHAIN_ID, amount: p === undefined ? null : amountOf(p) }, operation: p?.op as ComposeOperation, state: 'authorized', everSubmitted: false,
});

/** Records that do not open any more. Repair sends nothing, so it starts at once. Cancel is final, so it asks first (V3-PANELS-5). `home` takes the focus after it. */
function Unreadable({ controller, view, home }: PanelProps & { readonly home: RefObject<HTMLHeadingElement | null> | null }): ReactNode {
  const act = useAction();
  const [used, setUsed] = useState<string | null>(null);
  const [asked, setAsked] = useState<{ readonly id: string; readonly turn: number } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const records = view.recovery?.unreadable ?? null;
  // The record can be gone or repairable by now. Then the question is over, and it does not open again by itself.
  if (asked !== null && records?.records.some((x) => x.intentDigest === asked.id && x.action === 'cancel') !== true) setAsked(null);
  if (records === null) return null;
  const close = (): void => { setAsked(null); act.set(null); (trigger.current ?? home?.current)?.focus(); };
  const cancel = async (id: string): Promise<void> => {
    if (!(await act.run(controller.cancelRecord(id))).ok) return;
    const at = document.activeElement;
    // The focus is in the review or was lost with it. Somewhere else it stays.
    if (at === null || at === document.body || box.current?.contains(at) === true) home?.current?.focus();
    setAsked(null);
  };
  const below = ({ intentDigest: id, action }: (typeof records.records)[number]): ReactNode => {
    if (asked?.id !== id || action !== 'cancel') return used === id && <Local><Refused of={act} /></Local>;
    const review = cancelReview(id, view.activity.find((p) => p.intentDigest === id));
    return (
      <div ref={box}>
        <AbandonReview key={asked.turn} takesFocus review={review} onConfirm={() => { void cancel(id); }} onCancel={close}>
          <Local><Refused of={act} /></Local>
        </AbandonReview>
        {!review.allowed && <Local><div className="actions"><button type="button" className="btn" onClick={close}>{t('railgun.back')}</button></div></Local>}
      </div>
    );
  };
  return (
    <English>
      <UnreadableRecords
        records={records} below={below}
        onRepair={(id) => { setUsed(id); setAsked(null); void act.run(controller.repairRecord(id)); }}
        onCancelAttempt={(id) => {
          // Some browsers do not focus a button that is pressed with the mouse.
          trigger.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
          act.set(null);
          setUsed(id);
          setAsked({ id, turn: (asked?.turn ?? 0) + 1 });
        }}
      />
    </English>
  );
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
  return <English><JournalLossReview review={review} onAccept={(consent) => { words.send((w) => controller.acceptLoss({ words: w, consent })); }}><Local>{words.field}</Local></JournalLossReview></English>;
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
      {review !== null && (
        <English>
          <AbandonReview
            review={review} onCancel={back}
            onConfirm={(consent) => {
              if (needWords) words.send((w) => controller.confirmPossiblyPaid({ words: w, consent }));
              else void act.run(controller.confirmPossiblyPaid({ words: null, consent }));
            }}
          >
            <Local>{needWords && words.field}<Refused of={act} /></Local>
          </AbandonReview>
        </English>
      )}
      {!allowed && (
        <>
          <div className="actions"><button type="button" className="btn" onClick={back}>{t('railgun.back')}</button></div>
          <Refused of={act} />
        </>
      )}
    </MainPanel>
  );
}

/** Backup, unreadable records and the last restore, below the open wallet. */
export function RecoverySection({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const heading = useRef<HTMLHeadingElement>(null);
  const { recovery, wallet } = view;
  if (recovery === null) return null;
  const lost = wallet !== null && Object.values(wallet.blocks).some((b) => b === 'journal-lost' || b === 'restore-unfinished');
  return (
    <section className="rg-flat" aria-labelledby="railgun-recovery">
      <h3 id="railgun-recovery" ref={heading} tabIndex={-1}>{t('railgun.h.recovery')}</h3>
      <English><BackupStatus backup={recovery.backup} onConfirmBackup={() => { void act.run(controller.recheckBackup()); }} /></English>
      <Refused of={act} />
      <BackupFile controller={controller} view={view} file={recovery.file} />
      <Unreadable controller={controller} view={view} home={heading} />
      <details open={lost}>
        <summary>{t('railgun.recovery.more')}</summary>
        {!recovery.viewOnly && <RestoreAgain controller={controller} view={view} />}
        <Report controller={controller} view={view} />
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
      <p className="notice notice-warn">{t('railgun.restore.viewOnly')}</p>
      {/* The number is noted before the browser gets the file. So after a refused download it says nothing (V3-PANELS-4). */}
      {saved !== 'refused' && <p className={file.behind ? 'notice notice-warn' : 'hint'}>{exported === null ? t('railgun.backup.never') : file.behind ? t('railgun.backup.behind', { exported, current }) : t('railgun.backup.current', { current })}</p>}
      <form className="stack" autoComplete="off" onSubmit={onSubmit(() => { void save(); })}>
        {pass.fields}
        <Refused of={act} />
        <BusyButton type="submit" className="btn btn-primary" busy={view.busy !== null}>{t('railgun.backup.button')}</BusyButton>
      </form>
      {saved === 'yes' && <p role="status">{t('railgun.backup.saved')}</p>}
      <Alert>{saved === 'refused' ? t('railgun.downloadFailed') : null}</Alert>
      <p className="hint">{t('railgun.backup.rollback')}</p>
      <p>{t('railgun.backup.browser')}</p>
      <BrowserStorage nested />
    </Panel>
  );
}
