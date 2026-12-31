#!/usr/bin/env node
// Deterministic structural navigation index generator, staleness detector, and task/check lookup.
//
// Usage:
//   node scripts/agent/nav-index.mjs --write [--commit <sha>]   # refresh docs/ai/NAV_INDEX.json
//   node scripts/agent/nav-index.mjs --check                    # verify paths, manifest sync & reproducibility
//   node scripts/agent/nav-index.mjs --freshness [--strict]     # compare recorded sourceCommit vs HEAD
//   node scripts/agent/nav-index.mjs --list                     # print 1-line-per-subsystem summary
//   node scripts/agent/nav-index.mjs --query <topic> [--json]   # compact lookup for one subsystem
//   node scripts/agent/nav-index.mjs --checks-for <f1,f2> [--json]  # minimal checks for changed files
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { affectedSet, buildsNeeded, classifyChanges, dependents, internalDeps, loadRepo } from './workspaces.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_SPEC_PATH = join(ROOT, 'scripts/agent/nav-subsystems.json');
const DEFAULT_OUT_PATH = join(ROOT, 'docs/ai/NAV_INDEX.json');

export const GENERATION_COMMAND = 'node scripts/agent/nav-index.mjs --write';
export const SEMANTICS_DISCLAIMER =
  'Generated structural metadata verifies path existence and package.json workspace dependency edges only; ' +
  'it does not verify runtime behavior, security properties, or architectural semantics. Always verify against current source.';

function gitText(args, root = ROOT) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function readRgIgnorePatterns(root = ROOT) {
  const rgPath = join(root, '.rgignore');
  if (!existsSync(rgPath)) return [];
  return readFileSync(rgPath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

function sortedObject(obj) {
  return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]));
}

/**
 * Build deterministic structural index data from the repository tree + curated subsystem spec.
 * Throws if curated paths are missing or any workspace lacks a lifecycle classification.
 */
