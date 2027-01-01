// Encrypted engine store. The SDK sees an ordered in-memory LevelDOWN (memdown). IndexedDB holds only AES-GCM records
// under HMAC ids, plus one sealed manifest that fixes the set of records. WebCrypto only.
//
// - The whole store is read and authenticated before the SDK gets it. Any difference is `store-corrupt`. Work that the browser did
//   not finish says nothing about the data and is `store-write`: the store may open the next time.
// - A change writes its records and the new manifest in one strict transaction, so IndexedDB applies both or none.
// - The first failure is latched: every later read, write and iteration fails. The memory index may then be ahead of
//   the disk, so nothing may continue on it.
// - When another page deletes the database, the connection is closed at once, so the delete does not wait for this worker.
//   That is a failure like any other: nothing may continue on a memory index without a database.
// - A proof keeps the thread busy, so no such event is heard. It runs without a connection (`unattended`), and the
//   database is looked at again before the result counts.
// - A complete older copy of the database opens. It is a cache: a sync brings it up to date from the chain.
import MemDown from 'memdown';
import { Buffer } from 'buffer';
import { ENGINE_DB } from './names.mjs';
import { RuntimeError } from './protocol.mjs';

export const DB_NAME = ENGINE_DB;
export const DB_VERSION = 1;
export const STORE_LIMITS = Object.freeze({ records: 50_000, bytes: 64 * 1024 * 1024 });
const STORES = Object.freeze(['r', 'meta']);
const FORMAT = 1;
const META_KEY = 'port';
/** The worker does not know the vault id. The store key is already derived from it, so this field stays empty. */
const VAULT_ID = '';

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });
const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const corrupt = (why) => new RuntimeError('store-corrupt', why);

