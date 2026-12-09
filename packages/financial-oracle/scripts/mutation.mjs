#!/usr/bin/env node
// Milestone F mutation runner. Applies ONE temporary financial defect at a time to production source, rebuilds the
// affected workspace (or forge artifacts), runs the oracle tests that should catch it, then restores the original
// bytes and rebuilds again. Mutated files must never be committed.
//
// Restore guarantees, and their limit:
// - Before a file is mutated, a restore journal (repo-relative path, original bytes as base64, sha256 of the original,
//   mutant id, runner pid) is written and fsynced to <repo>/node_modules/.cache/gp-fin-mutation/journal.json, which is
//   gitignored. The journal is deleted only after the original bytes are back, the target is rebuilt and
//   `git diff --quiet HEAD -- <file>` passes.
// - Normal completion, a thrown error, SIGINT, SIGTERM, SIGHUP, an uncaught exception or an unhandled rejection: the
//   runner kills the running child's process group (children run detached, in their own group), restores the bytes,
//   rebuilds, deletes the journal and exits non-zero.
// - SIGKILL, an OOM kill or a power loss cannot be handled. The production file and its dist/out can then stay
//   mutated, and an orphaned build or vitest from the killed run may still be running. The journal survives: the NEXT
//   start of this script, in any mode (--list included), restores the bytes, rebuilds, verifies against HEAD, deletes
//   the journal and prints what it recovered before doing anything else. Until then `git status` shows the file.
//
// Evidence rules:
// - The whole repository must be clean (`git status --porcelain` empty) at start, so results can be attributed to the
//   recorded HEAD; HEAD and the status are recorded. The status must still match after the baseline and after every
//   restore, and HEAD must not move during the run.
// - Baseline: every build the selected mutants touch is rebuilt from clean source, then each distinct test set runs
//   once with the vitest JSON reporter. No mutant is applied unless every set passes.
// - DETECTED: vitest exits 1 and its JSON report shows >= 1 failed test that passed in the baseline (per-test timeouts
//   and anvil/REQUIRE_ANVIL availability failures do not count). SURVIVED: vitest exits 0. ERROR: anything else
//   (killed by a signal, spawn error, wall-clock timeout, availability failure, another exit code, no report, or exit 1
//   with no qualifying failure). NOT RUN: the find text does not occur exactly once, or the mutant does not build.
//
//   node packages/financial-oracle/scripts/mutation.mjs                full run, writes docs/handoffs/GP-FINANCIAL-ORACLE/mutation-results.json
//   node packages/financial-oracle/scripts/mutation.mjs --only M01,S02 --out <dir>    partial run; --out is required and must not be the default
//   node packages/financial-oracle/scripts/mutation.mjs --list [--only ...]           print the mutants; changes nothing
//   node packages/financial-oracle/scripts/mutation.mjs --baseline-only [--only ...] [--out <dir>] [--allow-dirty]
//       rebuild from clean source and run the baseline only; mutates no source. --allow-dirty (only here) records a
//       dirty tree instead of refusing; such a baseline is diagnostic and not attributable to HEAD.
// Exit codes: 0 done; 1 internal error; 2 usage or precondition; 3 done with ERROR mutants; 4 baseline failed;
// 5 the working tree or HEAD changed during the run; 129/130/143 stopped by SIGHUP/SIGINT/SIGTERM.
// Requires: built libs, forge on PATH for Solidity mutants, anvil (ANVIL_BIN or PATH) for the anvil differentials.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const pkg = join(root, 'packages/financial-oracle');
const CACHE = join(root, 'node_modules/.cache/gp-fin-mutation');
const JOURNAL = join(CACHE, 'journal.json');
const LOCK = join(CACHE, 'lock');
const REPORTS = join(CACHE, 'reports');
const DEFAULT_OUT = join(root, 'docs/handoffs/GP-FINANCIAL-ORACLE');
const RESULTS_FILE = 'mutation-results.json';
const BASELINE_FILE = 'mutation-baseline.json';
const BUILD_TIMEOUT_MS = 20 * 60_000;
const BASELINE_TIMEOUT_MS = 60 * 60_000;
const MIN_MUTANT_TIMEOUT_MS = 15 * 60_000;
const KILL_GRACE_MS = 10_000;
const EXIT = { OK: 0, INTERNAL: 1, USAGE: 2, MUTANT_ERRORS: 3, BASELINE: 4, TREE_CHANGED: 5 };
const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const USAGE = 'usage: node packages/financial-oracle/scripts/mutation.mjs [--list] [--baseline-only [--allow-dirty]] [--only <id,...>] [--out <dir>]';
const CLASSIFICATION =
  'DETECTED: vitest exit 1 with >= 1 failed test that passed in the clean baseline (per-test timeouts and anvil availability failures excluded); SURVIVED: exit 0; ERROR: signal, spawn error, wall-clock timeout, availability failure, other exit code, missing report, or exit 1 without a qualifying failure; NOT RUN: find text not unique or mutant does not build';

const TS = (ws) => ({ key: `npm:${ws}`, cmd: 'npm', args: ['run', 'build', '-w', ws] });
const FORGE = { key: 'forge:contracts', cmd: 'forge', args: ['build'], cwd: join(root, 'packages/contracts') };
const DIFF_TS = ['src/differential/fees.differential.test.ts', 'src/fuzz/fees.fuzz.test.ts'];
const ANVIL = ['src/differential/router.anvil.test.ts', 'src/differential/sweep.anvil.test.ts', 'src/differential/policyRouter.anvil.test.ts'];
const CROSS = ['src/differential/crossfeature.test.ts', 'src/fuzz/crossfeature.fuzz.test.ts'];

