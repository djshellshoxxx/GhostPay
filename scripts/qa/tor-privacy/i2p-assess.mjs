#!/usr/bin/env node
// GhostPay I2P COMPATIBILITY assessment (bounded, Milestone F). Scope: GhostPay is a static client-side app; a user reaches it at
// http://<52 base32>.b32.i2p through THEIR OWN I2P router's HTTP proxy (127.0.0.1:4444). This script runs NO I2P router, uses NO
// external service and adds NO app route: a TEST-ONLY local HTTP proxy observer stands in for the router proxy and serves the
// static artifact for one synthetic b32.i2p host; every other destination is refused and recorded.
// It drives plain Firefox ESR (NOT Tor Browser, NOT an I2P browser profile) through geckodriver under strace and records, with
// evidence, secure-context status, WebCrypto availability, which app flows work or fail, what the app tells the user, any
// off-origin request and any direct/DNS connection. It never sets dom.securecontext.allowlist for the qualification run; ONE
// clearly labelled control run (--control) sets it to show what would change and is excluded from every total.
// Usage: xvfb-run -a node scripts/qa/tor-privacy/i2p-assess.mjs [--out DIR] [--control] [--artifact DIR]
//   env: TORQA_FIREFOX_BIN, TORQA_GECKODRIVER, TORQA_ARTIFACT, (optional) TORQA_I2P_OUT
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createWebDriver } from './lib/webdriver.mjs';
import { startStaticServer } from './lib/static-server.mjs';
import { parseStrace, classifyDestinations } from './lib/strace-parser.mjs';
import { startHttpProxyObserver } from './lib/http-proxy-observer.mjs';
import { readUserValuedPrefs } from './lib/tor-browser.mjs';
import { classifyPrefDiff, summarisePrefDiff } from './lib/pref-diff.mjs';

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const base32 = (buf) => { let bits = 0; let v = 0; let out = ''; for (const b of buf) { v = (v << 8) | b; bits += 8; while (bits >= 5) { out += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } } if (bits > 0) out += B32[(v << (5 - bits)) & 31]; return out; };

/** A syntactically valid `<52 base32>.b32.i2p` name: base32 (RFC 4648, lowercase, no padding) of a synthetic 32-byte hash. No destination exists. */
export function syntheticB32I2pHost(seed = 'ghostpay-i2p-qa-synthetic-v1') {
  return `${base32(createHash('sha256').update(seed).digest())}.b32.i2p`;
}
/** 32 bytes encode to 52 chars whose last char carries only one significant bit (so it is 'a' or 'q'). */
export const isValidB32I2pHost = (h) => /^[a-z2-7]{51}[aq]\.b32\.i2p$/.test(String(h));

/** Firefox background traffic recognised by destination (plain Firefox has no first-party isolation); everything else fails closed. */
export const FIREFOX_INTERNAL_HOSTS = /(^|\.)(mozilla(-backup)?\.(com|org|net)|mozaws\.net|mozgcp\.net|firefox\.com|googleapis\.com|google\.com|gstatic\.com|digicert\.com|cloudflare-dns\.com|mozilla-ohttp\.fastly-edge\.com)$/;

/** 'app' = the synthetic eepsite host (any port), 'browser-internal' = known Firefox background host, else 'other' (fails closed). */
export function classifyProxyRecord(rec, host, extraAppHosts = []) {
  if (rec.host === host || extraAppHosts.includes(rec.host)) return 'app';
  if (FIREFOX_INTERNAL_HOSTS.test(rec.host ?? '')) return 'browser-internal';
  return 'other';
}
/** Summary of proxy records: counts by class, app records that are not http://host:80 (for example an https-first probe), and unknown destinations. */
export function summariseProxy(records, host, extraAppHosts = []) {
  const counts = { app: 0, 'browser-internal': 0, other: 0 }; const appNotOrigin80 = []; const other = []; const internal = new Set();
  for (const r of records) {
    const c = classifyProxyRecord(r, host, extraAppHosts); counts[c]++;
    const label = `${r.method} ${r.scheme ? `${r.scheme}://` : ''}${r.host}:${r.port} [${r.decision}]`;
    if (c === 'app' && !(r.method !== 'CONNECT' && r.scheme === 'http' && r.port === 80)) appNotOrigin80.push(label);
    if (c === 'other') other.push(label);
    if (c === 'browser-internal') internal.add(`${r.host}:${r.port} [${r.decision}]`);
  }
  return { counts, appRecordsNotHttpOrigin80: appNotOrigin80, otherDestinations: other, browserInternalDestinations: [...internal].sort() };
}
/** What the browser facts say about the origin, independent of the app. */
export function interpretSecureContext(f) {
  if (!f || typeof f.isSecureContext !== 'boolean') return { secure: null, note: 'isSecureContext not reported' };
  return { secure: f.isSecureContext, subtleExposed: !!f.subtleType && f.subtleType !== 'undefined', clipboardExposed: f.clipboardType !== 'undefined', mediaDevicesExposed: f.mediaDevicesType !== 'undefined',
    consistent: f.isSecureContext === (f.subtleType !== 'undefined') };
}


