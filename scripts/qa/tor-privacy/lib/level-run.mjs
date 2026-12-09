// Runs the whole case list for one Tor Browser security level (fresh profile, fresh observer + static server) and
// returns the report slice for that level. Also provides the CSP-violation reader and strace summarisation.
import fs from 'node:fs';
import { startSocksObserver } from './socks-observer.mjs';
import { startStaticServer } from './static-server.mjs';
import { launchTorBrowser, readPrefs, LEVELS } from './tor-browser.mjs';
import { createPageDriver } from './page-driver.mjs';
import { parseStrace, classifyDestinations } from './strace-parser.mjs';
import { classifySocks, redact } from './util.mjs';
import * as C from './cases.mjs';

export const CASE_IDS = ['TB-LOAD', 'TB-ASSETS', 'TB-CSP', 'TB-NAV', 'TB-INVOICE', 'TB-IMPORT', 'TB-QR', 'TB-BACKUP', 'TB-RESTORE', 'TB-OFFLINE', 'TB-WALLET', 'TB-UNSUPPORTED', 'TB-LOCK', 'TB-RPC-CONSENT'];

/** Reads CSP violation messages Firefox logged to the browser console (chrome context), since the last reset. */
export async function readCspConsole(wd) {
  await wd.setContext('chrome');
  try {
    return await wd.execute(`return Services.console.getMessageArray().filter(m=>{const s=(m.category||'')+' '+(m.errorMessage||m.message||''); return /^CSP|Content-Security-Policy|Content Security Policy/i.test(s)}).map(m=>({category:m.category||null,message:String(m.errorMessage||m.message).slice(0,240)}))`);
  } finally { await wd.setContext('content'); }
}
export async function resetConsole(wd) { await wd.setContext('chrome'); try { await wd.execute('Services.console.reset(); return true'); } finally { await wd.setContext('content'); } }

export function summariseStrace(stracePath, allowedPorts, label) {
  const text = fs.existsSync(stracePath) ? fs.readFileSync(stracePath, 'utf8') : '';
  const dests = parseStrace(text);
  const { findings, allowed } = classifyDestinations(dests, allowedPorts);
  return { session: label, destinationsSeen: dests.length, loopbackAllowed: allowed, findings };
}

const statusOf = async (id, fn) => {
  try { return await fn(); } catch (e) {
    return { status: 'BLOCKED', evidence: {}, reason: `expected UI state not reached or driver error: ${String(e.message).slice(0, 300)}` };
  }
};

