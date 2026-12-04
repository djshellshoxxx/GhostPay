// The deterministic Tor double checks the orchestration boundary only. The
// optional real-binary cases below separately exercise Tor's actual key loader.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';

const checker = fileURLToPath(new URL('../../deploy/tor-static/identity-check.sh', import.meta.url));
const HOST = '2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion';
const OTHER = `${'b'.repeat(56)}.onion`;
const SECRET = 'synthetic-private-key-never-log';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ghostpay-identity-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'data');
  const pin = join(root, 'expected-hostname');
  const tor = join(root, 'fake-tor');
  const calls = join(root, 'calls');
  await mkdir(data, { mode: 0o700 });
  await writeFile(pin, '', { mode: 0o600 });
  await writeFile(tor, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const config = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8');
fs.appendFileSync(process.env.TEST_TOR_CALLS, config + '\\n');
const line = (name) => config.split('\\n').find((value) => value.startsWith(name + ' ')).slice(name.length + 1);
if (line('DisableNetwork') !== '1' || line('HiddenServicePort') !== '80 127.0.0.1:9' || line('SocksPort') !== '0' || line('ControlPort') !== '0') process.exit(9);
if (process.env.TEST_TOR_MODE === 'fail') process.exit(3);
const dir = line('HiddenServiceDir');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
for (const [name, value] of [['hs_ed25519_secret_key', ${JSON.stringify(SECRET)}], ['hs_ed25519_public_key', 'synthetic-public-key']]) {
  if (!fs.existsSync(dir + '/' + name) || process.env.TEST_TOR_MODE === 'replace') fs.writeFileSync(dir + '/' + name, value, { mode: 0o600 });
}
fs.writeFileSync(dir + '/hostname', ${JSON.stringify(`${HOST}\n`)}, { mode: 0o600 });
const ready = () => {
  process.on('SIGTERM', () => process.exit(process.env.TEST_TOR_MODE === 'reject-stop' ? 3 : 0));
  console.error('[notice] Bootstrapped 0% (starting): Starting');
};
if (process.env.TEST_TOR_MODE === 'hang') fs.writeFileSync(process.env.TEST_TOR_HANG_MARK, 'x');
else if (process.env.TEST_TOR_MODE === 'early-hostname') setTimeout(ready, 350);
else if (process.env.TEST_TOR_MODE === 'exit-before-ready') setTimeout(() => process.exit(3), 350);
else if (process.env.TEST_TOR_MODE === 'no-ready-marker') {
  process.on('SIGTERM', () => process.exit(0));
  setTimeout(() => process.exit(0), 350);
}
else ready();
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  return { root, data, pin, tor, calls };
}

// The checker requires its key copies on tmpfs. CI and developer /tmp may be a
// disk, so the deterministic tests put a `stat` shim first on PATH that reports the
// filesystem type of `stat -f` only; the real-filesystem cases below do not use it.
const shimDir = mkdtempSync(join(tmpdir(), 'ghostpay-stat-shim-'));
process.on('exit', () => rmSync(shimDir, { recursive: true, force: true }));
const realStat = spawnSync('sh', ['-c', 'command -v stat'], { encoding: 'utf8' }).stdout.trim();
writeFileSync(join(shimDir, 'stat'), `#!/bin/sh
case " $* " in *" -f "*) [ -n "$TEST_STAT_FSTYPE" ] && { echo "$TEST_STAT_FSTYPE"; exit 0; } ;; esac
exec ${realStat} "$@"
`);
chmodSync(join(shimDir, 'stat'), 0o755);
// A `mktemp` shim records the directories this run creates in its own log, so tests check their
// own temporary directories instead of listing the shared host /tmp.
const realMktemp = spawnSync('sh', ['-c', 'command -v mktemp'], { encoding: 'utf8' }).stdout.trim();
writeFileSync(join(shimDir, 'mktemp'), `#!/bin/sh
created=$(${realMktemp} "$@") || exit $?
[ -z "$TEST_MKTEMP_LOG" ] || printf '%s\\n' "$created" >> "$TEST_MKTEMP_LOG"
printf '%s\\n' "$created"
`);
chmodSync(join(shimDir, 'mktemp'), 0o755);

