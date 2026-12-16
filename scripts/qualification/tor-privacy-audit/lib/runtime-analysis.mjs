// Turns one runtime capture (lib/runtime.mjs) into findings. Pure: no browser, no filesystem, no network. The input is
// plain JSON, so every rule here is unit-tested with synthetic captures (runtime-analysis.test.mjs) and the browser
// path is proved with planted scripts (runtime-controls.mjs). Chromium results are NOT Tor Browser evidence.
//
// Levels: `fail` blocks the audit, `warn` is a documented residual risk or reviewer decision, `info` is inventory.
// Secrets never appear in findings: they name a canary (`spendKey`), a storage key or an API, not a value.
import { classifyBytes, findCanaries, flattenValue } from './canary.mjs';

const f = (detector, level, message, evidence) => ({ detector, level, file: '(runtime)', message, ...(evidence === undefined ? {} : { evidence }) });

const RPC_HOST = 'rpc.canary-audit.invalid';

/** Hooked browser APIs by policy. `forbid`: any call from app code fails. `allow`: inventory only. Others: warn. */
export const RUNTIME_POLICY = Object.freeze({
  forbid: [
    /^navigator\.(userAgent|appVersion|platform|vendor|hardwareConcurrency|deviceMemory|plugins|mimeTypes|maxTouchPoints|webdriver|doNotTrack|userAgentData|connection|getBattery|geolocation|bluetooth|usb|hid|serial|credentials|share|sendBeacon|mediaDevices)$/,
    /^screen\./,
    /^window\.(outerWidth|outerHeight|screenX|screenY|screenLeft|screenTop|open|print|postMessage)$/,
    /^Date\.getTimezoneOffset$/,
    /^Intl\./,
    /^canvas\.(toDataURL|toBlob|captureStream)$/,
    /^canvas2d\.(getImageData|measureText)$/,
    /^WebGL2?RenderingContext\./,
    /^new (AudioContext|OfflineAudioContext|webkitAudioContext|OffscreenCanvas|FontFace|RTCPeerConnection|WebSocket|EventSource|XMLHttpRequest|Notification|SharedWorker|ReportingObserver)$/,
    /^xhr\.open$/,
    /^document\.fonts$/,
    /^document\.cookie\.set$/,
    /^caches\.open$/,
    /^serviceWorker\.register$/,
    /^WebAssembly\./,
    /^Notification\.requestPermission$/,
    /^mediaDevices\./,
  ],
  allow: [
    'navigator.language', 'navigator.languages', 'navigator.onLine', 'navigator.locks', 'navigator.storage', 'navigator.serviceWorker', 'navigator.wakeLock',
    'navigator.permissions', 'navigator.clipboard', 'navigator.cookieEnabled', 'document.referrer',
    'window.devicePixelRatio', 'window.innerWidth', 'window.innerHeight', 'new PerformanceObserver',
    'crypto.getRandomValues', 'fetch', 'new Worker', 'new BroadcastChannel', 'broadcastChannel.postMessage', 'URL.createObjectURL',
    'storage.setItem', 'storage.removeItem', 'storage.clear', 'indexedDB.open', 'indexedDB.deleteDatabase', 'indexedDB.databases', 'idb.put', 'idb.add',
    'history.pushState', 'history.replaceState', 'document.createElement', 'permissions.query',
    'Date.toLocaleString', 'Date.toLocaleDateString', 'Date.toLocaleTimeString', 'Number.toLocaleString',
  ],
  allowPrefix: ['subtle.'],
  // React's scheduler uses a MessageChannel; it posts `null` to itself. Not a cross-window channel.
  allowSelfPort: 'port.postMessage',
  forbidTags: new Set(['iframe', 'frame', 'frameset', 'embed', 'object', 'script', 'audio', 'video', 'portal']),
  warnTags: new Set(['img', 'source', 'track', 'picture']),
  // Vite's dynamic-import helper creates <link rel=modulepreload> for lazy chunks (same-origin; the request recorder judges the URL).
  infoTags: new Set(['link']),
  clipboard: /^clipboard\./,
});

/** Storage names that may legitimately hold a given canary in plaintext (documented residual risk, reported as warn). */
const DOCUMENTED_PLAINTEXT = Object.freeze({ 'localStorage:ghostpay.settings.v1': new Set(['rpcKey', 'relayerToken']) });
const NAME_OK = /^(?:ghostpay[.:-]|__ghostpay_capability_)/i;

