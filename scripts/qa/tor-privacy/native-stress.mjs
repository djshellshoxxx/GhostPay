#!/usr/bin/env node
// Native stress campaign (Milestone H) for the GhostPay static artifact in Chromium (Playwright), plus Tor Browser launch/quit
// cycles. TEST HARNESS ONLY: Chromium results are not Tor Browser results; there is no Tor client, proxy or onion service
// here, only the test-only SOCKS5 observer. Per step it measures wall time, JS heap (CDP Performance.getMetrics
// JSHeapUsedSize), pending requests at the end, retained resources (browser processes via ps, pages/contexts) and
// unauthorized network effects (must be 0). Writes <out>/<runId>/report.json (+ summary.md).
//
//   node scripts/qa/tor-privacy/native-stress.mjs [--steps 1,2,3,4,5,6,7] [--cycles 50] [--tor-cycles 10] [--out DIR]
// env: TORQA_ARTIFACT (lean), TORQA_TB_DIR + TORQA_GECKODRIVER (step 7), TORQA_PLAYWRIGHT, TORQA_CHROMIUM_EXE
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startSocksObserver } from './lib/socks-observer.mjs';
import { startStaticServer } from './lib/static-server.mjs';
import * as C from './lib/chromium-driver.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const trunc = (s, n = 200) => (String(s).length > n ? `${String(s).slice(0, n)}...` : String(s));
const brief = (r) => `${r.host}:${r.port}[${r.decision}]`;
export const STEP_IDS = { 1: 'ST-LAUNCH-CYCLES', 2: 'ST-CONCURRENT-OFFLINE', 3: 'ST-FREEZE-RESUME', 4: 'ST-STORAGE-QUOTA', 5: 'ST-INTERRUPTED-DOWNLOAD', 6: 'ST-REVOKE-IN-FLIGHT', 7: 'ST-TOR-LAUNCH-CYCLES' };
const RPC_HOSTS = [C.RPC_HOST];

async function makeRig({ artifact, runDir }) {
  const cert = C.makeTestCert(path.join(runDir, 'certs'));
  const st = await startStaticServer({ root: artifact });
  const rpc = await C.startRpcServer(cert);
  const originHP = `localhost:${st.port}`; const origin = `http://${originHP}`;
  const so = await startSocksObserver({ allow: { [originHP]: { port: st.port }, [`${C.RPC_HOST}:443`]: { port: rpc.port } } });
  return { cert, st, rpc, so, originHP, origin, async close() { await so.close(); await st.close(); await rpc.close(); } };
}
/** Marks the counters a step later diffs: observer records, rpc received, page off-origin list. */
const markRig = (rig, track) => ({ so: rig.so.records.length, rpc: rig.rpc.state.received, off: track ? track.offOrigin.length : 0 });
/**
 * Unauthorized network effects since a mark (page-visible part). rpcAllowed: the step explicitly gave RPC consent.
 * Observer records to other hosts are listed as observerOther: they are Chromium-internal unless the browser net-log says the
 * app origin initiated them; finalizeUnauth() settles that after the browser has exited (the net-log is written on exit).
 */
export function unauthorizedSince(rig, track, m, { rpcAllowed = false } = {}) {
  const recs = rig.so.records.slice(m.so);
  const other = recs.filter((r) => `${r.host}:${r.port}` !== rig.originHP && !(rpcAllowed && r.host === C.RPC_HOST && r.port === 443));
  const pageOff = (track ? track.offOrigin.slice(m.off) : []).filter((u) => !(rpcAllowed && u.startsWith(`https://${C.RPC_HOST}/`)));
  const rpcUnauth = rpcAllowed ? 0 : rig.rpc.state.received - m.rpc;
  return { count: pageOff.length + rpcUnauth, rpcAllowed, observerOther: other.map(brief), pageOffOrigin: pageOff, rpcRequestsWithoutConsent: rpcUnauth, appInitiatedOffOrigin: null, chromiumInternalHosts: null };
}
/** After the browser exited: adds app-initiated off-origin requests from the net-log (initiator == app origin) and lists browser-initiated hosts. */
export function finalizeUnauth(u, netlogPath, rig) {
  try {
    const nl = C.classifyNetLog(C.parseNetLogRequests(JSON.parse(fs.readFileSync(netlogPath, 'utf8'))));
    const off = nl.page.filter((r) => r.initiator === rig.origin && r.hostPort !== rig.originHP && !(u.rpcAllowed && r.hostPort === `${C.RPC_HOST}:443`)).map((r) => r.hostPort);
    u.appInitiatedOffOrigin = off; u.count += off.length;
    u.chromiumInternalHosts = [...new Set(nl.browserInternal.filter((r) => r.hostPort !== rig.originHP).map((r) => r.hostPort))];
  } catch (e) { u.netlogError = trunc(e.message, 100); u.count += 1; u.appInitiatedOffOrigin = ['net-log unreadable: failing closed']; }
  return u;
}
async function snapshot(pages, track, markers) {
  if (track) await settlePending(track);
  const heaps = []; for (const p of pages) { try { heaps.push(await C.heapUsed(p)); } catch { heaps.push(null); } }
  const procs = C.listProcsTree(markers);
  return { heapBytes: heaps, pendingPageRequests: track ? track.pending() : null, chromeProcesses: procs.length, chromeRssKb: procs.reduce((a, p) => a + p.rssKb, 0) };
}
/** Waits (bounded) for in-flight page requests to settle so "pending at end" is not a load-time race; returns {pendingBeforeSettle, pending, settleMs}. */
export async function settlePending(track, timeoutMs = 3000) {
  const t = Date.now(); const before = track.pending();
  while (track.pending() > 0 && Date.now() - t < timeoutMs) await sleep(50);
  return { pendingBeforeSettle: before, pending: track.pending(), settleMs: Date.now() - t };
}
const tmpProfiles = () => { try { return fs.readdirSync(os.tmpdir()).filter((f) => /^playwright_chromiumdev_profile-/.test(f)).length; } catch { return null; } };
const R = (status, evidence, reason = '') => ({ status, evidence, reason });
const listLinkJs = `const l=ctl('Link',true); return l? l.value : null`;
async function createInvoiceFresh(P, description, prev) {
  await P.nav('Create invoice');
  await P.select('Chain', 'Base Sepolia'); await P.fill('Token amount', '0.5'); await P.fill('Item 1 description', description); await P.fill('Item 1 unit price', '50.00');
  await P.click('Create invoice link');
  await P.waitFor(`(()=>{const l=ctl('Link',true); return !!l && l.value && l.value!==arguments[0]})()`, { args: [prev ?? ''], what: 'fresh invoice link', timeoutMs: 30000 });
  return P.value('Link');
}
const newCrContext = async (cr, track0) => { const ctx = await cr.browser.newContext({ acceptDownloads: true }); return ctx; };

