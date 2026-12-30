import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditContextBudget } from './context-budget.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('repo passes all startup context-budget and cross-agent skill parity checks', () => {
  const report = auditContextBudget(REPO_ROOT);
  assert.equal(report.ok, true, `Budget errors:\n${report.errors.join('\n')}`);
  assert.ok(report.metrics.enabledPluginsCount <= 4);
  assert.ok(report.metrics.scopedRulesCount >= 4);
  assert.equal(report.metrics.hasClaudeIgnore, true);
  assert.deepEqual(report.metrics.skillParityDrift, []);
});

test('auditor catches plugin bloat, oversized unscoped rules, missing .claudeignore, and skill drift', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-budget-'));
  try {
    mkdirSync(join(dir, '.claude/rules'), { recursive: true });
    mkdirSync(join(dir, '.claude/skills/demo'), { recursive: true });
    mkdirSync(join(dir, '.agents/skills/demo'), { recursive: true });
    mkdirSync(join(dir, 'docs/ai'), { recursive: true });
    mkdirSync(join(dir, '.ai'), { recursive: true });

    writeFileSync(join(dir, 'AGENTS.md'), '# A\n');
    writeFileSync(join(dir, 'CLAUDE.md'), '# C\n');
    writeFileSync(join(dir, 'docs/ai/CURRENT_STATE.md'), '# State\n');
    writeFileSync(join(dir, '.ai/negative-knowledge.jsonl'), '{}\n');
    writeFileSync(
      join(dir, '.claude/settings.json'),
      JSON.stringify({
        enabledPlugins: {
          'p1@m': true,
          'p2@m': true,
          'p3@m': true,
          'p4@m': true,
          'p5@m': true,
        },
      }),
    );
    writeFileSync(join(dir, '.claude/rules/too-big.md'), 'x'.repeat(3000));
    writeFileSync(join(dir, '.claude/skills/demo/SKILL.md'), '---\nname: demo\n---\nA\n');
    writeFileSync(join(dir, '.agents/skills/demo/SKILL.md'), '---\nname: demo\n---\nB\n');

    const report = auditContextBudget(dir);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.includes('Enabled external plugins')));
    assert.ok(report.errors.some((e) => e.includes('Unscoped .claude/rules')));
    assert.ok(report.errors.some((e) => e.includes('.claudeignore')));
    assert.ok(report.errors.some((e) => e.includes('differs between .claude/skills/ and .agents/skills/')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