function run(f, mode, env = {}) {
  return spawnSync('sh', ['-c', '. "$1"; check_tor_identity "$2" "$3" "$4" "$5"', '_', checker, mode, f.data, f.pin, f.tor], {
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}`, TEST_STAT_FSTYPE: 'tmpfs', TEST_TOR_CALLS: f.calls, ...env },
  });
}

async function initialized(t) {
  const f = await fixture(t);
  const result = run(f, 'initialize');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), HOST);
  await writeFile(f.pin, `${HOST}\n`);
  return f;
}

async function identityBytes(f) {
  const files = ['hostname', 'hs_ed25519_secret_key', 'hs_ed25519_public_key'];
  return Promise.all(files.map((name) => readFile(join(f.data, 'ghostpay', name))));
}

test('ordinary verification refuses an unpinned or missing identity without invoking Tor', async (t) => {
  const f = await fixture(t);
  let result = run(f, 'verify');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /configured onion hostname/);
  await writeFile(f.pin, `${HOST}\n`);
  result = run(f, 'verify');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /identity/);
  assert.deepEqual((await readdir(f.root)).sort(), ['data', 'expected-hostname', 'fake-tor']);
  assert.deepEqual(await readdir(f.data), []);
});

test('first use is explicit, network-disabled, numeric-targeted and refuses a second initialization', async (t) => {
  const f = await initialized(t);
  const before = await identityBytes(f);
  const config = await readFile(f.calls, 'utf8');
  assert.match(config, /^DisableNetwork 1$/m);
  assert.match(config, /^HiddenServicePort 80 127\.0\.0\.1:9$/m);
  assert.doesNotMatch(config, /web:|\.onion|ControlSocket/);
  await writeFile(f.pin, '');
  const retry = run(f, 'initialize');
  assert.notEqual(retry.status, 0);
  assert.match(retry.stderr, /already exists/);
  assert.deepEqual(await identityBytes(f), before);
  assert.deepEqual(await readdir(f.data), ['ghostpay']);
});

test('a matching pin verifies through Tor without modifying the stored identity or printing private bytes', async (t) => {
  const f = await initialized(t);
  const before = await identityBytes(f);
  const result = run(f, 'verify');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, new RegExp(SECRET));
  assert.deepEqual(await identityBytes(f), before);
  assert.deepEqual(await readdir(f.data), ['ghostpay']);
});

test('a hostname written before Tor installs signal handlers waits for startup readiness', async (t) => {
  const f = await fixture(t);
  const created = run(f, 'initialize', { TEST_TOR_MODE: 'early-hostname' });
  assert.equal(created.status, 0, created.stderr);
  assert.equal(created.stdout.trim(), HOST);
  await writeFile(f.pin, created.stdout);
  const before = await identityBytes(f);
  const verified = run(f, 'verify', { TEST_TOR_MODE: 'early-hostname' });
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(verified.stdout, '');
  assert.deepEqual(await identityBytes(f), before);
  assert.doesNotMatch(created.stderr + verified.stderr, new RegExp(SECRET));
  assert.deepEqual(await readdir(f.data), ['ghostpay']);
});

test('a complete temporary identity never bypasses a missing readiness marker or failed shutdown', async (t) => {
  for (const mode of ['exit-before-ready', 'no-ready-marker', 'reject-stop']) {
    await t.test(mode, async (t) => {
      const fresh = await fixture(t);
      const created = run(fresh, 'initialize', { TEST_TOR_MODE: mode });
      assert.equal(created.status, 1);
      assert.match(created.stderr, /Offline Tor/);
      assert.equal(created.stdout, '');
      assert.deepEqual(await readdir(fresh.data), []);
      const retained = await initialized(t);
      const before = await identityBytes(retained);
      const verified = run(retained, 'verify', { TEST_TOR_MODE: mode });
      assert.equal(verified.status, 1);
      assert.equal(verified.stdout, '');
      assert.deepEqual(await identityBytes(retained), before);
      assert.doesNotMatch(created.stderr + verified.stderr, new RegExp(SECRET));
      assert.deepEqual(await readdir(retained.data), ['ghostpay']);
    });
  }
});

test('a wrong stored hostname and a forged hostname over different keys both fail closed', async (t) => {
  const f = await initialized(t);
  await writeFile(f.pin, `${OTHER}\n`);
  const wrong = run(f, 'verify');
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /does not match/);
  await writeFile(join(f.data, 'ghostpay', 'hostname'), `${OTHER}\n`);
  const before = await identityBytes(f);
  const forged = run(f, 'verify');
  assert.notEqual(forged.status, 0);
  assert.match(forged.stderr, /derived onion hostname/);
  assert.deepEqual(await identityBytes(f), before);
});

test('Tor repair or replacement of copied key files is refused and the originals remain untouched', async (t) => {
  const f = await initialized(t);
  await writeFile(join(f.data, 'ghostpay', 'hs_ed25519_secret_key'), 'corrupt-but-private');
  const before = await identityBytes(f);
  const result = run(f, 'verify', { TEST_TOR_MODE: 'replace' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /key files changed/);
  assert.deepEqual(await identityBytes(f), before);
  assert.doesNotMatch(result.stdout + result.stderr, /corrupt-but-private|synthetic-private-key/);
});

test('partial, linked and permissive identities fail before offline Tor is invoked', async (t) => {
  for (const problem of ['missing', 'symlink', 'hardlink', 'mode', 'directory']) {
    await t.test(problem, async (t) => {
      const f = await initialized(t);
      const key = join(f.data, 'ghostpay', 'hs_ed25519_secret_key');
      if (problem === 'missing') await rm(key);
      if (problem === 'symlink') {
        const moved = join(f.root, 'outside-key');
        await copyFile(key, moved);
        await rm(key);
        await symlink(moved, key);
      }
      if (problem === 'mode') await chmod(key, 0o644);
      if (problem === 'hardlink') await link(key, join(f.root, 'linked-key'));
      if (problem === 'directory') await chmod(join(f.data, 'ghostpay'), 0o755);
      const callsBefore = await readFile(f.calls, 'utf8');
      const result = run(f, 'verify');
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /private|identity/);
      assert.equal(await readFile(f.calls, 'utf8'), callsBefore);
    });
  }
});

test('malformed pins and configured first-use origins are refused', async (t) => {
  const f = await initialized(t);
  for (const value of [HOST, `${HOST}\n\n`, `${HOST.toUpperCase()}\n`, `http://${HOST}\n`, `${HOST}:80\n`]) {
    await writeFile(f.pin, value);
    assert.notEqual(run(f, 'verify').status, 0, value);
  }
  const fresh = await fixture(t);
  await writeFile(fresh.pin, `${HOST}\n`);
  const result = run(fresh, 'initialize');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /empty.*first-use|restore/);
  assert.deepEqual(await readdir(fresh.data), []);
});

