import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CURRENT_STATE_REL_PATH,
  MAX_CURRENT_STATE_BYTES,
  checkCurrentState,
  collectState,
  parseRuleFrontmatter,
  renderCurrentState,
} from './current-state.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('parseRuleFrontmatter distinguishes unscoped vs path-scoped rules', () => {
  const unscoped = '# Compact instructions\nKeep SHAs.\n';
  assert.deepEqual(parseRuleFrontmatter(unscoped), { scoped: false, paths: [] });

  const scopedBlock = [
    '---',
    'paths:',
    '  - "apps/web/**"',
    '  - "packages/contracts/**"',
    '---',
    '# Scoped',
  ].join('\n');
  assert.deepEqual(parseRuleFrontmatter(scopedBlock), {
    scoped: true,
    paths: ['apps/web/**', 'packages/contracts/**'],
  });

  const scopedInline = '---\npaths: ["a/**", "b/**"]\n---\n# Inline\n';
  assert.deepEqual(parseRuleFrontmatter(scopedInline), {
    scoped: true,
    paths: ['a/**', 'b/**'],
  });
});

test('committed docs/ai/CURRENT_STATE.md is fresh and within 10 KiB cap', () => {
  const res = checkCurrentState(REPO_ROOT);
  assert.equal(res.ok, true, `Check failed:\n${res.errors.join('\n')}`);
  assert.ok(res.bytes > 0 && res.bytes <= MAX_CURRENT_STATE_BYTES);
  assert.ok(res.state.appsCount >= 2);
  assert.ok(res.state.packagesCount >= 60);
  assert.equal(res.state.forgeProjects.length, 3);
});

test('checkCurrentState detects drift and oversize violations in synthetic repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-state-'));
  try {
    mkdirSync(join(dir, 'apps/web'), { recursive: true });
    mkdirSync(join(dir, 'packages/core'), { recursive: true });
    mkdirSync(join(dir, 'docs/ai'), { recursive: true });
    mkdirSync(join(dir, '.claude/rules'), { recursive: true });
    writeFileSync(join(dir, 'apps/web/package.json'), JSON.stringify({ name: '@gp/web' }));
    writeFileSync(join(dir, 'packages/core/package.json'), JSON.stringify({ name: '@gp/core' }));
    for (const p of [
      'AGENTS.md',
      'CLAUDE.md',
      'docs/ai/WORKFLOW.md',
      'docs/ai/STOP_WORK_20261125.md',
      'docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md',
      'docs/ai/SCOPE_RECONCILIATION_20261216.md',
      'docs/ai/HANDOFF.md',
    ]) {
      writeFileSync(join(dir, p), '# doc\n');
    }

    const rendered = renderCurrentState(collectState(dir));
    writeFileSync(join(dir, CURRENT_STATE_REL_PATH), rendered);
    assert.equal(checkCurrentState(dir).ok, true);

    // Drift: modify committed file
    writeFileSync(join(dir, CURRENT_STATE_REL_PATH), `${rendered}\nExtra ungenerated line\n`);
    const drifted = checkCurrentState(dir);
    assert.equal(drifted.ok, false);
    assert.ok(drifted.errors.some((e) => e.includes('out of date')));

    // Oversize: exceed 10 KiB cap
    writeFileSync(join(dir, CURRENT_STATE_REL_PATH), 'x'.repeat(MAX_CURRENT_STATE_BYTES + 10));
    const oversized = checkCurrentState(dir);
    assert.equal(oversized.ok, false);
    assert.ok(oversized.errors.some((e) => e.includes('cap')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
