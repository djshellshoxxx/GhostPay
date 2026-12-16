import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import { getSessionBackup, subscribeSessionBackup } from '../lib/session';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { useApp } from '../state';
import { Notice } from './Common';
import { displayMessage } from '../lib/errors';
import { checkStorageHealth, requestPersistentStorage, type PersistRequestOutcome, type StorageHealth } from '../lib/storageHealth';
import { TagArchive, displayArchiveNote, type ArchiveExportResult } from './TagArchive';

type ItemStatus = 'notStarted' | 'done' | 'downloaded' | 'downloadedGaps' | 'downloadedUnverified' | 'deleted' | 'failed';

/** What the last tag archive export of one set of loaded keys did, with its details; kept here so leaving the view does not reset the checklist. */
let lastTagOutcome: { readonly session: unknown; readonly result: ArchiveExportResult; readonly at: number; /** Tags were deleted in this panel after the archive. */ readonly deleted: boolean } | undefined;

/**
 * What this browser reports about the durability and room of its storage for this site, and one explicit request to
 * keep it. This is deliberately not a checklist item: nothing here is a copy outside the browser, it never turns an item
 * Done and it says so. The browser is only read on load (persisted() and estimate()); persist() runs only when the
 * button is pressed, and the browser may agree, ask the person or refuse.
 */
