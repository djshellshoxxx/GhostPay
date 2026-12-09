// Native-browser scenarios for @ghostpay/secret-box. Each scenario runs inside a real page (and real Workers) and returns
// `{ checks }`; the Playwright spec fails on any check with ok=false. Synthetic bytes only.
// Documented model: guardrail against ACCIDENTAL exposure; same-realm malicious code and physical memory erasure are out of scope.

function spawnWorker(H) {
  const w = new Worker('/worker.mjs', { type: 'module' });
  let n = 0;
  const pending = new Map();
  let readyResolve;
  let readyReject;
  const ready = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  const startTimer = setTimeout(() => readyReject(new Error('worker did not start within 10 s')), 10_000);
  ready.then(() => clearTimeout(startTimer), () => clearTimeout(startTimer));
  const failAll = (msg) => {
    readyReject(new Error(msg));
    for (const p of pending.values()) p.reject(new Error(msg));
    pending.clear();
  };
  w.onmessage = (e) => {
    if (e.data && e.data.ready) return readyResolve();
    const p = pending.get(e.data.id);
    if (p === undefined) return;
    pending.delete(e.data.id);
    if (e.data.error !== undefined) p.reject(new Error(e.data.error));
    else p.resolve(e.data);
  };
  w.onerror = (e) => failAll(`worker error: ${e.message}`);
  w.onmessageerror = () => failAll('worker messageerror');
  const call = async (op, args = {}, transfer = []) => {
    await ready;
    const id = ++n;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      w.postMessage({ id, op, ...args }, transfer);
    });
  };
  return { worker: w, call, terminate: () => w.terminate() };
}

