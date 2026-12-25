// Chromium (Playwright) driver for the GhostPay Tor-privacy QA harness. TEST PLUMBING ONLY: it is NOT Tor Browser and its
// results are never Tor Browser results. Chromium is told to use the test-only SOCKS5 observer (stands in for a network);
// no Tor client/proxy is run. Everything lives here so chromium-session.mjs and native-stress.mjs stay small.
//
// Test plumbing that departs from a stock Chromium (all documented in report.json under `plumbing`):
//   * --no-sandbox (Playwright does this when running as root; the container has no user namespaces for the sandbox),
//   * --ignore-certificate-errors-spki-list=<SPKI of ONE throw-away self-signed test certificate> so the synthetic https RPC
//     host (the app only accepts https RPC endpoints) can be answered by a local TLS server. It does NOT disable certificate
//     checks in general; control "cert-not-blanket" proves another untrusted certificate is still rejected,
//   * --proxy-bypass-list=<-loopback> so that even localhost traffic goes through the observer (nothing bypasses it),
//   * optional (default ON for the qualification run) removal of Playwright's background-network-disabling default args so
//     Chromium's own background traffic is visible; `bg:false` keeps Playwright's defaults for comparison.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { syntheticRpc } from './static-server.mjs';

export const RPC_HOST = 'rpc.torqa-synthetic.example';
export const PASSPHRASE = 'torqa synthetic passphrase violet comet'; // synthetic, test-only; never written to reports
export const LEAN_NAV = ['Home', 'Seller keys', 'Create invoice', 'Pay', 'Scan and receive', 'Sweep', 'Public registry', 'Settings', 'About and privacy'];
export const STRACE_SYSCALLS = 'connect,sendto,sendmsg,sendmmsg';
/** Playwright default args that disable Chromium background networking; removed when bg:true so that traffic is observable. */
export const BG_NETWORK_ARGS = ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps', '--disable-client-side-phishing-detection', '--disable-domain-reliability', '--disable-breakpad', '--no-service-autorun', '--metrics-recording-only', '--disable-field-trial-config'];

// ---------------------------------------------------------------- pure helpers (unit tested)
export function median(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
export function percentile(a, p) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]; }
export function summarize(values) {
  const v = values.filter((x) => Number.isFinite(x));
  if (!v.length) return { n: 0 };
  return { n: v.length, min: Math.min(...v), median: median(v), p95: percentile(v, 95), max: Math.max(...v), first: v[0], last: v[v.length - 1] };
}
/** Least-squares slope per sample index (bytes per iteration for heap series); null for < 3 points. */
export function slope(values) {
  const n = values.length; if (n < 3) return null;
  const mx = (n - 1) / 2; const my = values.reduce((a, b) => a + b, 0) / n;
  let num = 0; let den = 0; values.forEach((y, x) => { num += (x - mx) * (y - my); den += (x - mx) ** 2; });
  return num / den;
}
/**
 * Splits observer records. origin = "host:port" of the app origin; consentHosts = hosts the app may contact only after an
 * explicit RPC test. Returns {origin, consent, other} (arrays of records). Anything else is "other" (browser-internal or violation).
 */
export function classifyObserverRecords(records, { origin, consentHosts = [] }) {
  const out = { origin: [], consent: [], other: [] };
  for (const r of records) {
    const hp = `${String(r.host).toLowerCase()}:${r.port}`;
    if (hp === origin) out.origin.push(r); else if (consentHosts.includes(String(r.host).toLowerCase())) out.consent.push(r); else out.other.push(r);
  }
  return out;
}
/**
 * Chromium net-log events -> request list. Uses URL_REQUEST_START_JOB params {url, method, initiator}. `initiator` that is not an
 * http(s)/ws(s) origin ("not an origin", absent) means browser-initiated (top-level navigation or browser-internal); otherwise it is the page origin.
 */
