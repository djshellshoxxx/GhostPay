#!/usr/bin/env node
// Chromium socket-level qualification session (Milestone C/E). TEST HARNESS ONLY: results are Chromium results, never Tor
// Browser results. Chromium (Playwright) is routed through the test-only SOCKS5 observer (Chromium resolves names remotely
// for socks5), the whole process tree runs under `strace -f` (connect/sendto/sendmsg/sendmmsg) and the scripted session
// mirrors lib/cases.mjs. The documented test plumbing is in the header of lib/chromium-driver.mjs and in report.json (plumbing).
//
//   node scripts/qa/tor-privacy/chromium-session.mjs [--artifact DIR] [--full-artifact DIR] [--out DIR] [--only lean|full|nobg]
// env: TORQA_ARTIFACT (lean), TORQA_FULL_ARTIFACT, TORQA_RUNS_DIR, TORQA_PLAYWRIGHT, TORQA_CHROMIUM_EXE
import fs from 'node:fs';
import path from 'node:path';
import { startSocksObserver } from './lib/socks-observer.mjs';
import { startStaticServer } from './lib/static-server.mjs';
import { parseStrace, classifyDestinations } from './lib/strace-parser.mjs';
import * as C from './lib/chromium-driver.mjs';
import { isMain } from '../../lib/is-main.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const R = (status, evidence, reason = '') => ({ status, evidence, reason });
const trunc = (s, n = 200) => (String(s).length > n ? `${String(s).slice(0, n)}...` : String(s));
const brief = (r) => `${r.host}:${r.port}[${r.decision}]`;
/** The two synthetic RPC hosts, matched exactly (a substring match would excuse e.g. torqa-synthetic.attacker.example). */
export const RPC_HOSTS = Object.freeze([C.RPC_HOST, 'rpc2.torqa-synthetic.example']);
const isRpcHost = (h) => RPC_HOSTS.includes(String(h).toLowerCase());
const isRpcUrl = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && isRpcHost(x.hostname) && (x.port === '' || x.port === '443'); } catch { return false; } };

