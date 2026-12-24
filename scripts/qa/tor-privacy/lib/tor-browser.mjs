// Launch/teardown of the user's Tor Browser through the Tor Project geckodriver, under strace, with a fresh profile per run.
// Tor Browser is configured ONLY via env (no Tor launch: TOR_SKIP_LAUNCH, SOCKS = test observer) and user.js:
//   * network.proxy.socks_port -> the test SOCKS observer (stands in for the Tor network),
//   * browser.security_level.security_slider (4 Standard / 2 Safer / 1 Safest): the documented security-level setting,
//   * download automation prefs (environment automation only, listed in the report).
// geckodriver writes its own default prefs into user.js and Marionette would apply its "recommended" automation prefs at start;
// the harness sets remote.prefs.recommended=false (keeping only dom.file.createInChild for file uploads) and restores or clears
// the remaining security-class differences (lib/pref-diff.mjs). Every pref that differs from the browser default at start is
// recorded and classified (prefDiff) so the report discloses it. Run under xvfb-run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createWebDriver } from './webdriver.mjs';
import { classifyPrefDiff, restorePlan, summarisePrefDiff } from './pref-diff.mjs';

export const LEVELS = Object.freeze({ Standard: 4, Safer: 2, Safest: 1 });
export const READBACK_PREFS = Object.freeze([
  'browser.security_level.security_slider', 'browser.security_level.security_custom', 'javascript.enabled', 'javascript.options.wasm', 'javascript.options.ion', 'javascript.options.baselinejit',
  'javascript.options.native_regexp', 'svg.disabled', 'media.webaudio.enabled', 'media.mp3.enabled', 'gfx.font_rendering.graphite.enabled',
  'dom.security.https_only_mode', 'network.proxy.type', 'network.proxy.socks_remote_dns', 'network.proxy.socks_port', 'network.dns.disabled',
  'privacy.resistFingerprinting', 'extensions.torlauncher.start_tor', 'permissions.default.camera', 'permissions.default.microphone',
]);
/** Test-environment automation prefs (not security settings). Reported verbatim. */
export const AUTOMATION_PREFS = (downloadDir) => ({
  'browser.download.folderList': 2, 'browser.download.dir': downloadDir, 'browser.download.useDownloadDir': true,
  'browser.download.always_ask_before_handling_new_types': false, 'browser.helperApps.neverAsk.saveToDisk': 'application/json,application/octet-stream,text/plain',
  'network.proxy.socks_port': '<observer port>', 'TOR_* env': 'TOR_PROVIDER=none TOR_SKIP_LAUNCH=1 TOR_SOCKS_HOST=127.0.0.1 TOR_SOCKS_PORT=<observer port>',
  'geckodriver': '--allow-system-access / -remote-allow-system-access (read prefs in chrome context only)', 'display': 'xvfb-run (virtual display)',
  'geckodriver/Marionette automation prefs': 'Marionette recommended prefs disabled (remote.prefs.recommended=false) except dom.file.createInChild=true (kept: WebDriver file uploads fail without it); geckodriver default prefs remain, their security-class ones are restored to the default-branch value or cleared (prefPlan); full classified list per session in levels[].prefDiff.table and levels[].prefDiffRestoreSession.table',
});

/**
 * Terminates the whole process group led by a detached child (strace + geckodriver + browser): SIGTERM, a bounded wait for the
 * group to disappear, then SIGKILL. Always finishes with a group SIGKILL so no descendant survives (ESRCH is ignored).
 */
