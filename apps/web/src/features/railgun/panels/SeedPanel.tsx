import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { BusyButton, MainPanel, Refused, WordsField, onSubmit, t, useAction, useSecret, type PanelProps } from './shared';

/** Shows the recovery words on request, then checks that the user has them on paper. */
export function SeedPanel({ controller, view }: PanelProps): ReactNode {
  return view.phase.k === 'seed-show' ? <SeedShow controller={controller} view={view} /> : <SeedConfirm controller={controller} view={view} />;
}

function SeedShow({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const [words, setWords] = useState<readonly string[] | null>(null);
  const [seen, setSeen] = useState(false);
  const hide = useCallback(() => { setWords(null); }, []);
  const shown = words !== null;
  useEffect(() => {
    if (!shown) return undefined;
    const onVisibility = (): void => { if (document.visibilityState === 'hidden') hide(); };
    window.addEventListener('blur', hide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', hide);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [shown, hide]);
  const show = (): void => {
    const w = controller.revealSeed();
    setWords(w);
    setSeen(seen || w !== null);
  };
  return (
    <MainPanel view={view} title={t('railgun.h.seedShow')}>
      <p><strong>{t('railgun.seed.why')}</strong></p>
      <p>{t('railgun.seed.once')}</p>
      <p className="notice notice-warn">{t('railgun.restore.viewOnly')}</p>
      {words !== null && <ol className="rg-seed" lang="en" dir="ltr">{words.map((w, i) => <li key={String(i)}>{w}</li>)}</ol>}
      <p className="hint">{t('railgun.seed.noCopy')}</p>
      <div className="actions">
        <button type="button" className="btn" onClick={shown ? hide : show}>{t(shown ? 'railgun.seed.hide' : 'railgun.seed.show')}</button>
        <button type="button" className="btn btn-primary" disabled={!seen} onClick={() => { void act.run(controller.seedWritten()); }}>{t('railgun.seed.written')}</button>
      </div>
      {!seen && <p className="hint">{t('railgun.seed.lookFirst')}</p>}
      <Refused of={act} />
    </MainPanel>
  );
}
// i18n-use: railgun.seed.show railgun.seed.hide railgun.seed.first railgun.seed.recheck railgun.seed.lostFirst railgun.seed.lostRecheck

function SeedConfirm({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const words = useSecret();
  const { phase } = view;
  if (phase.k !== 'seed-confirm') return null;
  const first = phase.purpose === 'first';
  return (
    <MainPanel view={view} title={t('railgun.h.seedConfirm')}>
      <p>{t(first ? 'railgun.seed.first' : 'railgun.seed.recheck')}</p>
      <form className="stack" autoComplete="off" onSubmit={onSubmit(() => { void act.run(controller.confirmSeed(words.take())); })}>
        <WordsField words={words} />
        <Refused of={act} />
        <p className="hint">{t('railgun.seed.attempts', { count: phase.attemptsLeft })}</p>
        <div className="actions">
          <BusyButton type="submit" className="btn btn-primary" busy={view.busy !== null}>{t('railgun.seed.confirm')}</BusyButton>
          {phase.canShowAgain && <button type="button" className="btn" disabled={view.busy !== null} onClick={() => { void act.run(controller.showSeedAgain()); }}>{t('railgun.seed.again')}</button>}
          {!first && <button type="button" className="btn" disabled={view.busy !== null} onClick={() => { void act.run(controller.back()); }}>{t('railgun.back')}</button>}
        </div>
      </form>
      {!phase.canShowAgain && <p>{t(first ? 'railgun.seed.lostFirst' : 'railgun.seed.lostRecheck')}</p>}
    </MainPanel>
  );
}
