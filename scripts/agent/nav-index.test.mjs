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
  classifyBrowserSpec,
  querySubsystems,
  serializeIndex,
  structuralSnapshot,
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

test('structuralSnapshot ignores only the volatile pin and keeps the input unchanged', () => {
  const counts = { npmWorkspaces: 3 };
  const index = Object.freeze({ counts, sourceCommit: 'a'.repeat(40), version: 1 });
  assert.deepEqual(structuralSnapshot(index), { counts, version: 1 });
  assert.equal(index.sourceCommit, 'a'.repeat(40));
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
  assert.deepEqual(uiPlan.browserSpecs, []);
  assert.ok(uiPlan.siblingTests.includes('apps/web/src/components/NeedsRpcNotice.test.tsx'));
  assert.ok(
    uiPlan.recommendedCommands.includes('npm exec -w apps/web -- vitest run src/components/NeedsRpcNotice.test.tsx --coverage=false'),
  );
  assert.ok(
    uiPlan.recommendedCommands.includes(
      'node scripts/agent/affected.mjs --files apps/web/src/components/NeedsRpcNotice.tsx --run --checks typecheck,lint,test',
    ),
  );
  assert.ok(!uiPlan.recommendedCommands.some((c) => c.includes('npx --prefix') || c.includes('playwright test')));

  const directUnitPlan = checksForFiles(['apps/web/src/components/NeedsRpcNotice.test.tsx'], { root: ROOT, index });
  assert.deepEqual(directUnitPlan.browserSpecs, []);
  assert.deepEqual(directUnitPlan.siblingTests, ['apps/web/src/components/NeedsRpcNotice.test.tsx']);
  assert.ok(
    directUnitPlan.recommendedCommands.includes(
      'npm exec -w apps/web -- vitest run src/components/NeedsRpcNotice.test.tsx --coverage=false',
    ),
  );
  assert.ok(!directUnitPlan.recommendedCommands.some((c) => c.includes('playwright test')));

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
  assert.deepEqual(docsPlan.browserSpecs, []);
  assert.ok(docsPlan.extraChecks.includes('node docs/tools/check-links.mjs'));
  assert.ok(docsPlan.extraChecks.includes('bash scripts/scan-secrets.sh'));
});

