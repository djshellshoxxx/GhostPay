#!/usr/bin/env node
// Emitted-artifact paused/canceled/frozen/experimental module exclusion gate
// (2026-12-15 Owner Scope Decision, PR #1008 / PR #1009 Open Item 4).
//
// Enforces exclusion of canceled (FHE/P13), paused (Privacy Pools), dormant (RAILGUN, 2026-12-29 owner directive),
// frozen (custom P14 ZK & GPL-3.0 provers), and unapproved experimental/non-beta modules
// on any `ghostpay-lean-build/1` module report + optional emitted site directory.
// Completely independent of `verify-release-exclusions.mjs` so both gates run in sequence.
//
// Usage: node scripts/release/verify-paused-exclusions.mjs <ghostpay-lean-build.json> [<site-dir>]
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = String.raw`(?:packages|node_modules\/@ghostpay)\/`;
const pkg = (name) => new RegExp(String.raw`\/(?:${PKG})?${name}(?:\/|$)`, 'i');
const nm = (name) => new RegExp(String.raw`\/node_modules\/(?:${name}(?:\/|$)|\.pnpm\/${name}[@+])`, 'i');

/**
 * @typedef {{ readonly id: string; readonly name: string; readonly status: string;
 *   readonly modules: readonly RegExp[] }} PausedModuleCategory
 */

/** @type {readonly PausedModuleCategory[]} Ordered: RAILGUN sits before generalized PRIVACY-POOLS so external-pools-railgun maps to RAILGUN. */
export const PAUSED_CONFIDENTIAL_MODULES = Object.freeze([
  {
    id: 'P13-FHE',
    name: 'FHE / P13 confidential amounts',
    status: 'canceled',
    modules: [
      pkg('confidential-amounts'),
      pkg('confidential-contracts'),
      nm('@zama-fhe'),
      /\/@zama-fhe(?:\/|$)/i,
      nm('@fhevm'),
      /\/@fhevm(?:\/|$)/i,
      nm('tfhe'),
      nm('node-tfhe'),
      nm('tkms'),
      /\/(?:node_modules\/)?fhevm(?:js)?(?:\/|\.[^/]+$|$)/i,
    ],
  },
  {
    id: 'RAILGUN',
    name: 'RAILGUN shielded pool',
    status: 'dormant, default off',
    modules: [
      pkg('external-pools-railgun'),
      pkg('settlement-(?:provider|railgun)'),
      /\/tools\/railgun-[^/]+(?:\/|$)/i,
      /\/src\/features\/(?:future\/)?railgun(?:-settlement)?(?:\/|$)/i,
      nm('@railgun-community'),
      /\/@railgun-community(?:\/|$)/i,
    ],
  },
  {
    id: 'PRIVACY-POOLS',
    name: 'Privacy Pools v2 / v1',
    status: 'paused',
    modules: [
      pkg('external-pools(?:-[^/]+)?'),
      /\/src\/features\/privacypools(?:\/|$)/i,
      nm('@0xbow'),
      /\/@0xbow(?:\/|$)/i,
    ],
  },
  {
    id: 'P14-SHIELDED-ZK',
    name: 'Custom P14 ZK shielded pool & GPL-3.0 provers',
    status: 'frozen',
    modules: [
      pkg('pool-[^/]+'),
      /\/src\/features\/future\/p14-shielded(?:\/|$)/i,
      nm('snarkjs'),
      nm('ffjavascript'),
      nm('wasmcurves'),
      nm('wasmbuilder'),
      nm('fastfile'),
      nm('r1csfile'),
      nm('@iden3'),
      nm('poseidon-lite'),
      nm('@zk-kit'),
      nm('circomlib'),
    ],
  },
  {
    id: 'EXPERIMENTAL-NON-BETA',
    name: 'Experimental and non-beta rails',
    status: 'excluded',
    modules: [
      pkg('policy-scheme'),
      pkg('payer-hiding-contracts'),
      pkg('payer-sponsor'),
      pkg('pir-[^/]+'),
      /\/src\/features\/policy(?:\/|$)/i,
      /\/src\/features\/btc(?:\/|$)/i,
      /\/src\/features\/solana(?:\/|$)/i,
      /\/src\/features\/tron(?:\/|$)/i,
      pkg('btc-silent-payments'),
      pkg('btc-family'),
      pkg('btc-payjoin'),
      pkg('chain-evm-extra'),
      pkg('chain-solana'),
      pkg('chain-tron'),
      pkg('solana-stealth'),
      pkg('tron-adapter'),
      /\/apps\/relayer(?:\/|$)/i,
      /^(?:browser-external:)?node:/i,
    ],
  },
].map((entry) => Object.freeze({ ...entry, modules: Object.freeze(entry.modules) })));