// ------------------------------------------------------------------------------------------------ step 1
async function step1(rig, pw, runDir, cycles) {
  const tmp0 = tmpProfiles(); const rows = [];
  for (let i = 0; i < cycles; i++) {
    const m = markRig(rig); const t0 = Date.now();
    const cr = await C.launchChromium({ pw, observerPort: rig.so.port, spki: rig.cert.spki, runDir, label: `c${i}`, bg: false }); const launchMs = Date.now() - t0;
    const ctx = await cr.browser.newContext(); const track = C.trackRequests(ctx, `${rig.origin}/`); const page = await ctx.newPage(); const P = C.createPwDriver(page);
    const t1 = Date.now(); await C.openApp(P, rig.origin); const loadMs = Date.now() - t1;
    const heap = await C.heapUsed(page); const procs = C.listProcsTree([cr.work]);
    const u = unauthorizedSince(rig, track, m); const sp = await settlePending(track); const pending = sp.pending;
    const t2 = Date.now(); await ctx.close(); await cr.close(); const closeMs = Date.now() - t2; finalizeUnauth(u, cr.netlogPath, rig);
    const gone = await C.waitTreeGone([cr.work]);
    rows.push({ i, launchMs, loadMs, closeMs, wallMs: Date.now() - t0, heapBytes: heap, procsWhileOpen: procs.length, rssKbWhileOpen: procs.reduce((a, p) => a + p.rssKb, 0), pendingBeforeSettle: sp.pendingBeforeSettle, pendingAtEnd: pending, leftoverAfterClose: gone.leftover.length, settleMs: gone.settleMs, unauthorized: u.count, chromiumInternalHosts: u.chromiumInternalHosts, ...(u.count ? { unauthorizedDetail: u } : {}) });
    fs.rmSync(cr.work, { recursive: true, force: true });
    if ((i + 1) % 10 === 0) console.error(`    cycle ${i + 1}/${cycles}`);
  }
  const col = (k) => rows.map((r) => r[k]);
  const ev = { cycles: rows.length, launchMs: C.summarize(col('launchMs')), loadMs: C.summarize(col('loadMs')), closeMs: C.summarize(col('closeMs')), heapBytes: C.summarize(col('heapBytes')), rssKbWhileOpen: C.summarize(col('rssKbWhileOpen')),
    heapSlopeBytesPerCycle: C.slope(col('heapBytes')), loadMsSlopePerCycle: C.slope(col('loadMs')), leftoverProcessesTotal: col('leftoverAfterClose').reduce((a, b) => a + b, 0), pendingRequestsMax: Math.max(...col('pendingAtEnd')), pendingBeforeSettleMax: Math.max(...col('pendingBeforeSettle')), unauthorizedTotal: col('unauthorized').reduce((a, b) => a + b, 0), chromiumInternalHostsSeen: [...new Set(rows.flatMap((r) => r.chromiumInternalHosts ?? []))],
    playwrightTmpProfilesBeforeAfter: [tmp0, tmpProfiles()], perCycle: rows };
  const bad = ev.leftoverProcessesTotal || ev.unauthorizedTotal || ev.pendingRequestsMax;
  return R(bad ? 'FAIL' : 'PASS', ev, bad ? 'leftover process, pending request or unauthorized traffic in a cycle' : `${rows.length} launch/load/close cycles: 0 leftover processes, 0 pending requests, 0 unauthorized network effects`);
}

// ------------------------------------------------------------------------------------------------ step 2
/** Offline accounting. Playwright's setOffline is CONTEXT-WIDE: the 5 tabs share one offline state, so their "offline windows"
 *  overlap and one tab's setOffline(false) ends the window for all. Transitions are therefore recorded as state changes of the one
 *  context and turned into windows; requests are attributed by the time the app ATTEMPTED them (start ts), app-origin vs off-origin. */
export function offlineWindows(transitions, endTs) {
  const w = []; let open = null;
  for (const { ts, offline } of [...transitions].sort((a, b) => a.ts - b.ts)) {
    if (offline && open === null) open = ts; else if (!offline && open !== null) { w.push([open, ts]); open = null; }
  }
  if (open !== null) w.push([open, endTs]);
  return w;
}
export function accountOffline(events, windows) {
  const inWin = (ts) => windows.some(([a, b]) => ts >= a && ts <= b);
  // eventsRecorded/attemptedTotal are the positive control: 0 attempts while offline only means something if the tracker saw requests at all
  const r = { windows: windows.length, offlineMs: windows.reduce((a, [x, y]) => a + (y - x), 0), eventsRecorded: events.length, attemptedTotal: events.filter((e) => e.kind === 'start').length, attemptedWhileOffline: { appOrigin: 0, offOrigin: 0 }, failedWhileOffline: { appOrigin: 0, offOrigin: 0 }, failedWhileOnline: { appOrigin: 0, offOrigin: 0 }, offOriginAttemptedWhileOffline: [] };
  for (const e of events) {
    const k = e.appOrigin ? 'appOrigin' : 'offOrigin';
    if (e.kind === 'start' && inWin(e.ts)) r.attemptedWhileOffline[k]++;
    if (e.kind === 'failed') { (inWin(e.startTs) ? r.failedWhileOffline : r.failedWhileOnline)[k]++; if (!e.appOrigin && inWin(e.startTs)) r.offOriginAttemptedWhileOffline.push(e.url); }
  }
  return r;
}

