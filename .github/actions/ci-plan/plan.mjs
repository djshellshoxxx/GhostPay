#!/usr/bin/env node
// Decides which ci.yml jobs a run needs, from the event, the draft state and the changed files. Pure planFor() plus a
// small CLI that reads git; no dependency, no network, no token. Workspace scope comes from scripts/agent/affected.mjs.
//
// Tiers (docs/developer/ci.md):
//   docs    pull request that changes only docs/ or *.md: no job (once ready, only against the default branch)
//   draft   push to a draft pull request: one Linux gate over the affected workspaces and Foundry projects
//   full    pull request that is ready for review, and pushes to main: every job, without the frozen suites unless
//           their own files changed
//   all     manual run or release caller: every job, frozen suites included
//   frozen  nightly caller: only the frozen suites
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Canceled FHE and frozen P14 (docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md). No active workspace depends on any of them;
 * scripts/tests/ci-plan.test.mjs fails when that changes. ci.yml excludes the same list from its rest shards.
 */
export const FROZEN_WORKSPACES = [
  'packages/confidential-amounts',
  'packages/confidential-contracts',
  'packages/pool-circuits',
  'packages/pool-prover',
  'packages/pool-relayer',
  'packages/pool-sdk',
];
const FROZEN_FORGE = ['pool-contracts'];
const ACTIVE_FORGE = ['payer-hiding-contracts'];
const FORGE_PROJECTS = ['packages/contracts', 'packages/payer-hiding-contracts', 'packages/pool-contracts'];

/** The jobs themselves: a change to how a suite runs is tested by running it. */
const CI_FILES = /^\.github\/(workflows\/ci\.yml$|actions\/)/;

/** What the frozen suites test, the inputs outside their own directories included. */
const FROZEN_FILES = [
  CI_FILES,
  ...[...FROZEN_WORKSPACES, ...FROZEN_FORGE.map((p) => `packages/${p}`)].map((d) => new RegExp(`^${d}/`)),
  /^test-vectors\/shielded-pool\.json$/,
];

/** The stopped GhostID offline review (docs/ai/STOP_WORK_20261125.md) and the code that keeps it out of a build. */
const GHOSTID_FILES = [
  CI_FILES,
  /^apps\/web\/src\/features\/future\/ghostid\//,
  /^apps\/web\/src\/components\/MerchantProfilePanel\b/,
  /^apps\/web\/src\/stoppedProductRoutes\b/,
  /^apps\/web\/e2e\/future-ghostid\.spec\.ts$/,
  /^apps\/web\/scripts\/(localBuildProfile|stoppedProducts)\b/,
];

const DOCS_ONLY = /^docs\/|\.md$/;

/** Jobs of the full matrix. `draft-gate` replaces them on a draft; `plan` and `secrets-and-egress` always run. */
export const FULL_JOBS = ['ts-build', 'ts-check', 'ts-lint', 'ts-test', 'e2e', 'ghostid-native', 'lean-candidate',
  'contracts-test', 'contracts-coverage', 'contracts-slither', 'contracts-extra'];
const FROZEN_JOBS = ['ts-build', 'ts-test', 'ghostid-native', 'contracts-extra'];
const TEST_GROUPS = ['web', 'rest-0', 'rest-1'];

export function tierFor({ event, draft, requested }) {
  if (requested) {
    if (!['all', 'frozen'].includes(requested)) throw new Error(`unknown tier: ${requested}`);
    return requested;
  }
  if (event === 'pull_request') return draft ? 'draft' : 'full';
  return event === 'push' ? 'full' : 'all';
}

/**
 * @param {{ event: string, draft?: boolean, requested?: string, files: string[] | null, defaultBase?: boolean,
 *           affected?: { global: boolean, direct: string[], affected: string[], nodeScripts: boolean, unmapped: string[] } }} input
 *   `files` null means the change list is unknown: a full run then includes the frozen suites, and a draft run fails.
 *   `affected` is the --json output of affected.mjs, needed on drafts only.
 *   `defaultBase` says that the pull request targets the default branch. A documentation change stacked on a code branch
 *   gets the full matrix when it is ready: retargeting it later starts no new run, and its checks would then vouch for
 *   the code below it.
 */
