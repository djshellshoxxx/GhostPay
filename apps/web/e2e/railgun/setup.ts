import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Global setup of playwright.railgun.config.ts: what a run needs, and the builds that it tests.

export const WEB = resolve(import.meta.dirname, '../..');
export const REPO = resolve(WEB, '../..');
const TOOLS = join(REPO, 'tools');
const RUNTIME = join(TOOLS, 'railgun-runtime');
/** The built runtime that the server gives to the browser. */
export const RUNTIME_DIST = join(RUNTIME, 'dist/railgun-runtime');
/** Everything a run writes. Git ignores it. */
export const OUT = join(WEB, 'test-results/railgun');

/** The builds of a run. `flag` is the one with the view and the pin of {@link RUNTIME_DIST}. */
export type BuildName = 'default' | 'lean' | 'flag' | 'wrong-pin' | 'no-pin';
export const distOf = (name: BuildName): string => join(OUT, 'builds', name);

/** Loads a module of `tools/`. That code is not part of a workspace, so its types are given here. */
export const loadTool = async <T>(path: string): Promise<T> => await import(pathToFileURL(join(TOOLS, path)).href) as T;

const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');
/** SHA-256 of the manifest of the runtime build, or null without one. */
const manifestSha256 = (): string | null => {
  const file = join(RUNTIME_DIST, 'manifest.json');
  return existsSync(file) ? sha256(file) : null;
};

const EVIDENCE = 'apps/web/e2e/railgun/evidence/';
const git = (...args: string[]): string => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' });
/** What the run is made from. It is read before the first test, and evidence.mjs copies it from the JSON report. */
export function runFacts(): { readonly commit: string; readonly dirty: boolean; readonly runtimeManifestSha256: string | null } {
  const changed = git('status', '--porcelain', '--untracked-files=all').split('\n').filter((l) => l !== '' && !l.slice(3).startsWith(EVIDENCE));
  return { commit: git('rev-parse', 'HEAD').trim(), dirty: changed.length > 0, runtimeManifestSha256: manifestSha256() };
}

/** Every missing thing with the command that brings it. An empty list means that the run can start. */
async function findMissing(): Promise<string[]> {
  const missing: string[] = [];
  const { resolveBin } = await loadTool<{ resolveBin: (env: string, name: string) => string | null }>('railgun-qualification/src/paths.mjs');
  for (const [env, name] of [['FORGE_BIN', 'forge'], ['ANVIL_BIN', 'anvil']] as const) {
    if (resolveBin(env, name) === null) missing.push(`${name}: install Foundry v1.8.5 and put it on PATH, or set ${env}`);
  }
  const need = (file: string, how: string): void => { if (!existsSync(file)) missing.push(`${file}: ${how}`); };
  for (const name of ['settlement-railgun', 'invoice-schema']) need(join(REPO, 'packages', name, 'dist/index.js'), 'run npm run build:libs in the repository root');
  need(join(RUNTIME, 'node_modules/ethers'), 'run npm ci --ignore-scripts in tools/railgun-runtime');
  need(join(RUNTIME_DIST, 'manifest.json'), 'run npm run artifacts and npm run build in tools/railgun-runtime');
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

function build(name: BuildName, variables: Readonly<Record<string, string>>): void {
  const dist = distOf(name);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !isBuildVariable(k))), ...variables };
  const steps = [['npx', '--no', '--', 'vite', 'build', '--logLevel', 'warn', '--outDir', dist, '--emptyOutDir'], ['node', 'e2e/devnet/scan-dist.mjs', dist]];
  for (const [command = '', ...args] of steps) {
    try {
      execFileSync(command, args, { cwd: WEB, env, encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      const { stdout = '', stderr = '' } = e as { stdout?: string; stderr?: string };
      throw new Error(`The ${name} build failed at "${[command, ...args].join(' ')}":\n${stdout}${stderr}`, { cause: e });
    }
  }
}

export default async function setup(): Promise<void> {
  const missing = await findMissing();
  if (missing.length > 0) throw new Error(`The RAILGUN browser run cannot start. Missing:\n - ${missing.join('\n - ')}`);
  const pin = manifestSha256() ?? '';
  rmSync(join(OUT, 'builds'), { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const view = { VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN: '1' };
  const pinned = (sha256Hex: string): Record<string, string> => ({ ...view, VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256: sha256Hex });
  const wrong = `${pin.startsWith('0') ? '1' : '0'}${pin.slice(1)}`;
  const builds: ReadonlyArray<readonly [BuildName, Readonly<Record<string, string>>]> = [
    ['default', {}], ['lean', { GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean' }], ['flag', pinned(pin)], ['wrong-pin', pinned(wrong)], ['no-pin', view],
  ];
  for (const [name, variables] of builds) build(name, variables);
}
