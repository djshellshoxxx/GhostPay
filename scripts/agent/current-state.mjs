#!/usr/bin/env node
// Deterministic generator & verifier for docs/ai/CURRENT_STATE.md (hard-capped <= 10 KiB).
// Keeps a tiny, always-verified structural snapshot separate from cold episodic logs
// (docs/ai/HANDOFF.md and the ~984 KB docs/ai/ACTIVE_WORK.md).
//
// Usage:
//   node scripts/agent/current-state.mjs --write   # regenerate docs/ai/CURRENT_STATE.md
//   node scripts/agent/current-state.mjs --check   # fail if missing, stale, oversized, or secret-bearing
//   node scripts/agent/current-state.mjs --live    # print live HEAD/branch/handoff/staleness briefing (read-only)
//   node scripts/agent/current-state.mjs --json    # emit collected state JSON
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LEDGER_REL_PATH,
  containsSecretPattern,
  parseLedger,
  validateLedger,
} from './negative-knowledge.mjs';
import { loadRepo } from './workspaces.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const CURRENT_STATE_REL_PATH = 'docs/ai/CURRENT_STATE.md';
export const MAX_CURRENT_STATE_BYTES = 10 * 1024; // 10 KiB hard cap

const AUTHORITATIVE_DOCS = [
  'AGENTS.md',
  'CLAUDE.md',
  'docs/ai/WORKFLOW.md',
  'docs/ai/STOP_WORK_20261125.md',
  'docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md',
  'docs/ai/SCOPE_RECONCILIATION_20261216.md',
  'docs/ai/HANDOFF.md',
];

function listDirSorted(absDir) {
  if (!existsSync(absDir)) return [];
  return readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}

/** Parse YAML frontmatter `paths:` list from a `.claude/rules/*.md` file if present. */
export function parseRuleFrontmatter(markdown) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
  if (!m) return { scoped: false, paths: [] };
  const body = m[1];
  const paths = [];
  let inPaths = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^paths\s*:/.test(line)) {
      inPaths = true;
      const inline = line.slice(line.indexOf(':') + 1).trim();
      if (inline.startsWith('[') && inline.endsWith(']')) {
        for (const item of inline.slice(1, -1).split(',')) {
          const clean = item.trim().replace(/^["']|["']$/g, '');
          if (clean) paths.push(clean);
        }
        inPaths = false;
      }
      continue;
    }
    if (inPaths) {
      if (line.startsWith('-')) {
        const clean = line.slice(1).trim().replace(/^["']|["']$/g, '');
        if (clean) paths.push(clean);
      } else if (line && !line.startsWith('#')) {
        inPaths = false;
      }
    }
  }
  return { scoped: paths.length > 0, paths };
}

function countDeviationFiles(root) {
  let count = 0;
  for (const group of ['apps', 'packages']) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of listDirSorted(groupDir)) {
      if (!entry.isDirectory()) continue;
      if (existsSync(join(groupDir, entry.name, 'DEVIATIONS.md'))) count++;
    }
  }
  return count;
}

function listSkills(root, relBase) {
  const dir = join(root, relBase);
  const skills = [];
  for (const entry of listDirSorted(dir)) {
    if (!entry.isDirectory()) continue;
    if (existsSync(join(dir, entry.name, 'SKILL.md'))) skills.push(entry.name);
  }
  return skills;
}

function inspectRules(root) {
  const dir = join(root, '.claude/rules');
  const rules = [];
  for (const entry of listDirSorted(dir)) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const content = readFileSync(join(dir, entry.name), 'utf8');
    const fm = parseRuleFrontmatter(content);
    rules.push({
      file: `.claude/rules/${entry.name}`,
      scoped: fm.scoped,
      paths: fm.paths,
    });
  }
  return rules;
}

function inspectPlugins(root) {
  const settingsAbs = join(root, '.claude/settings.json');
  if (!existsSync(settingsAbs)) return { enabled: [], disabled: [] };
  const parsed = JSON.parse(readFileSync(settingsAbs, 'utf8'));
  const enabledPlugins = parsed.enabledPlugins ?? {};
  const enabled = [];
  const disabled = [];
  for (const key of Object.keys(enabledPlugins).sort()) {
    if (enabledPlugins[key]) enabled.push(key);
    else disabled.push(key);
  }
  return { enabled, disabled };
}