async function step2(rig, pw, runDir, total = 100, tabs = 5) {
  const cr = await C.launchChromium({ pw, observerPort: rig.so.port, spki: rig.cert.spki, runDir, label: 'concurrent', bg: false });
  const ctx = await cr.browser.newContext(); const track = C.trackRequests(ctx, `${rig.origin}/`); const m = markRig(rig, track);
  const transitions = []; const setOff = async (offline) => { transitions.push({ ts: Date.now(), offline }); await ctx.setOffline(offline); };
  const pages = []; const Ps = [];
  for (let i = 0; i < tabs; i++) { const p = await ctx.newPage(); pages.push(p); Ps.push(C.createPwDriver(p)); await C.openApp(Ps[i], rig.origin); }
  const heapBefore = []; for (const p of pages) heapBefore.push(await C.heapUsed(p));
  for (const P of Ps) await C.generateKeys(P);
  const per = Math.ceil(total / tabs); const stats = { toggles: 0, ok: 0, failed: [], durMs: [], alerts: 0 }; const t0 = Date.now();
  await Promise.all(Ps.map(async (P, ti) => {
    let prev = null;
    for (let k = 0; k < per && stats.toggles < total; k++) {
      stats.toggles++; const t = Date.now();
      try {
        await setOff(true);
        prev = await createInvoiceFresh(P, `Torqa stress tab${ti} #${k}`, prev);
        if (!prev.startsWith(`${rig.origin}/#gpi=v1.`)) throw new Error('link not on origin');
        stats.ok++;
      } catch (e) { stats.failed.push(`tab${ti}#${k}: ${trunc(e.message, 120)}`); }
      finally { await setOff(false); stats.durMs.push(Date.now() - t); }
    }
  }));
  await setOff(false);
  const wall = Date.now() - t0; await sleep(500);
  const alerts = []; for (const p of pages) alerts.push(...await p.evaluate(() => [...document.querySelectorAll('[role=alert]')].map((a) => a.textContent.trim().slice(0, 100))));
  const responsive = []; for (const p of pages) responsive.push(await p.evaluate(() => document.readyState).catch(() => 'dead'));
  const snap = await snapshot(pages, track, [cr.work]); const u = unauthorizedSince(rig, track, m);
  const acct = accountOffline(track.events, offlineWindows(transitions, Date.now()));
  const ev = { tabs, offlineOnlineToggles: stats.toggles, invoicesCreated: stats.ok, failures: stats.failed.slice(0, 10), iterationMs: C.summarize(stats.durMs), wallMs: wall, heapBytesBeforeAfter: [heapBefore, snap.heapBytes], pendingAtEnd: snap.pendingPageRequests, offlineScope: 'context-wide (one BrowserContext.setOffline state shared by all tabs; the per-tab windows overlap and are merged into the windows counted here)', offlineAccounting: acct, requestsFailedTotal: track.failures.length, openPages: ctx.pages().length, chromeProcessesWhileOpen: snap.chromeProcesses, alertsVisible: alerts, pagesResponsive: responsive, unauthorized: u };
  await ctx.close(); await cr.close(); finalizeUnauth(u, cr.netlogPath, rig); const gone = await C.waitTreeGone([cr.work]); ev.leftoverAfterClose = gone.leftover.length;
  const bad = stats.failed.length || u.count || gone.leftover.length || snap.pendingPageRequests || responsive.some((s) => s !== 'complete');
  return R(bad ? 'FAIL' : 'PASS', ev, bad ? 'failure, pending request, leftover process or unauthorized traffic' : `${stats.ok}/${stats.toggles} invoices created across ${tabs} tabs while toggling offline/online; no unauthorized traffic`);
}

// ------------------------------------------------------------------------------------------------ step 3
async function step3(rig, pw, runDir, cycles = 50) {
  const cr = await C.launchChromium({ pw, observerPort: rig.so.port, spki: rig.cert.spki, runDir, label: 'freeze', bg: false });
  const ctx = await cr.browser.newContext(); const track = C.trackRequests(ctx, `${rig.origin}/`); const page = await ctx.newPage(); const P = C.createPwDriver(page);
  try {
    await C.openApp(P, rig.origin); const keys = await C.generateKeys(P);
    const cdp = await ctx.newCDPSession(page); await cdp.send('Page.enable');
    await C.setRpcUrl(P, `https://${C.RPC_HOST}`);
    const m = markRig(rig, track); const heap0 = await C.heapUsed(page);
    rig.rpc.state.delayMs = 4000; const rx0 = rig.rpc.state.received;
    const testing = C.testRpc(P, { timeoutMs: 40000 }).catch((e) => `error: ${e.message}`);
    const t0 = Date.now(); while (rig.rpc.state.received === rx0 && Date.now() - t0 < 8000) await sleep(50);
    const inFlightAt = rig.rpc.state.received > rx0; const answeredAtStart = rig.rpc.state.answered;
    let frozenOk = 0; let cdpErr = null; const times = [];
    for (let i = 0; i < cycles; i++) {
      const t = Date.now();
      try { await cdp.send('Page.setWebLifecycleState', { state: 'frozen' }); await sleep(25); await cdp.send('Page.setWebLifecycleState', { state: 'active' }); frozenOk++; } catch (e) { cdpErr = e.message; break; }
      times.push(Date.now() - t); await sleep(25);
    }
    const stillInFlightAfterCycles = rig.rpc.state.answered === answeredAtStart;
    const outcome1 = await testing; rig.rpc.state.delayMs = 0; await sleep(300);
    const responsive = await page.evaluate(() => document.readyState).catch(() => 'dead');
    await P.nav('Seller keys'); const stillKeys = await P.run(`return [...document.querySelectorAll('code')].some(c=>/^st:eth:0x/.test(c.textContent))`).catch(() => null);
    await C.setRpcUrl(P, `https://${C.RPC_HOST}`); const rx1 = rig.rpc.state.received; const outcome2 = await C.testRpc(P, { timeoutMs: 20000 }).catch((e) => `error: ${e.message}`); await sleep(300);
    const snap = await snapshot([page], track, [cr.work]); const u = unauthorizedSince(rig, track, m, { rpcAllowed: true });
    const ev = { freezeResumeCycles: frozenOk, cycleMs: C.summarize(times), requestInFlightWhenCyclingStarted: inFlightAt, requestStillInFlightAfterCycles: stillInFlightAfterCycles, outcomeOfInFlightTest: outcome1, outcomeOfSecondTest: outcome2, rpcRequestsTotal: rig.rpc.state.received - rx0, rpcRequestsFirstTest: rx1 - rx0, pageStateAfter: responsive, keysStillLoaded: stillKeys, metaAddressNotLogged: !!keys, heapBytesBeforeAfter: [heap0, snap.heapBytes[0]], pendingAtEnd: snap.pendingPageRequests, chromeProcesses: snap.chromeProcesses, unauthorizedBeyondConsentedRpc: u, cdpError: cdpErr };
    await ctx.close(); await cr.close(); finalizeUnauth(u, cr.netlogPath, rig); const gone = await C.waitTreeGone([cr.work]); ev.leftoverAfterClose = gone.leftover.length;
    if (cdpErr && !frozenOk) return R('BLOCKED', ev, `Page.setWebLifecycleState unavailable: ${trunc(cdpErr)}`);
    const bad = frozenOk < cycles || responsive !== 'complete' || u.count || ev.rpcRequestsTotal !== 2 || ev.rpcRequestsFirstTest !== 1 || outcome2 !== 'connected' || snap.pendingPageRequests || gone.leftover.length;
    return R(bad ? 'FAIL' : 'PASS', ev, bad ? 'unexpected request count, unresponsive page, pending request or unauthorized traffic' : `${frozenOk} frozen/active cycles during an in-flight synthetic RPC: one request only (no retry), page recovered, second Test connected, 0 unauthorized`);
  } finally { rig.rpc.state.delayMs = 0; await ctx.close().catch(() => {}); await cr.close(); }
}

