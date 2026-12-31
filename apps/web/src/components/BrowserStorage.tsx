import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MessageKey } from '../i18n/catalog';
import type { MessageValues } from '../i18n/message';
import { checkStorageHealth, requestPersistentStorage, type PersistRequestOutcome, type StorageHealth } from '../lib/storageHealth';
import { RichText } from './RichText';

/** A text that falls back to English carries its own language and direction. */
const t = (id: MessageKey, values?: MessageValues): ReactNode => (values === undefined ? <RichText id={id} /> : <RichText id={id} values={values} />);

/**
 * What this browser reports about the durability and room of its storage for this site, and one explicit request to
 * keep it. This is deliberately not a checklist item: nothing here is a copy outside the browser, it never turns an item
 * Done and it says so. The browser is only read on load (persisted() and estimate()); persist() runs only when the
 * button is pressed, and the browser may agree, ask the person or refuse.
 *
 * While it is asked, the button is only marked as disabled: a button that gets `disabled` loses the focus. When the browser
 * agrees, the button goes away, and the heading takes the focus if the button had it (V4-FIXAPP-2).
 */
export function BrowserStorage({ nested = false }: { readonly nested?: boolean }): ReactNode {
  const Heading = nested ? 'h4' : 'h3';
  const headingId = useId();
  const hintId = useId();
  const [health, setHealth] = useState<StorageHealth | undefined>();
  const [asking, setAsking] = useState(false);
  const [outcome, setOutcome] = useState<PersistRequestOutcome | undefined>();
  const heading = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const hadFocus = useRef(false);
  useEffect(() => { void checkStorageHealth().then(setHealth); }, []);
  useLayoutEffect(() => {
    if (hadFocus.current && button.current === null) heading.current?.focus();
    hadFocus.current = false;
  }, [health]);

  const ask = (): void => {
    if (asking) return;
    setAsking(true);
    // A new question ends the last answer: the panel must not say it is waiting and still show an older refusal.
    setOutcome(undefined);
    void requestPersistentStorage().then((result) => {
      hadFocus.current = button.current !== null && document.activeElement === button.current;
      setOutcome(result.outcome); setHealth(result.health); setAsking(false);
    });
  };
  const label = { persistent: t('backup.storage.label.persistent'), notPersistent: t('backup.storage.label.notPersistent'), unsupported: t('backup.storage.label.unsupported') };
  const note = { persistent: t('backup.storage.persistent'), notPersistent: t('backup.storage.notPersistent'), unsupported: t('backup.storage.unsupported') };
  const answer = outcome === undefined ? undefined
    : { granted: t('backup.storage.requestGranted'), notGranted: t('backup.storage.requestDeclined'), unavailable: t('backup.storage.requestUnavailable') }[outcome];

  return (
    <section className={nested ? 'stack' : 'panel stack'} aria-labelledby={headingId} data-testid="backup-storage">
      <Heading id={headingId}><span ref={heading} tabIndex={-1}>{t('backup.storage.heading')}</span></Heading>
      <p>{t('backup.storage.notBackup')}</p>
      {health === undefined ? <p role="status">{t('backup.storage.checking')}</p> : (
        <>
          <p><strong role="status" data-status={health.persistence}>{label[health.persistence]}</strong>: {note[health.persistence]}</p>
          {health.lowHeadroom && <p><strong role="status" data-status="lowHeadroom">{t('backup.storage.label.lowHeadroom')}</strong>: {t('backup.storage.lowHeadroom', { percent: health.usedPercent ?? 100 })}</p>}
          {health.persistence !== 'persistent' && health.canRequestPersistence && (
            <>
              <div className="actions">
                <button ref={button} type="button" className="btn" aria-disabled={asking || undefined} aria-busy={asking} aria-describedby={hintId} onClick={ask}>{t('backup.storage.request')}</button>
              </div>
              <p className="hint" id={hintId}>{t('backup.storage.requestHint')}</p>
            </>
          )}
        </>
      )}
      {asking && <p role="status">{t('backup.storage.asking')}</p>}
      {answer !== undefined && <p role="status" data-testid="backup-storage-answer">{answer}</p>}
    </section>
  );
}
