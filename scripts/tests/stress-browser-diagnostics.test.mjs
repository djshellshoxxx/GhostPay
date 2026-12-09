import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { captureBrowserRun, createRunDiagnostics, createStderrCapture } from '../stress/diagnostics.mjs';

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
