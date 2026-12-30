#!/usr/bin/env node
// Local checks for changed workspaces, their dependents, scripts and Foundry projects.
// Use --direct only during iteration. Run the default scope before review.
// With --run, changed paths that have no check mapping make the exit code 2 after the mapped checks pass.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { affectedSet, buildsNeeded, classifyChanges, loadRepo, SCRIPT_TEST_DIRS } from './workspaces.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const VALID_CHECKS = new Set(['typecheck', 'lint', 'test']);

function parseArgs(argv) {
  if (argv.includes('--prepare')) {
    const prepare = [...new Set(argv.slice(1))];
    if (argv[0] !== '--prepare' || !prepare.length || prepare.some((path) => path.startsWith('-')))
      throw new Error('Use --prepare WORKSPACE alone or add more workspace paths without flags.');
    return { prepare };
  }
  const opts = { base: 'origin/main', json: false, direct: false, run: false, checks: ['test'], files: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--base') opts.base = next();
    else if (a === '--json') opts.json = true;
    else if (a === '--direct') opts.direct = true;
    else if (a === '--run') opts.run = true;
    else if (a === '--checks') opts.checks = next().split(',').filter(Boolean);
    else if (a === '--files') opts.files = next().split(',').filter(Boolean);
    else if (a === '-h' || a === '--help') {
      console.log(readUsage());
      process.exit(0);
    } else throw new Error(`Unknown argument: ${a}`);
  }
  for (const c of opts.checks)
    if (!VALID_CHECKS.has(c)) throw new Error(`Unknown check: ${c} (use typecheck,lint,test)`);
  return opts;
}