function idb(name) {
  const req = (r) =>
    new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  const done = (tx) =>
    new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  const open = () =>
    new Promise((resolve, reject) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('inline', { keyPath: 'id' });
        r.result.createObjectStore('outline');
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  const drop = () => new Promise((resolve) => Object.assign(indexedDB.deleteDatabase(name), { onsuccess: resolve, onerror: resolve, onblocked: resolve }));
  return { req, done, open, drop };
}

/** Positive control for the page-level detector: a deliberate unhandled rejection MUST be recorded. */
async function pageUnhandledControl(H) {
  const before = window.__unhandled.length;
  void Promise.reject(new Error('deliberate control rejection'));
  for (let i = 0; i < 50 && window.__unhandled.length === before; i++) await H.sleep(10);
  const fired = window.__unhandled.length - before;
  window.__unhandled.length = before; // the control must not count against later negative checks
  return fired;
}

const mkBox = (SB, H, label = 'synthetic') => SB.SecretBox.copyOf(H.fresh(), { label });

export const SCENARIOS = {
  // ---- detector self-test: the harness must see an intentionally exposed synthetic secret --------------------------
  async 'positive-controls'({ SB, H }) {
    const r = H.recorder();
    const raw = H.fresh();
    r.detects('raw Uint8Array', raw);
    r.detects('ArrayBuffer', H.fresh().buffer);
    r.detects('subarray view inside a larger buffer', (() => { const big = new Uint8Array(100); big.set(H.SECRET, 41); return big.subarray(30, 90); })());
    r.detects('plain array of numbers', { k: Array.from(H.SECRET) });
    r.detects('array-like object', Object.fromEntries(Array.from(H.SECRET, (v, i) => [i, v])));
    r.detects('hex string', `key=${H.hex(H.SECRET)}`);
    r.detects('base64 string', btoa(String.fromCharCode(...H.SECRET)));
    r.detects('decimal list from String(Uint8Array)', String(H.fresh()));
    r.detects('JSON of Array.from', JSON.stringify(Array.from(H.SECRET)));
    r.detects('latin1 string', String.fromCharCode(...H.SECRET));
    r.detects('Map value', new Map([['k', H.fresh()]]));
    r.detects('Set member', new Set([H.fresh()]));
    r.detects('nested symbol key', { [Symbol('s')]: { deep: H.fresh() } });
    r.detects('Error message', new Error(H.hex(H.SECRET)));
    r.detects('own property key name', { [H.hex(H.SECRET)]: 1 });
    r.detects('structuredClone of raw bytes', structuredClone({ raw: H.fresh() }));
    class LeakyBox {
      constructor(b) {
        this.bytes = b;
      }
    }
    r.detects('structuredClone of a deliberately leaky look-alike box', structuredClone(new LeakyBox(H.fresh())));
    r.detects('take() result (caller now owns raw bytes)', mkBox(SB, H).take());
    r.detects('use() lent copy inside the callback', mkBox(SB, H).use((c) => ({ seenInside: Uint8Array.from(c) })));
    // negative controls: other bytes and benign values must not trip the detector
    r.clean('different synthetic bytes are not the secret', H.OTHER);
    r.clean('empty object', {});
    r.clean('redacted string', String(mkBox(SB, H)));
    r.clean('wiped buffer', (() => { const b = H.fresh(); SB.wipe(b); return b; })());
    return { checks: r.checks };
  },

  // ---- structured cloning ----------------------------------------------------------------------------------------
  async 'structured-clone'({ SB, H }) {
    const r = H.recorder();
    const box = mkBox(SB, H, 'clone');
    const c = structuredClone(box);
    r.eq('clone is a plain object', Object.getPrototypeOf(c), Object.prototype);
    r.eq('clone has no own keys', Reflect.ownKeys(c).length, 0);
    r.eq('clone is not a SecretBox', SB.SecretBox.isSecretBox(c), false);
    r.clean('clone holds no secret', c);
    const nested = structuredClone({ a: [box], m: new Map([[box, box]]), s: new Set([box]), deep: { x: { y: box } } });
    r.clean('nested clone (array, Map key+value, Set, object) holds no secret', nested);
    r.eq('nested array element is empty object', Reflect.ownKeys(nested.a[0]).length, 0);
    const disposed = mkBox(SB, H, 'gone');
    disposed.dispose();
    r.clean('clone of disposed box holds no secret', structuredClone(disposed));
    r.eq('original box unaffected by cloning', box.equals(H.SECRET), true);
    r.detects('control: structuredClone keeps raw bytes', structuredClone({ raw: H.fresh() }));
    return { checks: r.checks };
  },

  // ---- MessageChannel --------------------------------------------------------------------------------------------
  async 'message-channel'({ SB, H }) {
    const r = H.recorder();
    const roundTrip = (payload, transfer = []) =>
      new Promise((resolve, reject) => {
        const { port1, port2 } = new MessageChannel();
        port2.onmessage = (e) => {
          port1.close();
          port2.close();
          resolve(e.data);
        };
        port2.onmessageerror = () => reject(new Error('messageerror'));
        port1.postMessage(payload, transfer);
      });
    const box = mkBox(SB, H, 'channel');
    const got = await roundTrip({ box, list: [box] });
    r.clean('received message holds no secret', got);
    r.eq('received box is an empty plain object', Reflect.ownKeys(got.box).length + Number(SB.SecretBox.isSecretBox(got.box)), 0);
    r.detects('control: raw bytes cross the channel', await roundTrip({ raw: H.fresh() }));
    // ownership transfer through take()
    const b2 = mkBox(SB, H, 'xfer');
    const taken = b2.take();
    const buf = taken.buffer;
    const received = await roundTrip({ buf }, [buf]);
    r.eq('sender buffer is detached after transfer', buf.byteLength, 0);
    r.eq('sender view length is 0 after transfer', taken.length, 0);
    r.eq('receiver got the bytes intact', H.bytesEqual(new Uint8Array(received.buf), H.SECRET), true);
    r.eq('taken box is disposed', b2.disposed, true);
    r.eq('use after take is DISPOSED', H.codeOf(() => b2.use(() => 0)), 'DISPOSED');
    r.eq('second take is DISPOSED', H.codeOf(() => b2.take()), 'DISPOSED');
    SB.wipe(new Uint8Array(received.buf));
    // assertNoSecretBox makes the silent-{} case loud before sending
    r.eq('assertNoSecretBox flags a box in a payload', H.codeOf(() => SB.assertNoSecretBox({ deep: { box } })), 'SECRET_IN_PAYLOAD');
    r.eq('assertNoSecretBox passes a clean payload', H.codeOf(() => SB.assertNoSecretBox({ a: 1, b: [new Uint8Array(4)] })), undefined);
    box.dispose();
    return { checks: r.checks };
  },

  // ---- real Worker -----------------------------------------------------------------------------------------------
  async worker({ SB, H }) {
    const r = H.recorder();
    const w = spawnWorker(H);
    try {
      const box = mkBox(SB, H, 'worker');
      let res = (await w.call('inspect', { payload: { box, nested: [box], m: new Map([['k', box]]) } })).result;
      r.eq('worker realm confirmed', res.engine, true);
      r.eq('worker received box has no own keys', res.boxKeys, 0);
      r.eq('worker received box is not a SecretBox', res.boxIsSecretBox, false);
      r.eq('worker received box is a plain Object', res.boxProtoIsObject, true);
      r.eq('worker sees no secret in the received payload', res.scan.leaked, false);
      res = (await w.call('inspect', { payload: { raw: H.fresh() } })).result;
      r.eq('control: worker detects raw bytes it was sent', res.scan.leaked, true);
      const echoed = (await w.call('echo', { payload: { box, list: [box] } })).result.payload;
      r.clean('worker echo of a box holds no secret', echoed);
      const disposed = mkBox(SB, H, 'wd');
      disposed.dispose();
      r.eq('disposed box posts as empty object', (await w.call('inspect', { payload: { box: disposed } })).result.scan.leaked, false);
      r.eq('assertNoSecretBox flags the payload before postMessage', H.codeOf(() => SB.assertNoSecretBox({ box })), 'SECRET_IN_PAYLOAD');

      // take() + transferable hand-off into the worker
      const expected = await H.sha256Hex(H.SECRET);
      const src = mkBox(SB, H, 'handoff');
      const taken = src.take();
      const ab = taken.buffer;
      const dig = (await w.call('digest', { buffer: ab }, [ab])).result;
      r.eq('sender buffer detached by transfer', ab.byteLength, 0);
      r.eq('worker received all 32 bytes', dig.byteLength, 32);
      r.eq('worker received bytes match (SHA-256)', dig.sha256, expected);
      r.eq('use after take is DISPOSED', H.codeOf(() => src.use(() => 0)), 'DISPOSED');

      // box the transferred bytes inside the worker and check cleanup there
      const src2 = mkBox(SB, H, 'handoff2');
      const t2 = src2.take();
      const ab2 = t2.buffer;
      const inw = (await w.call('boxInWorker', { buffer: ab2 }, [ab2])).result;
      r.eq('worker copyOf wiped the received buffer', inw.receivedWiped, true);
      r.eq('worker use() saw the right bytes', inw.lentDigest, expected);
      r.eq('worker lent copy wiped after use', inw.lentWipedAfter, true);
      r.eq('worker use after dispose is DISPOSED', inw.useAfterDispose, 'DISPOSED');
      r.eq('worker string path is redacted', inw.string, '[SecretBox in-worker redacted]');

      // worker -> page transfer through take()
      const src3 = mkBox(SB, H, 'handoff3');
      const t3 = src3.take();
      const ab3 = t3.buffer;
      const back = await w.call('takeBack', { buffer: ab3 }, [ab3]);
      r.eq('page received bytes back from worker take()', H.bytesEqual(new Uint8Array(back.buffer), H.SECRET), true);
      r.eq('worker box disposed by take()', back.result.disposed, true);
      r.eq('worker second take is DISPOSED', back.result.secondTake, 'DISPOSED');
      r.eq('worker sender view detached after transfer', (await w.call('lastTakenLength')).result.byteLength, 0);
      SB.wipe(new Uint8Array(back.buffer));

      // IndexedDB inside the worker
      const wi = (await w.call('idb', { payload: { id: 1, box } })).result;
      r.eq('worker IndexedDB stored box holds no secret', wi.scan.leaked, false);
      r.eq('worker IndexedDB stored box has no own keys beyond the record', wi.keys, 2);
      const wr = (await w.call('idb', { payload: { id: 1, raw: H.fresh() } })).result;
      r.eq('control: worker IndexedDB keeps raw bytes', wr.scan.leaked, true);

      // async rejection inside the worker (positive control first: the worker listener must see a deliberate rejection)
      r.eq('control: worker unhandledrejection listener fires for a deliberate rejection', (await w.call('unhandledControl')).result.fired, 1);
      const ar = (await w.call('asyncRejection')).result;
      r.eq('worker use() with async callback is ASYNC_IN_SYNC_USE', ar.code, 'ASYNC_IN_SYNC_USE');
      r.eq('worker lent copy wiped', ar.wiped, true);
      r.eq('worker raised no unhandled rejection', ar.unhandled.length, 0);
      r.eq('worker idle: no unhandled rejection', (await w.call('unhandled')).result.unhandled.length, 0);
      box.dispose();
    } finally {
      w.terminate();
    }
    return { checks: r.checks };
  },

  // ---- IndexedDB -------------------------------------------------------------------------------------------------
  async indexeddb({ SB, H }) {
    const r = H.recorder();
    const db = idb(`sb-${crypto.randomUUID()}`);
    const d = await db.open();
    try {
      const box = mkBox(SB, H, 'idb');
      const gone = mkBox(SB, H, 'idbgone');
      gone.dispose();
      let tx = d.transaction(['inline', 'outline'], 'readwrite');
      tx.objectStore('inline').put({ id: 1, box });
      tx.objectStore('inline').put({ id: 2, boxes: [box, box], m: new Map([['k', box]]), s: new Set([box]) });
      tx.objectStore('inline').put({ id: 3, gone });
      tx.objectStore('inline').put({ id: 9, raw: H.fresh() });
      tx.objectStore('outline').put(box, 'bare');
      tx.objectStore('outline').put({ nested: { box } }, 'nested');
      await db.done(tx);
      tx = d.transaction(['inline', 'outline']);
      const g1 = await db.req(tx.objectStore('inline').get(1));
      r.clean('record with a box holds no secret after readback', g1);
      r.eq('stored box is an empty plain object', Reflect.ownKeys(g1.box).length + Number(SB.SecretBox.isSecretBox(g1.box)), 0);
      r.clean('record with array/Map/Set of boxes holds no secret', await db.req(tx.objectStore('inline').get(2)));
      r.clean('disposed box holds no secret', await db.req(tx.objectStore('inline').get(3)));
      const bare = await db.req(tx.objectStore('outline').get('bare'));
      r.clean('bare box value (out-of-line key) holds no secret', bare);
      r.eq('bare stored box is an empty plain object', Reflect.ownKeys(bare).length, 0);
      r.clean('nested box value holds no secret', await db.req(tx.objectStore('outline').get('nested')));
      r.clean('getAll over the whole inline store holds no secret except the control record', (await db.req(tx.objectStore('inline').getAll())).filter((x) => x.id !== 9));
      r.detects('control: IndexedDB keeps raw synthetic bytes', await db.req(tx.objectStore('inline').get(9)));
      // cursor iteration sees the same data
      let leakedByCursor = 0;
      await new Promise((resolve, reject) => {
        const c = d.transaction('inline').objectStore('inline').openCursor();
        c.onsuccess = () => {
          const cur = c.result;
          if (!cur) return resolve();
          if (cur.value.id !== 9 && H.scan(cur.value).leaked) leakedByCursor++;
          cur.continue();
        };
        c.onerror = () => reject(c.error);
      });
      r.eq('cursor iteration saw no secret outside the control record', leakedByCursor, 0);
      r.eq('assertNoSecretBox flags the record before put()', H.codeOf(() => SB.assertNoSecretBox({ id: 1, box })), 'SECRET_IN_PAYLOAD');
      box.dispose();
    } finally {
      d.close();
      await db.drop();
    }
    return { checks: r.checks };
  },

  // ---- reflection, spreading, JSON, strings, iteration -----------------------------------------------------------
  async 'serialization-surfaces'({ SB, H }) {
    const r = H.recorder();
    const box = mkBox(SB, H, 'surf');
    const marker = '[SecretBox surf redacted]';
    // reflection / spreading
    r.eq('Reflect.ownKeys is empty', Reflect.ownKeys(box).length, 0);
    r.clean('object spread', { ...box });
    r.eq('spread has no keys', Reflect.ownKeys({ ...box }).length, 0);
    r.clean('Object.assign', Object.assign({}, box));
    r.eq('Object.entries empty', Object.entries(box).length, 0);
    r.eq('Object.values empty', Object.values(box).length, 0);
    r.eq('Object.getOwnPropertyNames empty', Object.getOwnPropertyNames(box).length, 0);
    r.eq('Object.getOwnPropertySymbols empty', Object.getOwnPropertySymbols(box).length, 0);
    let forIn = 0;
    for (const _k in box) forIn++;
    r.eq('for...in visits nothing', forIn, 0);
    r.eq('object is frozen', Object.isFrozen(box), true);
    r.eq('cannot attach a property', H.codeOf(() => { 'use strict'; Object.defineProperty(box, 'x', { value: 1 }); }), 'TypeError');
    // JSON
    r.eq('JSON.stringify(box) throws SERIALIZE', H.codeOf(() => JSON.stringify(box)), 'SERIALIZE');
    r.eq('nested JSON.stringify throws SERIALIZE', H.codeOf(() => JSON.stringify({ a: { b: [box] } })), 'SERIALIZE');
    r.eq('JSON.stringify with replacer throws SERIALIZE', H.codeOf(() => JSON.stringify(box, (k, v) => v, 2)), 'SERIALIZE');
    r.eq('JSON.stringify of Map holding a box does not expose it', JSON.stringify({ m: new Map([['k', box]]) }), '{"m":{}}');
    let err;
    try { JSON.stringify(box); } catch (e) { err = e; }
    r.clean('SERIALIZE error message/stack hold no secret', err);
    // strings
    const strs = {
      String: String(box),
      template: `${box}`,
      'concat +': box + '',
      'prefix +': '' + box,
      join: [box].join(','),
      'Array toString': String([box, box]),
      'String.concat': 'x'.concat(box),
      toString: box.toString(),
      'new Error message': new Error(box).message,
      encodeURIComponent: decodeURIComponent(encodeURIComponent(box)),
      URLSearchParams: new URLSearchParams({ k: box }).get('k'),
      Blob: await new Blob([box]).text(),
      Response: await new Response(box).text(),
      FormData: (() => { const f = new FormData(); f.append('k', box); return f.get('k'); })(),
      TextEncoder: new TextDecoder().decode(new TextEncoder().encode(box)),
    };
    for (const [k, v] of Object.entries(strs)) {
      r.clean(`string path "${k}" holds no secret`, v);
      r.ok(`string path "${k}" contains only the redacted marker`, typeof v === 'string' && v.includes('[SecretBox'), String(v));
    }
    r.eq('String(box) is the exact marker', strs.String, marker);
    r.eq('Number(box) is NaN', Number.isNaN(Number(box)), true);
    r.eq('unary plus is NaN', Number.isNaN(+box), true);
    r.eq('Object.prototype.toString', Object.prototype.toString.call(box), '[object Object]');
    sessionStorage.setItem('sb-surface', box);
    r.eq('sessionStorage stores only the redacted marker', sessionStorage.getItem('sb-surface'), marker);
    sessionStorage.removeItem('sb-surface');
    r.detects('control: String(raw Uint8Array) exposes the secret', String(H.fresh()));
    // iteration / array-likes: element values must be absent (undefined/0), never secret bytes
    r.eq('spread into array throws TypeError', H.codeOf(() => [...box]), 'TypeError');
    r.eq('for...of throws TypeError', H.codeOf(() => { for (const _x of box) { /* unreachable */ } }), 'TypeError');
    r.eq('new Set(box) throws TypeError', H.codeOf(() => new Set(box)), 'TypeError');
    r.eq('new Map(box) throws TypeError', H.codeOf(() => new Map(box)), 'TypeError');
    r.eq('Symbol.iterator is absent', Symbol.iterator in box, false);
    const hollow = (name, arr) => {
      r.clean(`${name} holds no secret`, arr);
      r.ok(`${name} elements are only undefined/0`, Array.from(arr).every((x) => x === undefined || x === 0), 'non-empty element found');
    };
    hollow('Array.from(box)', Array.from(box));
    hollow('Uint8Array.from(box)', Uint8Array.from(box));
    hollow('new Uint8Array(box)', new Uint8Array(box));
    hollow('Array.prototype.slice.call(box)', Array.prototype.slice.call(box));
    r.eq('TextDecoder.decode(box) throws TypeError', H.codeOf(() => new TextDecoder().decode(box)), 'TypeError');
    r.eq('new DataView(box) throws TypeError', H.codeOf(() => new DataView(box)), 'TypeError');
    r.eq('crypto.subtle.digest(box) rejects with TypeError', await H.codeOfAsync(() => crypto.subtle.digest('SHA-256', box)), 'TypeError');
    r.eq('no slice/subarray/buffer on the box', [typeof box.slice, typeof box.subarray, typeof box.buffer].join(), 'undefined,undefined,undefined');
    box.dispose();
    return { checks: r.checks };
  },

  // ---- explicit secret access, temporary bytes --------------------------------------------------------------------
  async 'explicit-access'({ SB, H }) {
    const r = H.recorder();
    const box = mkBox(SB, H, 'access');
    let kept;
    const seen = box.use((c) => {
      kept = c;
      const inside = H.bytesEqual(c, H.SECRET);
      c[0] ^= 0xff; // mutate the lent copy
      return inside;
    });
    r.eq('use() lent the exact bytes', seen, true);
    r.eq('lent copy is zero after use() returns', H.isZero(kept), true);
    r.eq('mutating the lent copy did not change the box', box.equals(H.SECRET), true);
    let a;
    let b;
    box.use((c1) => {
      a = c1;
      box.use((c2) => {
        b = c2;
        r.eq('nested use() gets a distinct copy', a !== b && a.buffer !== b.buffer, true);
        c2[1] ^= 0xff;
        r.eq('nested copy mutation does not reach the outer copy', a[1], H.SECRET[1]);
      });
    });
    r.eq('outer copy zero afterwards', H.isZero(a), true);
    r.eq('nested copy zero afterwards', H.isZero(b), true);
    r.eq('use() passes through the return value', box.use(() => 42), 42);
    let afterThrow;
    r.eq('use() rethrows the same error', (() => { const e = new Error('cb'); try { box.use((c) => { afterThrow = c; throw e; }); } catch (x) { return x === e; } return false; })(), true);
    r.eq('lent copy zero after the callback threw', H.isZero(afterThrow), true);
    for (const thrown of ['str', 0, null, undefined, { a: 1 }]) {
      let cp;
      let caught = 'none';
      try { box.use((c) => { cp = c; throw thrown; }); } catch (x) { caught = x; }
      r.ok(`non-Error throw (${typeof thrown}) propagates intact and wipes`, (caught === thrown || (thrown === undefined && caught === undefined)) && H.isZero(cp), String(caught));
    }
    r.eq('box intact after callback failures', box.equals(H.SECRET), true);
    const asyncKept = [];
    const v = await box.useAsync(async (c) => {
      asyncKept.push(c);
      await H.sleep(5);
      return H.bytesEqual(c, H.SECRET);
    });
    r.eq('useAsync saw exact bytes across an await', v, true);
    r.eq('useAsync copy zero after settlement', H.isZero(asyncKept[0]), true);
    r.eq('equals(Uint8Array)', box.equals(H.fresh()), true);
    r.eq('equals(other bytes)', box.equals(H.OTHER), false);
    r.eq('equals(shorter bytes)', box.equals(H.SECRET.slice(0, 31)), false);
    const peer = mkBox(SB, H, 'peer');
    r.eq('equals(SecretBox)', box.equals(peer), true);
    r.eq('length getter', box.length, 32);
    r.eq('label getter', box.label, 'access');
    // copyOf wiping and validation
    const src = H.fresh();
    const c1 = SB.SecretBox.copyOf(src);
    r.eq('copyOf wipes its source by default', H.isZero(src), true);
    r.eq('default label', c1.label, 'secret');
    const keep = H.fresh();
    SB.SecretBox.copyOf(keep, { wipeSource: false }).dispose();
    r.eq('wipeSource:false leaves the caller copy', H.bytesEqual(keep, H.SECRET), true);
    for (const [name, bad] of [['empty', new Uint8Array(0)], ['string', 'abc'], ['number[]', [1, 2, 3]], ['ArrayBuffer', new ArrayBuffer(8)], ['DataView', new DataView(new ArrayBuffer(8))], ['null', null], ['undefined', undefined], ['plain object', { length: 4 }]]) {
      r.eq(`copyOf rejects ${name}`, H.codeOf(() => SB.SecretBox.copyOf(bad)), 'INVALID_INPUT');
    }
    for (const label of ['', 'has space', 'x'.repeat(33), 'ünï', '<img>', 'a\nb']) r.eq(`label ${JSON.stringify(label)} rejected`, H.codeOf(() => SB.SecretBox.copyOf(H.fresh(), { label })), 'INVALID_INPUT');
    r.eq('Uint8Array subclass with overridden fill is still wiped', (() => {
      class Evil extends Uint8Array { fill() { return this; } }
      const e = new Evil(H.fresh());
      SB.wipe(e);
      return H.isZero(e);
    })(), true);
    r.eq('wipe skips null/undefined', H.codeOf(() => SB.wipe(null, undefined)), undefined);
    c1.dispose();
    peer.dispose();
    box.dispose();
    return { checks: r.checks };
  },

  // ---- scopes ----------------------------------------------------------------------------------------------------
  async 'scope-cleanup'({ SB, H }) {
    const r = H.recorder();
    let tracked;
    let boxed;
    let src;
    const out = SB.withScope((s) => {
      tracked = s.track(H.fresh());
      src = H.fresh();
      boxed = s.box(src, 'scoped');
      r.eq('scope.box wipes its source immediately', H.isZero(src), true);
      return 7;
    });
    r.eq('withScope returns the value', out, 7);
    r.eq('tracked buffer wiped on success', H.isZero(tracked), true);
    r.eq('scope box disposed on success', boxed.disposed, true);
    let t2;
    let b2;
    const boom = new Error('boom');
    const caught = H.codeOf(() => SB.withScope((s) => { t2 = s.track(H.fresh()); b2 = s.box(H.fresh(), 'e'); throw boom; }));
    r.eq('withScope rethrows the original error', caught, 'Error');
    r.eq('tracked buffer wiped on throw', H.isZero(t2), true);
    r.eq('scope box disposed on throw', b2.disposed, true);
    let t3;
    r.eq('withScope(async) is ASYNC_IN_SYNC_USE', H.codeOf(() => SB.withScope(async (s) => { t3 = s.track(H.fresh()); })), 'ASYNC_IN_SYNC_USE');
    r.eq('tracked buffer wiped when misused with async', H.isZero(t3), true);
    // keep() ownership transfer
    let kept;
    SB.withScope((s) => {
      kept = s.keep(s.box(H.fresh(), 'kept'));
      s.box(H.fresh(), 'dropped');
    });
    r.eq('kept box survives scope close', kept.disposed, false);
    r.eq('kept box still holds the secret', kept.equals(H.SECRET), true);
    kept.dispose();
    // closed scope and idempotent close
    const s = new SB.SecretScope();
    const early = s.track(H.fresh());
    s.close();
    s.close();
    r.eq('close is idempotent', H.isZero(early), true);
    const late = H.fresh();
    r.eq('track on a closed scope is DISPOSED', H.codeOf(() => s.track(late)), 'DISPOSED');
    r.eq('late registration is wiped', H.isZero(late), true);
    const lateSrc = H.fresh();
    r.eq('box on a closed scope is DISPOSED', H.codeOf(() => s.box(lateSrc, 'late')), 'DISPOSED');
    r.eq('track rejects non-Uint8Array', H.codeOf(() => new SB.SecretScope().track([1, 2, 3])), 'INVALID_INPUT');
    // async scopes
    let ta;
    let ba;
    const av = await SB.withScopeAsync(async (sc) => { ta = sc.track(H.fresh()); ba = sc.box(H.fresh(), 'a'); await H.sleep(5); return 'ok'; });
    r.eq('withScopeAsync returns the value', av, 'ok');
    r.eq('async tracked wiped after success', H.isZero(ta), true);
    r.eq('async box disposed after success', ba.disposed, true);
    let tr;
    let br;
    const failure = new Error('async boom');
    let got;
    try { await SB.withScopeAsync(async (sc) => { tr = sc.track(H.fresh()); br = sc.box(H.fresh(), 'r'); await H.sleep(5); throw failure; }); } catch (e) { got = e; }
    r.eq('withScopeAsync rethrows the same error', got === failure, true);
    r.eq('async tracked wiped after rejection', H.isZero(tr), true);
    r.eq('async box disposed after rejection', br.disposed, true);
    return { checks: r.checks };
  },

  // ---- exceptions and asynchronous callback rejection -------------------------------------------------------------
  async 'async-rejection'({ SB, H }) {
    const r = H.recorder();
    r.eq('control: page unhandledrejection listener fires for a deliberate rejection', await pageUnhandledControl(H), 1);
    const before = window.__unhandled.length;
    const box = mkBox(SB, H, 'async');
    // use() given an async callback that rejects later
    let lent;
    const code = H.codeOf(() => box.use(async (c) => { lent = c; await H.sleep(5); throw new Error('late failure'); }));
    r.eq('use(async) is ASYNC_IN_SYNC_USE', code, 'ASYNC_IN_SYNC_USE');
    r.eq('lent copy wiped immediately', H.isZero(lent), true);
    // use() with a thenable whose then throws / never settles
    r.eq('thenable with throwing then is still ASYNC_IN_SYNC_USE', H.codeOf(() => box.use(() => ({ then() { throw new Error('x'); } }))), 'ASYNC_IN_SYNC_USE');
    r.eq('non-callable then is returned as data', typeof box.use(() => ({ then: 1 })).then, 'number');
    // useAsync rejection
    let cp;
    const err = new Error('rejected');
    let got;
    try { await box.useAsync(async (c) => { cp = c; await H.sleep(3); throw err; }); } catch (e) { got = e; }
    r.eq('useAsync rejects with the original error', got === err, true);
    r.eq('copy wiped after rejection', H.isZero(cp), true);
    r.eq('box usable after a rejected useAsync', box.equals(H.SECRET), true);
    r.clean('rejection error holds no secret', got);
    // useAsync given a sync-throwing function
    let cp2;
    r.eq('sync throw inside useAsync becomes a rejection', await H.codeOfAsync(() => box.useAsync((c) => { cp2 = c; throw new TypeError('sync'); })), 'TypeError');
    r.eq('copy wiped after sync throw in useAsync', H.isZero(cp2), true);
    // dispose while a useAsync is in flight: the lent copy is independent and is wiped when the callback settles
    let inflight;
    const p = box.useAsync(async (c) => { inflight = c; await H.sleep(20); return H.bytesEqual(c, H.SECRET); });
    box.dispose();
    r.eq('in-flight lent copy unaffected by dispose', await p, true);
    r.eq('in-flight copy wiped on settlement', H.isZero(inflight), true);
    r.eq('new useAsync after dispose rejects with DISPOSED', await H.codeOfAsync(() => box.useAsync(async () => 1)), 'DISPOSED');
    // concurrent sequences
    const live = mkBox(SB, H, 'concurrent');
    const copies = [];
    const outcomes = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) =>
        live.useAsync(async (c) => {
          copies.push(c);
          await H.sleep(1 + (i % 7));
          if (i % 3 === 0) throw new Error(`fail-${i}`);
          return i;
        }),
      ),
    );
    r.eq('50 concurrent useAsync settled', outcomes.length, 50);
    r.eq('every concurrent copy wiped', copies.every(H.isZero), true);
    r.eq('rejections and fulfilments as expected', outcomes.filter((o) => o.status === 'rejected').length, 17);
    r.eq('box intact after concurrency', live.equals(H.SECRET), true);
    live.dispose();
    await H.sleep(60);
    r.eq('no unhandledrejection reached the page', window.__unhandled.length - before, 0);
    return { checks: r.checks };
  },

  // ---- disposal, repeated disposal, use after disposal -------------------------------------------------------------
  async disposal({ SB, H }) {
    const r = H.recorder();
    const box = mkBox(SB, H, 'dispose');
    const peer = mkBox(SB, H, 'peer2');
    box.dispose();
    for (let i = 0; i < 5; i++) box.dispose();
    r.eq('repeated dispose never throws', box.disposed, true);
    r.eq('length is 0 once disposed', box.length, 0);
    r.eq('label survives disposal', box.label, 'dispose');
    r.eq('use after dispose is DISPOSED', H.codeOf(() => box.use(() => 0)), 'DISPOSED');
    r.eq('useAsync after dispose is DISPOSED', await H.codeOfAsync(() => box.useAsync(async () => 0)), 'DISPOSED');
    r.eq('take after dispose is DISPOSED', H.codeOf(() => box.take()), 'DISPOSED');
    r.eq('equals on a disposed box is DISPOSED', H.codeOf(() => box.equals(H.SECRET)), 'DISPOSED');
    r.eq('equals(disposed box) is DISPOSED', H.codeOf(() => peer.equals(box)), 'DISPOSED');
    r.eq('string path still redacted after dispose', String(box), '[SecretBox dispose redacted]');
    r.eq('JSON still throws SERIALIZE after dispose', H.codeOf(() => JSON.stringify(box)), 'SERIALIZE');
    r.eq('isSecretBox stays true after dispose', SB.SecretBox.isSecretBox(box), true);
    r.eq('assertNoSecretBox still flags a disposed box', H.codeOf(() => SB.assertNoSecretBox([box])), 'SECRET_IN_PAYLOAD');
    r.eq('dispose then scope close is harmless', H.codeOf(() => SB.withScope((s) => { const b = s.box(H.fresh(), 's'); b.dispose(); })), undefined);
    // methods on objects that merely look like boxes
    const forged = Object.create(SB.SecretBox.prototype);
    r.eq('forged prototype object is not a SecretBox', SB.SecretBox.isSecretBox(forged), false);
    for (const m of ['use', 'take', 'dispose', 'equals', 'toString']) {
      r.eq(`${m}.call(forged) fails closed with INVALID_INPUT`, H.codeOf(() => SB.SecretBox.prototype[m].call(forged, m === 'use' ? () => 0 : H.SECRET)), 'INVALID_INPUT');
    }
    r.eq('getters on a forged object fail closed', H.codeOf(() => forged.length), 'INVALID_INPUT');
    r.eq('methods on a plain object fail closed', H.codeOf(() => SB.SecretBox.prototype.dispose.call({})), 'INVALID_INPUT');
    // take() ownership
    const t = mkBox(SB, H, 'own');
    const out = t.take();
    r.eq('take() returns the bytes', H.bytesEqual(out, H.SECRET), true);
    r.eq('take() disposes the box', t.disposed, true);
    r.eq('take() does not wipe what it returns', H.isZero(out), false);
    t.dispose();
    r.eq('dispose after take does not wipe the caller-owned bytes', H.bytesEqual(out, H.SECRET), true);
    SB.wipe(out);
    r.eq('caller wipes the taken bytes', H.isZero(out), true);
    peer.dispose();
    return { checks: r.checks };
  },

  // ---- assertNoSecretBox -------------------------------------------------------------------------------------------
  async 'payload-guard'({ SB, H }) {
    const r = H.recorder();
    const box = mkBox(SB, H, 'guard');
    const sym = Symbol('s');
    const cyc = { box };
    cyc.self = cyc;
    const cases = {
      direct: box,
      'array element': [1, box],
      'object property': { a: { b: box } },
      'symbol key': { [sym]: box },
      'Map key': new Map([[box, 1]]),
      'Map value': new Map([[1, box]]),
      Set: new Set([box]),
      cycle: cyc,
      'class field': new (class Holder { constructor() { this.k = box; } })(),
      'error cause': new Error('x', { cause: box }),
      'typed array expando': Object.assign(new Uint8Array(4), { box }),
    };
    for (const [name, payload] of Object.entries(cases)) r.eq(`flags ${name}`, H.codeOf(() => SB.assertNoSecretBox(payload)), 'SECRET_IN_PAYLOAD');
    r.eq('passes primitives and null', H.codeOf(() => { SB.assertNoSecretBox(1); SB.assertNoSecretBox('s'); SB.assertNoSecretBox(null); SB.assertNoSecretBox(undefined); }), undefined);
    r.eq('passes a structuredClone of a box (empty object)', H.codeOf(() => SB.assertNoSecretBox(structuredClone(box))), undefined);
    r.eq('accessor properties fail closed (never invoked)', (() => { let called = false; const o = { get x() { called = true; return box; } }; const c = H.codeOf(() => SB.assertNoSecretBox(o)); return `${c}:${called}`; })(), 'INVALID_INPUT:false');
    const deep = {};
    let cur = deep;
    for (let i = 0; i < 40; i++) cur = cur.n = {};
    r.eq('too-deep structures fail closed', H.codeOf(() => SB.assertNoSecretBox(deep)), 'INVALID_INPUT');
    r.eq('WeakMap fails closed', H.codeOf(() => SB.assertNoSecretBox(new WeakMap())), 'INVALID_INPUT');
    r.eq('DOM node does not crash the guard with a foreign error', ['SECRET_IN_PAYLOAD', 'INVALID_INPUT', undefined].includes(H.codeOf(() => SB.assertNoSecretBox(document.body))), true);
    box.dispose();
    return { checks: r.checks };
  },

  // ---- Web Crypto randomness ---------------------------------------------------------------------------------------
  async random({ SB, H }) {
    const r = H.recorder();
    const a = SB.SecretBox.random(32, { label: 'rnd' });
    const b = SB.SecretBox.random(32);
    r.eq('random length', a.length, 32);
    r.eq('two random boxes differ', a.equals(b), false);
    r.eq('random is not all zero', a.use((c) => !H.isZero(c)), true);
    const big = SB.SecretBox.random(65536);
    r.eq('65536 bytes accepted by this engine', big.length, 65536);
    r.eq('large random box not constant', big.use((c) => new Set(c).size > 200), true);
    r.eq('65537 rejected', H.codeOf(() => SB.SecretBox.random(65537)), 'INVALID_INPUT');
    r.eq('0 rejected', H.codeOf(() => SB.SecretBox.random(0)), 'INVALID_INPUT');
    r.eq('NaN rejected', H.codeOf(() => SB.SecretBox.random(NaN)), 'INVALID_INPUT');
    r.eq('1.5 rejected', H.codeOf(() => SB.SecretBox.random(1.5)), 'INVALID_INPUT');
    r.eq('injected rng is used', SB.SecretBox.random(4, { rng: { getRandomValues: (x) => { x.fill(9); return x; } } }).use((c) => c.every((v) => v === 9)), true);
    r.eq('random box serializes to nothing', H.codeOf(() => JSON.stringify(a)), 'SERIALIZE');
    a.dispose(); b.dispose(); big.dispose();
    return { checks: r.checks };
  },

  // ---- engine-specific edges: other realms and duplicate module instances ------------------------------------------
  async 'realm-edges'({ SB, H }) {
    const r = H.recorder();
    const frame = document.createElement('iframe');
    frame.srcdoc = '<!doctype html><title>realm</title>';
    const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
    document.body.append(frame);
    await loaded;
    const win = frame.contentWindow; // captured once: never re-read after a possible document swap
    try {
      const Foreign = win.Uint8Array;
      const foreign = new Foreign(H.fresh());
      // Detector controls: the scanner must also see secrets inside objects that belong to another realm.
      r.detects('cross-realm Uint8Array', new Foreign(H.fresh()));
      r.detects('cross-realm ArrayBuffer', new win.Uint8Array(H.fresh()).buffer);
      r.detects('cross-realm Map value', new win.Map([['k', H.fresh()]]));
      r.detects('cross-realm Set member', new win.Set([H.fresh()]));
      r.detects('cross-realm Error message', new win.Error(H.hex(H.SECRET)));
      r.detects('JSON.stringify(Uint8Array) object form', JSON.stringify(H.fresh()));
      r.detects('byte list with trailing junk', [...H.SECRET, 300, 'tag']);
      // Characterization of documented fail-closed behaviour: a cross-realm Uint8Array is not `instanceof Uint8Array`.
      r.eq('copyOf rejects a cross-realm Uint8Array (INVALID_INPUT)', H.codeOf(() => SB.SecretBox.copyOf(foreign)), 'INVALID_INPUT');
      r.eq('rejected cross-realm source is left untouched (caller must wipe)', H.bytesEqual(foreign, H.SECRET), true);
      SB.wipe(foreign);
      r.eq('wipe() clears a cross-realm Uint8Array', H.isZero(foreign), true);
      const box = mkBox(SB, H, 'realm');
      r.clean('a box cloned inside another realm holds no secret', win.structuredClone(box));
      const delivered = await Promise.race([
        new Promise((resolve) => {
          win.addEventListener('message', (e) => resolve(e.data), { once: true });
          win.postMessage({ box }, '*');
        }),
        H.sleep(5000).then(() => 'TIMEOUT'),
      ]);
      r.ok('postMessage into the other realm was delivered', delivered !== 'TIMEOUT', 'no message within 5 s');
      r.clean('a box posted into another realm holds no secret', delivered);
      // KNOWN LIMITATION (reported; production repair is owned by open PR #914's files): assertNoSecretBox walks Map/Set/WeakMap
      // through `instanceof`, which is false for containers from another realm. Nothing secret is exposed (a box clones to {}),
      // but the guard stays silent. These expectations must be flipped when the guard is made realm-independent.
      r.eq('KNOWN LIMITATION: guard does not see a box inside a cross-realm Map', H.codeOf(() => SB.assertNoSecretBox(new win.Map([['k', box]]))), undefined);
      r.eq('KNOWN LIMITATION: guard does not see a box inside a cross-realm Set', H.codeOf(() => SB.assertNoSecretBox(new win.Set([box]))), undefined);
      r.eq('KNOWN LIMITATION: guard does not fail closed on a cross-realm WeakMap', H.codeOf(() => SB.assertNoSecretBox(new win.WeakMap())), undefined);
      r.eq('guard still sees a box inside a cross-realm Array', H.codeOf(() => SB.assertNoSecretBox(new win.Array(box))), 'SECRET_IN_PAYLOAD');
      r.clean('a box inside a cross-realm Map still clones to nothing', structuredClone(new win.Map([['k', box]])));
      box.dispose();
    } finally {
      frame.remove();
    }
    // A second module instance (e.g. two bundles) has its own private WeakMap.
    const dup = await import(`/dist/secretBox.js?dup=${Math.random().toString(36).slice(2)}`);
    const other = dup.SecretBox.copyOf(H.fresh(), { label: 'dup' });
    r.eq('a box from a duplicate module instance is not recognised by isSecretBox', SB.SecretBox.isSecretBox(other), false);
    r.eq('methods of the first instance fail closed on a foreign-instance box', H.codeOf(() => SB.SecretBox.prototype.dispose.call(other)), 'INVALID_INPUT');
    r.clean('a duplicate-instance box still clones to nothing', structuredClone({ other }));
    r.eq('the duplicate instance still guards its own boxes', H.codeOf(() => dup.assertNoSecretBox({ other })), 'SECRET_IN_PAYLOAD');
    r.eq('KNOWN LIMITATION: the first instance guard does not see a duplicate-instance box', H.codeOf(() => SB.assertNoSecretBox({ other })), undefined);
    other.dispose();
    return { checks: r.checks };
  },

  // ---- informational probe of a known defect (never fails the run; the value is recorded in the evidence) -----------
  // On main, withScope() given a REJECTING promise throws ASYNC_IN_SYNC_USE but never attaches a handler to the promise,
  // so the rejection surfaces as an unhandled rejection. Repair is owned by open PR #914 (scope.ts).
  async 'known-defect-probe'({ SB, H }) {
    const r = H.recorder();
    r.eq('control: page unhandledrejection listener fires for a deliberate rejection', await pageUnhandledControl(H), 1);
    const before = window.__unhandled.length;
    const code = H.codeOf(() => SB.withScope(() => Promise.reject(new Error('probe'))));
    r.eq('withScope(rejecting promise) is ASYNC_IN_SYNC_USE', code, 'ASYNC_IN_SYNC_USE');
    await H.sleep(100);
    const leaked = window.__unhandled.length - before;
    window.__unhandled.length = before;
    return { checks: r.checks, info: { withScopeRejectionUnhandledEvents: leaked, defectPresent: leaked > 0 } };
  },

  // ---- console logging --------------------------------------------------------------------------------------------
  async 'console-output'({ SB, H }) {
    const box = mkBox(SB, H, 'logged');
    console.log('OBJ', box);
    console.log('OBJ', { nested: box });
    console.warn('OBJ', [box]);
    console.error('OBJ', box);
    console.log('STR', String(box));
    console.info('STR', `${box}`);
    console.info('FMT %s', box);
    console.log('CONTROL', H.hex(H.SECRET));
    box.dispose();
    return { checks: [] };
  },

  // ---- bounded native browser stress -------------------------------------------------------------------------------
  async stress({ SB, H, params }) {
    const r = H.recorder();
    const p = { cycles: 2000, channel: 500, worker: 200, idb: 100, rejections: 300, ...params };
    const rng = H.mulberry32(p.seed ?? 20261209);
    const counts = { cycles: 0, channel: 0, worker: 0, idb: 0, rejections: 0, failures: 0 };
    const fail = (msg) => { counts.failures++; if (counts.failures <= 5) r.ok(`stress: ${msg}`, false, msg); };
    r.eq('control: page unhandledrejection listener fires for a deliberate rejection', await pageUnhandledControl(H), 1);
    const before = window.__unhandled.length;
    const t0 = performance.now();

    // allocation / access / disposal cycles
    for (let i = 0; i < p.cycles; i++) {
      const len = 1 + Math.floor(rng() * 96);
      const src = new Uint8Array(len).map(() => 1 + Math.floor(rng() * 255));
      const expect = src.slice();
      const box = SB.SecretBox.copyOf(src, { label: 'stress' });
      if (!H.isZero(src)) fail('source not wiped');
      const mode = Math.floor(rng() * 5);
      let lent;
      if (mode === 0) box.use((c) => { lent = c; if (!H.bytesEqual(c, expect)) fail('lent bytes wrong'); });
      else if (mode === 1) { const t = box.take(); if (!H.bytesEqual(t, expect) || !box.disposed) fail('take wrong'); SB.wipe(t); }
      else if (mode === 2) { if (H.codeOf(() => JSON.stringify({ box })) !== 'SERIALIZE') fail('json did not throw'); }
      else if (mode === 3) { const c = structuredClone({ box }); if (Reflect.ownKeys(c.box).length !== 0) fail('clone has keys'); }
      else if (!box.equals(expect)) fail('equals false');
      if (lent && !H.isZero(lent)) fail('lent copy not wiped');
      box.dispose();
      box.dispose();
      if (H.codeOf(() => box.use(() => 0)) !== 'DISPOSED') fail('use after dispose');
      counts.cycles++;
    }

    // MessageChannel
    for (let i = 0; i < p.channel; i++) {
      const { port1, port2 } = new MessageChannel();
      const box = mkBox(SB, H, 'chan');
      const got = await new Promise((resolve) => { port2.onmessage = (e) => resolve(e.data); port1.postMessage({ box }); });
      port1.close(); port2.close();
      if (H.scan(got).leaked || Reflect.ownKeys(got.box).length !== 0) fail('channel leak');
      box.dispose();
      counts.channel++;
    }

    // Worker round trips (reuse one worker; spawn a fresh one every 50 to exercise lifecycle)
    let w = spawnWorker(H);
    const expected = await H.sha256Hex(H.SECRET);
    for (let i = 0; i < p.worker; i++) {
      if (i > 0 && i % 50 === 0) { w.terminate(); w = spawnWorker(H); }
      const box = mkBox(SB, H, 'wstress');
      if ((await w.call('inspect', { payload: { box } })).result.scan.leaked) fail('worker leak');
      const t = box.take();
      const ab = t.buffer;
      const d = (await w.call('digest', { buffer: ab }, [ab])).result;
      if (ab.byteLength !== 0 || d.sha256 !== expected) fail('worker transfer wrong');
      counts.worker++;
    }
    w.terminate();

    // IndexedDB
    const db = idb(`sb-stress-${crypto.randomUUID()}`);
    const d = await db.open();
    try {
      for (let i = 0; i < p.idb; i++) {
        const box = mkBox(SB, H, 'idbs');
        const tx = d.transaction('inline', 'readwrite');
        tx.objectStore('inline').put({ id: i, box });
        await db.done(tx);
        const got = await db.req(d.transaction('inline').objectStore('inline').get(i));
        if (H.scan(got).leaked || Reflect.ownKeys(got.box).length !== 0) fail('idb leak');
        box.dispose();
        counts.idb++;
      }
    } finally { d.close(); await db.drop(); }

    // asynchronous cleanup and rejection sequences
    for (let i = 0; i < p.rejections; i++) {
      const box = mkBox(SB, H, 'rej');
      const kind = Math.floor(rng() * 4);
      let lent;
      if (kind === 0) {
        if (H.codeOf(() => box.use(async (c) => { lent = c; throw new Error('r'); })) !== 'ASYNC_IN_SYNC_USE') fail('async use code');
      } else if (kind === 1) {
        if ((await H.codeOfAsync(() => box.useAsync(async (c) => { lent = c; await Promise.resolve(); throw new Error('r'); }))) !== 'Error') fail('useAsync reject code');
      } else if (kind === 2) {
        let t;
        if ((await H.codeOfAsync(() => SB.withScopeAsync(async (s) => { t = s.track(H.fresh()); throw new RangeError('r'); }))) !== 'RangeError' || !H.isZero(t)) fail('scope reject');
      } else {
        const pr = box.useAsync(async (c) => { lent = c; await H.sleep(0); return 1; });
        box.dispose();
        await pr;
      }
      if (lent && !H.isZero(lent)) fail('rejection left a live copy');
      box.dispose();
      counts.rejections++;
    }
    await H.sleep(50);
    const unhandled = window.__unhandled.length - before;
    if (unhandled !== 0) fail(`unhandled rejections: ${unhandled}`);
    r.eq('stress cycles completed', counts.cycles, p.cycles);
    r.eq('stress channel completed', counts.channel, p.channel);
    r.eq('stress worker completed', counts.worker, p.worker);
    r.eq('stress idb completed', counts.idb, p.idb);
    r.eq('stress rejections completed', counts.rejections, p.rejections);
    r.eq('stress failures', counts.failures, 0);
    return { checks: r.checks, counts, seed: p.seed ?? 20261209, ms: Math.round(performance.now() - t0) };
  },
};
