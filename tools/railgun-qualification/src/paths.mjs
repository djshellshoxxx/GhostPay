// Repo-relative locations and tool lookup for the harness (R1, W6S-05: no session-specific absolute paths).
//
//   HARNESS_ROOT      tools/railgun-qualification
//   REPO_ROOT         the repository checkout that contains the harness
//   DEFAULT_FIXTURES  <repo>/.integration-fixtures (gitignored; override with RG_FIXTURES)
//
// Tool binaries (anvil, forge, cast) come from an env override (ANVIL_BIN, FORGE_BIN, CAST) or from PATH.
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = resolve(HARNESS_ROOT, '..', '..');
export const DEFAULT_FIXTURES = join(REPO_ROOT, '.integration-fixtures');

const executable = (f) => {
  try {
    if (!statSync(f).isFile()) return false;
    accessSync(f, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Executable for `name`: `env[envName]` when set (null when that file is missing: a set override never falls back),
 * else the first executable `name` on `env.PATH`, else null.
 */
export function resolveBin(envName, name, env = process.env) {
  const override = env[envName];
  if (override !== undefined && override !== '') return executable(override) ? override : null;
  for (const dir of String(env.PATH ?? '').split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) continue;
    const f = join(dir, name);
    if (executable(f)) return f;
  }
  return null;
}
