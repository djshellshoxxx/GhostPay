import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOptions, selectFeatures, summarizeFeature, runBounded, childEnvironment } from '../lib/runner.mjs';

test('strict options retain replay seed and reject unbounded or ambiguous settings', () => {
  assert.deepEqual(parseOptions(['--feature', 'private-scan', '--profile', 'stress', '--seed', 'replay-42']), {
    features: ['private-scan'], profile: 'stress', seed: 'replay-42', list: false,
  });
  for (const args of [ ['--seed', ''], ['--profile', 'unlimited'], ['--feature'],
    ['--feature', '../outside'], ['--unknown'], ['--seed', 'a\nb'],
    ['--profile', 'smoke', '--profile', 'stress'], ['--feature', 'all,private-scan'] ]) {
    assert.throws(() => parseOptions(args), /CONFIG/);
  }
});

test('selection is explicit, unique, and cannot turn excluded or missing features green', () => {
  const registry = [
    { id: 'one', disposition: 'in-scope' },
    { id: 'missing', disposition: 'in-scope', checks: [] },
    { id: 'stopped', disposition: 'excluded' },
  ];
  assert.deepEqual(selectFeatures(registry, ['all']).map((x) => x.id), ['one', 'missing']);
  assert.deepEqual(selectFeatures(registry, ['one', 'one']).map((x) => x.id), ['one']);
  assert.throws(() => selectFeatures(registry, ['stopped']), /EXCLUDED/);
  assert.throws(() => selectFeatures(registry, ['typo']), /UNKNOWN/);
});

test('helper success never certifies feature completeness or waived acceptance', () => {
  const feature = { id: 'one', acceptanceGates: ['real browser recovery', 'independent review'] };
  const pass = summarizeFeature(feature, [{ status: 'passed', assertions: 4 }]);
  assert.equal(pass.testStatus, 'passed');
  assert.equal(pass.completionStatus, 'unverified');
  assert.deepEqual(pass.pendingAcceptanceGates, feature.acceptanceGates);
  assert.equal(summarizeFeature(feature, []).testStatus, 'blocked');
  assert.equal(summarizeFeature(feature, [{ status: 'skipped', assertions: 0 }]).testStatus, 'blocked');
  assert.equal(summarizeFeature(feature, [{ status: 'passed', assertions: 0 }]).testStatus, 'blocked');
  assert.equal(summarizeFeature(feature, [{ status: 'failed', assertions: 1 }]).testStatus, 'failed');
});

test('bounded child runner preserves exit failure and does not expose child output', async () => {
  const result = await runBounded(process.execPath, ['-e', 'console.log("PRIVATE_FIXTURE");process.exit(7)'],
    { cwd: process.cwd(), timeoutMs: 5_000, maxOutputBytes: 1024 });
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 7);
  assert.ok(result.outputBytes > 0);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_FIXTURE'));
});

test('timeout and output overflow are failures, never successful termination', async () => {
  const timeout = await runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'],
    { cwd: process.cwd(), timeoutMs: 100, maxOutputBytes: 1024 });
  assert.equal(timeout.status, 'timed-out');
  const noisy = await runBounded(process.execPath, ['-e', 'process.stdout.write("x".repeat(100000))'],
    { cwd: process.cwd(), timeoutMs: 5_000, maxOutputBytes: 128 });
  assert.equal(noisy.status, 'output-limit');
});

test('cancellation prevents launch or kills the child without reporting success', async () => {
  const c = new AbortController();
  c.abort();
  const result = await runBounded(process.execPath, ['-e', 'process.exit(0)'],
    { cwd: process.cwd(), timeoutMs: 5000, maxOutputBytes: 128, signal: c.signal });
  assert.equal(result.status, 'cancelled');
  const live = new AbortController();
  const pending = runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'],
    { cwd: process.cwd(), timeoutMs: 5000, maxOutputBytes: 128, signal: live.signal });
  setTimeout(() => live.abort(), 50);
  assert.equal((await pending).status, 'cancelled');
});

test('launch/config errors and unknown statuses never become successful evidence', async () => {
  assert.equal((await runBounded('ghostpay-deliberately-missing-executable', [],
    { cwd: process.cwd(), timeoutMs: 5000, maxOutputBytes: 128 })).status, 'launch-error');
  for (const timeoutMs of [0, -1, Infinity, 600001, 1.5]) {
    await assert.rejects(runBounded(process.execPath, [], { timeoutMs, maxOutputBytes: 128 }), /CONFIG/);
  }
  assert.equal(summarizeFeature({ id: 'one' }, [{ status: 'mystery', assertions: 1 }]).testStatus, 'failed');
});

test('campaign environment does not inherit credentials, network targets or Node preload hooks', () => {
  const env = childEnvironment({ PATH: 'safe', SystemRoot: 'system', API_KEY: 'PRIVATE_FIXTURE',
    RPC_URL: 'https://private.invalid', NODE_OPTIONS: '--require private.js', VITE_SECRET: 'PRIVATE_FIXTURE',
    GP_QUAL_CASES: '999999' }, { seed: 'review-1', cases: 32, stress: 16, schedules: 16 });
  assert.equal(env.PATH, 'safe'); assert.equal(env.SystemRoot, 'system');
  for (const key of ['API_KEY', 'RPC_URL', 'NODE_OPTIONS', 'VITE_SECRET']) assert.equal(env[key], undefined);
  assert.equal(env.GP_QUAL_CASES, '32'); assert.equal(env.GP_QUAL_SEED, 'review-1');
});