async function deriveKeys(storeKey) {
  if (!(storeKey instanceof Uint8Array) || storeKey.length !== 32) throw new RuntimeError('bad-request', 'store key');
  const base = await crypto.subtle.importKey('raw', storeKey, 'HKDF', false, ['deriveKey', 'deriveBits']);
  storeKey.fill(0);
  const hkdf = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: te.encode(`rg-runtime/v1/${info}`) });
  const [enc, id, wallet] = await Promise.all([
    crypto.subtle.deriveKey(hkdf('enc'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    crypto.subtle.deriveKey(hkdf('id'), base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
    crypto.subtle.deriveBits(hkdf('wallet'), base, 256),
  ]);
  return { enc, id, wallet: hex(wallet) };
}

/**
 * `onGone` runs when another page deletes the database or the browser takes it away. The connection is closed then.
 * Without `create` a missing database stays missing and gives `store-write`.
 */
const openDatabase = (indexedDB, name, onGone, create) => new Promise((resolve, reject) => {
  const r = indexedDB.open(name, DB_VERSION);
  r.onupgradeneeded = () => {
    if (create) for (const s of STORES) r.result.createObjectStore(s);
    else r.transaction.abort(); // no database is made then, and the open ends in an error
  };
  r.onsuccess = () => {
    r.result.onversionchange = () => { r.result.close(); onGone(); };
    r.result.onclose = onGone;
    if (STORES.every((s) => r.result.objectStoreNames.contains(s))) { resolve(r.result); return; }
    r.result.close();
    reject(corrupt('object store missing'));
  };
  // A version error means the database was made by a newer runtime. It is refused and kept.
  r.onerror = () => reject(r.error?.name === 'VersionError' ? corrupt('newer version') : new RuntimeError('store-write', r.error?.name));
  r.onblocked = () => reject(new RuntimeError('store-write', 'blocked'));
});

/** Deletes the database, whatever state it is in. */
export const deleteStore = ({ indexedDB, name = DB_NAME }) => new Promise((resolve, reject) => {
  const r = indexedDB.deleteDatabase(name);
  r.onsuccess = () => resolve();
  r.onerror = () => reject(new RuntimeError('store-write', r.error?.name));
  r.onblocked = () => reject(new RuntimeError('store-write', 'blocked'));
});

/**
 * Opens and authenticates the store.
 * @param {{indexedDB: IDBFactory, storeKey: Uint8Array, name?: string, limits?: object, onFailure: (code: string) => void}} o
 *   `storeKey` is overwritten. `onFailure` runs once, on the first failure after the open. It also runs when the database
 *   goes away during the open, which then fails as well.
 */
export async function openStore({ indexedDB, storeKey, name = DB_NAME, limits = STORE_LIMITS, onFailure }) {
  const keys = await deriveKeys(storeKey);
  const idOf = async (store, key) => new Uint8Array(await crypto.subtle.sign('HMAC', keys.id, te.encode(JSON.stringify([store, key]))));
  const recordAad = (store, idHex) => te.encode(JSON.stringify(['ghostpay.railgun.record', 1, name, store, idHex, VAULT_ID]));
  const manifestAad = te.encode(JSON.stringify(['ghostpay.railgun.manifest', 1, name, VAULT_ID]));
  const seal = async (plain, additionalData) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { f: FORMAT, iv, ct: new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, keys.enc, plain)) };
  };
  const unseal = async (record, additionalData) => {
    const ok = typeof record === 'object' && record !== null && Object.keys(record).length === 3 && record.f === FORMAT
      && record.iv instanceof Uint8Array && record.iv.length === 12 && record.ct instanceof Uint8Array;
    if (!ok) throw corrupt('record format');
    try {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv, additionalData }, keys.enc, record.ct));
    } catch (e) {
      // The only answer about the data. Chromium and WebKit may also give it for a decryption that they did not finish.
      if (Object(e).name === 'OperationError') throw corrupt('record does not open');
      throw e;
    }
  };
  /** Record plaintext: 4-byte key length, key, value. */
  const pack = (key, value) => {
    const k = te.encode(key);
    const out = new Uint8Array(4 + k.length + value.length);
    new DataView(out.buffer).setUint32(0, k.length);
    out.set(k, 4);
    out.set(value, 4 + k.length);
    return out;
  };
  const unpack = (b) => {
    const n = b.length < 4 ? Infinity : new DataView(b.buffer, b.byteOffset).getUint32(0);
    if (4 + n > b.length) throw corrupt('record layout');
    return { key: td.decode(b.subarray(4, 4 + n)), value: b.slice(4 + n) };
  };

  /** `<store>:<id hex>` to iv, for every record. The manifest hash covers exactly this. */
  const index = new Map();
  const indexHash = async () => {
    const rows = [...index.keys()].sort();
    const out = new Uint8Array(rows.reduce((n, k) => n + k.indexOf(':') + 1 + 44, 0));
    let at = 0;
    for (const k of rows) {
      const cut = k.indexOf(':');
      out.set(te.encode(k.slice(0, cut + 1)), at);
      out.set(unhex(k.slice(cut + 1)), at + cut + 1);
      out.set(index.get(k), at + cut + 33);
      at += cut + 45;
    }
    return hex(await crypto.subtle.digest('SHA-256', out));
  };

  let failure = null;
  const fail = (code, detail) => {
    if (failure === null) {
      failure = new RuntimeError(code, detail);
      onFailure(failure.code);
    }
    return failure;
  };
  const gone = () => fail('store-write', 'the database was taken away');
  /** The connection, or null in unattended work. */
  let idb = await openDatabase(indexedDB, name, gone, true);
  let generation = 0;
  let manifestIv = null;
  let meta = {};
  const sizes = new Map();
  let bytes = 0;
  const loaded = [];
  try {
    const at = await new Promise((resolve, reject) => {
      const t = idb.transaction(STORES, 'readonly');
      const q = STORES.map((s) => ({ s, ids: t.objectStore(s).getAllKeys(), records: t.objectStore(s).getAll() }));
      t.oncomplete = () => resolve(q.flatMap(({ s, ids, records }) => ids.result.map((id, i) => ({ store: s, id, record: records.result[i] }))));
      t.onabort = () => reject(new RuntimeError('store-write', t.error?.name));
    });
    const sealed = at.find((x) => x.store === 'meta' && x.id === 'manifest')?.record;
    const records = at.filter((x) => x.id !== 'manifest');
    if (records.filter((x) => x.store === 'r').length > limits.records) throw new RuntimeError('store-full', 'too many records');
    if (sealed === undefined) {
      if (records.length > 0) throw corrupt('records without a manifest');
    } else {
      const m = JSON.parse(td.decode(await unseal(sealed, manifestAad)));
      if (m.v !== 1 || !Number.isSafeInteger(m.g) || m.g < 1) throw corrupt('manifest');
      const plain = await Promise.all(records.map(async ({ store, id, record }) => {
        if (!(id instanceof ArrayBuffer) || id.byteLength !== 32) throw corrupt('record id');
        const idHex = hex(id);
        const { key, value } = unpack(await unseal(record, recordAad(store, idHex)));
        if (hex(await idOf(store, key)) !== idHex) throw corrupt('record id');
        return { store, idHex, iv: record.iv, key, value };
      }));
      for (const x of plain) index.set(`${x.store}:${x.idHex}`, x.iv);
      if (m.n !== index.size || m.h !== await indexHash()) throw corrupt('manifest does not match the records');
      for (const { store, key, value } of plain) {
        if (store === 'meta') {
          if (key !== META_KEY) throw corrupt('meta record');
          meta = JSON.parse(td.decode(value));
          continue;
        }
        sizes.set(key, key.length + value.length);
        bytes += key.length + value.length;
        loaded.push({ type: 'put', key: Buffer.from(key), value: Buffer.from(value) });
      }
      if (bytes > limits.bytes) throw new RuntimeError('store-full', 'too many bytes');
      generation = m.g;
      manifestIv = sealed.iv;
    }
    if (failure !== null) throw failure; // it was deleted while it was read
  } catch (e) {
    idb.close();
    if (e instanceof RuntimeError) throw e;
    // Text that does not decode or parse is damaged data. Anything else is work that was not finished.
    throw e instanceof SyntaxError || e instanceof TypeError ? corrupt('store does not read') : new RuntimeError('store-write', 'the store was not read');
  }

  // ---------------------------------------------------------------------------------------------------------- writes
  let closed = false;
  const usable = () => { if (failure !== null || closed) throw failure ?? new RuntimeError('store-write', 'closed'); };
  /** Whether the manifest on disk is the one that this store read or wrote last. */
  const isOurs = (sealed) => {
    const iv = sealed?.iv ?? null;
    return manifestIv === null ? iv === null : iv !== null && sameBytes(iv, manifestIv);
  };

  /** Connects again in or after unattended work. The database must still be there and hold what this store left. */
  async function attach() {
    const db = await openDatabase(indexedDB, name, gone, false);
    try {
      const sealed = await new Promise((resolve, reject) => {
        const t = db.transaction('meta', 'readonly');
        const q = t.objectStore('meta').get('manifest');
        t.oncomplete = () => resolve(q.result);
        t.onabort = () => reject(new RuntimeError('store-write', t.error?.name));
      });
      usable(); // it was deleted or closed in the meantime
      if (!isOurs(sealed)) throw corrupt('another writer');
    } catch (e) {
      db.close();
      throw e;
    }
    idb = db;
  }
  let attaching = null;
  const connect = () => (attaching ??= attach().finally(() => { attaching = null; }));

  /** One transaction: check that nobody else wrote, then put or delete the records and put the manifest. */
  const commitTransaction = (changes, manifest) => new Promise((resolve, reject) => {
    const t = idb.transaction(STORES, 'readwrite', { durability: 'strict' });
    let foreign = false;
    t.oncomplete = () => resolve();
    t.onabort = () => reject(foreign ? corrupt('another writer') : new RuntimeError(t.error?.name === 'QuotaExceededError' ? 'store-full' : 'store-write', t.error?.name));
    const q = t.objectStore('meta').get('manifest');
    q.onsuccess = () => {
      if (!isOurs(q.result)) {
        foreign = true;
        t.abort();
        return;
      }
      for (const c of changes) {
        if (c.record === null) t.objectStore(c.store).delete(c.id);
        else t.objectStore(c.store).put(c.record, c.id);
      }
      t.objectStore('meta').put(manifest, 'manifest');
    };
  });

  async function commit(jobs) {
    const last = new Map(); // the last change of a key wins
    for (const { store, key, value } of jobs.flatMap((j) => j.ops)) last.set(`${store}:${key}`, { store, key, value });
    const changes = await Promise.all([...last.values()].map(async ({ store, key, value }) => {
      const id = await idOf(store, key);
      return { store, id, record: value === null ? null : await seal(pack(key, value), recordAad(store, hex(id))) };
    }));
    for (const c of changes) {
      if (c.record === null) index.delete(`${c.store}:${hex(c.id)}`);
      else index.set(`${c.store}:${hex(c.id)}`, c.record.iv);
    }
    const manifest = await seal(te.encode(JSON.stringify({ v: 1, g: generation + 1, n: index.size, h: await indexHash() })), manifestAad);
    if (idb === null) await connect();
    await commitTransaction(changes, manifest);
    generation += 1;
    manifestIv = manifest.iv;
  }

  let queue = [];
  let running = null;
  const run = async () => {
    while (queue.length > 0) {
      const jobs = queue;
      queue = [];
      try {
        if (failure !== null) throw failure;
        await commit(jobs);
        for (const j of jobs) j.done(null);
      } catch (e) {
        const f = fail(e instanceof RuntimeError ? e.code : 'store-write', e?.name);
        for (const j of jobs) j.done(f);
      }
    }
    running = null;
  };
  /** Writes that arrive during a commit go into the next one together. */
  const enqueue = (ops, done) => {
    queue.push({ ops, done });
    running ??= Promise.resolve().then(run);
  };
  const flush = async () => { while (running !== null) await running; };

  /**
   * Runs `work` without a connection, so that a delete by a page does not wait for it. For work that keeps the thread busy.
   * Reads come from memory. A write in `work` connects again. The result counts only when the database is still there
   * and unchanged. Else the store fails, and this call fails with the same code.
   */
  async function unattended(work) {
    await flush();
    usable();
    idb?.close();
    idb = null;
    const settle = await Promise.resolve().then(work).then((value) => () => value, (e) => () => { throw e; });
    await flush();
    if (idb === null && failure === null && !closed) await connect().catch((e) => { if (!closed) fail(e instanceof RuntimeError ? e.code : 'store-write', e?.name); });
    usable();
    return settle();
  }

  class EncryptedDown extends MemDown {
    #refused(cb) {
      if (failure === null && !closed) return false;
      this._nextTick(cb, failure ?? new RuntimeError('store-write', 'closed'));
      return true;
    }
    /** `apply` changes the memory index. `cb` runs only after the transaction is complete. */
    #write(ops, apply, cb) {
      if (this.#refused(cb)) return;
      const next = ops.map(({ type, key, value }) => ({ store: 'r', key: key.toString(), raw: key, value: type === 'del' ? null : value }));
      if (next.some((o) => !Buffer.from(o.key).equals(o.raw))) { this._nextTick(cb, fail('store-write', 'key is not text')); return; }
      for (const o of next) {
        bytes -= sizes.get(o.key) ?? 0;
        if (o.value === null) sizes.delete(o.key);
        else {
          sizes.set(o.key, o.key.length + o.value.length);
          bytes += o.key.length + o.value.length;
        }
      }
      if (sizes.size > limits.records || bytes > limits.bytes) { this._nextTick(cb, fail('store-full', 'limit')); return; }
      apply();
      enqueue(next, (e) => (e === null ? cb() : cb(e)));
    }
    _put(key, value, options, cb) { this.#write([{ type: 'put', key, value }], () => super._put(key, value, options, () => {}), cb); }
    _del(key, options, cb) { this.#write([{ type: 'del', key }], () => super._del(key, options, () => {}), cb); }
    _batch(ops, options, cb) { this.#write(ops, () => super._batch(ops, options, () => {}), cb); }
    _clear(options, cb) {
      if (this.#refused(cb)) return;
      const ops = [];
      const it = super._iterator({ ...options, keys: true, values: false, keyAsBuffer: true });
      const step = (e, key) => {
        if (e) cb(e);
        else if (key === undefined) {
          if (ops.length === 0) cb();
          else this._batch(ops, {}, cb);
        } else {
          ops.push({ type: 'del', key });
          it._next(step);
        }
      };
      it._next(step);
    }
    _get(key, options, cb) { if (!this.#refused(cb)) super._get(key, options, cb); }
    _getMany(list, options, cb) { if (!this.#refused(cb)) super._getMany(list, options, cb); }
    _iterator(options) {
      const it = super._iterator(options);
      const next = it._next.bind(it);
      it._next = (cb) => { if (!this.#refused(cb)) next(cb); };
      return it;
    }
    _close(cb) { close().then(() => cb(), cb); }
    /** Fills the memory index with records that are already on disk. */
    load(ops) { super._batch(ops, {}, () => {}); }
  }

  async function close() {
    await flush();
    if (!closed) idb?.close();
    closed = true;
  }

  const leveldown = new EncryptedDown();
  if (loaded.length > 0) leveldown.load(loaded);
  return {
    leveldown,
    state: manifestIv === null ? 'empty' : 'opened',
    /** SDK wallet encryption key, 64 hex. It is derived from the store key and never leaves the worker. */
    walletKey: keys.wallet,
    count: () => sizes.size,
    keys: () => [...sizes.keys()],
    getMeta: () => ({ ...meta }),
    setMeta: (next) => new Promise((resolve, reject) => {
      meta = { ...next };
      if (failure !== null || closed) { reject(failure ?? new RuntimeError('store-write', 'closed')); return; }
      enqueue([{ store: 'meta', key: META_KEY, value: te.encode(JSON.stringify(meta)) }], (e) => (e === null ? resolve() : reject(e)));
    }),
    failed: () => failure?.code ?? null,
    flush,
    unattended,
    close,
  };
}