export async function killProcessGroup(proc, { graceMs = 5000 } = {}) {
  const pgid = proc.pid; if (!pgid) return;
  try {
    await killGroupNow(proc, pgid, graceMs);
  } finally { LIVE_GROUPS.delete(pgid); }
}
async function killGroupNow(proc, pgid, graceMs) {
  const sig = (s) => { try { process.kill(-pgid, s); return true; } catch { return false; } };
  const alive = () => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
  const exited = proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise((r) => proc.once('exit', r));
  sig('SIGTERM');
  const end = Date.now() + graceMs;
  while (alive() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  sig('SIGKILL');
  await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
}
/*
 * A detached group does not get the terminal's SIGINT and outlives this process if it dies. Every launched group is tracked and,
 * on process exit or SIGINT/SIGTERM/SIGHUP, SIGKILLed before the signal is re-raised (default action), so an interrupted or killed
 * harness leaves no orphan strace/geckodriver/browser (a SIGKILL of this process itself cannot be handled).
 */
const LIVE_GROUPS = new Set();
let reaperInstalled = false;
/** SIGKILLs every tracked, still-live process group synchronously. Returns the number of groups signalled. */
export function reapTrackedGroups() {
  let n = 0;
  for (const g of LIVE_GROUPS) { try { process.kill(-g, 'SIGKILL'); n++; } catch { /* already gone */ } }
  LIVE_GROUPS.clear();
  return n;
}
/** Registers a detached child's process group for reaping on exit/signal (see LIVE_GROUPS). */
export function trackProcessGroup(proc) {
  if (!proc?.pid) return;
  LIVE_GROUPS.add(proc.pid);
  if (reaperInstalled) return; reaperInstalled = true;
  process.on('exit', reapTrackedGroups);
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, () => { reapTrackedGroups(); process.kill(process.pid, s); });
}
/** strace + geckodriver command line and spawn options (own process group: the browser tree is killed as one group). */
export function geckodriverSpawnSpec({ install, stracePath, gdPort, mPort, wsPort, env }) {
  // -s 0: no payload bytes; -v: do not abbreviate sendmmsg arrays (their msg_name holds the UDP destination).
  return { cmd: 'strace', args: ['-f', '-qq', '-v', '-s', '0', '-e', 'trace=connect,sendto,sendmsg,sendmmsg', '-o', stracePath, install.geckodriver,
    '--port', String(gdPort), '--marionette-port', String(mPort), '--websocket-port', String(wsPort), '--binary', install.bin],
  options: { stdio: ['ignore', 'pipe', 'pipe'], env, detached: true } };
}
/** Live processes (pid) whose ancestry includes rootPid; Linux /proc only. Used to prove launch/close cycles leave no orphan. */
export function descendantsOf(rootPid) {
  const ppid = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try { const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); const rest = st.slice(st.lastIndexOf(')') + 2).split(' '); ppid.set(Number(d), Number(rest[1])); } catch { /* process vanished */ }
  }
  const out = []; const q = [rootPid];
  while (q.length) { const p = q.shift(); for (const [c, pp] of ppid) if (pp === p) { out.push(c); q.push(c); } }
  return out;
}

export async function freePort() {
  return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
}
const prefLine = (k, v) => `user_pref(${JSON.stringify(k)}, ${typeof v === 'string' ? JSON.stringify(v) : String(v)});\n`;

/** Validates the user-supplied installation; returns resolved paths. */
export function resolveInstall({ tbDir, geckodriver }) {
  const bin = path.join(tbDir ?? '', 'Browser', 'firefox.real');
  const prof = path.join(tbDir ?? '', 'Browser', 'TorBrowser', 'Data', 'Browser', 'profile.default');
  for (const [what, p] of [['Tor Browser firefox.real', bin], ['Tor Browser profile.default', prof], ['geckodriver', geckodriver ?? '']]) {
    if (!p || !fs.existsSync(p)) throw new Error(`${what} not found at ${p || '(unset)'}; set TORQA_TB_DIR / TORQA_GECKODRIVER`);
  }
  return { bin, prof, geckodriver };
}

/**
 * Launches geckodriver (under strace) + Tor Browser. Returns {wd, prefs, stracePath, ports, downloadDir, close()}.
 * opts: install, level (key of LEVELS or null = leave Tor Browser default), socksPort, allowedPorts (extra), runDir, label,
 *       mutations ({pref:value}, CONTROL-ONLY runs), profileDir (reuse an existing profile dir name for restore? no: always fresh).
 */
export const BROWSER_KINDS = Object.freeze(['tor-browser', 'firefox-esr']);
/** Resolves the Firefox ESR install (plain Firefox, NOT Tor Browser) used for the Firefox compatibility run. */
export function resolveFirefoxInstall({ firefoxBin, geckodriver }) {
  for (const [what, p] of [['Firefox ESR binary', firefoxBin ?? ''], ['geckodriver', geckodriver ?? '']]) if (!p || !fs.existsSync(p)) throw new Error(`${what} not found at ${p || '(unset)'}; set TORQA_FIREFOX_BIN / TORQA_GECKODRIVER`);
  return { bin: firefoxBin, prof: null, geckodriver };
}
/**
 * Test plumbing for plain Firefox ESR (NOT Tor Browser settings): send everything, including localhost, through the SOCKS
 * observer with remote DNS, and quiet update/telemetry background traffic. No security, privacy or permission pref is touched.
 */