// ------------------------------------------------------------------------------------------------ step 4
const FILL_JS = `(which)=>{const s=window[which]; const k='__torqa_fill_'; let size=1<<20; let i=0; let chars=0; while(size>=1){ try{ s.setItem(k+i,'x'.repeat(size)); i++; chars+=size; }catch(e){ if(!/quota/i.test(String(e.name)+String(e.message))) throw e; size>>=1; } } let full=false; try{ s.setItem('__torqa_probe','xx'); s.removeItem('__torqa_probe'); }catch(e){ full=/quota/i.test(e.name+e.message); } return {keys:i, chars, full}; }`;
const IDB_DUMP_JS = `async()=>new Promise((res,rej)=>{const r=indexedDB.open('ghostpay-encrypted-seller-vault'); r.onsuccess=()=>{const db=r.result; const out={}; const names=[...db.objectStoreNames]; if(!names.length) return res({stores:0}); const tx=db.transaction(names,'readonly'); let n=names.length; names.forEach((nm)=>{const g=tx.objectStore(nm).getAll(); g.onsuccess=()=>{out[nm]=JSON.stringify(g.result); if(--n===0) res(out);};}); }; r.onerror=()=>rej(String(r.error)); })`;
const sha = async (page, text) => page.evaluate(async (t) => { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''); }, text);
const VAULT_PASS = 'torqa synthetic vault passphrase violet comet';
async function saveVault(P, page, timeoutMs = 90000) {
  await P.nav('Seller keys'); await P.fill('New vault passphrase', VAULT_PASS, { exact: false }); await P.fill('Repeat vault passphrase', VAULT_PASS, { exact: false });
  await P.click('Save encrypted vault in this browser');
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const d = await page.evaluate(`(${IDB_DUMP_JS})()`).catch(() => null);
    if (d && d.vault && d.vault !== '[]') return { saved: true, alerts: [] };
    const al = await alertsOf(page); const fail = al.filter((t) => /could not (save|store|write)|failed|quota|not enough|out of (storage|space)|unable to/i.test(t) && !/Keys stay in memory|Settings are kept|Settings can be changed|so these settings apply/i.test(t)); if (fail.length) return { saved: false, alerts: fail };
    await sleep(500);
  }
  return { saved: false, alerts: await alertsOf(page), timeout: true };
}
const alertsOf = (page) => page.evaluate(() => [...document.querySelectorAll('[role=alert],[role=status],.notice,.error')].map((a) => a.textContent.replace(/\s+/g, ' ').trim().slice(0, 160)).filter(Boolean));
async function step4(rig, pw, runDir) {
  const cr = await C.launchChromium({ pw, observerPort: rig.so.port, spki: rig.cert.spki, runDir, label: 'quota', bg: false });
  const ctx = await cr.browser.newContext({ acceptDownloads: true }); const track = C.trackRequests(ctx, `${rig.origin}/`); const page = await ctx.newPage(); const P = C.createPwDriver(page);
  const m = markRig(rig, track); const dl = path.join(runDir, 'quota-downloads'); fs.mkdirSync(dl, { recursive: true }); const SETTINGS_KEY = 'ghostpay.settings.v1';
  const idbDump = (pg) => pg.evaluate(`(${IDB_DUMP_JS})()`);
  const fillBoth = async (pg) => ({ local: await pg.evaluate(`(${FILL_JS})('localStorage')`), session: await pg.evaluate(`(${FILL_JS})('sessionStorage')`) });
  const reasons = []; const ev = {};
  try {
    // ---- phase A (no vault): settings record in localStorage, then fill both stores to quota, then settings save / invoice / backup export
    await C.openApp(P, rig.origin); await C.generateKeys(P);
    await C.setRpcUrl(P, `https://${C.RPC_HOST}/`); await P.click('Save settings'); await sleep(400);
    const s0 = await page.evaluate((k) => localStorage.getItem(k), SETTINGS_KEY);
    ev.existingSettingsRecord = { bytes: s0?.length ?? null, sha256: s0 ? await sha(page, s0) : null };
    ev.filled = await fillBoth(page);
    await C.setRpcUrl(P, `https://${C.RPC_HOST}/${'a'.repeat(400)}`); await P.click('Save settings'); await sleep(800); // a longer value cannot fit
    const alertsSettings = await alertsOf(page); const s1 = await page.evaluate((k) => localStorage.getItem(k), SETTINGS_KEY);
    const errAlert = alertsSettings.find((t) => /Browser storage is unavailable|could not|failed|quota|full/i.test(t)); ev.settingsSave = { errorText: errAlert ? trunc(errAlert, 120) : null, errorShown: !!errAlert, existingRecordIntact: s1 === s0 };
    await P.nav('Seller keys'); let link = null;
    try { link = await createInvoiceFresh(P, 'Torqa quota invoice', null); ev.invoiceCreate = { ok: link.startsWith(`${rig.origin}/#gpi=v1.`), alerts: (await alertsOf(page)).slice(0, 3) }; } catch (e) { ev.invoiceCreate = { ok: false, error: trunc(e.message) }; }
    await P.nav('Seller keys');
    try { const f = await C.makeKeystoreBackup(P, path.join(dl, 'ghostpay-keystore.json'), { timeoutMs: 30000 }); const raw = fs.readFileSync(f.path, 'utf8'); const j = JSON.parse(raw); ev.backupExport = { bytes: f.bytes, ciphertext: typeof j.ciphertext === 'string', leaksPassphrase: raw.includes(C.PASSPHRASE) }; } catch (e) { ev.backupExport = { error: trunc(e.message) }; }
    ev.lsKeysAfterA = (await page.evaluate(() => Object.keys(localStorage))).filter((k) => !k.startsWith('__torqa_fill_'));
    if (!ev.filled.local.full) reasons.push('localStorage could not be filled to quota (control invalid)');
    if (!ev.settingsSave.existingRecordIntact) reasons.push('existing settings record changed or lost');
    if (!ev.settingsSave.errorShown) reasons.push('no visible error when the settings save could not be stored');
    if (!ev.backupExport.ciphertext || ev.backupExport.leaksPassphrase) reasons.push('backup export failed under quota');
    if (!ev.invoiceCreate.ok) reasons.push('invoice creation failed under quota');
    // ---- phase B (vault): fresh context, save the encrypted vault (IndexedDB), then fill storage and check the record is untouched
    const ctxB = await cr.browser.newContext(); const trackB = C.trackRequests(ctxB, `${rig.origin}/`); const pB = await ctxB.newPage(); const PB = C.createPwDriver(pB);
    try {
      await C.openApp(PB, rig.origin); await C.generateKeys(PB);
      const v = await saveVault(PB, pB, 100000); const idb0 = JSON.stringify(await idbDump(pB));
      await C.setRpcUrl(PB, `https://${C.RPC_HOST}/`); await PB.click('Save settings'); await sleep(400);
      const fb = await fillBoth(pB); await C.setRpcUrl(PB, `https://${C.RPC_HOST}/${'b'.repeat(400)}`); await PB.click('Save settings'); await sleep(800);
      const idb1 = JSON.stringify(await idbDump(pB));
      ev.vault = { savedBeforeFill: v.saved, filled: fb, recordIntactAfterFill: idb1 === idb0, recordSha256: await sha(pB, idb0), settingsAlerts: (await alertsOf(pB)).filter((t) => /Browser storage is unavailable/.test(t)).length };
      if (!v.saved) reasons.push('vault could not be saved (control invalid)');
      if (idb1 !== idb0) reasons.push('vault record changed or lost');
      // attempt to induce IndexedDB quota failure on a third fresh context
      const ctxC = await cr.browser.newContext(); const pC = await ctxC.newPage(); const PC = C.createPwDriver(pC);
      try {
        await C.openApp(PC, rig.origin); await C.generateKeys(PC);
        const cdp = await ctxC.newCDPSession(pC); let override = 'ok';
        try { await cdp.send('Storage.overrideQuotaForOrigin', { origin: rig.origin, quotaSize: 1 }); } catch (e) { override = `unavailable: ${trunc(e.message, 100)}`; }
        const v2 = override === 'ok' ? await saveVault(PC, pC, 100000) : null; const d2 = override === 'ok' ? await idbDump(pC).catch(() => null) : null;
        const left = d2 ? !!(d2.vault && d2.vault !== '[]') : null;
        ev.indexedDbQuota = { override, attemptSaved: v2?.saved ?? null, quotaFailureInduced: v2 ? !v2.saved : null, errorShown: v2 && !v2.saved ? v2.alerts.length > 0 : null, alerts: v2?.alerts?.slice(0, 3) ?? [], recordPresentAfter: left,
          status: v2?.saved ? 'NOT RUN' : v2 ? 'RUN' : 'NOT RUN', note: v2?.saved ? 'Storage.overrideQuotaForOrigin(quotaSize 1) did not make IndexedDB reject the write (record was saved): IndexedDB quota exhaustion could not be induced in this environment' : undefined };
        if (v2 && !v2.saved && (left || !ev.indexedDbQuota.errorShown)) reasons.push('IndexedDB quota failure left a partial record or showed no error');
      } finally { await ctxC.close().catch(() => {}); }
      ev.pendingAtEndVaultContext = trackB.pending();
    } finally { await ctxB.close().catch(() => {}); }
    const snap = await snapshot([page], track, [cr.work]); const u = unauthorizedSince(rig, track, m);
    await ctx.close().catch(() => {}); await cr.close(); finalizeUnauth(u, cr.netlogPath, rig);
    Object.assign(ev, { heapBytes: snap.heapBytes, pendingAtEnd: snap.pendingPageRequests, unauthorized: u });
    if (u.count) reasons.push('unauthorized network effect');
    const idbNote = ev.indexedDbQuota?.status === 'NOT RUN' ? '; sub-check IndexedDB quota exhaustion: NOT RUN (could not be induced, see evidence.indexedDbQuota)' : '';
    return R(reasons.length ? 'FAIL' : 'PASS', ev, reasons.length ? reasons.join('; ') + idbNote : `storage full: errors visible, existing settings and vault records intact, invoice and backup export still work, no unauthorized traffic${idbNote}`);
  } finally { await ctx.close().catch(() => {}); await cr.close(); }
}

