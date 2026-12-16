// Child process: drives the built offline reader in Chromium from a JSON request on stdin (so passphrases never reach
// argv or disk) and prints one `RESULT {json}` line. It is the only place that touches a browser, so the parent can run
// it under `unshare -rn` and `strace -f`. Chromium is NOT Tor Browser: results describe the page's behaviour only.
import { chromium } from '@playwright/test';

const request = JSON.parse(await new Promise((resolve, reject) => {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  process.stdin.on('error', reject);
}));

/** Runs before any page script: logs (and passes through) every access to storage, network, clipboard and download APIs. */
function installProbe() {
  const log = [];
  Object.defineProperty(window, '__w3probe', { value: log, enumerable: false });
  const accessor = (target, prop, label) => {
    let owner = target;
    while (owner !== null && !Object.hasOwn(owner, prop)) owner = Object.getPrototypeOf(owner);
    const desc = owner === null ? undefined : Object.getOwnPropertyDescriptor(owner, prop);
    if (desc?.get === undefined) return;
    Object.defineProperty(target, prop, {
      configurable: true,
      get() { log.push(label); return desc.get.call(this === target ? target : this); },
      set: desc.set === undefined ? undefined : function (v) { log.push(`${label}=`); desc.set.call(this, v); },
    });
  };
  const method = (target, prop, label) => {
    const original = target?.[prop];
    if (typeof original !== 'function') return;
    target[prop] = function (...args) { log.push(label); return original.apply(this, args); };
  };
  const construct = (name) => {
    const Original = window[name];
    if (typeof Original !== 'function') return;
    window[name] = new Proxy(Original, { construct(t, args, nt) { log.push(`new ${name}`); return Reflect.construct(t, args, nt); } });
  };
  for (const p of ['localStorage', 'sessionStorage', 'indexedDB', 'caches']) accessor(window, p, p);
  for (const p of ['clipboard', 'locks', 'storage', 'serviceWorker', 'mediaDevices', 'credentials']) accessor(navigator, p, `navigator.${p}`);
  accessor(document, 'cookie', 'document.cookie');
  for (const m of ['getItem', 'setItem', 'removeItem', 'clear', 'key']) method(Storage.prototype, m, `Storage.${m}`);
  for (const m of ['open', 'deleteDatabase', 'databases']) method(IDBFactory.prototype, m, `IDBFactory.${m}`);
  method(window, 'fetch', 'fetch');
  method(navigator, 'sendBeacon', 'sendBeacon');
  method(window, 'open', 'window.open');
  method(URL, 'createObjectURL', 'URL.createObjectURL');
  method(HTMLAnchorElement.prototype, 'click', 'anchor.click');
  for (const name of ['XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'BroadcastChannel']) construct(name);
}

const context = await chromium.launchPersistentContext(request.profileDir, {
  executablePath: request.executablePath, headless: true, serviceWorkers: 'block', acceptDownloads: false,
  // false emulates a browser with scripting off (Tor Browser Safest): page scripts do not run, the harness still reads the DOM.
  javaScriptEnabled: request.javaScriptEnabled !== false,
});
const requests = [];
const failed = [];
const consoleMessages = [];
const pageErrors = [];
context.on('request', (r) => requests.push(r.url()));
context.on('requestfailed', (r) => failed.push(r.url()));
if (request.probe !== false) await context.addInitScript(installProbe);
const page = await context.newPage();
page.on('console', (m) => consoleMessages.push(m.text()));
page.on('pageerror', (e) => pageErrors.push(e.message));
await page.goto(request.url);

const read = () => page.evaluate(() => {
  const text = (selector) => document.querySelector(selector)?.textContent ?? null;
  return {
    status: text('#status'),
    headings: [...document.querySelectorAll('#evidence h2')].map((h) => h.textContent),
    articles: [...document.querySelectorAll('#evidence article')].map((a) => ({
      title: a.querySelector('h3')?.textContent ?? '',
      fields: Object.fromEntries([...a.querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent ?? ''])),
    })),
    overlapWarning: document.querySelector('#overlap-warning')?.textContent ?? null,
    evidenceText: document.querySelector('#evidence')?.textContent ?? '',
    passphraseValue: document.querySelector('#passphrase')?.value ?? null,
    fileCount: document.querySelector('#journal-file')?.files?.length ?? null,
    openEnabled: !(document.querySelector('#open-journal')?.disabled ?? true),
  };
});

const results = [];
for (const action of request.actions ?? []) {
  const started = Date.now();
  if (action.type === 'open') {
    await page.locator('#journal-file').setInputFiles(action.file === null ? [] : action.file);
    await page.locator('#passphrase').fill(action.passphrase ?? '');
    // The marker goes out BEFORE the click: decryption runs on the page's main thread, so the click only returns once most of
    // it is done, and a marker printed after it leaves too little time for a kill to land mid-decryption (measured ~160 ms).
    if (action.announce) process.stdout.write('OPENING\n');
    // Without scripting the click starts a native form submission that the page's policy blocks; do not wait for it.
    await page.locator('#open-journal').click({ noWaitAfter: request.javaScriptEnabled === false, timeout: 15_000 });
    // A `required` field that is empty makes the browser block submission itself, so no status is ever written.
    if (action.noSettle) await page.waitForTimeout(action.noSettleMs ?? 400);
    else await page.waitForFunction(() => {
      const status = document.querySelector('#status')?.textContent ?? '';
      return status !== '' && status !== 'Opening journal…' && !document.querySelector('#open-journal').disabled;
    }, undefined, { timeout: action.timeoutMs ?? 120_000 });
    results.push({ label: action.label, type: 'open', ms: Date.now() - started, ...(await read()) });
  } else if (action.type === 'clear') {
    await page.locator('#clear-journal').click();
    results.push({ label: action.label, type: 'clear', ms: Date.now() - started, ...(await read()) });
  } else if (action.type === 'read') {
    results.push({ label: action.label, type: 'read', ms: 0, ...(await read()) });
  } else if (action.type === 'reload') {
    await page.goto(request.url);
    results.push({ label: action.label, type: 'reload', ms: Date.now() - started, ...(await read()) });
  } else if (action.type === 'wait') {
    await page.waitForTimeout(action.ms);
  }
}
// Snapshot the probe before the harness inspects storage itself (which would add its own accesses).
const probe = request.probe === false ? [] : await page.evaluate(() => [...window.__w3probe]);
const environment = await page.evaluate(async () => ({
  isSecureContext: window.isSecureContext, protocol: location.protocol, hasSubtle: typeof crypto?.subtle?.deriveBits === 'function',
  title: document.title, userAgent: navigator.userAgent,
  bodyText: document.body.innerText,
  links: [...document.querySelectorAll('a')].map((a) => ({ href: a.getAttribute('href'), download: a.hasAttribute('download') })),
  inputs: [...document.querySelectorAll('input, textarea')].map((i) => ({ id: i.id, type: i.type, autocomplete: i.autocomplete, spellcheck: i.spellcheck })),
}));
const storage = await page.evaluate(async () => ({
  localStorageKeys: localStorage.length,
  sessionStorageKeys: sessionStorage.length,
  databases: (await indexedDB.databases()).map((d) => d.name),
}));
const version = context.browser()?.version() ?? 'unknown';
await context.close();
process.stdout.write(`RESULT ${JSON.stringify({ results, probe, requests, failed, consoleMessages, pageErrors, environment, storage, browserVersion: version })}\n`);