export const firefoxPlumbingPrefs = (socksPort) => ({
  'network.proxy.type': 1, 'network.proxy.socks': '127.0.0.1', 'network.proxy.socks_port': socksPort, 'network.proxy.socks_remote_dns': true,
  'network.proxy.socks_version': 5, 'network.proxy.no_proxies_on': '', 'network.proxy.allow_hijacking_localhost': true,
  'app.update.auto': false, 'app.update.enabled': false, 'app.update.service.enabled': false, 'datareporting.policy.dataSubmissionEnabled': false,
  'datareporting.healthreport.uploadEnabled': false, 'toolkit.telemetry.enabled': false, 'toolkit.telemetry.unified': false,
  'browser.shell.checkDefaultBrowser': false, 'browser.startup.homepage_override.mstone': 'ignore', 'startup.homepage_welcome_url': '',
  'browser.aboutwelcome.enabled': false, 'browser.newtabpage.activity-stream.feeds.telemetry': false, 'browser.newtabpage.activity-stream.telemetry': false,
});
const BLANK_START = { 'browser.startup.page': 0 };

/**
 * Launches geckodriver (under strace) + browser. Returns {wd, prefs, prefDiff, stracePath, ports, downloadDir, close()}.
 * opts: kind ('tor-browser' | 'firefox-esr'), install, level (Tor Browser only; key of LEVELS or null), socksPort, runDir, label,
 *       mutations ({pref:value}, CONTROL-ONLY runs), restorePrefs ({pref:value}: default-branch values computed by a probe run),
 *       trustCaDerB64 (test CA imported at runtime into the profile cert DB: environment trust augmentation, not a pref).
 */