export function parseNetLogRequests(netlog) {
  const names = netlog?.constants?.logEventTypes ?? {}; const startJob = names.URL_REQUEST_START_JOB;
  const srcTypes = Object.fromEntries(Object.entries(netlog?.constants?.logSourceType ?? {}).map(([k, v]) => [v, k]));
  const out = [];
  for (const e of netlog?.events ?? []) {
    if (e.type !== startJob || !e.params || !e.params.url) continue;
    const initiator = typeof e.params.initiator === 'string' && /^(https?|wss?):\/\//.test(e.params.initiator) ? e.params.initiator : null; // "not an origin"/absent = browser-initiated
    out.push({ url: String(e.params.url), method: e.params.method ?? '', initiator, sourceType: srcTypes[e.source?.type] ?? String(e.source?.type ?? '') });
  }
  return out;
}
/** Host:port of a URL ("localhost:8080"); null when unparsable. */
export function hostPort(url) {
  try { const u = new URL(url); const port = u.port || ({ 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' })[u.protocol]; return port ? `${u.hostname.toLowerCase()}:${port}` : null; } catch { return null; }
}
/** Net-log requests -> {page: [], browserInternal: []} where page = has an initiator (a web origin). Non-network schemes dropped. */
export function classifyNetLog(reqs) {
  const page = []; const browserInternal = [];
  for (const r of reqs) {
    if (!/^(https?|wss?):/i.test(r.url)) continue;
    (r.initiator ? page : browserInternal).push({ hostPort: hostPort(r.url), url: r.url.replace(/[?#].*$/, '').slice(0, 160), initiator: r.initiator, sourceType: r.sourceType });
  }
  return { page, browserInternal };
}
/** Parses `ps -eo pid=,ppid=,etimes=,rss=,args=` and keeps lines whose args contain `marker`. */
export function parsePs(text, marker) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line); if (!m) continue;
    if (!marker || m[5].includes(marker)) out.push({ pid: Number(m[1]), ppid: Number(m[2]), etimes: Number(m[3]), rssKb: Number(m[4]), args: m[5].slice(0, 4000) });
  }
  return out;
}
/** Shell wrapper that runs the real browser under strace -f (connect/send* only, no payload bytes) writing to $TORQA_STRACE_OUT. */
export function straceWrapperScript(realExe, straceBin = 'strace') {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return `#!/bin/sh\nexec ${q(straceBin)} -f -qq -v -s 0 --seccomp-bpf -o "$TORQA_STRACE_OUT" -e trace=${STRACE_SYSCALLS} ${q(realExe)} "$@"\n`;
}
/** Records of a page's requests that left the app origin (or are not http(s)/data/blob/about on origin). */
export function offOriginRequests(urls, originPrefix) {
  return urls.filter((u) => !(u.startsWith(originPrefix) || /^(data|blob|about):/i.test(u)));
}

// ---------------------------------------------------------------- environment
export async function loadPlaywright() {
  const spec = process.env.TORQA_PLAYWRIGHT || 'playwright';
  const mod = await import(spec);
  return mod.chromium ? mod : mod.default;
}
export function chromiumExecutable(pw) {
  const c = [process.env.TORQA_CHROMIUM_EXE, ...fs.readdirSync(process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers').filter((d) => /^chromium-\d+$/.test(d)).sort().reverse().map((d) => path.join(process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers', d, 'chrome-linux64', 'chrome')), pw?.chromium?.executablePath?.()].filter(Boolean);
  const found = c.find((p) => fs.existsSync(p));
  if (!found) throw new Error('no Chromium executable found (set TORQA_CHROMIUM_EXE)');
  return found;
}
export function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); }); }

