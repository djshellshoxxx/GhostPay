import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cli, createIntegrationLock, LOCK_REF } from '../automation/integration-lock.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ghostpay-integration-lock-'));
  let verifyMain = () => {};
  t.after(() => {
    try { verifyMain(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const remote = join(root, 'remote.git');
  const a = join(root, 'a');
  const b = join(root, 'b');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  git(root, 'init', '--bare', remote);
  git(root, 'init', '-b', 'main', a);
  git(a, 'config', 'user.name', 'Lock test');
  git(a, 'config', 'user.email', 'lock-test@example.invalid');
  git(a, 'commit', '--allow-empty', '-m', 'fixture');
  git(a, 'remote', 'add', 'origin', remote);
  git(a, 'push', 'origin', 'main');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(root, 'clone', remote, b);
  const main = git(remote, 'rev-parse', 'refs/heads/main');
  verifyMain = () => assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), main, 'lock operations must never move main');
  return { root, remote, a, b, git };
}

function pushBarrier(f) {
  const arrivals = join(f.root, 'arrivals');
  mkdirSync(arrivals);
  const hook = join(f.remote, 'hooks', 'pre-receive');
  // The fixture path comes from mkdtemp (no user input). Both pushes must reach
  // receive-pack before either updates the shared ref.
  writeFileSync(hook, `#!/bin/sh\nset -eu\nmktemp '${arrivals}/arrival.XXXXXX' >/dev/null\ni=0\nwhile [ "$(find '${arrivals}' -type f | wc -l)" -lt 2 ]; do\n  i=$((i+1))\n  [ "$i" -lt 300 ] || exit 1\n  sleep 0.02\ndone\n`, { mode: 0o755 });
  return arrivals;
}

test('acquisition is durable across clones and release keeps the complete history', async (t) => {
  const f = fixture(t);
  const a = createIntegrationLock({ cwd: f.a });
  const b = createIntegrationLock({ cwd: f.b });
  assert.equal(await a.status(), null);
  const first = await a.acquire({ owner: 'cycle-a', ttlSeconds: 60 });
  assert.equal(first.state.status, 'held');
  assert.equal(first.state.generation, 1);
  assert.equal(first.state.base_sha, f.git(f.a, 'rev-parse', 'HEAD'));
  assert.deepEqual(await b.assertOwned({ owner: 'cycle-a', token: first.state.token }), first);
  const refreshed = await a.heartbeat({ owner: 'cycle-a', token: first.state.token, ttlSeconds: 120 });
  assert.equal(refreshed.state.token, first.state.token);
  const released = await b.release({ owner: 'cycle-a', token: first.state.token });
  assert.equal(released.state.status, 'released');
  const next = await b.acquire({ owner: 'cycle-b', ttlSeconds: 60 });
  assert.equal(next.state.generation, 2);
  assert.notEqual(next.state.token, first.state.token);
  assert.equal(f.git(f.remote, 'rev-list', '--count', LOCK_REF), '4');
  assert.equal(f.git(f.a, 'status', '--porcelain'), '');
});

test('wrong owner or fencing token cannot assert, renew, release, or steal an active lock', async (t) => {
  const f = fixture(t);
  const a = createIntegrationLock({ cwd: f.a });
  const held = await a.acquire({ owner: 'cycle-a' });
  const b = createIntegrationLock({ cwd: f.b });
  for (const identity of [{ owner: 'cycle-b', token: held.state.token }, { owner: 'cycle-a', token: 'wrong' }]) {
    await assert.rejects(b.assertOwned(identity), /ownership/);
    await assert.rejects(b.heartbeat(identity), /ownership/);
    await assert.rejects(b.release(identity), /ownership/);
  }
  await assert.rejects(b.acquire({ owner: 'cycle-b' }), /already held/);
  assert.equal((await b.status()).sha, held.sha);
});

test('expiry blocks integration and renewal but never permits another cycle to steal the lock', async (t) => {
  const f = fixture(t);
  let now = Date.parse('2026-11-19T08:00:00Z');
  const a = createIntegrationLock({ cwd: f.a, now: () => now });
  const b = createIntegrationLock({ cwd: f.b, now: () => now });
  const held = await a.acquire({ owner: 'interrupted-cycle', ttlSeconds: 1 });
  now += 1000;
  const identity = { owner: 'interrupted-cycle', token: held.state.token };
  await assert.rejects(a.assertOwned(identity), /expired/);
  await assert.rejects(a.heartbeat(identity), /expired/);
  await assert.rejects(b.acquire({ owner: 'next-cycle' }), /already held/);
  await a.release(identity);
  assert.equal((await b.acquire({ owner: 'next-cycle' })).state.generation, 2);
});

for (const existing of [false, true]) {
  test(`two simultaneous acquisitions have one winner (${existing ? 'released' : 'absent'} remote ref)`, async (t) => {
    const f = fixture(t);
    const a = createIntegrationLock({ cwd: f.a });
    const b = createIntegrationLock({ cwd: f.b });
    if (existing) {
      const first = await a.acquire({ owner: 'previous' });
      await a.release({ owner: 'previous', token: first.state.token });
    }
    const arrivals = pushBarrier(f);
    const outcomes = await Promise.allSettled([a.acquire({ owner: 'a' }), b.acquire({ owner: 'b' })]);
    assert.equal(readdirSync(arrivals).length, 2, 'both writers reached the Git server');
    assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter((r) => r.status === 'rejected').length, 1);
    const winner = outcomes.find((r) => r.status === 'fulfilled').value;
    assert.deepEqual(await a.status(), winner);
    assert.equal(winner.state.generation, existing ? 2 : 1);
  });
}

