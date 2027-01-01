import { useId, useState, type ReactNode } from 'react';
import { Mono } from '../../../components/Common';
import { AbandonReview } from '../ui/AbandonReview';
import { ReconcileStatus, TransactionStatus } from '../ui/SettlementStatus';
import { StatusBadge } from '../ui/StatusBadge';
import type { PaymentSnapshot, Phase } from '../contract';
import { English, Local, Ltr, MainPanel, Panel, Refused, Tick, t, useAction, type PanelProps } from './shared';
import { OP_TITLE } from './texts';

/** All payments that are not released. */
export function PaymentList({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const id = useId();
  return (
    <Panel title={t('railgun.h.payments')}>
      {view.activity.length === 0 ? <p>{t(view.recovery?.viewOnly === true ? 'railgun.activity.noneKnown' : 'railgun.activity.none')}</p> : (
        <ul className="rg-ops">
          {view.activity.map((p, i) => (
            <li key={p.intentDigest}>
              <span id={`${id}-${String(i)}`}>{t(OP_TITLE[p.op])}{p.amountText !== null && <> <Ltr>{p.amountText}</Ltr></>}</span>{' '}
              {p.notSent ? <StatusBadge label={t('railgun.h.notSent')} tone="warning" /> : <span lang="en" dir="ltr"><StatusBadge label={p.status.label} tone={p.status.tone} /></span>}
              <div className="actions">
                <button type="button" id={`${id}-${String(i)}-b`} className="btn" aria-labelledby={`${id}-${String(i)}-b ${id}-${String(i)}`} disabled={view.busy !== null} onClick={() => { void act.run(controller.openPayment(p.intentDigest)); }}>{t('railgun.activity.open')}</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <Refused of={act} />
    </Panel>
  );
}

function Payment({ payment: p }: { readonly payment: PaymentSnapshot }): ReactNode {
  return (
    <>
      <p>{t(OP_TITLE[p.op])}{p.amountText !== null && <> <Ltr>{p.amountText}</Ltr></>}</p>
      <dl className="details">
        <dt>{t('railgun.activity.id')}</dt><dd><Mono>{p.intentDigest}</Mono></dd>
        {p.txHashes.map((h, i) => h === null ? null : <div key={String(i)}><dt>{t(p.txSteps[i] === 'approval' ? 'railgun.activity.approvalHash' : 'railgun.activity.hash')}</dt><dd><Mono>{h}</Mono></dd></div>)}
      </dl>
    </>
  );
}

/**
 * A deposit whose approval was sent and that did not use it, as far as this device knows. The token contract keeps the approval (W4-PEOPLE-03).
 * It comes from the record of the steps, so it is the same after a reload.
 */
function leavesApproval(p: PaymentSnapshot, phase: Phase): boolean {
  const hashOf = (step: 'approval' | 'settlement'): string | null => p.txHashes[p.txSteps.indexOf(step)] ?? null;
  if (hashOf('approval') === null || p.status.state === 'confirmed' || (phase.k === 'result' && phase.status === 'confirmed')) return false;
  return phase.k === 'not-sent' || phase.k === 'result' || phase.k === 'abandon-review' || hashOf('settlement') === null;
}
const ApprovalLeft = ({ view: { payment, phase } }: Pick<PanelProps, 'view'>): ReactNode =>
  payment !== null && leavesApproval(payment, phase) ? <p className="notice notice-info">{t('railgun.activity.approvalLeft')}</p> : null;

const TITLE = { 'not-sent': 'railgun.h.notSent', submitted: 'railgun.h.submitted', reconciling: 'railgun.h.reconciling', result: 'railgun.h.result' } as const;
// i18n-use: railgun.h.notSent railgun.h.submitted railgun.h.reconciling railgun.h.result

/** One payment after it left the review: not sent, waiting, checking, result, and the review for "stop waiting". */
export function ActivityPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const { phase, payment, abandon } = view;
  const busy = view.busy !== null;
  const back = (): void => { void act.run(controller.back()); };
  if (phase.k === 'abandon-review') {
    return (
      <MainPanel view={view} flat title={t('railgun.h.abandon')}>
        <ApprovalLeft view={view} />
        {abandon !== null && (
          <English>
            <AbandonReview
              review={abandon} onCancel={back}
              onConfirm={(consent) => { if (abandon.payment !== null) void act.run(controller.confirmAbandon({ intentDigest: abandon.payment.intentDigest, consent })); }}
            >
              <Local><Refused of={act} /></Local>
            </AbandonReview>
          </English>
        )}
        {abandon?.allowed !== true && (
          <>
            <div className="actions"><button type="button" className="btn" onClick={back}>{t('railgun.back')}</button></div>
            <Refused of={act} />
          </>
        )}
      </MainPanel>
    );
  }
  if (phase.k !== 'not-sent' && phase.k !== 'submitted' && phase.k !== 'reconciling' && phase.k !== 'result') return null;
  const stop = (): void => { void act.run(controller.openAbandon()); };
  const checking = phase.k === 'reconciling';
  // The state of the record says "generating proof" or "sent" for a payment that stopped there, and the check of the chain says "do not
  // send it again". Nothing works on it now, and nothing was sent, so these cases have their own text in its place (ASM-3, ASMV-F2).
  const stopped = phase.k === 'result' && phase.status === 'not-submitted';
  // The chain result has its own button to stop, but only when the provider can say that the wait is over. A payment that was not sent,
  // or that is still too young, has none there. Its review says what is possible (V3-PANELS-1).
  const notSent = phase.k === 'not-sent' || payment?.notSent === true;
  const checked = notSent ? null : payment?.reconcile ?? null;
  const stopsAbove = checked !== null && (checked.canAbandon || checked.acknowledgedExit !== null);
  return (
    <MainPanel view={view} flat title={t(TITLE[phase.k === 'submitted' && notSent ? 'not-sent' : phase.k])}>
      {phase.k === 'not-sent' && <p className="notice notice-warn">{t('railgun.activity.notSent', { n: phase.index + 1, total: phase.total })}</p>}
      {stopped && <p className="notice notice-warn">{t('railgun.activity.stopped')}</p>}
      {phase.k !== 'not-sent' && notSent && <p className="notice notice-warn">{t('railgun.activity.notSentOpen')}</p>}
      {phase.k === 'submitted' && <p>{t('railgun.activity.auto')}</p>}
      {checking && <p>{t('railgun.activity.reconciling')}</p>}
      {payment !== null && (
        <>
          <Payment payment={payment} />
          <ApprovalLeft view={view} />
          <English>
            {!stopped && !notSent && <TransactionStatus status={payment.status} />}
            {checked !== null && <ReconcileStatus status={checked} {...(checking || busy ? {} : { onStopWaiting: stop })} />}
          </English>
        </>
      )}
      {(phase.k === 'not-sent' || phase.k === 'submitted') && payment?.canRetrySend === true && <Retry controller={controller} view={view} />}
      {(phase.k === 'not-sent' || phase.k === 'submitted') && notSent && payment?.canRetrySend !== true && <p>{t('railgun.activity.noRetry')}</p>}
      {!checking && (
        <div className="actions">
          <button type="button" className="btn" disabled={busy} onClick={() => { void act.run(controller.reconcile()); }}>{t('railgun.activity.check')}</button>
          {payment !== null && !stopsAbove && !payment.status.terminal && <button type="button" className="btn" disabled={busy} onClick={stop}>{t('railgun.activity.stop')}</button>}
          <button type="button" className="btn" disabled={busy} onClick={back}>{t('railgun.activity.toWallet')}</button>
        </div>
      )}
      <Refused of={act} />
    </MainPanel>
  );
}

/** The first request can still be open in the wallet, so a second one needs its own tick. */
function Retry({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const [understood, setUnderstood] = useState(false);
  return (
    <>
      <Tick checked={understood} onChange={setUnderstood}>{t('railgun.activity.maybeOpen')}</Tick>
      <button type="button" className="btn btn-primary" disabled={!understood || view.busy !== null} onClick={() => { void act.run(controller.retrySend({ understood: true })); }}>{t('railgun.activity.retry')}</button>
      <Refused of={act} />
    </>
  );
}
// i18n-use: railgun.activity.approvalHash railgun.activity.hash
