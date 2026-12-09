// Shared campaign harness: arg parsing, failure collection, JSON result line + file.
// Usage in a runner: await runCampaign({ campaign, invariants, defaults, body })
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Rng } from './prng.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const DEFAULT_SEED = 20261209;
export const DEFAULT_OUT_DIR = join(REPO_ROOT, 'docs/agent-results/p12-final/m6');

export function parseArgs(argv, defaults) {
  const out = { seed: DEFAULT_SEED, runs: defaults.runs, outDir: DEFAULT_OUT_DIR, out: undefined, maxMs: defaults.maxMs ?? 600000, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === '--seed') out.seed = Number(val());
    else if (a === '--runs') out.runs = Number(val());
    else if (a === '--out-dir') out.outDir = resolve(val());
    else if (a === '--out') out.out = val();
    else if (a === '--max-ms') out.maxMs = Number(val());
    else if (a === '--verbose') out.verbose = true;
    else if (a === '--selftest') out.selftest = val();
    else if (a === '--no-write') out.noWrite = true;
    else if (defaults.extraArgs?.includes(a)) { out.extra = out.extra ?? {}; out.extra[a] = Number(val()); }
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isSafeInteger(out.seed) || !Number.isSafeInteger(out.runs) || out.runs < 1) throw new Error('--seed and --runs must be integers (runs >= 1)');
  return out;
}

const trunc = (v, n = 700) => { const s = typeof v === 'string' ? v : (() => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } })(); return s.length > n ? `${s.slice(0, n)}...[+${s.length - n}]` : s; };

/** Constructs the context handed to a campaign body. */
export function makeContext(args, campaign) {
  const started = Date.now();
  const ctx = {
    campaign,
    seed: args.seed,
    runs: args.runs,
    selftest: args.selftest,
    extra: args.extra ?? {},
    started,
    deadline: started + args.maxMs,
    cases: 0,
    failures: 0,
    failureSamples: [],
    failureCounts: {},
    counters: {},
    rng: (label) => new Rng(args.seed, `${campaign}/${label}`),
    /** Count one executed case. */
    tick(n = 1) { ctx.cases += n; },
    count(name, n = 1) { ctx.counters[name] = (ctx.counters[name] ?? 0) + n; },
    timeUp() { return Date.now() >= ctx.deadline; },
    /** Record an invariant failure. id is an invariant id; detail/input are truncated. */
    fail(id, detail, input, caseIndex) {
      ctx.failures++;
      ctx.failureCounts[id] = (ctx.failureCounts[id] ?? 0) + 1;
      if (ctx.failureSamples.length < 40 && ctx.failureCounts[id] <= 5) ctx.failureSamples.push({ invariant: id, case: caseIndex ?? ctx.cases, detail: trunc(detail, 400), input: trunc(input) });
      if (args.verbose) process.stderr.write(`FAIL ${id} case=${caseIndex ?? ctx.cases} seed=${args.seed}: ${trunc(detail, 300)}\n`);
    },
  };
  return ctx;
}

export async function runCampaign({ campaign, invariants, defaults, body, argv = process.argv.slice(2) }) {
  const args = parseArgs(argv, defaults);
  const ctx = makeContext(args, campaign);
  let extra = {};
  let crash;
  try {
    extra = (await body(ctx)) ?? {};
  } catch (e) {
    crash = e;
    ctx.fail('HARNESS_CRASH', e instanceof Error ? `${e.name}: ${e.message}\n${e.stack?.split('\n').slice(0, 4).join(' | ')}` : String(e), undefined);
  }
  const result = {
    campaign,
    seed: args.seed,
    runs_executed: ctx.cases,
    failures: ctx.failures,
    duration_ms: Date.now() - ctx.started,
    invariant_list: invariants,
    node_version: process.version,
    main_tree_head_sha: gitHead(REPO_ROOT),
    runs_requested: args.runs,
    time_budget_ms: args.maxMs,
    selftest: args.selftest,
    stopped_by_time_budget: ctx.cases < args.runs && ctx.timeUp(),
    counters: ctx.counters,
    failure_counts: ctx.failureCounts,
    failure_samples: ctx.failureSamples,
    ...extra,
  };
  const line = JSON.stringify(result);
  process.stdout.write(`${line}\n`);
  if (!args.noWrite) {
    mkdirSync(args.outDir, { recursive: true });
    writeFileSync(join(args.outDir, args.out ?? `${campaign}.json`), `${JSON.stringify(result, null, 2)}\n`);
  }
  process.exitCode = ctx.failures > 0 || crash ? 1 : 0;
  return result;
}

/** Dist module loader with a clear error when a build is missing. */
export async function importDist(path) {
  try { return await import(pathToFileURL(path).href); } catch (e) { throw new Error(`cannot import built module ${path}: ${e instanceof Error ? e.message : e}`); }
}

export function distPath(rel) { return join(REPO_ROOT, rel); }

/** `git -C <dir> rev-parse HEAD`, or `unavailable:<reason>` (never throws). */
export function gitHead(dir) {
  try { return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) { return `unavailable:${e instanceof Error ? e.message.split('\n')[0] : String(e)}`; }
}

/** Provenance of a built dist file: its path, mtime (ISO) and size. */
export function distInfo(file) {
  try { const st = statSync(file); return { path: file.startsWith(REPO_ROOT) ? `<repo>${file.slice(REPO_ROOT.length)}` : file, mtime: st.mtime.toISOString(), bytes: st.size }; } catch { return { path: file, mtime: 'unavailable' }; }
}