test('a rejected push never reports ownership or changes remote state', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const lock = createIntegrationLock({ cwd: f.a });
  await assert.rejects(lock.acquire({ owner: 'rejected' }), /rejected/);
  assert.equal(await lock.status(), null);
});

test('lock updates never publish annotated tags when push.followTags is enabled', async (t) => {
  const f = fixture(t);
  const lock = createIntegrationLock({ cwd: f.a });
  const held = await lock.acquire({ owner: 'tag-isolation' });
  const refsBefore = f.git(f.remote, 'for-each-ref', '--format=%(refname)');
  f.git(f.a, 'config', 'push.followTags', 'true');
  f.git(f.a, 'tag', '-a', 'v0.0.0-unpublished-test', held.sha, '-m', 'must remain local');
  await lock.heartbeat({ owner: 'tag-isolation', token: held.state.token });
  await lock.release({ owner: 'tag-isolation', token: held.state.token });
  assert.equal(f.git(f.remote, 'for-each-ref', '--format=%(refname)'), refsBefore);
  assert.equal(f.git(f.remote, 'tag', '--list'), '');
  assert.equal(f.git(f.a, 'tag', '--list'), 'v0.0.0-unpublished-test');
});

test('heartbeat refuses expiry or clock rollback between ownership check and renewal', async (t) => {
  const f = fixture(t);
  let time = Date.parse('2026-11-19T08:00:00Z');
  let reads;
  const lock = createIntegrationLock({ cwd: f.a, now: () => reads?.length ? reads.shift() : time });
  const held = await lock.acquire({ owner: 'clock-boundary', ttlSeconds: 60 });
  const identity = { owner: 'clock-boundary', token: held.state.token };
  time += 1000;
  const renewed = await lock.heartbeat(identity);
  const expires = Date.parse(renewed.state.expires_at);
  reads = [expires - 1, expires + 1];
  await assert.rejects(lock.heartbeat(identity), /expired/);
  assert.equal((await lock.status()).sha, renewed.sha);
  reads = [time, time - 1];
  await assert.rejects(lock.heartbeat(identity), /backwards/);
  assert.equal((await lock.status()).sha, renewed.sha);
});

test('invalid state and differing read/write destinations fail closed', async (t) => {
  const f = fixture(t);
  const lock = createIntegrationLock({ cwd: f.a });
  f.git(f.a, 'push', 'origin', `HEAD:${LOCK_REF}`);
  await assert.rejects(lock.status(), /state/);
  await assert.rejects(lock.acquire({ owner: 'a' }), /state/);
  f.git(f.a, 'remote', 'set-url', '--push', 'origin', join(f.root, 'other.git'));
  await assert.rejects(createIntegrationLock({ cwd: f.a }).status(), /same single destination/);
});

