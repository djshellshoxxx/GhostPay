// Browser QA harness. Bundled by run.mjs and loaded in real browsers. Synthetic keys only. Not part of the package build.
// @ts-nocheck
import { SecretBox } from '@ghostpay/secret-box';
import { EncryptedAtomicRecordStore } from '../../src/vaultRecordStore.js';
import { IndexedDbCasBackend } from '../../src/idbCasBackend.js';
import { DurableReplayStore, DURABLE_REPLAY_KEY_PREFIX } from '../../src/durableReplay.js';
import { DurableReceiptIssuanceRegistry } from '../../src/durableRegistry.js';

const hex = (s) => Uint8Array.from(s.match(/../g).map((h) => parseInt(h, 16)));
const toHex = (buf) =>
  Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
const errName = (e) => (e && (e.code || (e.message ? `${e.name}: ${e.message}` : e.name))) || String(e);
let backend,
  store,
  replay,
  registry,
  now = 1000,
  dbName;

function openRaw(name, version) {
  return new Promise((resolve, reject) => {
    const r = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(new Error('raw open failed: ' + (r.error && r.error.name)));
    r.onblocked = () => reject(new Error('raw open blocked'));
  });
}
const rawTx = (db, mode, fn) =>
  new Promise((resolve, reject) => {
    const tx = db.transaction('records', mode);
    let req;
    try {
      req = fn(tx.objectStore('records'));
    } catch (e) {
      reject(e);
      return;
    }
    tx.oncomplete = () => resolve(req && 'result' in req ? req.result : undefined);
    tx.onerror = tx.onabort = () => reject(new Error('raw tx failed'));
  });

async function pool(n, count, fn) {
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < count) await fn(i++);
    }),
  );
}

window.qa = {
  async init({ rootKeyHex, namespace, db }) {
    dbName = db;
    backend = new IndexedDbCasBackend({ dbName: db });
    const rootKey = SecretBox.copyOf(hex(rootKeyHex));
    store = await EncryptedAtomicRecordStore.create({ backend, rootKey, namespace });
    replay = new DurableReplayStore(store, namespace, () => now);
    registry = new DurableReceiptIssuanceRegistry(store, namespace);
    return true;
  },
  setNow(n) {
    now = n;
  },
  async cas(key, prev, next) {
    try {
      return { ok: await store.compareAndSwap(key, prev, next) };
    } catch (e) {
      return { err: errName(e) };
    }
  },
  async get(key) {
    try {
      return { ok: await store.get(key) };
    } catch (e) {
      return { err: errName(e) };
    }
  },
  async consumeBounds(keys, bounds, conc) {
    const out = {};
    await pool(conc, keys.length, async (j) => {
      out[keys[j]] = await replay.consume(keys[j], bounds[j]);
    });
    return out;
  },
  async mark(kind, addrs, conc) {
    const out = {};
    await pool(conc, addrs.length, async (j) => {
      const a = addrs[j];
      try {
        out[a] = kind === 'issued' ? await registry.markIssued(a) : await registry.markExported(a);
      } catch (e) {
        out[a] = 'ERR:' + errName(e);
      }
    });
    return out;
  },
  async sweep(nowSec, limit) {
    const t0 = performance.now();
    try {
      const r = await store.sweepExpiredReplayRecords(nowSec, limit);
      return { ok: r, ms: performance.now() - t0 };
    } catch (e) {
      return { err: errName(e), ms: performance.now() - t0 };
    }
  },
  async storageKeyForReplay(k) {
    return store.storageKeyFor(replay.storageKey(k));
  },
  async storageKeyFor(k) {
    return store.storageKeyFor(k);
  },
  async countKeys() {
    const db = await openRaw(dbName);
    try {
      return await rawTx(db, 'readonly', (s) => s.count());
    } finally {
      db.close();
    }
  },
  async rawGetHex(storageKey) {
    const db = await openRaw(dbName);
    try {
      const v = await rawTx(db, 'readonly', (s) => s.get(storageKey));
      return v === undefined ? null : toHex(v);
    } finally {
      db.close();
    }
  },
  async rawBlobLengths(storageKeys) {
    const db = await openRaw(dbName);
    try {
      const lens = [];
      for (const k of storageKeys) {
        const v = await rawTx(db, 'readonly', (s) => s.get(k));
        lens.push(v ? v.byteLength : -1);
      }
      return lens;
    } finally {
      db.close();
    }
  },
  async rawFlip(storageKey, index) {
    const db = await openRaw(dbName);
    try {
      const v = await rawTx(db, 'readonly', (s) => s.get(storageKey));
      const u = new Uint8Array(v.slice(0));
      u[index < 0 ? u.length + index : index] ^= 0x01;
      await rawTx(db, 'readwrite', (s) => s.put(u.buffer, storageKey));
      return true;
    } finally {
      db.close();
    }
  },
  async rawFlipMany(storageKeys) {
    const db = await openRaw(dbName);
    try {
      for (const k of storageKeys) {
        const v = await rawTx(db, 'readonly', (s) => s.get(k));
        const u = new Uint8Array(v.slice(0));
        u[40] ^= 0x01;
        await rawTx(db, 'readwrite', (s) => s.put(u.buffer, k));
      }
      return storageKeys.length;
    } finally {
      db.close();
    }
  },
  /** Opens the same DB at a higher version (fires versionchange in other tabs), then closes. */
  async bumpVersion(name, version) {
    return new Promise((resolve) => {
      const q = indexedDB.open(name, version);
      q.onupgradeneeded = () => {};
      q.onsuccess = () => {
        const v = q.result.version;
        q.result.close();
        resolve({ ok: v });
      };
      q.onerror = () => resolve({ err: q.error && q.error.name });
      q.onblocked = () => {};
    });
  },
  /** Root cause probe: what does open(name, 1) do once the DB is at a higher version? */
  async probeOpenV1(name) {
    return new Promise((resolve) => {
      const q = indexedDB.open(name, 1);
      q.onsuccess = () => {
        q.result.close();
        resolve('success');
      };
      q.onerror = () => resolve(q.error && q.error.name);
    });
  },
  async deleteDb(name) {
    return new Promise((resolve) => {
      const q = indexedDB.deleteDatabase(name);
      q.onsuccess = () => resolve('deleted');
      q.onerror = () => resolve('error');
      q.onblocked = () => {};
    });
  },
  /** Store get with a timeout to detect hangs. */
  async getWithTimeout(key, ms) {
    return Promise.race([window.qa.get(key), new Promise((r) => setTimeout(() => r({ err: 'HANG' }), ms))]);
  },
  async seqCas(key, n) {
    const times = [];
    let prev = null;
    for (let i = 0; i < n; i += 1) {
      const next = 'v' + i;
      const t0 = performance.now();
      const ok = await store.compareAndSwap(key, prev, next);
      times.push(performance.now() - t0);
      if (!ok) throw new Error('seq CAS lost at ' + i);
      prev = next;
    }
    return times;
  },
  replayPrefix: DURABLE_REPLAY_KEY_PREFIX,
};
window.qaReady = true;
