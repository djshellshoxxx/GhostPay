#!/usr/bin/env node
// GhostPay browser qualification runner. Drives the USER'S Tor Browser (Tor Project geckodriver), or a plain Firefox ESR for the
// compatibility comparison, against a built static Pages artifact served behind a TEST-ONLY SOCKS observer that stands in for the
// Tor network. GhostPay needs Tor Browser COMPATIBILITY only: nothing here runs, bundles or requires a Tor client, proxy, onion
// service or I2P router. See README.md.
// Exit codes: 0 no FAIL/BLOCKED/NOT RUN case; 1 any qualification case FAIL; 2 usage/environment error; 3 no FAIL but a case is
// BLOCKED, NOT RUN or missing. --controls-only (no case): 0 every control as expected, 1 a detector did not detect, 3 otherwise.
// Usage: xvfb-run -a node scripts/qa/tor-privacy/tor-browser-qualify.mjs [--browser tor-browser|firefox-esr]
//        [--origin onion|pages-https|localhost] [--profile lean|full] [--levels Standard,Safer,Safest] [--no-controls | --controls-only] [--artifact DIR] [--tag NAME]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveInstall, resolveFirefoxInstall, AUTOMATION_PREFS, probePrefPlan } from './lib/tor-browser.mjs';
import { runLevel, caseIds, ORIGINS } from './lib/level-run.mjs';
import { runControls } from './lib/controls.mjs';
import { createTestPki, describeCert, PAGES_HOST, RPC_HOST } from './lib/tls-fixture.mjs';
import { sha256File, syntheticOnion, straceBaselineKey } from './lib/util.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
if (!process.env.DISPLAY && !process.env.TORQA_REEXEC) {
  const r = spawnSync('xvfb-run', ['-a', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, TORQA_REEXEC: '1' } });
  process.exit(r.status ?? 1);
}
const die = (m) => { console.error(m); process.exit(2); };
const need = (n) => process.env[n] || die(`missing env ${n} (see README.md)`);
const kind = opt('--browser', 'tor-browser'); if (!['tor-browser', 'firefox-esr'].includes(kind)) die(`bad --browser ${kind}`);
const artifactProfile = opt('--profile', 'lean'); if (!['lean', 'full'].includes(artifactProfile)) die(`bad --profile ${artifactProfile}`);
const origin = opt('--origin', 'onion'); if (!ORIGINS.includes(origin)) die(`bad --origin ${origin}`);
if (origin === 'localhost' && kind === 'tor-browser') die('--origin localhost is only for --browser firefox-esr');
const tor = kind === 'tor-browser';
const geckodriver = need('TORQA_GECKODRIVER'); const artifact = path.resolve(opt('--artifact', need('TORQA_ARTIFACT')));
if (!fs.existsSync(path.join(artifact, 'index.html'))) die(`artifact has no index.html: ${artifact}`);
const levels = tor ? (opt('--levels', 'Standard,Safer,Safest')).split(',').map((s) => s.trim()) : ['Firefox ESR'];
for (const l of levels) if (tor && !['Standard', 'Safer', 'Safest'].includes(l)) die(`bad level ${l}`);
const install = tor ? resolveInstall({ tbDir: need('TORQA_TB_DIR'), geckodriver }) : resolveFirefoxInstall({ firefoxBin: need('TORQA_FIREFOX_BIN'), geckodriver });
const runId = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z')}-${opt('--tag', `${tor ? 'tb' : 'ff'}-${origin}`)}`;
const outRoot = process.env.TORQA_RUNS_DIR ?? path.resolve('torqa-runs');
const runDir = path.join(outRoot, runId); fs.mkdirSync(runDir, { recursive: true });
const log = (m) => { console.log(m); fs.appendFileSync(path.join(runDir, 'run.log'), m + '\n'); };
const ONION = process.env.TORQA_ONION ?? syntheticOnion(0x38);