export async function launchBrowser({ kind = 'tor-browser', install, level, socksPort, runDir, label, mutations = {}, restorePrefs = {}, plan = null, extraAllowedPorts = [], trustCaDerB64 = null, trustLeavesDerB64 = {} }) {
  if (!BROWSER_KINDS.includes(kind)) throw new Error(`bad browser kind ${kind}`);
  const tor = kind === 'tor-browser';
  const gdPort = await freePort(); const mPort = await freePort(); const wsPort = await freePort(); const ctlPort = await freePort();
  const work = fs.mkdtempSync(path.join(runDir, `${label}-`));
  const profile = path.join(work, 'profile'); const downloadDir = path.join(work, 'downloads'); fs.mkdirSync(downloadDir);
  if (tor) fs.cpSync(install.prof, profile, { recursive: true }); else fs.mkdirSync(profile);
  // Every pref goes through moz:firefoxOptions.prefs: geckodriver merges its own defaults OVER a pre-existing user.js, but the
  // capability prefs override geckodriver's defaults. remote.prefs.recommended=false stops Marionette applying its automation prefs.
  // dom.file.createInChild: the one Marionette recommended pref kept; WebDriver file uploads (backup/import cases) fail without it.
  const prefs = { 'remote.prefs.recommended': false, 'dom.file.createInChild': true, ...(tor ? { 'network.proxy.socks_port': socksPort } : firefoxPlumbingPrefs(socksPort)), ...BLANK_START };
  if (tor && level) prefs['browser.security_level.security_slider'] = LEVELS[level];
  for (const [k, v] of Object.entries(AUTOMATION_PREFS(downloadDir))) if (/^(browser\.download|browser\.helperApps)/.test(k)) prefs[k] = v;
  const restored = { ...restorePrefs, ...(plan?.setToDefault ?? {}) };
  Object.assign(prefs, restored, mutations);
  const stracePath = path.join(work, 'strace.txt'); const gdLog = path.join(work, 'geckodriver.log');
  const env = tor ? { ...process.env, TOR_PROVIDER: 'none', TOR_SKIP_LAUNCH: '1', TOR_SOCKS_HOST: '127.0.0.1', TOR_SOCKS_PORT: String(socksPort) } : { ...process.env };
  const spec = geckodriverSpawnSpec({ install, stracePath, gdPort, mPort, wsPort, env });
  const proc = spawn(spec.cmd, spec.args, spec.options); // own process group: strace + geckodriver + browser are killed together (no orphans)
  trackProcessGroup(proc);
  const logFd = fs.openSync(gdLog, 'a'); proc.stdout.on('data', (d) => fs.writeSync(logFd, d)); proc.stderr.on('data', (d) => fs.writeSync(logFd, d));
  const gdBase = `http://127.0.0.1:${gdPort}`;
  const wd = createWebDriver(gdBase);
  const ports = { geckodriver: gdPort, marionette: mPort, websocket: wsPort, torControlDummy: ctlPort, socks: socksPort };
  let closed = false;
  const close = async () => {
    if (closed) return; closed = true;
    await wd.deleteSession();
    await killProcessGroup(proc);
    try { fs.closeSync(logFd); } catch { /* already closed */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* temp profile cleanup is best effort */ }
  };
  try {
    for (let i = 0; i < 50; i++) { try { await wd.status(); break; } catch { if (i === 49) throw new Error('geckodriver did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    const start = () => wd.newSession({ alwaysMatch: { browserName: 'firefox', acceptInsecureCerts: false, 'moz:firefoxOptions': {
      binary: install.bin, args: ['-profile', profile, '-remote-allow-system-access'], prefs,
      ...(tor ? { env: { TOR_SKIP_LAUNCH: '1', TOR_SOCKS_HOST: '127.0.0.1', TOR_SOCKS_PORT: String(socksPort), TOR_CONTROL_PORT: String(ctlPort) } } : {}) } } });
    await start();
    // Tor Browser applies a level that differs from the profile's startup values only after a restart: the first start
    // writes the controlled prefs, marks the session custom and asks for a restart (SecurityLevel.sys.mjs requireRestart).
    // Restart once with the same profile, as a user would, so the tested session starts clean (security_custom=false).
    let restartedToApplyLevel = false;
    if (tor && level && (await readPrefs(wd, ['browser.security_level.security_custom']))['browser.security_level.security_custom'] === true) {
      await wd.deleteSession(); // graceful quit: prefs.js is written before geckodriver answers
      await start(); restartedToApplyLevel = true;
    }
    let caImported = null;
    if (trustCaDerB64) caImported = await importTestCa(wd, trustCaDerB64, { leaves: trustLeavesDerB64 });
    if (plan?.clearAfterStart?.length) await clearPrefs(wd, plan.clearAfterStart);
    const version = await readVersion(wd);
    const prefsRead = await readPrefs(wd);
    const userValued = await readUserValuedPrefs(wd);
    await wd.setContext('content');
    const harnessNames = new Set(Object.keys(prefs).filter((k) => !(k in restored) && !(k in mutations)));
    const prefDiff = classifyPrefDiff(userValued, { kind, automationNames: harnessNames, restoredNames: new Set([...Object.keys(restored), ...(plan?.clearAfterStart ?? [])]) });
    return { kind, wd, prefs: prefsRead, userValued, prefDiff, restoredPrefs: restored, clearedPrefs: plan?.clearAfterStart ?? [], restartedToApplyLevel, version, stracePath, work, ports, gdBase, downloadDir, caImported, harnessPrefs: prefs, allowedPorts: new Set([gdPort, mPort, wsPort, ctlPort, socksPort, ...extraAllowedPorts]), close };
  } catch (e) { await close(); throw e; }
}
/** Removes user values (no default-branch value exists to restore) right after start, so the pref is back to its unset state. */
export async function clearPrefs(wd, names) {
  await wd.setContext('chrome');
  try { return await wd.execute(`for (const n of arguments[0]) Services.prefs.clearUserPref(n); return arguments[0].length`, [[...names]]); } finally { await wd.setContext('content'); }
}
export const launchTorBrowser = (o) => launchBrowser({ ...o, kind: 'tor-browser' });

/**
 * ENVIRONMENT TRUST AUGMENTATION (not a security-level change). Preferred: import ONLY the harness' synthetic test CA into this
 * throw-away profile's certificate database (nsIX509CertDB.addCertFromBase64, trust 'C,,') so a local TLS server can stand in
 * for GitHub Pages. Tor Browser ships security.nocertdb=true (in-memory NSS, no certificate imports): the import fails with
 * SEC_ERROR_ADDING_CERT and the harness NEVER flips that pref. Fallback for exactly that case: a TEMPORARY per-host certificate
 * override (nsICertOverrideService, in-memory, like accepting one certificate exception) for each synthetic host, bound to the
 * exact synthetic leaf. Returns {method, ...} describing what was done; the report states the deviation.
 */