const EMITTED_PAUSED_MARKERS = Object.freeze([
  { marker: '@zama-fhe/relayer-sdk', reason: 'P13/FHE Zama relayer SDK' },
  { marker: '@zama-fhe/sdk', reason: 'P13/FHE Zama SDK' },
  { marker: '@fhevm/sdk', reason: 'P13/FHE fhEVM SDK' },
  { marker: 'fhevmjs', reason: 'P13/FHE fhevmjs runtime' },
  { marker: '@0xbow/privacy-pools-core-sdk', reason: 'Privacy Pools v2 SDK' },
  { marker: '@railgun-community/', reason: 'RAILGUN SDK' },
  { marker: 'ghostpay.railgun-deployment/v1', reason: 'RAILGUN deployment manifest format' },
  { marker: 'ghostpay.settlement-intent/v1', reason: 'settlement-provider intent format' },
  { marker: 'snarkjs.groth16', reason: 'GPL-3.0 snarkjs prover' },
  { marker: 'groth16', reason: 'Zero-knowledge pool prover' },
  { marker: 'P13_SETTLEMENT_DISABLED', reason: 'P13/FHE settlement gate' },
  { marker: 'policyHashOf', reason: 'Experimental policy-scheme ABI' },
  { marker: 'GhostPayShieldedPool', reason: 'Custom P14 shielded pool contract' },
  { marker: 'ghostpay/ext-pools/privacy-pools/v1', reason: 'Privacy Pools adapter identifier' },
  { marker: 'ghostpay/ext-pools/railgun/v1', reason: 'RAILGUN adapter identifier' },
]);