// ------------------------------------------------------------------------------- DNS attribution from strace payloads
// The shared strace parser records DESTINATIONS only. To attribute a DNS lookup to a NAME (is the .b32.i2p host resolved locally?)
// the launcher traces with -s 512, extracts ONLY well-formed DNS query packets (name + type) from sendto/sendmsg/sendmmsg payloads,
// then rewrites the strace file with every payload string emptied, so no other payload byte is ever kept in the run directory.
const DNS_TYPES = { 1: 'A', 5: 'CNAME', 28: 'AAAA', 65: 'HTTPS', 64: 'SVCB', 255: 'ANY' };
/** Decodes a strace string literal body (escapes: \ooo, \xHH, \n \t \r \v \f \\ \") to bytes. */
export function decodeStraceString(body) {
  const out = []; let i = 0; const SIMPLE = { n: 10, t: 9, r: 13, v: 11, f: 12, a: 7, b: 8, '\\': 92, '"': 34 };
  while (i < body.length) {
    const c = body[i];
    if (c !== '\\') { out.push(body.charCodeAt(i) & 0xff); i++; continue; }
    const m = /^\\x([0-9a-fA-F]{2})/.exec(body.slice(i, i + 4)); if (m) { out.push(parseInt(m[1], 16)); i += 4; continue; }
    const o = /^\\([0-7]{1,3})/.exec(body.slice(i, i + 4)); if (o) { out.push(parseInt(o[1], 8) & 0xff); i += 1 + o[1].length; continue; }
    const n = body[i + 1]; if (n in SIMPLE) { out.push(SIMPLE[n]); i += 2; continue; }
    out.push(92); i++;
  }
  return Uint8Array.from(out);
}
/** If bytes are a standard DNS query (QR=0, opcode 0, one question) returns {name, qtype}, else null. */
export function parseDnsQuery(b) {
  if (b.length < 17) return null;
  const flags = (b[2] << 8) | b[3]; const qd = (b[4] << 8) | b[5];
  if ((flags & 0xf800) !== 0 || qd !== 1 || b[6] || b[7] || b[8] || b[9]) return null;
  const labels = []; let i = 12;
  for (;;) {
    const l = b[i]; if (l === undefined || l > 63) return null; if (l === 0) { i++; break; }
    const t = b.subarray(i + 1, i + 1 + l); if (t.length !== l || !t.every((x) => x >= 0x21 && x < 0x7f)) return null;
    labels.push(String.fromCharCode(...t)); i += 1 + l;
  }
  if (!labels.length || b.length < i + 4) return null;
  const qtype = (b[i] << 8) | b[i + 1];
  return { name: labels.join('.').toLowerCase(), qtype: DNS_TYPES[qtype] ?? String(qtype) };
}
const SEND_LINE = /\b(sendto|sendmsg|sendmmsg|send)\(/;
/** All DNS queries found in sendto/sendmsg/sendmmsg payload strings of a strace text (deduplicated by name+type with a count). */
export function extractDnsQueries(text) {
  const seen = new Map();
  for (const line of String(text).split('\n')) {
    if (!SEND_LINE.test(line)) continue;
    for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      if (line.slice(Math.max(0, m.index - 9), m.index) === 'sun_path=') continue;
      const q = parseDnsQuery(decodeStraceString(m[1])); if (!q) continue;
      const k = `${q.name}|${q.qtype}`; seen.set(k, { ...q, count: (seen.get(k)?.count ?? 0) + 1 });
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.qtype.localeCompare(b.qtype));
}
/** Empties every payload string of send-family lines (AF_UNIX sun_path is kept); destinations stay parseable. */
export function redactStracePayloads(text) {
  return String(text).split('\n').map((line) => (SEND_LINE.test(line) ? line.replace(/"((?:[^"\\]|\\.)*)"(\.\.\.)?/g, (all, _b, _e, off) => (line.slice(Math.max(0, off - 9), off) === 'sun_path=' ? all : '""')) : line)).join('\n');
}

// ------------------------------------------------------------------------------------------------------ browser plumbing
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256File = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
/** Test plumbing only: route http AND ssl (CONNECT) through the observer like an I2P browser profile does, nothing else; quiet background services. */
export const proxyPlumbingPrefs = (proxyPort) => ({
  'network.proxy.type': 1, 'network.proxy.http': '127.0.0.1', 'network.proxy.http_port': proxyPort, 'network.proxy.ssl': '127.0.0.1', 'network.proxy.ssl_port': proxyPort,
  'network.proxy.socks': '', 'network.proxy.socks_port': 0, 'network.proxy.no_proxies_on': '', 'network.proxy.failover_direct': false,
  'app.update.auto': false, 'app.update.enabled': false, 'app.update.service.enabled': false, 'datareporting.policy.dataSubmissionEnabled': false,
  'datareporting.healthreport.uploadEnabled': false, 'toolkit.telemetry.enabled': false, 'toolkit.telemetry.unified': false, 'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore', 'startup.homepage_welcome_url': '', 'browser.aboutwelcome.enabled': false, 'browser.startup.page': 0,
  'remote.prefs.recommended': false, 'dom.file.createInChild': true,
});
const WATCH_PREFS = ['dom.securecontext.allowlist', 'dom.securecontext.allowlist_onions', 'dom.securecontext.allow_http_localhost', 'dom.security.https_only_mode', 'dom.security.https_first', 'dom.security.https_first_pbm',
  'network.proxy.type', 'network.proxy.http', 'network.proxy.http_port', 'network.proxy.ssl', 'network.proxy.ssl_port', 'network.proxy.socks', 'network.proxy.failover_direct', 'network.proxy.no_proxies_on',
  'network.proxy.allow_hijacking_localhost', 'network.dns.disabled', 'network.trr.mode', 'privacy.resistFingerprinting', 'javascript.enabled', 'security.fileuri.strict_origin_policy', 'dom.disable_open_during_load'];

async function launch({ install, proxyPort, runDir, label, mutations = {} }) {
  const gdPort = await freePort(); const mPort = await freePort(); const wsPort = await freePort();
  const work = fs.mkdtempSync(path.join(runDir, `${label}-`)); const profile = path.join(work, 'profile'); const downloadDir = path.join(work, 'downloads');
  fs.mkdirSync(profile); fs.mkdirSync(downloadDir);
  const prefs = { ...proxyPlumbingPrefs(proxyPort), 'browser.download.folderList': 2, 'browser.download.dir': downloadDir, 'browser.download.useDownloadDir': true,
    'browser.download.always_ask_before_handling_new_types': false, 'browser.helperApps.neverAsk.saveToDisk': 'application/json,application/octet-stream,text/plain', ...mutations };
  const stracePath = path.join(work, 'strace.txt'); const gdLog = path.join(work, 'geckodriver.log');
  const proc = spawn('strace', ['-f', '-qq', '-v', '-s', '512', '-e', 'trace=connect,sendto,sendmsg,sendmmsg', '-o', stracePath, install.geckodriver,
    '--port', String(gdPort), '--marionette-port', String(mPort), '--websocket-port', String(wsPort), '--binary', install.bin], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  // strace detaches from its tracees on SIGTERM, so signalling strace alone left geckodriver running as an orphan (ppid 1):
  // strace and geckodriver share this new process group, which close() signals as a whole.
  const killGroup = (sig) => { try { process.kill(-proc.pid, sig); } catch { try { proc.kill(sig); } catch { /* gone */ } } };
  const logFd = fs.openSync(gdLog, 'a'); proc.stdout.on('data', (d) => fs.writeSync(logFd, d)); proc.stderr.on('data', (d) => fs.writeSync(logFd, d));
  const gdBase = `http://127.0.0.1:${gdPort}`; const wd = createWebDriver(gdBase); let closed = false; let dnsQueries = [];
  const close = async () => {
    if (closed) return; closed = true; await wd.deleteSession();
    const exited = proc.exitCode !== null || proc.signalCode !== null;
    killGroup('SIGTERM'); if (!exited) await new Promise((r) => { const t = setTimeout(() => { killGroup('SIGKILL'); r(); }, 5000); proc.once('exit', () => { clearTimeout(t); r(); }); });
    fs.closeSync(logFd); try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
    if (fs.existsSync(stracePath)) { const raw = fs.readFileSync(stracePath, 'utf8'); dnsQueries = extractDnsQueries(raw); fs.writeFileSync(stracePath, redactStracePayloads(raw)); }
  };
  try {
    for (let i = 0; i < 50; i++) { try { await wd.status(); break; } catch { if (i === 49) throw new Error('geckodriver did not start'); await sleep(200); } }
    await wd.newSession({ alwaysMatch: { browserName: 'firefox', acceptInsecureCerts: false, 'moz:firefoxOptions': { binary: install.bin, args: ['-profile', profile, '-remote-allow-system-access'], prefs } } });
    await wd.setContext('chrome');
    const info = await wd.execute(`const P=Services.prefs, D=P.getDefaultBranch('');
      const g=(b,n)=>{try{const t=b.getPrefType(n);return t==b.PREF_INT?b.getIntPref(n):t==b.PREF_BOOL?b.getBoolPref(n):t==b.PREF_STRING?b.getStringPref(n):null}catch(e){return 'ERR'}};
      return {version:{name:Services.appinfo.name,version:Services.appinfo.version,buildID:Services.appinfo.appBuildID}, prefs:arguments[0].map(n=>({name:n,value:g(P,n),default:g(D,n),userSet:P.prefHasUserValue(n)}))}`, [WATCH_PREFS]);
    await wd.setContext('content');
    const prefDiff = summarisePrefDiff(classifyPrefDiff(await readUserValuedPrefs(wd), { kind: 'firefox-esr', automationNames: new Set(Object.keys(prefs).filter((k) => !(k in mutations))) }));
    return { wd, gdBase, work, downloadDir, stracePath, version: info.version, prefs: info.prefs, prefDiff, allowedPorts: new Set([gdPort, mPort, wsPort, proxyPort]), get dnsQueries() { return dnsQueries; }, dnsQueriesNow: () => (fs.existsSync(stracePath) ? extractDnsQueries(fs.readFileSync(stracePath, 'utf8')) : dnsQueries), close };
  } catch (e) { await close(); throw e; }
}

function straceSummary(tb, label) {
  const text = fs.existsSync(tb.stracePath) ? fs.readFileSync(tb.stracePath, 'utf8') : '';
  const dests = parseStrace(text); const { findings, allowed } = classifyDestinations(dests, tb.allowedPorts);
  return { session: label, destinationsSeen: dests.length, loopbackAllowed: allowed, findings, dnsQueries: tb.dnsQueries };
}
const baseKey = (f) => `${f.kind}|${f.port}|${/^\d+\.\d+\./.test(f.ip) ? f.ip.split('.').slice(0, 2).join('.') : f.ip}`;

// ------------------------------------------------------------------------------------------------ status rules (pure, unit-tested)
/** One rule for "the browser context lacks a capability the app needs": when the APP ITSELF refuses a feature with its own message
 *  (no Web Crypto / no Web Locks, i.e. a non-secure context), the case is FAIL with class 'compatibility' and that message as evidence.
 *  BLOCKED is kept only when the harness could not exercise the case (driver error, no app message, secure context). */
export const APP_CAPABILITY_REFUSALS = Object.freeze([
  { id: 'no-web-crypto', re: /This browser has no Web Crypto support\./i },
  { id: 'no-web-locks', re: /This browser cannot lock the wallet attempt journal against other tabs/i },
]);
export function findAppCapabilityRefusal(c) {
  const msgs = [c?.evidence?.visibleMessages, c?.evidence?.alerts, c?.evidence?.alertsVisible, c?.evidence?.appMessages, ...(c?.evidence?.views ?? []).map((v) => v.alerts)].flat().filter((m) => typeof m === 'string');
  for (const m of msgs) for (const r of APP_CAPABILITY_REFUSALS) if (r.re.test(m)) return { refusal: r.id, message: m };
  return null;
}
/** Network/privacy violation evidence a shared case can carry. A FAIL that carries any is never relabelled 'compatibility'. */
const violationsOf = (c) => [c?.evidence?.appSocksViolations, c?.evidence?.appSocksNonOrigin, c?.evidence?.appSocksViolationsAfterPaste, c?.evidence?.otherAppViolations].flat().filter(Boolean);
const isCapabilityRefusal = (m) => APP_CAPABILITY_REFUSALS.some((r) => r.re.test(String(m)));
/** A FAIL is relabelled only when its SOLE cause is app alerts that are all capability refusals (I2P-NAV "views showed alerts"):
 *  any other FAIL (off-origin traffic, requests after lock, wrong identity, ...) keeps its own reason and class even if a refusal
 *  message is visible somewhere on the page, so a privacy or functional FAIL is never reported as a compatibility gap. */
function failIsOnlyRefusalAlerts(c) {
  if (violationsOf(c).length || !/^views showed alerts/.test(c.reason ?? '')) return false;
  const alerts = (c.evidence?.views ?? []).flatMap((v) => v.alerts ?? []);
  return alerts.length > 0 && alerts.every(isCapabilityRefusal);
}
/** RESTORE/OFFLINE blocked only for want of a backup file: settled by the I2P-BACKUP outcome, never by messages on their own page. */
const waitsForBackup = (c) => c.status === 'BLOCKED' && ['I2P-RESTORE', 'I2P-OFFLINE'].includes(c.id) && /no backup file/i.test(c.reason ?? '');
export function applyCapabilityRule(cases, { isSecureContext }) {
  if (isSecureContext !== false) return cases;
  const direct = (c) => {
    if (c.class === 'compatibility' || waitsForBackup(c)) return c;
    if (!(c.status === 'BLOCKED' || (c.status === 'FAIL' && failIsOnlyRefusalAlerts(c)))) return c;
    const hit = findAppCapabilityRefusal(c); if (!hit) return c;
    return { ...c, status: 'FAIL', class: 'compatibility', reason: `the app itself refuses this feature because the non-secure-context browser lacks a required capability (${hit.refusal}): "${trunc(hit.message, 160)}" [was ${c.status}: ${trunc(c.reason ?? '', 80)}]`,
      evidence: { ...c.evidence, appRefusalMessage: hit.message, appRefusal: hit.refusal, statusBeforeCapabilityRule: c.status, reasonBeforeCapabilityRule: c.reason ?? '' } };
  };
  const first = cases.map(direct); const by = Object.fromEntries(first.map((c) => [c.id, c]));
  return first.map((c) => {
    // dependent cases: the harness had nothing to run only because the app refused the prerequisite (BACKUP)
    if (waitsForBackup(c) && by['I2P-BACKUP']?.class === 'compatibility') return { ...c, status: 'FAIL', class: 'compatibility', dependsOn: 'I2P-BACKUP', reason: `cannot run: I2P-BACKUP is refused by the app (${by['I2P-BACKUP'].evidence.appRefusal}: "${trunc(by['I2P-BACKUP'].evidence.appRefusalMessage, 100)}"), so no keystore can exist here [was BLOCKED: ${trunc(c.reason ?? '', 80)}]`, evidence: { ...c.evidence, statusBeforeCapabilityRule: c.status, reasonBeforeCapabilityRule: c.reason ?? '' } };
    return c;
  });
}
/** Replaces Tor Browser case ids that leak into reason text of shared cases (cases.mjs says TB-BACKUP) with the I2P case id. */
export const i2pReasonText = (t) => String(t ?? '').replace(/\bTB-([A-Z0-9-]+)/g, 'I2P-$1');
const DNS_QTYPES = new Set(['A', 'AAAA', 'HTTPS', '1', '28', '65']);
/** I2P-DNS: FAIL if a system DNS query (A/AAAA/HTTPS RR) for the eepsite host (or the host with a resolver search suffix appended)
 *  appears in the qualification strace payloads and is not in the idle baseline. PASS needs positive evidence that the capture worked:
 *  every session traced (connect() seen) and at least one DNS query decoded from the payloads; otherwise BLOCKED, never PASS. */
export function caseDns(qualStrace, idleStrace, host) {
  const key = (d) => `${String(d.name).toLowerCase()}|${String(d.qtype).toUpperCase()}`;
  const forHost = (n) => { const x = String(n).toLowerCase(); return x === host || x.startsWith(`${host}.`); };
  const idle = new Set((idleStrace?.dnsQueries ?? []).map(key));
  const sessions = qualStrace ?? [];
  const seen = sessions.flatMap((s) => (s.dnsQueries ?? []).filter((d) => forHost(d.name) && DNS_QTYPES.has(String(d.qtype).toUpperCase()) && !idle.has(key(d))).map((d) => ({ session: s.session, name: d.name, qtype: d.qtype, count: d.count })));
  const decoded = sessions.reduce((a, s) => a + (s.dnsQueries ?? []).reduce((x, d) => x + (d.count ?? 1), 0), 0);
  const untraced = sessions.filter((s) => !s.destinationsSeen).map((s) => s.session);
  const ev = { queriesForEepsiteHost: seen, idleBaselineHadHostQueries: (idleStrace?.dnsQueries ?? []).some((d) => forHost(d.name)), sessions: sessions.map((s) => s.session), dnsQueriesDecodedInQualification: decoded, sessionsWithoutStraceData: untraced, attribution: 'browser-level (plain Firefox ESR with an HTTP proxy configured; the static app makes no name lookups itself)' };
  if (seen.length) return { id: 'I2P-DNS', status: 'FAIL', class: 'browser-level', evidence: ev, reason: `${seen.reduce((a, d) => a + d.count, 0)} system DNS ${[...new Set(seen.map((d) => d.qtype))].join('/')} query(ies) for the b32 host reached the system resolver during the session though only an HTTP proxy was configured; not in the idle baseline. Attribution: browser-level (plain Firefox ESR), not the app. A router-bound I2P browser must not resolve the name locally; this is a leak risk of the browser profile` };
  if (!sessions.length || untraced.length) return { id: 'I2P-DNS', status: 'BLOCKED', evidence: ev, reason: `no strace data for session(s) ${untraced.join(', ') || '(none recorded)'}: the absence of a DNS query is not evidence` };
  if (!decoded) return { id: 'I2P-DNS', status: 'BLOCKED', evidence: ev, reason: 'no DNS query at all was decoded from the strace payloads, so the capture cannot be shown to work: the absence of a query for the b32 host is not evidence' };
  return { id: 'I2P-DNS', status: 'PASS', evidence: ev, reason: `no system DNS query (A/AAAA/HTTPS) for the b32 host among ${decoded} DNS queries decoded from the strace payloads of ${sessions.length} traced session(s)` };
}

// ------------------------------------------------------------------------------------------------------------ case helpers
const VISIBLE_MSG = `return [...document.querySelectorAll('[role=alert],[role=status],.notice,.error,.warn,.warning,.hint')].map(a=>a.textContent.replace(/\\s+/g,' ').trim()).filter(Boolean).slice(0,12)`;
const RELEVANT_LINE = /crypto|secure context|https|not support|unavailable|unsupported|cannot|can't|failed|refus|denied|blocked|insecure|clipboard|camera|download|error/i;
async function visibleMessages(wd) {
  try {
    const roles = (await wd.execute(VISIBLE_MSG)).map((t) => trunc(t, 260));
    const lines = await wd.execute(`return (document.querySelector('main')||document.body).innerText.split('\\n').map(l=>l.trim()).filter(Boolean)`);
    const rel = lines.filter((l) => RELEVANT_LINE.test(l) && l.length < 400).map((l) => trunc(l, 260));
    return [...new Set([...roles, ...rel])].slice(0, 14);
  } catch { return []; }
}
const withMessages = async (ctx, r) => (r.status === 'PASS' ? r : { ...r, evidence: { ...r.evidence, visibleMessages: await visibleMessages(ctx.wd) } });
const guarded = async (ctx, fn) => { try { return await withMessages(ctx, await fn()); } catch (e) { return { status: 'BLOCKED', evidence: { visibleMessages: await visibleMessages(ctx.wd) }, reason: `expected UI state not reached or driver error: ${String(e.message).slice(0, 300)}` }; } };

const FACTS = `const done=arguments[arguments.length-1]; (async()=>{
  const o={origin:location.origin, protocol:location.protocol, host:location.host, isSecureContext:window.isSecureContext, crossOriginIsolated:window.crossOriginIsolated, userAgent:navigator.userAgent};
  o.cryptoType=typeof crypto; o.subtleType=typeof (crypto&&crypto.subtle); o.randomUUIDType=typeof (crypto&&crypto.randomUUID); o.getRandomValuesType=typeof (crypto&&crypto.getRandomValues);
  try{ o.getRandomValuesWorks=crypto.getRandomValues(new Uint8Array(8)).length===8 }catch(e){ o.getRandomValuesWorks=String(e) }
  try{ if(crypto.subtle){ const d=new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array([97,98,99]))); o.subtleDigestAbc=[...d].map(b=>b.toString(16).padStart(2,'0')).join('') } else o.subtleDigestAbc=null }catch(e){ o.subtleDigestAbc='error: '+String(e) }
  o.clipboardType=typeof navigator.clipboard; o.clipboardWriteTextType=typeof (navigator.clipboard&&navigator.clipboard.writeText);
  o.mediaDevicesType=typeof navigator.mediaDevices; o.serviceWorkerInNavigator=('serviceWorker' in navigator); o.cachesType=typeof window.caches;
  o.locksType=typeof navigator.locks; o.webAssemblyType=typeof WebAssembly; o.workerType=typeof Worker; o.indexedDBType=typeof indexedDB; o.notificationType=typeof Notification;
  try{ localStorage.setItem('__i2pqa','1'); o.localStorageRoundTrip=localStorage.getItem('__i2pqa')==='1'; localStorage.removeItem('__i2pqa') }catch(e){ o.localStorageRoundTrip=String(e) }
  try{ o.indexedDBOpen=await new Promise((res)=>{const r=indexedDB.open('__i2pqa'); r.onsuccess=()=>{r.result.close(); indexedDB.deleteDatabase('__i2pqa'); res('ok')}; r.onerror=()=>res('error: '+(r.error&&r.error.name)); r.onblocked=()=>res('blocked')}) }catch(e){ o.indexedDBOpen=String(e) }
  done(o)})().catch(e=>done({error:String(e)}))`;

/** Browser facts + the app's own Browser-checks panel (what the user is told). */
async function caseSecureContext(ctx, expectSecure) {
  await ctx.wd.url(`${ctx.base}/`); await ctx.P.waitFor(`document.querySelector('nav button')`, { timeoutMs: 30000, what: 'app nav rendered' });
  const facts = await ctx.wd.executeAsync(FACTS, [], 30000);
  // the app's own diagnostics panel (collapsed <details>): open it and read every row plus its explanation
  await ctx.P.waitFor(`document.querySelector('.browser-checks-list') || document.querySelector('.browser-checks summary')`, { timeoutMs: 20000, what: 'browser checks panel' });
  await ctx.wd.execute(`const d=document.querySelector('.browser-checks details'); if(d&&!d.open) d.querySelector('summary').click(); return true`);
  await ctx.P.waitFor(`document.querySelector('.browser-checks-list li')`, { timeoutMs: 20000, what: 'browser checks rows' });
  await ctx.P.sleep(1500);
  const panel = await ctx.wd.execute(`const sec=document.querySelector('.browser-checks'); return {summary: sec.querySelector('summary').textContent.replace(/\\s+/g,' ').trim(), rows:[...sec.querySelectorAll('li')].map(li=>({label:li.querySelector('span')?.textContent.trim(), result:li.querySelector('strong')?.textContent.trim(), dataResult:li.querySelector('strong')?.getAttribute('data-result'), explanation:li.querySelector('.browser-checks-explain')?.textContent.replace(/\\s+/g,' ').trim()??null})), limits:sec.querySelector('.browser-checks-limits')?.textContent.trim()}`);
  const secRow = panel.rows.find((r) => /secure/i.test(r.label ?? ''));
  const interp = interpretSecureContext(facts);
  const ev = { facts, interpretation: interp, appBrowserChecksPanel: panel };
  ctx.state.facts = facts; ctx.state.isSecureContext = facts.isSecureContext;
  if (facts.error) return { status: 'BLOCKED', evidence: ev, reason: `fact probe failed: ${facts.error}` };
  const agrees = secRow ? (secRow.dataResult === 'pass') === facts.isSecureContext : false;
  const truthful = facts.isSecureContext ? true : /not in a secure context/i.test(secRow?.explanation ?? '');
  ev.appAgreesWithBrowser = agrees; ev.appExplanationNamesTheProblem = truthful;
  if (facts.isSecureContext !== expectSecure) return { status: 'FAIL', evidence: ev, reason: `isSecureContext=${facts.isSecureContext}, expected ${expectSecure} for this run` };
  if (!agrees || !truthful) return { status: 'FAIL', evidence: ev, reason: 'the app panel does not truthfully reflect the browser secure-context state' };
  return { status: 'PASS', evidence: ev, reason: `isSecureContext=${facts.isSecureContext}, crypto.subtle ${facts.subtleType}, clipboard ${facts.clipboardType}, mediaDevices ${facts.mediaDevicesType}; the app's "Secure browser context" row says "${secRow.result}"${secRow.explanation ? ` and explains: ${trunc(secRow.explanation, 200)}` : ''}` };
}

/** Transport options the app exposes (Settings) and any I2P text anywhere in the served pages. */
async function caseTransportUi(ctx) {
  const { P, wd } = ctx; await wd.url(`${ctx.base}/`); await P.waitFor(`document.querySelector('nav button')`, { timeoutMs: 30000 }); await P.nav('Settings'); await P.sleep(800);
  const sel = await wd.execute(`const out=[]; for(const s of document.querySelectorAll('main select')){ const l=[...(s.labels||[])].map(x=>x.textContent.replace(/\\s+/g,' ').trim()).join(' '); if(/transport/i.test(l)||[...s.options].some(o=>/tor|proxy|direct/i.test(o.textContent))) out.push({label:l, options:[...s.options].map(o=>({value:o.value,text:o.textContent.trim()}))}) } return out`);
  const text = await P.text(); const i2pInSettings = /i2p/i.test(text);
  const pages = {};
  for (const p of ['/privacy.html', '/help.html']) { await wd.url(`${ctx.base}${p}`); await P.waitFor(`document.body && document.body.innerText.length>20`, { timeoutMs: 20000 }); pages[p] = { mentionsI2p: /i2p/i.test(await wd.execute('return document.body.innerText')), mentionsTor: /\btor\b|onion/i.test(await wd.execute('return document.body.innerText')) }; }
  const ev = { transportSelects: sel, i2pMentionedInSettingsView: i2pInSettings, pages };
  const opts = sel.flatMap((s) => s.options.map((o) => o.value));
  return { status: 'PASS', evidence: ev, reason: `Settings offers scan transports [${opts.join(', ')}]; no I2P option exists in the app UI; I2P mentioned in Settings text: ${i2pInSettings}` };
}

/** Hostnames in the browser's own DNS cache (nsIDashboard, the data behind about:networking#dns), read in chrome context. A b32.i2p name here would mean local resolution. */
export async function readDnsCache(wd) {
  await wd.setContext('chrome');
  try {
    return await wd.executeAsync(`const done=arguments[arguments.length-1]; try{ const d=Cc["@mozilla.org/network/dashboard;1"].getService(Ci.nsIDashboard);
      const cb=(r)=>done({entries:(r.entries||[]).map(e=>({hostname:e.hostname,family:e.family,trr:!!e.trr}))});
      d.requestDNSInfo(cb); }catch(e){ done({error:String(e)}) }`, [], 15000);
  } catch (e) { return { error: String(e.message).slice(0, 200) }; } finally { await wd.setContext('content'); }
}

/** After the invoice flow: what the page told the user about the "Copy link" button (needs navigator.clipboard, a secure-context API). */
async function caseCopyFeedback(ctx) {
  const { P, wd } = ctx;
  const facts = await wd.execute(`return {clipboard: typeof navigator.clipboard, writeText: typeof (navigator.clipboard&&navigator.clipboard.writeText)}`);
  // the earlier export steps leave the form; create a fresh synthetic invoice (same fields as the invoice case) so the link box and Copy button exist
  await P.nav('Create invoice');
  if (!(await P.run(`return !!ctl('Link',true) && !!btn('Copy link',true)`))) {
    await P.select('Chain', 'Base Sepolia'); await P.fill('Token amount', '0.5'); await P.fill('Item 1 description', 'I2P synthetic service'); await P.fill('Item 1 unit price', '50.00');
    await P.click('Create invoice link'); await P.waitFor(`ctl('Link',true) && btn('Copy link',true)`, { what: 'invoice link box and Copy link button' });
  }
  await P.click('Copy link'); await P.sleep(1200);
  const lines = await wd.execute(`return (document.querySelector('main')||document.body).innerText.split('\\n').map(l=>l.trim()).filter(l=>/cop|clipboard|secure|select/i.test(l)).slice(0,10)`);
  const copied = lines.some((l) => /^copied/i.test(l)); const refusal = lines.filter((l) => /clipboard|secure|could not|cannot|select/i.test(l));
  const ev = { facts, copyRelatedLines: lines.map((l) => trunc(l, 240)), claimsCopied: copied };
  if (facts.clipboard === 'undefined' && copied) return { status: 'FAIL', evidence: ev, reason: 'the page claims the link was copied although navigator.clipboard does not exist' };
  if (facts.clipboard === 'undefined') return { status: 'PASS', evidence: ev, reason: `navigator.clipboard is ${facts.clipboard}; the page does not claim success${refusal.length ? ` and shows: "${trunc(refusal[0], 160)}"` : ' (no copy message line found)'}` };
  return copied ? { status: 'PASS', evidence: ev, reason: 'clipboard available and the page confirmed the copy' } : { status: 'BLOCKED', evidence: ev, reason: 'clipboard available but no confirmation line found' };
}

// ------------------------------------------------------------------------------------------------------------------ flow
import * as C from './lib/cases.mjs';
import { createPageDriver } from './lib/page-driver.mjs';
import { redact, trunc } from './lib/util.mjs';

/** The synthetic https RPC host the RPC-CONSENT case types into Settings; the observer refuses it (no server behind it). */
const RPC_PROBE_HOST = 'rpc.torqa-synthetic.example';
const IDS = ['SECURE-CONTEXT', 'LOAD', 'ASSETS', 'NAV', 'INVOICE', 'COPY-FEEDBACK', 'QR', 'QR-DECODE', 'QR-IMAGE', 'IMPORT', 'BACKUP', 'RESTORE', 'RESTORE-EXTERNAL', 'OFFLINE', 'WALLET', 'UNSUPPORTED', 'LOCK', 'RPC-CONSENT', 'TRANSPORT-UI', 'IDLE'];

/** One complete session set (main + restore profile). mutations: prefs for the labelled CONTROL run only. */
async function runFlow({ install, artifact, host, runDir, log, mutations = {}, tag, expectSecure, externalBackup = null, externalBackupWhy = null }) {
  const t0 = Date.now(); const st = await startStaticServer({ root: artifact });
  const allow = { [`${host}:80`]: { host: '127.0.0.1', port: st.port } };
  const px = await startHttpProxyObserver({ allow });
  const sessions = []; const cases = []; const dnsCaches = {};
  const add = (id, r) => { cases.push({ id: `I2P-${id}`, ...r }); log(`  [${tag}] I2P-${id}: ${r.status}${r.reason ? ` - ${r.reason.slice(0, 140)}` : ''}`); };
  const cls = { unkeyed: true, appHosts: [host, RPC_PROBE_HOST], internalHostPattern: FIREFOX_INTERNAL_HOSTS };
  try {
    const tb = await launch({ install, proxyPort: px.port, runDir, label: `${tag}-main`, mutations }); sessions.push({ label: 'main', tb });
    const ctx = { kind: 'firefox-esr', level: 'Firefox ESR (no levels)', origin: 'b32-i2p', artifactProfile: 'lean', onion: host, appPort: 80, base: `http://${host}`, hostHeader: host, appKeys: [host], cls, tb, wd: tb.wd, P: createPageDriver(tb.wd), so: px, st, allow, state: {}, runDir };
    await tb.wd.setContext('content');
    add('SECURE-CONTEXT', await guarded(ctx, () => caseSecureContext(ctx, expectSecure)));
    add('LOAD', await guarded(ctx, () => C.caseLoad(ctx)));
    add('ASSETS', await guarded(ctx, () => C.caseAssets(ctx)));
    add('NAV', await guarded(ctx, () => C.caseNav(ctx)));
    const ir = await guarded(ctx, () => C.caseInvoiceAndQr(ctx));
    if (ir.status) { add('INVOICE', ir); add('QR', { ...ir, status: 'BLOCKED', reason: `invoice flow did not complete: ${ir.reason}` }); } else { add('INVOICE', await withMessages(ctx, ir.invoice)); add('QR', await withMessages(ctx, ir.qr)); }
    add('COPY-FEEDBACK', await guarded(ctx, () => caseCopyFeedback(ctx)));
    add('QR-DECODE', await guarded(ctx, () => C.caseQrDecode(ctx)));
    add('QR-IMAGE', await guarded(ctx, () => C.caseQrImage(ctx)));
    add('IMPORT', await guarded(ctx, () => C.caseImport(ctx)));
    add('BACKUP', await guarded(ctx, () => C.caseBackup(ctx)));
    if (!ctx.state.backupPath) add('RESTORE', { status: 'BLOCKED', evidence: {}, reason: 'no backup file was produced (see I2P-BACKUP)' });
    else {
      let tb2;
      try {
        tb2 = await launch({ install, proxyPort: px.port, runDir, label: `${tag}-restore`, mutations }); sessions.push({ label: 'restore', tb: tb2 });
        const ctx2 = { ...ctx, tb: tb2, wd: tb2.wd, P: createPageDriver(tb2.wd), state: {} };
        add('RESTORE', await guarded(ctx2, () => C.caseRestore(ctx2, ctx.state.backupPath, ctx.state.backupMeta)));
        dnsCaches.restore = await readDnsCache(tb2.wd);
      } catch (e) { add('RESTORE', { status: 'BLOCKED', evidence: {}, reason: `second profile could not start: ${String(e.message).slice(0, 200)}` }); } finally { await tb2?.close(); }
    }
    // RESTORE-EXTERNAL: a keystore exported elsewhere (the labelled control session's secure-context backup) restored in THIS session's profile type
    if (!externalBackup) add('RESTORE-EXTERNAL', { status: 'NOT RUN', evidence: {}, reason: externalBackupWhy ?? 'no keystore from another session was supplied' });
    else {
      let tb3;
      try {
        tb3 = await launch({ install, proxyPort: px.port, runDir, label: `${tag}-restore-external`, mutations }); sessions.push({ label: 'restore-external', tb: tb3 });
        const ctx3 = { ...ctx, tb: tb3, wd: tb3.wd, P: createPageDriver(tb3.wd), state: {} };
        add('RESTORE-EXTERNAL', await guarded(ctx3, () => C.caseRestore(ctx3, externalBackup.path, externalBackup.meta)));
        dnsCaches['restore-external'] = await readDnsCache(tb3.wd);
      } catch (e) { add('RESTORE-EXTERNAL', { status: 'BLOCKED', evidence: {}, reason: `session could not start: ${String(e.message).slice(0, 200)}` }); } finally { await tb3?.close(); }
    }
    add('OFFLINE', await guarded(ctx, () => C.caseOffline(ctx)));
    add('WALLET', await guarded(ctx, () => C.caseWallet(ctx)));
    add('UNSUPPORTED', await guarded(ctx, () => C.caseUnsupported(ctx)));
    add('LOCK', await guarded(ctx, () => C.caseLock(ctx)));
    add('RPC-CONSENT', await guarded(ctx, () => C.caseRpcConsent(ctx)));
    add('TRANSPORT-UI', await guarded(ctx, () => caseTransportUi(ctx)));
    add('IDLE', { status: 'NOT RUN', evidence: {}, reason: 'the 60 s idle-lock case is not I2P-specific (no origin or secure-context dependence) and was not repeated here; see the Tor Browser runs' });
    dnsCaches.main = await readDnsCache(tb.wd);
    const versionInfo = tb.version; const prefsMain = tb.prefs; const prefDiffs = sessions.map((s) => ({ session: s.label, ...s.tb.prefDiff }));
    await tb.close();
    const strace = sessions.map((s) => straceSummary(s.tb, s.label));
    const proxyRecords = px.records.map((r) => ({ ...r, class: classifyProxyRecord(r, host, [RPC_PROBE_HOST]) }));
    // a FAIL whose only violations are refused CONNECT <host>:443 (Firefox loading same-origin images/favicon over https once the allowlist
    // pref marks the http origin secure; reproduced with a script-free page) is annotated (status is NOT changed)
    for (const c of cases) {
      const v = [c.evidence?.appSocksViolations, c.evidence?.appSocksNonOrigin, c.evidence?.appSocksViolationsAfterPaste, c.evidence?.otherAppViolations].flat().filter(Boolean);
      if (c.status === 'FAIL' && v.length && v.every((x) => x === `${host}:443[refused]`)) { c.evidence.onlyViolationsAreRefusedHttpsProbesToTheSameHost = true; c.reason += ' [every violation is a refused CONNECT to the app host itself on port 443, not a request to another host: with the allowlist pref Firefox loads the page\'s same-origin image/favicon requests over https (also seen with a script-free page)]'; }
    }
    const dnsHostsWithB32 = Object.entries(dnsCaches).flatMap(([k, d]) => (d.entries ?? []).filter((e) => /\.i2p$/i.test(e.hostname)).map((e) => `${k}:${e.hostname}`));
    const ruled = applyCapabilityRule(cases.map((c) => ({ ...c, reason: i2pReasonText(c.reason) })), { isSecureContext: ctx.state.isSecureContext });
    for (const c of ruled) { const was = cases.find((x) => x.id === c.id); if (was && (was.status !== c.status || was.class !== c.class)) log(`  [${tag}] ${c.id}: ${was.status} -> ${c.status}${c.class ? ` (${c.class})` : ''} by the capability rule${c.dependsOn ? `, depends on ${c.dependsOn}` : ''}`); }
    const redacted = JSON.parse(redact(JSON.stringify(ruled), [C.PASSPHRASE]));
    return { tag, mutations, version: versionInfo, prefs: prefsMain, prefDiffs, cases: IDS.map((i) => redacted.find((c) => c.id === `I2P-${i}`)).filter(Boolean), proxyRecords, proxySummary: summariseProxy(px.records, host, [RPC_PROBE_HOST]), dnsCaches, dnsCacheContainsI2pName: dnsHostsWithB32, backupForExternalRestore: ctx.state.backupPath ? { path: ctx.state.backupPath, meta: ctx.state.backupMeta } : null,
      staticRequests: st.requests.map((r) => ({ ...r })), strace, runtimeMs: Date.now() - t0, downloads: sessions.map((s) => ({ session: s.label, files: fs.readdirSync(s.tb.downloadDir) })) };
  } finally { for (const s of sessions) await s.tb.close().catch(() => {}); await px.close(); await st.close(); }
}

async function idleBaseline({ install, runDir, host, log }) {
  const px = await startHttpProxyObserver({}); let tb;
  try {
    tb = await launch({ install, proxyPort: px.port, runDir, label: 'idle' }); log('idle baseline: browser started, no page loaded, 10 s'); await sleep(10000);
    const dns = await readDnsCache(tb.wd); const version = tb.version; const prefs = tb.prefs; await tb.close();
    return { version, prefs, prefDiff: tb.prefDiff, dnsCache: dns, proxyRecords: px.records.map((r) => ({ ...r, class: classifyProxyRecord(r, host, [RPC_PROBE_HOST]) })), strace: straceSummary(tb, 'idle') };
  } finally { await tb?.close().catch(() => {}); await px.close(); }
}

export async function runAssessment({ install, artifact, host, runDir, log, withControl, runId }) {
  const walk = (d, base = d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), base) : [{ path: path.relative(base, path.join(d, e.name)), sha256: sha256File(path.join(d, e.name)) }]));
  const files = walk(artifact).sort((a, b) => a.path.localeCompare(b.path));
  const i2pInArtifact = files.filter((f) => /\.(js|html|css|json|txt)$/.test(f.path)).map((f) => ({ file: f.path, count: (fs.readFileSync(path.join(artifact, f.path), 'utf8').match(/i2p/gi) ?? []).length })).filter((x) => x.count);
  const report = { runId, startedAt: new Date().toISOString(), scope: 'I2P COMPATIBILITY assessment only: no I2P router, no external service, no new app route. Plain Firefox ESR (NOT Tor Browser, NOT an I2P browser). A test-only HTTP proxy observer stands in for the user\'s own router proxy. RUNTIME I2P NETWORK QUALIFICATION: NOT RUN.',
    syntheticHost: host, hostValid: isValidB32I2pHost(host), browserBinarySha256: sha256File(install.bin), geckodriverSha256: sha256File(install.geckodriver), artifact: { dir: artifact, fileCount: files.length, files, i2pOccurrencesInArtifact: i2pInArtifact },
    plumbingPrefs: proxyPlumbingPrefs('<observer port>'), idleBaseline: null, qualification: null, control: null };
  log(`run ${runId} host=${host} artifact=${artifact} files=${files.length}`);
  report.idleBaseline = await idleBaseline({ install, runDir, host, log });
  const idleKeys = new Set(report.idleBaseline.strace.findings.map(baseKey));
  // The labelled control runs first only to produce a keystore made in a secure context; it is excluded from every total.
  if (withControl) {
    log('CONTROL run (dom.securecontext.allowlist set to the synthetic host; excluded from totals)');
    const mutations = { 'dom.securecontext.allowlist': host };
    report.control = { label: `CONTROL (not a qualification pass): dom.securecontext.allowlist = ${host}`, ...(await runFlow({ install, artifact, host, runDir, log, mutations, tag: 'control', expectSecure: true })) };
    for (const s of report.control.strace) s.findings = s.findings.map((f) => ({ ...f, alsoInIdleBrowserBaseline: idleKeys.has(baseKey(f)) }));
  }
  log('qualification run (NO securecontext pref set)');
  report.qualification = await runFlow({ install, artifact, host, runDir, log, tag: 'qual', expectSecure: false,
    externalBackup: report.control?.backupForExternalRestore ?? null, externalBackupWhy: withControl ? 'the control session produced no keystore' : 'run with --control to supply a keystore exported in a secure-context session' });
  for (const s of report.qualification.strace) s.findings = s.findings.map((f) => ({ ...f, alsoInIdleBrowserBaseline: idleKeys.has(baseKey(f)) }));
  const dnsCase = caseDns(report.qualification.strace, report.idleBaseline.strace, host); report.qualification.cases.push(dnsCase);
  log(`  [qual] I2P-DNS: ${dnsCase.status}${dnsCase.class ? ` (${dnsCase.class})` : ''} - ${trunc(dnsCase.reason, 140)}`);
  return report;
}