export async function runLevel({ level, install, artifact, onion, runDir, log, only }) {
  const t0 = Date.now();
  const st = await startStaticServer({ root: artifact });
  const allow = { [`${onion}:80`]: { host: '127.0.0.1', port: st.port } };
  const so = await startSocksObserver({ allow });
  const sessions = []; const cases = []; const straceFindings = []; const secrets = [C.PASSPHRASE];
  let tb;
  const add = (id, r) => { cases.push({ id, ...r }); log(`  ${level} ${id}: ${r.status}${r.reason ? ' - ' + r.reason.slice(0, 120) : ''}`); };
  try {
    tb = await launchTorBrowser({ install, level, socksPort: so.port, runDir, label: `main-${level}` });
    sessions.push({ label: 'main', tb });
    const prefs = tb.prefs; const expected = LEVELS[level];
    const ctx = { level, onion, tb, wd: tb.wd, P: createPageDriver(tb.wd), so, st, allow, state: {}, runDir };
    // Tor Browser's own verdict: security_custom=true means the controlled prefs do not (yet) match the slider level.
    const levelOk = prefs['browser.security_level.security_slider'] === expected && prefs['browser.security_level.security_custom'] === false;
    if (!levelOk) {
      for (const id of CASE_IDS) add(id, { status: 'BLOCKED', evidence: { slider: prefs['browser.security_level.security_slider'], securityCustom: prefs['browser.security_level.security_custom'], wanted: expected }, reason: 'the requested security level did not take effect (slider mismatch or Tor Browser reports a custom level); not forcing dependent prefs' });
    } else {
      await resetConsole(tb.wd);
      if (level === 'Safest') {
        const ev = await statusOf('TB-LOAD', async () => ({ status: 'PASS', evidence: await C.caseSafest(ctx), reason: '' }));
        const e = ev.evidence ?? {};
        const idx = e.pages?.['/'];
        const fallbackShown = !!idx && !idx.error && idx.navButtons === 0 && (idx.text?.length ?? 0) > 0;
        add('TB-LOAD', { status: ev.status === 'PASS' ? 'PASS' : ev.status, evidence: { ...e, javascriptEnabledPrefReadback: prefs['javascript.enabled'], scriptBlockingNote: 'at Safest Tor Browser blocks page scripts through NoScript; the javascript.enabled pref is left untouched', jsDisabledOutcome: fallbackShown ? 'app did not start; static fallback text visible' : 'app did not start; no fallback text visible' }, reason: 'COMPATIBILITY OUTCOME at Safest (JavaScript disabled): documents load and the app cannot run; this is not a pass of any app feature' });
        const requestsOk = !(e.scriptsRequested?.length) && !(e.appSocksViolations?.length) && (e.staticPaths ?? []).every((p) => p.endsWith(' 200'));
        add('TB-ASSETS', { status: requestsOk ? 'PASS' : 'FAIL', evidence: { appSocksViolations: e.appSocksViolations, staticPaths: e.staticPaths, scriptsRequested: e.scriptsRequested, stylesheetsRequested: e.cssRequested }, reason: requestsOk ? 'only same-origin static documents, stylesheets and images were requested; no script was fetched (blocked before request) and no connection left the onion origin' : 'unexpected requests at Safest' });
        for (const id of CASE_IDS.filter((x) => !['TB-LOAD', 'TB-ASSETS', 'TB-CSP'].includes(x))) add(id, { status: 'NOT APPLICABLE', evidence: {}, reason: 'JavaScript is disabled at Safest, the app cannot run (expected); recorded as a compatibility outcome' });
      } else {
        add('TB-LOAD', await statusOf('TB-LOAD', () => C.caseLoad(ctx)));
        add('TB-ASSETS', await statusOf('TB-ASSETS', () => C.caseAssets(ctx)));
        add('TB-NAV', await statusOf('TB-NAV', () => C.caseNav(ctx)));
        const ir = await statusOf('TB-INVOICE', () => C.caseInvoiceAndQr(ctx));
        if (ir.status) { add('TB-INVOICE', ir); add('TB-QR', { ...ir, status: 'BLOCKED', reason: 'invoice flow did not complete: ' + ir.reason }); } else { add('TB-INVOICE', ir.invoice); add('TB-QR', ir.qr); }
        add('TB-IMPORT', await statusOf('TB-IMPORT', () => C.caseImport(ctx)));
        add('TB-BACKUP', await statusOf('TB-BACKUP', () => C.caseBackup(ctx)));
        // restore in a NEW clean profile (second Tor Browser launch, same observer)
        if (!ctx.state.backupPath) add('TB-RESTORE', { status: 'BLOCKED', evidence: {}, reason: 'no backup file' });
        else {
          let tb2;
          try {
            tb2 = await launchTorBrowser({ install, level, socksPort: so.port, runDir, label: `restore-${level}` });
            sessions.push({ label: 'restore', tb: tb2 });
            const ctx2 = { ...ctx, tb: tb2, wd: tb2.wd, P: createPageDriver(tb2.wd), state: {} };
            const r = await statusOf('TB-RESTORE', () => C.caseRestore(ctx2, ctx.state.backupPath, ctx.state.backupMeta));
            r.evidence = { ...r.evidence, secondProfileSecurityLevel: tb2.prefs['browser.security_level.security_slider'], secondProfileSecurityCustom: tb2.prefs['browser.security_level.security_custom'], secondProfileRestartedToApplyLevel: tb2.restartedToApplyLevel };
            if (r.status === 'PASS' && tb2.prefs['browser.security_level.security_custom'] !== false) Object.assign(r, { status: 'BLOCKED', reason: 'second profile is not at a clean preset level (security_custom is not false)' });
            add('TB-RESTORE', r);
          } catch (e) { add('TB-RESTORE', { status: 'BLOCKED', evidence: {}, reason: `second profile could not start: ${String(e.message).slice(0, 200)}` }); } finally { await tb2?.close(); }
        }
        add('TB-OFFLINE', await statusOf('TB-OFFLINE', () => C.caseOffline(ctx)));
        add('TB-WALLET', await statusOf('TB-WALLET', () => C.caseWallet(ctx)));
        add('TB-UNSUPPORTED', await statusOf('TB-UNSUPPORTED', () => C.caseUnsupported(ctx)));
        add('TB-LOCK', await statusOf('TB-LOCK', () => C.caseLock(ctx)));
        add('TB-RPC-CONSENT', await statusOf('TB-RPC-CONSENT', () => C.caseRpcConsent(ctx)));
      }
      // TB-CSP last: covers every view visited above
      const csp = await statusOf('TB-CSP', async () => {
        const index = fs.readFileSync(`${artifact}/index.html`, 'utf8');
        const metas = [...index.matchAll(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/gi)].map((m) => m[0]);
        const viol = await readCspConsole(tb.wd);
        const headerSeen = st.requests.length > 0;
        const ev = { metaCspInIndexHtml: metas.length === 1, metaCsp: metas[0]?.slice(0, 400) ?? null, consoleCspViolations: viol, httpHeaderCspSent: false, note: 'artifact is served GitHub-Pages-like: CSP is a <meta> tag, no HTTP header' };
        if (level === 'Safest') return { status: 'NOT APPLICABLE', evidence: ev, reason: 'JavaScript disabled; no app code ran to violate or be restricted by the CSP' };
        if (metas.length !== 1) return { status: 'FAIL', evidence: ev, reason: 'CSP meta tag missing or duplicated' };
        if (viol.length) return { status: 'FAIL', evidence: ev, reason: `${viol.length} CSP violation message(s) in the browser console` };
        return { status: 'PASS', evidence: ev, reason: 'CSP meta present; zero CSP violations logged across all visited views (detector proven by the csp control)' };
      });
      add('TB-CSP', csp);
    }
    const prefsAfter = await readPrefs(tb.wd).catch(() => prefs);
    await tb.close();
    // the static server is reached only by the observer (untraced harness process); a browser connect to it would bypass SOCKS
    for (const s of sessions) straceFindings.push(summariseStrace(s.tb.stracePath, s.tb.allowedPorts, s.label));
    const consented = new Set(ctx.state.consentedSeqs ?? []);
    const socks = so.records.map((r) => ({ ...r, class: classifySocks(r, [onion]), ...(consented.has(r.seq) ? { note: 'explicit in-app RPC Test (TB-RPC-CONSENT positive control)' } : {}) }));
    return { level, prefs: prefsAfter, prefsAtStart: prefs, restartedToApplyLevel: tb.restartedToApplyLevel, prefsDifferingFromTorBrowserDefaults: tb.prefDelta, browserVersion: tb.version, cases: reorder(cases), socks, staticRequests: st.requests.map((r) => ({ ...r })), straceFindings, socksSummary: summarise(socks, onion), runtimeMs: Date.now() - t0, downloads: sessions.map((s) => ({ session: s.label, files: fs.readdirSync(s.tb.downloadDir) })) };
  } finally {
    for (const s of sessions) await s.tb.close().catch(() => {});
    await so.close(); await st.close();
  }
}
const reorder = (cases) => CASE_IDS.map((id) => cases.find((c) => c.id === id)).filter(Boolean).map((c) => JSON.parse(redact(JSON.stringify(c), [C.PASSPHRASE])));
export function summarise(socks, onion) {
  const by = { app: 0, 'browser-internal': 0, other: 0 }; const appOffOrigin = [];
  const consentedRpc = []; const otherKey = [];
  for (const r of socks) {
    by[r.class]++;
    if (r.class === 'app' && !(r.host === onion && r.port === 80)) (r.note ? consentedRpc : appOffOrigin).push(`${r.host}:${r.port} (${r.decision})`);
    if (r.class === 'other') otherKey.push(`${r.host}:${r.port} key=${JSON.stringify(r.isolationKey)} (${r.decision})`); // fails closed (see appViolation)
  }
  return { counts: by, appConnectionsToAnythingExceptOnionOrigin: appOffOrigin, otherIsolationKeyConnections: otherKey, appAttemptsAfterExplicitConsentRefusedByObserver: consentedRpc, browserInternalDestinations: [...new Set(socks.filter((r) => r.class === 'browser-internal').map((r) => `${r.host}:${r.port} (${r.decision})`))] };
}
