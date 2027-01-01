// Small in-memory IndexedDB for Node tests. It has only what store.mjs uses: versions, readwrite transactions that
// apply all or nothing, binary keys, `versionchange`, and fault injection. The real IndexedDB runs in test/runtime.browser.test.mjs.
const keyBytes = (k) => (typeof k === 'string' ? `s:${k}` : `b:${Buffer.from(k instanceof ArrayBuffer ? new Uint8Array(k) : k).toString('hex')}`);

class Request {
  onsuccess = null; onerror = null; result = undefined; error = null;
}
const fire = (r, type) => r[`on${type}`]?.({ target: r });

class Tx {
  oncomplete = null; onabort = null; onerror = null; error = null;
  #db; #mode; #queue = []; #views = new Map(); #done = false; #fault; #ended;
  constructor(db, names, mode, ended) {
    this.#db = db; this.#mode = mode; this.#ended = ended;
    for (const n of names) this.#views.set(n, new Map(db.data.get(n)));
    this.#fault = db.factory.faults.shift?.() ?? null;
    if (mode === 'readwrite') db.factory.commits += 1;
    setImmediate(() => this.#run());
  }
  abort() {
    if (this.#done) return;
    this.#done = true;
    setImmediate(() => { this.onabort?.({ target: this }); this.#ended(); });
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
    this.#ended();
  }
  #fail(name) {
    this.#done = true;
    this.error = new DOMException('injected', name);
    this.onabort?.({ target: this });
    this.#ended();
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
      const state = have ?? { version, data: new Map(), factory: this, connections: new Set(), waiting: [] };
      const c = { closed: false, running: 0 };
      const gone = () => {
        if (c.closed && c.running === 0) state.connections.delete(c);
        if (state.connections.size === 0) for (const f of state.waiting.splice(0)) setImmediate(f);
      };
      const db = {
        onversionchange: null,
        onclose: null,
        objectStoreNames: { contains: (n) => state.data.has(n) },
        createObjectStore: (n) => { state.data.set(n, new Map()); },
        transaction: (names, mode = 'readonly', options = {}) => {
          if (c.closed) throw new DOMException('closing', 'InvalidStateError');
          this.lastOptions = { mode, ...options };
          c.running += 1;
          return new Tx(state, [names].flat(), mode, () => { c.running -= 1; gone(); });
        },
        close: () => { c.closed = true; gone(); },
      };
      c.db = db;
      state.connections.add(c);
      r.result = db;
      if (have === undefined) {
        this.dbs.set(name, state);
        let aborted = false;
        r.transaction = { abort: () => { aborted = true; } };
        r.onupgradeneeded?.({ target: r });
        r.transaction = null;
        // As in a browser: without its first upgrade there is no database.
        if (aborted) { this.dbs.delete(name); r.result = undefined; r.error = new DOMException('aborted', 'AbortError'); fire(r, 'error'); return; }
      }
      fire(r, 'success');
    });
    return r;
  }
  /** As in a browser: open connections hear `versionchange`, and the delete waits until all of them are closed. */
  deleteDatabase(name) {
    const r = new Request();
    const done = () => { this.dbs.delete(name); fire(r, 'success'); };
    setImmediate(() => {
      const state = this.dbs.get(name);
      const open = [...(state?.connections ?? [])];
      for (const c of open) if (!c.closed) c.db.onversionchange?.({ target: c.db });
      if (open.some((c) => !c.closed)) fire(r, 'blocked');
      if (open.some((c) => state.connections.has(c))) state.waiting.push(done);
      else done();
    });
    return r;
  }
  /** The browser takes the connections away, for example when the user deletes the site data. */
  lose(name) {
    const { connections } = this.dbs.get(name);
    for (const c of [...connections]) { c.closed = true; connections.delete(c); c.db.onclose?.({ target: c.db }); }
  }
  // ---- test access to the bytes at rest
  raw(name, store) { return this.dbs.get(name).data.get(store); }
  snapshot(name) { const s = this.dbs.get(name); return new Map([...s.data].map(([n, m]) => [n, new Map([...m].map(([k, e]) => [k, structuredClone(e)]))])); }
  restore(name, snap) { this.dbs.get(name).data = new Map([...snap].map(([n, m]) => [n, new Map(m)])); }
}