test('a failed offline Tor process cannot replace an identity or leave a new one behind', async (t) => {
  const f = await initialized(t);
  const before = await identityBytes(f);
  const result = run(f, 'verify', { TEST_TOR_MODE: 'fail' });
  assert.notEqual(result.status, 0);
  assert.deepEqual(await identityBytes(f), before);
  const fresh = await fixture(t);
  assert.notEqual(run(fresh, 'initialize', { TEST_TOR_MODE: 'fail' }).status, 0);
  assert.deepEqual(await readdir(fresh.data), []);
});

test('an existing identity operation lock refuses concurrent initialization', async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.data, '.ghostpay-identity-lock'), { mode: 0o700 });
  const result = run(f, 'initialize');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /identity operation/);
  assert.deepEqual(await readdir(f.data), ['.ghostpay-identity-lock']);
});

test('actual Tor derives the pinned hostname and rejects a mismatched restored keypair', {
  skip: process.env.GHOSTPAY_REAL_TOR_BIN ? false : 'GHOSTPAY_REAL_TOR_BIN unavailable; deterministic tests are not real-Tor identity proof',
}, async (t) => {
  const f = await fixture(t);
  f.tor = process.env.GHOSTPAY_REAL_TOR_BIN;
  const generated = run(f, 'initialize');
  assert.equal(generated.status, 0, generated.stderr);
  assert.match(generated.stdout.trim(), /^[a-z2-7]{56}\.onion$/);
  await writeFile(f.pin, generated.stdout);
  const before = await identityBytes(f);
  assert.equal(run(f, 'verify').status, 0);
  const other = await fixture(t);
  other.tor = f.tor;
  assert.equal(run(other, 'initialize').status, 0);
  await copyFile(join(other.data, 'ghostpay', 'hs_ed25519_public_key'), join(f.data, 'ghostpay', 'hs_ed25519_public_key'));
  const mismatched = await identityBytes(f);
  assert.notEqual(run(f, 'verify').status, 0);
  assert.deepEqual(await identityBytes(f), mismatched);
  await writeFile(join(f.data, 'ghostpay', 'hs_ed25519_public_key'), before[2]);
  assert.equal(run(f, 'verify').status, 0);
});