export async function runOne({ name, artifact, bg, lean, runDir, pw, log = console.error }) {
  const dir = path.join(runDir, name); fs.mkdirSync(dir, { recursive: true });
  const cert = C.makeTestCert(path.join(dir, 'certs'), C.RPC_HOST);
  const cert2 = C.makeTestCert(path.join(dir, 'certs'), 'rpc2.torqa-synthetic.example'); // control: a different, NOT exempted certificate
  const st = await startStaticServer({ root: artifact });
  const rpc = await C.startRpcServer(cert); const rpc2 = await C.startRpcServer(cert2);
  const originHP = `localhost:${st.port}`; const origin = `http://${originHP}`;
  const allow = { [originHP]: { port: st.port }, [`${C.RPC_HOST}:443`]: { port: rpc.port }, 'rpc2.torqa-synthetic.example:443': { port: rpc2.port } };
  const so = await startSocksObserver({ allow });
  const t0 = Date.now();
  const cr = await C.launchChromium({ pw, observerPort: so.port, spki: cert.spki, runDir: dir, label: 'main', strace: true, bg });
  const ctx = await cr.browser.newContext({ acceptDownloads: true });
  const track = C.trackRequests(ctx, `${origin}/`);
  const page = await ctx.newPage(); const P = C.createPwDriver(page);
  const consoleMsgs = []; page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) consoleMsgs.push(`${m.type()}: ${trunc(m.text(), 220)}`); }); page.on('pageerror', (e) => consoleMsgs.push(`pageerror: ${trunc(e.message, 220)}`));
  const cases = {}; const state = {}; const dl = path.join(dir, 'downloads'); fs.mkdirSync(dl);
  const mark = () => ({ so: so.records.length, st: st.requests.length, pg: track.urls.length, off: track.offOrigin.length });
  const since = (m) => ({ socks: so.records.slice(m.so), staticReqs: st.requests.slice(m.st), pageOff: track.offOrigin.slice(m.off) });
  const nonOrigin = (recs) => recs.filter((r) => `${String(r.host).toLowerCase()}:${r.port}` !== originHP);
  let consentMark = null; // observer index of the first explicit RPC Test click
  const kase = async (id, fn) => {
    const t = Date.now();
    try { const r = await fn(); if (r?.status) cases[id] = { ...r, ms: Date.now() - t }; else for (const [k, v] of Object.entries(r)) cases[k] = { ...v, ms: Date.now() - t }; }
    catch (e) { cases[id] = { status: 'BLOCKED', evidence: {}, reason: `exception: ${trunc(e.message, 300)}`, ms: Date.now() - t }; }
    log(`  [${name}] ${id}: ${(cases[id] ?? Object.values(cases).at(-1)).status}`);
  };

  await kase('CH-LOAD', async () => {
    const m = mark(); const pages = {};
    for (const p of ['/', '/index.html', '/help.html', '/privacy.html']) {
      await page.goto(`${origin}${p}`, { waitUntil: 'load', timeout: 30000 });
      await P.waitFor(`document.readyState==='complete' && document.body && document.body.innerText.length>20`, { timeoutMs: 30000, what: `${p} rendered` });
      pages[p] = await page.evaluate(() => ({ title: document.title, textLen: document.body.innerText.length, secure: isSecureContext, wasm: typeof WebAssembly, subtle: !!(crypto && crypto.subtle), nav: document.querySelectorAll('nav button').length }));
    }
    await C.openApp(P, origin);
    const d = since(m); const notOk = d.staticReqs.filter((r) => r.status !== 200);
    const ev = { pages, staticStatuses: d.staticReqs.map((r) => `${r.method} ${r.path} ${r.status}`) };
    if (lean && pages['/'].nav !== C.LEAN_NAV.length) return R('FAIL', ev, `expected ${C.LEAN_NAV.length} nav buttons, saw ${pages['/'].nav}`);
    if (!pages['/'].secure) return R('FAIL', ev, 'not a secure context');
    if (notOk.length) return R('FAIL', ev, `non-200 static responses: ${notOk.map((r) => r.path).join(', ')}`);
    return R('PASS', ev, `secureContext=${pages['/'].secure} subtle=${pages['/'].subtle} wasm=${pages['/'].wasm} nav=${pages['/'].nav}`);
  });
  await kase('CH-ASSETS', async () => {
    await C.openApp(P, origin); await sleep(1500);
    const entries = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => ({ n: e.name, t: e.initiatorType })));
    const foreign = entries.filter((e) => !e.n.startsWith(`${origin}/`) && !/^(data|blob):/.test(e.n));
    const ev = { resourceEntries: entries.length, foreignResources: foreign.map((e) => trunc(e.n, 120)), staticHosts: [...new Set(st.requests.map((r) => r.host))] };
    return foreign.length || ev.staticHosts.some((h) => h !== originHP) ? R('FAIL', ev, 'a resource left the origin') : R('PASS', ev, 'all subresources same-origin');
  });
  await kase('CH-IDLE', async () => {
    const m = mark(); await sleep(10000); const d = since(m); state.idleWindow = d;
    return idleVerdict(d, nonOrigin(d.socks).map(brief));
  });
  await kase('CH-NAV', async () => {
    const m = mark(); await C.openApp(P, origin);
    const labels = lean ? C.LEAN_NAV : await page.evaluate(() => [...document.querySelectorAll('nav button')].map((b) => b.textContent.trim()).filter(Boolean));
    const seen = [];
    for (const label of labels) { await P.nav(label); await sleep(300); seen.push({ label, alerts: await page.evaluate(() => [...document.querySelector('main').querySelectorAll('[role=alert]')].map((a) => a.textContent.trim().slice(0, 120))) }); }
    const d = since(m); const broken = seen.filter((s) => s.alerts.length);
    const ev = { views: seen.map((s) => s.label), alerts: broken, pageOffOrigin: d.pageOff };
    if (d.pageOff.length) return R('FAIL', ev, 'off-origin page request during navigation');
    if (broken.length) return R('FAIL', ev, `views showed alerts: ${broken.map((b) => b.label).join(', ')}`);
    return R('PASS', ev, `${seen.length} views reachable`);
  });
  await kase('CH-INVOICE', async () => {
    const m = mark(); await C.openApp(P, origin);
    state.meta = await C.generateKeys(P); state.link = await C.createInvoice(P);
    const linkOk = state.link.startsWith(`${origin}/#gpi=v1.`);
    await P.click('Copy link'); await sleep(500); const copied = await P.hasText('Copied');
    const f1 = await C.downloadVia(P, 'Download invoice link (.txt)', path.join(dl, 'invoice-link.txt'));
    const f2 = await C.downloadVia(P, 'Download payment request', path.join(dl, 'request.json')); state.requestPath = f2.path;
    let fmt = null; try { const j = JSON.parse(fs.readFileSync(f2.path, 'utf8')); fmt = { format: j.format, version: j.version, fragmentMatchesLink: j.fragment === new URL(state.link).hash }; } catch { fmt = 'not-json'; }
    const qr = await page.evaluate(() => { const mm = document.querySelector('main'); return { svg: [...mm.querySelectorAll('svg')].filter((s) => s.getBoundingClientRect().width > 40).length, canvasOrImg: [...mm.querySelectorAll('canvas,img')].filter((s) => s.getBoundingClientRect().width > 40).length }; });
    const d = since(m);
    const ev = { linkOnOrigin: linkOk, linkLength: state.link.length, copyFeedback: copied, files: { linkTxt: { bytes: f1.bytes, name: f1.suggested }, request: { bytes: f2.bytes, name: f2.suggested } }, requestFile: fmt, pageOffOrigin: d.pageOff };
    cases['CH-QR'] = qr.svg + qr.canvasOrImg > 0 ? R('PASS', qr, 'QR drawn locally (inline SVG/canvas)') : R('FAIL', qr, 'no QR rendered');
    if (!linkOk || fmt === 'not-json' || fmt.fragmentMatchesLink !== true) return R('FAIL', ev, 'invoice link or request file malformed');
    return d.pageOff.length ? R('FAIL', ev, 'off-origin request while creating invoice') : R('PASS', ev, 'invoice link created, copied and exported (.txt and payment request)');
  });
  await kase('CH-BACKUP', async () => {
    const m = mark(); await C.openApp(P, origin); state.meta = await C.generateKeys(P);
    const f = await C.makeKeystoreBackup(P, path.join(dl, 'ghostpay-keystore.json')); state.backupPath = f.path;
    const raw = fs.readFileSync(f.path, 'utf8'); let env = null; try { const j = JSON.parse(raw); env = { keys: Object.keys(j).sort(), kdf: j.kdf, cipher: j.cipher, hasCiphertext: typeof j.ciphertext === 'string' && j.ciphertext.length > 40 }; } catch { env = null; }
    const leaks = raw.includes(C.PASSPHRASE); const hexKeys = /(^|[^0-9a-f])[0-9a-f]{64}([^0-9a-f]|$)/.test(raw.replace(/"(salt|iv|ciphertext)":"[^"]*"/g, ''));
    await P.attach('Downloaded keystore file', f.path); await P.fill('Keystore passphrase', C.PASSPHRASE); await P.click('Verify backup');
    await P.waitFor(`norm(document.body.innerText).includes('Backup verified')`, { timeoutMs: 120000, what: 'Backup verified' });
    const ev = { filename: f.suggested, bytes: f.bytes, envelope: env, containsPassphrase: leaks, plaintext64Hex: hexKeys, verifiedInApp: true, pageOffOrigin: since(m).pageOff };
    if (!env || !env.hasCiphertext || leaks || hexKeys) return R('FAIL', ev, 'backup is not a well-formed ciphertext envelope');
    return ev.pageOffOrigin.length ? R('FAIL', ev, 'off-origin request during backup') : R('PASS', ev, 'encrypted keystore downloaded and verified in-app; passphrase and keys absent from the file');
  });
  await kase('CH-RESTORE', async () => {
    if (!state.backupPath) return R('BLOCKED', {}, 'no backup file from CH-BACKUP');
    const ctx2 = await cr.browser.newContext({ acceptDownloads: true }); const track2 = C.trackRequests(ctx2, `${origin}/`);
    try {
      const p2 = await ctx2.newPage(); const P2 = C.createPwDriver(p2); const m = mark();
      await C.openApp(P2, origin); const ls = await p2.evaluate(() => localStorage.length);
      const meta = await C.restoreKeystore(P2, state.backupPath);
      const ev = { freshContextLocalStorageKeys: ls, sameMetaAddress: meta === state.meta, pageOffOrigin: track2.offOrigin, observerNonOrigin: nonOrigin(since(m).socks).filter((r) => !/gvt1|google|gstatic/.test(r.host)).map(brief) };
      if (!ev.sameMetaAddress) return R('FAIL', ev, 'restored identity differs');
      return track2.offOrigin.length ? R('FAIL', ev, 'off-origin request during restore') : R('PASS', ev, 'backup restored in a fresh browser context; meta-address identical');
    } finally { await ctx2.close(); }
  });
  await kase('CH-RPC-CONSENT', async () => {
    await C.openApp(P, origin); await P.nav('Settings'); await sleep(2500);
    const hits = (h) => so.records.filter((r) => r.host === h).length;
    const pre = hits(C.RPC_HOST) + rpc.state.received;
    await P.fill(C.RPC_LABEL, `https://${C.RPC_HOST}`); await sleep(2500);
    const typed = hits(C.RPC_HOST) + rpc.state.received;
    await P.fill(C.RPC_LABEL, 'http://example.onion/rpc'); await P.click('Test primary RPC for Base Sepolia'); await sleep(1500);
    const httpRejected = (await P.mainText()).includes('RPC URL rejected'); const afterHttp = hits('example.onion');
    await P.fill(C.RPC_LABEL, `https://${C.RPC_HOST}`);
    consentMark = so.records.length;
    const outcome = await C.testRpc(P); await sleep(800);
    const consentRecs = so.records.slice(consentMark).filter((r) => r.host === C.RPC_HOST).map((r) => `${brief(r)}`);
    const received = rpc.state.received; const methods = [...rpc.state.methods];
    await C.clearRpcAndSave(P); const mr = so.records.length; const rr = rpc.state.received; await sleep(6000);
    const afterRevoke = so.records.slice(mr).filter((r) => r.host === C.RPC_HOST).length + (rpc.state.received - rr);
    const ev = { attemptsBeforeConsent: pre, attemptsAfterTypingUrl: typed, httpOnionRejectedWithoutRequest: httpRejected && afterHttp === 0, testOutcome: outcome, observerRecordsAfterTest: consentRecs.length, rpcServerReceived: received, rpcMethods: methods, attemptsIn6sAfterRevoke: afterRevoke };
    if (pre || typed) return R('FAIL', ev, 'RPC contacted before explicit Test');
    if (!consentRecs.length || !received) return R('FAIL', ev, 'explicit Test produced no request (consent flow not exercised)');
    if (!ev.httpOnionRejectedWithoutRequest) return R('FAIL', ev, 'http RPC URL was not rejected without a request');
    return afterRevoke ? R('FAIL', ev, 'RPC contacted after the setting was cleared') : R('PASS', ev, 'zero RPC attempts before the explicit Test; attempt appears only after it; none after the URL was cleared');
  });
  await kase('CH-CERT-NOT-BLANKET', async () => {
    // Control: the SPKI exemption covers only the first test certificate. A second self-signed cert for another host must fail.
    await P.nav('Settings'); await P.fill(C.RPC_LABEL, 'https://rpc2.torqa-synthetic.example');
    const outcome = await C.testRpc(P); await C.clearRpcAndSave(P);
    const ev = { outcomeForUntrustedCert: outcome, requestsReachingServer: rpc2.state.received };
    return outcome === 'failed' && rpc2.state.received === 0 ? R('PASS', ev, 'untrusted certificate still rejected: the test plumbing is not a blanket certificate bypass') : R('FAIL', ev, 'untrusted certificate was accepted');
  });
  await kase('CH-LOCK', async () => {
    await C.openApp(P, origin); await C.generateKeys(P); await P.nav('Seller keys');
    await P.click('Wipe keys from memory'); await P.click('Cancel'); await sleep(400);
    const kept = await page.evaluate(() => [...document.querySelectorAll('code')].some((c) => /^st:eth:0x/.test(c.textContent)));
    await P.click('Wipe keys from memory'); await P.click('Wipe the unsaved keys');
    await P.waitFor(`btn('Generate new keys',true)`, { what: 'keys wiped' });
    await P.nav('Create invoice'); const formGone = await P.run(`return !btn('Create invoice link',true)`);
    await P.nav('Seller keys'); const m = mark(); const rr = rpc.state.received; await sleep(6000); const d = since(m);
    const ev = { cancelKeptKeys: kept, createFormUnavailableAfterLock: formGone, appRequestsIn6s: d.staticReqs.length, rpcRequestsIn6s: rpc.state.received - rr };
    if (!kept) return R('FAIL', ev, 'Cancel did not keep keys');
    return !formGone || d.staticReqs.length || ev.rpcRequestsIn6s ? R('FAIL', ev, 'invoice form offered or requests made after lock') : R('PASS', ev, 'lock cleared keys; seller-only view refused; silence after lock');
  });
  await sleep(1500);
  await ctx.close(); await cr.close();
  const gone = await C.waitTreeGone([cr.work]);

  // ------------------------------------------------------------- network judgement
  let strace = { available: fs.existsSync(cr.stracePath) };
  if (strace.available) {
    const allowedPorts = new Set([so.port]); const dests = parseStrace(fs.readFileSync(cr.stracePath, 'utf8'));
    const res = classifyDestinations(dests, allowedPorts);
    strace = { ...strace, destinationsSeen: dests.length, allowedLoopbackToObserver: res.allowed, findings: res.findings, allowedPorts: [...allowedPorts], bytes: fs.statSync(cr.stracePath).size };
  }
  let netlog = { available: fs.existsSync(cr.netlogPath) }; let nl = { page: [], browserInternal: [] };
  if (netlog.available) { try { nl = C.classifyNetLog(C.parseNetLogRequests(JSON.parse(fs.readFileSync(cr.netlogPath, 'utf8')))); } catch (e) { netlog = { available: true, parseError: e.message }; } }
  const appInitiated = nl.page.filter((r) => r.initiator === origin);
  const appOffOrigin = appInitiated.filter((r) => r.hostPort !== originHP && ![`${C.RPC_HOST}:443`, 'rpc2.torqa-synthetic.example:443'].includes(r.hostPort));
  const rpcAppReqs = appInitiated.filter((r) => [`${C.RPC_HOST}:443`, 'rpc2.torqa-synthetic.example:443'].includes(r.hostPort));
  const bgReqs = nl.browserInternal.filter((r) => r.hostPort !== originHP);
  const group = (arr) => Object.values(arr.reduce((a, r) => { const k = r.hostPort; (a[k] ??= { hostPort: k, count: 0, sampleUrl: r.url, sourceType: r.sourceType }).count++; return a; }, {}));
  const bgHosts = new Set(bgReqs.map((r) => r.hostPort)); const pageHosts = new Set(appInitiated.map((r) => r.hostPort));
  const classified = classifyAll(so.records, { originHP, bgHosts, pageHosts });
  const preConsentRecs = so.records.slice(0, consentMark ?? so.records.length);
  const preConsentAppRpc = preConsentRecs.filter((r) => isRpcHost(r.host));
  const netlogOk = netlog.available && !netlog.parseError;
  cases['CH-NET-OFFORIGIN'] = offOriginVerdict({ appOffOrigin, preConsentAppRpc: preConsentAppRpc.map(brief), pageOffOrigin: track.offOrigin, rpcAppReqsCount: rpcAppReqs.length, unexplained: classified.unexplained, netlogOk });
  // CH-IDLE settled now that the net-log says which observer records were browser-initiated: an idle-window record that is neither
  // the origin nor a net-log browser-initiated host (or one to an RPC host) is a FAIL, not "Chromium-internal" by assumption.
  if (state.idleWindow && cases['CH-IDLE']) { const iw = classifyAll(state.idleWindow.socks, { originHP, bgHosts, pageHosts }); cases['CH-IDLE'] = { ...idleVerdict(state.idleWindow, nonOrigin(state.idleWindow.socks).map(brief), [...iw.unexplained, ...iw.rpc], netlogOk), ms: cases['CH-IDLE'].ms }; }
  cases['CH-STRACE'] = !strace.available ? R('BLOCKED', strace, 'no strace output') : strace.findings.length ? R('FAIL', strace, `${strace.findings.length} direct/DNS finding(s)`) : R('PASS', strace, '0 direct-connection / DNS / unlisted-loopback findings under strace -f; every connect() went to the SOCKS observer');
  cases['CH-NETLOG'] = netlog.available && !netlog.parseError ? R('PASS', { requestsParsed: nl.page.length + nl.browserInternal.length }, 'net-log parsed for initiator classification') : R('BLOCKED', netlog, 'net-log unavailable');
  cases['CH-CSP-CONSOLE'] = R('PASS', { cspMessages: consoleMsgs.filter((m) => /Content Security Policy|Refused to/i.test(m)).slice(0, 10), otherConsole: consoleMsgs.filter((m) => !/Content Security Policy|Refused to/i.test(m)).slice(0, 10) }, 'informational: console errors/warnings captured');
  if (cases['CH-CSP-CONSOLE'].evidence.cspMessages.length) cases['CH-CSP-CONSOLE'] = R('FAIL', cases['CH-CSP-CONSOLE'].evidence, 'CSP violations reported in the console');

  // control: strace detector must flag a Chromium run that bypasses the proxy (separate profile, never counted as a pass)
  let control;
  try {
    const so2 = await startSocksObserver({ allow: {} });
    const c2 = await C.launchChromium({ pw, observerPort: so2.port, runDir: dir, label: 'control-noproxy', strace: true, bg, noProxy: true });
    const cx = await c2.browser.newContext(); const pg = await cx.newPage(); const cspSeen = [];
    pg.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) cspSeen.push(trunc(m.text(), 200)); });
    await pg.goto(`http://127.0.0.1:${st.port}/`, { waitUntil: 'load', timeout: 20000 }).catch(() => {});
    // CSP console positive control (same reader and regex as CH-CSP-CONSOLE): an injected image that the app's own img-src forbids.
    await pg.evaluate(() => { const i = document.createElement('img'); i.src = 'https://csp-control.invalid/torqa.png'; document.body.appendChild(i); }).catch(() => {});
    await sleep(4000);
    await cx.close(); await c2.close(); await sleep(500);
    const res = classifyDestinations(parseStrace(fs.readFileSync(c2.stracePath, 'utf8')), new Set([so2.port]));
    control = { detectorFlagsProxyBypass: res.findings.length > 0, kinds: [...new Set(res.findings.map((f) => f.kind))], sample: res.findings.slice(0, 3).map((f) => `${f.kind} ${f.ip}:${f.port}`), cspConsoleReaderSeesInjectedViolation: cspSeen.length > 0, cspSample: cspSeen.slice(0, 1) };
    await so2.close();
  } catch (e) { control = { error: trunc(e.message) }; }

  const out = {
    name, artifact, lean, bg, origin, wallMs: Date.now() - t0, chromium: { version: cr.browser.version(), exe: cr.real, args: cr.args.map((a) => a.replace(cert.spki, '<spki>')), playwrightDefaultNetworkArgsRemoved: bg ? C.BG_NETWORK_ARGS : [] },
    plumbing: { sandbox: 'Playwright --no-sandbox (root, no userns)', certificate: 'ONE throw-away self-signed test cert exempted via --ignore-certificate-errors-spki-list; control CH-CERT-NOT-BLANKET proves others are rejected', loopbackProxied: '--proxy-bypass-list=<-loopback>: even localhost goes through the observer', headless: 'Playwright headless (new headless) of full Chromium; strace -f --seccomp-bpf wrapper script', dns: 'default Chromium resolver; socks5 => remote name resolution by the proxy' },
    cases, network: {
      observerRecordsTotal: so.records.length, observerDecisions: so.records.reduce((a, r) => { a[r.decision] = (a[r.decision] ?? 0) + 1; return a; }, {}),
      appOriginRecords: classified.origin, rpcRecords: classified.rpc, chromiumInternalBackground: group(bgReqs), chromiumInternalBackgroundObserverRecords: classified.background, unexplainedObserverRecords: classified.unexplained,
      pageRequestsTotal: track.started, pageRequestsFailed: track.failures.slice(0, 10), staticRequests: st.requests.length, rpcServer: { received: rpc.state.received, methods: rpc.state.methods }, strace,
      note: 'Chromium-internal background traffic is classified by net-log initiator ("not an origin" = browser-initiated) and never counted as an app finding; the observer refused all of it (no real network exists).',
    },
    control: { straceBypassMutation: control }, chromeProcessesAfterClose: { leftover: gone.leftover.length, settleMs: gone.settleMs },
  };
  await so.close(); await st.close(); await rpc.close(); await rpc2.close();
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(out, null, 2));
  return out;
}

