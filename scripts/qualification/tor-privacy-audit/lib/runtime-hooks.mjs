// Page-side instrumentation for the Chromium runtime capture. `pageHooks` is serialised with Function.prototype.toString
// and injected before any page script runs (context.addInitScript), so it must not reference module scope. It records
// WHICH sensitive browser APIs the page touched (counts, first call sites, non-secret details) in window.__gpAudit.
// It never stores argument values: only a boolean per canary name ("this value contained canary X").
//
// Limits: dedicated workers get no hooks (the scanner worker is covered by the static detectors); a page that deletes
// or shadows the hooked prototypes before use would evade them; Chromium only, so this is not Tor Browser evidence.

/* eslint-disable no-undef */
export function pageHooks(NEEDLES) {
  if (window.__gpAudit) return;
  const A = { calls: Object.create(null), listeners: Object.create(null), randoms: [], log: [] };
  Object.defineProperty(window, '__gpAudit', { value: A, enumerable: false });
  const names = Object.keys(NEEDLES);
  const canaryNames = (v) => {
    if (typeof v !== 'string') return [];
    const out = [];
    for (const n of names) for (const needle of NEEDLES[n]) if (v.includes(needle)) { out.push(n); break; }
    return out;
  };
  const where = () => {
    try {
      for (const l of new Error().stack.split('\n').slice(2)) {
        const m = /(assets\/[^\s):]+:\d+:\d+)/.exec(l);
        if (m) return m[1];
      }
    } catch { /* ignore */ }
    return '';
  };
  const rec = (api, detail) => {
    const c = A.calls[api] ?? (A.calls[api] = { n: 0, sites: [], detail: [] });
    c.n += 1;
    if (c.sites.length < 3) { const w = where(); if (w !== '' && !c.sites.includes(w)) c.sites.push(w); }
    if (detail !== undefined && c.detail.length < 12) c.detail.push(detail);
  };
  const safe = (fn, what) => { try { fn(); } catch (e) { A.log.push(`hook ${what} failed: ${String(e && e.message).slice(0, 80)}`); } };
  const hookGetter = (obj, prop, api) => safe(() => {
    let o = obj;
    let d;
    while (o && !(d = Object.getOwnPropertyDescriptor(o, prop))) o = Object.getPrototypeOf(o);
    if (!d || !d.get) return;
    Object.defineProperty(o, prop, { ...d, get() { rec(api); return d.get.call(this); } });
  }, api);
  const hookMethod = (obj, prop, api, detail) => safe(() => {
    if (!obj) return;
    const orig = obj[prop];
    if (typeof orig !== 'function') return;
    obj[prop] = function (...args) {
      let d;
      try { d = detail ? detail.apply(this, args) : undefined; } catch { d = undefined; }
      rec(api, d);
      return orig.apply(this, args);
    };
  }, api);
  const hookCtor = (name, api, detail) => safe(() => {
    const O = window[name];
    if (typeof O !== 'function') return;
    window[name] = new Proxy(O, {
      construct(t, args, nt) { let d; try { d = detail ? detail(args) : undefined; } catch { d = undefined; } rec(api, d); return Reflect.construct(t, args, nt); },
      apply(t, th, args) { rec(api); return Reflect.apply(t, th, args); },
    });
  }, api);

  // Fingerprint surface: navigator, screen, window metrics, time zone, canvas, WebGL, audio, fonts.
  for (const p of ['userAgent', 'appVersion', 'platform', 'vendor', 'language', 'languages', 'hardwareConcurrency', 'deviceMemory', 'plugins', 'mimeTypes',
    'maxTouchPoints', 'webdriver', 'doNotTrack', 'connection', 'cookieEnabled', 'userAgentData', 'onLine', 'mediaDevices', 'clipboard', 'storage',
    'serviceWorker', 'locks', 'permissions', 'wakeLock', 'credentials', 'geolocation', 'bluetooth', 'usb', 'hid', 'serial']) hookGetter(Navigator.prototype, p, `navigator.${p}`);
  hookMethod(Navigator.prototype, 'getBattery', 'navigator.getBattery');
  hookMethod(Navigator.prototype, 'sendBeacon', 'navigator.sendBeacon');
  hookMethod(Navigator.prototype, 'share', 'navigator.share');
  for (const p of ['width', 'height', 'availWidth', 'availHeight', 'availLeft', 'availTop', 'colorDepth', 'pixelDepth', 'orientation']) hookGetter(Screen.prototype, p, `screen.${p}`);
  for (const p of ['devicePixelRatio', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'screenX', 'screenY', 'screenLeft', 'screenTop']) hookGetter(window, p, `window.${p}`);
  hookGetter(Document.prototype, 'referrer', 'document.referrer');
  hookGetter(Document.prototype, 'fonts', 'document.fonts');
  hookMethod(Date.prototype, 'getTimezoneOffset', 'Date.getTimezoneOffset');
  for (const m of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) hookMethod(Date.prototype, m, `Date.${m}`);
  hookMethod(Number.prototype, 'toLocaleString', 'Number.toLocaleString');
  hookMethod(Intl.DateTimeFormat.prototype, 'resolvedOptions', 'Intl.DateTimeFormat.resolvedOptions');
  hookMethod(Intl.NumberFormat.prototype, 'resolvedOptions', 'Intl.NumberFormat.resolvedOptions');
  hookMethod(HTMLCanvasElement.prototype, 'getContext', 'canvas.getContext', (t) => String(t));
  for (const m of ['toDataURL', 'toBlob', 'captureStream']) hookMethod(HTMLCanvasElement.prototype, m, `canvas.${m}`);
  for (const m of ['getImageData', 'measureText']) hookMethod(window.CanvasRenderingContext2D?.prototype, m, `canvas2d.${m}`);
  for (const k of ['WebGLRenderingContext', 'WebGL2RenderingContext']) for (const m of ['getParameter', 'getExtension', 'getSupportedExtensions', 'readPixels']) hookMethod(window[k]?.prototype, m, `${k}.${m}`);
  for (const c of ['AudioContext', 'OfflineAudioContext', 'webkitAudioContext', 'OffscreenCanvas', 'FontFace', 'RTCPeerConnection', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Notification', 'SharedWorker', 'ReportingObserver', 'PerformanceObserver']) hookCtor(c, `new ${c}`, c === 'WebSocket' || c === 'EventSource' ? (a) => String(a[0]).replace(/[?#].*$/, '') : undefined);
  hookCtor('Worker', 'new Worker', (a) => String(a[0]).replace(/[?#].*$/, ''));
  hookCtor('BroadcastChannel', 'new BroadcastChannel', (a) => String(a[0]));
  hookMethod(XMLHttpRequest.prototype, 'open', 'xhr.open', (m, u) => `${m} ${String(u).replace(/[?#].*$/, '')}`);
  hookMethod(window, 'fetch', 'fetch', (u) => String(u && u.url ? u.url : u).replace(/[?#].*$/, ''));
  hookMethod(window, 'open', 'window.open');
  hookMethod(window, 'print', 'window.print');
  hookMethod(window, 'postMessage', 'window.postMessage', (_m, o) => `targetOrigin=${typeof o === 'string' ? o : JSON.stringify(o ?? null)}`);
  hookMethod(MessagePort.prototype, 'postMessage', 'port.postMessage');
  hookMethod(BroadcastChannel.prototype, 'postMessage', 'broadcastChannel.postMessage', (m) => canaryNames(typeof m === 'string' ? m : JSON.stringify(m ?? null)).join(','));
  hookMethod(ServiceWorkerContainer.prototype, 'register', 'serviceWorker.register');
  hookMethod(URL, 'createObjectURL', 'URL.createObjectURL');
  safe(() => { for (const m of ['instantiate', 'compile', 'instantiateStreaming', 'compileStreaming']) hookMethod(WebAssembly, m, `WebAssembly.${m}`); }, 'WebAssembly');
  hookMethod(Notification, 'requestPermission', 'Notification.requestPermission');
  hookMethod(Permissions.prototype, 'query', 'permissions.query', (d) => String(d && d.name));
  hookMethod(MediaDevices.prototype, 'getUserMedia', 'mediaDevices.getUserMedia');
  hookMethod(MediaDevices.prototype, 'enumerateDevices', 'mediaDevices.enumerateDevices');
  hookMethod(Document.prototype, 'createElement', 'document.createElement', (t) => String(t).toLowerCase());

  // Persistent state: storage writes (key, size, canary flag), cookies, IndexedDB, caches.
  const kind = (s) => (s === window.localStorage ? 'localStorage' : 'sessionStorage');
  hookMethod(Storage.prototype, 'setItem', 'storage.setItem', function (k, v) { return { store: kind(this), key: String(k), len: String(v).length, canary: canaryNames(String(v)) }; });
  hookMethod(Storage.prototype, 'removeItem', 'storage.removeItem', function (k) { return { store: kind(this), key: String(k) }; });
  hookMethod(Storage.prototype, 'clear', 'storage.clear', function () { return { store: kind(this) }; });
  hookMethod(IDBFactory.prototype, 'open', 'indexedDB.open', (n) => String(n));
  hookMethod(IDBFactory.prototype, 'deleteDatabase', 'indexedDB.deleteDatabase', (n) => String(n));
  hookMethod(IDBFactory.prototype, 'databases', 'indexedDB.databases');
  for (const m of ['put', 'add']) hookMethod(IDBObjectStore.prototype, m, `idb.${m}`, function (v) { let s = ''; try { s = JSON.stringify(v, (_k, x) => (typeof x === 'string' ? x : x instanceof ArrayBuffer || ArrayBuffer.isView(x) ? '' : x)) ?? ''; } catch { s = ''; } return { db: this.transaction.db.name, store: this.name, canary: canaryNames(s) }; });
  safe(() => {
    const d = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (d && d.set) Object.defineProperty(Document.prototype, 'cookie', { ...d, set(v) { rec('document.cookie.set'); return d.set.call(this, v); } });
  }, 'cookie');
  hookMethod(window.CacheStorage?.prototype, 'open', 'caches.open', (n) => String(n));
  hookMethod(History.prototype, 'pushState', 'history.pushState', (_s, _t, u) => ({ canary: canaryNames(String(u ?? '')), query: /\?/.test(String(u ?? '')), hash: /#/.test(String(u ?? '')) }));
  hookMethod(History.prototype, 'replaceState', 'history.replaceState', (_s, _t, u) => ({ canary: canaryNames(String(u ?? '')), query: /\?/.test(String(u ?? '')), hash: /#/.test(String(u ?? '')) }));
  for (const m of ['writeText', 'readText', 'write', 'read']) hookMethod(window.Clipboard?.prototype, m, `clipboard.${m}`, (t) => ({ canary: canaryNames(typeof t === 'string' ? t : '') }));

  // Crypto: counts only, plus 32-byte-or-longer random outputs kept in memory as canaries for generated key material.
  safe(() => {
    const orig = Crypto.prototype.getRandomValues;
    Crypto.prototype.getRandomValues = function (a) {
      const r = orig.call(this, a);
      try {
        if (a && a.byteLength >= 32 && A.randoms.length < 64) A.randoms.push(Array.from(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), (b) => b.toString(16).padStart(2, '0')).join(''));
        rec('crypto.getRandomValues');
      } catch { /* ignore */ }
      return r;
    };
  }, 'getRandomValues');
  for (const m of ['importKey', 'exportKey', 'deriveBits', 'deriveKey', 'encrypt', 'decrypt', 'digest', 'sign', 'verify', 'generateKey', 'wrapKey', 'unwrapKey']) hookMethod(SubtleCrypto.prototype, m, `subtle.${m}`);

  // Event listeners: which window-level and document-level events the page subscribes to.
  safe(() => {
    const orig = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, ...rest) {
      try {
        const t = this === window ? 'window' : this === document ? 'document' : this instanceof Worker ? 'worker' : this instanceof BroadcastChannel ? 'broadcastChannel' : 'other';
        if (t !== 'other') A.listeners[`${t}:${type}`] = (A.listeners[`${t}:${type}`] ?? 0) + 1;
      } catch { /* ignore */ }
      return orig.call(this, type, ...rest);
    };
  }, 'addEventListener');
}

/** The init script text for context.addInitScript. */
export function initScript(needleTable) {
  return `(${pageHooks.toString()})(${JSON.stringify(needleTable)});`;
}

/**
 * Page-side storage dump (run with page.evaluate). Returns JSON: localStorage, sessionStorage, IndexedDB records (typed
 * arrays as {__b64}), cookies, CacheStorage names, service-worker registrations. Values stay in the Node process.
 */
export async function dumpStoragePage() {
  const b64 = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
  const ser = (v, depth = 0) => {
    if (depth > 8) return { __deep: true };
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === undefined) return v ?? null;
    if (typeof v === 'bigint') return String(v);
    if (v instanceof ArrayBuffer) return { __b64: b64(new Uint8Array(v)) };
    if (ArrayBuffer.isView(v)) return { __b64: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
    if (v instanceof Blob) return { __blob: v.size };
    if (v instanceof Date) return { __date: v.toISOString() };
    if (typeof CryptoKey !== 'undefined' && v instanceof CryptoKey) return { __cryptokey: v.algorithm && v.algorithm.name, extractable: v.extractable, type: v.type };
    if (v instanceof Map) return { __map: [...v].map(([k, x]) => [ser(k, depth + 1), ser(x, depth + 1)]) };
    if (v instanceof Set) return { __set: [...v].map((x) => ser(x, depth + 1)) };
    if (Array.isArray(v)) return v.map((x) => ser(x, depth + 1));
    if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ser(x, depth + 1)]));
    return String(v);
  };
  const out = { local: [], session: [], idb: [], cookies: document.cookie, caches: [], serviceWorkers: 0 };
  for (let i = 0; i < localStorage.length; i += 1) { const k = localStorage.key(i); out.local.push([k, localStorage.getItem(k)]); }
  for (let i = 0; i < sessionStorage.length; i += 1) { const k = sessionStorage.key(i); out.session.push([k, sessionStorage.getItem(k)]); }
  try { out.caches = await caches.keys(); } catch { out.caches = ['(unavailable)']; }
  try { out.serviceWorkers = (await navigator.serviceWorker.getRegistrations()).length; } catch { out.serviceWorkers = -1; }
  const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
  for (const info of dbs) {
    const entry = { name: info.name, version: info.version, stores: [] };
    try {
      const db = await new Promise((res, rej) => { const r = indexedDB.open(info.name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); r.onblocked = () => rej(new Error('blocked')); });
      for (const sname of Array.from(db.objectStoreNames)) {
        const tx = db.transaction(sname, 'readonly');
        const store = tx.objectStore(sname);
        const keys = await req(store.getAllKeys());
        const vals = await req(store.getAll());
        entry.stores.push({ name: sname, keyPath: store.keyPath, records: keys.map((k, i) => ({ key: ser(k), value: ser(vals[i]) })) });
      }
      db.close();
    } catch (e) { entry.error = String(e && e.message).slice(0, 80); }
    out.idb.push(entry);
  }
  return out;
}