/** Throw-away self-signed certificate for RPC_HOST (and a second host for the not-blanket control). Needs openssl. */
export function makeTestCert(dir, host = RPC_HOST) {
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, `${host}.key`); const cert = path.join(dir, `${host}.crt`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`], { stdio: 'pipe' });
  const pub = execFileSync('openssl', ['x509', '-in', cert, '-pubkey', '-noout']);
  const der = execFileSync('openssl', ['pkey', '-pubin', '-outform', 'der'], { input: pub });
  const spki = execFileSync('openssl', ['dgst', '-sha256', '-binary'], { input: der }).toString('base64');
  return { key, cert, spki };
}

/** Local https JSON-RPC server (CORS enabled, synthetic answers). delayMs holds each answer; counters for evidence. */
export async function startRpcServer({ key, cert, delayMs = 0 }) {
  const state = { delayMs, received: 0, answered: 0, aborted: 0, methods: [], log: [] };
  const srv = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-max-age': '0' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const chunks = []; req.on('data', (d) => { if (chunks.length < 64) chunks.push(d); });
    res.on('close', () => { if (!res.writableEnded) state.aborted++; }); // response closed before it was sent (req 'close' fires on every completed body)
    req.on('end', () => {
      state.received++;
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
      if (body?.method) state.methods.push(body.method);
      state.log.push({ tMs: Date.now(), method: body?.method ?? null });
      const out = Array.isArray(body) ? body.map(syntheticRpc) : syntheticRpc(body);
      setTimeout(() => { if (res.destroyed) return; res.writeHead(200, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify(out)); state.answered++; }, state.delayMs);
    });
  });
  await new Promise((r, j) => { srv.once('error', j); srv.listen(0, '127.0.0.1', r); });
  return { port: srv.address().port, state, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) };
}

export function listProcs(marker) {
  try { return parsePs(execFileSync('ps', ['-eo', 'pid=,ppid=,etimes=,rss=,args='], { encoding: 'utf8', maxBuffer: 1 << 24 }), marker); } catch { return []; }
}

/** Processes whose args contain any marker, plus all their descendants (isolated from other workers' browsers on the same host). */
export function descendantsOf(procs, markers) {
  const ids = new Set(procs.filter((p) => markers.some((m) => p.args.includes(m))).map((p) => p.pid));
  for (let grew = true; grew;) { grew = false; for (const p of procs) if (!ids.has(p.pid) && ids.has(p.ppid)) { ids.add(p.pid); grew = true; } }
  return procs.filter((p) => ids.has(p.pid));
}
export const listProcsTree = (markers) => descendantsOf(listProcs(''), [].concat(markers));
/** Polls until no process of the marker tree remains; returns {leftover, settleMs}. */
export async function waitTreeGone(markers, timeoutMs = 8000) {
  const t = Date.now(); let left = [];
  for (;;) { left = listProcsTree(markers); if (!left.length || Date.now() - t > timeoutMs) break; await new Promise((r) => setTimeout(r, 200)); }
  return { leftover: left, settleMs: Date.now() - t };
}
/** Polls until no process matching `marker` outside `baseline` (Set of pids) remains; returns {leftover, settleMs}. */
export async function waitProcsGone(marker, baseline, timeoutMs = 8000) {
  const t = Date.now(); let left = [];
  for (;;) { left = listProcs(marker).filter((p) => !baseline.has(p.pid)); if (!left.length || Date.now() - t > timeoutMs) break; await new Promise((r) => setTimeout(r, 200)); }
  return { leftover: left, settleMs: Date.now() - t };
}

// ---------------------------------------------------------------- launch
/**
 * Launches Chromium through Playwright, proxied only via the SOCKS observer. Returns
 * {browser, stracePath, netlogPath, args, close()}. opts.strace wraps the real binary in strace -f.
 */
export async function launchChromium({ pw, observerPort, spki, runDir, label, strace = false, bg = true, noProxy = false, extraArgs = [], exe }) {
  const work = fs.mkdtempSync(path.join(runDir, `${label}-`));
  const real = exe ?? chromiumExecutable(pw);
  let executablePath = real; const stracePath = path.join(work, 'strace.txt'); const netlogPath = path.join(work, 'netlog.json');
  if (strace) { executablePath = path.join(work, 'chromium-under-strace.sh'); fs.writeFileSync(executablePath, straceWrapperScript(real), { mode: 0o755 }); }
  const args = [...(noProxy ? [] : [`--proxy-server=socks5://127.0.0.1:${observerPort}`, '--proxy-bypass-list=<-loopback>']), `--log-net-log=${netlogPath}`, '--net-log-capture-mode=Default', ...(spki ? [`--ignore-certificate-errors-spki-list=${spki}`] : []), ...extraArgs];
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?_proxy|all_proxy|no_proxy)$/i.test(k)));
  env.TORQA_STRACE_OUT = stracePath;
  const browser = await pw.chromium.launch({ executablePath, headless: true, args, env, ignoreDefaultArgs: bg ? BG_NETWORK_ARGS : false, timeout: 60000 });
  return {
    browser, stracePath, netlogPath, work, args, real, bg, strace,
    async close() { try { await browser.close(); } catch { /* already gone */ } },
  };
}