/** Collect deterministic structural repo state (safe for CI reproducibility). */
export function collectState(root) {
  const repo = loadRepo(root);
  const appWorkspaces = repo.workspaces.filter((w) => w.location.startsWith('apps/'));
  const packageWorkspaces = repo.workspaces.filter((w) => w.location.startsWith('packages/'));
  const plugins = inspectPlugins(root);
  const rules = inspectRules(root);
  const claudeSkills = listSkills(root, '.claude/skills');
  const agentSkills = listSkills(root, '.agents/skills');
  const deviationCount = countDeviationFiles(root);

  let nkCount = 0;
  const nkAbs = join(root, LEDGER_REL_PATH);
  if (existsSync(nkAbs)) {
    const parsed = parseLedger(readFileSync(nkAbs, 'utf8'));
    nkCount = parsed.entries.length;
  }

  const missingAuthoritative = AUTHORITATIVE_DOCS.filter((p) => !existsSync(join(root, p)));

  return {
    appsCount: appWorkspaces.length,
    apps: appWorkspaces.map((w) => w.location),
    packagesCount: packageWorkspaces.length,
    forgeProjects: repo.forge,
    deviationCount,
    plugins,
    rules,
    claudeSkills,
    agentSkills,
    negativeKnowledgeCount: nkCount,
    hasClaudeIgnore: existsSync(join(root, '.claudeignore')),
    missingAuthoritative,
  };
}

