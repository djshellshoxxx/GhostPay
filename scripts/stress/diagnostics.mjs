import { StringDecoder } from 'node:string_decoder';
import * as nativeFs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { diagnosticContext, redactDiagnostics } from './redact.mjs';

const MAX_LINE_LENGTH = 10_000;
const OMITTED_LINE = '[diagnostic line omitted: exceeds capture limit]';
const REQUIRED_LOGS = ['browser-metadata.jsonl', 'browser-stderr.log', 'process-resources.jsonl'];
/** Grace between a forwarded interrupt and SIGKILL, so a child that ignores the signal cannot hang the runner forever. */
const DEFAULT_KILL_GRACE_MS = 10_000;

function errorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,30}$/.test(error.code) ? error.code : 'UNKNOWN';
}

/** A run owns a newly created directory; evidence loss always makes its result incomplete. */
export function createRunDiagnostics(resultsDir, { fileSystem = nativeFs, stderr = process.stderr } = {}) {
  const descriptors = new Map();
  let failed = false;

  function emit(text) {
    try { stderr.write(text); } catch { failed = true; }
  }

  function fail(type, error, file) {
    failed = true;
    emit(`STRESS ${type} ${JSON.stringify({ ...(file ? { file } : {}), code: errorCode(error) })}\n`);
  }

  function close() {
    for (const [name, fd] of descriptors) {
      try { fileSystem.closeSync(fd); } catch (error) { fail('diagnostic-close-failed', error, name); }
    }
    descriptors.clear();
  }

  try {
    fileSystem.mkdirSync(dirname(resolve(resultsDir)), { recursive: true, mode: 0o700 });
    fileSystem.mkdirSync(resultsDir, { mode: 0o700 });
  } catch (error) {
    fail('results-directory-failed', error);
  }
  if (!failed) {
    for (const name of REQUIRED_LOGS) {
      try {
        const fd = fileSystem.openSync(resolve(resultsDir, name), 'wx', 0o600);
        descriptors.set(name, fd);
        fileSystem.fsyncSync(fd);
      } catch (error) {
        fail('diagnostic-write-failed', error, name);
        break;
      }
    }
  }
  if (failed) close();

  /** `text` is the file content; `echo` (default the same) is what the runner's own stderr receives. */
  function write(name, text, echo = text) {
    if (!failed) {
      try {
        const bytes = Buffer.from(text);
        const fd = descriptors.get(name);
        if (fileSystem.writeSync(fd, bytes, 0, bytes.length) !== bytes.length) {
          throw Object.assign(new Error('incomplete diagnostic write'), { code: 'EIO' });
        }
        fileSystem.fsyncSync(fd);
      } catch (error) { fail('diagnostic-write-failed', error, name); }
    }
    emit(echo);
  }

  return {
    get failed() { return failed; },
    write,
    // The .jsonl files hold plain JSON lines; only the stderr echo carries the STRESS prefix that marks runner output.
    record(name, value) {
      const line = `${JSON.stringify(value)}\n`;
      write(name, line, `STRESS ${line}`);
    },
    fail,
    close,
  };
}

/** Redact complete lines so split secrets and UTF-8 sequences cannot escape the filter. */
export function createStderrCapture(emit, context = diagnosticContext()) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let omitted = false;
  let ended = false;

  function flush(newline) {
    const safe = omitted ? OMITTED_LINE : redactDiagnostics(pending.replace(/\r$/, ''), MAX_LINE_LENGTH, context);
    if (safe || newline) emit(`${safe}${newline ? '\n' : ''}`);
    pending = '';
    omitted = false;
  }

  function accept(text) {
    let start = 0;
    while (start < text.length) {
      const end = text.indexOf('\n', start);
      const length = (end < 0 ? text.length : end) - start;
      if (!omitted) {
        if (pending.length + length > MAX_LINE_LENGTH) {
          pending = '';
          omitted = true;
        } else {
          pending += text.slice(start, start + length);
        }
      }
      if (end < 0) break;
      flush(true);
      start = end + 1;
    }
  }

  return {
    write(chunk) {
      if (!ended) accept(decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    },
    end() {
      if (ended) return;
      ended = true;
      accept(decoder.end());
      flush(false);
    },
  };
}