test('checksForFiles routes Playwright browser specs to Playwright commands and keeps unit tests on Vitest', () => {
  const index = JSON.parse(readFileSync(join(ROOT, 'docs/ai/NAV_INDEX.json'), 'utf8'));

  // 1. Standard mocked Playwright specs -> npm exec -w apps/web -- playwright test ..., never Vitest.
  const singleSpec = checksForFiles(['apps/web/e2e/app.spec.ts'], { root: ROOT, index });
  assert.deepEqual(singleSpec.browserSpecs, ['apps/web/e2e/app.spec.ts']);
  assert.deepEqual(singleSpec.siblingTests, []);
  assert.ok(singleSpec.recommendedCommands.includes('npm exec -w apps/web -- playwright test e2e/app.spec.ts'));
  assert.ok(
    singleSpec.recommendedCommands.includes(
      'node scripts/agent/affected.mjs --files apps/web/e2e/app.spec.ts --run --checks typecheck,lint',
    ),
  );
  assert.ok(!singleSpec.recommendedCommands.some((c) => c.includes('vitest run')));
  assert.ok(singleSpec.notes.some((n) => /never Vitest/i.test(n)));

  // 2. Multiple standard specs (including device specs) group cleanly into one Playwright command.
  const multiSpec = checksForFiles(['apps/web/e2e/devices.spec.ts', 'apps/web/e2e/app.spec.ts'], { root: ROOT, index });
  assert.deepEqual(multiSpec.browserSpecs, ['apps/web/e2e/app.spec.ts', 'apps/web/e2e/devices.spec.ts']);
  assert.ok(
    multiSpec.recommendedCommands.includes('npm exec -w apps/web -- playwright test e2e/app.spec.ts e2e/devices.spec.ts'),
  );
  assert.ok(!multiSpec.recommendedCommands.some((c) => c.includes('vitest run')));

  // 3. Mixed browser spec + UI source file -> Playwright for spec, Vitest for unit sibling, full affected checks.
  const mixed = checksForFiles(['apps/web/e2e/app.spec.ts', 'apps/web/src/components/NeedsRpcNotice.tsx'], {
    root: ROOT,
    index,
  });
  assert.deepEqual(mixed.browserSpecs, ['apps/web/e2e/app.spec.ts']);
  assert.deepEqual(mixed.siblingTests, ['apps/web/src/components/NeedsRpcNotice.test.tsx']);
  assert.ok(
    mixed.recommendedCommands.includes(
      'npm exec -w apps/web -- vitest run src/components/NeedsRpcNotice.test.tsx --coverage=false',
    ),
  );
  assert.ok(mixed.recommendedCommands.includes('npm exec -w apps/web -- playwright test e2e/app.spec.ts'));
  assert.ok(
    mixed.recommendedCommands.includes(
      'node scripts/agent/affected.mjs --files apps/web/e2e/app.spec.ts,apps/web/src/components/NeedsRpcNotice.tsx --run --checks typecheck,lint,test',
    ),
  );

  // 4. Real-chain devnet / pages-devnet / ERC-20 / recovery-matrix specs (ignored by default playwright.config.ts).
  const devnet = checksForFiles(['apps/web/e2e/devnet-journey.spec.ts'], { root: ROOT, index });
  assert.deepEqual(devnet.browserSpecs, ['apps/web/e2e/devnet-journey.spec.ts']);
  assert.ok(devnet.recommendedCommands.includes('bash scripts/beta/browser-devnet.sh'));
  assert.ok(!devnet.recommendedCommands.some((c) => c.includes('vitest run') || c.includes('playwright test')));
  assert.ok(devnet.notes.some((n) => /Foundry/i.test(n)));

  const pagesDevnet = checksForFiles(['apps/web/e2e/pages-devnet.spec.ts', 'apps/web/e2e/replacement-recovery.pages-devnet.spec.ts'], {
    root: ROOT,
    index,
  });
  assert.ok(pagesDevnet.recommendedCommands.includes('BROWSER_DEVNET_MODE=pages bash scripts/beta/browser-devnet.sh'));
  assert.ok(!pagesDevnet.recommendedCommands.some((c) => c.includes('vitest run') || c.includes('playwright test')));

  const railgun = checksForFiles(['apps/web/e2e/railgun-payments.spec.ts'], { root: ROOT, index });
  assert.ok(railgun.recommendedCommands.includes('npm run test:e2e:railgun -w @ghostpay/web'));
  assert.ok(!railgun.recommendedCommands.some((c) => c.includes('vitest run') || c.includes('playwright test')));

  const erc20Devnet = checksForFiles(['apps/web/e2e/erc20-pages-devnet.spec.ts'], { root: ROOT, index });
  assert.ok(
    erc20Devnet.recommendedCommands.includes(
      'BROWSER_DEVNET_MODE=pages GHOSTPAY_PAGES_ERC20=plain bash scripts/beta/browser-devnet.sh',
    ),
  );
  assert.ok(
    erc20Devnet.recommendedCommands.includes(
      'BROWSER_DEVNET_MODE=pages GHOSTPAY_PAGES_ERC20=permit bash scripts/beta/browser-devnet.sh',
    ),
  );
  assert.ok(!erc20Devnet.recommendedCommands.some((c) => c.includes('vitest run') || c.includes('playwright test')));

  const matrix = checksForFiles(['apps/web/e2e/recovery-matrix/expiry.matrix.ts'], { root: ROOT, index });
  assert.deepEqual(matrix.browserSpecs, ['apps/web/e2e/recovery-matrix/expiry.matrix.ts']);
  assert.ok(matrix.recommendedCommands.includes('bash apps/web/e2e/recovery-matrix/run.sh expiry.matrix.ts'));
  assert.ok(!matrix.recommendedCommands.some((c) => c.includes('vitest run') || c.includes('playwright test')));

  // 5. Shared e2e helper (imported by apps/web unit tests) keeps Vitest affected checks and is not a browser spec.
  const helper = checksForFiles(['apps/web/e2e/prepare-manifest.mjs'], { root: ROOT, index });
  assert.deepEqual(helper.browserSpecs, []);
  assert.ok(
    helper.recommendedCommands.includes(
      'node scripts/agent/affected.mjs --files apps/web/e2e/prepare-manifest.mjs --run --checks typecheck,lint,test',
    ),
  );

  // 6. Non-existent Playwright spec path never falls through to Vitest.
  const missingSpec = checksForFiles(['apps/web/e2e/nonexistent-spec.spec.ts'], { root: ROOT, index });
  assert.deepEqual(missingSpec.browserSpecs, []);
  assert.deepEqual(missingSpec.siblingTests, []);
  assert.ok(!missingSpec.recommendedCommands.some((c) => c.includes('vitest run')));

  // 7. Non-Playwright workspace .spec.ts is not misclassified as a browser spec.
  const syntheticRepo = {
    workspaces: [{ location: 'packages/foo', deps: ['vitest'], scripts: ['test'] }],
  };
  assert.equal(classifyBrowserSpec('packages/foo/e2e/bar.spec.ts', syntheticRepo), null);
});