const hayOf = (value) => (typeof value === 'string' ? Buffer.from(value, 'utf8') : flattenValue(value));
const ownCall = (call) => call.sites.length > 0; // calls with no app call site came from the harness itself (page.evaluate)

export const STEP_NAMES = Object.freeze(['load', 'views', 'keys', 'keystore-download', 'vault-save', 'invoice', 'settings-rpc', 'open-invoice', 'hostile-input', 'error-injection', 'external-link', 'reload']);

function analyzeSteps(cap, _canaries, out) {
  const failed = cap.steps.filter((s) => !s.ok);
  for (const s of failed) out.push(f('AUD-RT-STEPS', 'fail', `scenario step "${s.name}" did not complete: ${s.error ?? 'unknown error'}; evidence is incomplete`));
  if (cap.scenario === 'full') {
    const got = new Set(cap.steps.map((s) => s.name));
    for (const name of STEP_NAMES) if (!got.has(name)) out.push(f('AUD-RT-STEPS', 'fail', `scenario step "${name}" never ran`));
  }
  out.push(f('AUD-RT-STEPS', 'info', `${cap.steps.filter((s) => s.ok).length}/${cap.steps.length} scenario steps completed (${cap.scenario}); browser ${cap.version}`));
}

function analyzeNetwork(cap, canaries, out) {
  const offSite = cap.requests.filter((r) => r.offSite);
  const onSite = cap.requests.filter((r) => !r.offSite);
  out.push(f('AUD-RT-NET', 'info', `${onSite.length} same-origin request(s), ${offSite.length} off-site request(s) in the scenario`, { sameOriginByType: count(onSite, (r) => r.resourceType) }));
  for (const r of offSite) {
    const isRpc = r.origin === `https://${RPC_HOST}` && (r.method === 'POST' || r.method === 'OPTIONS') && r.outcome.startsWith('fulfilled');
    const isUserNav = r.navigation && r.method === 'GET' && r.phase === 'external-link';
    if (isRpc) out.push(f('AUD-RT-NET', 'info', `user-configured RPC/relayer request to the synthetic RPC host (${r.method}, methods: ${r.rpcMethods.join(',') || 'preflight'}) in phase ${r.phase}`));
    else if (isUserNav) out.push(f('AUD-RT-NET', 'info', `user-clicked external navigation to ${r.origin} in phase ${r.phase}`));
    else out.push(f('AUD-RT-NET', 'fail', `unexpected off-site request ${r.method} ${r.origin}${r.path} (${r.resourceType}, phase ${r.phase}, ${r.outcome})`));
    if (r.referer !== null && r.referer !== undefined) out.push(f('AUD-RT-REFERER', 'fail', `off-site request to ${r.origin} carried a Referer header (phase ${r.phase})`));
    const allowedInUrl = isRpc ? new Set(['rpcKey', 'relayerToken']) : new Set();
    for (const c of r.urlCanary) if (!allowedInUrl.has(c)) out.push(f('AUD-RT-LEAK', 'fail', `canary ${c} appears in the URL of an off-site request to ${r.origin} (phase ${r.phase})`));
    for (const c of r.headerCanary) out.push(f('AUD-RT-LEAK', 'fail', `canary ${c} appears in a request header to ${r.origin} (phase ${r.phase})`));
    for (const c of r.postCanary) out.push(f('AUD-RT-LEAK', 'fail', `canary ${c} appears in the body of a request to ${r.origin} (phase ${r.phase})`));
  }
  for (const r of onSite) {
    for (const c of [...r.urlCanary, ...r.headerCanary, ...r.postCanary]) out.push(f('AUD-RT-LEAK', 'fail', `canary ${c} appears in a same-origin request ${r.method} ${r.path} (phase ${r.phase})`));
    if (r.hasQuery) out.push(f('AUD-RT-LEAK', 'warn', `same-origin request ${r.method} ${r.path} carries a query string (phase ${r.phase})`));
  }
  for (const w of cap.websockets) out.push(f('AUD-RT-NET', 'fail', `WebSocket opened to ${w.origin} (phase ${w.phase})`));
  if (cap.errorInjection !== null && cap.errorInjection !== undefined) {
    if (cap.errorInjection.requestsDuring === 0) out.push(f('AUD-RT-ERRSINK', 'info', 'synthetic window error, unhandled rejection and reportError() with canary text produced 0 network requests'));
    else out.push(f('AUD-RT-ERRSINK', 'fail', `${cap.errorInjection.requestsDuring} request(s) followed an injected error: an error reporting path exists`));
  } else if (cap.scenario === 'full') out.push(f('AUD-RT-ERRSINK', 'fail', 'error-injection result missing from a full capture'));
  if (cap.externalLink !== null && cap.externalLink !== undefined) {
    if (!cap.externalLink.requested) out.push(f('AUD-RT-REFERER', 'fail', 'external link click produced no navigation request: the Referer check did not run'));
    else if (cap.externalLink.referer === null) out.push(f('AUD-RT-REFERER', 'info', `clicked help-page link to ${cap.externalLink.origin}: no Referer header sent`));
    else out.push(f('AUD-RT-REFERER', 'fail', `clicked help-page link to ${cap.externalLink.origin} sent a Referer header`));
  } else if (cap.scenario === 'full') out.push(f('AUD-RT-REFERER', 'fail', 'external-link result missing from a full capture'));
}