function normalize(id) {
  let clean = id.replace(/^(?:\0|virtual:)+/, '').split(/[?#]/)[0];
  if (/^file:/i.test(clean)) {
    try {
      clean = fileURLToPath(clean);
    } catch {
      clean = clean.replace(/^file:\/{0,2}/i, '');
      try {
        clean = decodeURIComponent(clean);
      } catch {
        // Keep raw if percent-encoding is malformed; segment patterns still match normalized separators.
      }
    }
  }
  clean = clean.replaceAll('\\', '/');
  if (/^(?:browser-external:)?node:/i.test(clean)) return clean;
  const normalized = posix.normalize(clean.startsWith('/') ? clean : `/${clean}`);
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

function describe(category) {
  return `${category.id} ${category.name} (${category.status})`;
}

/** Returns the paused/excluded module category a path belongs to, or undefined for core modules. */
export function pausedModuleForPath(id) {
  if (typeof id !== 'string' || id === '') return undefined;
  const path = normalize(id);
  return PAUSED_CONFIDENTIAL_MODULES.find((category) => category.modules.some((re) => re.test(path)));
}

function reportGroups(report, problems) {
  const groups = [];
  const chunkShape = (chunk, where) => {
    if (chunk === null || typeof chunk !== 'object' || Array.isArray(chunk)) problems.push(`${where} is not an object`);
    else if (typeof chunk.fileName !== 'string' || chunk.fileName === '') problems.push(`${where} has no fileName`);
    else if (!Array.isArray(chunk.modules)) problems.push(`${where} ${chunk.fileName} has no module list`);
    else if (chunk.modules.length === 0) problems.push(`${where} ${chunk.fileName} has an empty module list (no module provenance)`);
    else return true;
    return false;
  };
  if (!Array.isArray(report.chunks)) problems.push('lean report chunks is missing or not a list');
  else if (report.chunks.length === 0) problems.push('lean report lists no application chunks');
  else report.chunks.forEach((chunk, i) => { if (chunkShape(chunk, `lean report chunk ${String(i)}`)) groups.push({ chunk, worker: false }); });

  if (!Array.isArray(report.workers)) problems.push('lean report workers is missing or not a list');
  else if (report.workers.length === 0) problems.push('lean report lists no Worker build evidence');
  else {
    report.workers.forEach((w, i) => {
      if (w === null || typeof w !== 'object' || Array.isArray(w) || !Array.isArray(w.chunks)) {
        problems.push(`lean report worker ${String(i)} has no chunk list`);
        return;
      }
      if (w.chunks.length === 0) {
        problems.push(`lean report worker ${String(i)} has an empty chunk list`);
        return;
      }
      w.chunks.forEach((chunk, j) => {
        if (chunkShape(chunk, `lean report worker ${String(i)} chunk ${String(j)}`)) groups.push({ chunk, worker: true });
      });
    });
  }
  if (!Array.isArray(report.publicCopied)) problems.push('lean report publicCopied is missing or not a list');
  return groups;
}

/** Validates a parsed `ghostpay-lean-build/1` report against paused/canceled/frozen/experimental exclusions. */
export function checkPausedReportExclusions(report) {
  const problems = [];
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    return { problems: ['lean report is not an object'], modules: 0 };
  }
  if (report.format !== 'ghostpay-lean-build/1') problems.push('lean report has an unexpected format');
  if (report.profile !== 'lean') problems.push('paused-module exclusions are only verified for the lean profile');
  if (Object.hasOwn(report, 'exclusionTestOverride')) {
    const flags = Array.isArray(report.exclusionTestOverride) ? report.exclusionTestOverride.map(String).join(', ') : 'malformed marker';
    problems.push(`lean report was built with exclusionTestOverride admitting stopped-product activation flag(s): ${flags}`);
  }
  const groups = reportGroups(report, problems);
  let modules = 0;
  let appModules = 0;
  let workerModules = 0;
  for (const { chunk, worker } of groups) {
    for (const m of chunk.modules) {
      const id = typeof m?.id === 'string' ? m.id : '';
      if (id === '') {
        problems.push(`lean report chunk ${chunk.fileName} has a module without id`);
        continue;
      }
      const rendered = m.renderedLength;
      if (typeof rendered !== 'number' || !Number.isFinite(rendered) || rendered < 0) {
        problems.push(`lean report module ${id} has a missing or malformed renderedLength`);
        continue;
      }
      if (rendered === 0) continue;
      modules += 1;
      if (worker) workerModules += 1;
      else appModules += 1;
      const category = pausedModuleForPath(id);
      if (category !== undefined) {
        problems.push(`paused/excluded module ${describe(category)} rendered into the site: ${id}`);
      }
    }
  }
  if (Array.isArray(report.chunks) && report.chunks.length > 0 && appModules === 0) {
    problems.push('lean report has no rendered application module evidence');
  }
  if (Array.isArray(report.workers) && report.workers.length > 0 && workerModules === 0) {
    problems.push('lean report has no rendered Worker module evidence');
  }
  if (Array.isArray(report.publicCopied)) {
    for (const name of report.publicCopied) {
      if (typeof name !== 'string' || name === '') {
        problems.push('lean report publicCopied has a non-string or empty entry');
        continue;
      }
      const category = pausedModuleForPath(`public/${name}`);
      if (category !== undefined) {
        problems.push(`paused/excluded module ${describe(category)} public file copied into the site: ${name}`);
      }
    }
  }
  return { problems, modules };
}

const EXECUTABLE = /\.(?:[cm]?js|wasm)$/i;
const TEXT_EMITTED = /\.(?:html?|[cm]?js|json|webmanifest|css|svg|txt|md|xml|map)$/i;
const isTextName = (name) => TEXT_EMITTED.test(name) || !/\.[A-Za-z0-9]+$/.test(name.replace(/^\./, ''));
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const NAMED_WS_ENTITIES = Object.freeze({ nbsp: '\u00a0', shy: '\u00ad', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '\u200c', zwj: '\u200d' });
const ZK_ARTIFACT = /\.(?:zkey|r1cs|wtns)$/i;

function looksLikeText(buf) {
  if (buf.includes(0)) return false;
  try {
    UTF8.decode(buf);
    return true;
  } catch {
    return false;
  }
}

function normalizePausedText(text) {
  return text
    .replace(/&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z]+));?/g, (m, hex, dec, name) => {
      if (name !== undefined) return /;$/.test(m) && Object.hasOwn(NAMED_WS_ENTITIES, name) ? NAMED_WS_ENTITIES[name] : m;
      const n = hex !== undefined ? Number.parseInt(hex, 16) : Number(dec);
      return Number.isSafeInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m;
    })
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
    .normalize('NFKC')
    .toLowerCase();
}

