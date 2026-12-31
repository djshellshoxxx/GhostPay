/** Notes and unfinished attempts. State comes from the chain (D8); giving up on an attempt is an explicit choice. */
import type { NoteState, PoolNote } from '@ghostpay/external-pools';
import type { Attempt } from '@ghostpay/external-pools-privacypools';
import { useState, type ReactNode } from 'react';
import { Mono } from '../../components/Common';
import type { MessageKey } from '../../i18n/catalog';
import { formatUnits, shortHex } from '../../lib/format';
import { ExitForm } from './ExitForm';
import { QuitPanel } from './QuitPanel';
import { TaskError } from './common';
import { usePoolText, useTask } from './hooks';
import { invoiceStatuses, linkedInvoice } from './invoices';
import { assetInfo } from './terms';
import { useWorkspace } from './workspace';

const STATE: Readonly<Record<NoteState, MessageKey>> = {
  pending: 'privacyPools.notes.state.pending',
  confirmed: 'privacyPools.notes.state.confirmed',
  exiting: 'privacyPools.notes.state.exiting',
  exited: 'privacyPools.notes.state.exited',
  ragequit: 'privacyPools.notes.state.ragequit',
  'lost-sync': 'privacyPools.notes.state.lost',
};
const REVIEW: Readonly<Record<string, MessageKey>> = {
  approved: 'privacyPools.notes.review.approved',
  pending: 'privacyPools.notes.review.pending',
  declined: 'privacyPools.notes.review.declined',
  poi_required: 'privacyPools.notes.review.poi',
  'not-listed': 'privacyPools.notes.review.notListed',
};
// i18n-use: privacyPools.notes.state.pending privacyPools.notes.state.confirmed privacyPools.notes.state.exiting privacyPools.notes.state.exited privacyPools.notes.state.ragequit privacyPools.notes.state.lost privacyPools.notes.review.approved privacyPools.notes.review.pending privacyPools.notes.review.declined privacyPools.notes.review.poi privacyPools.notes.review.notListed

function Abandon({ id }: { readonly id: string }): ReactNode {
  const t = usePoolText();
  const ws = useWorkspace();
  const task = useTask();
  return (
    <>
      <p className="hint">{t('privacyPools.notes.abandonWarn')}</p>
      <button type="button" className="btn btn-danger" disabled={task.busy} onClick={() => { void task.run(async () => { await ws.session.abandon(id); await ws.check(); }); }}>
        {t('privacyPools.notes.abandon')}
      </button>
      <TaskError error={task.error} />
    </>
  );
}

function NoteItem({ note, open }: { readonly note: PoolNote; readonly open: readonly Attempt[] }): ReactNode {
  const t = usePoolText();
  const ws = useWorkspace();
  const task = useTask();
  const [review, setReview] = useState<MessageKey>();
  const exitTask = useTask();
  const quitTask = useTask();
  const [sent, setSent] = useState(false);
  const { symbol, decimals } = assetInfo(note.asset);
  const link = ws.data.links.get(note.depositor);
  const invoice = link === undefined ? undefined : linkedInvoice(link, note.depositor, ws.data.payments);
  const finished = note.state === 'exited' || note.state === 'ragequit';
  const check = (): void => {
    void task.run(async () => { setReview(REVIEW[await ws.session.depositReview(note.noteId)]); });
  };

  return (
    <li className="card stack">
      <p>
        <strong><bdi>{t('privacyPools.notes.amount', { amount: formatUnits(note.depositedAmount, decimals), symbol })}</bdi></strong>
        {' — '}
        <span>{t(STATE[note.state])}</span>
      </p>
      <p>{t('privacyPools.notes.depositor')} <Mono>{note.depositor}</Mono></p>
      {link !== undefined && (
        <p>{invoice === undefined
          ? t('privacyPools.deposit.noInvoice', { id: shortHex(link.paymentTx) })
          : t('privacyPools.deposit.invoice', { id: shortHex(invoice) })}</p>
      )}
      {!finished && (
        <>
          {open.length > 0 && (
            <>
              <p role="status">{t('privacyPools.notes.open')}</p>
              <Abandon id={note.noteId} />
            </>
          )}
          <button type="button" className="btn btn-secondary" disabled={task.busy} onClick={check}>{t('privacyPools.notes.check')}</button>
          {review !== undefined && <p role="status">{t(review)}</p>}
          <TaskError error={task.error} />
          {ws.relayedExit && note.state === 'confirmed' && open.length === 0 && <ExitForm note={note} task={exitTask} onSent={setSent} />}
          {!open.some((a) => a.kind === 'ragequit') && <QuitPanel note={note} task={quitTask} />}
        </>
      )}
      {sent && !finished && <p role="status">{t('privacyPools.exit.sent')}</p>}
      <TaskError error={exitTask.error} />
      <TaskError error={quitTask.error} />
    </li>
  );
}

export function NotesSection(): ReactNode {
  const t = usePoolText();
  const ws = useWorkspace();
  const task = useTask();
  const { notes, pending, links, payments } = ws.data;
  const invoices = invoiceStatuses(links, payments, notes.map((n) => n.note));
  const unresolved = ws.reconciliation?.unresolved.length ?? 0;

  return (
    <section className="card stack">
      <h3>{t('privacyPools.notes.title')}</h3>
      {notes.length === 0 && pending.length === 0 && <p>{t('privacyPools.notes.none')}</p>}
      {unresolved > 0 && <p role="status">{t('privacyPools.notes.unresolved', { count: unresolved })}</p>}
      {(ws.reconciliation?.errors.length ?? 0) > 0 && <p role="status">{t('privacyPools.notes.errors')}</p>}
      <ul className="plain-list stack">
        {pending.map((p) => (
          <li className="card stack" key={p.id}>
            <p>{t('privacyPools.notes.pending', { symbol: assetInfo(p.asset).symbol, address: shortHex(p.depositor) })}</p>
            <Abandon id={p.id} />
          </li>
        ))}
        {notes.map((n) => <NoteItem key={n.note.noteId} note={n.note} open={n.open} />)}
      </ul>
      {invoices.length > 0 && (
        <>
          <h4>{t('privacyPools.notes.invoices')}</h4>
          <ul className="plain-list">
            {invoices.map((i) => (
              <li key={`${i.invoice}:${i.depositor}`}>
                {t('privacyPools.deposit.invoice', { id: shortHex(i.invoice) })}{': '}
                {t(i.state === undefined ? 'privacyPools.notes.notDeposited' : STATE[i.state])}
              </li>
            ))}
          </ul>
        </>
      )}
      <button type="button" className="btn btn-secondary" disabled={task.busy} onClick={() => { void task.run(ws.check); }}>{t('privacyPools.notes.refresh')}</button>
      <TaskError error={task.error} />
    </section>
  );
}