/** Tracks every request of a context: started, finished, failed, off-origin; pending = started - settled. */
export function trackRequests(context, originPrefix) {
  // events: timestamped start/failed records (ts = Date.now()); failed events carry startTs so callers can attribute a failure to
  // the moment the app ATTEMPTED the request (e.g. against a context-wide offline window).
  const t = { urls: [], started: 0, finished: 0, failed: 0, offOrigin: [], failures: [], events: [] };
  const seen = new WeakSet(); const startTs = new WeakMap();
  const isApp = (u) => u.startsWith(originPrefix);
  context.on('request', (r) => { const ts = Date.now(); startTs.set(r, ts); t.started++; t.urls.push(r.url()); const u = r.url(); if (!isApp(u) && !/^(data|blob|about):/i.test(u)) t.offOrigin.push(u.replace(/[?#].*$/, '')); t.events.push({ kind: 'start', ts, appOrigin: isApp(u) || /^(data|blob|about):/i.test(u) }); });
  context.on('requestfinished', (r) => { if (!seen.has(r)) { seen.add(r); t.finished++; } });
  context.on('requestfailed', (r) => { if (!seen.has(r)) { seen.add(r); t.failed++; const u = r.url(); t.failures.push(`${u.replace(/[?#].*$/, '').slice(0, 100)} ${r.failure()?.errorText ?? ''}`); t.events.push({ kind: 'failed', ts: Date.now(), startTs: startTs.get(r) ?? Date.now(), appOrigin: isApp(u) || /^(data|blob|about):/i.test(u), url: u.replace(/[?#].*$/, '').slice(0, 100), error: r.failure()?.errorText ?? '' }); } });
  t.pending = () => t.started - t.finished - t.failed;
  return t;
}

export async function heapUsed(page) {
  const cdp = await page.context().newCDPSession(page);
  try { await cdp.send('Performance.enable'); const { metrics } = await cdp.send('Performance.getMetrics'); return metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? null; } finally { await cdp.detach().catch(() => {}); }
}

// ---------------------------------------------------------------- page driver (mirrors lib/page-driver.mjs on Playwright)
const LIB = `
const norm=s=>(s||'').replace(/\\s+/g,' ').trim();
const vis=e=>!!(e.offsetWidth||e.offsetHeight||e.getClientRects().length);
const cname=e=>{ if(e.getAttribute('aria-label')) return norm(e.getAttribute('aria-label'));
  const out=[]; for(const l of (e.labels||[])){const c=l.cloneNode(true); c.querySelectorAll('input,select,textarea').forEach(x=>x.remove()); out.push(norm(c.textContent));}
  if(!out.length && e.getAttribute('aria-labelledby')){ out.push(norm(e.getAttribute('aria-labelledby').split(' ').map(i=>document.getElementById(i)?.textContent||'').join(' '))); }
  return out.join(' '); };
const ctl=(t,exact)=>[...document.querySelectorAll('input,select,textarea')].find(e=>{const n=cname(e);return exact? n===t : n.startsWith(t);});
const btn=(t,exact)=>[...document.querySelectorAll('button,[role=button],summary,a[href]')].filter(vis).find(e=>{const n=norm(e.getAttribute('aria-label')||e.textContent);return exact? n===t : n.startsWith(t);});
`;
export function createPwDriver(page, { pollMs = 150 } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const api = {
    sleep, page,
    run: (body, args = []) => page.evaluate(({ src, a }) => new Function(src).apply(null, a), { src: LIB + body, a: args }),
    async waitFor(body, { timeoutMs = 20000, args = [], what = body.slice(0, 80) } = {}) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) { try { if (await api.run(`return !!(${body})`, args)) return true; } catch { /* navigation in flight */ } await sleep(pollMs); }
      throw new Error(`timeout waiting for: ${what}`);
    },
    mainText: () => api.run(`return norm((document.querySelector('main')||document.body).innerText)`),
    text: () => api.run(`return norm(document.body.innerText)`),
    hasText: (t) => api.run(`return norm(document.body.innerText).includes(arguments[0])`, [t]),
    async click(name, { exact = true, timeoutMs = 10000 } = {}) {
      await api.waitFor(`btn(arguments[0],arguments[1])`, { args: [name, exact], timeoutMs, what: `button "${name}"` });
      await api.run(`const b=btn(arguments[0],arguments[1]); b.scrollIntoView({block:'center'}); b.click(); return true`, [name, exact]);
    },
    async nav(label) { await api.click(label); await api.waitFor(`[...document.querySelectorAll('nav button[aria-current="page"]')].some(b=>norm(b.textContent)===arguments[0])`, { args: [label], what: `nav ${label} current` }); },
    async mark(label, exact = true) {
      await api.waitFor(`ctl(arguments[0],arguments[1])`, { args: [label, exact], what: `control "${label}"` });
      await api.run(`document.querySelectorAll('[data-torqa-t]').forEach(e=>e.removeAttribute('data-torqa-t')); const c=ctl(arguments[0],arguments[1]); c.setAttribute('data-torqa-t','1'); c.scrollIntoView({block:'center'}); return true`, [label, exact]);
      return page.locator('[data-torqa-t="1"]');
    },
    async fill(label, value, { exact = true } = {}) { const l = await api.mark(label, exact); await l.fill(value); },
    async attach(label, filePath, { exact = true } = {}) { const l = await api.mark(label, exact); await l.setInputFiles(filePath); },
    async select(label, optionText, { exact = true } = {}) {
      await api.mark(label, exact);
      const ok = await api.run(`const s=document.querySelector('[data-torqa-t="1"]'); const o=[...s.options].find(o=>o.textContent.trim()===arguments[0]); if(!o) return false; s.value=o.value; s.dispatchEvent(new Event('change',{bubbles:true})); return true`, [optionText]);
      if (!ok) throw new Error(`option "${optionText}" not in "${label}"`);
    },
    value: (label, exact = true) => api.run(`return ctl(arguments[0],arguments[1])?.value ?? null`, [label, exact]),
  };
  return api;
}

// ---------------------------------------------------------------- app flows (same UI paths as lib/cases.mjs)
export async function openApp(P, origin, p = '/') {
  await P.page.goto(`${origin}${p}`, { waitUntil: 'load', timeout: 30000 });
  await P.waitFor(`document.querySelector('nav button')`, { timeoutMs: 30000, what: 'app nav rendered' });
}
const metaJs = `return [...document.querySelectorAll('code')].find(c=>/^st:eth:0x/.test(c.textContent))?.textContent ?? null`;
export async function generateKeys(P) {
  await P.nav('Seller keys'); await P.click('Generate new keys');
  await P.fill('To continue without a backup, type', 'continue without backup', { exact: false });
  await P.click('Continue without a backup');
  await P.waitFor(`[...document.querySelectorAll('code')].some(c=>/^st:eth:0x/.test(c.textContent))`, { timeoutMs: 30000, what: 'meta-address shown' });
  return P.run(metaJs);
}
export async function createInvoice(P, description = 'Torqa synthetic service') {
  await P.nav('Create invoice');
  await P.select('Chain', 'Base Sepolia'); await P.fill('Token amount', '0.5');
  await P.fill('Item 1 description', description); await P.fill('Item 1 unit price', '50.00');
  await P.click('Create invoice link'); await P.waitFor(`ctl('Link',true)`, { what: 'invoice link box' });
  return P.value('Link');
}
/** Clicks a download button and saves the file to destPath. Returns {path, bytes}. */
export async function downloadVia(P, buttonName, destPath, { timeoutMs = 120000 } = {}) {
  const [dl] = await Promise.all([P.page.waitForEvent('download', { timeout: timeoutMs }), P.click(buttonName)]);
  await dl.saveAs(destPath); return { path: destPath, bytes: fs.statSync(destPath).size, suggested: dl.suggestedFilename() };
}
export async function makeKeystoreBackup(P, destPath, opts) {
  await P.fill('Passphrase (at least 14 characters)', PASSPHRASE); await P.fill('Repeat passphrase', PASSPHRASE);
  return downloadVia(P, 'Download encrypted keystore', destPath, opts);
}
export async function restoreKeystore(P, file) {
  await P.nav('Seller keys');
  await P.click('Import an encrypted keystore', { exact: true });
  await P.attach('Keystore file', file); await P.fill('Passphrase', PASSPHRASE);
  await P.click('Decrypt and load');
  await P.waitFor(`[...document.querySelectorAll('code')].some(c=>/^st:eth:0x/.test(c.textContent))`, { timeoutMs: 120000, what: 'meta-address after restore' });
  return P.run(metaJs);
}
export const RPC_LABEL = 'Base Sepolia RPC URL';
export async function setRpcUrl(P, url) { await P.nav('Settings'); await P.fill(RPC_LABEL, url); }
export async function testRpc(P, { timeoutMs = 60000 } = {}) {
  await P.click('Test primary RPC for Base Sepolia');
  await P.waitFor(`/Failed|unreachable|Connected/.test(document.body.innerText)`, { timeoutMs, what: 'RPC test result' });
  return /Connected/.test(await P.mainText()) ? 'connected' : 'failed';
}
export async function clearRpcAndSave(P) { await P.fill(RPC_LABEL, ''); await P.click('Save settings'); await P.sleep(300); }