// --- Identity lock ownership and stale-lock recovery --------------------------------

const lockDir = (f) => join(f.data, '.ghostpay-identity-lock');
const bootId = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const pidNamespace = () => spawnSync('readlink', ['/proc/self/ns/pid'], { encoding: 'utf8' }).stdout.trim();
const startTime = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[19];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function plantLock(f, record) {
  await mkdir(lockDir(f), { mode: 0o700 });
  await writeFile(join(lockDir(f), 'owner'), `${record}\n`, { mode: 0o600 });
}
const parentPid = (pid) => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[1]);
// True while any process of process group `pgid` exists (the checker, its subshell or the Tor double).
function groupAlive(pgid) {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (Number(readFileSync(`/proc/${entry}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[2]) === pgid) return true;
    } catch { /* exited while scanning */ }
  }
  return false;
}
function holdLock(t, f) {
  const hangMark = join(f.root, 'hang-started');
  const child = spawn('sh', ['-c', '. "$1"; check_tor_identity initialize "$2" "$3" "$4"', '_', checker, f.data, f.pin, f.tor], {
    detached: true, stdio: 'ignore',
    env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}`, TEST_STAT_FSTYPE: 'tmpfs', TEST_TOR_CALLS: f.calls, TEST_TOR_MODE: 'hang', TEST_TOR_HANG_MARK: hangMark },
  });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } });
  return { child, hangMark };
}
function deadPid() {
  const child = spawnSync('sh', ['-c', 'echo $$']);
  return { pid: Number(child.stdout.toString().trim()) };
}