function count(items, key) {
  const o = {};
  for (const i of items) o[key(i)] = (o[key(i)] ?? 0) + 1;
  return o;
}

function analyzeConsole(cap, canaries, out) {
  for (const c of cap.console) for (const name of c.canary) out.push(f('AUD-RT-CONSOLE', 'fail', `canary ${name} was printed to the console (${c.type}, phase ${c.phase})`));
  const byType = count(cap.console, (c) => c.type);
  out.push(f('AUD-RT-CONSOLE', 'info', `${cap.console.length} console message(s) in total`, byType));
  for (const e of cap.pageErrors) {
    if (e.phase === 'error-injection') continue; // injected by the harness on purpose; the sink is judged by AUD-RT-ERRSINK
    for (const name of e.canary) out.push(f('AUD-RT-PAGEERR', 'fail', `canary ${name} appears in an uncaught page error (phase ${e.phase})`));
    out.push(f('AUD-RT-PAGEERR', 'warn', `uncaught page error outside the injection phase (phase ${e.phase}): ${e.text.slice(0, 80)}`));
  }
  for (const d of cap.downloads) out.push(f('AUD-RT-DOWNLOAD', 'info', `download ${d.name} (phase ${d.phase})`));
}

function analyzeUrls(cap, canaries, out) {
  for (const u of cap.urls) {
    for (const name of u.canary ?? []) out.push(f('AUD-RT-URL', 'fail', `canary ${name} appears in the page URL (${u.where}, phase ${u.phase})`));
    for (const name of u.titleCanary ?? []) out.push(f('AUD-RT-URL', 'fail', `canary ${name} appears in document.title (phase ${u.phase})`));
    for (const name of u.nameCanary ?? []) out.push(f('AUD-RT-URL', 'fail', `canary ${name} appears in window.name (phase ${u.phase})`));
    if (u.where === 'after-step' && u.query) out.push(f('AUD-RT-URL', 'warn', `page URL has a query string after phase ${u.phase}`));
    if (u.where === 'after-step' && u.windowName) out.push(f('AUD-RT-URL', 'warn', `window.name is non-empty after phase ${u.phase}`));
    if (u.where === 'after-step' && (u.iframes ?? 0) > 0) out.push(f('AUD-RT-CHANNEL', 'fail', `${u.iframes} embedded frame/object element(s) present after phase ${u.phase}`));
  }
  const afterOpen = cap.urls.filter((u) => u.phase === 'open-invoice' && u.where === 'after-step');
  if (cap.scenario === 'full') {
    if (afterOpen.length === 0) out.push(f('AUD-RT-URL', 'fail', 'no URL snapshot after opening the invoice link'));
    for (const u of afterOpen) {
      if (u.hash) out.push(f('AUD-RT-URL', 'fail', 'the invoice URL fragment is still in the address bar after the invoice was opened'));
      else out.push(f('AUD-RT-URL', 'info', 'invoice URL fragment cleared from the address bar after opening'));
    }
  }
}

