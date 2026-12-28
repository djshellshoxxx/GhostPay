#!/usr/bin/env node
// Deterministic startup context-budget and agent-configuration auditor.
// Measures bytes (and approximate bytes/4 char-proxies, NOT billed tokens) of always-loaded vs
// on-demand context assets, checks plugin count caps, verifies .claudeignore, and enforces
// byte-identical parity for skills mirrored between .claude/skills/ and .agents/skills/.
//
// Usage:
//   node scripts/agent/context-budget.mjs          # print breakdown report
//   node scripts/agent/context-budget.mjs --check  # exit 1 if any budget or parity check fails
//   node scripts/agent/context-budget.mjs --json   # machine-readable report
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENT_STATE_REL_PATH, MAX_CURRENT_STATE_BYTES, parseRuleFrontmatter } from './current-state.mjs';
import { LEDGER_REL_PATH, MAX_BYTES as MAX_NK_BYTES } from './negative-knowledge.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const BUDGETS = {
  maxUnscopedRulesBytes: 2 * 1024, // 2 KiB cap for always-loaded .claude/rules/*.md
  maxEnabledExternalPlugins: 4, // prevent silently re-enabling a dozen plugins on every session
  maxCurrentStateBytes: MAX_CURRENT_STATE_BYTES,
  maxNegativeKnowledgeBytes: MAX_NK_BYTES,
};

function readBytes(absPath) {
  if (!existsSync(absPath)) return 0;
  return Buffer.byteLength(readFileSync(absPath, 'utf8'), 'utf8');
}

function splitFrontmatterBytes(markdown) {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(markdown);
  const totalBytes = Buffer.byteLength(markdown, 'utf8');
  if (!m) return { frontmatterBytes: 0, bodyBytes: totalBytes, totalBytes, hasFrontmatter: false };
  const frontmatterBytes = Buffer.byteLength(m[0], 'utf8');
  return { frontmatterBytes, bodyBytes: totalBytes - frontmatterBytes, totalBytes, hasFrontmatter: true };
}

