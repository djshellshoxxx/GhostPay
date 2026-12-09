#!/usr/bin/env node
// P13-21 property/fuzz qualification at scale, with a no-double-counting ledger.
//
// Runs the qualification property files with P13_QUAL_RUNS (default 100000) and P13_QUAL_LEDGER set, reads the ledger,
// keeps ONE row per property name (max numRuns, never a sum of repeats), and decides the verdict BEFORE anything is
// written: every critical property >= MIN_PER_PROPERTY executed cases, the de-duplicated aggregate >= MIN_AGGREGATE, no
// failed property, no vitest failure, no property name in two files. Only a passing verdict writes the evidence files
// (unless --no-write); a failing one writes nothing to the evidence directory and exits 1.
//
// Usage: node scripts/p13-qual-fuzz.mjs [--runs N] [--min-per-property N] [--min-aggregate N] [--date YYYYMMDD]
//        [--log-dir DIR] [--sequential] [--no-write]
// Argument errors (unknown flag, missing value, non-integer, zero, negative, NaN, Infinity, exponent, positional
// argument, invalid P13_QUAL_RUNS) exit 2 before any vitest run, log directory or evidence file exists.
// Local, synthetic fixtures only; no network access is made by the tests or by this script.
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(here, '..');
const repoRoot = resolve(pkgDir, '..', '..');

const USAGE =
  'usage: node scripts/p13-qual-fuzz.mjs [--runs N] [--min-per-property N] [--min-aggregate N] [--date YYYYMMDD] [--log-dir DIR] [--sequential] [--no-write]';
const VALUE_FLAGS = new Set(['runs', 'min-per-property', 'min-aggregate', 'date', 'log-dir']);
const BOOLEAN_FLAGS = new Set(['sequential', 'no-write']);

/** Exit before any vitest run, log directory or evidence file exists. One line, fixed text (no echo of the bad value). */
function usageError(message) {
  console.error(`${message}. ${USAGE}`);
  process.exit(2);
}

/** Strictly parse argv: known flags only, a value for every value flag, each flag at most once, no positional arguments. */
function parseFlags(argv) {
  const values = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) usageError('unexpected positional argument');
    const name = t.slice(2);
    if (values.has(name) || flags.has(name)) usageError('flag given twice');
    if (BOOLEAN_FLAGS.has(name)) flags.add(name);
    else if (VALUE_FLAGS.has(name)) {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('--')) usageError(`missing value for --${name}`);
      values.set(name, v);
      i++;
    } else usageError('unknown flag');
  }
  return { values, flags };
}

/** A positive safe integer written as plain decimal digits: NaN, Infinity, 0, negatives, fractions and exponents fail. */
function positiveInt(label, text) {
  if (typeof text !== 'string' || !/^[1-9][0-9]*$/.test(text)) usageError(`${label} must be a positive integer`);
  const n = Number(text);
  if (!Number.isSafeInteger(n)) usageError(`${label} must be a positive integer`);
  return n;
}

const { values: cliValues, flags: cliFlags } = parseFlags(process.argv.slice(2));
const opt = (name, fallback) => cliValues.get(name) ?? fallback;
const flag = (name) => cliFlags.has(name);

const RUNS = positiveInt('--runs (or P13_QUAL_RUNS)', opt('runs', process.env.P13_QUAL_RUNS ?? '100000'));
const MIN_PER_PROPERTY = positiveInt('--min-per-property', opt('min-per-property', '100000'));
const MIN_AGGREGATE = positiveInt('--min-aggregate', opt('min-aggregate', '1000000'));
const DATE = opt('date', '20261209');
if (!/^[0-9]{8}$/.test(DATE)) usageError('--date must be YYYYMMDD');
const LOG_DIR = resolve(opt('log-dir', join(tmpdir(), `p13-qual-${DATE}`)));
const EVIDENCE_DIR = join(repoRoot, 'docs', 'future', 'modules', 'P13-confidential-amounts', 'evidence');