/** Pure CH-IDLE verdict: any app request or page off-origin request in the idle window is a FAIL; so is any observer record in the
 *  window that the net-log does not show as browser-initiated (unexplained, or to an RPC host). unexplained=null means "not classified
 *  yet" (the net-log is written when the browser exits): the verdict is provisional and its reason makes no claim about the observer. */
export function idleVerdict(d, observerNonOrigin = [], unexplained = null, netlogOk = true) {
  const ev = { appRequestsIn10s: d.staticReqs.length, pageOffOrigin: d.pageOff, observerNonOriginIn10s: observerNonOrigin, unexplainedObserverRecordsIn10s: unexplained };
  if (d.staticReqs.length || d.pageOff.length) return R('FAIL', ev, 'the idle app made requests');
  if (unexplained?.length) return R('FAIL', ev, `${unexplained.length} observer record(s) in the idle window not explained as origin or net-log browser-initiated traffic: ${unexplained.slice(0, 3).join(', ')}`);
  if (unexplained === null) return R('PASS', ev, 'idle 10 s: no app or page requests (provisional: observer records not yet classified against the net-log)');
  if (!netlogOk && observerNonOrigin.length) return R('BLOCKED', ev, 'idle 10 s: no app or page requests, but the net-log is unavailable so the observer records in the window cannot be attributed');
  return R('PASS', ev, observerNonOrigin.length ? `idle 10 s: no app or page requests; ${observerNonOrigin.length} non-origin observer record(s) in the window, all to hosts the net-log shows as browser-initiated (Chromium-internal)` : 'idle 10 s: no app or page requests and no non-origin observer record in the window');
}

