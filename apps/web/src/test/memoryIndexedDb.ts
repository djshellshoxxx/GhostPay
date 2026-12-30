type Handler = (() => void) | null;

interface Database {
  readonly version: number;
  /** Records by key; the adapters under test use string keys only. */
  readonly stores: Map<string, Map<string, unknown>>;
}

interface Request<T> {
  result: T | undefined;
  error: { readonly name: string } | null;
  onsuccess: Handler;
  onerror: Handler;
}

interface Cursor {
  readonly key: string;
  readonly value: unknown;
  update(value: unknown): Request<IDBValidKey>;
  continue(): void;
}

interface Transaction {
  oncomplete: Handler;
  onerror: Handler;
  onabort: Handler;
  objectStore(name: string): {
    get(key: IDBValidKey): Request<unknown>;
    put(value: unknown, key: IDBValidKey): Request<IDBValidKey>;
    delete(key: IDBValidKey): Request<undefined>;
    getAllKeys(): Request<IDBValidKey[]>;
    openCursor(range?: IDBKeyRange): Request<Cursor | null>;
  };
  abort(): void;
}

const later = (run: () => void): void => { setTimeout(run, 0); };

function stringKey(key: IDBValidKey): string {
  if (typeof key !== 'string') throw new DOMException('Only string keys are supported here.', 'DataError');
  return key;
}

/** The string-key bounds used by the production prefix invalidator. */
export const memoryKeyRange = {
  bound(lower: IDBValidKey, upper: IDBValidKey, lowerOpen = false, upperOpen = false): IDBKeyRange {
    const first = stringKey(lower); const last = stringKey(upper);
    if (first > last || (first === last && (lowerOpen || upperOpen))) throw new DOMException('Invalid key range.', 'DataError');
    return {
      lower: first, upper: last, lowerOpen, upperOpen,
      includes: (key: IDBValidKey): boolean => {
        const value = stringKey(key);
        return (lowerOpen ? value > first : value >= first) && (upperOpen ? value < last : value <= last);
      },
    };
  },
};

/**
 * In-memory IndexedDB for tests that run a real storage adapter (jsdom and node have none): versioned opens whose upgrade
 * can be aborted (a database created that way is not kept), object stores with out-of-line keys, and transactions whose
 * get, put, getAllKeys and forward cursor requests run in order on later tasks and then commit, or roll back on abort.
 * Cursor updates share that transaction, including rollback when a later replacement fails. It covers what
 * IdbReconciliationVaultStore and storedHistoryChains call, plus deleteDatabase and databases() for the browser
 * self-check's temporary probe database, nothing more.
 */