test('CLI supports readback and rejects invalid arguments before mutation', async (t) => {
  const f = fixture(t);
  const script = resolve(import.meta.dirname, '../automation/integration-lock.mjs');
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd: f.a, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
  assert.equal(run('status'), null);
  const acquired = run('acquire', '--owner', 'cli-cycle', '--ttl-seconds', '60');
  assert.match(acquired.state.token, /^[a-f0-9]{32}$/);
  const fail = (...args) => { try { run(...args); } catch (e) { return String(e.stderr); } assert.fail('expected failure'); };
  assert.match(fail('release', '--owner', 'cli-cycle', '--token', acquired.state.token, '--force'), /Invalid or duplicate lock option/);
  assert.match(fail('bogus'), /Usage: integration-lock\.mjs/);
  assert.match(fail('status', '--owner'), /Invalid or duplicate lock option/);
  assert.match(fail('status', '--owner', 'a', '--owner', 'b'), /Invalid or duplicate lock option/);
  assert.equal(run('status').sha, acquired.sha);
  // Token via --token, environment, or stdin; the token is redacted everywhere except acquire.
  const viaToken = run('assert', '--owner', 'cli-cycle', '--token', acquired.state.token);
  assert.equal(viaToken.sha, acquired.sha); assert.equal(viaToken.state.token, '[redacted]');
  const viaEnv = JSON.parse(execFileSync(process.execPath, [script, 'assert', '--owner', 'cli-cycle'], {
    cwd: f.a, encoding: 'utf8', env: { ...process.env, GHOSTPAY_LOCK_TOKEN: acquired.state.token } }));
  assert.equal(viaEnv.sha, acquired.sha); assert.equal(viaEnv.state.token, '[redacted]');
  const viaStdin = JSON.parse(execFileSync(process.execPath, [script, 'heartbeat', '--owner', 'cli-cycle', '--token-stdin'], {
    cwd: f.a, encoding: 'utf8', input: `${acquired.state.token}\n` }));
  assert.equal(viaStdin.state.token, '[redacted]');
  assert.equal(run('status').state.token, '[redacted]');
  assert.equal(run('release', '--owner', 'cli-cycle', '--token', acquired.state.token).state.status, 'released');
});

test('base_sha comes from remote main, not the caller checkout, unless given explicitly', async (t) => {
  const f = fixture(t);
  const mainSha = f.git(f.remote, 'rev-parse', 'refs/heads/main');
  f.git(f.a, 'checkout', '-q', '-b', 'feature/not-main');
  f.git(f.a, 'commit', '--allow-empty', '-m', 'local only');
  assert.notEqual(f.git(f.a, 'rev-parse', 'HEAD'), mainSha);
  const held = await createIntegrationLock({ cwd: f.a }).acquire({ owner: 'base-check' });
  assert.equal(held.state.base_sha, mainSha);
  await createIntegrationLock({ cwd: f.a }).release({ owner: 'base-check', token: held.state.token });
  const explicit = 'a'.repeat(40);
  assert.equal((await createIntegrationLock({ cwd: f.a, baseSha: explicit }).acquire({ owner: 'explicit' })).state.base_sha, explicit);
  assert.throws(() => createIntegrationLock({ cwd: f.a, baseSha: 'not-a-sha' }), /baseSha/);
});

function liveState(overrides) {
  const base = {
    format: 'ghostpay-integration-lock/1', status: 'held', owner: 'live-lead', token: randomBytes(16).toString('hex'),
    generation: 7, base_sha: 'b'.repeat(40), acquired_at: '2026-11-28T07:00:08.000Z', heartbeat_at: '2026-11-28T07:00:08.000Z',
    expires_at: '2099-01-01T00:00:00.000Z', transport: 'git-ref-nonforce-cas', purpose: 'fixture',
  };
  return { ...base, ...overrides };
}

function publishRaw(f, state) {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: f.a, input: `${JSON.stringify(state, null, 2)}\n`, encoding: 'utf8' }).trim();
  const tree = execFileSync('git', ['mktree'], { cwd: f.a, input: `100644 blob ${blob}\tintegration-lock.json\n`, encoding: 'utf8' }).trim();
  const commit = f.git(f.a, 'commit-tree', tree, '-m', 'fixture lock');
  f.git(f.a, 'push', 'origin', `${commit}:${LOCK_REF}`);
  return commit;
}