export function buildNavIndex({
  root = ROOT,
  specPath = DEFAULT_SPEC_PATH,
  sourceCommit = null,
} = {}) {
  const spec = JSON.parse(readFileSync(specPath, 'utf8'));
  const repo = loadRepo(root);
  const deps = internalDeps(repo.workspaces);
  const rev = dependents(repo.workspaces);

  const missingPaths = [];
  const checkPath = (rel, context) => {
    if (!existsSync(join(root, rel))) missingPaths.push(`${context}: ${rel}`);
  };

  // Verify every workspace (npm + forge) has a lifecycle status and every listed workspace exists.
  const allLocations = new Set([...repo.workspaces.map((w) => w.location), ...repo.forge]);
  const unclassified = [];
  for (const loc of [...allLocations].sort()) {
    if (!spec.workspaceLifecycle[loc]) unclassified.push(loc);
  }
  const staleLifecycle = Object.keys(spec.workspaceLifecycle)
    .filter((loc) => !allLocations.has(loc))
    .sort();

  const subsystems = spec.subsystems.map((sub) => {
    if (sub.scopedGuide) checkPath(sub.scopedGuide, `subsystem:${sub.id}:scopedGuide`);
    for (const p of sub.entryPoints) checkPath(p, `subsystem:${sub.id}:entryPoints`);
    for (const p of sub.tests) checkPath(p, `subsystem:${sub.id}:tests`);
    for (const p of sub.docs) checkPath(p, `subsystem:${sub.id}:docs`);
    for (const w of sub.workspaces) {
      if (!allLocations.has(w)) missingPaths.push(`subsystem:${sub.id}:workspaces: ${w}`);
    }
    const subDeps = new Set();
    const subRevDeps = new Set();
    for (const w of sub.workspaces) {
      for (const d of deps.get(w) ?? []) if (!sub.workspaces.includes(d)) subDeps.add(d);
      for (const r of rev.get(w) ?? []) if (!sub.workspaces.includes(r)) subRevDeps.add(r);
    }
    return {
      id: sub.id,
      title: sub.title,
      aliases: [...sub.aliases],
      status: sub.status,
      summary: sub.summary,
      scopedGuide: sub.scopedGuide,
      workspaces: [...sub.workspaces],
      entryPoints: [...sub.entryPoints],
      tests: [...sub.tests],
      docs: [...sub.docs],
      quickChecks: [...sub.quickChecks],
      externalWorkspaceDeps: [...subDeps].sort(),
      reverseDependents: [...subRevDeps].sort(),
    };
  });

  const tools = spec.tools.map((t) => {
    checkPath(t.path, `tool:${t.path}`);
    return { path: t.path, purpose: t.purpose, test: t.test };
  });

  if (missingPaths.length || unclassified.length || staleLifecycle.length) {
    const problems = [
      ...missingPaths.map((m) => `missing path (${m})`),
      ...unclassified.map((u) => `unclassified workspace in nav-subsystems.json: ${u}`),
      ...staleLifecycle.map((s) => `stale workspace in nav-subsystems.json (not on disk): ${s}`),
    ];
    const err = new Error(`Navigation index validation failed:\n- ${problems.join('\n- ')}`);
    err.problems = problems;
    throw err;
  }

  const lifecycleCounts = {};
  const workspaces = repo.workspaces
    .map((w) => {
      const lifecycle = spec.workspaceLifecycle[w.location];
      lifecycleCounts[lifecycle] = (lifecycleCounts[lifecycle] ?? 0) + 1;
      const entry = { location: w.location, lifecycle };
      const u = deps.get(w.location) ?? [];
      const ub = rev.get(w.location) ?? [];
      if (u.length) entry.uses = u;
      if (ub.length) entry.usedBy = ub;
      return entry;
    })
    .sort((a, b) => a.location.localeCompare(b.location));

  const forgeProjects = repo.forge
    .map((loc) => {
      const lifecycle = spec.workspaceLifecycle[loc];
      lifecycleCounts[lifecycle] = (lifecycleCounts[lifecycle] ?? 0) + 1;
      return { location: loc, lifecycle };
    })
    .sort((a, b) => a.location.localeCompare(b.location));

  const resolvedCommit = sourceCommit ?? gitText(['rev-parse', 'HEAD'], root) ?? 'unknown';

  return {
    schemaVersion: spec.schemaVersion,
    generatedBy: 'scripts/agent/nav-index.mjs',
    generationCommand: GENERATION_COMMAND,
    sourceCommit: resolvedCommit,
    semanticsDisclaimer: SEMANTICS_DISCLAIMER,
    counts: {
      npmWorkspaces: workspaces.length,
      forgeProjects: forgeProjects.length,
      subsystems: subsystems.length,
      tools: tools.length,
      byLifecycle: sortedObject(lifecycleCounts),
    },
    authoritativeDocs: {
      start: 'AGENTS.md',
      sessionStart: 'docs/ai/SESSION_START.md',
      architectureMap: 'docs/ai/ARCHITECTURE_MAP.md',
      workflow: 'docs/ai/WORKFLOW.md',
      handoff: 'docs/ai/HANDOFF.md',
      handoffTemplate: 'docs/ai/HANDOFF_TEMPLATE.md',
      stopWork: 'docs/ai/STOP_WORK_20261125.md',
      ownerScope: 'docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md',
      scopeReconciliation: 'docs/ai/SCOPE_RECONCILIATION_20261216.md',
      packageMap: '.claude/skills/ghostpay-package-map/PACKAGE_MAP.md',
    },
    searchExclusions: {
      configFile: '.rgignore',
      overrideCommand: 'rg --no-ignore <pattern>  OR  node scripts/agent/search.mjs --all <pattern>',
      claimsCommand: 'node scripts/agent/search.mjs --claims <path-or-term>',
      patterns: readRgIgnorePatterns(root),
    },
    lifecycleDefinitions: spec.lifecycleDefinitions,
    subsystems,
    tools,
    workspaces,
    forgeProjects,
  };
}

/** Strip volatile commit pin so structural equality checks are deterministic across commits. */
export function structuralSnapshot(index) {
  const rest = { ...index };
  delete rest.sourceCommit;
  return rest;
}

export function serializeIndex(index) {
  return `${JSON.stringify(index, null, 2)}\n`;
}

