// Regression tests for the deterministic navigation index, staleness checks, and query/check-selection helpers.
// Run: node --test scripts/agent/nav-index.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildNavIndex,
  checkFreshness,
  checkNavIndex,
  checksForFiles,
  querySubsystems,
  serializeIndex,
} from './nav-index.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/agent/nav-index.mjs');

test('real repo: NAV_INDEX.json passes --check and every indexed path exists', () => {
  const res = checkNavIndex({ root: ROOT });
  assert.equal(res.ok, true, `NAV_INDEX check failed: ${res.problems.join('; ')}`);
  assert.ok(res.committed.counts.npmWorkspaces >= 65);
  assert.equal(res.committed.counts.forgeProjects, 3);
  assert.ok(res.committed.subsystems.length >= 10);
  assert.match(res.committed.semanticsDisclaimer, /do not verify runtime behavior|does not verify runtime behavior/i);
  assert.equal(res.committed.generationCommand, 'node scripts/agent/nav-index.mjs --write');
});

test('buildNavIndex is byte-deterministic for the same sourceCommit', () => {
  const fixedSha = 'a'.repeat(40);
  const first = serializeIndex(buildNavIndex({ root: ROOT, sourceCommit: fixedSha }));
  const second = serializeIndex(buildNavIndex({ root: ROOT, sourceCommit: fixedSha }));
  assert.equal(first, second);
});