/** Pure CH-NET-OFFORIGIN verdict. Observer records that neither the origin, the synthetic RPC hosts nor a net-log browser-initiated
 *  request explain ("unexplained") are a FAIL: a connection with no URLRequest (e.g. preconnect) would otherwise slip through. */
export function offOriginVerdict({ appOffOrigin = [], preConsentAppRpc = [], pageOffOrigin = [], rpcAppReqsCount = 0, unexplained = [], netlogOk = true }) {
  const pageOff = pageOffOrigin.filter((u) => !isRpcUrl(u));
  if (appOffOrigin.length || preConsentAppRpc.length || pageOff.length || unexplained.length) {
    return R('FAIL', { pageRequestsOffOrigin: pageOffOrigin, netlogAppInitiatedOffOrigin: appOffOrigin, observerRecordsToRpcHostsBeforeConsent: preConsentAppRpc, unexplainedObserverRecords: unexplained },
      unexplained.length && !appOffOrigin.length && !preConsentAppRpc.length && !pageOff.length ? `${unexplained.length} observer record(s) not explained by origin, RPC hosts or net-log browser-initiated requests (no page/net-log counterpart)` : 'app-attributable off-origin traffic');
  }
  if (!netlogOk) return R('BLOCKED', { pageRequestsOffOrigin: pageOffOrigin, unexplainedObserverRecords: [] }, 'no page or observer violation, but the net-log is unavailable, so app-initiated requests cannot be ruled out');
  return R('PASS', { pageRequestsOffOriginExcludingConsentedRpcHosts: pageOff, pageRequestsToConsentedRpcHosts: pageOffOrigin.length, netlogAppInitiatedOffOrigin: [], netlogAppInitiatedToRpcHostsAfterExplicitTest: rpcAppReqsCount, observerRecordsToRpcHostsBeforeConsent: 0, unexplainedObserverRecords: [] },
    '0 off-origin requests by the app before consent: Playwright page requests and net-log app-initiated requests show none, and every observer record is the origin, a synthetic RPC host or a net-log browser-initiated host (0 unexplained); RPC host contacted only after the explicit Test');
}