export async function importTestCa(wd, derB64, { leaves = {} } = {}) {
  await wd.setContext('chrome');
  try {
    return await wd.execute(`const db=Cc["@mozilla.org/security/x509certdb;1"].getService(Ci.nsIX509CertDB); const out={nocertdb:Services.prefs.getBoolPref('security.nocertdb',false)};
      try { const c=db.addCertFromBase64(arguments[0],"C,,"); return {...out, method:'ca-import', subject:c.subjectName, sha256:c.sha256Fingerprint, trust:'C,,'}; }
      catch(e){ out.caImportError=String(e.message||e).replace(/\\s+/g,' ').slice(0,160); }
      if(!out.nocertdb) throw new Error('CA import failed although security.nocertdb is false: '+out.caImportError);
      out.method='temporary-per-host-certificate-override (CA import impossible: security.nocertdb=true)'; out.overrides=[];
      for (const [host,b64] of Object.entries(arguments[1])) { const cert=db.constructX509FromBase64(b64); Cc["@mozilla.org/security/certoverride;1"].getService(Ci.nsICertOverrideService).rememberValidityOverride(host,443,{},cert,true); out.overrides.push({host,sha256:cert.sha256Fingerprint}); }
      out.nocertdbAfter=Services.prefs.getBoolPref('security.nocertdb',false);
      return out;`, [derB64, leaves]);
  } finally { await wd.setContext('content'); }
}

/** Every pref with a user value, with its default-branch value (full, typed). Used for the pref-diff report and the restore probe. */
export async function readUserValuedPrefs(wd) {
  await wd.setContext('chrome');
  try {
    return await wd.execute(`const P=Services.prefs; const D=P.getDefaultBranch('');
      const g=(b,n)=>{try{const t=b.getPrefType(n);return t==b.PREF_INT?b.getIntPref(n):t==b.PREF_BOOL?b.getBoolPref(n):t==b.PREF_STRING?b.getStringPref(n):undefined}catch(e){return undefined}};
      const d=(b,n)=>{try{return b.getPrefType(n)!=0}catch(e){return false}};
      return P.getChildList('').filter(n=>P.prefHasUserValue(n)).sort().map(n=>({name:n,value:g(P,n)??null,default:g(D,n)??null,hasDefault:D.getPrefType(n)!=0}))`);
  } finally { await wd.setContext('content'); }
}

async function readVersion(wd) {
  await wd.setContext('chrome');
  try { return await wd.execute('return {name: Services.appinfo.name, version: Services.appinfo.version, buildID: Services.appinfo.appBuildID, platformVersion: Services.appinfo.platformVersion}'); }
  finally { await wd.setContext('content'); }
}
/** Reads prefs in chrome context; unset prefs are returned as null. */
export async function readPrefs(wd, names = READBACK_PREFS) {
  await wd.setContext('chrome');
  try {
    return Object.fromEntries(await wd.execute(`const P=Services.prefs;const g=n=>{try{const t=P.getPrefType(n);return t==P.PREF_INT?P.getIntPref(n):t==P.PREF_BOOL?P.getBoolPref(n):t==P.PREF_STRING?P.getStringPref(n):null}catch(e){return 'ERR'}};return arguments[0].map(n=>[n,g(n)])`, [[...names]]));
  } finally { await wd.setContext('content'); }
}

/**
 * Probe launch (throw-away profile, no restore): reads the user-vs-default diff, classifies it and derives the restore plan.
 * Defaults come from Services.prefs.getDefaultBranch('') of THIS browser build; nothing is hard-coded.
 */
export async function probePrefPlan({ kind, install, runDir, idleMs = 8000 }) {
  const { startSocksObserver } = await import('./socks-observer.mjs');
  const { parseStrace, classifyDestinations } = await import('./strace-parser.mjs');
  const so = await startSocksObserver({});
  let tb;
  try {
    tb = await launchBrowser({ kind, install, level: null, socksPort: so.port, runDir, label: `prefprobe-${kind}` });
    const plan = restorePlan(tb.prefDiff.table);
    await new Promise((r) => setTimeout(r, idleMs)); // idle browser, no page: what the browser itself does on the network
    const socksHosts = [...new Set(so.records.map((r) => `${r.host}:${r.port}`))].sort();
    const result = { plan, before: summarisePrefDiff(tb.prefDiff), version: tb.version, idleSocksDestinations: socksHosts };
    await tb.close();
    const { findings } = classifyDestinations(parseStrace(fs.existsSync(tb.stracePath) ? fs.readFileSync(tb.stracePath, 'utf8') : ''), tb.allowedPorts);
    result.idleStraceFindings = findings.map((f) => ({ kind: f.kind, ip: f.ip, port: f.port }));
    return result;
  } finally { await tb?.close().catch(() => {}); await so.close(); }
}