function BrowserStorage(): ReactNode {
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const hintId = useId();
  const [health, setHealth] = useState<StorageHealth | undefined>();
  const [asking, setAsking] = useState(false);
  const [outcome, setOutcome] = useState<PersistRequestOutcome | undefined>();
  useEffect(() => { void checkStorageHealth().then(setHealth); }, []);

  const ask = (): void => {
    if (asking) return;
    setAsking(true);
    // A new question ends the last answer: the panel must not say it is waiting and still show an older refusal.
    setOutcome(undefined);
    void requestPersistentStorage().then((result) => { setOutcome(result.outcome); setHealth(result.health); setAsking(false); });
  };
  const label = { persistent: t('backup.storage.label.persistent'), notPersistent: t('backup.storage.label.notPersistent'), unsupported: t('backup.storage.label.unsupported') };
  const note = { persistent: t('backup.storage.persistent'), notPersistent: t('backup.storage.notPersistent'), unsupported: t('backup.storage.unsupported') };
  const answer = outcome === undefined ? undefined
    : { granted: t('backup.storage.requestGranted'), notGranted: t('backup.storage.requestDeclined'), unavailable: t('backup.storage.requestUnavailable') }[outcome];

  return (
    <section className="stack" aria-labelledby="backup-storage-h" data-testid="backup-storage">
      <h4 id="backup-storage-h">{t('backup.storage.heading')}</h4>
      <p>{t('backup.storage.notBackup')}</p>
      {health === undefined ? <p>{t('backup.storage.checking')}</p> : (
        <>
          <p><strong role="status" data-status={health.persistence}>{label[health.persistence]}</strong>: {note[health.persistence]}</p>
          {health.lowHeadroom && <p><strong role="status" data-status="lowHeadroom">{t('backup.storage.label.lowHeadroom')}</strong>: {t('backup.storage.lowHeadroom', { percent: health.usedPercent ?? 100 })}</p>}
          {health.persistence !== 'persistent' && health.canRequestPersistence && (
            <>
              <button type="button" className="btn" disabled={asking} aria-describedby={hintId} onClick={ask}>{t('backup.storage.request')}</button>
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

/**
 * Full profile only: one guided checklist for the two things that need a copy outside this tab, the seller keys and the
 * client tags. Keys are "done" only when the session reports a copy outside this tab (downloaded keystore, imported keys
 * or saved vault), made with the keystore form of this same view. The tag item never says "done": the tags can change
 * afterwards, here or in another tab, and nothing here can see that without unlocking them. It states facts instead: what
 * the last archive held and when, that later changes are not in it, and what is missing or failed. It adds no cryptography
 * and copies no form. The lean profile never imports this module (App.tsx only), so it keeps just the keystore backup.
 */
export function BackupPanel(): ReactNode {
  const app = useApp();
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const backup = useSyncExternalStore(subscribeSessionBackup, getSessionBackup);
  const [tagResult, setTagResult] = useState(lastTagOutcome);
  // Keys that replaced the ones an outcome belongs to also end it.
  useEffect(() => {
    if (lastTagOutcome !== undefined && lastTagOutcome.session !== app.session) {
      lastTagOutcome = undefined;
      setTagResult(undefined);
    }
  }, [app.session]);

  if (app.session === undefined) return <TagArchive />;

  const tags = tagResult !== undefined && tagResult.session === app.session ? tagResult : undefined;
  const result = tags?.result;
  // A download alone is not Done: nothing proves the file reached the disk until it is verified (GP-PAGES-02).
  const keyStatus: ItemStatus = backup?.verified === true ? 'done' : backup?.backedUp === true ? 'downloadedUnverified' : 'notStarted';
  const tagStatus: ItemStatus = result === undefined ? 'notStarted'
    : !result.ok ? 'failed'
    : tags?.deleted === true && result.recordCount > 0 ? 'deleted'
    : result.gaps ? 'downloadedGaps' : 'downloaded';
  const time = tags === undefined ? '' : new Date(tags.at).toLocaleString();
  const tagNote = result === undefined ? t('backup.tags.notStarted')
    : !result.ok ? t('backup.tags.failed', { reason: displayMessage(result.message, t) })
    : tagStatus === 'deleted' ? t('backup.tags.deleted', { count: result.recordCount })
    : result.gaps ? t('backup.tags.partial', { time, count: result.recordCount })
    : result.history ? t('backup.tags.archived', { time, count: result.recordCount })
    : t('backup.tags.archivedNoHistory', { time, count: result.recordCount });
  const label = {
    notStarted: t('backup.status.notStarted'),
    done: t('backup.status.done'),
    downloaded: t('backup.status.downloaded'),
    downloadedGaps: t('backup.status.downloadedGaps'),
    downloadedUnverified: t('backup.status.downloadedUnverified'),
    deleted: t('backup.status.deleted'),
    failed: t('backup.status.failed'),
  };
  const status = (s: ItemStatus, note: string): ReactNode => <p><strong role="status" data-status={s}>{label[s]}</strong>: {note}</p>;

  const goToKeystore = (): void => {
    const heading = document.getElementById('keystore-backup-h');
    heading?.scrollIntoView?.({ block: 'start' });
    heading?.focus();
  };

  return (
    <section className="panel" aria-labelledby="backup-panel-h" data-testid="backup-panel">
      <h3 id="backup-panel-h">{t('backup.title')}</h3>
      <Notice kind="warn">{t('backup.intro')}</Notice>
      <ol className="stack">
        <li data-testid="backup-item-keys">
          <p><strong>{t('backup.keys.heading')}</strong></p>
          {status(keyStatus, keyStatus === 'done' ? t('backup.keys.done') : keyStatus === 'downloadedUnverified' ? t('backup.keys.unverified') : t('backup.keys.notStarted'))}
          <button type="button" className="btn" onClick={goToKeystore}>{t('backup.keys.go')}</button>
        </li>
        <li data-testid="backup-item-tags">
          <p><strong>{t('backup.tags.heading')}</strong></p>
          {status(tagStatus, tagNote)}
          {result?.ok === true && result.notes.length > 0 && <ul>{result.notes.map((note) => <li key={note.key}>{displayArchiveNote(note, i18n ?? SOURCE_TRANSLATOR)}</li>)}</ul>}
          <TagArchive
            onExport={(next) => { lastTagOutcome = { session: app.session, result: next, at: Date.now(), deleted: false }; setTagResult(lastTagOutcome); }}
            onTagsWiped={() => {
              if (lastTagOutcome !== undefined) { lastTagOutcome = { ...lastTagOutcome, deleted: true }; setTagResult(lastTagOutcome); }
            }}
          />
        </li>
      </ol>
      <BrowserStorage />
    </section>
  );
}