function readUsage() {
  return 'node scripts/agent/affected.mjs [--base REF | --files a,b] [--direct] [--json] [--run [--checks typecheck,lint,test]]\n' +
    '--direct checks direct workspaces and changed script suites only. Global changes always select all.\n' +
    'node scripts/agent/affected.mjs --prepare WORKSPACE [WORKSPACE ...]  # build shared prerequisites once, no checks';
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function changedFiles(base) {
  let baseSha, mergeBase;
  try {
    baseSha = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
    mergeBase = git('merge-base', baseSha, 'HEAD').trim();
  } catch {
    throw new Error(`Cannot resolve base "${base}". Fetch it (git fetch origin main) or pass --base <ref>.`);
  }
  // Keep both owners of a move and preserve whitespace and non-ASCII paths.
  const diff = (...args) => git('diff', '--name-only', '--no-renames', '-z', ...args, '--').split('\0');
  const files = new Set([
    ...diff(mergeBase, 'HEAD'),
    ...diff('--cached', 'HEAD'),
    ...diff(),
    ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
  ]);
  files.delete('');
  return { baseSha, mergeBase, paths: [...files].sort() };
}

function run(cmd, args, cwd = root, env = process.env) {
  const label = cmd === 'node' && args[0] === '--test' && args.length > 4
    ? `node --test (${args.length - 1} files)`
    : [cmd, ...args].join(' ');
  console.log(`\n$ ${label}${cwd === root ? '' : `   (in ${cwd.replace(root, '')})`}`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', env });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    console.error(`\nFAILED (exit ${r.status}): ${label}`);
    process.exit(r.status ?? 1);
  }
}

function hasCmd(name) {
  return spawnSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' }).status === 0;
}

function buildPrerequisites(builds, workspaces, localIteration) {
  if (!existsSync(join(root, 'node_modules'))) {
    throw new Error('node_modules missing. Run: npm ci --ignore-scripts');
  }
  // Several standalone builds first recompile their dependencies. Only reuse plain TypeScript
  // builds that succeeded in this invocation. Hooks and any other script shape stay with npm run.
  const byLocation = new Map(workspaces.map((w) => [w.location, w]));
  const names = new Set(workspaces.map((w) => w.name));
  const compiled = new Set();
  const tsc = 'tsc -p tsconfig.build.json';
  for (const loc of builds) {
    const w = byLocation.get(loc);
    const plain = localIteration && !w.scripts.includes('prebuild') && !w.scripts.includes('postbuild');
    const deps = w.deps.filter((name) => names.has(name));
    const prefix = deps.map((name) => '-w ' + name).join(' ');
    if (
      plain && deps.length > 0 &&
      deps.every((name) => compiled.has(name)) &&
      w.build === `npm run build ${prefix} --if-present && ${tsc}`
    ) {
      run('npm', ['exec', '--offline', '--no', '-w', loc, '--', 'tsc', '-p', 'tsconfig.build.json']);
      compiled.add(w.name);
    } else {
      run('npm', ['run', 'build', '-w', loc]);
      if (plain && w.build === tsc) compiled.add(w.name);
    }
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repo = loadRepo(root);
  // The web tsconfig includes lifecycle.regressions.test.ts and relayerContract.test.ts.
  // They consume receipts and the relayer's source harness outside the web manifest.
  // Keep these edges local to checks so the package map still reflects manifests alone.
  const web = repo.workspaces.find((w) => w.name === '@ghostpay/web');
  if (web) web.deps = [...new Set([...web.deps, '@ghostpay/ux-receipts', '@ghostpay/relayer-guard'])];

  if (opts.prepare !== undefined) {
    const locations = new Set(repo.workspaces.map((w) => w.location));
    for (const path of opts.prepare)
      if (!locations.has(path)) throw new Error(`Unknown workspace directory "${path}". Use a path such as apps/web.`);
    const builds = buildsNeeded(repo.workspaces, opts.prepare);
    buildPrerequisites(builds, repo.workspaces, true);
    const summary = opts.prepare.length === 1 ? 'No target build or checks ran.' : 'No checks ran.';
    console.log(`Built ${builds.length} prerequisites for ${opts.prepare.join(', ')}. ${summary}`);
    return;
  }

  const changes = opts.files ? { paths: opts.files, baseSha: null, mergeBase: null } : changedFiles(opts.base);
  const c = classifyChanges(changes.paths, repo);
  const directOnly = opts.direct && !c.global;
  const direct = [...c.direct].sort();
  let affected;
  if (c.global) affected = repo.workspaces.map((w) => w.location);
  else if (directOnly) affected = direct;
  else affected = affectedSet(repo.workspaces, c.direct);
  const nodeScripts = c.nodeScripts || c.global;
  const scriptDirs = nodeScripts && !directOnly ? SCRIPT_TEST_DIRS : [...c.scriptDirs].sort();
  const forge = c.global ? repo.forge : [...c.forge].sort();
  const builds = buildsNeeded(repo.workspaces, affected);
  const result = {
    base: opts.files ? null : opts.base,
    ...changes,
    files: changes.paths.length,
    directOnly,
    global: c.global,
    direct,
    affected,
    builds,
    forge,
    nodeScripts,
    scriptDirs,
    unmapped: c.unmapped,
  };

  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Changed files: ${result.files}${c.global ? '  (global change: all local targets)' : ''}`);
    if (directOnly) console.log('Rerun without --direct to include dependents and all applicable script suites.');
    console.log(`Directly changed workspaces: ${result.direct.join(' ') || '-'}`);
    console.log(`Affected workspaces (${affected.length}): ${affected.join(' ') || '-'}`);
    console.log(`Libraries to build first (${builds.length}): ${builds.join(' ') || '-'}`);
    console.log(`Foundry projects: ${forge.join(' ') || '-'}`);
    console.log(`Node script tests: ${scriptDirs.join(' ') || 'no'}`);
    if (scriptDirs.includes('scripts/testnet') || scriptDirs.includes('scripts/tests'))
      console.log('Script prerequisites: npm run build -w packages/chain-adapters' + (scriptDirs.includes('scripts/testnet') ? ' and Foundry cast' : ''));
    else if (scriptDirs.includes('scripts/pages'))
      console.log('Script prerequisite: npm run build -w packages/invoice-schema');
    if (c.unmapped.length)
      console.log(`Unmapped (check by hand: CI, deploy, infra, integrations): ${c.unmapped.join(' ')}`);
  }
  if (!opts.run) return;

  if (affected.length) buildPrerequisites(builds, repo.workspaces, directOnly);
  const scripts = new Map(repo.workspaces.map((w) => [w.location, w.scripts]));
  for (const check of opts.checks) {
    const targets = affected.filter((loc) => scripts.get(loc).includes(check));
    if (targets.length) run('npm', ['run', check, ...targets.flatMap((t) => ['-w', t])]);
  }
  if (opts.checks.includes('test')) {
    if (forge.length && !hasCmd('forge')) {
      console.error(
        `\nSKIPPED forge tests for ${forge.join(', ')}: forge is not installed (Foundry v1.8.5, see .devcontainer).`,
      );
      process.exitCode = 2;
    } else {
      for (const p of forge) {
        const dir = join(root, p);
        // payer-hiding-contracts tests need the gitignored ERC-4337 EntryPoint fixture (as in ci.yml contracts-extra).
        if (existsSync(join(dir, 'scripts/fetch-entrypoint.sh')))
          run('bash', ['scripts/fetch-entrypoint.sh'], dir);
        run('forge', ['build'], dir);
        // FOUNDRY_PROFILE=dev cuts fuzz runs 10000 -> 256 for iteration; CI runs the full default profile.
        run('forge', ['test'], dir, {
          ...process.env,
          FOUNDRY_PROFILE: process.env.FOUNDRY_PROFILE ?? 'dev',
        });
        run('forge', ['fmt', '--check'], dir);
      }
    }
    if (nodeScripts) {
      const patterns = scriptDirs.map((d) => `${d}/*.test.mjs`);
      const tests = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...patterns)
        .split('\0')
        .filter((f) => f && existsSync(join(root, f)));
      if (tests.length) run('node', ['--test', ...tests]);
    }
  }
  if (c.unmapped.length) {
    console.error(
      `\nINCOMPLETE: no check mapping for ${c.unmapped.join(' ')}. ` +
        'Only the mapped checks ran; run the CI, deploy, infra or integration checks for these paths separately.',
    );
    process.exitCode = 2;
  }
}

try {
  main();
} catch (e) {
  console.error(`affected: ${e.message}`);
  process.exit(1);
}