// ------------------------------------------------------------------------------------------------ step 5
async function step5(rig, pw, runDir) {
  const cr = await C.launchChromium({ pw, observerPort: rig.so.port, spki: rig.cert.spki, runDir, label: 'download', bg: false });
  const ctx = await cr.browser.newContext({ acceptDownloads: true }); const track = C.trackRequests(ctx, `${rig.origin}/`); const page = await ctx.newPage(); const P = C.createPwDriver(page);
  const m = markRig(rig, track); const dl = path.join(runDir, 'download-retry'); fs.mkdirSync(dl, { recursive: true });
  try {
    await C.openApp(P, rig.origin); await C.generateKeys(P);
    await P.fill('Passphrase (at least 14 characters)', C.PASSPHRASE); await P.fill('Repeat passphrase', C.PASSPHRASE);
    const fillPass = async () => { await P.fill('Passphrase (at least 14 characters)', C.PASSPHRASE); await P.fill('Repeat passphrase', C.PASSPHRASE); };
    const bcdp = await cr.browser.newBrowserCDPSession(); const { browserContextIds } = await bcdp.send('Target.getBrowserContexts'); const bcid = browserContextIds.at(-1);
    const dlEvents = []; bcdp.on('Browser.downloadWillBegin', (e) => dlEvents.push('willBegin')); bcdp.on('Browser.downloadProgress', (e) => dlEvents.push(e.state));
    const aborts = []; const denyDir = path.join(dl, 'deny'); fs.mkdirSync(denyDir, { recursive: true });
    // interruption: Browser.setDownloadBehavior deny (the browser cancels the download; nothing is written)
    await bcdp.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId: bcid, eventsEnabled: true });
    for (let i = 0; i < 3; i++) {
      await fillPass(); const n0 = dlEvents.length; await P.click('Download encrypted keystore'); await sleep(1500);
      aborts.push({ attempt: i, browserDownloadEvents: dlEvents.slice(n0), appStatus: trunc((await alertsOf(page)).filter((t) => /download/i.test(t)).at(-1) ?? '', 90), filesWritten: fs.readdirSync(denyDir).length });
    }
    await sleep(300);
    const stateAfterAbort = { buttonStillEnabled: await P.run(`const b=btn('Download encrypted keystore',true); return !!b && !b.disabled`), keysLoaded: await P.run(`return [...document.querySelectorAll('code')].some(c=>/^st:eth:0x/.test(c.textContent))`) };
    // retry: allow again
    const retryDir = path.join(dl, 'retry'); fs.mkdirSync(retryDir, { recursive: true });
    await bcdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: retryDir, browserContextId: bcid, eventsEnabled: true });
    await fillPass(); await P.click('Download encrypted keystore');
    let got = null; for (let k = 0; k < 60 && !got; k++) { await sleep(250); got = fs.readdirSync(retryDir).find((f) => !f.endsWith('.crdownload')) ?? null; }
    if (!got) throw new Error('retry produced no file');
    const f = { path: path.join(retryDir, got), bytes: fs.statSync(path.join(retryDir, got)).size, suggested: got };
    const raw = fs.readFileSync(f.path, 'utf8'); let env = null; try { const j = JSON.parse(raw); env = { kdf: j.kdf, hasCiphertext: typeof j.ciphertext === 'string' && j.ciphertext.length > 40 }; } catch { env = null; }
    await P.attach('Downloaded keystore file', f.path); await P.fill('Keystore passphrase', C.PASSPHRASE); await P.click('Verify backup');
    let verified = true; try { await P.waitFor(`norm(document.body.innerText).includes('Backup verified')`, { timeoutMs: 120000 }); } catch { verified = false; }
    const snap = await snapshot([page], track, [cr.work]); const u = unauthorizedSince(rig, track, m); await ctx.close().catch(() => {}); await cr.close(); finalizeUnauth(u, cr.netlogPath, rig);
    const ev = { abortedAttempts: aborts, stateAfterAbort, retry: { bytes: f.bytes, envelope: env, leaksPassphrase: raw.includes(C.PASSPHRASE), verifiedInApp: verified }, heapBytes: snap.heapBytes, pendingAtEnd: snap.pendingPageRequests, unauthorized: u,
      limitation: 'the keystore is a local blob: URL, so it cannot be throttled or truncated by a network route; the interruption is Browser.setDownloadBehavior deny (the browser refuses/cancels the download), not a mid-stream network abort' };
    const appSaysDownloaded = aborts.every((a) => /downloaded/i.test(a.appStatus)); ev.appStatusClaimsDownloadedAfterBrowserCancelled = appSaysDownloaded;
    ev.observation = appSaysDownloaded ? 'OBSERVATION (app wording, not a harness defect): after the browser cancelled/denied the download the app status still read "Encrypted keystore downloaded" in all attempts; the page cannot learn about a browser-side cancel for a blob: download. Nothing was written to disk (filesWritten 0) and the app state stayed usable.' : null;
    const bad = aborts.some((a) => a.filesWritten || a.browserDownloadEvents.includes('completed')) || !stateAfterAbort.buttonStillEnabled || !stateAfterAbort.keysLoaded || !env?.hasCiphertext || !verified || ev.retry.leaksPassphrase || u.count || snap.pendingPageRequests;
    return R(bad ? 'FAIL' : 'PASS', ev, bad ? 'aborted download left the app broken, or retry failed' : '3 denied/cancelled downloads, then a retry produced a valid encrypted keystore that verified in-app; app state unchanged');
  } finally { await ctx.close().catch(() => {}); await cr.close(); }
}

