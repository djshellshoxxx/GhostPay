#!/usr/bin/env node
// Tor privacy audit of the built lean Pages artifact. NOT Tor Browser evidence: the runtime part drives Chromium, the
// static part reads bytes. See docs/qualification/tor/PRIVACY_SECURITY_AUDIT.md for what each part does and does not prove.
//
//   node scripts/qualification/tor-privacy-audit/run.mjs --site <dir> [--static] [--runtime] [--controls] [--inventory <file>] [--out <dir>]
//   node scripts/qualification/tor-privacy-audit/run.mjs --build [...]        build a Pages site first (see below)
//
// With no part flag all three parts run. Exit status: 0 when no `fail` finding and every control detected; 1 otherwise;
// 2 on a usage or environment error. `warn` findings are documented residual risks and do not change the status.
// `--inventory <file>` names the docs/privacy/network-egress-inventory.json of the checkout the artifact was built from
// (default: the one next to this runner). Only names reviewed in lib/policy.mjs INVENTORY_BACKED_NAMES depend on it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeCanaries, scrubCanaries } from './lib/canary.mjs';
import { runControls, runStatic } from './lib/detectors.mjs';
import { loadInventory } from './lib/inventory.mjs';
import { analyzeCapture } from './lib/runtime-analysis.mjs';
import { cloneSite, loadSite } from './lib/site.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const DEFAULT_INVENTORY = join(ROOT, 'docs/privacy/network-egress-inventory.json');

