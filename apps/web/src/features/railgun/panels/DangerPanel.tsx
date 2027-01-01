import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { MainPanel, Panel, Refused, Tick, t, useAction, type PanelProps } from './shared';

/**
 * Deletes all RAILGUN data of this browser. The app has no action that deletes the data of every feature, so this is the only
 * place, and no text elsewhere may say that it deletes RAILGUN data.
 */
export function DangerPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const { phase } = view;
  if (phase.k === 'wiping') return <MainPanel view={view} title={t('railgun.h.wiping')}><p>{t('railgun.danger.wiping')}</p></MainPanel>;
  if (phase.k === 'wipe-failed') {
    return (
      <MainPanel view={view} title={t('railgun.h.wipeFailed')}>
        <p className="notice notice-error">{t('railgun.danger.failed')}</p>
        <div className="actions">
          <button type="button" className="btn btn-danger" disabled={view.busy !== null} onClick={() => { void act.run(controller.wipeAll({ understood: true })); }}>{t('railgun.danger.retry')}</button>
        </div>
        <Refused of={act} />
      </MainPanel>
    );
  }
  return <Panel title={t('railgun.h.danger')}><Delete controller={controller} view={view} /></Panel>;
}

function Delete({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  // A second Enter must land on Cancel. After closing the focus goes back to the button that opened the question.
  useLayoutEffect(() => {
    if (open) cancel.current?.focus();
    else if (wasOpen.current) trigger.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const close = (): void => { setOpen(false); setUnderstood(false); };
  if (!open) {
    return (
      <>
        <p>{t('railgun.danger.text')}</p>
        <p>{t('railgun.restore.viewOnly')}</p>
        <button ref={trigger} type="button" className="btn btn-danger" disabled={view.busy !== null} onClick={() => { setOpen(true); }}>{t('railgun.danger.button')}</button>
        <Refused of={act} />
      </>
    );
  }
  return (
    <div role="alertdialog" aria-labelledby={`${id}-go`} aria-describedby={`${id}-text`} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } }}>
      <div id={`${id}-text`}>
        <p>{t('railgun.danger.text')}</p>
        <p>{t('railgun.restore.viewOnly')}</p>
      </div>
      <Tick checked={understood} onChange={setUnderstood}>{t('railgun.danger.understood')}</Tick>
      <div className="actions">
        <button ref={cancel} type="button" className="btn" onClick={close}>{t('railgun.cancel')}</button>
        <button
          id={`${id}-go`} type="button" className="btn btn-danger" disabled={!understood || view.busy !== null}
          onClick={() => { void act.run(controller.wipeAll({ understood: true })).then((r) => { if (!r.ok) close(); }); }}
        >
          {t('railgun.danger.confirm')}
        </button>
      </div>
    </div>
  );
}