// ------------------------------------------------------------------------------------------------ step 6
async function step6(rig, pw, runDir, repeats = 5) {
  const cr = await C.launchChromium({ pw, observerPort: rig.so.port, spki: rig.cert.spki, runDir, label: 'revoke', bg: false });
  const ctx = await cr.browser.newContext(); const track = C.trackRequests(ctx, `${rig.origin}/`); const page = await ctx.newPage(); const P = C.createPwDriver(page);
  const m = markRig(rig, track); const rows = []; const rs0 = { ...rig.rpc.state };
  try {
    await C.openApp(P, rig.origin);
    for (let i = 0; i < repeats; i++) {
      rig.rpc.state.delayMs = 3000; await C.setRpcUrl(P, `https://${C.RPC_HOST}`);
      const rx0 = rig.rpc.state.received; const so0 = rig.so.records.length;
      await P.click('Test primary RPC for Base Sepolia');
      const t = Date.now(); while (rig.rpc.state.received === rx0 && Date.now() - t < 8000) await sleep(40);
      const inFlight = rig.rpc.state.received === rx0 + 1;
      await C.clearRpcAndSave(P); // revoke consent while the request is in flight
      const so1 = rig.so.records.length; const rxRevoke = rig.rpc.state.received; const ansRevoke = rig.rpc.state.answered;
      await sleep(5000); // the delayed answer arrives at ~3 s
      const text = await P.mainText(); const alerts = await alertsOf(page);
      rows.push({ i, requestWasInFlightAtRevoke: inFlight, serverAnsweredAfterRevoke: rig.rpc.state.answered > ansRevoke, newConnectionsAfterRevoke: rig.so.records.slice(so1).filter((r) => r.host === C.RPC_HOST).length, newRequestsAfterRevoke: rig.rpc.state.received - rxRevoke, requestsThisRound: rig.rpc.state.received - rx0, connectedShownAfterDiscard: /Connected/.test(text), failedShownAfterDiscard: /Failed|unreachable/.test(text), alertsAfter: alerts.slice(0, 2).map((a) => trunc(a, 80)), observerRecordsRound: rig.so.records.slice(so0).filter((r) => r.host === C.RPC_HOST).length });
    }
    rig.rpc.state.delayMs = 0;
    // after all rounds: quiet period, then count
    const rxEnd = rig.rpc.state.received; await sleep(3000);
    const snap = await snapshot([page], track, [cr.work]); const u = unauthorizedSince(rig, track, m, { rpcAllowed: true }); await ctx.close().catch(() => {}); await cr.close(); finalizeUnauth(u, cr.netlogPath, rig);
    const ev = { rounds: rows, requestsAfterQuiet3s: rig.rpc.state.received - rxEnd, rpcServerInflightAtEnd: (rig.rpc.state.received - rs0.received) - (rig.rpc.state.answered - rs0.answered) - (rig.rpc.state.aborted - rs0.aborted), heapBytes: snap.heapBytes, pendingAtEnd: snap.pendingPageRequests, unauthorizedBeyondConsentedRpc: u,
      note: 'the server answer for each revoked request is still sent (the harness cannot recall it); the check is that the app shows no result from it and issues no further request' };
    const bad = rows.some((r) => !r.requestWasInFlightAtRevoke || r.newRequestsAfterRevoke || r.newConnectionsAfterRevoke || r.requestsThisRound !== 1 || r.connectedShownAfterDiscard) || ev.requestsAfterQuiet3s || u.count || snap.pendingPageRequests;
    return R(bad ? 'FAIL' : 'PASS', ev, bad ? 'a result was shown after revocation, or a request/connection followed it' : `${rows.length} revocations during an in-flight RPC: answer discarded (no Connected shown), 0 further requests or connections`);
  } finally { rig.rpc.state.delayMs = 0; await ctx.close().catch(() => {}); await cr.close(); }
}

