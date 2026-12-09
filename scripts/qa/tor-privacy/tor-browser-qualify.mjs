#!/usr/bin/env node
// GhostPay Tor Browser qualification runner. Drives the USER'S Tor Browser (Tor Project geckodriver) against a built
// static Pages artifact served behind a TEST-ONLY SOCKS observer that stands in for the Tor network. See README.md.
// Usage: xvfb-run -a node scripts/qa/tor-privacy/tor-browser-qualify.mjs [--levels Standard,Safer,Safest] [--no-controls]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveInstall, AUTOMATION_PREFS } from './lib/tor-browser.mjs';
import { runLevel, CASE_IDS } from './lib/level-run.mjs';
import { runControls } from './lib/controls.mjs';
import { sha256File, syntheticOnion } from './lib/util.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
if (!process.env.DISPLAY && !process.env.TORQA_REEXEC) {
  const r = spawnSync('xvfb-run', ['-a', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, TORQA_REEXEC: '1' } });
  process.exit(r.status ?? 1);
}
const need = (n) => { const v = process.env[n]; if (!v) { console.error(`missing env ${n} (see README.md)`); process.exit(2); } return v; };
const tbDir = need('TORQA_TB_DIR'); const geckodriver = need('TORQA_GECKODRIVER'); const artifact = path.resolve(need('TORQA_ARTIFACT'));
if (!fs.existsSync(path.join(artifact, 'index.html'))) { console.error(`TORQA_ARTIFACT has no index.html: ${artifact}`); process.exit(2); }
const levels = (opt('--levels', 'Standard,Safer,Safest')).split(',').map((s) => s.trim());
for (const l of levels) if (!['Standard', 'Safer', 'Safest'].includes(l)) { console.error(`bad level ${l}`); process.exit(2); }
const install = resolveInstall({ tbDir, geckodriver });
const runId = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z');
const outRoot = process.env.TORQA_RUNS_DIR ?? path.resolve('torqa-runs');
const runDir = path.join(outRoot, runId); fs.mkdirSync(runDir, { recursive: true });
const log = (m) => { console.log(m); fs.appendFileSync(path.join(runDir, 'run.log'), m + '\n'); };
const ONION = process.env.TORQA_ONION ?? syntheticOnion(0x38);

const walk = (d, base = d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), base) : [{ path: path.relative(base, path.join(d, e.name)), sha256: sha256File(path.join(d, e.name)) }]));
const report = {
  runId, startedAt: new Date().toISOString(),
  browser: { name: 'Tor Browser', version: null, buildId: null, tarSha256: process.env.TORQA_TB_TAR_SHA256 ?? null, gdSha256: process.env.TORQA_GD_TAR_SHA256 ?? null, firefoxRealSha256: sha256File(install.bin), geckodriverBinarySha256: sha256File(install.geckodriver) },
  artifact: { dir: artifact, files: walk(artifact).sort((a, b) => a.path.localeCompare(b.path)) },
  syntheticOnion: ONION, levels: [], controls: [], environmentAutomation: Object.entries(AUTOMATION_PREFS('<per-run download dir>')).map(([k, v]) => ({ item: k, value: v })),
};
log(`run ${runId} artifact=${artifact} files=${report.artifact.files.length}`);
try {
  for (const level of levels) {
    log(`level ${level}`);
    const res = await runLevel({ level, install, artifact, onion: ONION, runDir, log });
    report.browser.version = res.browserVersion?.version ?? report.browser.version; report.browser.buildId = res.browserVersion?.buildID ?? report.browser.buildId;
    report.browser.name = `Tor Browser (${res.browserVersion?.name ?? 'Firefox'} base)`;
    report.levels.push(res);
  }
  if (!args.includes('--no-controls')) report.controls = await runControls({ install, artifact, runDir, log });
} finally {
  const { writeReports } = await import('./lib/report.mjs');
  writeReports(runDir, report, CASE_IDS);
  log(`report: ${path.join(runDir, 'report.json')}`);
}
process.exit(0);
