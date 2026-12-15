// A browser process may cache localStorage independently of other tabs. IndexedDB provides an authoritative snapshot.
const DATABASE = 'ghostpay-wallet-attempt-journal';
const STORE = 'journal';
const SNAPSHOT = 'snapshot';
const OPEN_TIMEOUT_MS = 10_000;

function openJournal(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    let failed = false;
    const refuse = (): void => {
      failed = true;
      reject(new Error('wallet attempt database unavailable'));
    };
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
    request.onblocked = refuse;
    request.onerror = refuse;
    // An open that never answers must not hold the cross-tab journal lock forever (QA-6).
    const timer = setTimeout(refuse, OPEN_TIMEOUT_MS);
    request.onsuccess = () => {
      clearTimeout(timer);
      if (failed) request.result.close();
      else resolve(request.result);
    };
  });
}

export async function updateJournalSnapshot<T>(
  update: (saved: unknown) => { readonly result: T; readonly snapshot: string },
): Promise<{ readonly result: T; readonly snapshot: string }> {
  const db = await openJournal();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' });
      const store = tx.objectStore(STORE);
      const read = store.get(SNAPSHOT);
      let updated: ReturnType<typeof update> | undefined;
      let failure: Error | undefined;
      tx.onabort = () => { reject(failure ?? new Error('wallet attempt snapshot unavailable')); };
      tx.oncomplete = () => {
        if (updated === undefined) reject(new Error('wallet attempt snapshot unavailable'));
        else resolve(updated);
      };
      read.onsuccess = () => {
        try {
          updated = update(read.result);
          if (updated.snapshot !== read.result) store.put(updated.snapshot, SNAPSHOT);
        } catch (error) {
          failure = error instanceof Error ? error : new Error('wallet attempt snapshot unavailable');
          tx.abort();
        }
      };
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
        resolve(request.result);
      }
    };
  });
}

/** Read-only view of the committed snapshot for diagnostics: never creates the database, writes, or modifies state. */
export async function readJournalSnapshot(): Promise<unknown> {
  const db = await openExistingJournal();
  if (db === undefined) return undefined;
  if (!db.objectStoreNames.contains(STORE)) { db.close(); return undefined; }
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const read = tx.objectStore(STORE).get(SNAPSHOT);
      let value: unknown;
      read.onsuccess = () => { value = read.result; };
      tx.oncomplete = () => { resolve(value); };
      tx.onabort = tx.onerror = () => { reject(new Error('wallet attempt snapshot unavailable')); };
    });
  } finally {
    db.close();
  }
}
