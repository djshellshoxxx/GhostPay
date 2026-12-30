#!/usr/bin/env node
// Emitted-artifact release-exclusion check (owner stop-work directive, AGENTS.md 2026-11-25).
//
// Verifies a built lean site, not its source: every module the lean module report says was rendered into the site
// (application chunks and Worker chunks), every public file copied into it, and every emitted file name must belong to
// no stopped or deferred product. The product table lives in apps/web/scripts/stoppedProducts.mjs, which the lean
// build guard also uses, so the build and this check cannot drift apart.
//
// Usage: node scripts/release/verify-release-exclusions.mjs <ghostpay-lean-build.json> [<site-dir>]
// With a site-dir it also checks emitted file names and, through emitted-content-scan.mjs, the emitted text itself:
// stopped-product names, routes and build-flag names in HTML, JavaScript, JSON/locale catalogs and shipped pages.
// Exit 0 with a one-line summary when clean; exit 1 listing every problem otherwise.
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STOPPED_PRODUCTS, stoppedProductForModule } from '../../apps/web/scripts/stoppedProducts.mjs';
import { scanSiteContent } from './emitted-content-scan.mjs';

function describe(product) {
  return `${product.id} ${product.name} (${product.status})`;
}

/**
 * Validates the report's container shapes exactly as the lean writer in apps/web/scripts/localBuildProfile.mjs
 * produces them: `chunks` is a nonempty list of `{ fileName, modules }` and every chunk's `modules` is nonempty
 * (collectLeanChunks throws "lean build chunk metadata is missing" / "lean chunk module provenance is missing");
 * `workers` is a nonempty list (writeBundle throws "lean Worker build evidence is missing") whose every entry has a
 * nonempty `chunks` list of such chunks; `publicCopied` is a list of strings and may be empty (an empty public dir).
 * Returns the chunk groups to inspect. Missing, malformed or empty containers are problems, never read as empty.
 */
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
      w.chunks.forEach((chunk, j) => { if (chunkShape(chunk, `lean report worker ${String(i)} chunk ${String(j)}`)) groups.push({ chunk, worker: true }); });
    });
  }
  if (!Array.isArray(report.publicCopied)) problems.push('lean report publicCopied is missing or not a list');
  return groups;
}

/**
 * Checks a parsed ghostpay-lean-build/1 report. Returns { problems, modules } where modules counts rendered modules
 * inspected. A report that cannot prove what it rendered is a problem, never a pass.
 *
 * Limitation: this proves which source modules were rendered, by path. It cannot prove that product code copied into
 * a core module is dormant; that is a separate source and shared-core retention review.
 */
export function checkReportExclusions(report) {
  const problems = [];
  if (report === null || typeof report !== 'object' || Array.isArray(report)) return { problems: ['lean report is not an object'], modules: 0 };
  if (report.format !== 'ghostpay-lean-build/1') problems.push('lean report has an unexpected format');
  if (report.profile !== 'lean') problems.push('release exclusions are only verified for the lean profile');
  // A lean build that admitted a stopped-product activation flag through the test-only override is never release
  // evidence (apps/web/scripts/localBuildProfile.mjs ALLOW_FLAGS_ENV). Any value of the marker, even malformed, refuses.
  if (Object.hasOwn(report, 'exclusionTestOverride')) {
    const flags = Array.isArray(report.exclusionTestOverride) ? report.exclusionTestOverride.map(String).join(', ') : 'malformed marker';
    problems.push(`lean report was built with the exclusion-test override admitting stopped-product activation flag(s): ${flags}`);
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
      // The writer always records a number; a missing or malformed length cannot prove the module was tree-shaken.
      const rendered = m.renderedLength;
      if (typeof rendered !== 'number' || !Number.isFinite(rendered) || rendered < 0) {
        problems.push(`lean report module ${id} has a missing or malformed renderedLength`);
        continue;
      }
      if (rendered === 0) continue;
      modules += 1;
      if (worker) workerModules += 1;
      else appModules += 1;
      const product = stoppedProductForModule(id);
      if (product !== undefined) problems.push(`stopped product ${describe(product)} module rendered into the site: ${id}`);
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
      const product = stoppedProductForModule(`public/${name}`);
      if (product !== undefined) problems.push(`stopped product ${describe(product)} public file copied into the site: ${name}`);
    }
  }
  return { problems, modules };
}

