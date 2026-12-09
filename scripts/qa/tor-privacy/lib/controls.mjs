// Detector controls. None of these runs counts as a qualification pass; mutation runs deliberately break the proxy setup
// in a CONTROL-ONLY profile to prove the strace detector (and the CSP console reader) would catch a real leak.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSocksObserver } from './socks-observer.mjs';
import { startStaticServer } from './static-server.mjs';
import { launchBrowser, readPrefs, clearPrefs } from './tor-browser.mjs';
import { createPageDriver } from './page-driver.mjs';
import { readCspConsole, resetConsole, summariseStrace, straceCases } from './level-run.mjs';
import { syntheticOnion, classifySocks, straceBaselineKey } from './util.mjs';

const TESTNET_IP = '203.0.113.7'; // RFC 5737 documentation address: never routable
const nav = async (wd, url, ms = 9000) => { try { await wd.url(url, ms); } catch { /* load may time out or fail by design */ } };
const base = (id, kind, extra) => ({ id, kind, countedAsQualificationPass: false, ...extra });

async function withBrowser(opts, fn) {
  const so = await startSocksObserver({ allow: opts.allow ?? {} });
  let tb;
  try {
    tb = await launchBrowser({ kind: opts.kind, install: opts.install, level: opts.kind === 'tor-browser' ? opts.level : null, socksPort: so.port, runDir: opts.runDir, label: opts.label, mutations: opts.mutations ?? {}, restorePrefs: opts.plan?.setToDefault ?? {} });
    if (opts.plan?.clearAfterStart?.length) await clearPrefs(tb.wd, opts.plan.clearAfterStart);
    const out = await fn({ tb, so, P: createPageDriver(tb.wd) });
    await tb.close();
    const strace = summariseStrace(tb.stracePath, new Set([...tb.allowedPorts, ...(opts.extraPorts ?? [])]), opts.label, { socksPort: so.port });
    return { out, strace, socks: so.records.map((r) => ({ ...r })) };
  } finally { await tb?.close().catch(() => {}); await so.close(); }
}

/**
 * The SAME evaluation the qualification run uses for TB-DIRECT/TB-DNS (FF-*), applied to one control profile's trace:
 * {DIRECT: status, DNS: status}.
 */
export const traceCaseStatuses = ({ kind, strace, baseline = [] }) => Object.fromEntries(straceCases({ prefix: kind === 'tor-browser' ? 'TB' : 'FF', summaries: [strace], baseline, tor: kind === 'tor-browser' }).map((c) => [c.id.split('-')[1], c.status]));
const freshFindings = (findings, baseline) => { const k = new Set(baseline.map(straceBaselineKey)); return findings.filter((f) => !k.has(straceBaselineKey(f))); };
/** Verdicts of the strace detector controls (pure, unit-tested). A detector is shown to work only through the case statuses. */
export function proxiedControlVerdict({ kind, strace, socks, target = TESTNET_IP, baseline = [] }) {
  const viaSocks = socks.filter((s) => s.host === target); const cs = traceCaseStatuses({ kind, strace, baseline }); const fresh = freshFindings(strace.findings, baseline);
  return { viaSocks, cs, fresh, result: viaSocks.length > 0 && fresh.length === 0 && cs.DIRECT === 'PASS' && cs.DNS === 'PASS' ? 'NOT FLAGGED (correct)' : 'UNEXPECTED' };
}
export function directControlVerdict({ kind, strace, target = TESTNET_IP, baseline = [] }) {
  const hit = freshFindings(strace.findings, baseline).filter((f) => f.ip === target && f.kind === 'direct-connection'); const cs = traceCaseStatuses({ kind, strace, baseline });
  return { hit, cs, result: hit.length && cs.DIRECT === 'FAIL' ? 'DETECTED (detector works)' : 'NOT DETECTED' };
}
export function dnsControlVerdict({ kind, strace, baseline = [] }) {
  const dns = strace.findings.filter((f) => f.kind === 'dns'); const dnsFresh = freshFindings(dns, baseline); const cs = traceCaseStatuses({ kind, strace, baseline });
  // strace sees no payload (-s 0): when the idle browser already sends DNS to the same resolver (plain Firefox), a port-53
  // finding cannot be attributed to the mutation, so it proves nothing about the detector.
  return { dns, dnsFresh, cs, result: dnsFresh.length && cs.DNS === 'FAIL' ? 'DETECTED (detector works)' : dns.length ? 'NOT DISCRIMINATING: the same DNS destination is in the idle-browser baseline (the browser resolves names itself); strace cannot attribute a lookup to the page' : 'NOT DETECTED' };
}