function parseArgs(argv) {
  const o = { site: undefined, build: false, parts: new Set(), out: undefined, verbose: false, inventory: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--site') o.site = argv[++i];
    else if (a === '--build') o.build = true;
    else if (a === '--static' || a === '--runtime' || a === '--controls') o.parts.add(a.slice(2));
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--inventory') { o.inventory = argv[++i]; if (o.inventory === undefined) throw new Error('--inventory needs a file'); }
    else if (a === '--verbose') o.verbose = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (o.parts.size === 0) for (const p of ['static', 'runtime', 'controls']) o.parts.add(p);
  return o;
}

const USAGE = 'usage: run.mjs (--site <built-site-dir> | --build) [--static] [--runtime] [--controls] [--inventory <file>] [--out <dir>] [--verbose]';

/** Builds a Pages artifact. A modified tree makes the release build refuse, so fall back to a labelled development build. */
function build() {
  const out = join(mkdtempSync(join(tmpdir(), 'gp-audit-build-')), 'pages');
  const dirty = spawnSync('git', ['-C', ROOT, 'status', '--porcelain', '--untracked-files=normal', '--', 'apps/web', 'packages', 'scripts', 'package.json', 'package-lock.json', 'tsconfig.base.json'], { encoding: 'utf8' }).stdout.trim() !== '';
  const env = { ...process.env, ...(dirty ? { GHOSTPAY_PAGES_DEV: '1' } : {}) };
  const r = spawnSync('bash', [join(ROOT, 'scripts/pages/build-pages.sh'), out], { cwd: ROOT, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`build-pages failed:\n${r.stderr.split('\n').slice(-12).join('\n')}`);
  return { site: join(out, 'site'), mode: dirty ? 'development (modified tree)' : 'release' };
}

const count = (findings) => findings.reduce((a, f) => ({ ...a, [f.level]: (a[f.level] ?? 0) + 1 }), { fail: 0, warn: 0, info: 0 });
const line = (f) => `${f.level.toUpperCase().padEnd(4)} ${f.detector.padEnd(20)} ${f.file === '(runtime)' ? '' : `${f.file}: `}${f.message}${f.evidence === undefined ? '' : ` | ${typeof f.evidence === 'string' ? f.evidence : JSON.stringify(f.evidence)}`}`;

/** The capture without any stored value, secret or canary text: safe to write to disk. */
function redact(cap) {
  const { storageAfterLoad, storageFinal, identity, randoms, ...rest } = cap;
  const shape = (s) => (s === null || s === undefined ? null : { local: s.local.map((x) => x[0]), session: s.session.map((x) => x[0]), idb: s.idb.map((d) => ({ name: d.name, stores: d.stores.map((st) => ({ name: st.name, records: st.records.length })) })), cookies: s.cookies !== '', caches: s.caches.length, serviceWorkers: s.serviceWorkers });
  return { ...rest, storageAfterLoad: shape(storageAfterLoad), storageFinal: shape(storageFinal), identity: identity === null ? null : { a: shape(identity.a), b: shape(identity.b), offSiteA: identity.offSiteA, offSiteB: identity.offSiteB }, generatedRandomCount: randoms.length };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(USAGE); return 0; }
  let siteDir = o.site;
  let buildMode = 'prebuilt';
  if (o.build) { ({ site: siteDir, mode: buildMode } = build()); } else if (siteDir === undefined) { console.error(USAGE); return 2; }
  siteDir = resolve(siteDir);
  if (!existsSync(join(siteDir, 'index.html'))) { console.error(`not a built Pages site (no index.html): ${siteDir}`); return 2; }

  let canariesForScrub = {};
  const report = { tool: 'tor-privacy-audit', notTorBrowserEvidence: true, site: siteDir, buildMode, parts: [...o.parts], startedAt: new Date().toISOString() };
  const lines = [];
  let failed = false;
  const show = (title, findings) => {
    const c = count(findings);
    lines.push(`\n== ${title}: ${c.fail} fail, ${c.warn} warn, ${c.info} info`);
    for (const f of findings) if (f.level !== 'info' || o.verbose) lines.push(line(f));
    if (c.fail > 0) failed = true;
    return c;
  };
  const showControls = (title, results) => {
    const miss = results.filter((r) => !r.ok);
    lines.push(`\n== ${title}: ${results.length - miss.length}/${results.length} detected`);
    for (const m of miss) lines.push(`MISS ${m.detector} ${m.control}: ${m.detail}`);
    if (miss.length > 0) failed = true;
    return { total: results.length, missed: miss.length, results };
  };

  const site = loadSite(siteDir);
  report.files = site.files.size + site.binary.size;
  // An explicit inventory that cannot be read is a usage error (exit 2, via main's catch). A missing default is not: the
  // names that need an inventory row then stay unclassified, which fails closed.
  const inventory = o.inventory !== undefined || existsSync(DEFAULT_INVENTORY) ? loadInventory(resolve(o.inventory ?? DEFAULT_INVENTORY)) : undefined;
  if (inventory !== undefined) site.inventory = inventory;
  report.inventory = inventory === undefined ? null : { path: inventory.source, rows: inventory.rows.size };
  if (o.parts.has('static')) {
    const findings = runStatic(site);
    report.static = { counts: show('static detectors', findings), findings };
  }
  if (o.parts.has('controls')) report.staticControls = showControls('static mutation controls', runControls(site, cloneSite));

  if (o.parts.has('runtime') || o.parts.has('controls')) {
    const { captureRuntime, chromiumPath } = await import('./lib/runtime.mjs');
    if (chromiumPath() === undefined) { console.error('no Chromium: set GHOSTPAY_CHROMIUM or install the Playwright browsers'); return 2; }
    const canaries = makeCanaries();
    canariesForScrub = canaries;
    if (o.parts.has('runtime')) {
      const cap = await captureRuntime({ siteDir, canaries, scenario: 'full' });
      const findings = analyzeCapture(cap, canaries);
      report.runtime = { counts: show('runtime audit (Chromium, synthetic canaries)', findings), findings, capture: redact(cap) };
    }
    if (o.parts.has('controls')) {
      const { runRuntimeControls } = await import('./lib/runtime-controls.mjs');
      report.runtimeControls = showControls('runtime mutation controls (planted script)', await runRuntimeControls({ siteDir, canaries }));
    }
  }

  report.failed = failed;
  report.finishedAt = new Date().toISOString();
  console.log(lines.join('\n'));
  console.log(`\nresult: ${failed ? 'FAIL' : 'PASS'} (not Tor Browser evidence)`);
  if (o.out !== undefined) {
    mkdirSync(o.out, { recursive: true });
    writeFileSync(join(o.out, 'audit-report.json'), `${scrubCanaries(JSON.stringify(report, null, 2), canariesForScrub)}\n`);
    console.log(`wrote ${join(o.out, 'audit-report.json')}`);
  }
  return failed ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 2; });