test('reads, renews and releases a held lock in the live format without losing extra fields', async (t) => {
  const f = fixture(t);
  const live = liveState({ generation: 80, acquired_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  publishRaw(f, live);
  const lock = createIntegrationLock({ cwd: f.a });
  assert.equal((await lock.status()).state.generation, 80);
  await assert.rejects(lock.acquire({ owner: 'other' }), /already held/);
  const renewed = await lock.heartbeat({ owner: 'live-lead', token: live.token });
  assert.equal(renewed.state.purpose, 'fixture'); assert.equal(renewed.state.transport, 'git-ref-nonforce-cas');
  const released = await lock.release({ owner: 'live-lead', token: live.token });
  assert.equal(released.state.status, 'released'); assert.equal(released.state.released_by, 'live-lead');
  const next = await lock.acquire({ owner: 'next' });
  assert.equal(next.state.generation, 81); assert.match(next.state.token, /^[a-f0-9]{32}$/); assert.equal(next.state.transport, 'git-ref-nonforce-cas');
});

// Shapes copied from live lock commits 114b43c8 (gen 78, milliseconds) and bef7de5e (gen 74, whole seconds), tokens replaced.
for (const [name, extra] of [
  ['gen 78: milliseconds, released at expiry', { generation: 78, owner: 'live-released-78', acquired_at: '2026-11-28T07:00:08.000Z', heartbeat_at: '2026-11-28T07:00:34.000Z', expires_at: '2026-11-28T07:00:34.000Z', released_at: '2026-11-28T07:00:34.000Z' }],
  ['gen 74: whole seconds, released at expiry', { generation: 74, owner: 'live-released-74', acquired_at: '2026-11-27T18:19:48Z', heartbeat_at: '2026-11-27T18:20:45Z', expires_at: '2026-11-27T18:20:45Z', released_at: '2026-11-27T18:20:45Z' }],
]) {
  test(`a released live lock (${name}) can be read and the next owner acquires`, async (t) => {
    const f = fixture(t);
    const state = liveState({ status: 'released', purpose: undefined, ...extra });
    publishRaw(f, state);
    const lock = createIntegrationLock({ cwd: f.a });
    assert.equal((await lock.status()).state.generation, state.generation);
    const next = await lock.acquire({ owner: 'next-owner' });
    assert.equal(next.state.generation, state.generation + 1);
  });
}

const BAD_STATES = [
  ['wrong format', { format: 'other/1' }],
  ['unknown status', { status: 'broken' }],
  ['generation zero', { generation: 0 }],
  ['generation float', { generation: 1.5 }],
  ['short token', { token: 'abc' }],
  ['uppercase token', { token: 'A'.repeat(32) }],
  ['bad base_sha', { base_sha: 'xyz' }],
  ['offset timestamp', { acquired_at: '2026-11-28T07:00:08+00:00' }],
  ['impossible date', { acquired_at: '2026-02-30T00:00:00Z' }],
  ['heartbeat before acquire', { heartbeat_at: '2026-11-28T07:00:07.000Z' }],
  ['held with expiry not after heartbeat', { expires_at: '2026-11-28T07:00:08.000Z' }],
  ['released without released_at', { status: 'released' }],
  ['released before heartbeat', { status: 'released', released_at: '2026-11-28T07:00:07.000Z' }],
  ['empty owner', { owner: '' }],
  ['control character in owner', { owner: 'a\nb' }],
];
for (const [name, bad] of BAD_STATES) {
  test(`malformed state is rejected by every operation and leaves the ref unchanged: ${name}`, async (t) => {
    const f = fixture(t);
    const state = liveState(bad);
    const commit = publishRaw(f, state);
    const lock = createIntegrationLock({ cwd: f.a });
    const identity = { owner: typeof state.owner === 'string' && state.owner ? state.owner : 'x', token: state.token };
    for (const op of [() => lock.status(), () => lock.acquire({ owner: 'a' }), () => lock.assertOwned(identity),
      () => lock.heartbeat(identity), () => lock.release(identity)]) await assert.rejects(op(), /Invalid integration lock state|nonempty owner identifier/);
    assert.equal(f.git(f.remote, 'rev-parse', LOCK_REF), commit);
  });
}

test('clock rollback is refused by assert and release without changing the ref', async (t) => {
  const f = fixture(t);
  let time = Date.parse('2026-11-19T08:00:00Z');
  const lock = createIntegrationLock({ cwd: f.a, now: () => time });
  const held = await lock.acquire({ owner: 'rollback', ttlSeconds: 600 });
  const identity = { owner: 'rollback', token: held.state.token };
  time -= 1000;
  await assert.rejects(lock.assertOwned(identity), /backwards/);
  await assert.rejects(lock.release(identity), /backwards/);
  assert.equal((await lock.status()).sha, held.sha);
});

test('cli() rejects invalid arguments before contacting git (library entry point)', async () => {
  await assert.rejects(cli(['status', '--remote', '--owner', 'x']), /Invalid or duplicate/);
  await assert.rejects(cli(['status', '--remote', 'https://example.invalid/x.git']), /configured Git remote name/);
});