/**
 * Vitest invocations that hold the qualification properties (paths relative to the package). A `grep` runs one describe
 * of a file in its own process so the slow store properties run in parallel; a property still has exactly one name.
 */
const JOBS = [
  { file: 'src/qual.ct1.test.ts' },
  { file: 'src/qual.sdk-pins.test.ts' },
  { file: 'src/future/p13/qual.terms-modes.test.ts' },
  { file: 'src/future/p13/qual.claims.test.ts', grep: 'one transaction hash settles' },
  { file: 'src/future/p13/qual.claims.test.ts', grep: 'claim salt removed' },
];

/** Critical invariants: each must reach MIN_PER_PROPERTY executed cases. name -> what it asserts. */
const CRITICAL = {
  'ct1.input-evidence.mutation-oracle': 'encrypt evidence (handle and input proof) under byte mutation, resizing and case change: accepted exactly when the independent oracle accepts',
  'ct1.decryption-proof.mutation-oracle': 'KMS public-decryption proof (v0 and v1) under byte mutation and resizing: accepted exactly when the oracle accepts',
  'ct1.input-proof.synthetic-structure-oracle': 'synthetic input proofs: numHandles, signer count and cap, declared count, extraData 0x00, embedded handle, v/r/s low-s and duplicate rules',
  'ct1.decryption-proof.synthetic-structure-oracle': 'synthetic KMS proofs: signer count and cap, truncation, extraData empty or 0x01||non-zero context, signature rules',
  'ct1.handle.kind-oracle': 'handle chain, euint64 type, version and input/computed/any index kind, with the caller-selected error code',
  'ct1.parser-totality.random-bytes': 'random bytes: only the documented refusal, decided by the oracle',
  'ct1.parser-totality.strings-and-anything': 'strings and any value: CtError with the documented code, never a raw error (evidence, handle, uint64, proof bytes)',
  'ct1.uint64-range': 'decrypted cleartext accepted only in [0, 2^64 - 1] and returned unchanged',
  'ct1.backend.evidence-gate': 'ZamaBackend passes to calldata exactly the evidence the oracle accepts and always closes the session',
  'calldata.assert-proof-bytes-format-and-cap': 'assertProofBytes: non-empty whole-byte 0x hex of at most 64 KiB only, INVALID_INPUT without echo otherwise',
  'sdk.preset-vs-manifest-oracle': 'SDK chain preset vs pinned manifest, field by field: MANIFEST_MISMATCH before any signer exists',
  'sdk.key-pin-and-readback-oracle': 'key metadata, unpinned fail-closed encrypt, decrypt-only sessions, key read-back once per session, failure not remembered',
  'terms.single-char-tamper-rejected': 'any single-character change to signed terms fails verification or binding',
  'terms.resolve-no-downgrade': 'present terms never resolve to standard unless they are verified standard terms bound to this invoice',
  'terms.bind-only-named-invoice': 'terms bind only to the invoice, chain and signer they name',
  'terms.settlement-mode-only-bound': 'assertSettlementMode returns only the bound, offered and selectable mode, else the documented refusal',
  'modes.selectable-fail-closed': 'no gate configuration makes a mode other than standard selectable',
  'claims.one-hash-one-record': 'one transaction hash settles at most one record, across tabs and concurrent claims; storage key classes; no hash in keys or values',
  'claims.salt-removed-with-claims-fails-closed': 'a removed, corrupted or truncated claim salt with claims present fails closed for a fresh store and is never replaced',
};

function run(cmd, cmdArgs, opts) {
  return execFileSync(cmd, cmdArgs, { encoding: 'utf8', ...opts }).trim();
}

