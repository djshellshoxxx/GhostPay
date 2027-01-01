import { vi } from 'vitest';
import type { RailgunRecoveryInventory } from '@ghostpay/settlement-railgun';
import type { LossReport } from './vault';

/**
 * In-memory IndexedDB, localStorage and Web Locks for the storage tests (node has none of them). `src/test/memoryIndexedDb.ts`
 * covers string keys only; the vault needs binary keys, structured clones, faults, raw access and blocked deletes.
 * Transactions of one database run one after the other, in the order they were made. So do its open and delete requests: an
 * open that comes after a blocked delete waits for it, without any event, as in a browser.
 */
type Handler = ((event?: unknown) => void) | null;
type Key = string | Uint8Array;
export type RawStore = Map<string, { key: Key; value: unknown }>;
export interface RawDb { version: number; stores: Map<string, RawStore> }
export interface PutOp { readonly db: string; readonly store: string; /** 0 for the first put of the transaction. */ readonly index: number }

interface FakeRequest { result: unknown; error: DOMException | null; onsuccess: Handler; onerror: Handler }
interface Connection { closed: boolean; running: number; onversionchange: Handler; onclose: Handler; onIdle: (() => void)[] }

const tick = (run: () => void): void => { setImmediate(run); };
const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
export const keyId = (key: Key): string => (typeof key === 'string' ? `s:${key}` : `b:${toHex(key)}`);
const toKey = (key: unknown): Key => {
  if (typeof key === 'string') return key;
  if (key instanceof Uint8Array) return new Uint8Array(key);
  throw new DOMException('Only string and byte keys are supported here.', 'DataError');
};
const request = (): FakeRequest => ({ result: undefined, error: null, onsuccess: null, onerror: null });
const copyStores = (stores: Map<string, RawStore>): Map<string, RawStore> =>
  new Map([...stores].map(([name, rows]) => [name, new Map([...rows].map(([id, r]) => [id, { key: r.key, value: structuredClone(r.value) }]))]));

export class FakeIndexedDb {
  public readonly databases = new Map<string, RawDb>();
  /** Called before each put. Throw a DOMException to make the put fail, which aborts the transaction. */
  public onPut: ((op: PutOp) => void) | null = null;
  /** Called when a readwrite transaction would commit. Throw a DOMException to abort it instead. */
  public onCommit: ((db: string) => void) | null = null;
  /** Options of every transaction, in order. */
  public readonly transactions: { mode: string; options: unknown; scope: readonly string[] }[] = [];
  /** Names passed to open(), in order. */
  public readonly opened: string[] = [];
  private readonly connections = new Map<string, Set<Connection>>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly requests = new Map<string, Promise<void>>();

  public install(): this {
    vi.stubGlobal('indexedDB', this.factory());
    return this;
  }

  public raw(name: string): RawDb {
    const db = this.databases.get(name);
    if (db === undefined) throw new Error(`no database ${name}`);
    return db;
  }

  public rows(name: string, store: string): RawStore {
    const rows = this.raw(name).stores.get(store);
    if (rows === undefined) throw new Error(`no store ${store}`);
    return rows;
  }

  public snapshot(name: string): RawDb {
    const db = this.raw(name);
    return { version: db.version, stores: copyStores(db.stores) };
  }

  public restore(name: string, copy: RawDb): void {
    const db = this.raw(name);
    db.version = copy.version;
    db.stores = copyStores(copy.stores);
  }

  /** Every connection of `name` is closed by the browser. */
  public loseConnections(name: string): void {
    for (const c of this.connections.get(name) ?? []) { c.closed = true; c.onclose?.(); }
    this.connections.delete(name);
  }

  /** A connection that ignores `versionchange`, like a page that keeps its database open. */
  public holdOpen(name: string): () => void {
    const c: Connection = { closed: false, running: 0, onversionchange: null, onclose: null, onIdle: [] };
    this.register(name, c);
    return () => { this.close(name, c); };
  }

