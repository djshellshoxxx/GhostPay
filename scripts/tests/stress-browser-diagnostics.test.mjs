import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { captureBrowserRun, createRunDiagnostics, createStderrCapture } from '../stress/diagnostics.mjs';
import { redactDiagnostics } from '../stress/redact.mjs';

function directory(t) {
  const parent = fs.mkdtempSync(join(tmpdir(), 'ghostpay-stress-diagnostics-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return join(parent, 'run');
}

function childRun(resultsDir, { finish, fileSystem, signals = new EventEmitter(), ...extra } = {}) {
  const stderr = [];
  let spawned = 0;
  const result = captureBrowserRun({
    resultsDir, fileSystem, signals, ...extra,
    stderr: { write: (text) => stderr.push(text) }, stdout: { write() {} },
    browserMetadata: () => [{ type: 'browser', name: 'synthetic' }],
    sampleProcesses: () => ({ supported: true, processes: [], totalRssKb: 0 }),
    spawnChild: () => {
      spawned += 1;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = (signal) => child.emit('close', null, signal);
      queueMicrotask(() => finish ? finish(child, signals) : child.emit('close', 0, null));
      return child;
    },
  });
  return { result, stderr, get spawned() { return spawned; } };
}

test('runner refuses an existing directory before calling metadata or launching a child', async (t) => {
  const resultsDir = directory(t);
  fs.mkdirSync(resultsDir);
  fs.writeFileSync(join(resultsDir, 'cases.jsonl'), '{"unfinished":');
  const before = fs.readFileSync(join(resultsDir, 'cases.jsonl'));
  let metadataCalls = 0;
  let spawnCalls = 0;
  const status = await captureBrowserRun({
    resultsDir, stderr: { write() {} },
    browserMetadata: () => { metadataCalls += 1; return []; },
    spawnChild: () => { spawnCalls += 1; },
  });
  assert.equal(status, 1);
  assert.equal(metadataCalls, 0);
  assert.equal(spawnCalls, 0);
  assert.deepEqual(fs.readFileSync(join(resultsDir, 'cases.jsonl')), before);
});

test('startup metadata and required-log creation failures prevent child execution', async (t) => {
  for (const phase of ['open', 'write', 'sync']) {
    const run = childRun(directory(t), { fileSystem: {
      ...fs,
      openSync: (...args) => {
        if (phase === 'open') throw Object.assign(new Error('synthetic'), { code: 'ENOSPC' });
        return fs.openSync(...args);
      },
      writeSync: (...args) => {
        if (phase === 'write') throw Object.assign(new Error('synthetic'), { code: 'ENOSPC' });
        return fs.writeSync(...args);
      },
      fsyncSync: (...args) => {
        if (phase === 'sync') throw Object.assign(new Error('synthetic'), { code: 'EIO' });
        return fs.fsyncSync(...args);
      },
    } });
    assert.equal(await run.result, 1, phase);
    assert.equal(run.spawned, 0, phase);
  }
});

test('successful child persists sanitized stderr and final tail with resource evidence', async (t) => {
  const resultsDir = directory(t);
  const run = childRun(resultsDir, { finish: (child) => {
    child.stderr.emit('data', Buffer.from('line one\r\npassword=synthetic-secret'));
    child.emit('close', 0, null);
  } });
  assert.equal(await run.result, 0);
  const log = fs.readFileSync(join(resultsDir, 'browser-stderr.log'), 'utf8');
  assert.equal(log, 'line one\npassword=[redacted]');
  assert.equal(run.stderr.join('').includes('synthetic-secret'), false);
  const resources = fs.readFileSync(join(resultsDir, 'process-resources.jsonl'), 'utf8').trim().split('\n');
  assert.equal(resources.length, 2);
});

test('late required stderr or resource persistence failures turn child success into failure', async (t) => {
  for (const name of ['browser-stderr.log', 'process-resources.jsonl']) {
    const paths = new Map();
    const run = childRun(directory(t), {
      fileSystem: {
        ...fs,
        openSync: (path, ...args) => { const fd = fs.openSync(path, ...args); paths.set(fd, path); return fd; },
        writeSync: (fd, ...args) => {
          if (paths.get(fd)?.endsWith(name)) throw Object.assign(new Error('password=synthetic-secret'), { code: 'ENOSPC' });
          return fs.writeSync(fd, ...args);
        },
      },
      finish: (child) => { child.stderr.emit('data', Buffer.from('final tail')); child.emit('close', 0, null); },
    });
    assert.equal(await run.result, 1, name);
    assert.equal(run.spawned, 1, name);
    assert.equal(run.stderr.join('').includes('synthetic-secret'), false);
  }
});

test('diagnostic close errors are included in the final run outcome', async (t) => {
  const run = childRun(directory(t), { fileSystem: {
    ...fs,
    closeSync: (fd) => {
      fs.closeSync(fd);
      throw Object.assign(new Error('synthetic close failure'), { code: 'EIO' });
    },
  } });
  assert.equal(await run.result, 1);
  assert.ok(run.stderr.some((text) => text.includes('diagnostic-close-failed')));
});

test('real synthetic child drains stderr before finalization and preserves the unterminated tail', async (t) => {
  const resultsDir = directory(t);
  const stderr = [];
  const status = await captureBrowserRun({
    resultsDir,
    stderr: { write: (text) => stderr.push(text) }, stdout: { write() {} }, signals: new EventEmitter(),
    browserMetadata: () => [{ type: 'browser', name: 'synthetic-node-child' }],
    sampleProcesses: () => ({ supported: false, processes: [] }),
    spawnChild: () => spawn(process.execPath, ['-e', 'process.stderr.write("ready\\npassword=synthetic-final-value")'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  });
  assert.equal(status, 0);
  assert.equal(fs.readFileSync(join(resultsDir, 'browser-stderr.log'), 'utf8'), 'ready\npassword=[redacted]');
  assert.equal(stderr.join('').includes('synthetic-final-value'), false);
});

test('launch errors, signals and unknown child outcomes cannot report success', async (t) => {
  for (const outcome of ['error', 'signal', 'unknown', 'interrupted', 'nonzero']) {
    const signals = new EventEmitter();
    const run = childRun(directory(t), { signals, finish: (child) => {
      if (outcome === 'error') child.emit('error', Object.assign(new Error('password=synthetic-secret'), { code: 'ENOENT' }));
      if (outcome === 'interrupted') { signals.emit('SIGTERM'); return; }
      child.emit('close', outcome === 'unknown' || outcome === 'signal' ? null : outcome === 'nonzero' ? 7 : 0, outcome === 'signal' ? 'SIGTERM' : null);
    } });
    assert.equal(await run.result, outcome === 'nonzero' ? 7 : 1, outcome);
    assert.equal(signals.listenerCount('SIGTERM'), 0);
    assert.equal(run.stderr.join('').includes('synthetic-secret'), false);
  }
});

test('diagnostics claim a fresh directory and refuse reuse without modifying prior output', (t) => {
  const resultsDir = directory(t);
  const chunks = [];
  const first = createRunDiagnostics(resultsDir, { stderr: { write: (text) => chunks.push(text) } });
  first.record('browser-metadata.jsonl', { type: 'browser', name: 'synthetic' });
  first.write('browser-stderr.log', 'partial final line');
  first.close();
  assert.equal(first.failed, false);
  const before = fs.readdirSync(resultsDir).map((name) => [name, fs.readFileSync(join(resultsDir, name))]);
  const second = createRunDiagnostics(resultsDir, { stderr: { write: (text) => chunks.push(text) } });
  second.record('browser-metadata.jsonl', { type: 'browser', name: 'second' });
  second.close();
  assert.equal(second.failed, true);
  assert.deepEqual(fs.readdirSync(resultsDir).map((name) => [name, fs.readFileSync(join(resultsDir, name))]), before);
  assert.ok(chunks.some((text) => text.includes('results-directory-failed') && text.includes('EEXIST')));
});

test('diagnostic short writes and fsync failures stay failed and never print raw exceptions', (t) => {
  for (const failure of ['short', 'sync']) {
    const resultsDir = directory(t);
    const chunks = [];
    let failWrite = false;
    const fileSystem = {
      ...fs,
      writeSync: (fd, bytes, offset, length) => fs.writeSync(fd, bytes, offset, failWrite && failure === 'short' ? length - 1 : length),
      fsyncSync: (fd) => {
        if (failWrite && failure === 'sync') throw Object.assign(new Error('password=synthetic-secret'), { code: 'ENOSPC' });
        fs.fsyncSync(fd);
      },
    };
    const logs = createRunDiagnostics(resultsDir, { fileSystem, stderr: { write: (text) => chunks.push(text) } });
    assert.equal(logs.failed, false);
    failWrite = true;
    logs.write('browser-stderr.log', 'safe text\n');
    assert.equal(logs.failed, true);
    logs.close();
    assert.equal(chunks.join('').includes('synthetic-secret'), false);
  }
});

test('stderr capture preserves chronology, redaction and final UTF-8 text at every byte boundary', () => {
  const bytes = Buffer.from('first\r\nsecond password=synthetic-passphrase\r\n最後é');
  for (let split = 0; split <= bytes.length; split += 1) {
    const output = [];
    const capture = createStderrCapture((line) => output.push(line));
    capture.write(bytes.subarray(0, split));
    capture.write(bytes.subarray(split));
    capture.end();
    capture.end();
    assert.equal(output.join(''), 'first\nsecond password=[redacted]\n最後é', `split ${split}`);
  }
});

test('stderr capture emits complete lines immediately and persists an unterminated redacted tail', () => {
  const output = [];
  const capture = createStderrCapture((line) => output.push(line));
  capture.write(Buffer.from('ready\n\nprivate_'));
  assert.deepEqual(output, ['ready\n', '\n']);
  capture.write(Buffer.from('key=synthetic-value'));
  capture.end();
  assert.deepEqual(output, ['ready\n', '\n', 'private_key=[redacted]']);
});

test('oversized unterminated lines are discarded as whole lines without leaking secret suffixes', () => {
  const output = [];
  const capture = createStderrCapture((line) => output.push(line));
  capture.write(Buffer.from('password=' + 'a'.repeat(9_000)));
  capture.write(Buffer.from('b'.repeat(9_000)));
  capture.write(Buffer.from('secret suffix\nnext\n' + 'c'.repeat(20_000)));
  capture.end();
  assert.equal(output.join(''), '[diagnostic line omitted: exceeds capture limit]\nnext\n[diagnostic line omitted: exceeds capture limit]');
});

// ---------------------------------------------------------------------------------------------------------------------
// D1 regressions (written red first against the recovered donor code).
// ---------------------------------------------------------------------------------------------------------------------

test('every line of the .jsonl diagnostic files is plain JSON; only the stderr echo carries the STRESS prefix', async (t) => {
  const resultsDir = directory(t);
  const run = childRun(resultsDir, { finish: (child) => { child.stderr.emit('data', Buffer.from('x\n')); child.emit('close', 0, null); } });
  assert.equal(await run.result, 0);
  for (const name of ['browser-metadata.jsonl', 'process-resources.jsonl']) {
    const lines = fs.readFileSync(join(resultsDir, name), 'utf8').trim().split('\n');
    assert.ok(lines.length >= 1, name);
    for (const line of lines) assert.equal(typeof JSON.parse(line), 'object', `${name}: ${line}`);
  }
  assert.ok(run.stderr.some((text) => text.startsWith('STRESS {"type":"browser"')));
});

test('stderr capture scrubs secret-named environment values and home or repository paths', () => {
  const output = [];
  const context = { home: '/home/alice', root: '/home/alice/GhostPay', env: { RPC_AUTH_TOKEN: 'tok-9f8e7d6c5b-xyz' } };
  const capture = createStderrCapture((text) => output.push(text), context);
  capture.write(Buffer.from('connect failed with tok-9f8e7d6c5b-xyz at /home/alice/GhostPay/apps/web/e2e/a.spec.ts\n'));
  capture.write(Buffer.from('executable /home/alice/.cache/ms-playwright/chromium-1/chrome'));
  capture.end();
  assert.equal(output.join(''), 'connect failed with [redacted] at <repo>/apps/web/e2e/a.spec.ts\nexecutable ~/.cache/ms-playwright/chromium-1/chrome');
});

test('a child that ignores the forwarded signal is escalated to SIGKILL instead of hanging the runner', async (t) => {
  const signals = new EventEmitter();
  const killed = [];
  let child;
  const run = childRun(directory(t), { signals, killGraceMs: 25, finish: (spawned) => {
    child = spawned;
    spawned.kill = (signal) => {
      killed.push(signal);
      if (signal === 'SIGKILL') spawned.emit('close', null, 'SIGKILL');
    };
    signals.emit('SIGTERM');
  } });
  const outcome = await Promise.race([run.result, new Promise((resolve) => setTimeout(() => resolve('hung'), 1_500))]);
  if (outcome === 'hung') child.emit('close', null, 'SIGKILL'); // release the red-phase runner so the test process can exit
  assert.equal(outcome, 1);
  assert.deepEqual(killed, ['SIGTERM', 'SIGKILL']);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

test('a child that exits promptly is not killed and leaves no escalation timer behind', async (t) => {
  const signals = new EventEmitter();
  const killed = [];
  const run = childRun(directory(t), { signals, killGraceMs: 25, finish: (spawned) => {
    spawned.kill = (signal) => { killed.push(signal); spawned.emit('close', null, signal); };
    signals.emit('SIGINT');
  } });
  assert.equal(await run.result, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(killed, ['SIGINT']);
});

test('a spawn failure is reported as a plain nonzero status, not a negative errno', async (t) => {
  const status = await captureBrowserRun({
    resultsDir: directory(t), stderr: { write() {} }, stdout: { write() {} }, signals: new EventEmitter(),
    browserMetadata: () => [], sampleProcesses: () => ({ supported: false, processes: [] }),
    spawnChild: () => spawn('/nonexistent/ghostpay-stress-browser', [], { stdio: ['ignore', 'pipe', 'pipe'] }),
  });
  assert.equal(status, 1);
});

test('a symlink or file at the results path is refused without being followed or modified', async (t) => {
  const parent = fs.mkdtempSync(join(tmpdir(), 'ghostpay-stress-link-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const target = join(parent, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, join(parent, 'linked'));
  fs.symlinkSync(join(parent, 'nowhere'), join(parent, 'dangling'));
  fs.writeFileSync(join(parent, 'plain'), 'keep');
  for (const name of ['linked', 'dangling', 'plain']) {
    let spawned = 0;
    const status = await captureBrowserRun({
      resultsDir: join(parent, name), stderr: { write() {} },
      browserMetadata: () => [], spawnChild: () => { spawned += 1; },
    });
    assert.equal(status, 1, name);
    assert.equal(spawned, 0, name);
  }
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(fs.existsSync(join(parent, 'nowhere')), false);
  assert.equal(fs.readFileSync(join(parent, 'plain'), 'utf8'), 'keep');
});

// ---------------------------------------------------------------------------------------------------------------------
// Seeded fuzz and bounded stress (D1). Seed/counts are printed as diagnostics; override with GHOSTPAY_STRESS_FUZZ_SEED.
// ---------------------------------------------------------------------------------------------------------------------

const SEED = Number(process.env.GHOSTPAY_STRESS_FUZZ_SEED ?? 20261209) >>> 0;
const redactForExpectation = (line, context) => redactDiagnostics(line, 10_000, context);

function seeded(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low, high) => low + Math.floor(next() * (high - low + 1));
  return { next, int, pick: (items) => items[int(0, items.length - 1)], chance: (probability) => next() < probability };
}

/** Memory-backed scratch space where available: the campaigns below create thousands of run directories. */
const FAST_TMP = fs.existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
const openDescriptors = () => (fs.existsSync('/proc/self/fd') ? fs.readdirSync('/proc/self/fd').length : undefined);
const activeTimers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
/** Race a promise against a deadline without leaving the deadline timer behind. */
function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve('hung'), ms); })]).finally(() => clearTimeout(timer));
}

test('fuzz: stderr capture of random chunking equals per-line redaction, keeps UTF-8, and never leaks planted secrets', (t) => {
  const started = Date.now();
  const random = seeded(SEED ^ 0xcafe);
  const cases = 6_000;
  const context = { home: '/home/alice', root: '/home/alice/GhostPay', env: { RPC_AUTH_TOKEN: 'tok-9f8e7d6c5b-xyz' } };
  const secrets = ['hunter2xyz', 'tok-9f8e7d6c5b-xyz', 'abandonabandon'];
  const pieces = ['plain line', 'ünïcödé 最後 ✓', 'connect ok', 'at /home/alice/GhostPay/apps/web/e2e/a.spec.ts:3', 'cache /home/alice/.cache/pw/chrome', '{"x":1}'];
  const secretLines = [`password=${secrets[0]}`, `failed with ${secrets[1]} here`, `{"mnemonic":"${secrets[2]}"}`, `Authorization: Bearer ${secrets[0]}AAAA`];
  let wrong = 0;
  let leaks = 0;
  let first;
  for (let index = 0; index < cases; index += 1) {
    const lines = Array.from({ length: random.int(1, 6) }, () => random.chance(0.4) ? random.pick(secretLines) : random.pick(pieces));
    const terminator = random.pick(['\n', '\r\n']);
    const endsWithNewline = random.chance(0.5);
    const text = lines.join(terminator) + (endsWithNewline ? terminator : '');
    const bytes = Buffer.from(text);
    // Independent expectation: every line redacted on its own, joined with bare newlines.
    const expected = lines.map((line) => redactForExpectation(line, context)).join('\n') + (endsWithNewline ? '\n' : '');
    const cuts = [...new Set(Array.from({ length: random.int(0, 5) }, () => random.int(0, bytes.length)))].sort((a, b) => a - b);
    const output = [];
    const capture = createStderrCapture((chunk) => output.push(chunk), context);
    let last = 0;
    for (const cut of [...cuts, bytes.length]) { capture.write(bytes.subarray(last, cut)); last = cut; }
    capture.end();
    const actual = output.join('');
    if (actual !== expected) { wrong += 1; first ??= { index, expected, actual }; }
    if (secrets.some((secret) => actual.includes(secret))) { leaks += 1; first ??= { index, leaked: actual }; }
  }
  assert.deepEqual({ wrong, leaks }, { wrong: 0, leaks: 0 }, JSON.stringify(first));
  // Negative control: a capture that skips redaction is flagged by the same leak check.
  const raw = [];
  const passthrough = (chunk) => raw.push(chunk);
  passthrough(`password=${secrets[0]}`);
  assert.ok(secrets.some((secret) => raw.join('').includes(secret)));
  t.diagnostic(`capture fuzz seed=${SEED ^ 0xcafe} cases=${cases} wrong=${wrong} leaks=${leaks} ms=${Date.now() - started}`);
});

test('stress: 1000 init/dispose cycles with injected failures keep every descriptor accounted for', (t) => {
  const started = Date.now();
  const root = fs.mkdtempSync(join(FAST_TMP, 'ghostpay-stress-cycles-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const random = seeded(SEED ^ 0x1017);
  const baseline = openDescriptors();
  const cycles = 1_000;
  let failuresInjected = 0;
  let wrong = 0;
  let first;
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const plan = random.pick(['none', 'none', 'mkdir', 'open', 'write', 'sync', 'close']);
    const nth = random.int(1, 3);
    const opened = new Set();
    const closed = [];
    let opens = 0;
    let writes = 0;
    let syncs = 0;
    const chunks = [];
    const fileSystem = {
      ...fs,
      mkdirSync: (...args) => { if (plan === 'mkdir') throw Object.assign(new Error('synthetic'), { code: 'ENOSPC' }); return fs.mkdirSync(...args); },
      openSync: (...args) => {
        opens += 1;
        if (plan === 'open' && opens === nth) throw Object.assign(new Error('synthetic'), { code: 'EMFILE' });
        const fd = fs.openSync(...args);
        opened.add(fd);
        return fd;
      },
      writeSync: (...args) => { writes += 1; if (plan === 'write' && writes === 2) throw Object.assign(new Error('synthetic'), { code: 'ENOSPC' }); return fs.writeSync(...args); },
      fsyncSync: (...args) => { syncs += 1; if (plan === 'sync' && syncs === 2) throw Object.assign(new Error('synthetic'), { code: 'EIO' }); return fs.fsyncSync(...args); },
      closeSync: (fd) => { closed.push(fd); fs.closeSync(fd); if (plan === 'close') throw Object.assign(new Error('synthetic'), { code: 'EIO' }); },
    };
    const diagnostics = createRunDiagnostics(join(root, String(cycle), 'run'), { fileSystem, stderr: { write: (text) => chunks.push(text) } });
    if (!diagnostics.failed) {
      diagnostics.record('browser-metadata.jsonl', { type: 'browser', n: cycle });
      diagnostics.write('browser-stderr.log', `line ${cycle}\n`);
      diagnostics.record('process-resources.jsonl', { type: 'process-resources', n: cycle });
    }
    diagnostics.close();
    diagnostics.close(); // Disposing twice must not close a descriptor twice.
    const expectFailed = plan !== 'none';
    if (expectFailed) failuresInjected += 1;
    const everyOpenedClosedOnce = opened.size === closed.length && [...opened].every((fd) => closed.filter((candidate) => candidate === fd).length === 1);
    const stderrText = chunks.join('');
    const clean = !stderrText.includes('synthetic');
    if (diagnostics.failed !== expectFailed || !everyOpenedClosedOnce || !clean) {
      wrong += 1;
      first ??= { cycle, plan, failed: diagnostics.failed, opened: opened.size, closed: closed.length };
    }
    if (plan === 'none') {
      const base = join(root, String(cycle), 'run');
      for (const name of ['browser-metadata.jsonl', 'process-resources.jsonl']) JSON.parse(fs.readFileSync(join(base, name), 'utf8').trim());
      assert.equal(fs.readFileSync(join(base, 'browser-stderr.log'), 'utf8'), `line ${cycle}\n`);
    }
  }
  assert.equal(wrong, 0, JSON.stringify(first));
  if (baseline !== undefined) assert.equal(openDescriptors(), baseline, 'file descriptors leaked across init/dispose cycles');
  t.diagnostic(`diagnostics init/dispose stress seed=${SEED ^ 0x1017} cycles=${cycles} failuresInjected=${failuresInjected} wrong=${wrong} fdBaseline=${baseline} fdAfter=${openDescriptors()} ms=${Date.now() - started}`);
});

test('stress: 1000 rapid-cancel runs never report success, leak listeners, timers or descriptors', async (t) => {
  const started = Date.now();
  const root = fs.mkdtempSync(join(FAST_TMP, 'ghostpay-stress-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const random = seeded(SEED ^ 0xca9ce1);
  const runs = 1_000;
  const baselineFds = openDescriptors();
  const baselineTimers = activeTimers();
  const counts = { signalled: 0, escalated: 0, cleanZero: 0 };
  let wrong = 0;
  let first;
  for (let run = 0; run < runs; run += 1) {
    const behavior = random.pick(['prompt', 'sync', 'ignore', 'exit-first', 'exit-first']);
    const signalNames = Array.from({ length: random.int(0, 4) }, () => random.pick(['SIGINT', 'SIGTERM', 'SIGHUP']));
    const when = random.pick(['microtask', 'after-data', 'before-close']);
    const signals = new EventEmitter();
    const kills = [];
    let child;
    const result = captureBrowserRun({
      resultsDir: join(root, String(run)), signals, killGraceMs: 1,
      stderr: { write() {} }, stdout: { write() {} },
      browserMetadata: () => [], sampleProcesses: () => ({ supported: false, processes: [] }),
      spawnChild: () => {
        child = new EventEmitter();
        child.pid = 1;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = (signal) => {
          kills.push(signal);
          if (behavior === 'sync') child.emit('close', null, signal);
          else if (behavior === 'prompt') setImmediate(() => child.emit('close', null, signal));
          else if (behavior === 'ignore' && signal === 'SIGKILL') setImmediate(() => child.emit('close', null, signal));
        };
        return child;
      },
    });
    const raise = () => signalNames.forEach((name) => signals.emit(name));
    if (behavior === 'exit-first') {
      queueMicrotask(() => { child.stderr.emit('data', Buffer.from('bye\n')); child.emit('close', 0, null); raise(); });
    } else if (when === 'microtask') {
      queueMicrotask(raise);
    } else {
      queueMicrotask(() => child.stderr.emit('data', Buffer.from('partial password=hunter2')));
      setImmediate(raise);
    }
    if (behavior === 'ignore' && signalNames.length === 0) setImmediate(() => child.emit('close', 0, null));
    if (behavior !== 'exit-first' && signalNames.length === 0 && behavior !== 'ignore') setImmediate(() => child.emit('close', 0, null));
    const status = await within(result, 2_000);
    const interrupted = signalNames.length > 0 && behavior !== 'exit-first';
    const expected = interrupted ? 1 : 0;
    if (interrupted) counts.signalled += 1;
    if (kills.includes('SIGKILL')) counts.escalated += 1;
    if (status === 0) counts.cleanZero += 1;
    const leakedListeners = ['SIGINT', 'SIGTERM', 'SIGHUP'].some((name) => signals.listenerCount(name) > 0);
    const spuriousKill = (behavior === 'exit-first' && kills.length > 0) || kills.length > signalNames.length + 1;
    if (status !== expected || leakedListeners || spuriousKill) {
      wrong += 1;
      first ??= { run, behavior, signalNames, when, status, kills };
      if (status === 'hung') child.emit('close', null, 'SIGKILL');
    }
  }
  await tick(30);
  assert.equal(wrong, 0, JSON.stringify(first));
  assert.ok(activeTimers() <= baselineTimers, `timers leaked after rapid cancellation: ${baselineTimers} -> ${activeTimers()}`);
  if (baselineFds !== undefined) assert.equal(openDescriptors(), baselineFds, 'file descriptors leaked after rapid cancellation');
  t.diagnostic(`rapid-cancel stress seed=${SEED ^ 0xca9ce1} runs=${runs} signalled=${counts.signalled} escalatedToSigkill=${counts.escalated} cleanZero=${counts.cleanZero} wrong=${wrong} ms=${Date.now() - started}`);
});

test('stress: real child processes are interrupted quickly, escalated when they ignore the signal, and never left running', async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'ghostpay-stress-real-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const random = seeded(SEED ^ 0x7ea1);
  const started = Date.now();
  const runs = 30;
  let escalations = 0;
  for (let run = 0; run < runs; run += 1) {
    const ignores = run % 3 === 0;
    const signals = new EventEmitter();
    let pid;
    const result = captureBrowserRun({
      resultsDir: join(root, String(run)), signals, killGraceMs: 150,
      stderr: { write() {} }, stdout: { write() {} },
      browserMetadata: () => [], sampleProcesses: () => ({ supported: false, processes: [] }),
      spawnChild: () => {
        const child = spawn(process.execPath, ['-e', `${ignores ? "process.on('SIGTERM', () => {});" : ''} process.stderr.write('up\\n'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'pipe'] });
        pid = child.pid;
        return child;
      },
    });
    await tick(random.int(40, 90));
    signals.emit('SIGTERM');
    if (random.chance(0.5)) signals.emit('SIGINT');
    const status = await within(result, 5_000);
    if (status === 'hung') { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    assert.equal(status, 1, `run ${run}`);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `child ${pid} of run ${run} is still running`);
    if (ignores) escalations += 1;
  }
  t.diagnostic(`real-process cancel stress runs=${runs} signalIgnoringChildren=${escalations} ms=${Date.now() - started}`);
});

// ---- process-group cleanup (found in a real interrupted replay: the web server outlived the runner) -------------------

function alive(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
}

async function runWithGrandchild(t, { processGroup, detached }) {
  const root = fs.mkdtempSync(join(tmpdir(), 'ghostpay-stress-group-'));
  const pidFile = join(root, 'grandchild.pid');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The child dies on SIGTERM; the grandchild (a stand-in for the web server Playwright starts) ignores it.
  const script = `
    const { spawn } = require('node:child_process');
    const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
    setInterval(() => {}, 1000);`;
  const signals = new EventEmitter();
  const run = captureBrowserRun({
    resultsDir: join(root, 'run'), signals, processGroup, killGraceMs: 5_000,
    stderr: { write() {} }, stdout: { write() {} },
    browserMetadata: () => [], sampleProcesses: () => ({ supported: false, processes: [] }),
    spawnChild: () => spawn(process.execPath, ['-e', script], { detached, stdio: ['ignore', 'pipe', 'pipe'] }),
  });
  for (let waited = 0; !fs.existsSync(pidFile) || fs.readFileSync(pidFile, 'utf8') === ''; waited += 20) {
    assert.ok(waited < 5_000, 'child never started its grandchild');
    await tick(20);
  }
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
  signals.emit('SIGTERM');
  const status = await within(run, 8_000);
  await tick(150);
  return { status, grandchild };
}

test('an interrupted run takes down the whole process group, including servers the child started', async (t) => {
  const { status, grandchild } = await runWithGrandchild(t, { processGroup: true, detached: true });
  const stillRunning = alive(grandchild);
  if (stillRunning) process.kill(grandchild, 'SIGKILL');
  assert.equal(status, 1);
  assert.equal(stillRunning, false, 'the grandchild outlived the interrupted run');
});

test('negative control: without group cleanup a signal-ignoring grandchild outlives the child', async (t) => {
  const { status, grandchild } = await runWithGrandchild(t, { processGroup: false, detached: false });
  const stillRunning = alive(grandchild);
  process.kill(grandchild, 'SIGKILL');
  assert.equal(status, 1);
  assert.equal(stillRunning, true, 'the control no longer demonstrates the leak it guards against');
});

test('a clean run that left a stray group member behind still ends with the group empty', async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'ghostpay-stress-stray-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pidFile = join(root, 'stray.pid');
  const script = `
    const { spawn } = require('node:child_process');
    const stray = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(stray.pid));
    setTimeout(() => process.exit(0), 300);`;
  const status = await captureBrowserRun({
    resultsDir: join(root, 'run'), signals: new EventEmitter(), processGroup: true,
    stderr: { write() {} }, stdout: { write() {} },
    browserMetadata: () => [], sampleProcesses: () => ({ supported: false, processes: [] }),
    spawnChild: () => spawn(process.execPath, ['-e', script], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] }),
  });
  const stray = Number(fs.readFileSync(pidFile, 'utf8'));
  await tick(150);
  const stillRunning = alive(stray);
  if (stillRunning) process.kill(stray, 'SIGKILL');
  assert.equal(status, 0);
  assert.equal(stillRunning, false, 'a stray group member survived a finished run');
});

// ---- graceful interrupt (found in a real interrupted replay: SIGTERM skipped Playwright's web-server teardown) -----------

test('a termination request is delivered as the child\'s graceful interrupt first, then escalated to SIGKILL', async (t) => {
  for (const requested of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
    const signals = new EventEmitter();
    const killed = [];
    let child;
    const run = childRun(directory(t), { signals, killGraceMs: 25, gracefulSignal: 'SIGINT', finish: (spawned) => {
      child = spawned;
      spawned.kill = (signal) => {
        killed.push(signal);
        if (signal === 'SIGKILL') spawned.emit('close', null, 'SIGKILL');
      };
      signals.emit(requested);
    } });
    const outcome = await within(run.result, 1_500);
    if (outcome === 'hung') child.emit('close', null, 'SIGKILL');
    assert.equal(outcome, 1, requested);
    assert.deepEqual(killed, ['SIGINT', 'SIGKILL'], requested);
  }
});

test('a real child that tears down on SIGINT but ignores SIGTERM is stopped gracefully, not killed', async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'ghostpay-stress-graceful-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = join(root, 'teardown-ran');
  const script = `
    process.on('SIGTERM', () => {});
    process.on('SIGINT', () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done'); process.exit(130); });
    process.stderr.write('up\\n');
    setInterval(() => {}, 1000);`;
  const signals = new EventEmitter();
  const run = captureBrowserRun({
    resultsDir: join(root, 'run'), signals, killGraceMs: 5_000, gracefulSignal: 'SIGINT',
    stderr: { write() {} }, stdout: { write() {} },
    browserMetadata: () => [], sampleProcesses: () => ({ supported: false, processes: [] }),
    spawnChild: () => spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }),
  });
  await tick(300);
  signals.emit('SIGTERM');
  const status = await within(run, 4_000);
  assert.equal(status, 130);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'done', 'the graceful teardown did not run');
});