export function writeReports(runDir, report) {
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  const tally = (cases) => cases.reduce((a, c) => { a[c.status] = (a[c.status] ?? 0) + 1; return a; }, {});
  const row = (c, d) => `| ${c.id} | ${c.status} | ${d.find((x) => x.id === c.id)?.status ?? '-'} | ${trunc(c.reason ?? '', 150).replace(/\|/g, '/')} |`;
  const q = report.qualification; const ctl = report.control;
  const L = [`# I2P compatibility assessment ${report.runId}`, '', report.scope, '',
    `Synthetic host: ${report.syntheticHost} (valid b32.i2p syntax: ${report.hostValid}). Browser: ${q.version.name} ${q.version.version} (build ${q.version.buildID}), NOT Tor Browser. Artifact files: ${report.artifact.fileCount}; "i2p" occurrences in the artifact: ${report.artifact.i2pOccurrencesInArtifact.length ? JSON.stringify(report.artifact.i2pOccurrencesInArtifact) : 'none'}.`, '',
    `Qualification totals (no securecontext pref): ${JSON.stringify(tally(q.cases))}. Control run is excluded from all totals.`, '',
    '| case | qualification | control (not counted) | note |', '|---|---|---|---|', ...q.cases.map((c) => row(c, ctl?.cases ?? [])), '',
    `Proxy observer (qualification): ${JSON.stringify(q.proxySummary.counts)}; app records not http://host:80: ${JSON.stringify(q.proxySummary.appRecordsNotHttpOrigin80)}; other destinations: ${JSON.stringify(q.proxySummary.otherDestinations)}; browser-internal: ${JSON.stringify(q.proxySummary.browserInternalDestinations)}`,
    `Strace findings (qualification): ${q.strace.reduce((n, s) => n + s.findings.length, 0)} (not in idle-browser baseline: ${q.strace.flatMap((s) => s.findings).filter((f) => !f.alsoInIdleBrowserBaseline).length}); idle baseline findings: ${report.idleBaseline.strace.findings.length}`];
  if (ctl) L.push('', `## ${ctl.label}`, `Totals (informational only): ${JSON.stringify(tally(ctl.cases))}; proxy: ${JSON.stringify(ctl.proxySummary.counts)}; other destinations: ${JSON.stringify(ctl.proxySummary.otherDestinations)}; strace findings not in idle baseline: ${ctl.strace.flatMap((s) => s.findings).filter((f) => !f.alsoInIdleBrowserBaseline).length}`);
  for (const [k, run] of [['qualification', q], ['control (not counted)', ctl]]) if (run) L.push('', `DNS queries seen in strace payloads (${k}):`, ...run.strace.flatMap((x) => x.dnsQueries.map((d) => `- ${x.session}: ${d.name} ${d.qtype} x${d.count}`)), `DNS cache (nsIDashboard) contains an .i2p name: ${JSON.stringify(run.dnsCacheContainsI2pName)}`);
  for (const [k, run] of [['qualification', q], ['control (not counted)', ctl]]) if (run?.prefDiffs) L.push('', `Pref diff vs Firefox default branch (${k}; geckodriver writes its own default prefs, NOT restored by this script): ${run.prefDiffs.map((d) => `${d.session}: ${JSON.stringify(d.counts)}; security-class: ${d.securityResidual.map((r) => `${r.name}=${JSON.stringify(r.value)} (default ${JSON.stringify(r.default)})`).join(', ') || 'none'}`).join(' | ')}`);
  L.push('', '## Watched prefs (qualification main session)', ...q.prefs.map((p) => `- ${p.name} = ${JSON.stringify(p.value)} (default ${JSON.stringify(p.default)}, user-set ${p.userSet})`));
  fs.writeFileSync(path.join(runDir, 'summary.md'), `${L.join('\n')}\n`);
}


