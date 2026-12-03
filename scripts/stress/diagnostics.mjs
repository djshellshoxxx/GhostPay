import { StringDecoder } from 'node:string_decoder';
import * as nativeFs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createLineRedactor, redactDiagnostics } from './redact.mjs';

const MAX_LINE_LENGTH = 10_000;
const OMITTED_LINE = '[diagnostic line omitted: exceeds capture limit]';
const REQUIRED_LOGS = ['browser-metadata.jsonl', 'browser-stderr.log', 'process-resources.jsonl'];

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

  function write(name, text) {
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
    emit(text);
  }

  return {
    get failed() { return failed; },
    write,
    record(name, value) { write(name, `STRESS ${JSON.stringify(value)}\n`); },
    fail,
    close,
  };
}

/** Redact complete lines so split secrets and UTF-8 sequences cannot escape the filter. */
export function createStderrCapture(emit) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let omitted = false;
  let ended = false;

  function flush(newline) {
    const safe = omitted ? OMITTED_LINE : redactDiagnostics(pending.replace(/\r$/, ''), MAX_LINE_LENGTH);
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
    const capture = createStderrCapture((text) => diagnostics.write('browser-stderr.log', text));
    const sample = () => {
      try {
        diagnostics.record('process-resources.jsonl', {
          type: 'process-resources', sampledAt: new Date().toISOString(), ...sampleProcesses(child.pid),
        });
      } catch (error) { diagnostics.fail('resource-sample-failed', error); }
    };
    const forwards = new Map();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const forward = () => {
        interrupted = true;
        try { child.kill(signal); } catch (error) { diagnostics.fail('child-signal-failed', error); }
      };
      forwards.set(signal, forward);
      signals.on(signal, forward);
    }
    // Playwright failure text can echo filled secrets; only redacted complete lines reach the console.
    const stdoutRedactor = createLineRedactor((text) => {
      try { stdout.write(text); } catch (error) { diagnostics.fail('runner-stdout-failed', error); }
    });
    child.stdout.on('data', (chunk) => stdoutRedactor.write(chunk));
    child.stderr.on('data', (chunk) => capture.write(chunk));
    child.stderr.on('error', (error) => diagnostics.fail('browser-stderr-read-failed', error));
    child.on('error', (error) => diagnostics.fail('child-launch-failed', error));
    const sampleTimer = setInterval(sample, 2_000);
    sample();
    child.once('close', (code, signal) => {
      clearInterval(sampleTimer);
      for (const [name, forward] of forwards) signals.removeListener(name, forward);
      sample();
      stdoutRedactor.end();
      capture.end();
      diagnostics.close();
      done(typeof code === 'number' && code !== 0 ? code :
        code === 0 && !signal && !interrupted && !diagnostics.failed ? 0 : 1);
    });
  });
}