  private register(name: string, c: Connection): void {
    const all = this.connections.get(name) ?? new Set<Connection>();
    all.add(c);
    this.connections.set(name, all);
  }

  private close(name: string, c: Connection): void {
    c.closed = true;
    const gone = (): void => {
      this.connections.get(name)?.delete(c);
      for (const run of c.onIdle.splice(0)) run();
    };
    if (c.running === 0) gone();
    else c.onIdle.unshift(gone);
  }

  private factory(): IDBFactory {
    const fake = {
      open: (name: string, version?: number) => this.open(name, version),
      deleteDatabase: (name: string) => this.remove(name),
    };
    return fake as unknown as IDBFactory;
  }

  /** Runs an open or delete request of `name` when every earlier one has ended. */
  private inOrder(name: string, run: (end: () => void) => void): void {
    const previous = this.requests.get(name) ?? Promise.resolve();
    this.requests.set(name, new Promise((end) => { void previous.then(() => { tick(() => { run(end); }); }); }));
  }

  private open(name: string, version = 1): unknown {
    this.opened.push(name);
    const req = { ...request(), onupgradeneeded: null as Handler, onblocked: null as Handler, transaction: null as { abort(): void } | null };
    this.inOrder(name, (end) => {
      const existing = this.databases.get(name);
      if (existing !== undefined && existing.version > version) {
        end();
        req.error = new DOMException('The stored version is higher.', 'VersionError');
        req.onerror?.();
        return;
      }
      if (existing !== undefined && existing.version === version) {
        end();
        req.result = this.connect(name, existing, () => false);
        req.onsuccess?.();
        return;
      }
      const draft: RawDb = { version, stores: copyStores(existing?.stores ?? new Map<string, RawStore>()) };
      let upgrading = true;
      let aborted = false;
      const db = this.connect(name, draft, () => upgrading) as { close(): void };
      req.result = db;
      req.transaction = { abort: () => { aborted = true; } };
      req.onupgradeneeded?.({ oldVersion: existing?.version ?? 0, newVersion: version });
      tick(() => {
        end();
        upgrading = false;
        req.transaction = null;
        if (aborted) {
          db.close(); // as a browser does with a connection whose upgrade was aborted
          req.result = undefined;
          req.error = new DOMException('The upgrade was aborted.', 'AbortError');
          req.onerror?.();
          return;
        }
        this.databases.set(name, draft);
        req.onsuccess?.();
      });
    });
    return req;
  }

  private remove(name: string): unknown {
    const req = { ...request(), onblocked: null as Handler };
    this.inOrder(name, (end) => {
      const open = [...(this.connections.get(name) ?? [])];
      for (const c of open) if (!c.closed) c.onversionchange?.();
      const finish = (): void => {
        if ((this.connections.get(name)?.size ?? 0) > 0) return;
        this.databases.delete(name);
        end();
        tick(() => { req.onsuccess?.(); });
      };
      const waiting = this.connections.get(name)?.size ?? 0;
      if (waiting === 0) { finish(); return; }
      if (open.some((c) => !c.closed)) req.onblocked?.();
      for (const c of open) c.onIdle.push(finish);
    });
    return req;
  }

  private connect(name: string, db: RawDb, upgrading: () => boolean): unknown {
    const c: Connection = { closed: false, running: 0, onversionchange: null, onclose: null, onIdle: [] };
    this.register(name, c);
    const self = this as FakeIndexedDb;
    return {
      objectStoreNames: { contains: (store: string) => db.stores.has(store) },
      createObjectStore: (store: string) => {
        if (!upgrading()) throw new DOMException('Not in a version change.', 'InvalidStateError');
        db.stores.set(store, new Map());
        return {};
      },
      transaction: (scope: string | readonly string[], mode = 'readonly', options?: unknown) => {
        if (c.closed) throw new DOMException('The connection is closing.', 'InvalidStateError');
        const names = typeof scope === 'string' ? [scope] : [...scope];
        self.transactions.push({ mode, options, scope: names });
        return self.transaction(name, db, c, names, mode);
      },
      close: () => { self.close(name, c); },
      set onversionchange(h: Handler) { c.onversionchange = h; },
      get onversionchange(): Handler { return c.onversionchange; },
      set onclose(h: Handler) { c.onclose = h; },
      get onclose(): Handler { return c.onclose; },
    };
  }