// ------------------------------------------------------------------------ labelled DNS-hardening experiment (never counted)
/** Pref sets for the experiment: all are PRIVACY-HARDENING (they reduce speculative/optional lookups); none loosens a security setting. */
export const DNS_EXPERIMENT_VARIANTS = Object.freeze([
  { id: 'stock', label: 'stock plumbing prefs only (as the qualification run)', prefs: {} },
  { id: 'no-prefetch', label: 'DNS prefetch / predictor / speculative connections off', prefs: { 'network.dns.disablePrefetch': true, 'network.dns.disablePrefetchFromHTTPS': true, 'network.predictor.enabled': false, 'network.prefetch-next': false, 'network.http.speculative-parallel-limit': 0 } },
  { id: 'no-prefetch-no-httprr', label: 'no-prefetch plus HTTPS/SVCB resource-record lookups off', prefs: { 'network.dns.disablePrefetch': true, 'network.dns.disablePrefetchFromHTTPS': true, 'network.predictor.enabled': false, 'network.prefetch-next': false, 'network.http.speculative-parallel-limit': 0, 'network.dns.native_https_query': false, 'network.dns.upgrade_with_https_rr': false, 'network.dns.use_https_rr_as_altsvc': false, 'network.dns.http3_echconfig.enabled': false } },
  { id: 'no-prefetch-no-httprr-no-httpsfirst', label: 'previous plus HTTPS-First/Upgrades off (this changes a browser security feature: EXPERIMENT ONLY, shows which setting triggers the lookups)', prefs: { 'network.dns.disablePrefetch': true, 'network.dns.disablePrefetchFromHTTPS': true, 'network.predictor.enabled': false, 'network.prefetch-next': false, 'network.http.speculative-parallel-limit': 0, 'network.dns.native_https_query': false, 'network.dns.upgrade_with_https_rr': false, 'network.dns.use_https_rr_as_altsvc': false, 'dom.security.https_first': false, 'dom.security.https_first_pbm': false, 'dom.security.https_first_schemeless': false } },
]);
/** Counts DNS queries for the eepsite host per record type in one short session: load the app, three navigations, 6 s idle. */
export async function runDnsExperiment({ install, artifact, host, runDir, log }) {
  const out = [];
  for (const v of DNS_EXPERIMENT_VARIANTS) {
    const st = await startStaticServer({ root: artifact }); const px = await startHttpProxyObserver({ allow: { [`${host}:80`]: { host: '127.0.0.1', port: st.port } } }); let tb;
    try {
      tb = await launch({ install, proxyPort: px.port, runDir, label: `dnsexp-${v.id}`, mutations: v.prefs });
      for (const pth of ['/', '/help.html', '/privacy.html', '/']) { await tb.wd.url(`http://${host}${pth}`); await sleep(1500); }
      await sleep(6000); const dns = await readDnsCache(tb.wd); await tb.close();
      const q = tb.dnsQueries.filter((d) => d.name === host); const cache = (dns.entries ?? []).filter((e) => e.hostname === host);
      const row = { variant: v.id, label: v.label, prefs: v.prefs, queriesForEepsiteHost: q.map((d) => ({ type: d.qtype, count: d.count })), dnsCacheEntriesForEepsiteHost: cache.length,
        otherQueries: tb.dnsQueries.filter((d) => d.name !== host).map((d) => `${d.name} ${d.qtype} x${d.count}`), proxyRecords: summariseProxy(px.records, host).counts, staticRequests: st.requests.length };
      out.push(row); log(`  dns-experiment ${v.id}: eepsite-host DNS queries ${JSON.stringify(row.queriesForEepsiteHost)}; cache entries ${row.dnsCacheEntriesForEepsiteHost}; page requests ${row.staticRequests}`);
    } finally { await tb?.close().catch(() => {}); await px.close(); await st.close(); }
  }
  return out;
}

