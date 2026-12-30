import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FullConfig } from '@playwright/test';

// Global setup of playwright.railgun.config.ts: what a run needs, and the builds that it tests.

export const WEB = resolve(import.meta.dirname, '../..');
export const REPO = resolve(WEB, '../..');
const TOOLS = join(REPO, 'tools');
const RUNTIME = join(TOOLS, 'railgun-runtime');
/** Everything a run writes, except `dist` of the packages. Git ignores both. */
export const OUT = join(WEB, 'test-results/railgun');
/** The runtime that this run built from the source, and that the server gives to the browser. */
export const RUNTIME_DIST = join(OUT, 'runtime');

/** The builds of a run. `flag` is the one with the view and the pin of {@link RUNTIME_DIST}. */
export type BuildName = 'default' | 'lean' | 'flag' | 'wrong-pin' | 'no-pin';
export const distOf = (name: BuildName): string => join(OUT, 'builds', name);

/** Loads a module of `tools/`. That code is not part of a workspace, so its types are given here. */
export const loadTool = async <T>(path: string): Promise<T> => await import(pathToFileURL(join(TOOLS, path)).href) as T;


const EVIDENCE = 'apps/web/e2e/railgun/evidence/';
const git = (...args: string[]): string => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' });
/** The commit of the run, and whether the tree has changes. */
function sourceFacts(): { readonly commit: string; readonly dirty: boolean } {
  const changed = git('status', '--porcelain', '--untracked-files=all').split('\n').filter((l) => l !== '' && !l.slice(3).startsWith(EVIDENCE));
  return { commit: git('rev-parse', 'HEAD').trim(), dirty: changed.length > 0 };
}

/** Every missing thing with the command that brings it. An empty list means that the run can start. */
async function findMissing(): Promise<string[]> {
  const missing: string[] = [];
  const { resolveBin } = await loadTool<{ resolveBin: (env: string, name: string) => string | null }>('railgun-qualification/src/paths.mjs');
  for (const [env, name] of [['FORGE_BIN', 'forge'], ['ANVIL_BIN', 'anvil']] as const) {
    if (resolveBin(env, name) === null) missing.push(`${name}: install Foundry v1.8.5 and put it on PATH, or set ${env}`);
  }
  const need = (file: string, how: string): void => { if (!existsSync(file)) missing.push(`${file}: ${how}`); };
  for (const file of readdirSync(WEB).filter((f) => /^\.env(?:\.|$)/.test(f) && f !== '.env.example')) missing.push(`a build without ${join(WEB, file)}: Vite reads this file and git ignores it, so move it away`);
  need(join(RUNTIME, 'node_modules/ethers'), 'run npm ci --ignore-scripts in tools/railgun-runtime');
  need(join(RUNTIME, '.cache/artifacts'), 'run npm run artifacts in tools/railgun-runtime');
  const harness = resolve(process.env['RG_HARNESS'] ?? join(TOOLS, 'railgun-qualification'));
  const installed = join(harness, 'node_modules/circomlibjs');
  need(installed, 'run npm ci --ignore-scripts in tools/railgun-qualification, or set RG_HARNESS');
  if (existsSync(installed)) {
    const c = await import(pathToFileURL(join(harness, 'src/contracts.mjs')).href) as { RG_SOURCE: string; FIXTURES: string; contractsOut: () => string };
    const how = 'run node scripts/integration/prepare-external-fixtures.mjs in the repository root, or set RG_FIXTURES';
    need(join(c.RG_SOURCE, 'contracts/logic/RailgunSmartWallet.sol'), how);
    for (const name of ['rg-oz', 'rg-oz-upgradeable']) need(join(c.FIXTURES, 'dependencies', name, 'package/package.json'), how);
    need(join(c.contractsOut(), 'TestToken.sol/TestToken.json'), `${how} (RG_CONTRACTS_OUT names another build folder)`);
  }
  return missing;
}

/** The variables that change a build. Those of the caller do not count, so every run makes the same builds. */
const isBuildVariable = (name: string): boolean => name.startsWith('VITE_') || name === 'GP_COMMIT' || name.startsWith('GHOSTPAY_');

/** Runs a command that makes something, and gives its output only when it fails. */
function make(what: string, cwd: string, env: NodeJS.ProcessEnv, [command = '', ...args]: readonly string[]): void {
  try {
    execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    const { stdout = '', stderr = '' } = e as { stdout?: string; stderr?: string };
    throw new Error(`The ${what} build failed at "${[command, ...args].join(' ')}":\n${stdout}${stderr}`, { cause: e });
  }
}

type Manifest = { readonly name: string; readonly dependencies?: Readonly<Record<string, string>> };
/** The packages of this repository that the app is built from, dependencies first. */
function libraries(): string[] {
  const manifest = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;
  const packages = new Map(readdirSync(join(REPO, 'packages')).map((d) => join(REPO, 'packages', d)).filter((d) => existsSync(join(d, 'package.json'))).map((d) => [manifest(d).name, manifest(d)]));
  const found = new Set<string>();
  const visit = ({ dependencies = {} }: Manifest): void => {
    for (const name of Object.keys(dependencies)) {
      const next = packages.get(name);
      if (next === undefined || found.has(name)) continue;
      visit(next);
      found.add(name);
    }
  };
  visit(manifest(WEB));
  return [...found];
}

function buildApp(name: BuildName, variables: Readonly<Record<string, string>>, env: NodeJS.ProcessEnv): void {
  const dist = distOf(name);
  for (const step of [['npx', '--no', '--', 'vite', 'build', '--logLevel', 'warn', '--outDir', dist, '--emptyOutDir'], ['node', 'e2e/devnet/scan-dist.mjs', dist]]) make(name, WEB, { ...env, ...variables }, step);
}

/**
 * Git ignores every build, so an old one would go unseen. Everything is built from the source of this commit: the packages
 * of the app, the runtime and the app. Then the facts of the run go into the JSON report, and evidence.mjs reads them there.
 */
export default async function setup(config: FullConfig): Promise<void> {
  const missing = await findMissing();
  if (missing.length > 0) throw new Error(`The RAILGUN browser run cannot start. Missing:\n - ${missing.join('\n - ')}`);
  const source = sourceFacts();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !isBuildVariable(k)));
  rmSync(join(OUT, 'builds'), { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  for (const name of libraries()) make(name, REPO, env, ['npm', 'run', 'build', '-w', name]);
  make('runtime', RUNTIME, env, ['node', 'build.mjs', '--out', RUNTIME_DIST]);
  const pin = createHash('sha256').update(readFileSync(join(RUNTIME_DIST, 'manifest.json'))).digest('hex');
  const view = { VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN: '1' };
  const pinned = (sha256Hex: string): Record<string, string> => ({ ...view, VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256: sha256Hex });
  const wrong = `${pin.startsWith('0') ? '1' : '0'}${pin.slice(1)}`;
  const builds: ReadonlyArray<readonly [BuildName, Readonly<Record<string, string>>]> = [
    ['default', {}], ['lean', { GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean' }], ['flag', pinned(pin)], ['wrong-pin', pinned(wrong)], ['no-pin', view],
  ];
  for (const [name, variables] of builds) buildApp(name, variables, env);
  config.metadata['railgun'] = { ...source, runtimeManifestSha256: pin };
}
