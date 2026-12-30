import { useId, type ReactNode } from 'react';
import { SettlementProgressPanel } from '../ui/SettlementProgressPanel';
import { English, MainPanel, Refused, t, useAction, type PanelProps } from './shared';

/** Proof on this device, then one hand-off to the wallet for each transaction. */
export function ProgressPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const id = useId();
  const { phase } = view;
  if (phase.k === 'wallet') {
    return (
      <MainPanel view={view} title={t('railgun.h.handOff')}>
        <ol className="rg-steps rg-ops">
          {Array.from({ length: phase.total }, (_, i) => {
            const state = i < phase.index ? 'done' : i === phase.index ? 'now' : 'next';
            // Only the last transaction is the payment. The ones before it are approvals.
            const step = i === phase.index ? phase.step : i === phase.total - 1 ? 'settlement' : 'approval';
            return <li key={String(i)} aria-current={state === 'now' ? 'step' : undefined}>{t('railgun.handOff.step', { n: i + 1, total: phase.total, step, state })}</li>;
          })}
        </ol>
        <p>{t(phase.stage === 'ask' ? 'railgun.handOff.ask' : 'railgun.handOff.confirming')}</p>
        <p className="hint">{t('railgun.handOff.lock')}</p>
      </MainPanel>
    );
  }
  return (
    <MainPanel view={view} id={id} title={t('railgun.h.authorizing')}>
      {view.progress === null ? <p>{t('railgun.progress.prepare')}</p> : <English><SettlementProgressPanel labelledBy={id} progress={view.progress} /></English>}
      {phase.k === 'authorizing' && phase.step === 'prove' && <p>{t('railgun.progress.keep')}</p>}
      <div className="actions"><button type="button" className="btn" onClick={() => { void act.run(controller.cancelWork()); }}>{t('railgun.progress.stop')}</button></div>
      <p className="hint">{t('railgun.progress.stopHint')}</p>
      <Refused of={act} />
    </MainPanel>
  );
}
// i18n-use: railgun.handOff.ask railgun.handOff.confirming