/** Validate committed NAV_INDEX.json against the live tree and current manifests. */
export function checkNavIndex({
  root = ROOT,
  specPath = DEFAULT_SPEC_PATH,
  outPath = DEFAULT_OUT_PATH,
} = {}) {
  const problems = [];
  if (!existsSync(outPath)) {
    return { ok: false, problems: [`Missing generated index: ${outPath}`] };
  }
  let committed;
  try {
    committed = JSON.parse(readFileSync(outPath, 'utf8'));
  } catch (e) {
    return { ok: false, problems: [`Invalid JSON in ${outPath}: ${e.message}`] };
  }
  let fresh;
  try {
    fresh = buildNavIndex({ root, specPath, sourceCommit: committed.sourceCommit });
  } catch (e) {
    return { ok: false, problems: e.problems ?? [e.message] };
  }
  if (!committed.sourceCommit || !/^[0-9a-f]{40}$/.test(committed.sourceCommit)) {
    problems.push(`sourceCommit must be a 40-hex commit SHA (got ${JSON.stringify(committed.sourceCommit)})`);
  }
  const expectedJson = serializeIndex({ ...structuralSnapshot(fresh), sourceCommit: committed.sourceCommit });
  const actualJson = serializeIndex({ ...structuralSnapshot(committed), sourceCommit: committed.sourceCommit });
  if (expectedJson !== actualJson) {
    problems.push('NAV_INDEX.json structural contents are stale. Run: node scripts/agent/nav-index.mjs --write');
  }
  return { ok: problems.length === 0, problems, committed, fresh };
}

/** Check whether tracked indexed files or package manifests changed since sourceCommit. */
export function checkFreshness({ root = ROOT, outPath = DEFAULT_OUT_PATH } = {}) {
  if (!existsSync(outPath)) {
    return { ok: false, head: null, sourceCommit: null, changedIndexed: [], reason: 'NAV_INDEX.json missing' };
  }
  const committed = JSON.parse(readFileSync(outPath, 'utf8'));
  const head = gitText(['rev-parse', 'HEAD'], root);
  const sourceCommit = committed.sourceCommit;
  if (!head || !sourceCommit) {
    return { ok: false, head, sourceCommit, changedIndexed: [], reason: 'Unable to resolve git HEAD or sourceCommit' };
  }
  if (head === sourceCommit) {
    return { ok: true, head, sourceCommit, commitsAhead: 0, changedIndexed: [] };
  }
  const ancestorCheck = gitText(['merge-base', '--is-ancestor', sourceCommit, head], root);
  const countStr = gitText(['rev-list', '--count', `${sourceCommit}..${head}`], root);
  const diffRaw = gitText(['diff', '--name-only', `${sourceCommit}..${head}`], root);
  if (diffRaw === null) {
    return {
      ok: false,
      head,
      sourceCommit,
      commitsAhead: null,
      changedIndexed: [],
      reason: `sourceCommit ${sourceCommit} not reachable in local git history`,
    };
  }
  const changed = diffRaw ? diffRaw.split('\n').filter(Boolean) : [];
  const indexedPaths = new Set(['.rgignore', 'scripts/agent/nav-subsystems.json']);
  for (const sub of committed.subsystems ?? []) {
    if (sub.scopedGuide) indexedPaths.add(sub.scopedGuide);
    for (const p of [...sub.entryPoints, ...sub.tests, ...sub.docs]) indexedPaths.add(p);
  }
  const changedIndexed = changed.filter(
    (f) => indexedPaths.has(f) || f.endsWith('/package.json') || f === 'package.json' || f.endsWith('/foundry.toml'),
  );
  return {
    ok: changedIndexed.length === 0,
    head,
    sourceCommit,
    ancestorKnown: ancestorCheck !== null,
    commitsAhead: countStr ? Number(countStr) : null,
    totalChangedFiles: changed.length,
    changedIndexed,
  };
}

