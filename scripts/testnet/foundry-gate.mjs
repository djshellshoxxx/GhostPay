// Decides whether tests that shell out to Foundry's `cast` run, skip (with a reason) or fail.
// A skip is not a pass: under CI or REQUIRE_FOUNDRY=1 a missing `cast` is a failure, never a skip.
import { spawnSync } from 'node:child_process';

/** True when the environment demands Foundry: REQUIRE_FOUNDRY=1 or any CI run (CI=true / CI=1). */
export function foundryRequired(env) {
  return env.REQUIRE_FOUNDRY === '1' || env.CI === 'true' || env.CI === '1';
}

/**
 * @param {{ env: Record<string, string | undefined>, hasCast: boolean }} input
 * @returns {{ skip: string | false, fail: string | false }} skip: reason to skip; fail: message to fail with.
 */
export function foundryGate({ env, hasCast }) {
  if (hasCast) return { skip: false, fail: false };
  if (foundryRequired(env)) return { skip: false, fail: 'Foundry `cast` not found on PATH, but CI or REQUIRE_FOUNDRY=1 requires it (a skip is not a pass)' };
  return { skip: 'Foundry `cast` not found on PATH; install Foundry or set REQUIRE_FOUNDRY=1 to fail instead of skipping', fail: false };
}

/** Probe for `cast` using the given PATH. */
export function castAvailable(path) {
  const r = spawnSync('cast', ['--version'], { env: { PATH: path }, stdio: 'ignore' });
  return r.error === undefined && r.status === 0;
}
