// Runs the whole case list for one Tor Browser security level (fresh profile, fresh observer + static server) and
// returns the report slice for that level. Also provides the CSP-violation reader and strace summarisation.
import fs from 'node:fs';
import { startSocksObserver } from './socks-observer.mjs';
import { startStaticServer } from './static-server.mjs';
import { launchBrowser, readPrefs, LEVELS } from './tor-browser.mjs';
import { summarisePrefDiff } from './pref-diff.mjs';
import { startTlsRpcServer, PAGES_HOST, RPC_HOST, PAGES_MOUNT } from './tls-fixture.mjs';
import { createPageDriver } from './page-driver.mjs';
import { parseStrace, classifyDestinations } from './strace-parser.mjs';
import { classifySocks, redact, straceBaselineKey } from './util.mjs';
import * as C from './cases.mjs';

export const BASE_CASES = ['PREFS', 'LOAD', 'ASSETS', 'CSP', 'CSP-RESTORE', 'NAV', 'INVOICE', 'IMPORT', 'QR', 'QR-DECODE', 'QR-IMAGE', 'BACKUP', 'RESTORE', 'OFFLINE', 'WALLET', 'UNSUPPORTED', 'LOCK', 'RPC-CONSENT', 'IDLE', 'DIRECT', 'DNS'];
/** Cases decided from the strace trace after the browser exited (not from page steps). */
export const TRACE_CASES = Object.freeze(['DIRECT', 'DNS']);
export const caseIds = (prefix = 'TB') => BASE_CASES.map((c) => `${prefix}-${c}`);
export const CASE_IDS = caseIds('TB');
export const ORIGINS = Object.freeze(['onion', 'pages-https', 'localhost']);

/** Reads CSP violation messages Firefox logged to the browser console (chrome context), since the last reset. */
export async function readCspConsole(wd) {
  await wd.setContext('chrome');
  try {
    return await wd.execute(`return Services.console.getMessageArray().filter(m=>{const s=(m.category||'')+' '+(m.errorMessage||m.message||''); return /^CSP|Content-Security-Policy|Content Security Policy/i.test(s)}).map(m=>({category:m.category||null,message:String(m.errorMessage||m.message).slice(0,240)}))`);
  } finally { await wd.setContext('content'); }
}
export async function resetConsole(wd) { await wd.setContext('chrome'); try { await wd.execute('Services.console.reset(); return true'); } finally { await wd.setContext('content'); } }

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/**
 * opts.socksPort: the session's SOCKS observer port. Only the browser connects there (geckodriver talks to Marionette, never to
 * SOCKS), so browserSocksConnects > 0 is the positive evidence that strace followed the BROWSER tree, not just geckodriver.
 */
export function summariseStrace(stracePath, allowedPorts, label, { socksPort = null } = {}) {
  let text = ''; let traceStatus = 'ok'; let traceError = null;
  if (!stracePath || !fs.existsSync(stracePath)) traceStatus = 'missing';
  else { try { text = fs.readFileSync(stracePath, 'utf8'); } catch (e) { traceStatus = 'unreadable'; traceError = String(e.message).slice(0, 120); } }
  const dests = parseStrace(text);
  const { findings, allowed } = classifyDestinations(dests, allowedPorts);
  const browserSocksConnects = socksPort == null ? null : dests.filter((d) => LOOPBACK.has(d.ip) && d.port === socksPort).length;
  return { session: label, traceStatus, ...(traceError ? { traceError } : {}), destinationsSeen: dests.length, loopbackAllowed: allowed, socksPort, browserSocksConnects, findings };
}

/**
 * SOCKS record classification options for one level run. Tor Browser: by first-party isolation key ({}). Firefox ESR (no key):
 * app hosts by destination, browser-internal only for an exact idle-baseline host:port, everything else unattributed (QA-EVID-05).
 */
export function socksClassifierOpts({ tor, appHosts, idleBaseline = null }) {
  return tor ? {} : { unkeyed: true, appHosts: [...appHosts], baselineDestinations: new Set(idleBaseline?.socksDestinations ?? []) };
}