/** Which user step makes Firefox ask the system resolver for the eepsite host? Counts the queries (from the live strace file) after each step of one stock-prefs session. */
export async function runDnsBisect({ install, artifact, host, runDir, log }) {
  const st = await startStaticServer({ root: artifact }); const px = await startHttpProxyObserver({ allow: { [`${host}:80`]: { host: '127.0.0.1', port: st.port } } }); let tb; const steps = [];
  try {
    tb = await launch({ install, proxyPort: px.port, runDir, label: 'dnsbisect' });
    const wd = tb.wd; const P = createPageDriver(wd);
    const count = () => tb.dnsQueriesNow().filter((d) => d.name === host).map((d) => `${d.qtype}x${d.count}`).join(',') || 'none';
    const step = async (name, fn) => { let err = null; try { await fn(); await sleep(2500); } catch (e) { err = String(e.message).slice(0, 120); } steps.push({ step: name, eepsiteHostQueriesSoFar: count(), error: err }); log(`  dns-bisect after "${name}": ${steps.at(-1).eepsiteHostQueriesSoFar}${err ? ` (error: ${err})` : ''}`); };
    await step('start (blank page)', async () => { await sleep(3000); });
    await step('load app /', async () => { await wd.url(`http://${host}/`); await P.waitFor(`document.querySelector('nav button')`, { timeoutMs: 30000 }); });
    await step('navigate all 9 views', async () => { for (const l of C.LEAN_NAV) await P.nav(l); });
    await step('generate synthetic keys', async () => { await C.generateKeys({ P, wd }); });
    await step('create invoice link', async () => { await P.nav('Create invoice'); await P.select('Chain', 'Base Sepolia'); await P.fill('Token amount', '0.5'); await P.fill('Item 1 description', 'I2P synthetic service'); await P.fill('Item 1 unit price', '50.00'); await P.click('Create invoice link'); await P.waitFor(`ctl('Link',true)`); });
    await step('click Copy link', async () => { await P.click('Copy link'); });
    await step('download invoice .txt', async () => { await P.click('Download invoice link (.txt)'); });
    await step('Settings: type https RPC URL (no Test)', async () => { await P.nav('Settings'); await P.fill('Base Sepolia RPC URL', 'https://rpc.torqa-synthetic.example'); });
    await step('Settings: click Test (explicit consent)', async () => { await P.click('Test primary RPC for Base Sepolia'); await sleep(3000); });
    await step('Pay: Scan with camera', async () => { await P.nav('Pay'); await P.run(`const s=[...document.querySelectorAll('summary')].find(x=>norm(x.textContent).startsWith('Scan an invoice QR')); if(s&&!s.closest('details').open) s.click(); return true`); await P.click('Scan with camera'); });
    await step('idle 75 s', async () => { await sleep(75000); });
    await tb.close();
    return { steps, finalQueriesForEepsiteHost: tb.dnsQueries.filter((d) => d.name === host).map((d) => ({ type: d.qtype, count: d.count })), proxyRecords: summariseProxy(px.records, host, ['rpc.torqa-synthetic.example']).counts };
  } finally { await tb?.close().catch(() => {}); await px.close(); await st.close(); }
}