const EXECUTABLE = /\.(?:[cm]?js|wasm)$/i;

/** A report chunk name must be a plain relative POSIX path inside the site: no absolute, backslash or dot segments. */
function safeChunkName(name) {
  return typeof name === 'string' && name !== '' && !name.startsWith('/') && !name.includes('\\')
    && name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/**
 * Checks the emitted site directory: product file names, symlinks, and, when the parsed report is given, provenance.
 * Provenance: every report chunk (application and Worker) has a unique safe relative name and exists as a file in the
 * site, and every emitted executable (.js/.mjs/.cjs/.wasm) is one of those chunks. The lean build refuses executable
 * public files (copyPublicFiltered rejectExecutable), so no other executable is legitimate and none is allowlisted.
 */
export function checkSiteExclusions(siteDir, report) {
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
        const product = stoppedProductForModule(`site/${rel}`);
        if (product !== undefined) problems.push(`stopped product ${describe(product)} file emitted into the site: ${rel}`);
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
      if (EXECUTABLE.test(rel) && !seen.has(rel)) problems.push(`emitted executable has no lean report module proof: ${rel}`);
    }
  }
  return { problems, files: emitted.length };
}

/** Full check of a lean report file and, optionally, its emitted site directory. */
export function verifyReleaseExclusions(reportPath, siteDir) {
  let reportStat;
  try {
    reportStat = lstatSync(reportPath);
  } catch (e) {
    return { problems: [`cannot read lean report: ${e instanceof Error ? e.message : String(e)}`], modules: 0, files: 0, textFiles: 0, unusedAllow: [] };
  }
  if (reportStat.isSymbolicLink()) {
    return { problems: [`lean report must not be a symlink: ${reportPath}`], modules: 0, files: 0, textFiles: 0, unusedAllow: [] };
  }
  if (!reportStat.isFile()) {
    return { problems: [`lean report must be a regular file: ${reportPath}`], modules: 0, files: 0, textFiles: 0, unusedAllow: [] };
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch (e) {
    // Same result shape as a successful read, so the CLI reports this as a problem instead of crashing.
    return { problems: [`cannot read lean report: ${e instanceof Error ? e.message : String(e)}`], modules: 0, files: 0, textFiles: 0, unusedAllow: [] };
  }
  const fromReport = checkReportExclusions(report);
  const fromSite = siteDir === undefined ? { problems: [], files: 0 } : checkSiteExclusions(siteDir, report);
  let rootValid = false;
  if (siteDir !== undefined) {
    try {
      const st = lstatSync(siteDir);
      rootValid = !st.isSymbolicLink() && st.isDirectory();
    } catch {
      rootValid = false;
    }
  }
  const content = siteDir === undefined || !rootValid ? { problems: [], unusedAllow: [], files: 0 } : scanSiteContent(siteDir);
  return {
    problems: [...fromReport.problems, ...fromSite.problems, ...content.problems],
    modules: fromReport.modules,
    files: fromSite.files,
    textFiles: content.files,
    unusedAllow: content.unusedAllow,
  };
}

/** True when this file is the process entry point, also when invoked through a symlink or a relative path. */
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
  if (args.length < 1 || args.length > 2 || args.some((a) => a === '')) {
    console.error('usage: verify-release-exclusions.mjs <ghostpay-lean-build.json> [<site-dir>]');
    process.exit(2);
  }
  const [reportPath, siteDir] = args;
  const { problems, modules, files, textFiles, unusedAllow } = verifyReleaseExclusions(reportPath, siteDir);
  // A stale allowlist entry is reported, not fatal: the copy it reviewed is gone, which never exposes a product.
  for (const entry of unusedAllow) console.warn(`warning: content allowlist entry matched nothing (remove it): ${entry}`);
  if (problems.length > 0) {
    console.error('Release-exclusion verification FAILED:');
    for (const p of problems) console.error(` - ${p}`);
    process.exit(1);
  }
  const ids = STOPPED_PRODUCTS.map((p) => p.id).join(', ');
  const checked = siteDir === undefined
    ? ' (report only: no site directory given, so no emitted file or text was checked)'
    : `; ${String(textFiles)} emitted text files carry no unreviewed stopped-product name, route or build flag`;
  console.log(`Release exclusions verified: ${String(modules)} rendered modules${siteDir === undefined ? '' : ` and ${String(files)} site files`} contain no ${ids} module${checked}.`);
}