function runJob(job, ledger) {
  return new Promise((resolveRun) => {
    const tag = `${job.file}${job.grep ? `#${job.grep}` : ''}`;
    const log = join(LOG_DIR, `${tag.replace(/[^a-zA-Z0-9]+/g, '_')}.log`);
    const cmdArgs = ['vitest', 'run', job.file, '--coverage=false', '--testTimeout=14400000', '--hookTimeout=14400000', ...(job.grep ? ['-t', job.grep] : [])];
    const t0 = Date.now();
    // --no: a missing local vitest fails instead of being fetched from the registry (scripts/tests/npx-no-install.test.mjs).
    const child = spawn('npx', ['--no', '--', ...cmdArgs], {
      cwd: pkgDir,
      env: { ...process.env, P13_QUAL_RUNS: String(RUNS), P13_QUAL_LEDGER: ledger },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    writeFileSync(log, '');
    child.stdout.on('data', (d) => appendFileSync(log, d));
    child.stderr.on('data', (d) => appendFileSync(log, d));
    child.on('error', () => resolveRun({ tag, code: 1, ms: Date.now() - t0, log }));
    child.on('close', (code) => resolveRun({ tag, code: code ?? 1, ms: Date.now() - t0, log }));
  });
}

mkdirSync(LOG_DIR, { recursive: true });
const ledger = join(LOG_DIR, 'ledger.jsonl');
rmSync(ledger, { force: true });
writeFileSync(ledger, '');

const started = Date.now();
const jobResults = [];
if (flag('sequential')) for (const j of JOBS) jobResults.push(await runJob(j, ledger));
else jobResults.push(...(await Promise.all(JOBS.map((j) => runJob(j, ledger)))));
const wallMs = Date.now() - started;

// ---- read and de-duplicate: one row per name; repeats never add ----
const problems = [];
const rows = [];
for (const line of readFileSync(ledger, 'utf8').split('\n')) {
  if (line.trim() === '') continue;
  try {
    rows.push(JSON.parse(line));
  } catch {
    problems.push('ledger has an unreadable row');
  }
}
const byName = new Map();
const failures = [];
const collisions = [];
for (const r of rows) {
  if (r.failed) failures.push(r);
  const prev = byName.get(r.name);
  if (prev !== undefined && prev.file !== r.file) collisions.push({ name: r.name, files: [prev.file, r.file] });
  if (prev === undefined || r.numRuns > prev.numRuns) byName.set(r.name, r);
}
const repeatedRows = rows.length - byName.size;
const properties = [...byName.values()]
  .map((r) => ({ name: r.name, file: r.file, critical: Object.hasOwn(CRITICAL, r.name), runs: r.numRuns, skips: r.numSkips, seed: r.seed, wallMs: r.ms }))
  .sort((a, b) => a.name.localeCompare(b.name));

for (const jr of jobResults) if (jr.code !== 0) problems.push(`vitest exited ${jr.code} for ${jr.tag} (log: ${jr.log})`);
for (const f of failures) problems.push(`property FAILED: ${f.name} (${f.file}) seed ${f.seed}`);
for (const c of collisions) problems.push(`property name used in two files: ${c.name} (${c.files.join(', ')})`);
for (const name of Object.keys(CRITICAL)) {
  const p = byName.get(name);
  if (p === undefined) problems.push(`critical property missing from ledger: ${name}`);
  // fail closed: a missing or non-numeric run count is below the bar, never "not below it"
  else if (!(Number.isSafeInteger(p.numRuns) && p.numRuns >= MIN_PER_PROPERTY)) problems.push(`critical property below ${MIN_PER_PROPERTY}: ${name} ran ${p.numRuns}`);
}
const aggregate = properties.reduce((a, p) => a + (Number.isSafeInteger(p.runs) ? p.runs : 0), 0);
const criticalAggregate = properties.filter((p) => p.critical).reduce((a, p) => a + (Number.isSafeInteger(p.runs) ? p.runs : 0), 0);
if (!(aggregate >= MIN_AGGREGATE)) problems.push(`aggregate ${aggregate} below ${MIN_AGGREGATE}`);
// ---- the verdict is final here; nothing below can turn a failure into a pass ----
const verdict = problems.length === 0 ? 'thresholds met' : 'THRESHOLDS NOT MET';

const gitSha = run('git', ['rev-parse', 'HEAD'], { cwd: repoRoot });
const dirty = run('git', ['status', '--porcelain', '--', 'packages/confidential-amounts'], { cwd: repoRoot }).split('\n').filter((l) => l !== '');
const fcVersion = JSON.parse(readFileSync(join(repoRoot, 'node_modules', 'fast-check', 'package.json'), 'utf8')).version;
const evidence = {
  schema: 'ghostpay.p13-fuzz-ledger/v2',
  date: DATE,
  headSha: gitSha,
  workingTreeChanges: dirty,
  nodeVersion: process.version,
  fastCheckVersion: fcVersion,
  command: `node scripts/p13-qual-fuzz.mjs --runs ${RUNS} --min-per-property ${MIN_PER_PROPERTY} --min-aggregate ${MIN_AGGREGATE} --date ${DATE}`,
  perJobCommand: `P13_QUAL_RUNS=${RUNS} P13_QUAL_LEDGER=<ledger> npx --no -- vitest run <file> [-t <describe>] --coverage=false`,
  jobs: JOBS,
  counting: 'one row per property name (max executed runs); repeated rows are collapsed, never summed; precondition skips are not counted',
  thresholds: { perCriticalProperty: MIN_PER_PROPERTY, aggregate: MIN_AGGREGATE },
  verdict,
  totals: {
    properties: properties.length,
    criticalProperties: Object.keys(CRITICAL).length,
    aggregateRuns: aggregate,
    criticalAggregateRuns: criticalAggregate,
    repeatedLedgerRowsCollapsed: repeatedRows,
    wallMsElapsed: wallMs,
    wallMsSumOfProperties: properties.reduce((a, p) => a + p.wallMs, 0),
    jobsRunConcurrently: !flag('sequential'),
  },
  problems,
  properties,
  criticalDescriptions: CRITICAL,
};

const md = [
  `# P13 property/fuzz ledger ${DATE}`,
  '',
  `HEAD ${gitSha}${dirty.length > 0 ? ` plus uncommitted changes in packages/confidential-amounts (${dirty.length} paths, listed in the JSON)` : ''}, node ${process.version}, fast-check ${fcVersion}.`,
  `Command: \`${evidence.command}\`.`,
  'Counting rule: one row per property name (max executed runs); repeats are collapsed, never summed; precondition skips are not counted.',
  '',
  `Result: ${verdict}. ${properties.length} properties, aggregate ${aggregate} executed cases (critical subset ${criticalAggregate}); bar: ${MIN_PER_PROPERTY} per critical property, ${MIN_AGGREGATE} aggregate. Elapsed ${(wallMs / 1000).toFixed(1)} s (jobs run ${flag('sequential') ? 'sequentially' : 'concurrently'}).`,
  '',
  '| Property | Critical | Runs | Skips | Seed | Wall ms | File |',
  '|---|---|---:|---:|---:|---:|---|',
  ...properties.map((p) => `| ${p.name} | ${p.critical ? 'yes' : 'no'} | ${p.runs} | ${p.skips} | ${p.seed} | ${p.wallMs} | ${p.file} |`),
  '',
  ...(problems.length === 0 ? [] : ['Problems:', ...problems.map((p) => `- ${p}`), '']),
  'Run counts are executed cases, not distinct inputs: properties over small domains (one byte position and value of one fixture proof, a pool of signed terms) revisit inputs at this scale.',
  '',
  'Scope: structural and behavioural checks of the adapter, SDK-port, terms, catalogue and record-store code against synthetic fixtures and fake SDK modules, each compared with an oracle restated in the test. Fixed seeds make every run reproducible. Signatures in CT-1 evidence are not verified by these checks; this is not a protocol proof and not a review.',
  '',
].join('\n');

if (problems.length > 0) {
  // Fail closed: no evidence file is written for a failing run, so a stale or partial ledger can never read as a pass.
  console.error(md);
  console.error(`FAILED: ${problems.length} problem(s); no evidence written. Logs: ${LOG_DIR}`);
  process.exit(1);
}
if (!flag('no-write')) {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(join(EVIDENCE_DIR, `fuzz-ledger-${DATE}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
  writeFileSync(join(EVIDENCE_DIR, `fuzz-ledger-${DATE}.md`), md);
}
console.log(md);