function analyzeStorage(cap, canaries, out) {
  const s = cap.storageFinal;
  if (s === null || s === undefined) { out.push(f('AUD-RT-STORAGE', 'fail', 'no storage dump in the capture')); return; }
  const randoms = Object.fromEntries((cap.randoms ?? []).map((hex, i) => [`generated#${i}`, hex]));
  const all = { ...canaries, ...randoms };
  const userinfo = /:\/\/[^/\s"'\\]*@/;
  const inspect = (where, name, value) => {
    const hay = hayOf(value);
    const kind = typeof value === 'string' ? classifyBytes(hay) : { kind: 'object', length: hay.length };
    const hits = findCanaries(hay, all);
    out.push(f('AUD-RT-STORAGE', 'info', `${where} ${name}: ${kind.kind}, ${kind.length} byte(s)${kind.jsonKeys ? `, keys ${kind.jsonKeys.join(',')}` : ''}${hits.length ? `, canary hit(s): ${hits.join(',')}` : ''}`));
    const documented = DOCUMENTED_PLAINTEXT[`${where}:${name}`] ?? new Set();
    for (const h of hits) {
      if (h.startsWith('generated#')) { out.push(f('AUD-RT-STORAGE', 'warn', `${where} ${name} contains a 32+ byte random value generated this session (salt, id or key material: review by name)`)); continue; }
      if (documented.has(h)) out.push(f('AUD-RT-STORAGE', 'warn', `${where} ${name} stores ${h} in plaintext (documented: user-supplied RPC/relayer URL; readable by anyone with disk or same-origin script access)`));
      else out.push(f('AUD-RT-STORAGE', 'fail', `${where} ${name} stores canary ${h} in plaintext`));
    }
    if (typeof value === 'string' && userinfo.test(value)) out.push(f('AUD-RT-STORAGE', 'fail', `${where} ${name} stores a URL with embedded credentials (user:password@host)`));
    if (!NAME_OK.test(name) && where !== 'indexedDB') out.push(f('AUD-RT-STORAGE', 'warn', `${where} key "${name}" does not follow the ghostpay.* naming`));
  };
  for (const [k, v] of s.local) inspect('localStorage', k, v);
  for (const [k, v] of s.session) inspect('sessionStorage', k, v);
  for (const db of s.idb) {
    if (db.error) out.push(f('AUD-RT-STORAGE', 'warn', `IndexedDB ${db.name}: could not be read (${db.error})`));
    for (const st of db.stores) for (const r of st.records) inspect('indexedDB', `${db.name}/${st.name}/${JSON.stringify(r.key).slice(0, 40)}`, r.value);
    if (!/^ghostpay[.:-]|^__ghostpay_capability_/i.test(db.name)) out.push(f('AUD-RT-STORAGE', 'warn', `IndexedDB database "${db.name}" does not follow the ghostpay-* naming`));
  }
  if (typeof s.cookies === 'string' && s.cookies !== '') out.push(f('AUD-RT-STORAGE', 'fail', 'document.cookie is not empty: cookies are persistent identifiers and are sent to the static host'));
  if (s.caches.length > 0) out.push(f('AUD-RT-STORAGE', 'fail', `CacheStorage holds ${s.caches.length} cache(s): ${s.caches.join(',')}`));
  if (s.serviceWorkers !== 0) out.push(f('AUD-RT-STORAGE', 'fail', `${s.serviceWorkers} service worker registration(s)`));
  out.push(f('AUD-RT-STORAGE', 'info', `after the scenario: ${s.local.length} localStorage key(s), ${s.session.length} sessionStorage key(s), ${s.idb.length} IndexedDB database(s), cookies ${s.cookies === '' ? 'none' : 'PRESENT'}, caches ${s.caches.length}, service workers ${s.serviceWorkers}`));
}

function analyzeIdentity(cap, canaries, out) {
  const a = cap.storageAfterLoad;
  if (a === null || a === undefined) { out.push(f('AUD-RT-IDENTITY', 'fail', 'no storage dump after the first load')); return; }
  const total = (d) => d.local.length + d.session.length + d.idb.length;
  if (total(a) > 0) out.push(f('AUD-RT-IDENTITY', 'fail', `the first load with no user action left persistent state (${a.local.map((x) => x[0]).join(',') || 'no localStorage'}; ${a.session.length} sessionStorage; ${a.idb.map((d) => d.name).join(',') || 'no IndexedDB'}): a per-install identifier is possible`));
  else out.push(f('AUD-RT-IDENTITY', 'info', 'the first load with no user action leaves no localStorage, sessionStorage, IndexedDB, cookie or cache entry (capability-probe keys are removed)'));
  if (cap.identity === null || cap.identity === undefined) { if (cap.scenario === 'full') out.push(f('AUD-RT-IDENTITY', 'fail', 'fresh-load identity comparison missing from a full capture')); return; }
  const { a: x, b: y } = cap.identity;
  if (JSON.stringify(x) !== JSON.stringify(y)) out.push(f('AUD-RT-IDENTITY', 'fail', 'two fresh loads in separate browser contexts left different persistent state: a random per-install value exists'));
  else out.push(f('AUD-RT-IDENTITY', 'info', 'two fresh loads in separate browser contexts left identical (empty) persistent state'));
  if (total(x) > 0 || total(y) > 0) out.push(f('AUD-RT-IDENTITY', 'fail', 'a fresh load leaves persistent state without any user action'));
  if (cap.identity.offSiteA + cap.identity.offSiteB > 0) out.push(f('AUD-RT-NET', 'fail', 'a fresh load with no user action made off-site requests'));
}

function analyzeHooks(cap, canaries, out) {
  const calls = cap.hooks?.calls ?? {};
  const seen = { forbid: [], allow: [], unknown: [], harness: [] };
  for (const [api, c] of Object.entries(calls)) {
    if (!ownCall(c)) { seen.harness.push(api); continue; }
    const where = c.sites[0];
    if (api === RUNTIME_POLICY.allowSelfPort) { out.push(f('AUD-RT-CHANNEL', 'info', `MessagePort.postMessage x${c.n} from ${where}: React scheduler self-messaging`)); seen.allow.push(api); continue; }
    if (RUNTIME_POLICY.forbid.some((re) => re.test(api))) {
      seen.forbid.push(api);
      out.push(f(/^window\.(open|postMessage)$|WebSocket|EventSource|sendBeacon|serviceWorker|Worker|XMLHttpRequest|xhr/.test(api) ? 'AUD-RT-CHANNEL' : 'AUD-RT-FINGERPRINT', 'fail', `forbidden API ${api} called ${c.n}x from app code (first site ${where}; phases ${c.phases.join(',')})`));
      continue;
    }
    if (RUNTIME_POLICY.clipboard.test(api.replace(/^navigator\./, ''))) { out.push(f('AUD-RT-FINGERPRINT', 'warn', `${api} called ${c.n}x without a scripted user action in the scenario (${where})`)); continue; }
    if (RUNTIME_POLICY.allow.includes(api) || RUNTIME_POLICY.allowPrefix.some((p) => api.startsWith(p))) {
      seen.allow.push(api);
      continue;
    }
    seen.unknown.push(api);
    out.push(f('AUD-RT-FINGERPRINT', 'warn', `unclassified API ${api} called ${c.n}x (first site ${where}); add it to RUNTIME_POLICY after review`));
  }
  const detailOf = (api) => (calls[api]?.detail ?? []);
  // Tags created from app code
  const tags = new Set(detailOf('document.createElement').filter((d) => typeof d === 'string'));
  for (const t of tags) {
    if (RUNTIME_POLICY.forbidTags.has(t)) out.push(f('AUD-RT-CHANNEL', 'fail', `app code created a <${t}> element at run time`));
    else if (RUNTIME_POLICY.warnTags.has(t)) out.push(f('AUD-RT-NET', 'warn', `app code created a <${t}> element at run time (network fetches are judged by AUD-RT-NET)`));
    else if (RUNTIME_POLICY.infoTags.has(t)) out.push(f('AUD-RT-NET', 'info', `app code created a <${t}> element at run time (Vite modulepreload helper; its requests are judged by AUD-RT-NET)`));
  }
  // Canary flags on recorded writes
  for (const api of ['storage.setItem', 'idb.put', 'idb.add']) {
    for (const d of detailOf(api)) {
      if (typeof d !== 'object' || d === null) continue;
      const names = (d.canary ?? []);
      const key = api === 'storage.setItem' ? `${d.store}:${d.key}` : `indexedDB:${d.db}`;
      const documented = DOCUMENTED_PLAINTEXT[key] ?? new Set();
      for (const n of names) if (!documented.has(n)) out.push(f('AUD-RT-STORAGE', 'fail', `${api} wrote canary ${n} in plaintext to ${key}`));
    }
  }
  for (const d of detailOf('broadcastChannel.postMessage')) if (typeof d === 'string' && d !== '') out.push(f('AUD-RT-CHANNEL', 'fail', `BroadcastChannel message carried canary ${d}`));
  for (const api of ['history.pushState', 'history.replaceState']) for (const d of detailOf(api)) {
    if (d && typeof d === 'object') {
      for (const n of d.canary ?? []) out.push(f('AUD-RT-URL', 'fail', `${api} put canary ${n} into the URL`));
      if (d.query) out.push(f('AUD-RT-URL', 'warn', `${api} wrote a URL with a query string`));
    }
  }
  const channels = [...new Set(detailOf('new BroadcastChannel').filter((d) => typeof d === 'string'))];
  for (const name of channels) {
    if (!/^ghostpay[.:-]/i.test(name)) out.push(f('AUD-RT-CHANNEL', 'warn', `BroadcastChannel "${name}" does not follow the ghostpay.* naming`));
    else out.push(f('AUD-RT-CHANNEL', 'info', `BroadcastChannel "${name}" (same-origin only; shared by every page of the github.io origin)`));
  }
  for (const [k, n] of Object.entries(cap.hooks?.listeners ?? {})) {
    if (k === 'window:message' || k === 'worker:message') out.push(f('AUD-RT-CHANNEL', 'fail', `${k} listener registered ${n}x: the page accepts messages from other windows`));
  }
  for (const p of cap.popups) out.push(f('AUD-RT-CHANNEL', 'fail', `a popup window was opened (phase ${p.phase})`));
  for (const d of cap.dialogs) out.push(f('AUD-RT-CHANNEL', 'warn', `a ${d.type} dialog was shown (phase ${d.phase})`));
  out.push(f('AUD-RT-FINGERPRINT', 'info', `hooked APIs touched by app code: allowed ${[...new Set(seen.allow)].sort().join(', ') || 'none'}; forbidden ${seen.forbid.sort().join(', ') || 'none'}; unclassified ${seen.unknown.sort().join(', ') || 'none'}; ${seen.harness.length} api(s) read only by the harness (excluded)`));
  for (const l of cap.hooks?.log ?? []) out.push(f('AUD-RT-FINGERPRINT', 'warn', `hook installation problem, coverage reduced: ${l}`));
}

function analyzeFrame(cap, out) {
  if (cap.frame === null || cap.frame === undefined) { if (cap.scenario === 'full') out.push(f('AUD-RT-FRAME', 'fail', 'frame test missing from a full capture')); return; }
  if (cap.frame.crossOriginFramed && cap.frame.rendered) out.push(f('AUD-RT-FRAME', 'warn', 'BSB-04 confirmed in Chromium: the app renders inside a cross-origin iframe (a meta CSP cannot carry frame-ancestors, GitHub Pages sends no X-Frame-Options); clickjacking and UI redress are possible'));
  else out.push(f('AUD-RT-FRAME', 'info', 'the app did not render inside a cross-origin iframe in this run'));
}

/** Analyses one capture. `canaries` are the run's synthetic secrets. Returns findings. */
export function analyzeCapture(cap, canaries) {
  const out = [];
  const steps = [analyzeSteps, analyzeNetwork, analyzeConsole, analyzeUrls, analyzeStorage, analyzeIdentity, analyzeHooks];
  for (const fn of steps) {
    try { fn(cap, canaries, out); } catch (e) { out.push(f('AUD-RT-ANALYSIS', 'fail', `${fn.name} threw: ${e instanceof Error ? e.message : String(e)}`)); }
  }
  try { analyzeFrame(cap, out); } catch (e) { out.push(f('AUD-RT-ANALYSIS', 'fail', `analyzeFrame threw: ${e instanceof Error ? e.message : String(e)}`)); }
  return out;
}

export const RUNTIME_DETECTORS = Object.freeze(['AUD-RT-STEPS', 'AUD-RT-NET', 'AUD-RT-REFERER', 'AUD-RT-LEAK', 'AUD-RT-CONSOLE', 'AUD-RT-PAGEERR', 'AUD-RT-URL', 'AUD-RT-STORAGE', 'AUD-RT-IDENTITY', 'AUD-RT-FINGERPRINT', 'AUD-RT-CHANNEL', 'AUD-RT-FRAME', 'AUD-RT-ERRSINK', 'AUD-RT-DOWNLOAD']);