export function memoryIndexedDb(): IDBFactory {
  const databases = new Map<string, Database>();

  const transaction = (db: Database, scope: string | readonly string[], mode: IDBTransactionMode = 'readonly'): Transaction => {
    const names = typeof scope === 'string' ? [scope] : [...scope];
    for (const name of names) if (!db.stores.has(name)) throw new DOMException(`No object store ${name}`, 'NotFoundError');
    // Writes go to the live records; abort restores these copies.
    const before = new Map(names.map((name) => [name, new Map(db.stores.get(name))]));
    const queue: (() => void)[] = [];
    let finished = false;
    let pumping = false;
    const pump = (): void => {
      if (pumping) return;
      pumping = true;
      later(() => {
        pumping = false;
        if (finished) return;
        const next = queue.shift();
        if (next !== undefined) { next(); pump(); return; }
        finished = true;
        tx.oncomplete?.();
      });
    };
    const enqueue = <T>(req: Request<T>, run: () => T): void => {
      if (finished) throw new DOMException('The transaction has finished.', 'TransactionInactiveError');
      queue.push(() => {
        try { req.result = run(); req.onsuccess?.(); }
        catch (error) {
          req.error = { name: error instanceof Error ? error.name : 'UnknownError' };
          try { req.onerror?.(); tx.onerror?.(); } finally { tx.abort(); }
        }
      });
      pump();
    };
    const request = <T>(run: () => T): Request<T> => {
      const req: Request<T> = { result: undefined, error: null, onsuccess: null, onerror: null };
      enqueue(req, run);
      return req;
    };
    const tx: Transaction = {
      oncomplete: null,
      onerror: null,
      onabort: null,
      objectStore: (name) => {
        const records = db.stores.get(name);
        if (records === undefined || !names.includes(name)) throw new DOMException(`No object store ${name} in this transaction`, 'NotFoundError');
        const writable = (): void => { if (mode === 'readonly') throw new DOMException('The transaction is read-only.', 'ReadOnlyError'); };
        return {
          get: (key) => { const id = stringKey(key); return request(() => records.get(id)); },
          put: (value, key) => { writable(); const id = stringKey(key); return request(() => { records.set(id, value); return id; }); },
          delete: (key) => { writable(); const id = stringKey(key); return request(() => { records.delete(id); return undefined; }); },
          // IndexedDB orders string keys by code unit, as < does.
          getAllKeys: () => request(() => [...records.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))),
          openCursor: (range) => {
            const req: Request<Cursor | null> = { result: undefined, error: null, onsuccess: null, onerror: null };
            let previous: string | undefined;
            const next = (): Cursor | null => {
              const key = [...records.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
                .find((candidate) => (previous === undefined || candidate > previous) && (range === undefined || range.includes(candidate)));
              if (key === undefined) return null;
              previous = key;
              let current = true;
              const check = (): void => {
                if (!current) throw new DOMException('The cursor is advancing.', 'InvalidStateError');
              };
              return {
                key, value: records.get(key),
                update: (value) => { check(); writable(); return request(() => { records.set(key, value); return key; }); },
                continue: () => { check(); current = false; enqueue(req, next); },
              };
            };
            enqueue(req, next);
            return req;
          },
        };
      },
      abort: () => {
        if (finished) return;
        finished = true;
        for (const [name, copy] of before) {
          const live = db.stores.get(name);
          live?.clear();
          for (const [key, value] of copy) live?.set(key, value);
        }
        later(() => { tx.onabort?.(); });
      },
    };
    pump();
    return tx;
  };

  const connect = (db: Database, upgrading: () => boolean): unknown => ({
    get version(): number { return db.version; },
    objectStoreNames: { contains: (name: string) => db.stores.has(name) },
    createObjectStore: (name: string) => {
      if (!upgrading()) throw new DOMException('Not in a version change.', 'InvalidStateError');
      db.stores.set(name, new Map());
      return {};
    },
    transaction: (scope: string | readonly string[], mode?: IDBTransactionMode) => transaction(db, scope, mode),
    close: () => undefined,
    onversionchange: null,
  });

  const factory = {
    open: (name: string, version?: number) => {
      const req: Request<unknown> & { transaction: { abort: () => void } | null; onupgradeneeded: Handler; onblocked: Handler } = {
        result: undefined, error: null, onsuccess: null, onerror: null, transaction: null, onupgradeneeded: null, onblocked: null,
      };
      later(() => {
        const existing = databases.get(name);
        const target = version ?? existing?.version ?? 1;
        if (existing !== undefined && target < existing.version) { req.error = { name: 'VersionError' }; req.onerror?.(); return; }
        if (existing !== undefined && target === existing.version) { req.result = connect(existing, () => false); req.onsuccess?.(); return; }
        // A version change works on a copy that is kept only if its upgrade is not aborted.
        const draft: Database = { version: target, stores: new Map([...(existing?.stores ?? [])].map(([store, records]) => [store, new Map(records)])) };
        let upgrading = true;
        let aborted = false;
        req.result = connect(draft, () => upgrading);
        req.transaction = { abort: () => { aborted = true; } };
        req.onupgradeneeded?.();
        later(() => {
          upgrading = false;
          req.transaction = null;
          if (aborted) { req.result = undefined; req.error = { name: 'AbortError' }; req.onerror?.(); return; }
          databases.set(name, draft);
          req.onsuccess?.();
        });
      });
      return req;
    },
    deleteDatabase: (name: string) => {
      const req: Request<undefined> & { onblocked: Handler } = { result: undefined, error: null, onsuccess: null, onerror: null, onblocked: null };
      later(() => { databases.delete(name); req.onsuccess?.(); });
      return req;
    },
    databases: () => Promise.resolve([...databases].map(([name, db]) => ({ name, version: db.version }))),
  };
  return factory as unknown as IDBFactory;
}