/** Run the child only after its output directory and required metadata are writable. */
export async function captureBrowserRun({
  resultsDir, browserMetadata, spawnChild, sampleProcesses,
  fileSystem = nativeFs, stderr = process.stderr, stdout = process.stdout, signals = process,
  killGraceMs = DEFAULT_KILL_GRACE_MS, redactionContext = diagnosticContext(), processGroup = false, gracefulSignal,
}) {
  const diagnostics = createRunDiagnostics(resultsDir, { fileSystem, stderr });
  if (diagnostics.failed) return 1;
  try {
    for (const metadata of browserMetadata()) {
      diagnostics.record('browser-metadata.jsonl', metadata);
      if (diagnostics.failed) break;
    }
  } catch (error) { diagnostics.fail('browser-metadata-failed', error); }
  if (diagnostics.failed) {
    diagnostics.close();
    return 1;
  }

  let child;
  try { child = spawnChild(); } catch (error) {
    diagnostics.fail('child-launch-failed', error);
    diagnostics.close();
    return 1;
  }
  return new Promise((done) => {
    let interrupted = false;
    const capture = createStderrCapture((text) => diagnostics.write('browser-stderr.log', text), redactionContext);
    const sample = () => {
      try {
        diagnostics.record('process-resources.jsonl', {
          type: 'process-resources', sampledAt: new Date().toISOString(), ...sampleProcesses(child.pid),
        });
      } catch (error) { diagnostics.fail('resource-sample-failed', error); }
    };
    const forwards = new Map();
    let killTimer;
    let closed = false;
    // With `processGroup` the child leads its own group (spawned detached): signals and the final sweep reach the servers and
    // browsers it started too, so an interrupted run cannot leave a web server holding the port for the next run.
    // pid <= 1 is never signalled as a group: -1 would address every process.
    const groupId = () => (processGroup && Number.isSafeInteger(child.pid) && child.pid > 1 ? -child.pid : undefined);
    const signalChild = (signal) => {
      const group = groupId();
      if (group !== undefined) {
        try { process.kill(group, signal); return; } catch (error) { if (error?.code !== 'ESRCH') throw error; }
      }
      child.kill(signal);
    };
    let swept = false;
    const sweepGroup = () => {
      const group = groupId();
      if (group === undefined || swept) return;
      swept = true;
      try { process.kill(group, 'SIGKILL'); } catch (error) { if (error?.code !== 'ESRCH') diagnostics.fail('child-signal-failed', error); }
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const forward = () => {
        interrupted = true;
        // `gracefulSignal` (SIGINT for Playwright) asks for the child's own teardown, which stops the web server it started;
        // a plain SIGTERM would end Playwright without that teardown and orphan the server on the port.
        try { signalChild(gracefulSignal ?? signal); } catch (error) { diagnostics.fail('child-signal-failed', error); }
        if (!closed && killTimer === undefined) {
          killTimer = setTimeout(() => {
            if (closed) return;
            try { signalChild('SIGKILL'); } catch (error) { diagnostics.fail('child-signal-failed', error); }
          }, killGraceMs);
          killTimer.unref?.();
        }
      };
      forwards.set(signal, forward);
      signals.on(signal, forward);
    }
    child.stdout.on('data', (chunk) => {
      try { stdout.write(chunk); } catch (error) { diagnostics.fail('runner-stdout-failed', error); }
    });
    child.stderr.on('data', (chunk) => capture.write(chunk));
    child.stderr.on('error', (error) => diagnostics.fail('browser-stderr-read-failed', error));
    child.on('error', (error) => diagnostics.fail('child-launch-failed', error));
    // Sweep on exit, not only on close: a survivor that inherited the output pipes would otherwise keep 'close' from firing.
    child.once('exit', sweepGroup);
    const sampleTimer = setInterval(sample, 2_000);
    sample();
    child.once('close', (code, signal) => {
      closed = true;
      sweepGroup();
      clearInterval(sampleTimer);
      clearTimeout(killTimer);
      for (const [name, forward] of forwards) signals.removeListener(name, forward);
      sample();
      capture.end();
      diagnostics.close();
      const clean = code === 0 && !signal && !interrupted && !diagnostics.failed;
      // A child status is 1-255; a spawn failure reports a negative errno, which must not become the process status.
      done(clean ? 0 : Number.isInteger(code) && code > 0 && code <= 255 ? code : 1);
    });
  });
}