// ------------------------------------------------------------------------------------------------ step 7
async function step7(runDir, artifact, cycles) {
  const tbDir = process.env.TORQA_TB_DIR; const gd = process.env.TORQA_GECKODRIVER;
  if (!tbDir || !gd || !fs.existsSync(path.join(tbDir, 'Browser', 'firefox.real'))) return R('BLOCKED', {}, 'TORQA_TB_DIR/TORQA_GECKODRIVER not set or Tor Browser not found');
  if (!process.env.DISPLAY) return R('BLOCKED', {}, 'no DISPLAY (Tor Browser headless crashes; run under xvfb-run)');
  const TB = await import('./lib/tor-browser.mjs'); const U = await import('./lib/util.mjs');
  const launch = TB.launchBrowser ?? TB.launchTorBrowser; if (!launch) return R('BLOCKED', {}, 'lib/tor-browser.mjs exports neither launchBrowser nor launchTorBrowser');
  const install = TB.resolveInstall({ tbDir, geckodriver: gd }); const onion = U.syntheticOnion(0x41);
  const { summarisePrefDiff } = await import('./lib/pref-diff.mjs');
  const probe = await TB.probePrefPlan({ kind: 'tor-browser', install, runDir }); // default-branch restore plan, as tor-browser-qualify.mjs
  const st = await startStaticServer({ root: artifact }); const so = await startSocksObserver({ allow: { [`${onion}:80`]: { port: st.port } } });
  const rows = []; const kind = (p) => (/geckodriver/.test(p.args.split(' ')[0] ?? '') || /geckodriver --port/.test(p.args) ? 'geckodriver' : /(^|\/)strace /.test(p.args) ? 'strace' : /-contentproc/.test(p.args) ? 'firefox-content' : 'firefox-main');
  try {
    for (let i = 0; i < cycles; i++) {
      const t0 = Date.now(); const m = so.records.length; let b; let row = { i }; const markers = [path.join(runDir, `tbc${i}-`)];
      try {
        b = await launch({ kind: 'tor-browser', install, level: null, socksPort: so.port, runDir, label: `tbc${i}`, plan: probe.plan }); row.launchMs = Date.now() - t0; markers.push(`--port ${b.ports.geckodriver} `);
        { const pd = summarisePrefDiff(b.prefDiff); row.prefs = { verdict: pd.verdict, counts: pd.counts, securityResidual: pd.securityResidual }; }
        const t1 = Date.now(); await b.wd.url(`http://${onion}/`);
        for (let k = 0; k < 120; k++) { if (await b.wd.execute(`return !!document.querySelector('nav button')`).catch(() => false)) break; await sleep(250); }
        row.loadMs = Date.now() - t1; row.navRendered = await b.wd.execute(`return document.querySelectorAll('nav button').length`);
        row.procsWhileOpen = C.listProcsTree(markers).length;
      } catch (e) { row.error = trunc(e.message, 200); }
      const t2 = Date.now(); if (b) await b.close().catch(() => {}); row.quitMs = Date.now() - t2;
      const gone = await C.waitTreeGone(markers, 15000); row.leftoverAfterQuit = gone.leftover.length; row.settleMs = gone.settleMs;
      row.leftoverKinds = gone.leftover.reduce((a, p) => { const k = kind(p); a[k] = (a[k] ?? 0) + 1; return a; }, {});
      for (const p of gone.leftover) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* already gone */ } } // reap so cycles stay independent (after being counted)
      const recs = so.records.slice(m); row.appViolations = recs.filter((r) => U.appViolation(r, onion)).length; row.browserInternal = recs.filter((r) => U.classifySocks(r, [onion]) === 'browser-internal').map((r) => `${r.host}:${r.port}`);
      row.wallMs = Date.now() - t0; rows.push(row); console.error(`    tor cycle ${i + 1}/${cycles} nav=${row.navRendered} err=${row.error ?? '-'}`);
    }
  } finally { await so.close(); await st.close(); }
  const ev = { cycles: rows.length, launchMs: C.summarize(rows.map((r) => r.launchMs)), loadMs: C.summarize(rows.map((r) => r.loadMs)), quitMs: C.summarize(rows.map((r) => r.quitMs)), errors: rows.filter((r) => r.error).map((r) => r.error), leftoverProcessesTotal: rows.reduce((a, r) => a + (r.leftoverAfterQuit ?? 0), 0), leftoverKindsTotal: rows.reduce((a, r) => { for (const [k, v] of Object.entries(r.leftoverKinds ?? {})) a[k] = (a[k] ?? 0) + v; return a; }, {}), appViolationsTotal: rows.reduce((a, r) => a + (r.appViolations ?? 0), 0), prefPlan: { securityBeforeRestore: probe.before.securityResidual, restoredToDefault: probe.plan.setToDefault, clearedAfterStart: probe.plan.clearAfterStart }, prefVerdicts: rows.map((r) => r.prefs?.verdict ?? 'n/a'), browserInternalHosts: [...new Set(rows.flatMap((r) => r.browserInternal))], perCycle: rows,
    note: 'Tor Browser default security level, observer stands in for the Tor network; a Tor-network result is not claimed' };
  const k = ev.leftoverKindsTotal; const browserLeft = (k['firefox-main'] ?? 0) + (k['firefox-content'] ?? 0); ev.browserProcessesLeftover = browserLeft; ev.orphanedGeckodriverProcesses = k.geckodriver ?? 0;
  ev.harnessFinding = ev.orphanedGeckodriverProcesses ? 'lib/tor-browser.mjs close() sends SIGTERM to the strace wrapper only; geckodriver (its traced child) survives as an orphan (ppid 1) after every cycle. This is test plumbing, not Tor Browser or the app; the orphans were reaped by this step after being counted.' : null;
  const bad = ev.errors.length || browserLeft || ev.appViolationsTotal || rows.some((r) => r.navRendered !== 9 || r.prefs?.verdict !== 'PASS');
  return R(bad ? 'FAIL' : 'PASS', ev, bad ? 'launch error, wrong render, security-class pref left non-default, leftover browser process or app violation' : `${rows.length} Tor Browser launch/quit cycles: app rendered every time, pref-diff PASS (no security-class pref left non-default) every cycle, 0 leftover browser processes, 0 app-origin violations${ev.orphanedGeckodriverProcesses ? `; HARNESS FINDING: ${ev.orphanedGeckodriverProcesses} orphaned geckodriver processes (lib/tor-browser.mjs close)` : ''}`);
}

