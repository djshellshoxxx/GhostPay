// node --test scripts/qualification/tor-recovery/lib/sandbox.test.mjs
// The sandbox is the measuring instrument for the offline claims, so its own behaviour is pinned: environment
// isolation, process-group kill, and a positive control proving that a connection attempt is visible and refused.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { capabilities, makeSandbox, reapStragglers, runSandboxed } from './sandbox.mjs';

const node = process.execPath;
const sh = (box, script, extra = {}) => runSandboxed({ sandbox: box, command: node, args: ['-e', script], ...extra });

test('capabilities report which isolation methods this machine really has', async () => {
  const c = await capabilities();
  assert.equal(typeof c.netns, 'boolean');
  assert.equal(typeof c.strace, 'boolean');
  assert.equal(c.strace, true, 'strace is required for the connect and write traces');
});

test('the child sees only the sandbox environment, a fresh HOME and TMPDIR and a fresh working directory', async () => {
  const box = makeSandbox();
  try {
    process.env.W3_SANDBOX_LEAK = 'must-not-be-inherited-123456';
    const r = await sh(box, 'console.log(JSON.stringify({ env: Object.keys(process.env).sort(), home: process.env.HOME, tmp: process.env.TMPDIR, cwd: process.cwd() }))');
    const seen = JSON.parse(r.stdout.toString());
    assert.equal(seen.home, box.home);
    assert.equal(seen.tmp, box.tmp);
    assert.equal(seen.cwd, box.cwd);
    assert.ok(!seen.env.includes('W3_SANDBOX_LEAK'));
    assert.ok(!seen.env.some((k) => /proxy/i.test(k)), 'no proxy variable is passed through');
  } finally {
    delete process.env.W3_SANDBOX_LEAK;
    box.cleanup();
  }
});

test('stdin is delivered and exit status, stdout and stderr are captured separately', async () => {
  const box = makeSandbox();
  try {
    const r = await sh(box, "process.stdin.on('data', (d) => { console.log('in:' + d); console.error('err'); process.exit(3); })", { input: 'hello' });
    assert.equal(r.status, 3);
    assert.equal(r.stdout.toString(), 'in:hello\n');
    assert.equal(r.stderr.toString(), 'err\n');
  } finally {
    box.cleanup();
  }
});

test('positive control: a connection attempt to a non-local address is recorded and, with the network denied, refused', async () => {
  const caps = await capabilities();
  const box = makeSandbox();
  try {
    // 192.0.2.1 is TEST-NET-1 (RFC 5737): never routable, so even without a namespace nothing real is contacted.
    const r = await sh(box, "const s = require('node:net').connect({ host: '192.0.2.1', port: 9 }); s.on('error', () => {}); setTimeout(() => process.exit(0), 400);", { netDeny: true, strace: 'network' });
    assert.equal(r.method.netns, caps.netns);
    assert.equal(r.trace.external.length, 1, 'the attempt must be visible to the trace');
    assert.equal(r.trace.external[0].address, '192.0.2.1');
    if (caps.netns) assert.equal(r.trace.external[0].result, 'ENETUNREACH');
  } finally {
    box.cleanup();
  }
});

test('a program that touches no network produces an empty external list', async () => {
  const box = makeSandbox();
  try {
    const r = await sh(box, "console.log(require('node:crypto').scryptSync('a', 'b', 8, { N: 16 }).toString('hex'))", { strace: 'network' });
    assert.deepEqual(r.trace.external, []);
    assert.equal(r.trace.inetSockets, 0);
  } finally {
    box.cleanup();
  }
});

test('file writes are visible in the trace and in the directory snapshot diff', async () => {
  const box = makeSandbox();
  try {
    const r = await sh(box, "require('node:fs').writeFileSync('out.txt', 'x'); require('node:fs').writeFileSync(process.env.TMPDIR + '/t.tmp', 'y');", { strace: 'file,write' });
    const written = r.trace.writes.map((w) => w.path);
    assert.ok(written.includes(join(box.cwd, 'out.txt')) || written.includes('out.txt'), `cwd write missing from ${written.slice(-5)}`);
    assert.ok(written.some((p) => p.endsWith('/t.tmp')));
    assert.deepEqual(r.changes.cwd.added, ['out.txt']);
    assert.deepEqual(r.changes.tmp.added, ['t.tmp']);
    assert.deepEqual(r.changes.home.added, []);
  } finally {
    box.cleanup();
  }
});