function safeChunkName(name) {
  return typeof name === 'string' && name !== '' && !name.startsWith('/') && !name.includes('\\')
    && name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function checkEmittedPausedMarkers(siteDir, emittedFiles, problems) {
  for (const rel of emittedFiles) {
    let bytes;
    try {
      bytes = readFileSync(join(siteDir, ...rel.split('/')));
    } catch (e) {
      problems.push(`${rel}: cannot read emitted file (${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    const base = rel.split('/').at(-1) ?? rel;
    if (!isTextName(base) && !looksLikeText(bytes)) continue;
    const text = normalizePausedText(bytes.toString('utf8'));
    for (const { marker, reason } of EMITTED_PAUSED_MARKERS) {
      if (text.includes(marker.toLowerCase())) {
        problems.push(`${rel}: leaked paused-module marker "${marker}" (${reason})`);
      }
    }
  }
}

// GP-1230-S8-RAILGUN, T15: the runtime and its loopback config are local only. No published output holds them.
const RAILGUN_LOCAL_ONLY = /(?:^|\/)(?:railgun-runtime\/|railgun-local\.json$)/i;
const PUBLISHING_WORKFLOWS = ['.github/workflows/release.yml', '.github/workflows/pages.yml'];

/** The release and Pages workflows never build or publish the runtime. A workflow that is absent publishes nothing. */
export function checkReleaseWorkflows(repoRoot) {
  const problems = [];
  for (const rel of PUBLISHING_WORKFLOWS) {
    let text;
    try {
      text = readFileSync(join(repoRoot, rel), 'utf8');
    } catch (e) {
      if (e?.code !== 'ENOENT') problems.push(`cannot read ${rel}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (text.includes('tools/railgun-runtime')) {
      problems.push(`${rel} mentions tools/railgun-runtime (the runtime is never built or published by it)`);
    }
  }
  return problems;
}

/** Validates emitted site directory: symlinks, special files, ZK artifacts, paused paths, chunk provenance, and JS marker scan. */
export function checkPausedSiteExclusions(siteDir, report) {
  const problems = [];
  let rootStat;
  try {
    rootStat = lstatSync(siteDir);
  } catch (e) {
    return { problems: [`cannot inspect site directory ${siteDir}: ${e instanceof Error ? e.message : String(e)}`], files: 0 };
  }
  if (rootStat.isSymbolicLink()) {
    return { problems: [`site directory is a symlink (refused): ${siteDir}`], files: 0 };
  }
  if (!rootStat.isDirectory()) {
    return { problems: [`site directory is not a directory: ${siteDir}`], files: 0 };
  }

  const emitted = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = relative(siteDir, full).split(sep).join('/');
      const st = lstatSync(full);
      if (st.isSymbolicLink()) problems.push(`${rel}: symlink in site output`);
      else if (st.isDirectory()) walk(full);
      else if (st.isFile()) {
        emitted.push(rel);
        if (RAILGUN_LOCAL_ONLY.test(rel)) problems.push(`RAILGUN runtime file emitted into the site: ${rel}`);
        if (ZK_ARTIFACT.test(rel)) {
          problems.push(`P14-SHIELDED-ZK frozen ZK circuit artifact emitted into the site: ${rel}`);
        }
        const category = pausedModuleForPath(`site/${rel}`);
        if (category !== undefined) {
          problems.push(`paused/excluded module ${describe(category)} file emitted into the site: ${rel}`);
        }
      } else {
        problems.push(`${rel}: special file in site output (refused)`);
      }
    }
  };
  walk(siteDir);

  if (report !== undefined && report !== null && typeof report === 'object') {
    const chunkNames = [];
    for (const list of [report.chunks, ...(Array.isArray(report.workers) ? report.workers.map((w) => w?.chunks) : [])]) {
      if (Array.isArray(list)) for (const chunk of list) chunkNames.push(chunk?.fileName);
    }
    const seen = new Set();
    for (const name of chunkNames) {
      if (!safeChunkName(name)) problems.push(`lean report chunk name is not a safe relative path: ${JSON.stringify(name)}`);
      else if (seen.has(name)) problems.push(`lean report chunk name is listed twice: ${name}`);
      else seen.add(name);
    }
    const files = new Set(emitted);
    for (const name of seen) if (!files.has(name)) problems.push(`lean report chunk was not emitted into the site: ${name}`);
    for (const rel of emitted) {
      if (EXECUTABLE.test(rel) && !seen.has(rel)) {
        problems.push(`emitted executable has no lean report module proof: ${rel}`);
      }
    }
  }

  checkEmittedPausedMarkers(siteDir, emitted, problems);
  return { problems, files: emitted.length };
}

/** Full check of a lean report file and, optionally, its emitted site directory. */
export function verifyPausedExclusions(reportPath, siteDir) {
  let reportStat;
  try {
    reportStat = lstatSync(reportPath);
  } catch (e) {
    return { problems: [`cannot read lean report: ${e instanceof Error ? e.message : String(e)}`], modules: 0, files: 0 };
  }
  if (reportStat.isSymbolicLink()) {
    return { problems: [`lean report must not be a symlink: ${reportPath}`], modules: 0, files: 0 };
  }
  if (!reportStat.isFile()) {
    return { problems: [`lean report must be a regular file: ${reportPath}`], modules: 0, files: 0 };
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch (e) {
    return { problems: [`cannot read lean report: ${e instanceof Error ? e.message : String(e)}`], modules: 0, files: 0 };
  }
  const fromReport = checkPausedReportExclusions(report);
  const fromSite = siteDir === undefined ? { problems: [], files: 0 } : checkPausedSiteExclusions(siteDir, report);
  return { problems: [...fromReport.problems, ...fromSite.problems], modules: fromReport.modules, files: fromSite.files };
}

function isMain() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2 || args[0] === '') {
    console.error('usage: verify-paused-exclusions.mjs <ghostpay-lean-build.json> [<site-dir>]');
    process.exit(2);
  }
  const [reportPath, siteDir] = args;
  const result = verifyPausedExclusions(reportPath, siteDir);
  const { modules, files } = result;
  const problems = [...result.problems, ...checkReleaseWorkflows(fileURLToPath(new URL('../..', import.meta.url)))];
  if (problems.length > 0) {
    console.error('Paused-module exclusion verification FAILED:');
    for (const p of problems) console.error(` - ${p}`);
    process.exit(1);
  }
  const ids = PAUSED_CONFIDENTIAL_MODULES.map((c) => c.id).join(', ');
  console.log(`Paused-module exclusions verified: ${String(modules)} rendered modules${siteDir === undefined ? '' : ` and ${String(files)} site files`} contain no ${ids} modules.`);
}
