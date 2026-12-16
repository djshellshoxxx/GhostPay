// Runs one command in a throwaway home, temp and working directory with a minimal environment, optionally inside a
// network namespace with no usable interface (`unshare -rn`) and under `strace -f`, then reports exit status, output,
// the parsed trace and exactly which files changed in the three directories. Everything is synthetic and local.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { diffSnapshots, snapshotTree } from './canary.mjs';
import { parseStrace } from './strace.mjs';

let cached;

/** What isolation this machine can really provide; callers record the method actually used. */
export async function capabilities() {
  cached ??= {
    netns: spawnSync('unshare', ['-rn', 'true'], { stdio: 'ignore' }).status === 0,
    strace: spawnSync('strace', ['-V'], { stdio: 'ignore' }).status === 0,
  };
  return cached;
}

export function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'w3-box-'));
  const dirs = { home: join(root, 'home'), tmp: join(root, 'tmp'), cwd: join(root, 'cwd') };
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  return { root, ...dirs, traceFile: join(root, 'strace.txt'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function baseEnvironment(box) {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: box.home,
    TMPDIR: box.tmp,
    LANG: 'C.UTF-8',
    XDG_CONFIG_HOME: join(box.home, '.config'),
    XDG_CACHE_HOME: join(box.home, '.cache'),
    XDG_DATA_HOME: join(box.home, '.local', 'share'),
  };
}

/**
 * @param {object} spec
 * @param {ReturnType<typeof makeSandbox>} spec.sandbox
 * @param {string} spec.command absolute path or a name found on PATH
 * @param {string[]} [spec.args]
 * @param {string|Buffer} [spec.input] written to stdin, then stdin is closed
 * @param {Record<string,string>} [spec.env] added to the minimal environment
 * @param {boolean} [spec.netDeny] run inside `unshare -rn` when available (default true)
 * @param {string|false} [spec.strace] strace -e trace= class list, e.g. 'network,file,write'
 * @param {boolean} [spec.fdPaths] strace -y: name the file or socket behind every descriptor, so write payloads can be attributed to files
 * @param {number} [spec.killAfterMs] kill the whole process group after this long
 * @param {{pattern: RegExp, delayMs: number}} [spec.killOnOutput] kill the group `delayMs` after stdout first matches `pattern`
 * @param {boolean} [spec.trackPeakRss] sample VmHWM of the spawned process (use without strace: it would sample strace)
 * @param {NodeJS.Signals} [spec.killSignal]
 * @param {number} [spec.timeoutMs]
 */
export async function runSandboxed(spec) {
  const { sandbox: box, command, args = [], input, env = {}, netDeny = true, strace = false, fdPaths = false, killAfterMs, killOnOutput, killSignal = 'SIGKILL', timeoutMs = 180_000, trackPeakRss = false } = spec;
  const caps = await capabilities();
  const argv = [];
  const useNetns = netDeny && caps.netns;
  if (useNetns) argv.push('unshare', '-rn', '--');
  const useStrace = strace !== false && caps.strace;
  if (useStrace) argv.push('strace', '-f', ...(fdPaths ? ['-y'] : []), '-o', box.traceFile, '-e', `trace=${strace}`, '-s', '1048576');
  argv.push(command, ...args);
  const before = { home: snapshotTree(box.home), tmp: snapshotTree(box.tmp), cwd: snapshotTree(box.cwd) };
  const started = Date.now();
  const child = spawn(argv[0], argv.slice(1), { cwd: box.cwd, env: { ...baseEnvironment(box), ...env }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const killGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      /* already gone */
    }
  };
  const out = [];
  const err = [];
  let markerTimer;
  child.stdout.on('data', (c) => {
    out.push(c);
    if (killOnOutput !== undefined && markerTimer === undefined && killOnOutput.pattern.test(Buffer.concat(out).toString('utf8'))) {
      markerTimer = setTimeout(() => killGroup(killSignal), killOnOutput.delayMs);
    }
  });
  child.stderr.on('data', (c) => err.push(c));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  let timedOut = false;
  let peakRssKb;
  const sampler = trackPeakRss
    ? setInterval(() => {
      try {
        const m = /^VmHWM:\s+(\d+) kB/m.exec(readFileSync(`/proc/${child.pid}/status`, 'utf8'));
        if (m !== null) peakRssKb = Math.max(peakRssKb ?? 0, Number(m[1]));
      } catch {
        /* process has exited */
      }
    }, 20)
    : undefined;
  const killer = killAfterMs === undefined ? undefined : setTimeout(() => killGroup(killSignal), killAfterMs);
  const watchdog = setTimeout(() => {
    timedOut = true;
    killGroup('SIGKILL');
  }, timeoutMs);
  const [status, signal] = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, sig) => resolve([code, sig]));
  });
  clearTimeout(killer);
  clearInterval(sampler);
  clearTimeout(markerTimer);
  clearTimeout(watchdog);
  killGroup('SIGKILL');
  let traceText;
  try {
    traceText = useStrace ? readFileSync(box.traceFile, 'latin1') : undefined;
  } catch {
    traceText = undefined;
  }
  return {
    status,
    signal,
    timedOut,
    stdout: Buffer.concat(out),
    stderr: Buffer.concat(err),
    elapsedMs: Date.now() - started,
    peakRssKb,
    traceText,
    trace: traceText === undefined ? undefined : parseStrace(traceText),
    method: { netns: useNetns, strace: useStrace, argv: argv.slice(0, argv.length - args.length - 1) },
    changes: {
      home: diffSnapshots(before.home, snapshotTree(box.home)),
      tmp: diffSnapshots(before.tmp, snapshotTree(box.tmp)),
      cwd: diffSnapshots(before.cwd, snapshotTree(box.cwd)),
    },
  };
}

export const repoRoot = join(dirname(new URL(import.meta.url).pathname), '..', '..', '..', '..');

/**
 * Kills processes (started by this harness) whose command line names the sandbox directory. A browser can leave
 * helpers outside the process group; this finds them by the unique path instead of by name. Returns the pids stopped.
 */
export function reapStragglers(box) {
  const stopped = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, 'latin1');
      if (cmdline.includes(box.root)) {
        process.kill(Number(entry), 'SIGKILL');
        stopped.push(Number(entry));
      }
    } catch {
      /* exited or not ours */
    }
  }
  return stopped;
}