test('a lock left by a killed owner is reclaimed; a live owner records PID and boot and is never reclaimed', async (t) => {
  const f = await fixture(t);
  const hangMark = join(f.root, 'hang-started');
  // The child runs the real checker with a Tor double that never becomes ready, so the lock stays held.
  const child = spawn('sh', ['-c', '. "$1"; check_tor_identity initialize "$2" "$3" "$4"', '_', checker, f.data, f.pin, f.tor], {
    detached: true, stdio: 'ignore',
    env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}`, TEST_STAT_FSTYPE: 'tmpfs', TEST_TOR_CALLS: f.calls, TEST_TOR_MODE: 'hang', TEST_TOR_HANG_MARK: hangMark },
  });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } });
  for (let i = 0; i < 100 && !existsSync(hangMark); i += 1) await sleep(100);
  assert.ok(existsSync(hangMark), 'checker did not reach Tor');
  const record = readFileSync(join(lockDir(f), 'owner'), 'utf8');
  // The holder is the checker's subshell, a child of the invoking shell, not the invoking shell itself.
  const holder = Number(/^pid=(\d+) /.exec(record)[1]);
  assert.equal(parentPid(holder), child.pid);
  assert.equal(record, `pid=${holder} start=${startTime(holder)} boot=${bootId()} ns=${pidNamespace()}\n`);
  // While the owner lives, a second operation must not reclaim its lock.
  const live = run(f, 'initialize');
  assert.notEqual(live.status, 0);
  assert.match(live.stderr, /identity operation/);
  assert.equal(readFileSync(join(lockDir(f), 'owner'), 'utf8'), record);
  assert.ok(!existsSync(`${lockDir(f)}.reclaim`), 'the reclaim guard must not outlive a refused attempt');
  // Kill the whole group the way a container kill would; the EXIT cleanup cannot run.
  process.kill(-child.pid, 'SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  // The holder subshell is reparented when the invoking shell dies; wait until it is reaped.
  for (let i = 0; i < 100 && groupAlive(child.pid); i += 1) await sleep(50);
  assert.ok(!groupAlive(child.pid), 'the killed holder was not reaped');
  assert.ok(existsSync(lockDir(f)), 'SIGKILL must leave the stale lock behind');
  const recovered = run(f, 'initialize');
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(recovered.stderr, /Reclaimed a stale identity lock/);
  assert.equal(recovered.stdout.trim(), HOST);
  assert.deepEqual(await readdir(f.data), ['ghostpay']);
});

test('killing only the invoking shell leaves a live holder whose lock is never reclaimed', async (t) => {
  const f = await fixture(t);
  const { child, hangMark } = holdLock(t, f);
  for (let i = 0; i < 100 && !existsSync(hangMark); i += 1) await sleep(100);
  assert.ok(existsSync(hangMark), 'checker did not reach Tor');
  const record = readFileSync(join(lockDir(f), 'owner'), 'utf8');
  // SIGKILL the invoking shell alone: the checker subshell that holds the lock keeps running.
  process.kill(child.pid, 'SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  assert.ok(groupAlive(child.pid), 'the lock holder must still be alive');
  const second = run(f, 'initialize');
  assert.notEqual(second.status, 0, 'a live holder lock was reclaimed');
  assert.match(second.stderr, /identity operation/);
  assert.doesNotMatch(second.stderr, /Reclaimed/);
  assert.equal(readFileSync(join(lockDir(f), 'owner'), 'utf8'), record);
});

test('a holder exiting never removes a lock whose owner record is another holder', async (t) => {
  const f = await fixture(t);
  const { child, hangMark } = holdLock(t, f);
  for (let i = 0; i < 100 && !existsSync(hangMark); i += 1) await sleep(100);
  assert.ok(existsSync(hangMark), 'checker did not reach Tor');
  // Another live holder now owns the lock (for example after a manual recovery).
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  await sleep(100);
  const otherRecord = `pid=${other.pid} start=${startTime(other.pid)} boot=${bootId()} ns=${pidNamespace()}\n`;
  await writeFile(join(lockDir(f), 'owner'), otherRecord, { mode: 0o600 });
  // A normal stop: the first holder runs its EXIT cleanup.
  process.kill(-child.pid, 'SIGTERM');
  for (let i = 0; i < 100 && groupAlive(child.pid); i += 1) await sleep(100);
  assert.ok(!groupAlive(child.pid), 'the first holder did not exit');
  assert.ok(existsSync(lockDir(f)), 'the other holder lock was removed');
  assert.equal(readFileSync(join(lockDir(f), 'owner'), 'utf8'), otherRecord);
  const refused = run(f, 'initialize');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /identity operation/);
});

test('lock reclaim refuses every record it cannot prove stale and never touches a live owner', async (t) => {
  const live = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => live.kill('SIGKILL'));
  await sleep(100);
  const cases = {
    'live owner': `pid=${live.pid} start=${startTime(live.pid)} boot=${bootId()} ns=${pidNamespace()}`,
    'foreign pid namespace': `pid=999999 start=1 boot=${bootId()} ns=pid:[1]`,
    'empty record': '',
    'garbage': 'not a record',
    'non-numeric pid': `pid=1;rm start=1 boot=${bootId()} ns=${pidNamespace()}`,
    'missing start': `pid=${live.pid} boot=${bootId()} ns=${pidNamespace()}`,
    'two lines': `pid=${live.pid} start=${startTime(live.pid)} boot=${bootId()} ns=${pidNamespace()}\npid=1 start=1 boot=x ns=y`,
  };
  for (const [name, record] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const f = await fixture(t);
      await plantLock(f, record);
      const result = run(f, 'initialize');
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /identity operation/);
      assert.deepEqual(await readdir(f.data), ['.ghostpay-identity-lock']);
      assert.equal(await readFile(join(lockDir(f), 'owner'), 'utf8'), `${record}\n`);
      assert.equal(existsSync(f.calls), false, 'Tor must not run while the lock is refused');
    });
  }
  await t.test('a symlinked lock directory is never followed', async (t) => {
    const f = await fixture(t);
    const outside = join(f.root, 'outside');
    await mkdir(outside, { mode: 0o700 });
    await writeFile(join(outside, 'owner'), `pid=${deadPid().pid} start=1 boot=${bootId()} ns=${pidNamespace()}\n`);
    await symlink(outside, lockDir(f));
    assert.notEqual(run(f, 'initialize').status, 0);
    assert.ok(existsSync(join(outside, 'owner')));
  });
  await t.test('an existing reclaim guard blocks reclaim', async (t) => {
    const f = await fixture(t);
    await plantLock(f, `pid=${deadPid().pid} start=1 boot=${bootId()} ns=${pidNamespace()}`);
    await mkdir(`${lockDir(f)}.reclaim`, { mode: 0o700 });
    const result = run(f, 'initialize');
    assert.notEqual(result.status, 0);
    assert.ok(existsSync(join(lockDir(f), 'owner')));
  });
});

test('lock reclaim accepts a dead PID, a reused PID with another start time and another boot', async (t) => {
  const live = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => live.kill('SIGKILL'));
  await sleep(100);
  const cases = {
    'dead pid': `pid=${deadPid().pid} start=${startTime(live.pid)} boot=${bootId()} ns=${pidNamespace()}`,
    'pid reused by another process': `pid=${live.pid} start=${Number(startTime(live.pid)) + 1} boot=${bootId()} ns=${pidNamespace()}`,
    'earlier boot': `pid=${live.pid} start=${startTime(live.pid)} boot=00000000-0000-0000-0000-000000000000 ns=${pidNamespace()}`,
  };
  for (const [name, record] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const f = await fixture(t);
      await plantLock(f, record);
      const result = run(f, 'initialize');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /Reclaimed a stale identity lock/);
      assert.deepEqual(await readdir(f.data), ['ghostpay']);
    });
  }
});

// --- tmpfs enforcement for private key copies ---------------------------------------

test('key copies are refused unless the temporary directory is tmpfs, before any key byte is copied', async (t) => {
  for (const fstype of ['ext2/ext3', 'overlayfs', 'btrfs', 'unknown']) {
    await t.test(`fstype ${fstype}`, async (t) => {
      const f = await initialized(t);
      const callsBefore = await readFile(f.calls, 'utf8');
      const before = await identityBytes(f);
      const created = join(f.root, 'mktemp.log');
      const result = run(f, 'verify', { TEST_STAT_FSTYPE: fstype, TEST_MKTEMP_LOG: created });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /require a tmpfs/);
      assert.equal(result.stdout, '');
      assert.equal(await readFile(f.calls, 'utf8'), callsBefore, 'Tor must not run');
      assert.deepEqual(await identityBytes(f), before);
      assert.deepEqual(await readdir(f.data), ['ghostpay'], 'the lock is released');
      const tmpDirs = readFileSync(created, 'utf8').trim().split('\n');
      assert.equal(tmpDirs.length, 1);
      assert.match(tmpDirs[0], /^\/tmp\/ghostpay-identity\.[A-Za-z0-9]{8}$/);
      assert.equal(existsSync(tmpDirs[0]), false, 'the temporary directory is removed');
      const fresh = await fixture(t);
      const init = run(fresh, 'initialize', { TEST_STAT_FSTYPE: fstype });
      assert.equal(init.status, 1);
      assert.match(init.stderr, /require a tmpfs/);
      assert.deepEqual(await readdir(fresh.data), []);
    });
  }
  for (const fstype of ['tmpfs', 'ramfs']) {
    const f = await initialized(t);
    assert.equal(run(f, 'verify', { TEST_STAT_FSTYPE: fstype }).status, 0, fstype);
  }
});

test('with the real filesystem, the checker succeeds exactly when /tmp is tmpfs', async (t) => {
  const f = await fixture(t);
  const realType = spawnSync('stat', ['-f', '-c', '%T', '/tmp'], { encoding: 'utf8' }).stdout.trim();
  const result = spawnSync('sh', ['-c', '. "$1"; check_tor_identity initialize "$2" "$3" "$4"', '_', checker, f.data, f.pin, f.tor], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, TEST_TOR_CALLS: f.calls },
  });
  if (realType === 'tmpfs' || realType === 'ramfs') assert.equal(result.status, 0, result.stderr);
  else {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /require a tmpfs/);
    assert.ok(result.stderr.includes(`Temporary directory filesystem: ${realType}\n`), result.stderr);
  }
});

// --- Manual lock recovery, exactly as documented in deploy/tor-static/README.md -----

const readmePath = fileURLToPath(new URL('../../deploy/tor-static/README.md', import.meta.url));
function recoveryBlocks() {
  const readme = readFileSync(readmePath, 'utf8');
  const start = readme.indexOf('Manual lock recovery.');
  assert.ok(start >= 0, 'README documents manual lock recovery');
  const section = readme.slice(start, readme.indexOf('\nIdentity checks copy', start));
  return [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
}
// The single-quoted script that a documented `docker run ... -c '...'` executes in the offline container.
function containerScript(block) {
  const match = /--entrypoint \/bin\/sh ghostpay-static-tor:0\.4\.9\.17 -c \\\n\s*'([^']*)'/.exec(block);
  assert.ok(match, block);
  return match[1];
}

test('the README manual lock recovery clears a killed container lock so a new verify succeeds', async (t) => {
  const blocks = recoveryBlocks();
  assert.equal(blocks.length, 3, 'check, inspect, remove');
  const [check, inspect, remove] = blocks;
  // Step 1 proves the holder is gone: Tor is stopped and no running container uses the identity volume.
  assert.match(check, /compose\.onion\.yaml stop tor\n/);
  assert.match(check, /docker ps --filter volume=hk-ghostpay-onion_tor-data /);
  for (const block of [inspect, remove]) {
    assert.match(block, /--network none --read-only --cap-drop ALL/);
    assert.match(block, /source=hk-ghostpay-onion_tor-data,target=\/var\/lib\/tor/);
  }
  assert.match(inspect, /target=\/var\/lib\/tor,readonly/, 'inspection is read-only');
  assert.doesNotMatch(remove, /rm -r|rm -fr|rm -rf|ghostpay\/|hs_ed25519/, 'recovery never removes identity files');

  const f = await initialized(t);
  const before = await identityBytes(f);
  // What a container killed mid-check leaves: a lock with an owner record from another PID namespace.
  const record = `pid=7 start=123 boot=${bootId()} ns=pid:[4026599999]`;
  await plantLock(f, record);
  const blocked = run(f, 'verify');
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /identity operation/);

  const inContainer = (script) => spawnSync('sh', ['-c', script.replaceAll('/var/lib/tor', f.data)], { encoding: 'utf8' });
  const inspected = inContainer(containerScript(inspect));
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.ok(inspected.stdout.includes(`${record}\n`), 'inspection shows the owner record');
  assert.ok(inspected.stdout.includes(bootId()), 'inspection shows the current boot id');
  const removed = inContainer(containerScript(remove));
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(await readdir(f.data), ['ghostpay']);

  const verified = run(f, 'verify');
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(await identityBytes(f), before);
  assert.deepEqual(await readdir(f.data), ['ghostpay']);

  // A leftover reclaim guard is cleared the same way, and anything unexpected in the lock is never deleted.
  await plantLock(f, record);
  await mkdir(`${lockDir(f)}.reclaim`, { mode: 0o700 });
  assert.equal(inContainer(containerScript(remove)).status, 0);
  assert.deepEqual(await readdir(f.data), ['ghostpay']);
  await plantLock(f, record);
  await writeFile(join(lockDir(f), 'unexpected'), 'keep');
  assert.notEqual(inContainer(containerScript(remove)).status, 0);
  assert.ok(existsSync(join(lockDir(f), 'unexpected')));
});
