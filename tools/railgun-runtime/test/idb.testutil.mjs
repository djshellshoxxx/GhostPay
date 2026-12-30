// Small in-memory IndexedDB for Node tests. It has only what store.mjs uses: versions, readwrite transactions that
// apply all or nothing, binary keys, and fault injection. The real IndexedDB runs in test/runtime.browser.test.mjs.
const keyBytes = (k) => (typeof k === 'string' ? `s:${k}` : `b:${Buffer.from(k instanceof ArrayBuffer ? new Uint8Array(k) : k).toString('hex')}`);

class Request {
  onsuccess = null; onerror = null; result = undefined; error = null;
}
const fire = (r, type) => r[`on${type}`]?.({ target: r });

class Tx {
  oncomplete = null; onabort = null; onerror = null; error = null;
  #db; #mode; #queue = []; #views = new Map(); #done = false; #fault;
  constructor(db, names, mode) {
    this.#db = db; this.#mode = mode;
    for (const n of names) this.#views.set(n, new Map(db.data.get(n)));
    this.#fault = db.factory.faults.shift?.() ?? null;
    if (mode === 'readwrite') db.factory.commits += 1;
    setImmediate(() => this.#run());
  }
  abort() {
    if (this.#done) return;
    this.#done = true;
    setImmediate(() => this.onabort?.({ target: this }));
  }
  objectStore(name) {
    const view = this.#views.get(name);
    if (view === undefined) throw new Error(`NotFoundError ${name}`);
    const push = (fn, write = false) => {
      if (this.#done) throw new DOMException('finished', 'TransactionInactiveError');
      if (write && this.#mode !== 'readwrite') throw new DOMException('readonly', 'ReadOnlyError');
      const r = new Request();
      this.#queue.push(() => { r.result = fn(); fire(r, 'success'); });
      return r;
    };
    const sorted = () => [...view.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    return {
      get: (k) => push(() => structuredClone(view.get(keyBytes(k))?.value)),
      getAll: () => push(() => sorted().map(([, e]) => structuredClone(e.value))),
      getAllKeys: () => push(() => sorted().map(([, e]) => structuredClone(e.key))),
      count: () => push(() => view.size),
      put: (value, k) => { const copy = structuredClone(value); const key = typeof k === 'string' ? k : new Uint8Array(k).slice().buffer; return push(() => { view.set(keyBytes(k), { key, value: copy }); }, true); },
      delete: (k) => push(() => { view.delete(keyBytes(k)); }, true),
    };
  }
  #run() {
    if (this.#done) return;
    const next = this.#queue.shift();
    if (next !== undefined) {
      if (this.#fault !== null && this.#mode === 'readwrite' && this.#fault.after-- <= 0) return this.#fail(this.#fault.name);
      next();
      setImmediate(() => this.#run());
      return;
    }
    if (this.#fault !== null && this.#mode === 'readwrite') return this.#fail(this.#fault.name);
    this.#done = true;
    if (this.#mode === 'readwrite') for (const [n, v] of this.#views) this.#db.data.set(n, v);
    this.oncomplete?.({ target: this });
  }
  #fail(name) {
    this.#done = true;
    this.error = new DOMException('injected', name);
    this.onabort?.({ target: this });
  }
}

export class FakeIndexedDB {
  dbs = new Map();
  /** One entry per coming readwrite or readonly transaction: null, or {name, after} to fail after that many requests. */
  faults = [];
  commits = 0;
  open(name, version) {
    const r = new Request();
    setImmediate(() => {
      const have = this.dbs.get(name);
      if (have !== undefined && have.version > version) { r.error = new DOMException('newer', 'VersionError'); fire(r, 'error'); return; }
      const state = have ?? { version, data: new Map(), factory: this };
      const db = {
        objectStoreNames: { contains: (n) => state.data.has(n) },
        createObjectStore: (n) => { state.data.set(n, new Map()); },
        transaction: (names, mode = 'readonly', options = {}) => { this.lastOptions = { mode, ...options }; return new Tx(state, [names].flat(), mode); },
        close: () => { state.closed = (state.closed ?? 0) + 1; },
      };
      r.result = db;
      if (have === undefined) { this.dbs.set(name, state); r.onupgradeneeded?.({ target: r }); }
      fire(r, 'success');
    });
    return r;
  }
  deleteDatabase(name) {
    const r = new Request();
    setImmediate(() => { this.dbs.delete(name); fire(r, 'success'); });
    return r;
  }
  // ---- test access to the bytes at rest
  raw(name, store) { return this.dbs.get(name).data.get(store); }
  snapshot(name) { const s = this.dbs.get(name); return new Map([...s.data].map(([n, m]) => [n, new Map([...m].map(([k, e]) => [k, structuredClone(e)]))])); }
  restore(name, snap) { this.dbs.get(name).data = new Map([...snap].map(([n, m]) => [n, new Map(m)])); }
}