export function planFor({ event, draft = false, requested = '', files, defaultBase = false, affected }) {
  const tier = tierFor({ event, draft, requested });
  const none = { groups: [], forge: [], ghostidOptIn: false, gate: null };
  if (event === 'pull_request' && !requested && (draft || defaultBase) && files?.length > 0 && files.every((f) => DOCS_ONLY.test(f))) {
    return { ...none, tier: 'docs', jobs: [] };
  }
  if (tier === 'draft') {
    if (files === null || !affected) throw new Error('the changed files of this draft are unknown');
    return { ...none, tier, jobs: ['draft-gate'], gate: gateScope(files, affected) };
  }
  const touched = (patterns) => tier !== 'full' || files === null || files.some((f) => patterns.some((p) => p.test(f)));
  const frozen = touched(FROZEN_FILES);
  const active = tier !== 'frozen';
  return {
    tier,
    jobs: [...(active ? FULL_JOBS : FROZEN_JOBS)],
    groups: [...(active ? TEST_GROUPS : []), ...(frozen ? ['frozen'] : [])],
    forge: [...(active ? ACTIVE_FORGE : []), ...(frozen ? FROZEN_FORGE : [])],
    ghostidOptIn: touched(GHOSTID_FILES),
    gate: null,
  };
}

/**
 * What the draft gate runs.
 *   typecheck  every affected workspace (all of them when a root input such as the lockfile changed)
 *   lint       the changed workspaces
 *   test       every affected workspace except the web app; only the changed ones when a root input changed
 *   web        the web test files that reach the change, when the web app itself changed (its suite takes 17 minutes)
 *   forge      the changed Foundry projects
 *   scripts    the repository script tests, when scripts, workflows or any path without an owner changed
 *   kit        the hosting kit's own checks (it is not an npm workspace), when its files changed
 * Frozen suites run only when their own files changed.
 */
export function gateScope(files, affected) {
  const changed = new Set(affected.direct);
  const live = affected.affected.filter((w) => changed.has(w) || !FROZEN_WORKSPACES.includes(w));
  return {
    typecheck: live,
    lint: live.filter((w) => changed.has(w)),
    test: live.filter((w) => w !== 'apps/web' && (!affected.global || changed.has(w))),
    web: changed.has('apps/web'),
    forge: FORGE_PROJECTS.filter((p) => files.some((f) => f.startsWith(`${p}/`) && !DOCS_ONLY.test(f))),
    scripts: affected.nodeScripts || affected.unmapped.length > 0,
    kit: files.some((f) => f.startsWith('tools/portable-hosting-kit/')),
  };
}

// ----- CLI --------------------------------------------------------------------------------------------------------

/** Rename detection off, also inside affected.mjs: a file moved out of a workspace is a change of that workspace. */
const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'diff.renames', GIT_CONFIG_VALUE_0: 'false' };
const git = (args) => execFileSync('git', args, { encoding: 'utf8', env: gitEnv, maxBuffer: 1 << 28 });

/** Files that differ between commit `base` and HEAD, or null when `base` is empty or not a commit of this checkout. */
export function changedFiles(base, run = git) {
  if (!/^[0-9a-f]{40}$/.test(base ?? '')) return null;
  try {
    return run(['diff', '--name-only', '-z', `${base}^{commit}`, 'HEAD']).split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

function main() {
  const { EVENT: event = '', DRAFT = '', TIER: requested = '', BASE = '', DEFAULT_BASE = '', GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const draft = DRAFT === 'true';
  const files = changedFiles(BASE);
  const affected = files !== null && tierFor({ event, draft, requested }) === 'draft'
    ? JSON.parse(execFileSync(process.execPath, ['scripts/agent/affected.mjs', '--base', BASE, '--json'],
      { encoding: 'utf8', env: gitEnv, maxBuffer: 1 << 28 }))
    : undefined;
  const plan = planFor({ event, draft, requested, files, defaultBase: DEFAULT_BASE === 'true', affected });
  const out = { tier: plan.tier, jobs: plan.jobs, groups: plan.groups, forge: plan.forge, ghostid_opt_in: plan.ghostidOptIn, gate: plan.gate };
  const lines = Object.entries(out).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `\`\`\`text\n${lines.join('\n')}\n\`\`\`\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