function listSkillDir(root, relBase) {
  const absBase = join(root, relBase);
  const out = new Map();
  if (!existsSync(absBase)) return out;
  for (const entry of readdirSync(absBase, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const skillPath = join(absBase, entry.name, 'SKILL.md');
    if (!existsSync(skillPath)) continue;
    const content = readFileSync(skillPath, 'utf8');
    out.set(entry.name, {
      relPath: `${relBase}/${entry.name}/SKILL.md`,
      content,
      ...splitFrontmatterBytes(content),
    });
  }
  return out;
}

/** Audit startup context budget and cross-agent skill parity. */
export function auditContextBudget(root, budgets = BUDGETS) {
  const errors = [];

  const agentsMdBytes = readBytes(join(root, 'AGENTS.md'));
  const claudeMdBytes = readBytes(join(root, 'CLAUDE.md'));
  const currentStateBytes = readBytes(join(root, CURRENT_STATE_REL_PATH));
  const negativeKnowledgeBytes = readBytes(join(root, LEDGER_REL_PATH));
  const hasClaudeIgnore = existsSync(join(root, '.claudeignore'));

  // Plugins in .claude/settings.json
  let enabledPlugins = [];
  let disabledPlugins = [];
  const settingsAbs = join(root, '.claude/settings.json');
  if (existsSync(settingsAbs)) {
    const settings = JSON.parse(readFileSync(settingsAbs, 'utf8'));
    const map = settings.enabledPlugins ?? {};
    for (const k of Object.keys(map).sort()) {
      if (map[k]) enabledPlugins.push(k);
      else disabledPlugins.push(k);
    }
  }

  // Rules under .claude/rules/*.md
  const unscopedRules = [];
  const scopedRules = [];
  const rulesDir = join(root, '.claude/rules');
  if (existsSync(rulesDir)) {
    for (const entry of readdirSync(rulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const content = readFileSync(join(rulesDir, entry.name), 'utf8');
      const bytes = Buffer.byteLength(content, 'utf8');
      const fm = parseRuleFrontmatter(content);
      const item = { file: `.claude/rules/${entry.name}`, bytes, paths: fm.paths };
      if (fm.scoped) scopedRules.push(item);
      else unscopedRules.push(item);
    }
  }

  const unscopedRulesBytes = unscopedRules.reduce((sum, r) => sum + r.bytes, 0);
  const scopedRulesBytes = scopedRules.reduce((sum, r) => sum + r.bytes, 0);

  // Skills discovery surface (.claude/skills & .agents/skills)
  const claudeSkills = listSkillDir(root, '.claude/skills');
  const agentSkills = listSkillDir(root, '.agents/skills');
  const skillParityDrift = [];
  for (const [name, cSkill] of claudeSkills) {
    if (!cSkill.hasFrontmatter) errors.push(`${cSkill.relPath} is missing YAML frontmatter`);
    if (agentSkills.has(name) && agentSkills.get(name).content !== cSkill.content) {
      skillParityDrift.push(name);
    }
  }
  for (const [name, aSkill] of agentSkills) {
    if (!aSkill.hasFrontmatter) errors.push(`${aSkill.relPath} is missing YAML frontmatter`);
    if (!claudeSkills.has(name)) {
      errors.push(`Cross-agent skill "${name}" exists in .agents/skills/ but is missing in .claude/skills/`);
    }
  }

  const claudeSkillFrontmatterBytes = [...claudeSkills.values()].reduce((s, x) => s + x.frontmatterBytes, 0);
  const claudeSkillDeferredBodyBytes = [...claudeSkills.values()].reduce((s, x) => s + x.bodyBytes, 0);

  if (unscopedRulesBytes > budgets.maxUnscopedRulesBytes) {
    errors.push(
      `Unscoped .claude/rules/*.md bytes (${unscopedRulesBytes}) exceed cap (${budgets.maxUnscopedRulesBytes})`,
    );
  }
  if (enabledPlugins.length > budgets.maxEnabledExternalPlugins) {
    errors.push(
      `Enabled external plugins in .claude/settings.json (${enabledPlugins.length}) exceed cap (${budgets.maxEnabledExternalPlugins})`,
    );
  }
  if (currentStateBytes === 0) {
    errors.push(`Missing ${CURRENT_STATE_REL_PATH}`);
  } else if (currentStateBytes > budgets.maxCurrentStateBytes) {
    errors.push(`${CURRENT_STATE_REL_PATH} (${currentStateBytes} bytes) exceeds cap (${budgets.maxCurrentStateBytes})`);
  }
  if (negativeKnowledgeBytes === 0) {
    errors.push(`Missing ${LEDGER_REL_PATH}`);
  } else if (negativeKnowledgeBytes > budgets.maxNegativeKnowledgeBytes) {
    errors.push(`${LEDGER_REL_PATH} (${negativeKnowledgeBytes} bytes) exceeds cap (${budgets.maxNegativeKnowledgeBytes})`);
  }
  if (!hasClaudeIgnore) {
    errors.push('Missing .claudeignore');
  }
  for (const name of skillParityDrift) {
    errors.push(`Skill "${name}" differs between .claude/skills/ and .agents/skills/`);
  }

  // Approximate startup bytes loaded by Claude Code (CLAUDE.md + unscoped rules + skill frontmatter).
  // Note: bytes/4 is a rough character-to-token proxy, NOT a billed token count.
  const claudeAlwaysLoadedBytes = claudeMdBytes + unscopedRulesBytes + claudeSkillFrontmatterBytes;
  const deferredOnDemandBytes = scopedRulesBytes + claudeSkillDeferredBodyBytes + currentStateBytes + negativeKnowledgeBytes;

  return {
    ok: errors.length === 0,
    errors,
    budgets,
    metrics: {
      agentsMdBytes,
      claudeMdBytes,
      unscopedRulesCount: unscopedRules.length,
      unscopedRulesBytes,
      scopedRulesCount: scopedRules.length,
      scopedRulesBytes,
      enabledPluginsCount: enabledPlugins.length,
      disabledPluginsCount: disabledPlugins.length,
      enabledPlugins,
      claudeSkillsCount: claudeSkills.size,
      agentSkillsCount: agentSkills.size,
      claudeSkillFrontmatterBytes,
      claudeSkillDeferredBodyBytes,
      currentStateBytes,
      negativeKnowledgeBytes,
      hasClaudeIgnore,
      claudeAlwaysLoadedBytes,
      claudeAlwaysLoadedApproxCharsDiv4: Math.ceil(claudeAlwaysLoadedBytes / 4),
      deferredOnDemandBytes,
      skillParityDrift,
    },
  };
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('-h') || args.has('--help')) {
    console.log('Usage: node scripts/agent/context-budget.mjs [--check] [--json]');
    process.exit(0);
  }
  const report = auditContextBudget(DEFAULT_ROOT);
  if (args.has('--json')) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(args.has('--check') && !report.ok ? 1 : 0);
  }

  const m = report.metrics;
  console.log(
    [
      'GhostPay agent context-budget audit (byte/char proxies, not billed tokens):',
      `  Root guides:          AGENTS.md=${m.agentsMdBytes} B, CLAUDE.md=${m.claudeMdBytes} B`,
      `  Unscoped rules:       ${m.unscopedRulesCount} file(s), ${m.unscopedRulesBytes}/${report.budgets.maxUnscopedRulesBytes} B (always loaded)`,
      `  Path-scoped rules:    ${m.scopedRulesCount} file(s), ${m.scopedRulesBytes} B (0 startup B until matched)`,
      `  External plugins:     ${m.enabledPluginsCount}/${report.budgets.maxEnabledExternalPlugins} enabled by default (${m.disabledPluginsCount} disabled)`,
      `  Skills discovery:     ${m.claudeSkillsCount} Claude / ${m.agentSkillsCount} cross-agent (${m.claudeSkillFrontmatterBytes} B frontmatter; ${m.claudeSkillDeferredBodyBytes} B deferred body)`,
      `  CURRENT_STATE.md:     ${m.currentStateBytes}/${report.budgets.maxCurrentStateBytes} B`,
      `  negative-knowledge:   ${m.negativeKnowledgeBytes}/${report.budgets.maxNegativeKnowledgeBytes} B`,
      `  .claudeignore:        ${m.hasClaudeIgnore ? 'present' : 'MISSING'}`,
      `  Always-loaded proxy:  ${m.claudeAlwaysLoadedBytes} B (~${m.claudeAlwaysLoadedApproxCharsDiv4} chars/4 proxy); deferred on-demand: ${m.deferredOnDemandBytes} B`,
    ].join('\n'),
  );

  if (report.ok) {
    console.log('OK: all context-budget and cross-agent skill parity checks passed.');
  } else {
    console.error(`FAILED (${report.errors.length} issue(s)):`);
    for (const e of report.errors) console.error(`  - ${e}`);
  }
  process.exit(args.has('--check') && !report.ok ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