/** Splits observer records into origin / rpc / background (host seen as browser-initiated in net-log) / unexplained. */
export function classifyAll(records, { originHP, bgHosts, pageHosts }) {
  const o = { origin: 0, rpc: [], background: [], unexplained: [] }; const bgSeen = {};
  for (const r of records) {
    const hp = `${String(r.host).toLowerCase()}:${r.port}`;
    if (hp === originHP) o.origin++;
    else if (isRpcHost(r.host)) o.rpc.push(brief(r));
    else if (bgHosts.has(hp)) bgSeen[hp] = (bgSeen[hp] ?? 0) + 1;
    else o.unexplained.push(brief(r));
  }
  o.background = Object.entries(bgSeen).map(([hostPort, count]) => ({ hostPort, count }));
  return o;
}

function summaryMd(runs) {
  const L = ['# Chromium session (Chromium results, not Tor Browser results)', ''];
  for (const r of runs) {
    L.push(`## ${r.name} (artifact ${r.artifact}, bg networking ${r.bg ? 'default' : 'Playwright-disabled'}, Chromium ${r.chromium.version})`, '', '| case | status | note |', '|---|---|---|');
    for (const [k, v] of Object.entries(r.cases)) L.push(`| ${k} | ${v.status} | ${trunc(v.reason || '', 140).replace(/\|/g, '/')} |`);
    L.push('', `background (Chromium-internal): ${r.network.chromiumInternalBackground.map((b) => `${b.hostPort}x${b.count}`).join(', ') || 'none'}; unexplained observer records: ${r.network.unexplainedObserverRecords.length}; strace findings: ${r.network.strace.findings?.length ?? 'n/a'}; control flags bypass: ${r.control.straceBypassMutation.detectorFlagsProxyBypass}; CSP console positive control seen: ${r.control.straceBypassMutation.cspConsoleReaderSeesInjectedViolation}`, '');
  }
  return L.join('\n');
}