/**
 * TB-DIRECT / TB-DNS (FF-DIRECT / FF-DNS) from per-session strace summaries (summariseStrace output).
 *  - FAIL: a finding (direct-connection or loopback-unlisted -> DIRECT; dns -> DNS) that is not in the idle-browser baseline.
 *  - BLOCKED: any session has no readable trace, the trace holds no destination at all, or the trace shows no connect to the
 *    session's SOCKS observer port (geckodriver's own Marionette connects do not prove the BROWSER tree was traced; only the
 *    browser talks to SOCKS), or Firefox has no idle baseline to subtract.
 *  - BLOCKED (Tor Browser): a session finding was only "explained" by the idle baseline. Every Tor Browser connection must go
 *    through SOCKS, so a non-empty Tor Browser baseline cannot be subtracted to reach a PASS (it would mask the same kind of
 *    traffic from the page, matched only by kind, port and /16).
 *  - PASS only when every session has a usable trace and no un-baselined finding of that kind. Never NOT APPLICABLE.
 */
export function straceCases({ prefix = 'TB', summaries = [], baseline = null, tor = prefix === 'TB' } = {}) {
  const base = new Set((baseline ?? []).map(straceBaselineKey));
  const unusable = summaries.length === 0 ? ['no strace summary available'] : summaries.flatMap((s) => (s.traceStatus && s.traceStatus !== 'ok' ? [`${s.session}: strace output ${s.traceStatus}`]
    : s.destinationsSeen === 0 ? [`${s.session}: strace output holds no destination (trace not effective)`]
      : s.browserSocksConnects == null ? [`${s.session}: SOCKS observer port unknown, cannot show that strace followed the browser process tree`]
        : s.browserSocksConnects === 0 ? [`${s.session}: strace shows no connect to the SOCKS observer port ${s.socksPort}, so the browser process tree was not shown to be traced`] : []));
  const noBaseline = !tor && baseline == null;
  const mk = (suffix, kinds, what) => {
    const all = summaries.flatMap((s) => s.findings.filter((f) => kinds.includes(f.kind)).map((f) => ({ session: s.session, kind: f.kind, ip: f.ip, port: f.port, syscall: f.syscall, inIdleBaseline: base.has(straceBaselineKey(f)) })));
    const fresh = all.filter((f) => !f.inIdleBaseline);
    const baselined = all.filter((f) => f.inIdleBaseline);
    const evidence = { sessions: summaries.map((s) => ({ session: s.session, traceStatus: s.traceStatus ?? 'ok', destinationsSeen: s.destinationsSeen, loopbackAllowed: s.loopbackAllowed, browserSocksConnects: s.browserSocksConnects ?? null })), findings: all, findingsNotInIdleBaseline: fresh, idleBaselineFindings: (baseline ?? []).length, ...(tor && (baseline ?? []).length ? { baselineNote: 'Tor Browser idle baseline is not empty: Tor Browser itself made direct/DNS traffic while idle' } : {}) };
    let status; let reason;
    if (fresh.length) { status = 'FAIL'; reason = `strace saw ${fresh.length} ${what} not present in the idle-browser baseline: ${fresh.slice(0, 4).map((f) => `${f.ip}:${f.port}`).join(', ')}`; }
    else if (unusable.length) { status = 'BLOCKED'; reason = `cannot prove absence of ${what}: ${unusable.join('; ')}`; }
    else if (noBaseline) { status = 'BLOCKED'; reason = `no idle-browser baseline available to attribute ${what}`; }
    else if (tor && baselined.length) { status = 'BLOCKED'; reason = `strace saw ${baselined.length} ${what} that match only the (non-empty) Tor Browser idle baseline: ${baselined.slice(0, 4).map((f) => `${f.ip}:${f.port}`).join(', ')}; Tor Browser must make none, so page-caused traffic of the same kind cannot be excluded`; }
    else { status = 'PASS'; reason = `strace of every browser session (${summaries.map((s) => s.session).join(', ')}) shows no ${what} beyond the idle-browser baseline (${all.length} baselined)`; }
    return { id: `${prefix}-${suffix}`, status, evidence, reason };
  };
  return [mk('DIRECT', ['direct-connection', 'loopback-unlisted'], 'direct connection (or loopback connect to an unlisted port)'), mk('DNS', ['dns'], 'DNS (port 53) traffic')];
}

