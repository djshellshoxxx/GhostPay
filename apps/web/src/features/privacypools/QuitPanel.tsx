/** D9: ragequit back to the depositing address. No relayer and no approval list. */
import type { PoolNote, PreparedTx } from '@ghostpay/external-pools';
import { decodeNoteData } from '@ghostpay/external-pools-privacypools';
import { useId, useState, type ReactNode } from 'react';
import { UserFacingError } from '../../lib/errors';
import { useServices } from '../../lib/services';
import { ReviewPanel } from './ReviewPanel';
import { TaskError } from './common';
import { usePoolText, useStepUp, useTask } from './hooks';
import { assertRagequitTx } from './review';
import { depositorSender, parseSignerRef } from './sender';
import { useWorkspace } from './workspace';

export function QuitPanel({ note }: { readonly note: PoolNote }): ReactNode {
  const t = usePoolText();
  const services = useServices();
  const ws = useWorkspace();
  const task = useTask();
  const stepUp = useStepUp();
  const title = useId();
  const [tx, setTx] = useState<PreparedTx>();

  const prepare = (): void => {
    void task.run(async () => {
      const prepared = await ws.session.prepareRagequit(note.noteId);
      const { pool, commitment, value, label } = decodeNoteData(note.adapterData);
      assertRagequitTx(ws.entry, { pool, commitment, value, label }, note.depositor, prepared);
      setTx(prepared);
    });
  };
  const sign = (): void => {
    void task.run(async () => {
      const assertAuthorized = await stepUp.authorize();
      const ref = await ws.vault.getSignerRef(note.depositor);
      if (ref === undefined) throw new UserFacingError({ key: 'privacyPools.error.signerRef' });
      const send = depositorSender({
        rpc: ws.rpc, owner: note.depositor, announcement: parseSignerRef(ref), reviewed: [tx!], assertAuthorized, sleep: services.sleep,
      });
      try {
        await ws.session.ragequit(note.noteId, tx!, send);
      } finally {
        setTx(undefined);
        await ws.refresh();
      }
    });
  };

  return (
    <section className="stack" aria-labelledby={title}>
      <h4 id={title}>{t('privacyPools.quit.title')}</h4>
      <p>{t('privacyPools.quit.intro')}</p>
      {tx === undefined
        ? <button type="button" className="btn btn-secondary" disabled={task.busy} onClick={prepare}>{t('privacyPools.quit.prepare')}</button>
        : <ReviewPanel txs={[tx]} needsAck={false} busy={task.busy} stepUp={stepUp} onSign={sign} onCancel={() => { setTx(undefined); }} />}
      {task.running && <p role="status">{t('privacyPools.working')}</p>}
      <TaskError error={task.error} />
    </section>
  );
}
