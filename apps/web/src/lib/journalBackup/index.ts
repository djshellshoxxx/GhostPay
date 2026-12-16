import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { subscribeAttempts } from '../duplicateAttemptJournal';
import { createBrowserPorts } from './browserPorts';
import { createJournalBackupService, type JournalBackupService, type ServiceSnapshot } from './service';

let shared: JournalBackupService | undefined;
const starts = new WeakMap<JournalBackupService, Promise<void>>();

/** The one backup service of this page, built on first use so importing this module touches no storage. */
export function getJournalBackupService(): JournalBackupService {
  shared ??= createJournalBackupService(createBrowserPorts());
  return shared;
}

/** Reads the journal and adopts a stored marker once per service, however many callers ask. */
export function ensureJournalBackupStarted(service: JournalBackupService = getJournalBackupService()): Promise<void> {
  let started = starts.get(service);
  if (started === undefined) {
    started = service.start();
    starts.set(service, started);
  }
  return started;
}

/** The service's state for rendering. Starts the service on mount and re-reads the journal whenever any tab changes it. */
export function useJournalBackup(service: JournalBackupService = getJournalBackupService()): ServiceSnapshot {
  useEffect(() => {
    // The journal can change while nothing is mounted to listen, so every mount after the first re-reads it.
    const again = starts.has(service);
    const started = ensureJournalBackupStarted(service);
    if (again) void started.then(() => service.refresh());
    return subscribeAttempts(() => { void service.refresh(); });
  }, [service]);
  const subscribe = useCallback((listener: () => void) => service.subscribe(listener), [service]);
  const snapshot = useCallback(() => service.snapshot(), [service]);
  return useSyncExternalStore(subscribe, snapshot);
}
