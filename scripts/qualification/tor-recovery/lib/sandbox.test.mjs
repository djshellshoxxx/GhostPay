// node --test scripts/qualification/tor-recovery/lib/sandbox.test.mjs
// The sandbox is the measuring instrument for the offline claims, so its own behaviour is pinned: environment
// isolation, process-group kill, and a positive control proving that a connection attempt is visible and refused.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { capabilities, makeSandbox, runSandboxed } from './sandbox.mjs';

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
