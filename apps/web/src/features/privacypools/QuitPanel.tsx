/** D9: ragequit back to the depositing address. No relayer and no approval list. */
import { ExternalPoolError, type PoolNote, type PreparedTx } from '@ghostpay/external-pools';
import { decodeNoteData } from '@ghostpay/external-pools-privacypools';
import { useId, useState, type ReactNode } from 'react';
import { UserFacingError } from '../../lib/errors';
import { useServices } from '../../lib/services';
import { useApp } from '../../state';
import { ReviewPanel } from './ReviewPanel';
import { usePoolText, useStepUp, type Task } from './hooks';
import { assertRagequitTx } from './review';
import { depositorSender, feeCeiling, signerAnnouncement } from './sender';
import { useWorkspace } from './workspace';

/** Its error is shown by the parent: the panel is gone once the return is an open attempt. */
export function QuitPanel({ note, task }: { readonly note: PoolNote; readonly task: Task }): ReactNode {
  const t = usePoolText();
  const app = useApp();
  const services = useServices();
  const ws = useWorkspace();
  const stepUp = useStepUp();
  const title = useId();
  const [review, setReview] = useState<{ readonly tx: PreparedTx; readonly maxFeePerGas: bigint }>();

  /** @throws UserFacingError with what to load when S1 cannot be derived now. */
  const announcement = async () => {
    if (app.session === undefined) throw new UserFacingError({ key: 'privacyPools.error.needScan' });
    return signerAnnouncement(ws.vault, app.matches, note.depositor);
  };
  const prepare = (): void => {
    void task.run(async () => {
      // Said before a proof is made, not after the user has read the review.
      await announcement();
      const prepared = await ws.session.prepareRagequit(note.noteId).catch(async (e: unknown) => {
        if (!(e instanceof ExternalPoolError) || e.code !== 'NOTE_STATE') throw e;
        // The chain may know more than the stored note: read it before saying which refusal this was.
        await ws.check();
        const state = (await ws.session.notes()).find((n) => n.note.noteId === note.noteId)?.note.state;
        if (state === 'exited' || state === 'ragequit') throw new UserFacingError({ key: 'privacyPools.error.spent' });
        throw e;
      });
      const { pool, commitment, value, label } = decodeNoteData(note.adapterData);
      assertRagequitTx(ws.entry, { pool, commitment, value, label }, note.depositor, prepared);
      setReview({ tx: prepared, maxFeePerGas: await feeCeiling(ws.rpc) });
    });
  };
  const sign = (): void => {
    void task.run(async () => {
      const assertAuthorized = await stepUp.authorize();
      const { tx, maxFeePerGas } = review!;
      const send = depositorSender({
        rpc: ws.rpc, owner: note.depositor, announcement: await announcement(), reviewed: [tx], maxFeePerGas, assertAuthorized, sleep: services.sleep,
      });
      try {
        await ws.session.ragequit(note.noteId, tx, send);
      } finally {
        setReview(undefined);
        await ws.refresh();
      }
    });
  };

  return (
    <section className="stack" aria-labelledby={title}>
      <h4 id={title}>{t('privacyPools.quit.title')}</h4>
      <p>{t('privacyPools.quit.intro')}</p>
      {review === undefined
        ? <button type="button" className="btn btn-secondary" disabled={task.busy} onClick={prepare}>{t('privacyPools.quit.prepare')}</button>
        : <ReviewPanel txs={[review.tx]} maxFeePerGas={review.maxFeePerGas} needsAck={false} busy={task.busy} stepUp={stepUp} onSign={sign} onCancel={() => { setReview(undefined); }} />}
      {task.running && <p role="status">{t('privacyPools.working')}</p>}
    </section>
  );
}
