import type { Page } from '@playwright/test';

// Changes to the storage of the app that something else makes: the browser, the user, a sync tool or a crash.
// The names are the ones of src/features/railgun/storage/idb.ts and anchor.ts.

export const APP_DB = 'ghostpay-railgun';
export const ENGINE_DB = 'ghostpay-railgun-engine';

/** Names of everything that RAILGUN keeps in this browser. */
export const railgunStores = (page: Page): Promise<string[]> => page.evaluate(async () => [
  ...(await indexedDB.databases()).map((d) => d.name ?? '').filter((n) => /railgun/i.test(n)), ...Object.keys(localStorage).filter((k) => /railgun/i.test(k)),
].sort());

/** Deletes one database. No tab may have it open. */
export const deleteDatabase = (page: Page, name: string): Promise<void> => page.evaluate((n) => new Promise<void>((resolve, reject) => {
  const r = indexedDB.deleteDatabase(n);
  r.onsuccess = () => { resolve(); };
  r.onerror = () => { reject(new Error('not deleted')); };
  r.onblocked = () => { reject(new Error('another tab has the database open')); };
}), name);

/** Copies the app database to another name, or back over the present one. All keys are out of line, so each row is one put. */
export const copyDatabase = (page: Page, from: string, to: string): Promise<number> => page.evaluate(async ([source, target]) => {
  const done = <T>(r: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
    r.onsuccess = () => { resolve(r.result); };
    r.onerror = () => { reject(new Error(r.error?.name ?? 'failed')); };
  });
  const old = await done(indexedDB.open(source));
  const names = [...old.objectStoreNames];
  const read = old.transaction(names, 'readonly');
  const rows = await Promise.all(names.map(async (name) => {
    const store = read.objectStore(name);
    const [keys, values] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
    return { name, keys, values: values as unknown[] };
  }));
  const { version } = old;
  old.close();
  await done(indexedDB.deleteDatabase(target));
  const opening = indexedDB.open(target, version);
  opening.onupgradeneeded = () => { for (const { name } of rows) opening.result.createObjectStore(name); };
  const copy = await done(opening);
  const write = copy.transaction(names, 'readwrite');
  for (const { name, keys, values } of rows) keys.forEach((key, i) => { write.objectStore(name).put(values[i], key); });
  await new Promise<void>((resolve, reject) => {
    write.oncomplete = () => { resolve(); };
    write.onabort = () => { reject(new Error('not copied')); };
  });
  copy.close();
  return rows.reduce((n, r) => n + r.keys.length, 0);
}, [from, to] as const);

/** Every row of the app database and the anchor as one text, so that two states can be compared. */
export const dumpApp = (page: Page): Promise<string> => page.evaluate(async (name) => {
  const done = <T>(r: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
    r.onsuccess = () => { resolve(r.result); };
    r.onerror = () => { reject(new Error(r.error?.name ?? 'failed')); };
  });
  const plain = (_: string, v: unknown): unknown => (v instanceof ArrayBuffer ? [...new Uint8Array(v)] : ArrayBuffer.isView(v) ? [...new Uint8Array(v.buffer, v.byteOffset, v.byteLength)] : v);
  const db = await done(indexedDB.open(name));
  const names = [...db.objectStoreNames];
  const tx = db.transaction(names, 'readonly');
  const rows = await Promise.all(names.map(async (n) => [n, await done(tx.objectStore(n).getAllKeys()), await done(tx.objectStore(n).getAll())]));
  db.close();
  return JSON.stringify([rows, Object.entries(localStorage).filter(([k]) => /railgun/i.test(k))], plain);
}, APP_DB);

/** Writes one row to a database of the test. Gives `ok` or the name of the error. */
export const tryWrite = (page: Page): Promise<string> => page.evaluate(() => new Promise<string>((resolve) => {
  const opening = indexedDB.open('drill-space', 1);
  opening.onupgradeneeded = () => { opening.result.createObjectStore('rows'); };
  opening.onerror = () => { resolve(opening.error?.name ?? 'failed'); };
  opening.onsuccess = () => {
    const db = opening.result;
    const tx = db.transaction('rows', 'readwrite', { durability: 'strict' });
    tx.objectStore('rows').put('x'.repeat(1000), 1);
    tx.oncomplete = () => { db.close(); resolve('ok'); };
    tx.onabort = () => { db.close(); resolve(tx.error?.name ?? 'aborted'); };
  };
}));
