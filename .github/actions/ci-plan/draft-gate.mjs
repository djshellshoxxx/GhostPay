#!/usr/bin/env node
// Runs the scope that plan.mjs chose for a draft pull request (GATE, JSON). Every step runs even after a failure, so
// one push shows everything that is broken; the process then exits 1. commandsFor() is pure and tested without npm.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadRepo } from '../../../scripts/agent/workspaces.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));

/** Workspaces whose anvil suites read packages/contracts/out. They must run here, not skip (REQUIRE_ANVIL). */
const ANVIL = ['packages/chain-adapters', 'packages/policy-scheme', 'packages/light-indexer', 'packages/amount-blur', 'apps/relayer'];
/** The quick checks of ts-check in ci.yml. The examples and the locale catalogs have no other test. */
const QUICK_CHECKS = [
  ['scripts/check-chain-matrix.mjs'],
  ['--test', 'apps/web/scripts/localBuildProfile.test.mjs'],
  ['--test', 'examples/merchant-checkout/money.test.mjs', 'examples/pos-terminal/parity.test.mjs', 'examples/pos-terminal/session.test.mjs'],
  ['scripts/i18n/check.mjs'],
];
const SCRIPT_TEST_DIRS = ['scripts/testnet', 'scripts/regtest', 'scripts/tests', 'scripts/agent'];

const testsIn = (dir) => readdirSync(join(root, dir)).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => `${dir}/${f}`);

/** @returns {{ cmd: string, args: string[], cwd?: string, env?: Record<string, string>, required?: boolean }[]} */
export function commandsFor(gate, repo, { anvil, solc, has = (p) => existsSync(join(root, p)) }) {
  const out = [];
  const npm = (script, workspaces, env) => {
    const targets = workspaces.filter((w) => repo.workspaces.find((r) => r.location === w)?.scripts.includes(script));
    if (targets.length) out.push({ cmd: 'npm', args: ['run', script, ...targets.flatMap((w) => ['-w', w])], env });
  };
  const native = { ANVIL_BIN: anvil, SOLC_BIN: solc, REQUIRE_ANVIL: '1' };
  // Consumers import dependencies from dist/. All libraries are built, because some tests import workspaces that their
  // package.json does not declare (apps/web: ux-receipts, relayer-guard), so the declared graph would miss them.
  if (gate.scripts || gate.typecheck.length) out.push({ cmd: 'npm', args: ['run', 'build:libs'], required: true });
  if (gate.scripts || gate.web || gate.test.some((w) => ANVIL.includes(w))) {
    out.push({ cmd: 'forge', args: ['build'], cwd: 'packages/contracts', required: true });
  }
  if (gate.scripts || gate.web) for (const args of QUICK_CHECKS) out.push({ cmd: 'node', args });
  if (gate.kit) out.push({ cmd: 'npm', args: ['run', 'check'], cwd: 'tools/portable-hosting-kit' });
  npm('typecheck', gate.typecheck);
  npm('lint', gate.lint);
  npm('test', gate.test.filter((w) => ANVIL.includes(w)), native);
  npm('test', gate.test.filter((w) => !ANVIL.includes(w)));
  if (gate.web) {
    // HEAD^1 is the base branch (plan.mjs). Coverage thresholds only make sense for the whole suite, and the CPU-heavy
    // second pass (vitest.nocov.config.ts, minutes for a single file) belongs to the full matrix.
    out.push({ cmd: 'npx', args: ['vitest', 'run', '--config', 'vite.config.ts', '--changed', 'HEAD^1', '--coverage.enabled=false'], cwd: 'apps/web', env: native });
  }
  for (const p of gate.forge) {
    // The same steps as contracts-test and contracts-extra, with the short fuzz profile of the project.
    if (has(`${p}/scripts/fetch-entrypoint.sh`)) out.push({ cmd: 'bash', args: ['scripts/fetch-entrypoint.sh'], cwd: p, required: true });
    out.push({ cmd: 'forge', args: ['build', '--sizes'], cwd: p });
    out.push({ cmd: 'forge', args: ['test'], cwd: p, env: { FOUNDRY_PROFILE: 'dev' } });
    out.push({ cmd: 'forge', args: ['fmt', '--check'], cwd: p });
    if (has(`${p}/scripts/check-natspec.sh`)) out.push({ cmd: 'bash', args: ['scripts/check-natspec.sh'], cwd: p });
  }
  if (gate.scripts) {
    out.push({ cmd: 'node', args: ['--test', ...SCRIPT_TEST_DIRS.flatMap(testsIn)] });
    out.push({ cmd: 'node', args: ['--test', ...testsIn('scripts/recovery')], env: { REQUIRE_ANVIL: '1' } });
  }
  return out;
}

function main() {
  const anvil = spawnSync('sh', ['-c', 'command -v anvil'], { encoding: 'utf8' }).stdout.trim();
  const commands = commandsFor(JSON.parse(process.env.GATE), loadRepo(root), { anvil, solc: join(homedir(), '.svm/0.8.28/solc-0.8.28') });
  if (commands.length === 0) console.log('No workspace, Foundry project or script is affected.');
  const failed = [];
  for (const { cmd, args, cwd = '.', env, required } of commands) {
    const line = `${cwd === '.' ? '' : `(cd ${cwd}) `}${[cmd, ...args].join(' ')}`;
    console.log(`::group::${line}`);
    const started = Date.now();
    const r = spawnSync(cmd, args, { cwd: join(root, cwd), env: { ...process.env, ...env }, stdio: 'inherit' });
    console.log('::endgroup::');
    const ok = r.status === 0;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${Math.round((Date.now() - started) / 1000)}s ${line}`);
    if (!ok) failed.push(line);
    if (!ok && required) break; // Everything after a failed build or fixture would fail for the same reason.
  }
  for (const line of failed) console.log(`::error::${line}`);
  process.exit(failed.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
