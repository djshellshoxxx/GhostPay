// A browser process may cache localStorage independently of other tabs. IndexedDB provides an authoritative snapshot.
const DATABASE = 'ghostpay-wallet-attempt-journal';
const STORE = 'journal';
const SNAPSHOT = 'snapshot';
const SWEEP = 'sweep-attempts';
const DISMISSED = 'dismissed-payments';
const OPEN_TIMEOUT_MS = 10_000;

function openJournal(requireGuards = false): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // Keep v1 while the snapshot alone suffices. Before the first dismissal/import, upgrade in
    // place so older clients opening version 1 cannot pay without seeing the second row.
    const request = requireGuards ? indexedDB.open(DATABASE, 2) : indexedDB.open(DATABASE);
    let settled = false;
    const refuse = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('wallet attempt database unavailable'));
    };
    request.onupgradeneeded = (event) => {
      if (settled) request.transaction?.abort();
      else if (event?.oldVersion === 0 || (event === undefined && !request.result.objectStoreNames.contains(STORE))) {
        request.result.createObjectStore(STORE);
      } else if (!request.result.objectStoreNames.contains(STORE)) request.transaction?.abort();
    };
    // During v1->v2 upgrade, another in-flight v1 handle may close shortly; wait up to OPEN_TIMEOUT_MS.
    request.onblocked = () => { if (!requireGuards) refuse(); };
    request.onerror = refuse;
    // An open that never answers must not hold the cross-tab journal lock forever (QA-6).
    const timer = setTimeout(refuse, OPEN_TIMEOUT_MS);
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      if (settled || db.version > 2) {
        db.close();
        refuse();
        return;
      }
      settled = true;
      db.onversionchange = () => { db.close(); };
      resolve(db);
    };
  });
}

export async function enablePaymentGuards(): Promise<void> {
  (await openJournal(true)).close();
}

interface JournalCopies { readonly snapshot: unknown; readonly dismissed: unknown }

type JournalKey = typeof SNAPSHOT | typeof SWEEP;

/** One transaction, one sweep row or both payment rows. get() alone cannot distinguish a stored undefined from a missing key. */
function readCopies(tx: IDBTransaction, receive: (copies: JournalCopies) => void, key: JournalKey = SNAPSHOT): void {
  const store = tx.objectStore(STORE);
  const keys = store.getAllKeys(undefined, 4);
  const snapshot = store.get(key);
  const dismissed = key === SNAPSHOT ? store.get(DISMISSED) : undefined;
  const last = dismissed ?? snapshot;
  last.onsuccess = () => {
    if (keys.result.some((row) => row !== SNAPSHOT && row !== DISMISSED && row !== SWEEP)) {
      tx.abort();
      return;
    }
    // Null is invalid persisted data. Only a genuinely missing key maps to undefined.
    receive({
      snapshot: keys.result.includes(key) ? snapshot.result ?? null : undefined,
      dismissed: dismissed !== undefined && keys.result.includes(DISMISSED) ? dismissed.result ?? null : undefined,
    });
  };
}

type JournalUpdate<T> = (saved: unknown, dismissed: unknown) => { readonly result: T; readonly snapshot: string; readonly dismissed?: string };

export function updateJournalSnapshot<T>(update: JournalUpdate<T>): Promise<{ readonly result: T; readonly snapshot: string }> {
  return updateRow(SNAPSHOT, update);
}

/** Sweep locks use an independent row in the existing browser journal. Never change payment guard data. */
export function updateSweepSnapshot<T>(
  update: (saved: unknown) => { readonly result: T; readonly snapshot: string },
): Promise<{ readonly result: T; readonly snapshot: string }> {
  return updateRow(SWEEP, update);
}

async function updateRow<T>(
  key: JournalKey,
  update: JournalUpdate<T>,
): Promise<{ readonly result: T; readonly snapshot: string }> {
  const db = await openJournal();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' });
      const store = tx.objectStore(STORE);
      let updated: ReturnType<typeof update> | undefined;
      let failure: Error | undefined;
      tx.onabort = () => { reject(failure ?? new Error('wallet attempt snapshot unavailable')); };
      tx.oncomplete = () => {
        if (updated === undefined) reject(new Error('wallet attempt snapshot unavailable'));
        else resolve(updated);
      };
      readCopies(tx, ({ snapshot, dismissed }) => {
        try {
          updated = update(snapshot, dismissed);
          if (updated.dismissed !== undefined && (key !== SNAPSHOT || db.version < 2)) throw new Error('wallet attempt guards require version 2');
          if (updated.snapshot !== snapshot) store.put(updated.snapshot, key);
          if (updated.dismissed !== undefined && updated.dismissed !== dismissed) store.put(updated.dismissed, DISMISSED);
        } catch (error) {
          failure = error instanceof Error ? error : new Error('wallet attempt snapshot unavailable');
          tx.abort();
        }
      }, key);
    });
  } finally {
    db.close();
  }
}

/** Opens the journal database without creating it: `undefined` when it does not exist (its creation is aborted). */
function openExistingJournal(): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE);
    let absent = false;
    let settled = false;
    const refuse = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('wallet attempt database unavailable'));
    };
    // An open that never settles must not hold diagnostics indefinitely or leak a late handle.
    const timer = setTimeout(refuse, OPEN_TIMEOUT_MS);
    request.onupgradeneeded = () => { absent = true; request.transaction?.abort(); };
    request.onblocked = refuse;
    request.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (absent) resolve(undefined);
      else reject(new Error('wallet attempt database unavailable'));
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      if (settled || absent) {
        request.result.close();
        if (!settled) { settled = true; resolve(undefined); }
      } else {
        settled = true;
        request.result.onversionchange = () => { request.result.close(); };
        resolve(request.result);
      }
    };
  });
}

/** Read-only view of the committed snapshot for diagnostics: never creates the database, writes, or modifies state. */
export async function readJournalCopies(key: JournalKey = SNAPSHOT): Promise<JournalCopies> {
  const db = await openExistingJournal();
  if (db === undefined) return { snapshot: undefined, dismissed: undefined };
  try {
    if (db.version > 2 || !db.objectStoreNames.contains(STORE)) throw new Error('wallet attempt database unavailable');
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      let value: JournalCopies | undefined;
      readCopies(tx, (copies) => { value = copies; }, key);
      tx.oncomplete = () => {
        if (value === undefined) reject(new Error('wallet attempt snapshot unavailable'));
        else resolve(value);
      };
      tx.onabort = tx.onerror = () => { reject(new Error('wallet attempt snapshot unavailable')); };
    });
  } finally {
    db.close();
  }
}

export async function readJournalSnapshot(): Promise<unknown> {
  return (await readJournalCopies()).snapshot;
}