export async function runControls({ install, kind = 'tor-browser', level = 'Standard', plan = null, baseline = [], runDir, log }) {
  // plain Firefox makes its own direct connections even when idle (see the idle baseline): they are not the page and not the mutation
  const fresh = (fs) => freshFindings(fs, baseline);
  const controls = [];
  // 1. CSP console reader positive control (synthetic page with a restrictive CSP and deliberate violations)
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torqa-csp-')); const onion = syntheticOnion(0x41);
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; img-src \'self\'; style-src \'self\'; script-src \'self\'"><title>csp control</title><img src="https://blocked.torqa-synthetic.example/x.png"><link rel="stylesheet" href="https://blocked.torqa-synthetic.example/a.css"><script>window.__inlineRan=1</script><p>control</p>');
    const st = await startStaticServer({ root: dir });
    try {
      const r = await withBrowser({ install, kind, level, plan, runDir, label: 'control-csp', allow: { [`${onion}:80`]: { host: '127.0.0.1', port: st.port } }, extraPorts: [st.port] }, async ({ tb, P }) => {
        await resetConsole(tb.wd); await tb.wd.url(`http://${onion}/`); await P.sleep(2500);
        return { violations: await readCspConsole(tb.wd), inlineScriptRan: await tb.wd.execute('return window.__inlineRan===1') };
      });
      const blockedReq = r.socks.filter((s) => s.host.includes('blocked.torqa-synthetic')).length;
      const ok = r.out.violations.length > 0 && !r.out.inlineScriptRan && blockedReq === 0;
      controls.push(base('CTRL-CSP-DETECTOR', 'positive-control', { expected: 'CSP violations visible in console reader; inline script blocked; no request to the blocked host', observed: { violations: r.out.violations.length, sample: r.out.violations[0] ?? null, inlineScriptRan: r.out.inlineScriptRan, socksToBlockedHost: blockedReq }, result: ok ? 'DETECTOR WORKS' : 'DETECTOR NOT PROVEN' }));
    } catch (e) { controls.push(base('CTRL-CSP-DETECTOR', 'positive-control', { result: 'BLOCKED', error: String(e.message).slice(0, 300) })); } finally { await st.close(); fs.rmSync(dir, { recursive: true, force: true }); }
    log(`control CTRL-CSP-DETECTOR: ${controls.at(-1).result}`);
  }
  // 2. negative control: a proxied navigation to a non-origin IP is refused by the observer and NOT flagged by strace
  try {
    const r = await withBrowser({ install, kind, level, plan, runDir, label: 'control-proxied' }, async ({ tb }) => { await nav(tb.wd, `http://${TESTNET_IP}:81/`); await new Promise((x) => setTimeout(x, 1500)); return {}; });
    const v = proxiedControlVerdict({ kind, strace: r.strace, socks: r.socks, baseline });
    controls.push(base('CTRL-PROXIED-NOT-FLAGGED', 'negative-control', { expected: 'connect to a non-origin host goes through SOCKS (refused) and strace reports zero direct-connection/DNS findings', observed: { socksRecordsForTarget: v.viaSocks.map((s) => `${s.host}:${s.port} ${s.decision}`), straceFindings: r.strace.findings.length, straceFindingsNotInIdleBaseline: v.fresh.length, straceDestinations: r.strace.destinationsSeen, browserSocksConnects: r.strace.browserSocksConnects, caseStatusesInThisProfile: v.cs }, result: v.result }));
  } catch (e) { controls.push(base('CTRL-PROXIED-NOT-FLAGGED', 'negative-control', { result: 'BLOCKED', error: String(e.message).slice(0, 300) })); }
  log(`control CTRL-PROXIED-NOT-FLAGGED: ${controls.at(-1).result}`);
  // 3a. attempted mutation: Tor Browser enforces its proxy, so network.proxy.type=0 is ineffective (recorded as an observation)
  try {
    const r = await withBrowser({ install, kind, level, plan, runDir, label: 'control-MUTATION-proxytype0', mutations: { 'network.proxy.type': 0 } }, async ({ tb }) => {
      const pref = (await readPrefs(tb.wd, ['network.proxy.type']))['network.proxy.type'];
      await nav(tb.wd, `http://${TESTNET_IP}:81/`); await new Promise((x) => setTimeout(x, 1500)); return { proxyTypeAfterStart: pref };
    });
    controls.push(base('CTRL-MUTATION-PROXY-TYPE-0', 'mutation', { label: 'MUTATION attempt (network.proxy.type=0 in user.js), CONTROL-ONLY', expected: 'would let traffic bypass the proxy', observed: { proxyTypeAfterStart: r.out.proxyTypeAfterStart, socksRecordsForTarget: r.socks.filter((s) => s.host === TESTNET_IP).length, straceFindings: r.strace.findings.length }, result: kind === 'firefox-esr' ? (fresh(r.strace.findings).length ? 'DETECTED (detector works; plain Firefox honours proxy.type=0)' : 'NOT DETECTED') : (r.out.proxyTypeAfterStart === 1 && r.strace.findings.length === 0 ? 'INEFFECTIVE: Tor Browser forced network.proxy.type back to 1 and kept using the SOCKS proxy (observation, not a detector test)' : 'UNEXPECTED') }));
  } catch (e) { controls.push(base('CTRL-MUTATION-PROXY-TYPE-0', 'mutation', { result: 'BLOCKED', error: String(e.message).slice(0, 300) })); }
  log(`control CTRL-MUTATION-PROXY-TYPE-0: ${controls.at(-1).result}`);
  // 3b. MUTATION: exempt the target from the proxy (network.proxy.no_proxies_on) -> the direct connection MUST be flagged
  try {
    const r = await withBrowser({ install, kind, level, plan, runDir, label: 'control-MUTATION-direct', mutations: { 'network.proxy.no_proxies_on': TESTNET_IP } }, async ({ tb }) => { await nav(tb.wd, `http://${TESTNET_IP}:81/`); await new Promise((x) => setTimeout(x, 1500)); return {}; });
    const v = directControlVerdict({ kind, strace: r.strace, baseline });
    controls.push(base('CTRL-MUTATION-DIRECT-CONNECT', 'mutation', { label: `MUTATION (network.proxy.no_proxies_on=${TESTNET_IP}), CONTROL-ONLY, never a qualification result`, expected: `strace flags a direct connect to ${TESTNET_IP}; the DIRECT case (TB-DIRECT / FF-DIRECT) evaluates to FAIL in this control profile`, observed: { findings: r.strace.findings.map((f) => `${f.kind} ${f.ip}:${f.port}`), socksRecordsForTarget: r.socks.filter((s) => s.host === TESTNET_IP).length, caseStatusesInThisProfile: v.cs }, result: v.result }));
  } catch (e) { controls.push(base('CTRL-MUTATION-DIRECT-CONNECT', 'mutation', { result: 'BLOCKED', error: String(e.message).slice(0, 300) })); }
  log(`control CTRL-MUTATION-DIRECT-CONNECT: ${controls.at(-1).result}`);
  // 4. MUTATION: proxy exemption for one host + DNS enabled -> a port-53 destination MUST be flagged as DNS
  try {
    const host = 'dns-control.torqa-synthetic.example';
    const r = await withBrowser({ install, kind, level, plan, runDir, label: 'control-MUTATION-dns', mutations: { 'network.proxy.no_proxies_on': host, 'network.dns.disabled': false } }, async ({ tb }) => { await nav(tb.wd, `https://${host}/`); await new Promise((x) => setTimeout(x, 1500)); return {}; });
    const v = dnsControlVerdict({ kind, strace: r.strace, baseline });
    controls.push(base('CTRL-MUTATION-DNS', 'mutation', { label: 'MUTATION (proxy exemption for one host + network.dns.disabled=false), CONTROL-ONLY, never a qualification result', expected: 'a port-53 destination not present in the idle-browser baseline is flagged as a DNS finding', observed: { findings: r.strace.findings.map((f) => `${f.kind} ${f.ip}:${f.port}`), dnsFindingsNotInIdleBaseline: v.dnsFresh.length, caseStatusesInThisProfile: v.cs }, result: v.result }));
  } catch (e) { controls.push(base('CTRL-MUTATION-DNS', 'mutation', { result: 'BLOCKED', error: String(e.message).slice(0, 300) })); }
  log(`control CTRL-MUTATION-DNS: ${controls.at(-1).result}`);
  for (const c of controls) { c.browser = kind; c.level = kind === 'tor-browser' ? level : 'n/a (Firefox has no security levels)'; }
  return controls;
}
