import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { subscribeAppLock } from '../lib/appLock';
import { subscribeSession } from '../lib/session';
import { guardViewChanges, type ViewChange } from '../lib/useViewHistory';

/**
 * Asks before unsaved Settings edits are lost: another view, Back or Forward, an incoming invoice link, or closing the
 * tab (the browser's own prompt). Nothing is registered while `dirty` is false. The question names no setting value and
 * is shown outside the privacy mask, so it can be answered while Settings is masked.
 */
export function SettingsLeaveGuard({ dirty, reviewed, save }: {
  readonly dirty: boolean;
  /** Changes whenever the drafts do. Another tab's save arriving meanwhile closes the question: its notice comes first. */
  readonly reviewed: object;
  /** Saves every unsaved edit; false when anything was refused, not stored, or still waits for a confirmation. */
  readonly save: () => boolean;
}): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const uid = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<ViewChange>(undefined);
  const [asking, setAsking] = useState(false);

  /** Takes the open question back. Closing returns the focus to where it was before. */
  const close = useCallback((): ViewChange | undefined => {
    const change = pending.current;
    if (change === undefined) return undefined;
    pending.current = undefined;
    dialog.current?.close();
    setAsking(false);
    return change;
  }, []);
  const stay = useCallback((): void => { close()?.stay(); }, [close]);

  useLayoutEffect(() => {
    if (!dirty) return;
    const stopGuard = guardViewChanges((change) => {
      if (change === undefined) { close(); return; }
      pending.current = change;
      setAsking(true);
    });
    // preventDefault is the standard; a truthy returnValue covers older engines.
    const onBeforeUnload = (event: BeforeUnloadEvent): void => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => { stopGuard(); window.removeEventListener('beforeunload', onBeforeUnload); };
  }, [close, dirty]);

  useLayoutEffect(() => {
    // An app lock, key wipe or expired session never waits for an answer: the question closes and nothing is saved.
    const stopLock = subscribeAppLock(stay);
    const stopSession = subscribeSession(stay);
    return () => { stopLock(); stopSession(); stay(); };
  }, [stay]);

  useEffect(() => { stay(); }, [reviewed, stay]);

  // Modal: the page behind is inert and Escape closes. The focus starts on the first button, which keeps the edits.
  // Escape is answered on cancel: the browser queues close, and a Back that came first would be refused by it unasked.
  useLayoutEffect(() => { if (asking) dialog.current?.showModal(); }, [asking]);

  if (!asking) return null;
  return createPortal(
    <dialog ref={dialog} className="settings-leave-dialog" aria-labelledby={`${uid}-h`} aria-describedby={`${uid}-d`} onCancel={stay} onClose={stay}>
      <h3 id={`${uid}-h`}>{t('settings.leave.title')}</h3>
      <p id={`${uid}-d`}>{t('settings.leave.body')}</p>
      <div className="actions">
        <button type="button" className="btn btn-primary" onClick={stay}>{t('settings.leave.stay')}</button>
        <button type="button" className="btn" onClick={() => { close()?.leave(); }}>{t('settings.leave.discard')}</button>
        <button type="button" className="btn" onClick={() => {
          const change = close();
          if (change === undefined) return;
          if (save()) change.leave();
          else change.stay();
        }}>{t('settings.leave.save')}</button>
      </div>
    </dialog>,
    document.body,
  );
}