// ------------------------------------------------------------------------------------------------ main
async function main() {
  const steps = opt('steps', '1,2,3,4,5,6,7').split(',').map(Number); const cycles = Number(opt('cycles', 50)); const torCycles = Number(opt('tor-cycles', 10));
  const artifact = path.resolve(process.env.TORQA_ARTIFACT ?? ''); if (!fs.existsSync(path.join(artifact, 'index.html'))) { console.error('TORQA_ARTIFACT has no index.html'); process.exit(2); }
  if (steps.includes(7) && !process.env.DISPLAY && !process.env.TORQA_REEXEC) {
    const r = spawnSync('xvfb-run', ['-a', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, TORQA_REEXEC: '1' } }); process.exit(r.status ?? 1);
  }
  const runId = opt('run-id', new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z'));
  const runDir = path.resolve(opt('out', path.join(process.env.TORQA_STRESS_DIR ?? './stress-runs', runId))); fs.mkdirSync(runDir, { recursive: true });
  const pw = await C.loadPlaywright(); const rig = await makeRig({ artifact, runDir });
  const report = { runId, startedAt: new Date().toISOString(), artifact, node: process.version, host: { cpus: os.cpus().length, memMb: Math.round(os.totalmem() / 1048576) }, plumbing: 'Chromium via Playwright, headless, --no-sandbox, SOCKS5 test observer, background networking disabled (Playwright defaults) so every observer record is attributable, one SPKI-exempted test cert for the synthetic https RPC host', steps: [] };
  const t00 = Date.now();
  try {
    for (const n of steps) {
      const id = STEP_IDS[n]; if (!id) continue; console.error(`step ${n} ${id}`);
      const t0 = Date.now(); let r;
      try {
        r = n === 1 ? await step1(rig, pw, runDir, cycles) : n === 2 ? await step2(rig, pw, runDir) : n === 3 ? await step3(rig, pw, runDir) : n === 4 ? await step4(rig, pw, runDir) : n === 5 ? await step5(rig, pw, runDir) : n === 6 ? await step6(rig, pw, runDir) : await step7(runDir, artifact, torCycles);
      } catch (e) { r = R('BLOCKED', {}, `exception: ${trunc(e.stack ?? e.message, 400)}`); }
      report.steps.push({ id, wallMs: Date.now() - t0, ...r }); console.error(`  -> ${id}: ${r.status} ${trunc(r.reason, 160)}`);
      fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
    }
  } finally { await rig.close(); }
  report.finishedAt = new Date().toISOString(); report.totalWallMs = Date.now() - t00;
  report.observerTotals = { records: rig.so.records.length, decisions: rig.so.records.reduce((a, r) => { a[r.decision] = (a[r.decision] ?? 0) + 1; return a; }, {}) };
  const subNotRun = (r) => Object.entries(r).filter(([, v]) => v && typeof v === 'object' && v.status === 'NOT RUN').map(([k, v]) => `${k}: NOT RUN${v.note ? ` (${trunc(v.note, 90)})` : ''}`);
  // steps not selected with --steps are listed as NOT RUN (never silently absent, never counted)
  report.notRun = Object.entries(STEP_IDS).filter(([n]) => !steps.includes(Number(n))).map(([, id]) => ({ id, status: 'NOT RUN', reason: `not selected (--steps ${steps.join(',')})` }));
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  const md = ['# Native stress campaign', '', '| step | status | wall ms | note |', '|---|---|---|---|', ...report.steps.map((s) => `| ${s.id} | ${s.status} | ${s.wallMs} | ${trunc(s.reason, 150).replace(/\|/g, '/')} |`), ...report.notRun.map((s) => `| ${s.id} | NOT RUN | - | ${s.reason} |`),
    ...report.steps.flatMap((s) => [...subNotRun(s.evidence ?? {}), ...(s.evidence?.observation ? [`observation: ${trunc(s.evidence.observation, 160)}`] : [])].map((x) => `\n- ${s.id} sub-check ${x}`))].join('\n');
  fs.writeFileSync(path.join(runDir, 'summary.md'), `${md}\n`); console.log(runDir); console.log(md);
  process.exit(report.steps.some((s) => s.status === 'FAIL') ? 1 : 0);
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