  private transaction(name: string, db: RawDb, c: Connection, scope: readonly string[], mode: string): unknown {
    for (const store of scope) if (!db.stores.has(store)) throw new DOMException(`No object store ${store}`, 'NotFoundError');
    const queue: (() => void)[] = [];
    let state: 'waiting' | 'running' | 'done' = 'waiting';
    let before = new Map<string, RawStore>();
    let puts = 0;
    let release = (): void => undefined;
    const tx = { oncomplete: null as Handler, onabort: null as Handler, onerror: null as Handler, error: null as DOMException | null, objectStore: undefined as unknown as (store: string) => unknown, abort: (): void => undefined };
    c.running += 1;
    const end = (): void => {
      state = 'done';
      c.running -= 1;
      if (c.running === 0) for (const run of c.onIdle.splice(0)) run();
      release();
    };
    const abort = (error: DOMException | null): void => {
      if (state === 'done') throw new DOMException('The transaction has finished.', 'InvalidStateError');
      for (const [store, rows] of before) db.stores.set(store, rows);
      tx.error = error;
      end();
      tick(() => { tx.onabort?.(); });
    };
    const pump = (): void => {
      tick(() => {
        if (state !== 'running') return;
        const next = queue.shift();
        if (next !== undefined) { next(); pump(); return; }
        if (mode === 'readwrite') {
          try { this.onCommit?.(name); } catch (e) { abort(e as DOMException); return; }
        }
        end();
        tx.oncomplete?.();
      });
    };
    const enqueue = (run: () => unknown): FakeRequest => {
      if (state === 'done') throw new DOMException('The transaction has finished.', 'TransactionInactiveError');
      const req = request();
      queue.push(() => {
        try {
          req.result = run();
        } catch (e) {
          req.error = e as DOMException;
          req.onerror?.();
          tx.onerror?.();
          if (state === 'running') abort(req.error);
          return;
        }
        req.onsuccess?.();
      });
      return req;
    };
    tx.abort = () => { abort(null); };
    tx.objectStore = (store) => {
      if (!scope.includes(store)) throw new DOMException(`No object store ${store} in this transaction`, 'NotFoundError');
      const rows = (): RawStore => db.stores.get(store) as RawStore;
      const sorted = (): { key: Key; value: unknown }[] => [...rows()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, r]) => r);
      return {
        get: (key: unknown) => { const k = toKey(key); return enqueue(() => structuredClone(rows().get(keyId(k))?.value)); },
        getAll: () => enqueue(() => sorted().map((r) => structuredClone(r.value))),
        // A browser returns byte keys as ArrayBuffer.
        getAllKeys: () => enqueue(() => sorted().map((r) => (typeof r.key === 'string' ? r.key : new Uint8Array(r.key).buffer))),
        put: (value: unknown, key: unknown) => {
          if (mode !== 'readwrite') throw new DOMException('The transaction is read-only.', 'ReadOnlyError');
          const k = toKey(key);
          const v: unknown = structuredClone(value);
          return enqueue(() => {
            this.onPut?.({ db: name, store, index: puts++ });
            rows().set(keyId(k), { key: k, value: v });
            return k;
          });
        },
      };
    };
    const previous = this.chains.get(name) ?? Promise.resolve();
    this.chains.set(name, new Promise((resolve) => { release = resolve; }));
    void previous.then(() => {
      if (state === 'done') return;
      state = 'running';
      before = new Map(scope.map((store) => [store, new Map(db.stores.get(store))]));
      pump();
    });
    return tx;
  }
}