test('checkNavIndex detects missing entry point paths and unclassified workspaces', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ghostpay-nav-test-'));
  try {
    mkdirSync(join(tmp, 'packages/alpha/src'), { recursive: true });
    writeFileSync(
      join(tmp, 'packages/alpha/package.json'),
      JSON.stringify({ name: '@ghostpay/alpha', scripts: { test: 'vitest' } }),
    );
    writeFileSync(join(tmp, 'packages/alpha/src/index.ts'), 'export const x = 1;\n');
    writeFileSync(join(tmp, 'packages/alpha/src/index.test.ts'), '// test\n');
    mkdirSync(join(tmp, 'apps'), { recursive: true });
    mkdirSync(join(tmp, 'docs'), { recursive: true });
    writeFileSync(join(tmp, 'docs/spec.md'), '# spec\n');

    const specPath = join(tmp, 'nav-subsystems.json');
    const outPath = join(tmp, 'NAV_INDEX.json');
    const baseSpec = {
      schemaVersion: 1,
      lifecycleDefinitions: { 'lean-beta-core': 'active' },
      workspaceLifecycle: { 'packages/alpha': 'lean-beta-core' },
      subsystems: [
        {
          id: 'alpha',
          title: 'Alpha',
          aliases: ['a'],
          status: 'active-lean-beta',
          summary: 'Alpha subsystem',
          scopedGuide: null,
          workspaces: ['packages/alpha'],
          entryPoints: ['packages/alpha/src/index.ts'],
          tests: ['packages/alpha/src/index.test.ts'],
          docs: ['docs/spec.md'],
          quickChecks: ['npm test -w packages/alpha'],
        },
      ],
      tools: [],
    };
    writeFileSync(specPath, JSON.stringify(baseSpec));
    const idx = buildNavIndex({ root: tmp, specPath, sourceCommit: 'b'.repeat(40) });
    writeFileSync(outPath, serializeIndex(idx));
    assert.equal(checkNavIndex({ root: tmp, specPath, outPath }).ok, true);

    // 1. Delete an indexed file -> stale path detected.
    rmSync(join(tmp, 'packages/alpha/src/index.ts'));
    const missingRes = checkNavIndex({ root: tmp, specPath, outPath });
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.problems.join('\n'), /missing path.*packages\/alpha\/src\/index\.ts/);

    // Restore file, then add an unclassified workspace -> detected.
    writeFileSync(join(tmp, 'packages/alpha/src/index.ts'), 'export const x = 1;\n');
    mkdirSync(join(tmp, 'packages/beta'), { recursive: true });
    writeFileSync(join(tmp, 'packages/beta/package.json'), JSON.stringify({ name: '@ghostpay/beta' }));
    const unclassRes = checkNavIndex({ root: tmp, specPath, outPath });
    assert.equal(unclassRes.ok, false);
    assert.match(unclassRes.problems.join('\n'), /unclassified workspace.*packages\/beta/);

    // Classify beta in spec without regenerating NAV_INDEX.json -> structural staleness detected.
    baseSpec.workspaceLifecycle['packages/beta'] = 'lean-beta-core';
    writeFileSync(specPath, JSON.stringify(baseSpec));
    const staleRes = checkNavIndex({ root: tmp, specPath, outPath });
    assert.equal(staleRes.ok, false);
    assert.match(staleRes.problems.join('\n'), /structural contents are stale/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('querySubsystems resolves payment, recovery, rpc, and ui queries', () => {
  const index = JSON.parse(readFileSync(join(ROOT, 'docs/ai/NAV_INDEX.json'), 'utf8'));
  const pay = querySubsystems(index, 'payment');
  assert.equal(pay.length, 1);
  assert.equal(pay[0].id, 'payment');
  assert.ok(pay[0].entryPoints.includes('apps/web/src/views/Pay.tsx'));

  const rec = querySubsystems(index, 'backup');
  assert.equal(rec.length, 1);
  assert.equal(rec[0].id, 'recovery');
  assert.ok(rec[0].entryPoints.includes('packages/ux-vault/src/keystore-portable.ts'));

  const rpc = querySubsystems(index, 'rpc');
  assert.equal(rpc.length, 1);
  assert.equal(rpc[0].scopedGuide, 'packages/chain-adapters/AGENTS.md');
});

test('checksForFiles returns targeted checks for UI, RPC, and docs-only changes', () => {
  const index = JSON.parse(readFileSync(join(ROOT, 'docs/ai/NAV_INDEX.json'), 'utf8'));

  const uiPlan = checksForFiles(['apps/web/src/components/NeedsRpcNotice.tsx'], { root: ROOT, index });
  assert.equal(uiPlan.docsOnly, false);
  assert.deepEqual(uiPlan.directWorkspaces, ['apps/web']);
  assert.ok(uiPlan.siblingTests.includes('apps/web/src/components/NeedsRpcNotice.test.tsx'));
  assert.ok(
    uiPlan.recommendedCommands.includes('npm exec -w apps/web -- vitest run src/components/NeedsRpcNotice.test.tsx --coverage=false'),
  );
  assert.ok(!uiPlan.recommendedCommands.some((c) => c.includes('npx --prefix')));

  const rpcPlan = checksForFiles(['packages/chain-adapters/src/logs.ts'], { root: ROOT, index });
  assert.deepEqual(rpcPlan.directWorkspaces, ['packages/chain-adapters']);
  assert.ok(rpcPlan.prerequisiteBuilds.includes('packages/chain-adapters'));
  assert.ok(rpcPlan.siblingTests.includes('packages/chain-adapters/src/logs.test.ts'));
  assert.ok(
    rpcPlan.recommendedCommands.includes('npm exec -w packages/chain-adapters -- vitest run src/logs.test.ts --coverage=false'),
  );
  assert.ok(rpcPlan.notes.some((n) => /Anvil/i.test(n)));
  assert.ok(
    index.subsystems.every((s) => s.quickChecks.every((cmd) => !cmd.includes('npx --prefix'))),
    'NAV_INDEX subsystem quickChecks must not use npx --prefix',
  );

  const docsPlan = checksForFiles(['docs/ai/SESSION_START.md'], { root: ROOT, index });
  assert.equal(docsPlan.docsOnly, true);
  assert.deepEqual(docsPlan.affectedWorkspaces, []);
  assert.ok(docsPlan.extraChecks.includes('node docs/tools/check-links.mjs'));
  assert.ok(docsPlan.extraChecks.includes('bash scripts/scan-secrets.sh'));
});

test('CLI --check, --freshness, and --query execute cleanly', () => {
  const checkOut = execFileSync('node', [SCRIPT, '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.match(checkOut, /NAV_INDEX\.json is current and valid/);

  const queryOut = execFileSync('node', [SCRIPT, '--query', 'recovery', '--json'], { cwd: ROOT, encoding: 'utf8' });
  const parsed = JSON.parse(queryOut);
  assert.equal(parsed.matches[0].id, 'recovery');

  const fresh = checkFreshness({ root: ROOT });
  assert.ok(typeof fresh.head === 'string' && fresh.head.length === 40);
  assert.ok(typeof fresh.sourceCommit === 'string' && fresh.sourceCommit.length === 40);
});
