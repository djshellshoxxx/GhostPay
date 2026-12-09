// Module Worker used by the SecretBox native-browser qualification. Receives structured-clone messages, reports what
// it actually received (never the bytes themselves), and exercises SecretBox in a real Worker realm.
import * as SB from '/dist/index.js';
import * as H from '/harness.mjs';

const unhandled = [];
let lastTaken;
self.addEventListener('unhandledrejection', (e) => unhandled.push(String(e.reason && (e.reason.code || e.reason.name))));

function idbRoundTrip(value) {
  return new Promise((resolve, reject) => {
    const name = `sb-worker-${Math.random().toString(36).slice(2)}`;
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('s');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('s', 'readwrite');
      tx.objectStore('s').put(value, 'k');
      tx.oncomplete = () => {
        const get = db.transaction('s').objectStore('s').get('k');
        get.onsuccess = () => {
          db.close();
          indexedDB.deleteDatabase(name);
          resolve(get.result);
        };
        get.onerror = () => reject(get.error);
      };
      tx.onerror = () => reject(tx.error);
    };
  });
}

const OPS = {
  async inspect({ payload }) {
    const box = payload && payload.box;
    return {
      scan: H.scan(payload),
      boxKeys: box && typeof box === 'object' ? Reflect.ownKeys(box).length : -1,
      boxIsSecretBox: SB.SecretBox.isSecretBox(box),
      boxProtoIsObject: box && typeof box === 'object' ? Object.getPrototypeOf(box) === Object.prototype : false,
      engine: typeof WorkerGlobalScope === 'function' && self instanceof WorkerGlobalScope,
    };
  },
  async echo({ payload }) {
    return { payload };
  },
  async digest({ buffer }) {
    return { byteLength: buffer.byteLength, sha256: await H.sha256Hex(buffer) };
  },
  /** Box a transferred buffer in the worker, lend it once, dispose, and report cleanup facts. */
  async boxInWorker({ buffer }) {
    const received = new Uint8Array(buffer);
    const box = SB.SecretBox.copyOf(received, { label: 'in-worker' });
    const receivedWiped = H.isZero(received);
    let lentDigest = '';
    let lent;
    await box.useAsync(async (c) => {
      lent = c;
      lentDigest = await H.sha256Hex(c);
    });
    const lentWipedAfter = H.isZero(lent);
    box.dispose();
    return {
      receivedWiped,
      lentDigest,
      lentWipedAfter,
      useAfterDispose: H.codeOf(() => box.use(() => 0)),
      disposed: box.disposed,
      string: String(box),
    };
  },
  /** take() in the worker and transfer the bytes back to the page (see `lastTakenLength` for the sender side). */
  async takeBack({ buffer }) {
    const box = SB.SecretBox.copyOf(new Uint8Array(buffer), { label: 'take-back' });
    lastTaken = box.take();
    return { result: { disposed: box.disposed, secondTake: H.codeOf(() => box.take()) }, buffer: lastTaken.buffer, transfer: [lastTaken.buffer] };
  },
  async lastTakenLength() {
    return { byteLength: lastTaken === undefined ? -1 : lastTaken.byteLength };
  },
  async idb({ payload }) {
    const got = await idbRoundTrip(payload);
    return { scan: H.scan(got), keys: got && typeof got === 'object' ? Reflect.ownKeys(got).length : -1 };
  },
  /** Positive control: a deliberate unhandled rejection MUST reach this worker's listener (proves the detector works). */
  async unhandledControl() {
    const before = unhandled.length;
    void Promise.reject(new Error('deliberate control rejection'));
    for (let i = 0; i < 50 && unhandled.length === before; i++) await H.sleep(10);
    const fired = unhandled.length - before;
    unhandled.length = before; // the control must not count against later negative checks
    return { fired };
  },
  async unhandled() {
    await H.sleep(50);
    return { unhandled: [...unhandled] };
  },
  async asyncRejection() {
    // use() with a rejecting async callback inside a Worker must not surface an unhandled rejection.
    const box = SB.SecretBox.copyOf(H.fresh(), { label: 'w-async' });
    let lent;
    const code = H.codeOf(() =>
      box.use(async (c) => {
        lent = c;
        throw new Error('worker async failure');
      }),
    );
    await H.sleep(50);
    const wiped = H.isZero(lent);
    box.dispose();
    return { code, wiped, unhandled: [...unhandled] };
  },
};

self.onmessage = async (e) => {
  const { id, op, ...args } = e.data;
  try {
    const r = await OPS[op](args);
    if (op === 'takeBack') self.postMessage({ id, result: r.result, buffer: r.buffer }, r.transfer);
    else self.postMessage({ id, result: r });
  } catch (err) {
    self.postMessage({ id, error: `${err && err.name}: ${err && err.message}` });
  }
};
self.postMessage({ ready: true });