const walk = (d, base = d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), base) : [{ path: path.relative(base, path.join(d, e.name)), sha256: sha256File(path.join(d, e.name)) }]));
const report = {
  runId, startedAt: new Date().toISOString(), kind, origin, artifactProfile,
  browser: { name: tor ? 'Tor Browser' : 'Firefox ESR (NOT Tor Browser)', version: null, buildId: null, tarSha256: tor ? process.env.TORQA_TB_TAR_SHA256 ?? null : process.env.TORQA_FIREFOX_TAR_SHA256 ?? null, gdSha256: process.env.TORQA_GD_TAR_SHA256 ?? null, binarySha256: sha256File(install.bin), geckodriverBinarySha256: sha256File(install.geckodriver) },
  artifact: { dir: artifact, files: walk(artifact).sort((a, b) => a.path.localeCompare(b.path)) },
  syntheticOnion: origin === 'onion' ? ONION : null, levels: [], controls: [], prefPlan: null, tlsFixture: null,
  environmentAutomation: Object.entries(AUTOMATION_PREFS('<per-run download dir>')).map(([k, v]) => ({ item: k, value: v })),
};
log(`run ${runId} kind=${kind} origin=${origin} profile=${artifactProfile} artifact=${artifact} files=${report.artifact.files.length}`);
let pki = null;
try {
  if (origin === 'pages-https') {
    pki = createTestPki([PAGES_HOST, RPC_HOST]);
    report.tlsFixture = { label: 'environment trust augmentation (NOT a security-level change; production uses GitHub\'s real certificate)', hosts: [PAGES_HOST, RPC_HOST], servedUnder: '/GhostPay/', extraHeaders: 'none', caCertPem: pki.caPem, leafDescription: describeCert(pki.leaves[PAGES_HOST].cert) };
  }
  log('pref probe (default-branch restore plan)');
  const probe = await probePrefPlan({ kind, install, runDir });
  report.prefPlan = { before: { counts: probe.before.counts, securityBeforeRestore: probe.before.securityResidual }, idleBaseline: { note: 'browser started, no page loaded, 8 s idle', socksDestinations: probe.idleSocksDestinations, straceFindings: probe.idleStraceFindings }, setToDefaultBranchValue: probe.plan.setToDefault, clearedBecauseNoDefaultExists: probe.plan.clearAfterStart, browserVersion: probe.version };
  log(`pref plan: restore ${Object.keys(probe.plan.setToDefault).length}, clear ${probe.plan.clearAfterStart.length}, counts ${JSON.stringify(probe.before.counts)}`);
  for (const level of args.includes('--controls-only') ? [] : levels) {
    log(`level ${level}`);
    const res = await runLevel({ kind, level: tor ? level : 'Standard', origin, artifactProfile, install, artifact, onion: ONION, runDir, log, plan: probe.plan, pki, idleBaseline: { socksDestinations: probe.idleSocksDestinations ?? [], straceFindings: probe.idleStraceFindings ?? [] } });
    report.browser.version = res.browserVersion?.version ?? report.browser.version; report.browser.buildId = res.browserVersion?.buildID ?? report.browser.buildId;
    report.browser.name = tor ? `Tor Browser (${res.browserVersion?.name ?? 'Firefox'} base)` : `Firefox ESR ${res.browserVersion?.version ?? ''} (NOT Tor Browser)`;
    const base = new Set((probe.idleStraceFindings ?? []).map(straceBaselineKey));
    res.straceVsIdleBaseline = res.straceFindings.flatMap((s) => s.findings.map((f) => ({ session: s.session, kind: f.kind, ip: f.ip, port: f.port, alsoInIdleBrowserBaseline: base.has(straceBaselineKey(f)) })));
    report.levels.push(res);
  }
  if (!args.includes('--no-controls')) for (const level of levels) report.controls.push(...await runControls({ install, kind, level: tor ? level : 'Standard', plan: probe.plan, baseline: probe.idleStraceFindings ?? [], runDir, log }));
} finally {
  const { writeReports } = await import('./lib/report.mjs');
  writeReports(runDir, report, caseIds(tor ? 'TB' : 'FF'));
  log(`report: ${path.join(runDir, 'report.json')}`);
}
const { computeExitCode } = await import('./lib/report.mjs');
const exitCode = computeExitCode(report, caseIds(tor ? 'TB' : 'FF'));
log(`exit code ${exitCode} (${report.levels.length ? '1 = a qualification case FAILed, 3 = none failed but one is BLOCKED/NOT RUN/missing, 0 otherwise; controls excluded' : 'controls only: 0 = every control as expected, 1 = a detector did not detect, 3 = otherwise'})`);
process.exit(exitCode);