/** Render compact deterministic docs/ai/CURRENT_STATE.md (always <= 10 KiB). */
export function renderCurrentState(state) {
  const alwaysRules = state.rules.filter((r) => !r.scoped);
  const scopedRules = state.rules.filter((r) => r.scoped);

  const lines = [
    '# GhostPay current state snapshot (generated)',
    '',
    '<!-- Generated by `node scripts/agent/current-state.mjs --write`. Do not edit by hand; hard-capped <= 10 KiB. -->',
    '',
    'Read this snapshot first instead of scanning historical docs (`docs/consolidation/`, `docs/handoffs/`, `docs/remote/`, `docs/future/`) or reading `docs/ai/ACTIVE_WORK.md` (~984 KB) in full. For live commit/branch/handoff freshness run `node scripts/agent/current-state.mjs --live`.',
    '',
    '## Authoritative control documents',
    '',
    '- Root & workflow: [AGENTS.md](../../AGENTS.md), [CLAUDE.md](../../CLAUDE.md), [WORKFLOW.md](WORKFLOW.md)',
    '- Release & product scope: [STOP_WORK_20261125.md](STOP_WORK_20261125.md) (10 excluded products remain dormant; mandatory shared-core privacy preserved)',
    '- Cryptography scope: [OWNER_SCOPE_20261215_PPV2_HOLD.md](OWNER_SCOPE_20261215_PPV2_HOLD.md) & [SCOPE_RECONCILIATION_20261216.md](SCOPE_RECONCILIATION_20261216.md) (PPv2 paused, RAILGUN deferred, custom P14 frozen, FHE canceled)',
    '- Recent integration history: top section only of [HANDOFF.md](HANDOFF.md)',
    '- Coordination claims: query `docs/ai/ACTIVE_WORK.md` by path/term; do not read in full',
    '',
    '## Repository topology',
    '',
    `- **npm workspaces:** ${state.appsCount} apps (${state.apps.map((a) => `\`${a}\``).join(', ')}) + ${state.packagesCount} packages`,
    `- **Foundry projects:** ${state.forgeProjects.length} (${state.forgeProjects.map((f) => `\`${f}\``).join(', ')})`,
    `- **Module deviation ledgers:** ${state.deviationCount} \`DEVIATIONS.md\` files across \`apps/\` and \`packages/\``,
    `- **Negative knowledge ledger:** \`${LEDGER_REL_PATH}\` (${state.negativeKnowledgeCount} Git-blob-pinned entries; auto-invalidates on file change)`,
    `- **Default indexing exclusions:** ${state.hasClaudeIgnore ? '[.claudeignore](../../.claudeignore) active' : 'none'}`,
    '',
    '## Active agent configuration',
    '',
    `- **Root plugins ([.claude/settings.json](../../.claude/settings.json)):** ${state.plugins.enabled.length} enabled by default (${state.plugins.enabled.map((p) => `\`${p}\``).join(', ') || 'none'}); ${state.plugins.disabled.length} specialized audit plugins disabled by default (enable locally for dedicated audits)`,
    `- **Always-loaded rules:** ${alwaysRules.map((r) => `\`${r.file}\``).join(', ') || 'none'}`,
    `- **Path-scoped rules (0 startup tokens until matched):** ${scopedRules.length}`,
  ];

  for (const r of scopedRules) {
    lines.push(`  - \`${r.file}\` -> ${r.paths.map((p) => `\`${p}\``).join(', ')}`);
  }

  lines.push(
    `- **Claude skills (\`.claude/skills/\`):** ${state.claudeSkills.map((s) => `\`${s}\``).join(', ') || 'none'}`,
    `- **Cross-agent skills (\`.agents/skills/\`):** ${state.agentSkills.map((s) => `\`${s}\``).join(', ') || 'none'}`,
    '',
    '## Fast deterministic commands',
    '',
    '| Goal | Command |',
    '|---|---|',
    '| Live session briefing (HEAD, handoff top, stale memories) | `node scripts/agent/current-state.mjs --live` |',
    '| Query known deviations/quirks for edited files | `node scripts/agent/negative-knowledge.mjs --for-files <a,b>` |',
    '| Verify negative-knowledge blob freshness | `node scripts/agent/negative-knowledge.mjs --check` |',
    '| Audit startup context budget & skill parity | `node scripts/agent/context-budget.mjs --check` |',
    '| Determine affected workspaces for current diff | `node scripts/agent/affected.mjs` |',
    '| Verify committed snapshot freshness | `node scripts/agent/current-state.mjs --check` |',
    '| Verify core privacy retention & secret scan | `node scripts/release/verify-core-privacy-retention.mjs && bash scripts/scan-secrets.sh` |',
    '',
    '## Non-destructive & release invariants',
    '',
    '- Prioritize the static GitHub Pages browser beta (`apps/web`); do not add hosted relayers, telemetry, or undocumented egress.',
    '- Never delete branches, close PRs, force-push, or remove archived/dormant work; verify all claims against source.',
    '- Keep local Claude Auto Memory `MEMORY.md` <= 200 lines and never store secrets, keys, or recovery material in memory files.',
    '',
  );

  return `${lines.join('\n')}`;
}

/** Validate docs/ai/CURRENT_STATE.md against size cap, secrets, and deterministic output. */
export function checkCurrentState(root) {
  const state = collectState(root);
  const expected = renderCurrentState(state);
  const expectedBytes = Buffer.byteLength(expected, 'utf8');
  const targetAbs = join(root, CURRENT_STATE_REL_PATH);
  const errors = [];

  if (state.missingAuthoritative.length > 0) {
    errors.push(`Missing authoritative docs: ${state.missingAuthoritative.join(', ')}`);
  }
  if (expectedBytes > MAX_CURRENT_STATE_BYTES) {
    errors.push(`Rendered snapshot ${expectedBytes} bytes exceeds ${MAX_CURRENT_STATE_BYTES}-byte hard cap`);
  }
  if (containsSecretPattern(expected)) {
    errors.push('Rendered snapshot contains text matching a committed-secret pattern');
  }
  if (!existsSync(targetAbs)) {
    errors.push(`Missing ${CURRENT_STATE_REL_PATH} (run: node scripts/agent/current-state.mjs --write)`);
    return { ok: false, bytes: 0, maxBytes: MAX_CURRENT_STATE_BYTES, errors, state };
  }

  const actual = readFileSync(targetAbs, 'utf8');
  const actualBytes = Buffer.byteLength(actual, 'utf8');
  if (actualBytes > MAX_CURRENT_STATE_BYTES) {
    errors.push(`${CURRENT_STATE_REL_PATH} is ${actualBytes} bytes (cap ${MAX_CURRENT_STATE_BYTES})`);
  }
  if (containsSecretPattern(actual)) {
    errors.push(`${CURRENT_STATE_REL_PATH} contains text matching a committed-secret pattern`);
  }
  if (actual !== expected) {
    errors.push(
      `${CURRENT_STATE_REL_PATH} is out of date with repository metadata (run: node scripts/agent/current-state.mjs --write)`,
    );
  }

  return { ok: errors.length === 0, bytes: actualBytes, maxBytes: MAX_CURRENT_STATE_BYTES, errors, state };
}

function gitSafe(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function readTopHandoffHeading(root) {
  const abs = join(root, 'docs/ai/HANDOFF.md');
  if (!existsSync(abs)) return null;
  for (const line of readFileSync(abs, 'utf8').split(/\r?\n/)) {
    if (line.startsWith('## ')) return line.slice(3).trim();
  }
  return null;
}

function printLiveBriefing(root) {
  const head = gitSafe(root, ['rev-parse', 'HEAD']) ?? 'unknown';
  const branch = gitSafe(root, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'unknown';
  const dirtyCount = (gitSafe(root, ['status', '--porcelain']) ?? '').split('\n').filter(Boolean).length;
  const handoffTop = readTopHandoffHeading(root) ?? 'none';
  const activeWorkAbs = join(root, 'docs/ai/ACTIVE_WORK.md');
  const activeWorkKiB = existsSync(activeWorkAbs) ? Math.round(statSync(activeWorkAbs).size / 1024) : 0;
  const stateCheck = checkCurrentState(root);

  let nkLine = 'missing';
  const nkAbs = join(root, LEDGER_REL_PATH);
  if (existsSync(nkAbs)) {
    const nk = validateLedger(root, readFileSync(nkAbs, 'utf8'), { strictBlobs: false });
    nkLine = `${nk.entryCount} entries, ${nk.stale.length} stale, ${nk.missing.length} missing`;
  }

  console.log(
    [
      'GhostPay live session briefing',
      `  Branch:          ${branch}`,
      `  HEAD:            ${head}`,
      `  Working tree:    ${dirtyCount === 0 ? 'clean' : `${dirtyCount} uncommitted change(s)`}`,
      `  Latest handoff:  ${handoffTop} (docs/ai/HANDOFF.md)`,
      `  ACTIVE_WORK.md:  ~${activeWorkKiB} KiB (do not read in full; search by path/term)`,
      `  CURRENT_STATE:   ${stateCheck.ok ? `fresh (${stateCheck.bytes}/${stateCheck.maxBytes} bytes)` : `STALE (${stateCheck.errors[0]})`}`,
      `  Negative knowl.: ${nkLine}`,
    ].join('\n'),
  );
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('-h') || args.has('--help')) {
    console.log('Usage: node scripts/agent/current-state.mjs [--write | --check | --live | --json]');
    process.exit(0);
  }
  if (args.has('--json')) {
    console.log(JSON.stringify(collectState(DEFAULT_ROOT), null, 2));
    return;
  }
  if (args.has('--live')) {
    printLiveBriefing(DEFAULT_ROOT);
    return;
  }
  if (args.has('--write')) {
    const state = collectState(DEFAULT_ROOT);
    const content = renderCurrentState(state);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_CURRENT_STATE_BYTES) {
      console.error(`Refusing to write ${CURRENT_STATE_REL_PATH}: ${bytes} bytes exceeds ${MAX_CURRENT_STATE_BYTES}`);
      process.exit(1);
    }
    writeFileSync(join(DEFAULT_ROOT, CURRENT_STATE_REL_PATH), content, 'utf8');
    console.log(`Wrote ${CURRENT_STATE_REL_PATH} (${bytes}/${MAX_CURRENT_STATE_BYTES} bytes).`);
    return;
  }
  // Default / --check
  const res = checkCurrentState(DEFAULT_ROOT);
  if (res.ok) {
    console.log(`OK: ${CURRENT_STATE_REL_PATH} is fresh (${res.bytes}/${res.maxBytes} bytes).`);
    process.exit(0);
  }
  console.error(`FAILED: ${CURRENT_STATE_REL_PATH}`);
  for (const e of res.errors) console.error(`  - ${e}`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
