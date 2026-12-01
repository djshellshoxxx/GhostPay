import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

export const PROFILES = Object.freeze({
  smoke: Object.freeze({ cases: 32, stress: 16, schedules: 16, timeoutMs: 60_000, heapMiB: 768 }),
  qualification: Object.freeze({ cases: 512, stress: 128, schedules: 256, timeoutMs: 180_000, heapMiB: 768 }),
  stress: Object.freeze({ cases: 4096, stress: 512, schedules: 1024, timeoutMs: 300_000, heapMiB: 768 }),
});
const ID = /^[a-z][a-z0-9-]{0,63}$/;
const SEED = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Forward operating-system essentials only; never inherit wallet/RPC/API credentials or Node preload hooks. */
export function childEnvironment(parent, budget) {
  const allowed = new Set(['path', 'systemroot', 'windir', 'temp', 'tmp', 'tmpdir', 'home', 'userprofile',
    'localappdata', 'appdata', 'pathext', 'comspec', 'systemdrive', 'number_of_processors', 'tz', 'lang', 'lc_all']);
  const env = Object.fromEntries(Object.entries(parent).filter(([key, value]) => allowed.has(key.toLowerCase()) && typeof value === 'string'));
  return { ...env, CI: '1', NO_COLOR: '1', GP_QUAL_SEED: budget.seed,
    GP_QUAL_CASES: String(budget.cases), GP_QUAL_STRESS: String(budget.stress), GP_QUAL_SCHEDULES: String(budget.schedules) };
}

export function parseOptions(args) {
  const options = { features: ['all'], profile: 'smoke', seed: 'ghostpay-qualification-20261201', list: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error('CONFIG: duplicate option');
    seen.add(flag);
    if (flag === '--list') { options.list = true; continue; }
    if (!['--feature', '--profile', '--seed'].includes(flag)) throw new Error('CONFIG: unknown option');
    const value = args[++i];
    if (typeof value !== 'string' || value.startsWith('--')) throw new Error('CONFIG: missing value');
    if (flag === '--feature') {
      const ids = value.split(',');
      if (!ids.every((id) => ID.test(id)) || (ids.includes('all') && ids.length > 1)) throw new Error('CONFIG: feature selector');
      options.features = ids;
    } else if (flag === '--profile') {
      if (!Object.hasOwn(PROFILES, value)) throw new Error('CONFIG: profile');
      options.profile = value;
    } else {
      if (!SEED.test(value)) throw new Error('CONFIG: seed');
      options.seed = value;
    }
  }
  return options;
}

export function selectFeatures(registry, ids) {
  if (ids.length === 1 && ids[0] === 'all') return registry.filter((f) => f.disposition === 'in-scope');
  return [...new Set(ids)].map((id) => {
    const feature = registry.find((f) => f.id === id);
    if (!feature) throw new Error('UNKNOWN_FEATURE');
    if (feature.disposition !== 'in-scope') throw new Error('EXCLUDED_FEATURE');
    return feature;
  });
}

export function summarizeFeature(feature, checks) {
  const terminalFailure = checks.some((r) => !['passed', 'blocked', 'skipped'].includes(r.status));
  const incomplete = checks.length === 0 || checks.some((r) => r.status !== 'passed' ||
    !Number.isSafeInteger(r.assertions) || r.assertions < 1 || (r.skippedAssertions ?? 0) > 0);
  return {
    id: feature.id,
    testStatus: terminalFailure ? 'failed' : incomplete ? 'blocked' : 'passed',
    completionStatus: 'unverified',
    pendingAcceptanceGates: [...(feature.acceptanceGates ?? [])],
    checks,
  };
}

/** Captures counts only. Child stdout/stderr is never included in public evidence. */
export async function runBounded(command, args, { cwd, timeoutMs, maxOutputBytes, signal, env } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000 ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 16_777_216) {
    throw new Error('CONFIG: process limits');
  }
  if (signal?.aborted) return { status: 'cancelled', exitCode: null, outputBytes: 0, durationMs: 0 };
  const started = performance.now();
  return new Promise((resolve) => {
    let forced;
    let outputBytes = 0;
    let completed = false;
    let child;
    let timer;
    const finish = (status, code = null) => {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve({ status, exitCode: code, outputBytes, durationMs: Math.ceil(performance.now() - started) });
    };
    const stop = (reason) => {
      if (completed || forced) return;
      forced = reason;
      child?.kill('SIGKILL');
    };
    const cancel = () => stop('cancelled');
    try {
      child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch {
      finish('launch-error');
      return;
    }
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) stop('output-limit');
    });
    child.once('error', () => finish(forced ?? 'launch-error'));
    child.once('close', (code) => finish(forced ?? (code === 0 ? 'passed' : 'failed'), code));
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    timer = setTimeout(() => stop('timed-out'), timeoutMs);
    timer.unref();
  });
}