/** Each mutant: exact single-occurrence replacement in one production file. */
const MUTANTS = [
  { id: 'M01', what: 'router fee rounds up instead of down (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'return (gross * FEE_SCHEDULE.ROUTER_FEE_BPS) / FEE_SCHEDULE.BPS;', replace: 'return (gross * FEE_SCHEDULE.ROUTER_FEE_BPS + FEE_SCHEDULE.BPS - 1n) / FEE_SCHEDULE.BPS;', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M02', what: 'off-by-one fee for non-dust gross (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'return (gross * FEE_SCHEDULE.ROUTER_FEE_BPS) / FEE_SCHEDULE.BPS;', replace: 'return (gross * FEE_SCHEDULE.ROUTER_FEE_BPS) / FEE_SCHEDULE.BPS + (gross >= 400n ? 1n : 0n);', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M03', what: 'recipient credited one unit too much (TS net)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'return gross - routerFee(gross);', replace: 'return gross - routerFee(gross) + (gross > 1000n ? 1n : 0n);', build: TS('@ghostpay/chain-adapters'), tests: [...DIFF_TS, ...CROSS] },
  { id: 'M04', what: 'missing 300 bps sponsor cap (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'const capped = want > cap;', replace: 'const capped = false && want > cap;', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M05', what: 'gross-for-net truncates (no upward adjustment) (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: '  while (g - (g * FEE_SCHEDULE.ROUTER_FEE_BPS) / FEE_SCHEDULE.BPS < net) g += 1n;\n', replace: '  g -= g > 2n && g % 7n === 0n ? 1n : 0n;\n', build: TS('@ghostpay/chain-adapters'), tests: [...DIFF_TS, ...CROSS] },
  { id: 'M06', what: 'wrong maximum gross bound (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'export const MAX_ROUTER_GROSS: bigint = MAX_UINT256 / FEE_SCHEDULE.ROUTER_FEE_BPS;', replace: 'export const MAX_ROUTER_GROSS: bigint = MAX_UINT256 / 24n;', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M07', what: 'gas buffer rounds down (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'const out = (base * (FEE_SCHEDULE.BPS + input.safetyBps) + FEE_SCHEDULE.BPS - 1n) / FEE_SCHEDULE.BPS;', replace: 'const out = (base * (FEE_SCHEDULE.BPS + input.safetyBps)) / FEE_SCHEDULE.BPS;', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M08', what: 'decimal scaling off by one digit (web parseUnits)', file: 'apps/web/src/lib/format.ts',
    find: "return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');", replace: "return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0').slice(0, Math.max(0, decimals - 1)) || '0');", build: null, tests: ['src/differential/decimal.differential.test.ts', 'src/fuzz/decimal.fuzz.test.ts'] },
  { id: 'M09', what: 'duplicate settlement credit: router duplicates kept (TS)', file: 'packages/chain-adapters/src/payments.ts',
    find: '      if (routerLogs.has(log)) continue;\n', replace: '', build: TS('@ghostpay/chain-adapters'), tests: ['src/fuzz/ledger.fuzz.test.ts'] },
  { id: 'M10', what: 'authorization binding ignores calldata fields (TS preview check)', file: 'packages/chain-adapters/src/router.ts',
    find: '    if (!sameValue(p[k], a[k])) return fail(\'PREVIEW_MISMATCH\', `field ${k}`);\n', replace: '', build: TS('@ghostpay/chain-adapters'), tests: CROSS },
  { id: 'M11', what: 'partial payment accepted as a match (reconciliation)', file: 'packages/ux-vault/src/reconciliation-portable.ts',
    find: '    invoice.expectedNetMinorUnits === record.amountMinorUnits &&', replace: '    BigInt(invoice.expectedNetMinorUnits) >= BigInt(record.amountMinorUnits) &&', build: TS('@ghostpay/ux-vault'), tests: CROSS },
  { id: 'S01', what: 'contract fee rounds up (Solidity)', file: 'packages/contracts/src/GhostPayRouter.sol',
    find: '        fee = gross * FEE_BPS / BPS;', replace: '        fee = (gross * FEE_BPS + BPS - 1) / BPS;', build: FORGE, tests: ANVIL },
  { id: 'S02', what: 'contract FEE_BPS 26 (Solidity)', file: 'packages/contracts/src/GhostPayRouter.sol',
    find: '    uint256 public constant FEE_BPS = 25;', replace: '    uint256 public constant FEE_BPS = 26;', build: FORGE, tests: ANVIL },
  { id: 'S03', what: 'sweep relayer accepts fee == amount (Solidity)', file: 'packages/contracts/src/GhostPaySweepRelayer.sol',
    find: '        if (s.amount <= s.fee) revert InvalidAmount();', replace: '        if (s.amount < s.fee) revert InvalidAmount();', build: FORGE, tests: ['src/differential/sweep.anvil.test.ts'] },
  { id: 'S04', what: 'policy router fee rounds up (Solidity)', file: 'packages/contracts/src/GhostPayPolicyRouter.sol',
    find: '        fee = gross * FEE_BPS / BPS;', replace: '        fee = (gross * FEE_BPS + BPS - 1) / BPS;', build: FORGE, tests: ['src/differential/policyRouter.anvil.test.ts'] },
  { id: 'M12', what: 'receipt binding accepts an overpaid seller amount (web)', file: 'apps/web/src/lib/receipts.ts',
    find: '  if (match.metadata.netAmount !== expected) throw', replace: '  if (match.metadata.netAmount < expected) throw', build: null, tests: CROSS },
  // Added after the final doc-consistency review: one mutant per oracle rule that had none (R-6, R-7, R-8, S-2, S-4, D-2,
  // D-3). L-4 (conservation across a sequence) has no production implementation to mutate: it is oracle self-consistency.
  { id: 'S05', what: 'router slippage guard off by one: net = minNet - 1 accepted (Solidity, R-6)', file: 'packages/contracts/src/GhostPayRouter.sol',
    find: '        if (net < minNet) revert SlippageExceeded();', replace: '        if (net + 1 < minNet) revert SlippageExceeded();', build: FORGE, tests: ['src/differential/router.anvil.test.ts'] },
  { id: 'S06', what: 'ERC-20 FeeCollected reports fee + 1 (Solidity, R-7 event)', file: 'packages/contracts/src/GhostPayRouter.sol',
    find: '            emit FeeCollected(address(token), fee);', replace: '            emit FeeCollected(address(token), fee + 1);', build: FORGE, tests: ['src/differential/router.anvil.test.ts'] },
  { id: 'S07', what: 'native payment keeps 1 wei in the router for net > 1000 (Solidity, R-7 value movement)', file: 'packages/contracts/src/GhostPayRouter.sol',
    find: '        _sendNative(stealth, net);', replace: '        _sendNative(stealth, net > 1000 ? net - 1 : net);', build: FORGE, tests: ['src/differential/router.anvil.test.ts'] },
  { id: 'S08', what: 'gas buffer charged a 1/400 fee kept by the router (Solidity, R-8)', file: 'packages/contracts/src/GhostPayRouter.sol',
    find: '        _sendNative(stealth, msg.value);', replace: '        _sendNative(stealth, msg.value - msg.value / 400);', build: FORGE, tests: ['src/differential/router.anvil.test.ts'] },
  // S09 subtracts from the amount (>= 1 after _authorize) instead of adding to the permit value, so a max-value permit
  // cannot overflow: detection must come from the value = amount - 1 case, not from a Panic.
  { id: 'S09', what: 'sweep permit value one below the amount accepted (Solidity, S-2)', file: 'packages/contracts/src/GhostPaySweepRelayer.sol',
    find: '        if (permit.value < s.amount) revert PermitValueTooLow();', replace: '        if (permit.value < s.amount - 1) revert PermitValueTooLow();', build: FORGE, tests: ['src/differential/sweep.anvil.test.ts'] },
  { id: 'M13', what: 'sponsor quote acceptance cap rounds up (TS, S-4)', file: 'packages/chain-adapters/src/fees.ts',
    find: '  if (quotedFee > (amount * FEE_SCHEDULE.SPONSOR_CAP_BPS) / FEE_SCHEDULE.BPS)', replace: '  if (quotedFee > (amount * FEE_SCHEDULE.SPONSOR_CAP_BPS + FEE_SCHEDULE.BPS - 1n) / FEE_SCHEDULE.BPS)', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M14', what: 'web formatUnits drops the last fractional digit above 6 decimals (D-2)', file: 'apps/web/src/lib/format.ts',
    find: ".toString().padStart(decimals, '0').replace(/0+$/, '');", replace: ".toString().padStart(decimals, '0').slice(0, decimals > 6 ? decimals - 1 : decimals).replace(/0+$/, '');", build: null, tests: ['src/differential/decimal.differential.test.ts', 'src/fuzz/decimal.fuzz.test.ts'] },
  { id: 'M15', what: 'invoice tokenAmount above 2^256-1 accepted (invoice-schema, D-3)', file: 'packages/invoice-schema/src/schema.ts',
    find: "    if (BigInt(amt) > MAX_UINT256) fail('amountPolicy.tokenAmount');\n", replace: '', build: TS('@ghostpay/invoice-schema'), tests: ['src/differential/invoiceAmount.differential.test.ts'] },
];

const MUTANT_BY_ID = new Map();
/** The build that refreshes everything compiled from a file; recovery uses it, so it must not depend on the mutant. */
const BUILD_BY_FILE = new Map();
for (const m of MUTANTS) {
  if (MUTANT_BY_ID.has(m.id)) throw new Error(`duplicate mutant id ${m.id}`);
  MUTANT_BY_ID.set(m.id, m);
  const prev = BUILD_BY_FILE.get(m.file);
  if (prev !== undefined && (prev?.key ?? null) !== (m.build?.key ?? null)) throw new Error(`mutants of ${m.file} disagree on its build`);
  BUILD_BY_FILE.set(m.file, m.build);
}

// ---------------------------------------------------------------------------------------------------------------
// Output. A closed terminal (SIGHUP) must not turn writes into uncaught EPIPE/EIO errors during a restore.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
const log = (msg) => { process.stdout.write(`${msg}\n`); };
const warn = (msg) => { process.stderr.write(`[mutation] ${msg}\n`); };
function fail(code, msg) {
  warn(msg);
  process.exit(code);
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
// eslint-disable-next-line no-control-regex
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
const firstLine = (s) => (stripAnsi(String(s)).split('\n').find((l) => l.trim() !== '') ?? '').trim().slice(0, 300);
const describeBuild = (b) => `${b.cmd} ${b.args.join(' ')}${b.cwd === undefined ? '' : ` (in ${relative(root, b.cwd)})`}`;

function tail(output, n = 6) {
  const lines = stripAnsi(output).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '');
  const hits = lines.filter((l) => /Tests |Test Files|FAIL|×|Error|error/.test(l));
  return (hits.length > 0 ? hits : lines).slice(-n).join(' | ').slice(0, 2000);
}

function outcome(r) {
  if (r.error !== null) return `spawn error: ${r.error}`;
  if (r.timedOut) return `wall-clock timeout after ${r.timeoutMs} ms`;
  if (r.status === null) return `killed by ${r.signal}`;
  return `exit ${r.status}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Arguments. Parsing has no side effects; errors are reported after a stale journal has been recovered.
function canonicalDir(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function parseArgs(argv) {
  const o = { list: false, baselineOnly: false, allowDirty: false, only: null, out: null, errors: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list') o.list = true;
    else if (a === '--baseline-only') o.baselineOnly = true;
    else if (a === '--allow-dirty') o.allowDirty = true;
    else if (a === '--only' || a === '--out') {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('--')) {
        o.errors.push(`${a} needs a value`);
        continue;
      }
      i += 1;
      if (a === '--only') {
        if (o.only !== null) o.errors.push('--only given twice');
        o.only = [...new Set(v.split(',').map((s) => s.trim()).filter((s) => s !== ''))];
      } else {
        if (o.out !== null) o.errors.push('--out given twice');
        o.out = resolve(v);
      }
    } else o.errors.push(`unknown argument: ${a}`);
  }
  if (o.list && o.baselineOnly) o.errors.push('--list and --baseline-only cannot be combined');
  if (o.list && o.out !== null) o.errors.push('--list writes nothing; drop --out');
  if (o.allowDirty && !o.baselineOnly) o.errors.push('--allow-dirty is only accepted with --baseline-only, which mutates nothing');
  if (o.only !== null) {
    const unknown = o.only.filter((id) => !MUTANT_BY_ID.has(id));
    if (o.only.length === 0) o.errors.push('--only names no mutant');
    if (unknown.length > 0) o.errors.push(`--only: unknown mutant id(s) ${unknown.join(',')}; known ids: ${[...MUTANT_BY_ID.keys()].join(',')}`);
    if (!o.list && !o.baselineOnly) {
      if (o.out === null) o.errors.push(`a partial run (--only) needs --out <dir>; it never writes the default ${relative(root, join(DEFAULT_OUT, RESULTS_FILE))}`);
      else if (canonicalDir(o.out) === canonicalDir(DEFAULT_OUT)) o.errors.push(`a partial run (--only) must not overwrite ${relative(root, join(DEFAULT_OUT, RESULTS_FILE))}; choose another --out`);
    }
  }
  return o;
}

// ---------------------------------------------------------------------------------------------------------------
// Git.
function git(args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error !== undefined) throw new Error(`git ${args.join(' ')}: ${r.error.message}`);
  return r;
}

function gitHead() {
  const r = git(['rev-parse', 'HEAD']);
  if (r.status !== 0) throw new Error(`git rev-parse HEAD failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

function gitStatus() {
  const r = git(['status', '--porcelain=v1', '--untracked-files=all']);
  if (r.status !== 0) throw new Error(`git status failed: ${r.stderr.trim()}`);
  return r.stdout.split('\n').filter((l) => l !== '');
}

/** Tracked and byte-identical to HEAD, staged changes included. */
function cleanVsHead(file) {
  return git(['ls-files', '--error-unmatch', '--', file]).status === 0 && git(['diff', '--quiet', 'HEAD', '--', file]).status === 0;
}

const sameStatus = (a, b) => a.length === b.length && a.every((l, i) => l === b[i]);

// ---------------------------------------------------------------------------------------------------------------
// Runner lock (one runner at a time) and restore journal.
let lockHeld = false;

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Takes the runner lock. Returns null when taken, or the pid of a live runner that holds it. */
function acquireLock() {
  if (lockHeld) return null;
  mkdirSync(CACHE, { recursive: true });
  const tmp = `${LOCK}.${process.pid}.tmp`;
  writeFileSync(tmp, String(process.pid));
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        linkSync(tmp, LOCK);
        lockHeld = true;
        return null;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let owner = Number.NaN;
        try {
          owner = Number.parseInt(readFileSync(LOCK, 'utf8'), 10);
        } catch {
          // removed between link and read: retry
        }
        if (alive(owner)) return owner;
        rmSync(LOCK, { force: true });
      }
    }
    throw new Error(`could not take the runner lock ${LOCK}`);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function releaseLock() {
  if (!lockHeld) return;
  lockHeld = false;
  try {
    if (readFileSync(LOCK, 'utf8') === String(process.pid)) rmSync(LOCK, { force: true });
  } catch {
    // already gone
  }
}

function writeJournal(entry) {
  mkdirSync(CACHE, { recursive: true });
  const tmp = `${JOURNAL}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, JSON.stringify(entry));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, JOURNAL);
}

function readJournal() {
  if (!existsSync(JOURNAL)) return null;
  let j;
  try {
    j = JSON.parse(readFileSync(JOURNAL, 'utf8'));
  } catch (e) {
    throw new Error(`restore journal ${JOURNAL} is unreadable (${e.message}); restore the mutated file with git, rebuild it, then delete the journal`);
  }
  const ok =
    j !== null && typeof j === 'object' && j.version === 1 && typeof j.file === 'string' && BUILD_BY_FILE.has(j.file) &&
    typeof j.originalBase64 === 'string' && typeof j.originalSha256 === 'string' && /^[0-9a-f]{64}$/.test(j.originalSha256);
  if (!ok) {
    const shown = JSON.stringify(j, (k, v) => (k === 'originalBase64' ? `<${String(v).length} chars>` : v)).slice(0, 400);
    throw new Error(`restore journal ${JOURNAL} is malformed or names a file this runner never mutates (${shown}); restore with git and rebuild by hand, then delete it`);
  }
  return j;
}

// ---------------------------------------------------------------------------------------------------------------
// Child processes: async, detached into their own process group so a stop can kill the whole tree (npx, vitest
// workers, anvil) and so the signal handlers below can run while a child is active.
let currentRun = null;
let aborting = false;
const PARKED = new Promise(() => {});

function killGroup(child, sig) {
  try {
    process.kill(-child.pid, sig);
  } catch {
    // group already gone
  }
}

function runChild(cmd, argv, { cwd = root, env = {}, timeoutMs = 0, label = cmd } = {}) {
  const t0 = Date.now();
  let output = '';
  const keep = (d) => {
    output += d;
    if (output.length > 1 << 20) output = output.slice(-(1 << 19));
  };
  let child;
  try {
    child = spawn(cmd, argv, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return Promise.resolve({ status: null, signal: null, error: String(e?.message ?? e), timedOut: false, timeoutMs, ms: 0, output: '' });
  }
  let timedOut = false;
  let spawnError = null;
  let hardKill = null;
  const timer = timeoutMs > 0 ? setTimeout(() => {
    timedOut = true;
    killGroup(child, 'SIGTERM');
    hardKill = setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS);
  }, timeoutMs) : null;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const done = new Promise((settle) => {
    let settled = false;
    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (hardKill !== null) clearTimeout(hardKill);
      if (currentRun?.child === child) currentRun = null;
      settle({ status, signal, error: spawnError, timedOut, timeoutMs, ms: Date.now() - t0, output });
    };
    child.on('error', (e) => {
      spawnError = String(e.message);
      if (child.pid === undefined) finish(null, null);
    });
    child.on('close', (status, signal) => finish(status, signal));
  });
  currentRun = { child, done, label };
  return done;
}

/** Awaits a child; once a stop has begun, never returns, so the main flow cannot race the restore. */
async function step(promise) {
  const r = await promise;
  if (aborting) await PARKED;
  return r;
}

/** Parks the main flow once a stop has begun (for example while the handler waits on a restore the flow started). */
async function checkpoint() {
  if (aborting) await PARKED;
}

async function stopCurrentChild() {
  const run = currentRun;
  if (run === null) return;
  killGroup(run.child, 'SIGTERM');
  const hard = setTimeout(() => killGroup(run.child, 'SIGKILL'), KILL_GRACE_MS);
  let cap;
  await Promise.race([run.done, new Promise((r) => { cap = setTimeout(r, 3 * KILL_GRACE_MS); })]);
  clearTimeout(hard);
  clearTimeout(cap);
  killGroup(run.child, 'SIGKILL');
}

// ---------------------------------------------------------------------------------------------------------------
// Restore. `active` is set from the moment a journal exists until the file is verified against HEAD.
let active = null;

async function restoreEntry(state) {
  const { entry } = state;
  const path = join(root, entry.file);
  const bytes = Buffer.from(entry.originalBase64, 'base64');
  if (sha256(bytes) !== entry.originalSha256) {
    throw Object.assign(new Error(`journal bytes for ${entry.file} do not match their sha256; journal kept at ${JOURNAL}; restore ${entry.file} with git, rebuild it, then delete the journal`), { manual: true });
  }
  writeFileSync(path, bytes);
  if (sha256(readFileSync(path)) !== entry.originalSha256) throw new Error(`${entry.file} does not read back as the original bytes after the restore`);
  state.bytesRestored = true;
  const b = BUILD_BY_FILE.get(entry.file);
  if (b !== null) {
    const r = await runChild(b.cmd, b.args, { cwd: b.cwd ?? root, timeoutMs: BUILD_TIMEOUT_MS, label: `restore rebuild ${b.key}` });
    if (r.status !== 0) {
      throw new Error(`rebuild (${describeBuild(b)}) after restoring ${entry.file} failed (${outcome(r)}): the source is restored but its build output may still be mutated; journal kept, the next start rebuilds again. ${tail(r.output)}`);
    }
  }
  if (!cleanVsHead(entry.file)) {
    throw new Error(`${entry.file} holds the journal's original bytes but differs from HEAD (did HEAD move, or was a mutant committed?); journal kept at ${JOURNAL}`);
  }
  rmSync(JOURNAL, { force: true });
}

/** Idempotent: every caller (main flow, signal handler, recovery) shares one restore. */
function restoreActive() {
  if (active === null) return Promise.resolve();
  const state = active;
  if (state.restoring === null) {
    state.restoring = restoreEntry(state).then(() => {
      if (active === state) active = null;
    });
  }
  return state.restoring;
}

async function abort(code, why) {
  if (aborting) {
    warn(`${why} while already stopping; the restore continues (kill -9 forces an exit: the journal at ${JOURNAL} is then recovered on the next start)`);
    return;
  }
  aborting = true;
  warn(`${why}; stopping`);
  const state = active;
  const interrupted = currentRun?.label ?? null;
  try {
    if (state !== null && state.restoring !== null) await state.restoring;
    else {
      await stopCurrentChild();
      await restoreActive();
    }
    if (state !== null) {
      const rebuilt = BUILD_BY_FILE.get(state.entry.file) === null ? 'no build output to refresh' : 'rebuilt';
      warn(`restored ${state.entry.file} (${state.entry.mutant}): original bytes back, ${rebuilt}, git diff --quiet HEAD clean, journal deleted`);
    }
    else if (existsSync(JOURNAL)) warn(`a restore journal remains at ${JOURNAL} (see the error above): a production file may still be mutated`);
    else warn('no production file was mutated when the run stopped');
    if (state === null && interrupted?.startsWith('clean rebuild')) warn(`stopped during "${interrupted}" of clean source: rerun that build before trusting its output`);
  } catch (e) {
    warn(`RESTORE FAILED: ${e?.message ?? e}`);
    if (e?.manual !== true) warn(`the journal at ${JOURNAL} is kept; the next start of this script restores and rebuilds before doing anything else`);
  }
  process.exit(code === 0 ? EXIT.INTERNAL : code);
}

process.on('exit', () => {
  if (currentRun !== null) killGroup(currentRun.child, 'SIGKILL');
  if (active !== null && !active.bytesRestored) {
    // Last resort for a process.exit that bypassed the restore: put the original bytes back synchronously. The
    // journal stays, so the next start still rebuilds and verifies.
    try {
      const bytes = Buffer.from(active.entry.originalBase64, 'base64');
      if (sha256(bytes) === active.entry.originalSha256) {
        writeFileSync(join(root, active.entry.file), bytes);
        process.stderr.write(`[mutation] exiting mid-mutant: wrote the original bytes of ${active.entry.file} back; the journal stays for the next start to rebuild and verify\n`);
      }
    } catch {
      // the journal still covers it
    }
  }
  releaseLock();
});

async function recoverStaleJournal(listMode) {
  const owner = acquireLock();
  if (owner !== null) {
    if (listMode) {
      warn(`a mutation runner (pid ${owner}) is active and owns ${JOURNAL}; not touching it`);
      return;
    }
    fail(EXIT.USAGE, `another mutation runner (pid ${owner}) is active; run one at a time`);
  }
  const j = readJournal();
  if (j !== null) {
    log(`[mutation] stale restore journal: mutant ${j.mutant ?? '?'} left ${j.file} mutated (runner pid ${j.pid ?? '?'}, started ${j.startedAt ?? '?'}); recovering before anything else`);
    active = { entry: j, restoring: null, bytesRestored: false };
    await restoreActive();
    const b = BUILD_BY_FILE.get(j.file);
    log(`[mutation] recovered ${j.file}: original bytes restored (sha256 ${j.originalSha256}); ${b === null ? 'no build output to refresh' : `rebuilt with ${describeBuild(b)}`}; git diff --quiet HEAD -- ${j.file} is clean; journal deleted`);
  }
  if (listMode) releaseLock();
}

// ---------------------------------------------------------------------------------------------------------------
// Baseline and mutants.
const setKey = (tests) => tests.join('\n');

function distinctBuilds(selected) {
  const m = new Map();
  for (const x of selected) if (x.build !== null) m.set(x.build.key, x.build);
  return [...m.values()];
}

function distinctSets(selected) {
  const m = new Map();
  for (const x of selected) m.set(setKey(x.tests), x.tests);
  return [...m.values()];
}

function runVitest(tests, report, timeoutMs, label) {
  rmSync(report, { force: true });
  return runChild('npx', ['vitest', 'run', ...tests, '--coverage=false', '--reporter=json', `--outputFile=${report}`], { cwd: pkg, env: { REQUIRE_ANVIL: '1' }, timeoutMs, label });
}

function readReport(file) {
  let json;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (json === null || typeof json !== 'object' || !Array.isArray(json.testResults)) return null;
  const tests = [];
  const suiteErrors = [];
  for (const f of json.testResults) {
    const rel = relative(pkg, String(f.name));
    if (f.status === 'failed' && typeof f.message === 'string' && f.message !== '') suiteErrors.push(`${rel}: ${firstLine(f.message)}`);
    for (const a of f.assertionResults ?? []) {
      tests.push({ name: [rel, ...(a.ancestorTitles ?? []), a.title].join(' > '), status: a.status, messages: (a.failureMessages ?? []).map(String) });
    }
  }
  return { success: json.success === true, tests, suiteErrors };
}

async function runBaseline(selected) {
  const builds = [];
  for (const b of distinctBuilds(selected)) {
    log(`baseline: rebuilding ${describeBuild(b)} from clean source`);
    const r = await step(runChild(b.cmd, b.args, { cwd: b.cwd ?? root, timeoutMs: BUILD_TIMEOUT_MS, label: `clean rebuild ${b.key}` }));
    builds.push({ build: describeBuild(b), exit: r.status, ms: r.ms, ...(r.status === 0 ? {} : { problem: outcome(r), evidence: tail(r.output) }) });
    if (r.status !== 0) return { ok: false, reason: `clean rebuild failed: ${describeBuild(b)} (${outcome(r)})`, builds, sets: [] };
  }
  const sets = [];
  for (const [i, tests] of distinctSets(selected).entries()) {
    const report = join(REPORTS, `baseline-${i + 1}.json`);
    log(`baseline: set ${i + 1}: ${tests.join(' ')}`);
    const r = await step(runVitest(tests, report, BASELINE_TIMEOUT_MS, `baseline set ${i + 1}`));
    const rep = readReport(report);
    const passed = rep === null ? [] : rep.tests.filter((t) => t.status === 'passed').map((t) => t.name);
    const failed = rep === null ? [] : rep.tests.filter((t) => t.status === 'failed').map((t) => t.name);
    const notRun = rep === null ? [] : rep.tests.filter((t) => t.status !== 'passed' && t.status !== 'failed').map((t) => `${t.name} [${t.status}]`);
    const problems = [];
    if (r.status !== 0 || r.error !== null || r.timedOut) problems.push(`vitest ${outcome(r)}`);
    if (rep === null) problems.push('no readable JSON report');
    else {
      if (!rep.success) problems.push('report success=false');
      if (failed.length > 0) problems.push(`${failed.length} failed: ${failed.slice(0, 5).join(' | ')}`);
      if (rep.suiteErrors.length > 0) problems.push(`suite errors: ${rep.suiteErrors.slice(0, 5).join(' | ')}`);
      if (passed.length === 0) problems.push('no test passed');
    }
    sets.push({ tests, ms: r.ms, exit: r.status, signal: r.signal, passed: passed.length, failed: failed.length, notRun, problems, evidence: problems.length === 0 ? undefined : tail(r.output), passedTests: passed });
    log(`baseline: set ${i + 1}: ${problems.length === 0 ? `PASS, ${passed.length} tests passed, ${notRun.length} not run` : `FAIL: ${problems.join('; ')}`} (${r.ms} ms)`);
  }
  const bad = sets.filter((s) => s.problems.length > 0).length;
  return { ok: bad === 0, ...(bad === 0 ? {} : { reason: `${bad} of ${sets.length} baseline test sets did not pass` }), builds, sets };
}

const ENV_FAILURE = /REQUIRE_ANVIL|anvil not found|anvil did not start|missing artifacts in packages\/contracts\/out/;
const TEST_TIMEOUT = /timed out in \d+\s*ms/i;

function classify(r, rep, base) {
  const common = { exit: r.status, signal: r.signal, ms: r.ms, timeoutMs: r.timeoutMs };
  if (r.error !== null) return { status: 'ERROR', reason: `spawn error: ${r.error}`, ...common, evidence: tail(r.output) };
  if (r.timedOut) return { status: 'ERROR', reason: `wall-clock timeout after ${r.timeoutMs} ms`, ...common, evidence: tail(r.output) };
  if (r.status === null) return { status: 'ERROR', reason: `vitest killed by ${r.signal}`, ...common, evidence: tail(r.output) };
  if (r.status === 0) {
    const passedNow = new Set(rep === null ? [] : rep.tests.filter((t) => t.status === 'passed').map((t) => t.name));
    const missing = [...base.passed].filter((n) => !passedNow.has(n));
    return { status: 'SURVIVED', ...common, passed: passedNow.size, baselineTestsNotPassed: missing.length, ...(rep === null ? { note: 'exit 0 without a readable JSON report' } : {}) };
  }
  if (r.status !== 1) return { status: 'ERROR', reason: `vitest exit ${r.status} (only exit 1 can mean failed assertions)`, ...common, evidence: tail(r.output) };
  if (rep === null) return { status: 'ERROR', reason: 'vitest exit 1 without a readable JSON report', ...common, evidence: tail(r.output) };
  const failed = rep.tests.filter((t) => t.status === 'failed');
  const envFailed = failed.filter((t) => ENV_FAILURE.test(t.name) || t.messages.some((m) => ENV_FAILURE.test(m)));
  const envFailures = [...envFailed.map((t) => t.name), ...rep.suiteErrors.filter((e) => ENV_FAILURE.test(e))];
  const timeouts = failed.filter((t) => t.messages.some((m) => TEST_TIMEOUT.test(m)));
  const detecting = failed.filter((t) => !timeouts.includes(t) && !envFailed.includes(t) && base.passed.has(t.name));
  const rec = {
    ...common,
    failedCount: failed.length,
    failedTests: failed.slice(0, 5).map((t) => t.name),
    firstFailure: failed.length === 0 ? undefined : firstLine(failed[0].messages[0] ?? ''),
    detectingCount: detecting.length,
    detectingTests: detecting.slice(0, 5).map((t) => t.name),
    timedOutTests: timeouts.slice(0, 5).map((t) => t.name),
    suiteErrors: rep.suiteErrors.slice(0, 5),
  };
  if (envFailures.length > 0) return { status: 'ERROR', reason: `anvil/REQUIRE_ANVIL availability failure: ${envFailures.slice(0, 3).join(' | ')}`, ...rec };
  if (detecting.length === 0) return { status: 'ERROR', reason: 'vitest exit 1 but no failed assertion in a test that passed in the baseline', ...rec, evidence: tail(r.output) };
  return { status: 'DETECTED', ...rec };
}

async function runMutant(m, base) {
  await checkpoint();
  const path = join(root, m.file);
  if (!cleanVsHead(m.file)) throw new Error(`${m.file} differs from HEAD before ${m.id}; refusing to mutate`);
  const original = readFileSync(path);
  const text = original.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(original)) return { status: 'NOT RUN', reason: `${m.file} is not valid UTF-8` };
  const count = text.split(m.find).length - 1;
  if (count !== 1) return { status: 'NOT RUN', reason: `find text occurs ${count} times` };
  const mutated = text.replace(m.find, () => m.replace);
  const entry = { version: 1, mutant: m.id, file: m.file, pid: process.pid, startedAt: new Date().toISOString(), originalSha256: sha256(original), originalBase64: original.toString('base64') };
  writeJournal(entry);
  active = { entry, restoring: null, bytesRestored: false };
  let rec;
  try {
    writeFileSync(path, mutated);
    const b = m.build === null ? null : await step(runChild(m.build.cmd, m.build.args, { cwd: m.build.cwd ?? root, timeoutMs: BUILD_TIMEOUT_MS, label: `mutant build ${m.id}` }));
    if (b !== null && b.status !== 0) rec = { status: 'NOT RUN', reason: `mutant build failed (${outcome(b)}): ${tail(b.output)}` };
    else {
      const setBase = base.bySet.get(setKey(m.tests));
      const report = join(REPORTS, `${m.id}.json`);
      const timeoutMs = Math.max(MIN_MUTANT_TIMEOUT_MS, 10 * setBase.ms);
      const r = await step(runVitest(m.tests, report, timeoutMs, `mutant tests ${m.id}`));
      rec = classify(r, readReport(report), setBase);
    }
  } finally {
    await restoreActive();
  }
  await checkpoint();
  return rec;
}

