/** Seed recovery: finds deposits an older backup does not list. */
import type { RecoverySummary } from '@ghostpay/external-pools-privacypools';
import { useState, type ReactNode } from 'react';
import { TaskError } from './common';
import { usePoolText, useTask } from './hooks';
import { SEPOLIA } from './review';
import { useWorkspace } from './workspace';

export function RecoverSection(): ReactNode {
  const t = usePoolText();
  const ws = useWorkspace();
  const task = useTask();
  const [result, setResult] = useState<RecoverySummary>();
  const run = (): void => {
    void task.run(async () => {
      setResult(undefined);
      setResult(await ws.session.recover(SEPOLIA, { stealthAddresses: ws.data.payments.map((p) => p.stealthAddress) }));
      await ws.refresh();
    });
  };
  return (
    <section className="card stack">
      <h3>{t('privacyPools.recover.title')}</h3>
      <p>{t('privacyPools.recover.intro')}</p>
      <p className="hint">{t('privacyPools.recover.warning')}</p>
      <button type="button" className="btn btn-secondary" disabled={task.busy} onClick={run}>{t('privacyPools.recover.button')}</button>
      {task.running && <p role="status">{t('privacyPools.working')}</p>}
      {result !== undefined && <p role="status">{t('privacyPools.recover.result', { count: result.notes.length })}</p>}
      {result !== undefined && result.unverified > 0 && <p role="status">{t('privacyPools.recover.unverified', { count: result.unverified })}</p>}
      {result?.complete === false && (result.failures.length > 0 || result.unverified === 0) && <p role="status">{t('privacyPools.recover.incomplete')}</p>}
      <TaskError error={task.error} />
    </section>
  );
}