export interface FakeStorage extends Storage { readonly map: Map<string, string>; failRead: boolean; failWrite: DOMException | null }

/** `localStorage` with faults. */
export function installLocalStorage(): FakeStorage {
  const map = new Map<string, string>();
  const store = {
    map, failRead: false, failWrite: null as DOMException | null,
    getItem: (k: string) => { if (store.failRead) throw new DOMException('refused', 'SecurityError'); return map.get(k) ?? null; },
    setItem: (k: string, v: string) => { if (store.failWrite !== null) throw store.failWrite; map.set(k, v); },
    removeItem: (k: string) => { if (store.failWrite !== null) throw store.failWrite; map.delete(k); },
  };
  vi.stubGlobal('localStorage', store);
  return store as unknown as FakeStorage;
}

/** `navigator.locks` with `ifAvailable`, shared by every "tab" of the test, plus a way to take a lock away. */
export function installLocks(): { readonly held: Set<string>; steal(name: string): void } {
  const held = new Set<string>();
  const lost = new Map<string, (e: unknown) => void>();
  const locks = {
    request: async (name: string, options: { ifAvailable?: boolean }, callback: (lock: { name: string } | null) => Promise<unknown>): Promise<unknown> => {
      if (options.ifAvailable !== true) throw new Error('only ifAvailable requests are supported here');
      if (held.has(name)) return callback(null);
      held.add(name);
      const stolen = new Promise<never>((_resolve, reject) => { lost.set(name, reject); });
      try {
        return await Promise.race([callback({ name }), stolen]);
      } finally {
        held.delete(name);
      }
    },
  };
  vi.stubGlobal('navigator', { locks });
  return { held, steal: (name) => { lost.get(name)?.(new DOMException('The lock was stolen.', 'AbortError')); } };
}

/** Every byte and string of a database, as hex, text and JSON, to search for plaintext. */
export function dump(db: RawDb): string {
  const parts: string[] = [];
  const walk = (v: unknown): void => {
    if (v instanceof ArrayBuffer) { walk(new Uint8Array(v)); return; }
    if (v instanceof Uint8Array) { parts.push(toHex(v), new TextDecoder('latin1').decode(v)); return; }
    if (typeof v === 'object' && v !== null) { for (const [k, x] of Object.entries(v)) { parts.push(k); walk(x); } return; }
    parts.push(String(v));
  };
  for (const [name, rows] of db.stores) { parts.push(name); for (const r of rows.values()) { walk(r.key); walk(r.value); } }
  return parts.join('\n');
}

/** The parts of a `restoreRailgunWallet` report the vault reads, for a loss the user accepted just now. */
export function acceptedReport(over: Partial<LossReport> = {}, next: Partial<RailgunRecoveryInventory> = {}): LossReport {
  return {
    phase: 'restored', journalCoverage: 'lost', journalLossAccepted: true, ...over,
    nextInventory: { journalCoverage: 'lost', journalRecordCount: 0, journalLossAcceptance: { acceptedAt: Math.floor(Date.now() / 1000), intents: [] }, ...next },
  } as LossReport;
}
/** Stands in for the recovery module's `encodeInventory`. */
export const encodeStub = (inventory: RailgunRecoveryInventory): Promise<Uint8Array> => Promise.resolve(new TextEncoder().encode(`next ${JSON.stringify(inventory)}`));

/** Real PBKDF2 with one iteration. Only for suites that open hundreds of vaults; the cost is checked elsewhere. */
export function cheapPassphraseKdf(): void {
  const subtle = globalThis.crypto.subtle;
  const real = subtle.deriveKey.bind(subtle);
  vi.spyOn(subtle, 'deriveKey').mockImplementation((algorithm, ...rest) => {
    const a = algorithm as Pbkdf2Params;
    return real(a.name === 'PBKDF2' ? { ...a, iterations: 1 } : algorithm, ...rest);
  });
}