if (isMain(import.meta.url)) {
  const pw = await C.loadPlaywright();
  const lean = arg('artifact', process.env.TORQA_ARTIFACT); const full = arg('full-artifact', process.env.TORQA_FULL_ARTIFACT);
  const only = arg('only', 'all'); const runId = arg('run-id', new Date().toISOString().replace(/[:.]/g, '-'));
  const out = path.resolve(arg('out', path.join(process.env.TORQA_RUNS_DIR ?? './torqa-runs', `chromium-${runId}`))); fs.mkdirSync(out, { recursive: true });
  const matrix = [{ name: 'lean-bg', artifact: lean, bg: true, lean: true }, { name: 'full-bg', artifact: full, bg: true, lean: false }, { name: 'lean-nobg', artifact: lean, bg: false, lean: true }].filter((m) => only === 'all' || m.name.startsWith(only));
  const runs = [];
  for (const m of matrix) {
    if (!m.artifact || !fs.existsSync(path.join(m.artifact, 'index.html'))) { console.error(`skip ${m.name}: artifact missing`); runs.push({ name: m.name, skipped: 'NOT RUN: artifact missing' }); continue; }
    console.error(`run ${m.name}`); runs.push(await runOne({ ...m, runDir: out, pw }));
  }
  const done = runs.filter((r) => r.cases);
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ runs }, null, 2)); fs.writeFileSync(path.join(out, 'summary.md'), summaryMd(done));
  console.log(out);
  for (const r of done) console.log(r.name, Object.entries(r.cases).map(([k, v]) => `${k}=${v.status}`).join(' '));
  process.exit(done.some((r) => Object.values(r.cases).some((c) => c.status === 'FAIL')) ? 1 : 0);
}