/**
 * Plain Firefox has no isolation key: a FAIL driven by 'unattributed' SOCKS records (destination not in the idle baseline) stays a
 * FAIL (fail closed) but its reason must not claim a proven app connection. Appends the qualifier when such records are in the evidence.
 */
export function qualifyUnattributed(result) {
  if (result?.status !== 'FAIL') return result;
  const n = (JSON.stringify(result.evidence ?? {}).match(/\[unattributed\]/g) ?? []).length;
  return n ? { ...result, reason: `${result.reason} [includes ${n} unattributed SOCKS connection(s): plain Firefox has no isolation key and the destination was not seen in the idle-browser baseline, so this may be Firefox background traffic; failed closed, not proof that the app connected]` } : result;
}

const statusOf = async (id, fn) => {
  try { return await fn(); } catch (e) {
    return { status: 'BLOCKED', evidence: {}, reason: `expected UI state not reached or driver error: ${String(e.message).slice(0, 300)}` };
  }
};

/**
 * One browser run: {kind: 'tor-browser'|'firefox-esr', level (Tor Browser only), origin: 'onion'|'pages-https'|'localhost'}.
 * pki: result of createTestPki() for pages-https. plan: pref restore plan (probePrefPlan). Fresh profile, observer and servers per call.
 */
export async function runLevel({ kind = 'tor-browser', level = 'Standard', origin = 'onion', artifactProfile = 'lean', install, artifact, onion, runDir, log, plan = null, pki = null, idleBaseline = null }) {
  const t0 = Date.now(); const tor = kind === 'tor-browser'; const PFX = tor ? 'TB' : 'FF'; const levelName = tor ? level : 'Firefox ESR (no levels)';
  const st = origin === 'pages-https'
    ? await startStaticServer({ root: artifact, tls: pki.leaves[PAGES_HOST], mountPath: PAGES_MOUNT })
    : await startStaticServer({ root: artifact });
  const rpc = origin === 'pages-https' ? await startTlsRpcServer({ tls: pki.leaves[RPC_HOST], allowOrigin: `https://${PAGES_HOST}` }) : null;
  const O = origin === 'pages-https' ? { host: PAGES_HOST, port: 443, base: `https://${PAGES_HOST}${PAGES_MOUNT}`, hostHeader: PAGES_HOST }
    : origin === 'localhost' ? { host: 'localhost', port: st.port, base: `http://localhost:${st.port}`, hostHeader: `localhost:${st.port}` }
      : { host: onion, port: 80, base: `http://${onion}`, hostHeader: onion };
  if (origin === 'localhost' && tor) throw new Error('the localhost origin is only run with Firefox ESR');
  const allow = { [`${O.host}:${O.port}`]: { host: '127.0.0.1', port: st.port } };
  if (rpc) allow[`${RPC_HOST}:443`] = { host: '127.0.0.1', port: rpc.port };
  const so = await startSocksObserver({ allow });
  // Firefox has no isolation key: only exact host:port seen in the idle-browser probe is browser-internal (QA-EVID-05)
  const cls = socksClassifierOpts({ tor, appHosts: [O.host, RPC_HOST], idleBaseline });
  const sessions = []; const cases = []; const straceFindings = []; const secrets = [C.PASSPHRASE];
  let tb;
  const id = (c) => `${PFX}-${c}`;
  const add = (c, r0) => { const r = tor ? r0 : qualifyUnattributed(r0); cases.push({ id: id(c), ...r }); log(`  ${levelName}/${origin} ${id(c)}: ${r.status}${r.reason ? ' - ' + r.reason.slice(0, 120) : ''}`); };
  const launch = (label) => launchBrowser({ kind, install, level: tor ? level : null, socksPort: so.port, runDir, label: `${label}-${origin}-${tor ? level : 'ff'}`, plan, trustCaDerB64: pki?.caDerBase64 ?? null, trustLeavesDerB64: pki ? Object.fromEntries(Object.entries(pki.leaves).map(([h, v]) => [h, v.derBase64])) : {} });
  try {
    tb = await launch('main');
    sessions.push({ label: 'main', tb });
    const prefs = tb.prefs; const expected = tor ? LEVELS[level] : null;
    const ctx = { kind, level, origin, artifactProfile, onion: O.host, appPort: O.port, base: O.base, hostHeader: O.hostHeader, appKeys: [O.host], cls, tb, wd: tb.wd, P: createPageDriver(tb.wd), so, st, rpc, allow, state: {}, runDir };
    const pd = summarisePrefDiff(tb.prefDiff);
    add('PREFS', { status: pd.verdict, evidence: { counts: pd.counts, restoredToDefaultBranchValue: Object.keys(tb.restoredPrefs).sort(), clearedBecauseNoDefaultExists: tb.clearedPrefs, securityResidual: pd.securityResidual, caImported: tb.caImported }, reason: pd.verdict === 'PASS' ? 'no security/permission/privacy/fingerprinting/JS/NoScript pref differs from the browser default branch after start (remaining differences are automation, Tor Browser level-managed or bookkeeping; see prefDiff table)' : `${pd.securityResidual.length} security-relevant pref(s) still differ from the default branch: harness FAIL` });
    // Tor Browser's own verdict: security_custom=true means the controlled prefs do not (yet) match the slider level.
    const levelOk = !tor || (prefs['browser.security_level.security_slider'] === expected && prefs['browser.security_level.security_custom'] === false);
    const ALL = BASE_CASES.filter((c) => c !== 'PREFS' && !TRACE_CASES.includes(c));
    if (!levelOk) {
      for (const c of ALL) add(c, { status: 'BLOCKED', evidence: { slider: prefs['browser.security_level.security_slider'], securityCustom: prefs['browser.security_level.security_custom'], wanted: expected }, reason: 'the requested security level did not take effect (slider mismatch or Tor Browser reports a custom level); not forcing dependent prefs' });
    } else {
      await resetConsole(tb.wd);
      if (level === 'Safest' && tor) {
        const ev = await statusOf('TB-LOAD', async () => ({ status: 'PASS', evidence: await C.caseSafest(ctx), reason: '' }));
        const e = ev.evidence ?? {};
        const idx = e.pages?.['/'];
        const fallbackShown = !!idx && !idx.error && idx.navButtons === 0 && (idx.text?.length ?? 0) > 0;
        // PASS needs evidence: every document rendered (title, no read error) and the no-JavaScript fallback is visible
        const docsOk = ['/', '/help.html', '/privacy.html'].every((p) => e.pages?.[p] && !e.pages[p].error && e.pages[p].title);
        const loadStatus = ev.status !== 'PASS' ? ev.status : docsOk && fallbackShown ? 'PASS' : 'FAIL';
        add('LOAD', { status: loadStatus, evidence: { ...e, javascriptEnabledPrefReadback: prefs['javascript.enabled'], scriptBlockingNote: 'at Safest Tor Browser blocks page scripts through NoScript; the javascript.enabled pref is left untouched', jsDisabledOutcome: fallbackShown ? 'app did not start; static fallback text visible' : 'app did not start; no fallback text visible' }, reason: loadStatus === 'FAIL' ? 'at Safest a document did not render or the no-JavaScript fallback text was not visible' : loadStatus !== 'PASS' ? ev.reason : 'COMPATIBILITY OUTCOME at Safest (JavaScript disabled): documents load and the app cannot run; this is not a pass of any app feature' });
        const requestsOk = !(e.scriptsRequested?.length) && !(e.appSocksViolations?.length) && (e.staticPaths ?? []).every((p) => p.endsWith(' 200'));
        add('ASSETS', { status: requestsOk ? 'PASS' : 'FAIL', evidence: { appSocksViolations: e.appSocksViolations, staticPaths: e.staticPaths, scriptsRequested: e.scriptsRequested, stylesheetsRequested: e.cssRequested }, reason: requestsOk ? 'only same-origin static documents, stylesheets and images were requested; no script was fetched (blocked before request) and no connection left the app origin' : 'unexpected requests at Safest' });
        for (const c of ALL.filter((x) => !['LOAD', 'ASSETS', 'CSP'].includes(x))) add(c, { status: 'NOT APPLICABLE', evidence: {}, reason: 'JavaScript is disabled at Safest, the app cannot run (expected); recorded as a compatibility outcome' });
      } else {
        add('LOAD', await statusOf('TB-LOAD', () => C.caseLoad(ctx)));
        add('ASSETS', await statusOf('TB-ASSETS', () => C.caseAssets(ctx)));
        add('NAV', await statusOf('TB-NAV', () => C.caseNav(ctx)));
        const ir = await statusOf('TB-INVOICE', () => C.caseInvoiceAndQr(ctx));
        if (ir.status) { add('INVOICE', ir); add('QR', { ...ir, status: 'BLOCKED', reason: 'invoice flow did not complete: ' + ir.reason }); } else { add('INVOICE', ir.invoice); add('QR', ir.qr); }
        add('QR-DECODE', await statusOf('TB-QR-DECODE', () => C.caseQrDecode(ctx)));
        add('QR-IMAGE', await statusOf('TB-QR-IMAGE', () => C.caseQrImage(ctx)));
        add('IMPORT', await statusOf('TB-IMPORT', () => C.caseImport(ctx)));
        add('BACKUP', await statusOf('TB-BACKUP', () => C.caseBackup(ctx)));
        add('IDLE', await statusOf('TB-IDLE', () => C.caseIdle(ctx)));
        // restore in a NEW clean profile (second launch, same observer)
        if (!ctx.state.backupPath) { add('RESTORE', { status: 'BLOCKED', evidence: {}, reason: 'no backup file' }); add('CSP-RESTORE', { status: 'BLOCKED', evidence: {}, reason: 'no restore session' }); }
        else {
          let tb2;
          try {
            tb2 = await launch('restore');
            sessions.push({ label: 'restore', tb: tb2 });
            const ctx2 = { ...ctx, tb: tb2, wd: tb2.wd, P: createPageDriver(tb2.wd), state: {} };
            await resetConsole(tb2.wd);
            const r = await statusOf('TB-RESTORE', () => C.caseRestore(ctx2, ctx.state.backupPath, ctx.state.backupMeta));
            r.evidence = { ...r.evidence, secondProfileSecurityLevel: tb2.prefs['browser.security_level.security_slider'], secondProfileSecurityCustom: tb2.prefs['browser.security_level.security_custom'], secondProfileRestartedToApplyLevel: tb2.restartedToApplyLevel, secondProfilePrefsVerdict: summarisePrefDiff(tb2.prefDiff).verdict };
            if (r.status === 'PASS' && tor && tb2.prefs['browser.security_level.security_custom'] !== false) Object.assign(r, { status: 'BLOCKED', reason: 'second profile is not at a clean preset level (security_custom is not false)' });
            add('RESTORE', r);
            // CSP in the restore profile: same reader, covers the loads and the keystore import in the second profile
            add('CSP-RESTORE', await statusOf('TB-CSP-RESTORE', () => cspCase(ctx2, artifact, st, level, tor)));
          } catch (e) { add('RESTORE', { status: 'BLOCKED', evidence: {}, reason: `second profile could not start: ${String(e.message).slice(0, 200)}` }); add('CSP-RESTORE', { status: 'BLOCKED', evidence: {}, reason: 'restore session did not start' }); } finally { await tb2?.close(); }
        }
        add('OFFLINE', await statusOf('TB-OFFLINE', () => C.caseOffline(ctx)));
        add('WALLET', await statusOf('TB-WALLET', () => C.caseWallet(ctx)));
        add('UNSUPPORTED', await statusOf('TB-UNSUPPORTED', () => C.caseUnsupported(ctx)));
        add('LOCK', await statusOf('TB-LOCK', () => C.caseLock(ctx)));
        add('RPC-CONSENT', await statusOf('TB-RPC-CONSENT', () => C.caseRpcConsent(ctx)));
      }
      // CSP last: covers every view visited above
      add('CSP', await statusOf('TB-CSP', () => cspCase(ctx, artifact, st, level, tor)));
    }
    const prefsAfter = await readPrefs(tb.wd).catch(() => prefs);
    await tb.close();
    // the static server is reached only by the observer (untraced harness process); a browser connect to it would bypass SOCKS
    for (const s of sessions) straceFindings.push(summariseStrace(s.tb.stracePath, s.tb.allowedPorts, s.label, { socksPort: so.port }));
    for (const c of straceCases({ prefix: PFX, summaries: straceFindings, baseline: idleBaseline?.straceFindings ?? null, tor })) add(c.id.slice(PFX.length + 1), c);
    const consented = new Set(ctx.state.consentedSeqs ?? []);
    const socks = so.records.map((r) => ({ ...r, class: classifySocks(r, ctx.appKeys, cls), ...(consented.has(r.seq) ? { note: 'explicit in-app RPC Test (RPC-CONSENT positive control)' } : {}) }));
    return { kind, level: levelName, origin, base: O.base, prefs: prefsAfter, prefsAtStart: prefs, restartedToApplyLevel: tb.restartedToApplyLevel, prefDiff: pd, prefDiffRestoreSession: sessions[1] ? summarisePrefDiff(sessions[1].tb.prefDiff) : null, environmentTrustAugmentation: pki ? { what: 'synthetic test CA import into the throw-away test profile only (nsIX509CertDB.addCertFromBase64, trust C,,); see imported.method for what was actually possible', notASecurityLevelChange: true, production: "GitHub's real certificate", imported: tb.caImported } : null, browserVersion: tb.version, cases: reorder(cases, PFX), socks, staticRequests: st.requests.map((r) => ({ ...r })), rpcServerRequests: rpc?.requests.map((r) => ({ ...r })) ?? null, straceFindings, socksSummary: summarise(socks, O.host, O.port), runtimeMs: Date.now() - t0, downloads: sessions.map((s) => ({ session: s.label, files: fs.readdirSync(s.tb.downloadDir) })) };
  } finally {
    for (const s of sessions) await s.tb.close().catch(() => {});
    await so.close(); await st.close(); await rpc?.close();
  }
}