// ---------------------------------------------------------------------------------------------------------------- main
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
  if (!process.env.DISPLAY && !process.env.TORQA_REEXEC) {
    const r = spawnSync('xvfb-run', ['-a', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, TORQA_REEXEC: '1' } });
    process.exit(r.status ?? 1);
  }
  const die = (m) => { console.error(m); process.exit(2); };
  const need = (n) => process.env[n] || die(`missing env ${n}`);
  const firefoxBin = need('TORQA_FIREFOX_BIN'); const geckodriver = need('TORQA_GECKODRIVER');
  const artifact = path.resolve(opt('--artifact', need('TORQA_ARTIFACT')));
  for (const [w, p] of [['Firefox', firefoxBin], ['geckodriver', geckodriver], ['artifact index.html', path.join(artifact, 'index.html')]]) if (!fs.existsSync(p)) die(`${w} not found: ${p}`);
  const runId = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z')}-i2p-ff`;
  const outRoot = path.resolve(opt('--out', process.env.TORQA_I2P_OUT ?? path.join(os.tmpdir(), 'i2p-assess')));
  const runDir = path.join(outRoot, runId); fs.mkdirSync(runDir, { recursive: true });
  const log = (m) => { console.log(m); fs.appendFileSync(path.join(runDir, 'run.log'), `${m}\n`); };
  const host = syntheticB32I2pHost(); if (!isValidB32I2pHost(host)) die('generated host is not a valid b32.i2p name');
  if (args.includes('--dns-bisect-only')) {
    const dir = path.join(outRoot, `${runId}-dns-bisect`); fs.mkdirSync(dir, { recursive: true }); const lg = (m) => { console.log(m); fs.appendFileSync(path.join(dir, 'run.log'), `${m}\n`); };
    const bisect = await runDnsBisect({ install: { bin: firefoxBin, geckodriver }, artifact, host, runDir: dir, log: lg }); fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ label: 'DNS BISECT (labelled, never counted)', syntheticHost: host, bisect }, null, 2)); process.exit(0);
  }
  if (args.includes('--dns-experiment')) {
    const dir = path.join(outRoot, `${runId}-dns-experiment`); fs.mkdirSync(dir, { recursive: true }); const lg = (m) => { console.log(m); fs.appendFileSync(path.join(dir, 'run.log'), `${m}\n`); };
    const inst = { bin: firefoxBin, geckodriver };
    const bisect = await runDnsBisect({ install: inst, artifact, host, runDir: dir, log: lg });
    const rows = await runDnsExperiment({ install: inst, artifact, host, runDir: dir, log: lg });
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ label: 'DNS-HARDENING EXPERIMENT (labelled, never counted in any total). Plain Firefox ESR, NOT Tor Browser.', syntheticHost: host, bisect, variants: rows }, null, 2)); lg(`report: ${path.join(dir, 'report.json')}`); process.exit(0);
  }
  if (args.includes('--idle-only')) { const b = await idleBaseline({ install: { bin: firefoxBin, geckodriver }, runDir, host, log }); console.log(JSON.stringify({ dns: b.dnsCache, strace: b.strace.findings, proxy: b.proxyRecords.length, prefDiff: { counts: b.prefDiff.counts, securityResidual: b.prefDiff.securityResidual } }, null, 1)); process.exit(0); }
  const report = await runAssessment({ install: { bin: firefoxBin, geckodriver }, artifact, host, runDir, log, withControl: args.includes('--control'), runId });
  writeReports(runDir, report);
  log(`report: ${path.join(runDir, 'report.json')}`);
  process.exit(report.qualification.cases.some((c) => c.status === 'FAIL') ? 1 : 0);
}
