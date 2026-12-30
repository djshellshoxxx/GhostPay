import type { ReactNode } from 'react';
import { ProviderSelector } from '../ui/ProviderSelector';
import { RuntimeSupportNotice } from '../ui/RuntimeSupportNotice';
import { English, MainPanel, Refused, t, useAction, type PanelProps } from './shared';
import { UNAVAILABLE_TEXT } from './texts';

/** RAILGUN is the only provider of this view, so there is nothing to choose. The list shows what it is and why it is closed. */
const nothing = (): void => undefined;

/** Start checks, a missing browser feature, a closed gate, or another tab that holds RAILGUN. */
export function SetupPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const { phase } = view;
  if (phase.k === 'checking') return <MainPanel view={view} title={t('railgun.h.checking')}><p>{t('railgun.setup.checking')}</p></MainPanel>;
  const title = phase.k === 'unsupported' ? t('railgun.h.unsupported') : phase.k === 'elsewhere' ? t('railgun.h.elsewhere') : t('railgun.h.unavailable');
  return (
    <MainPanel view={view} title={title}>
      {phase.k === 'unsupported' && <English><RuntimeSupportNotice runtime={phase.view} /></English>}
      {phase.k === 'elsewhere' && <p>{t('railgun.setup.elsewhere')}</p>}
      {phase.k === 'unavailable' && <p className="notice notice-warn">{t(UNAVAILABLE_TEXT[phase.why])}</p>}
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={view.busy !== null} onClick={() => { void act.run(controller.recheck()); }}>{t('railgun.again')}</button>
      </div>
      <Refused of={act} />
      {view.providers.length > 0 && <English><ProviderSelector entries={view.providers} value={view.providers[0]?.id ?? null} onChange={nothing} /></English>}
    </MainPanel>
  );
}