/** CSP console check shared by the main and restore sessions. */
async function cspCase(ctx, artifact, st, level, tor) {
  const index = fs.readFileSync(`${artifact}/index.html`, 'utf8');
  const metas = [...index.matchAll(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/gi)].map((m) => m[0]);
  const viol = await readCspConsole(ctx.tb.wd);
  const ev = { metaCspInIndexHtml: metas.length === 1, metaCsp: metas[0]?.slice(0, 400) ?? null, consoleCspViolations: viol, httpHeaderCspSent: false, note: 'artifact is served GitHub-Pages-like: CSP is a <meta> tag, no HTTP header' };
  if (tor && level === 'Safest') return { status: 'NOT APPLICABLE', evidence: ev, reason: 'JavaScript disabled; no app code ran to violate or be restricted by the CSP' };
  if (metas.length !== 1) return { status: 'FAIL', evidence: ev, reason: 'CSP meta tag missing or duplicated' };
  if (viol.length) return { status: 'FAIL', evidence: ev, reason: `${viol.length} CSP violation message(s) in the browser console` };
  return { status: 'PASS', evidence: ev, reason: 'CSP meta present; zero CSP violations logged across all visited views (detector proven by the csp control)' };
}
const reorder = (cases, pfx = 'TB') => caseIds(pfx).map((id) => cases.find((c) => c.id === id)).filter(Boolean).map((c) => JSON.parse(redact(JSON.stringify(c), [C.PASSPHRASE])));
export function summarise(socks, onion, port = 80) {
  const by = { app: 0, 'browser-internal': 0, other: 0, unattributed: 0 }; const appOffOrigin = [];
  const consentedRpc = []; const otherKey = [];
  for (const r of socks) {
    by[r.class]++;
    if (r.class === 'app' && !(r.host === onion && r.port === port)) (r.note ? consentedRpc : appOffOrigin).push(`${r.host}:${r.port} (${r.decision})`);
    if (r.class === 'other' || r.class === 'unattributed') otherKey.push(`${r.host}:${r.port} key=${JSON.stringify(r.isolationKey)} [${r.class}] (${r.decision})`); // fails closed (see appViolation)
  }
  return { counts: by, appConnectionsToAnythingExceptOnionOrigin: appOffOrigin, otherIsolationKeyConnections: otherKey, appAttemptsAfterExplicitConsentRefusedByObserver: consentedRpc, browserInternalDestinations: [...new Set(socks.filter((r) => r.class === 'browser-internal').map((r) => `${r.host}:${r.port} (${r.decision})`))] };
}
