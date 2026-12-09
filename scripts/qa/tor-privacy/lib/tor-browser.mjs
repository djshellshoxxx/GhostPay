// Launch/teardown of the user's Tor Browser through the Tor Project geckodriver, under strace, with a fresh profile per run.
// Tor Browser is configured ONLY via env (no Tor launch: TOR_SKIP_LAUNCH, SOCKS = test observer) and user.js:
//   * network.proxy.socks_port -> the test SOCKS observer (stands in for the Tor network),
//   * browser.security_level.security_slider (4 Standard / 2 Safer / 1 Safest): the documented security-level setting,
//   * download automation prefs (environment automation only, listed in the report).
// The harness sets no other pref, but geckodriver writes its own default prefs into user.js and Marionette applies its
// "recommended" automation prefs at start (remote.prefs.recommended); some of those are security-relevant (for example
// dom.disable_open_during_load, security.fileuri.strict_origin_policy, dom.input_events.security.*). Every pref that differs
// from the Tor Browser default at start is recorded (prefDelta) so the report discloses it. Run under xvfb-run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createWebDriver } from './webdriver.mjs';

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
  'geckodriver/Marionette automation prefs': 'geckodriver default prefs in user.js and Marionette recommended prefs at start (remote.prefs.recommended=true), e.g. dom.disable_open_during_load=false, security.fileuri.strict_origin_policy=false, dom.input_events.security.minNumTicks=0, extensions.autoDisableScopes=0; full list per level in prefsDifferingFromTorBrowserDefaults',
});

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
export async function launchTorBrowser({ install, level, socksPort, runDir, label, mutations = {}, extraAllowedPorts = [] }) {
  const gdPort = await freePort(); const mPort = await freePort(); const wsPort = await freePort(); const ctlPort = await freePort();
  const work = fs.mkdtempSync(path.join(runDir, `${label}-`));
  const profile = path.join(work, 'profile'); const downloadDir = path.join(work, 'downloads'); fs.mkdirSync(downloadDir);
  fs.cpSync(install.prof, profile, { recursive: true });
  let userJs = prefLine('network.proxy.socks_port', socksPort);
  if (level) userJs += prefLine('browser.security_level.security_slider', LEVELS[level]);
  for (const [k, v] of Object.entries(AUTOMATION_PREFS(downloadDir))) if (/^(browser\.download|browser\.helperApps)/.test(k)) userJs += prefLine(k, v);
  for (const [k, v] of Object.entries(mutations)) userJs += prefLine(k, v);
  fs.appendFileSync(path.join(profile, 'user.js'), userJs);
  const stracePath = path.join(work, 'strace.txt'); const gdLog = path.join(work, 'geckodriver.log');
  const env = { ...process.env, TOR_PROVIDER: 'none', TOR_SKIP_LAUNCH: '1', TOR_SOCKS_HOST: '127.0.0.1', TOR_SOCKS_PORT: String(socksPort) };
  // -s 0: no payload bytes; -v: do not abbreviate sendmmsg arrays (their msg_name holds the UDP destination).
  const proc = spawn('strace', ['-f', '-qq', '-v', '-s', '0', '-e', 'trace=connect,sendto,sendmsg,sendmmsg', '-o', stracePath, install.geckodriver,
    '--port', String(gdPort), '--marionette-port', String(mPort), '--websocket-port', String(wsPort), '--binary', install.bin],
  { stdio: ['ignore', 'pipe', 'pipe'], env });
  const logFd = fs.openSync(gdLog, 'a'); proc.stdout.on('data', (d) => fs.writeSync(logFd, d)); proc.stderr.on('data', (d) => fs.writeSync(logFd, d));
  const wd = createWebDriver(`http://127.0.0.1:${gdPort}`);
  const ports = { geckodriver: gdPort, marionette: mPort, websocket: wsPort, torControlDummy: ctlPort, socks: socksPort };
  let closed = false;
  const close = async () => {
    if (closed) return; closed = true;
    await wd.deleteSession();
    proc.kill('SIGTERM'); await new Promise((r) => { const t = setTimeout(() => { proc.kill('SIGKILL'); r(); }, 5000); proc.once('exit', () => { clearTimeout(t); r(); }); });
    fs.closeSync(logFd);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* temp profile cleanup is best effort */ }
  };
  try {
    for (let i = 0; i < 50; i++) { try { await wd.status(); break; } catch { if (i === 49) throw new Error('geckodriver did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    const start = () => wd.newSession({ alwaysMatch: { browserName: 'firefox', acceptInsecureCerts: false, 'moz:firefoxOptions': {
      binary: install.bin, args: ['-profile', profile, '-remote-allow-system-access'],
      env: { TOR_SKIP_LAUNCH: '1', TOR_SOCKS_HOST: '127.0.0.1', TOR_SOCKS_PORT: String(socksPort), TOR_CONTROL_PORT: String(ctlPort) } } } });
    await start();
    // Tor Browser applies a level that differs from the profile's startup values only after a restart: the first start
    // writes the controlled prefs, marks the session custom and asks for a restart (SecurityLevel.sys.mjs requireRestart).
    // Restart once with the same profile, as a user would, so the tested session starts clean (security_custom=false).
    let restartedToApplyLevel = false;
    if (level && (await readPrefs(wd, ['browser.security_level.security_custom']))['browser.security_level.security_custom'] === true) {
      await wd.deleteSession(); // graceful quit: prefs.js is written before geckodriver answers
      await start(); restartedToApplyLevel = true;
    }
    const version = await readVersion(wd);
    const prefs = await readPrefs(wd);
    const prefDelta = await readPrefDelta(wd, path.join(profile, 'user.js'));
    await wd.setContext('content');
    return { wd, prefs, prefDelta, restartedToApplyLevel, version, stracePath, work, ports, downloadDir, allowedPorts: new Set([gdPort, mPort, wsPort, ctlPort, socksPort, ...extraAllowedPorts]), close };
  } catch (e) { await close(); throw e; }
}

/**
 * Disclosure of automation side effects: the user.js geckodriver + the harness wrote (names only; the pristine Tor Browser
 * profile.default has no user.js or prefs.js) and every pref that has a user value at start, with its Tor Browser default.
 */
async function readPrefDelta(wd, userJsPath) {
  const userJs = fs.existsSync(userJsPath) ? [...fs.readFileSync(userJsPath, 'utf8').matchAll(/user_pref\("([^"]+)"/g)].map((m) => m[1]).sort() : null;
  await wd.setContext('chrome');
  try {
    const runtimeUserValued = await wd.execute(`const P=Services.prefs; const D=P.getDefaultBranch('');
      const g=(b,n)=>{try{const t=b.getPrefType(n);return t==b.PREF_INT?b.getIntPref(n):t==b.PREF_BOOL?b.getBoolPref(n):t==b.PREF_STRING?b.getStringPref(n).slice(0,120):null}catch(e){return null}};
      return P.getChildList('').filter(n=>P.prefHasUserValue(n)).sort().map(n=>({name:n,value:g(P,n),torBrowserDefault:g(D,n)}))`);
    return { note: 'user.js = harness prefs + geckodriver defaults; runtimeUserValued also includes Marionette recommended prefs and Tor Browser first-run bookkeeping', userJsPrefNames: userJs, runtimeUserValued };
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