test('CLI --check, --freshness, --query, and --checks-for execute cleanly', () => {
  const checkOut = execFileSync('node', [SCRIPT, '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.match(checkOut, /NAV_INDEX\.json is current and valid/);

  const queryOut = execFileSync('node', [SCRIPT, '--query', 'recovery', '--json'], { cwd: ROOT, encoding: 'utf8' });
  const parsed = JSON.parse(queryOut);
  assert.equal(parsed.matches[0].id, 'recovery');

  const checksJson = JSON.parse(
    execFileSync('node', [SCRIPT, '--checks-for', 'apps/web/e2e/app.spec.ts', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
    }),
  );
  assert.deepEqual(checksJson.browserSpecs, ['apps/web/e2e/app.spec.ts']);
  assert.ok(checksJson.recommendedCommands.includes('npm exec -w apps/web -- playwright test e2e/app.spec.ts'));
  assert.ok(!checksJson.recommendedCommands.some((c) => c.includes('vitest run')));

  const checksText = execFileSync('node', [SCRIPT, '--checks-for', 'apps/web/e2e/app.spec.ts'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.match(checksText, /Browser specs: apps\/web\/e2e\/app\.spec\.ts/);
  assert.match(checksText, /\$ npm exec -w apps\/web -- playwright test e2e\/app\.spec\.ts/);

  const fresh = checkFreshness({ root: ROOT });
  assert.ok(typeof fresh.head === 'string' && fresh.head.length === 40);
  assert.ok(typeof fresh.sourceCommit === 'string' && fresh.sourceCommit.length === 40);
});

test('experience cases share one loopback fixture and use their own Playwright configuration', () => {
  const cases = ['apps/web/e2e/experience/a11y.exp.ts', 'apps/web/e2e/experience/journey.exp.ts'];
  const plan = checksForFiles([...cases, cases[1]], { root: ROOT });
  assert.deepEqual(plan.browserSpecs, cases);
  assert.deepEqual(plan.siblingTests, []);
  const commands = plan.recommendedCommands.filter((cmd) => cmd.includes('playwright test'));
  assert.equal(commands.length, 1);
  assert.match(commands[0], /^bash apps\/web\/e2e\/experience\/fixture\.sh up && /);
  assert.match(commands[0], /trap 'bash apps\/web\/e2e\/experience\/fixture\.sh down' EXIT/);
  assert.match(commands[0], /playwright test -c e2e\/experience\/playwright.config.ts --project=chromium-desktop e2e\/experience\/a11y.exp.ts e2e\/experience\/journey.exp.ts/);
  execFileSync('bash', ['-n', '-c', commands[0]]);
  assert.ok(!plan.recommendedCommands.some((cmd) => cmd.includes('vitest run')));
});

test('targeted web tests select the correct Vitest pass for mixed input', () => {
  const plan = checksForFiles(['apps/web/src/views/Scan.flood.nocov.test.tsx', 'apps/web/src/components/NeedsRpcNotice.test.tsx'], { root: ROOT });
  assert.deepEqual(plan.recommendedCommands.filter((cmd) => cmd.includes('vitest run')), [
    'npm exec -w apps/web -- vitest run src/components/NeedsRpcNotice.test.tsx --coverage=false',
    'npm exec -w apps/web -- vitest run --config vitest.nocov.config.ts src/views/Scan.flood.nocov.test.tsx --coverage=false',
  ]);
});