/** Query subsystems by id, alias, workspace, or path substring. */
export function querySubsystems(index, term) {
  const q = String(term ?? '').trim().toLowerCase();
  if (!q) return [];
  const exact = index.subsystems.filter(
    (s) => s.id.toLowerCase() === q || s.aliases.some((a) => a.toLowerCase() === q),
  );
  if (exact.length) return exact;
  return index.subsystems.filter((s) => {
    const haystack = [
      s.id,
      s.title,
      s.summary,
      ...s.aliases,
      ...s.workspaces,
      ...s.entryPoints,
      ...s.tests,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

const PLAYWRIGHT_SPEC_RE = /^e2e\/.+\.spec\.[cm]?[jt]sx?$/;
const RECOVERY_MATRIX_SPEC_RE = /^e2e\/recovery-matrix\/[^/]+\.matrix\.[cm]?[jt]sx?$/;
const PAGES_DEVNET_SPEC_RE = /^e2e\/.*pages-devnet\.spec\.[cm]?[jt]sx?$/;

/**
 * Classify a repo-relative path as a Playwright browser spec if it lives under a Playwright-enabled workspace's e2e/
 * tree. Returns null for unit tests, Node script tests, and non-test source files.
 */
export function classifyBrowserSpec(relPath, repo) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return null;
  const ws = repo.workspaces.find((w) => normalized.startsWith(`${w.location}/`));
  if (!ws || !ws.deps.includes('@playwright/test') || !ws.scripts.includes('test:e2e')) return null;
  const rel = normalized.slice(ws.location.length + 1);

  if (ws.location === 'apps/web' && /^e2e\/experience\/[\w.-]+\.exp\.ts$/.test(rel)) {
    return { kind: 'experience', workspace: ws.location, path: normalized, rel };
  }
  if (ws.location === 'apps/web' && RECOVERY_MATRIX_SPEC_RE.test(rel)) {
    return {
      kind: 'recovery-matrix',
      workspace: ws.location,
      path: normalized,
      rel,
      target: basename(rel),
    };
  }
  if (!PLAYWRIGHT_SPEC_RE.test(rel)) return null;

  if (ws.location === 'apps/web') {
    if (rel === 'e2e/devnet-journey.spec.ts') {
      return {
        kind: 'devnet',
        workspace: ws.location,
        path: normalized,
        rel,
        commands: ['bash scripts/beta/browser-devnet.sh'],
      };
    }
    if (rel === 'e2e/erc20-pages-devnet.spec.ts') {
      return {
        kind: 'pages-devnet-erc20',
        workspace: ws.location,
        path: normalized,
        rel,
        commands: [
          'BROWSER_DEVNET_MODE=pages GHOSTPAY_PAGES_ERC20=plain bash scripts/beta/browser-devnet.sh',
          'BROWSER_DEVNET_MODE=pages GHOSTPAY_PAGES_ERC20=permit bash scripts/beta/browser-devnet.sh',
        ],
      };
    }
    if (PAGES_DEVNET_SPEC_RE.test(rel)) {
      return {
        kind: 'pages-devnet',
        workspace: ws.location,
        path: normalized,
        rel,
        commands: ['BROWSER_DEVNET_MODE=pages bash scripts/beta/browser-devnet.sh'],
      };
    }
    if (/^e2e\/railgun[^/]*\.spec\.ts$/.test(rel)) {
      return { kind: 'railgun', workspace: ws.location, path: normalized, rel, commands: ['npm run test:e2e:railgun -w @ghostpay/web'] };
    }
  }

  return {
    kind: 'playwright',
    workspace: ws.location,
    path: normalized,
    rel,
  };
}

function findSiblingTests(relPath, root = ROOT) {
  const dir = dirname(relPath);
  const ext = extname(relPath);
  const stem = basename(relPath, ext);
  if (!stem || stem.includes('.test') || stem.includes('.spec')) {
    return existsSync(join(root, relPath)) ? [relPath] : [];
  }
  const candidates = [
    `${dir}/${stem}.test${ext}`,
    `${dir}/${stem}.test.ts`,
    `${dir}/${stem}.test.tsx`,
    `${dir}/${stem}.test.mjs`,
  ];
  return [...new Set(candidates)].filter((c) => existsSync(join(root, c)));
}

/** Recommend minimal checks for a given list of repository-relative file paths. */
export function checksForFiles(files, { root = ROOT, index = null } = {}) {
  const repo = loadRepo(root);
  const normalized = files.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  const c = classifyChanges(normalized, repo);
  const affected = c.global ? repo.workspaces.map((w) => w.location) : affectedSet(repo.workspaces, c.direct);
  const builds = buildsNeeded(repo.workspaces, affected);
  const forge = c.global ? repo.forge : [...c.forge].sort();

  const directTests = [];
  const browserSpecs = [];
  const extraChecks = [];
  const notes = [];
  const matchedSubsystems = new Set();

  for (const f of normalized) {
    const browserSpec = classifyBrowserSpec(f, repo);
    if (browserSpec) {
      if (existsSync(join(root, f))) browserSpecs.push(browserSpec);
    } else {
      for (const t of findSiblingTests(f, root)) directTests.push(t);
    }
    if (index) {
      const exactSubs = index.subsystems.filter(
        (s) => s.entryPoints.includes(f) || s.tests.includes(f) || s.docs.includes(f),
      );
      const chosen = exactSubs.length
        ? exactSubs
        : index.subsystems.filter((s) => s.workspaces.some((w) => f === w || f.startsWith(`${w}/`)));
      for (const s of chosen) matchedSubsystems.add(s.id);
    }
  }

  const uniqueBrowserSpecMap = new Map();
  for (const spec of browserSpecs) uniqueBrowserSpecMap.set(spec.path, spec);
  const uniqueBrowserSpecEntries = [...uniqueBrowserSpecMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  const uniqueBrowserSpecs = uniqueBrowserSpecEntries.map((s) => s.path);
  const browserSpecSet = new Set(uniqueBrowserSpecs);

  const hasWebNonBrowser = normalized.some((f) => f.startsWith('apps/web/') && !browserSpecSet.has(f));
  const hasLocaleOrI18n = normalized.some(
    (f) => f.startsWith('apps/web/locales/') || f.startsWith('apps/web/src/i18n/'),
  );
  const hasTxOrPay = normalized.some((f) =>
    /\/(txGuard|payExec|pay|Pay|router|decode|review)\.[jt]sx?$/.test(f),
  );
  const hasChainAdapters = normalized.some((f) => f.startsWith('packages/chain-adapters/'));
  const hasPolicyScheme = normalized.some((f) => f.startsWith('packages/policy-scheme/'));
  const hasAgentsOrPrivacy = normalized.some(
    (f) => f === 'AGENTS.md' || f.startsWith('docs/privacy/core-privacy-retention'),
  );
  const hasMd = normalized.some((f) => f.endsWith('.md'));
  const hasWorkflow = normalized.some((f) => f.startsWith('.github/workflows/') || f.startsWith('.github/actions/'));
  const hasNavFiles = normalized.some(
    (f) =>
      f === 'scripts/agent/nav-subsystems.json' ||
      f === 'scripts/agent/nav-index.mjs' ||
      f.endsWith('/package.json') ||
      f === '.rgignore',
  );
  const docsOnly =
    normalized.length > 0 &&
    !c.global &&
    c.direct.size === 0 &&
    c.forge.size === 0 &&
    !c.nodeScripts &&
    c.unmapped.length === 0;

  // Build targeted fast commands (only rebuild directly edited libraries; affected.mjs --run handles prerequisites)
  const recommendedCommands = [];
  const directBuilds = builds.filter((b) => c.direct.has(b));
  if (directBuilds.length) {
    recommendedCommands.push(directBuilds.map((b) => `npm run build -w ${b}`).join(' && '));
  }
  const uniqueDirectTests = [...new Set(directTests)].sort();
  if (uniqueDirectTests.length) {
    // Group sibling vitest files by workspace
    const byWs = new Map();
    const nodeTests = [];
    const webNoCoverage = [];
    for (const t of uniqueDirectTests) {
      if (t.endsWith('.test.mjs')) {
        nodeTests.push(t);
        continue;
      }
      const ws = repo.workspaces.find((w) => t.startsWith(`${w.location}/`));
      if (ws) {
        const rel = t.slice(ws.location.length + 1);
        if (ws.location === 'apps/web' && /\.nocov\.test\.tsx?$/.test(rel)) {
          webNoCoverage.push(rel);
          continue;
        }
        if (!byWs.has(ws.location)) byWs.set(ws.location, []);
        byWs.get(ws.location).push(rel);
      }
    }
    for (const [wsLoc, rels] of byWs) {
      recommendedCommands.push(`npm exec -w ${wsLoc} -- vitest run ${rels.join(' ')} --coverage=false`);
    }
    if (webNoCoverage.length) {
      recommendedCommands.push(`npm exec -w apps/web -- vitest run --config vitest.nocov.config.ts ${webNoCoverage.join(' ')} --coverage=false`);
    }
    if (nodeTests.length) {
      recommendedCommands.push(`node --test ${nodeTests.join(' ')}`);
    }
  }

  const playwrightByWs = new Map();
  const matrixTargets = [];
  const experienceTargets = [];
  const customBrowserCommands = [];
  let hasRealChainBrowserSpec = false;

  for (const spec of uniqueBrowserSpecEntries) {
    if (spec.kind === 'playwright') {
      if (!playwrightByWs.has(spec.workspace)) playwrightByWs.set(spec.workspace, []);
      playwrightByWs.get(spec.workspace).push(spec.rel);
    } else if (spec.kind === 'experience') {
      hasRealChainBrowserSpec = true;
      experienceTargets.push(spec.rel);
    } else if (spec.kind === 'recovery-matrix') {
      hasRealChainBrowserSpec = true;
      matrixTargets.push(spec.target);
    } else if (spec.commands?.length) {
      hasRealChainBrowserSpec = true;
      for (const cmd of spec.commands) customBrowserCommands.push(cmd);
    }
  }
  for (const [wsLoc, rels] of playwrightByWs) {
    recommendedCommands.push(`npm exec -w ${wsLoc} -- playwright test ${rels.join(' ')}`);
  }
  if (experienceTargets.length) {
    // Clean up only if this command started the fixture, even on a failing assertion.
    const fixture = 'bash apps/web/e2e/experience/fixture.sh';
    recommendedCommands.push(
      `${fixture} up && (trap '${fixture} down' EXIT; npm exec -w apps/web -- playwright test -c e2e/experience/playwright.config.ts --project=chromium-desktop ${experienceTargets.join(' ')})`,
    );
  }
  if (matrixTargets.length) {
    recommendedCommands.push(`bash apps/web/e2e/recovery-matrix/run.sh ${matrixTargets.join(' ')}`);
  }
  for (const cmd of customBrowserCommands) {
    recommendedCommands.push(cmd);
  }

  const hasNonBrowserWorkspaceChange =
    c.global ||
    c.forge.size > 0 ||
    normalized.some(
      (f) =>
        !browserSpecSet.has(f) &&
        repo.workspaces.some((w) => f === w.location || f.startsWith(`${w.location}/`)) &&
        !/(^docs\/)|(\.md$)/.test(f),
    );
  if (c.direct.size > 0 || c.forge.size > 0 || c.global) {
    const fileArg = normalized.join(',');
    const checksArg = hasNonBrowserWorkspaceChange ? 'typecheck,lint,test' : 'typecheck,lint';
    recommendedCommands.push(`node scripts/agent/affected.mjs --files ${fileArg} --run --checks ${checksArg}`);
  }
  if (c.nodeScripts) {
    recommendedCommands.push('node --test scripts/agent/*.test.mjs scripts/tests/*.test.mjs');
  }
  if (hasLocaleOrI18n) extraChecks.push('node scripts/i18n/check.mjs');
  if (hasTxOrPay) extraChecks.push('node scripts/check-tx-review-guard.mjs');
  if (hasAgentsOrPrivacy) extraChecks.push('node scripts/release/verify-core-privacy-retention.mjs');
  if (hasWorkflow) extraChecks.push('bash scripts/check-actions-pinned.sh');
  if (hasNavFiles) extraChecks.push('node scripts/agent/nav-index.mjs --check');
  if (hasMd) extraChecks.push('node docs/tools/check-links.mjs');
  extraChecks.push('bash scripts/scan-secrets.sh');

  if (docsOnly) {
    notes.push('Docs-only change: skip workspace build/Vitest/Foundry suites; run link check and secret scan only.');
  }
  if (builds.length > directBuilds.length) {
    notes.push(
      `Fresh container only: ${builds.length} prerequisite library dist/ build(s) are needed once (npm run build:libs or affected.mjs --run).`,
    );
  }
  if (hasWebNonBrowser) {
    notes.push('UI/web changes: run single-file Vitest first, then affected typecheck/lint/test; add Playwright e2e only for route/flow changes.');
  }
  if (playwrightByWs.size > 0) {
    notes.push('Browser spec(s) routed to Playwright (never Vitest): uses pre-installed Chromium via playwright.config.ts (never run playwright install).');
  }
  if (hasRealChainBrowserSpec) {
    notes.push('Devnet, experience and recovery-matrix browser spec(s) are ignored by default playwright.config.ts and require local Foundry (anvil/forge v1.8.5) plus pre-installed Chromium (never run playwright install).');
  }
  if (hasChainAdapters || hasPolicyScheme) {
    notes.push('Anvil-backed tests skip when ANVIL_BIN/solc 0.8.28 is absent (CI sets REQUIRE_ANVIL=1); report any skipped tests explicitly.');
  }
  if (forge.length) {
    notes.push(`Foundry project(s) touched (${forge.join(', ')}): requires forge v1.8.5 for build/test/fmt.`);
  }

  return {
    files: normalized,
    docsOnly,
    global: c.global,
    directWorkspaces: [...c.direct].sort(),
    affectedWorkspaces: affected,
    directBuilds,
    prerequisiteBuilds: builds,
    forgeProjects: forge,
    nodeScripts: c.nodeScripts || c.global,
    unmapped: c.unmapped,
    matchedSubsystems: [...matchedSubsystems].sort(),
    siblingTests: uniqueDirectTests,
    browserSpecs: uniqueBrowserSpecs,
    recommendedCommands: [...new Set(recommendedCommands)],
    extraChecks: [...new Set(extraChecks)],
    notes,
  };
}

function formatSubsystemText(sub) {
  const lines = [
    `[${sub.id}] ${sub.title} (${sub.status})`,
    `Summary: ${sub.summary}`,
    `Scoped guide: ${sub.scopedGuide ?? '(none)'}`,
    `Workspaces: ${sub.workspaces.join(', ') || '(none)'}`,
    `External deps: ${sub.externalWorkspaceDeps.join(', ') || '-'} | Reverse dependents: ${sub.reverseDependents.join(', ') || '-'}`,
    'Entry points:',
    ...sub.entryPoints.map((p) => `  - ${p}`),
    'Tests:',
    ...sub.tests.map((p) => `  - ${p}`),
    'Authoritative docs:',
    ...sub.docs.map((p) => `  - ${p}`),
    'Quick checks:',
    ...sub.quickChecks.map((cmd) => `  $ ${cmd}`),
  ];
  return lines.join('\n');
}

function usage() {
  return [
    'Usage:',
    '  node scripts/agent/nav-index.mjs --write [--commit <40-hex>]',
    '  node scripts/agent/nav-index.mjs --check',
    '  node scripts/agent/nav-index.mjs --freshness [--strict]',
    '  node scripts/agent/nav-index.mjs --list',
    '  node scripts/agent/nav-index.mjs --query <topic> [--json]',
    '  node scripts/agent/nav-index.mjs --checks-for <file1,file2,...> [--json]',
  ].join('\n');
}

function main(argv) {
  const asJson = argv.includes('--json');
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    console.log(usage());
    return;
  }
  if (argv.includes('--write')) {
    const cIdx = argv.indexOf('--commit');
    const commitArg = cIdx >= 0 ? argv[cIdx + 1] : null;
    if (cIdx >= 0 && (!commitArg || !/^[0-9a-f]{40}$/.test(commitArg))) {
      throw new Error('--commit requires a 40-hex commit SHA');
    }
    const index = buildNavIndex({ sourceCommit: commitArg });
    writeFileSync(DEFAULT_OUT_PATH, serializeIndex(index));
    console.log(
      `Wrote docs/ai/NAV_INDEX.json (sourceCommit=${index.sourceCommit.slice(0, 12)}, ` +
        `subsystems=${index.counts.subsystems}, workspaces=${index.counts.npmWorkspaces}+${index.counts.forgeProjects} forge).`,
    );
    return;
  }
  if (argv.includes('--check')) {
    const res = checkNavIndex();
    if (!res.ok) {
      console.error('NAV_INDEX check FAILED:');
      for (const p of res.problems) console.error(`  - ${p}`);
      process.exit(1);
    }
    console.log(
      `NAV_INDEX.json is current and valid (sourceCommit=${res.committed.sourceCommit.slice(0, 12)}, ` +
        `${res.committed.counts.subsystems} subsystems, ${res.committed.counts.npmWorkspaces} npm + ${res.committed.counts.forgeProjects} forge).`,
    );
    return;
  }
  if (argv.includes('--freshness')) {
    const strict = argv.includes('--strict');
    const res = checkFreshness();
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      console.log(
        `NAV_INDEX freshness OK (HEAD=${res.head?.slice(0, 12)}, sourceCommit=${res.sourceCommit?.slice(0, 12)}, ` +
          `commitsAhead=${res.commitsAhead ?? 0}, indexedChanges=0).`,
      );
    } else {
      console.log(
        `NAV_INDEX freshness DRIFT (HEAD=${res.head?.slice(0, 12)}, sourceCommit=${res.sourceCommit?.slice(0, 12)}):`,
      );
      if (res.reason) console.log(`  reason: ${res.reason}`);
      for (const f of res.changedIndexed ?? []) console.log(`  changed: ${f}`);
    }
    if (strict && !res.ok) process.exit(1);
    return;
  }

  const index = existsSync(DEFAULT_OUT_PATH)
    ? JSON.parse(readFileSync(DEFAULT_OUT_PATH, 'utf8'))
    : buildNavIndex();

  if (argv.includes('--list')) {
    if (asJson) {
      console.log(
        JSON.stringify(
          index.subsystems.map((s) => ({
            id: s.id,
            status: s.status,
            title: s.title,
            scopedGuide: s.scopedGuide,
            workspaces: s.workspaces,
          })),
          null,
          2,
        ),
      );
      return;
    }
    console.log(`GhostPay subsystems (index sourceCommit=${index.sourceCommit.slice(0, 12)}):`);
    for (const s of index.subsystems) {
      console.log(`  ${s.id.padEnd(14)} [${s.status}] ${s.title}${s.scopedGuide ? `  (guide: ${s.scopedGuide})` : ''}`);
    }
    return;
  }
  const qIdx = argv.indexOf('--query');
  if (qIdx >= 0) {
    const term = argv[qIdx + 1];
    if (!term || term.startsWith('--')) throw new Error('--query needs a subsystem name or keyword');
    const matches = querySubsystems(index, term);
    if (!matches.length) {
      console.error(`No subsystem matched "${term}". Run: node scripts/agent/nav-index.mjs --list`);
      process.exit(1);
    }
    if (asJson) {
      console.log(JSON.stringify({ sourceCommit: index.sourceCommit, query: term, matches }, null, 2));
    } else {
      console.log(matches.map(formatSubsystemText).join('\n\n'));
    }
    return;
  }
  const cfIdx = argv.indexOf('--checks-for');
  if (cfIdx >= 0) {
    const raw = argv[cfIdx + 1];
    if (!raw || raw.startsWith('--')) throw new Error('--checks-for needs comma-separated repo paths');
    const files = raw.split(',').map((s) => s.trim()).filter(Boolean);
    const plan = checksForFiles(files, { index });
    if (asJson) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(`Checks for: ${plan.files.join(', ')}`);
      console.log(`Subsystems: ${plan.matchedSubsystems.join(', ') || '-'}`);
      console.log(`Direct workspaces: ${plan.directWorkspaces.join(', ') || '-'} | Affected (${plan.affectedWorkspaces.length}): ${plan.affectedWorkspaces.join(', ') || '-'}`);
      if (plan.directBuilds.length) console.log(`Rebuild edited lib(s): ${plan.directBuilds.join(', ')}`);
      if (plan.browserSpecs.length) console.log(`Browser specs: ${plan.browserSpecs.join(', ')}`);
      console.log('Recommended commands:');
      for (const cmd of plan.recommendedCommands) console.log(`  $ ${cmd}`);
      if (plan.extraChecks.length) {
        console.log('Additional relevant checks:');
        for (const cmd of plan.extraChecks) console.log(`  $ ${cmd}`);
      }
      for (const note of plan.notes) console.log(`Note: ${note}`);
    }
    return;
  }
  throw new Error(`Unknown arguments: ${argv.join(' ')}\n\n${usage()}`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`nav-index: ${e.message}`);
    process.exit(1);
  }
}