test('killAfterMs ends the whole process group and reports the signal', async () => {
  const box = makeSandbox();
  try {
    const r = await sh(box, "console.log('started'); setInterval(() => {}, 1000);", { killAfterMs: 600 });
    assert.equal(r.signal, 'SIGKILL');
    assert.equal(r.status, null);
    assert.ok(r.elapsedMs >= 500 && r.elapsedMs < 5000);
  } finally {
    box.cleanup();
  }
});

test('killOnOutput ends the group a fixed delay after the child prints a marker', async () => {
  const box = makeSandbox();
  try {
    const r = await sh(box, "console.log('boot'); setTimeout(() => console.log('MARK'), 300); setInterval(() => {}, 1000);", { killOnOutput: { pattern: /MARK/, delayMs: 150 } });
    assert.equal(r.signal, 'SIGKILL');
    assert.match(r.stdout.toString(), /boot\nMARK\n/);
    assert.ok(r.elapsedMs < 4000);
  } finally {
    box.cleanup();
  }
});

test('trackPeakRss reports the high-water mark of a memory-hungry child', async () => {
  const box = makeSandbox();
  try {
    const r = await sh(box, "const b = Buffer.alloc(150 * 1024 * 1024, 1); let s = 0; for (let i = 0; i < b.length; i += 4096) s += b[i]; setTimeout(() => console.log(s), 400);", { trackPeakRss: true });
    assert.equal(r.status, 0);
    assert.ok(r.peakRssKb > 120 * 1024, `peak ${r.peakRssKb} kB`);
    assert.ok(r.peakRssKb < 2 * 1024 * 1024);
  } finally {
    box.cleanup();
  }
});

test('a hung child is stopped by the timeout instead of hanging the suite', async () => {
  const box = makeSandbox();
  try {
    const r = await sh(box, 'setInterval(() => {}, 1000)', { timeoutMs: 700 });
    assert.equal(r.timedOut, true);
    assert.equal(r.signal, 'SIGKILL');
  } finally {
    box.cleanup();
  }
});

test('the helper never writes into the repository checkout', async () => {
  const box = makeSandbox();
  try {
    assert.ok(!box.root.startsWith(process.cwd()), 'sandbox must live outside the working tree');
    writeFileSync(join(box.cwd, 'probe'), 'x');
    assert.equal(readFileSync(join(box.cwd, 'probe'), 'utf8'), 'x');
  } finally {
    box.cleanup();
  }
});

test('reapStragglers stops leftover processes that name the sandbox, and only those', async () => {
  const box = makeSandbox();
  const other = makeSandbox();
  // Children in their own session, as a browser helper that calls setsid is.
  const mine = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', box.root], { stdio: 'ignore', detached: true });
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', other.root], { stdio: 'ignore', detached: true });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const killed = reapStragglers(box);
    assert.ok(killed.length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    assert.equal(alive(mine.pid), false, 'the straggler naming the sandbox must be gone');
    assert.equal(alive(unrelated.pid), true, 'a process naming another directory must be untouched');
  } finally {
    try { process.kill(unrelated.pid, 'SIGKILL'); } catch { /* gone */ }
    try { process.kill(mine.pid, 'SIGKILL'); } catch { /* gone */ }
    box.cleanup();
    other.cleanup();
  }
});

test('fdPaths attributes each write payload to the file it went to, so a secret in a file is told from output on a pipe', async () => {
  const box = makeSandbox();
  try {
    const script = "const fs = require('node:fs'); fs.writeFileSync(process.env.TMPDIR + '/kept.bin', 'FILE-PAYLOAD-0123456789'); process.stdout.write('PIPE-PAYLOAD-0123456789\\n');";
    const r = await sh(box, script, { strace: 'file,write', fdPaths: true });
    assert.equal(r.status, 0);
    const files = r.trace.fileWriteEvents().filter((e) => e.target.endsWith('/kept.bin'));
    assert.deepEqual(files.map((e) => e.data.toString()), ['FILE-PAYLOAD-0123456789']);
    const out = r.trace.writeEvents.filter((e) => e.data.includes('PIPE-PAYLOAD-0123456789'));
    assert.equal(out.length, 1);
    assert.ok(['pipe', 'socket'].includes(out[0].kind), `stdout is a ${out[0].kind}`); // libuv hands a child its stdio as a socketpair
    assert.ok(!r.trace.fileWriteEvents().some((e) => e.data.includes('PIPE-PAYLOAD')), 'output on a pipe or socket is not a file write');
  } finally {
    box.cleanup();
  }
});