function writeJson(file, doc) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(tmp, file);
}

function printList(selected) {
  for (const m of selected) {
    log(`${m.id}  ${m.what}`);
    log(`     file:  ${m.file}`);
    log(`     build: ${m.build === null ? '(none: the tests import the source)' : describeBuild(m.build)}`);
    log(`     tests: ${m.tests.join(', ')}`);
  }
  log(`${selected.length} mutant(s), ${distinctSets(selected).length} distinct test set(s), ${distinctBuilds(selected).length} distinct build(s); --list itself changes nothing`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  // A stale journal means production may still be mutated: recover before anything else, even before usage errors.
  if (existsSync(JOURNAL)) await recoverStaleJournal(opts.list);
  if (opts.errors.length > 0) fail(EXIT.USAGE, `${opts.errors.join('\n[mutation] ')}\n${USAGE}`);
  const selected = opts.only === null ? MUTANTS : MUTANTS.filter((m) => opts.only.includes(m.id));
  if (opts.list) {
    printList(selected);
    return EXIT.OK;
  }

  const owner = acquireLock();
  if (owner !== null) fail(EXIT.USAGE, `another mutation runner (pid ${owner}) is active; run one at a time`);
  if (existsSync(JOURNAL)) await recoverStaleJournal(false);
  const head = gitHead();
  const statusAtStart = gitStatus();
  const cleanTree = statusAtStart.length === 0;
  if (!cleanTree && !opts.allowDirty) {
    fail(EXIT.USAGE, `the repository must be clean (git status --porcelain empty) so results can be attributed to HEAD ${head}; found:\n${statusAtStart.join('\n')}`);
  }
  const dirtyTargets = [...new Set(selected.map((m) => m.file))].filter((f) => !cleanVsHead(f));
  if (dirtyTargets.length > 0) fail(EXIT.USAGE, `mutation target files differ from HEAD (staged changes included): ${dirtyTargets.join(', ')}`);
  mkdirSync(REPORTS, { recursive: true });
  const meta = {
    schema: 2,
    head,
    cleanTree,
    gitStatusAtStart: statusAtStart,
    ranAt: new Date().toISOString(),
    node: process.version,
    env: { ANVIL_BIN: process.env['ANVIL_BIN'] ?? null, FIN_ORACLE_SCALE: process.env['FIN_ORACLE_SCALE'] ?? null, REQUIRE_ANVIL: '1' },
    only: opts.only,
    classification: CLASSIFICATION,
  };

  const base = await runBaseline(selected);
  const statusAfterBaseline = gitStatus();
  const treeKept = sameStatus(statusAfterBaseline, statusAtStart);
  if (opts.baselineOnly) {
    const doc = { ...meta, mode: 'baseline-only', ok: base.ok, finishedAt: new Date().toISOString(), headAtEnd: gitHead(), gitStatusAtEnd: statusAfterBaseline, treeUnchanged: treeKept, baseline: base };
    if (opts.out !== null) {
      writeJson(join(opts.out, BASELINE_FILE), doc);
      log(`wrote ${join(opts.out, BASELINE_FILE)}`);
    }
    log(`baseline ${base.ok ? 'PASSED' : `FAILED (${base.reason})`}: ${base.sets.length} test set(s), ${base.builds.length} clean rebuild(s); no source was mutated`);
    if (!treeKept) warn(`git status changed during the baseline${cleanTree ? '' : ' (the tree was already dirty; another process may be editing it)'}:\n${statusAfterBaseline.join('\n')}`);
    if (!base.ok) return EXIT.BASELINE;
    return treeKept || !cleanTree ? EXIT.OK : EXIT.TREE_CHANGED;
  }
  if (!base.ok) {
    warn(`baseline failed (${base.reason}); no mutant was applied and no results file was written`);
    return EXIT.BASELINE;
  }
  if (!treeKept) fail(EXIT.TREE_CHANGED, `the working tree changed during the baseline; no mutant was applied:\n${statusAfterBaseline.join('\n')}`);
  base.bySet = new Map(base.sets.map((s) => [setKey(s.tests), { ms: s.ms, passed: new Set(s.passedTests) }]));

  const results = [];
  for (const m of selected) {
    const rec = await runMutant(m, base);
    results.push({ id: m.id, what: m.what, file: m.file, tests: m.tests, ...rec });
    log(`${m.id} ${rec.status} ${m.what}${rec.reason === undefined ? '' : ` (${rec.reason})`}`);
    const now = gitStatus();
    if (!sameStatus(now, statusAtStart)) throw new Error(`the working tree changed after ${m.id} was restored:\n${now.join('\n')}`);
  }
  await checkpoint();
  const headAtEnd = gitHead();
  const summary = { DETECTED: 0, SURVIVED: 0, ERROR: 0, 'NOT RUN': 0 };
  for (const r of results) summary[r.status] += 1;
  const { bySet: _bySet, ...baselineDoc } = base;
  const doc = { ...meta, mode: opts.only === null ? 'full' : 'partial', finishedAt: new Date().toISOString(), headAtEnd, baseline: baselineDoc, summary, results };
  const outFile = join(opts.out ?? DEFAULT_OUT, RESULTS_FILE);
  writeJson(outFile, doc);
  log(`wrote ${outFile}: ${JSON.stringify(summary)}`);
  if (headAtEnd !== head) {
    warn(`HEAD moved from ${head} to ${headAtEnd} during the run; the results are not attributable to one commit`);
    return EXIT.TREE_CHANGED;
  }
  return summary.ERROR > 0 ? EXIT.MUTANT_ERRORS : EXIT.OK;
}

for (const [sig, code] of Object.entries(SIGNAL_EXIT)) process.on(sig, () => { void abort(code, `received ${sig}`); });
process.on('uncaughtException', (e) => { void abort(EXIT.INTERNAL, `uncaught exception: ${e?.stack ?? e}`); });
process.on('unhandledRejection', (e) => { void abort(EXIT.INTERNAL, `unhandled rejection: ${e?.stack ?? e}`); });
main().then(
  (code) => {
    releaseLock();
    process.exit(code);
  },
  (e) => { void abort(EXIT.INTERNAL, `fatal: ${e?.message ?? e}`); },
);
