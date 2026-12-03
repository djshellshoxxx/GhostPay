#!/usr/bin/env node
// P13 property/fuzz qualification at scale, with a no-double-counting ledger.
//
// Runs the critical test files with P13_QUAL_RUNS (default 100000) and P13_QUAL_LEDGER set, reads the ledger, keeps ONE
// row per property name (max numRuns, never a sum of repeats), checks every critical property >= MIN_PER_PROPERTY and
// the de-duplicated aggregate >= MIN_AGGREGATE, writes the evidence files and exits non-zero on any miss or failure.
//
// Usage: node scripts/p13-qual-fuzz.mjs [--runs N] [--min-per-property N] [--min-aggregate N] [--date YYYYMMDD]
//        [--log-dir DIR] [--sequential] [--no-write]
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

/** Strictly parse argv: known flags only, a value for every value flag, no positional arguments. */
function parseFlags(argv) {
  const values = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) usageError('unexpected positional argument');
    const name = t.slice(2);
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
const DATE = opt('date', '20261203');
if (!/^[0-9]{8}$/.test(DATE)) usageError('--date must be YYYYMMDD');
const LOG_DIR = resolve(opt('log-dir', join(tmpdir(), `p13-qual-${DATE}`)));
const EVIDENCE_DIR = join(repoRoot, 'docs', 'future', 'modules', 'P13-confidential-amounts', 'evidence');

/** Test files that hold the qualification properties (relative to the package). */
const FILES = [
  'src/zama.proof.test.ts',
  'src/future/p13/terms.test.ts',
  'src/future/p13/modes.test.ts',
  'src/future/p13/units.test.ts',
  'src/future/p13/fuzz.test.ts',
  'src/metadata.test.ts',
  'src/calldata.test.ts',
];

/** Critical lightweight invariants: each must reach MIN_PER_PROPERTY executed cases. name -> what it asserts. */
const CRITICAL = {
  'ct1.input-proof.single-byte-mutation-oracle': 'input-proof single-byte mutation: accepted exactly when the structural oracle says so',
  'ct1.decryption-proof.single-byte-mutation-oracle': 'decryption-proof single-byte mutation: accepted exactly when the structural oracle says so',
  'ct1.parser-totality.random-bytes': 'parser totality over random bytes: only CtError, never a raw error',
  'ct1.parser-totality.strings-and-anything': 'parser totality over random strings and any value: only CtError, never a raw error',
  'ct1.input-proof.length-and-signer-cap': 'input-proof length and signer-count cap',
  'ct1.handle-parse.matches-sdk': 'handle parse equals the pinned @fhevm/sdk reader (differential)',
  'ct1.input-proof.accept-agrees-with-sdk': 'input-proof parse agrees with the pinned @fhevm/sdk parser on every field (differential)',
  'calldata.assert-proof-bytes-format-and-cap': 'assertProofBytes: format and size cap, CtError INVALID_INPUT otherwise',
  'terms.single-char-tamper-rejected': 'terms tamper: any single-character change fails verification or binding',
  'terms.resolve-no-downgrade': 'resolveInvoicePrivacyMode: present terms never downgrade to standard',
  'terms.settlement-mode-only-bound': 'assertSettlementMode: returns only the bound mode or throws',
  'modes.selectable-fail-closed': 'selectableModes: no configuration makes an unavailable mode selectable',
  'units.gross-for-net-minimal': 'router grossForNet: minimal and delivers at least the net (units domain)',
  'fuzz.gross-for-net-minimal-domain': 'router grossForNet: minimal over the whole euint64 domain',
  'units.conservation-of-router-split': 'router split conserves value: gross = net + fee',
  'units.decimal-roundtrip': 'decimal units round-trip',
  'units.display-roundtrip': 'display amount round-trip',
  'fuzz.router-vs-cleartext-ledger': 'router split equals the independent cleartext ledger (differential)',
  'metadata.roundtrip': 'metadata codec round-trip',
  'metadata.parse-total-and-strict': 'metadata codec rejects everything but the documented layout',
};

function run(cmd, cmdArgs, opts) {
  return execFileSync(cmd, cmdArgs, { encoding: 'utf8', ...opts }).trim();
}

function runFile(file, ledger) {
  return new Promise((resolveRun) => {
    const log = join(LOG_DIR, `${file.replace(/[/.]/g, '_')}.log`);
    const cmdArgs = ['vitest', 'run', file, '--coverage=false', '--testTimeout=7200000', '--hookTimeout=7200000'];
    const t0 = Date.now();
    const child = spawn('npx', cmdArgs, {
      cwd: pkgDir,
      env: { ...process.env, P13_QUAL_RUNS: String(RUNS), P13_QUAL_LEDGER: ledger },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    writeFileSync(log, '');
    child.stdout.on('data', (d) => appendFileSync(log, d));
    child.stderr.on('data', (d) => appendFileSync(log, d));
    child.on('close', (code) => resolveRun({ file, code: code ?? 1, ms: Date.now() - t0, log }));
  });
}

mkdirSync(LOG_DIR, { recursive: true });
const ledger = join(LOG_DIR, 'ledger.jsonl');
rmSync(ledger, { force: true });
writeFileSync(ledger, '');

const started = Date.now();
const fileResults = [];
if (flag('sequential')) for (const f of FILES) fileResults.push(await runFile(f, ledger));
else fileResults.push(...(await Promise.all(FILES.map((f) => runFile(f, ledger)))));
const wallMs = Date.now() - started;

// ---- read and de-duplicate: one row per name; repeats never add ----
const rows = readFileSync(ledger, 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map((l) => JSON.parse(l));
const byName = new Map();
const failures = [];
const collisions = [];
for (const r of rows) {
  if (r.failed) failures.push(r);
  const prev = byName.get(r.name);
  if (prev !== undefined && prev.file !== r.file) collisions.push({ name: r.name, files: [prev.file, r.file] });
  if (prev === undefined || r.numRuns > prev.numRuns) byName.set(r.name, r);
}
const properties = [...byName.values()]
  .map((r) => ({
    name: r.name,
    file: r.file,
    critical: Object.hasOwn(CRITICAL, r.name),
    runs: r.numRuns,
    skips: r.numSkips,
    seed: r.seed,
    wallMs: r.ms,
  }))
  .sort((a, b) => a.name.localeCompare(b.name));

const problems = [];
for (const fr of fileResults) if (fr.code !== 0) problems.push(`vitest exited ${fr.code} for ${fr.file} (log: ${fr.log})`);
for (const f of failures) problems.push(`property FAILED: ${f.name} (${f.file}) seed ${f.seed}`);
for (const c of collisions) problems.push(`property name used in two files: ${c.name} (${c.files.join(', ')})`);
if (rows.length !== byName.size) problems.push(`ledger had ${rows.length - byName.size} repeated row(s); they were collapsed, not summed`);
const repeatedRows = rows.length - byName.size;
for (const name of Object.keys(CRITICAL)) {
  const p = byName.get(name);
  if (p === undefined) problems.push(`critical property missing from ledger: ${name}`);
  // fail closed: a missing or non-numeric run count is below the bar, never "not below it"
  else if (!(p.numRuns >= MIN_PER_PROPERTY)) problems.push(`critical property below ${MIN_PER_PROPERTY}: ${name} ran ${p.numRuns}`);
}
const aggregate = properties.reduce((a, p) => a + p.runs, 0);
const criticalAggregate = properties.filter((p) => p.critical).reduce((a, p) => a + p.runs, 0);
if (!(aggregate >= MIN_AGGREGATE)) problems.push(`aggregate ${aggregate} below ${MIN_AGGREGATE}`);
// a repeated row is informational only (collapsed); it is not a threshold failure
const blocking = problems.filter((p) => !p.startsWith('ledger had'));

const gitSha = run('git', ['rev-parse', 'HEAD'], { cwd: repoRoot });
const fcVersion = JSON.parse(readFileSync(join(repoRoot, 'node_modules', 'fast-check', 'package.json'), 'utf8')).version;
const evidence = {
  schema: 'ghostpay.p13-fuzz-ledger/v1',
  date: DATE,
  headSha: gitSha,
  nodeVersion: process.version,
  fastCheckVersion: fcVersion,
  command: `node scripts/p13-qual-fuzz.mjs --runs ${RUNS} --min-per-property ${MIN_PER_PROPERTY} --min-aggregate ${MIN_AGGREGATE}`,
  perFileCommand: `P13_QUAL_RUNS=${RUNS} P13_QUAL_LEDGER=<ledger> npx vitest run <file> --coverage=false --testTimeout=7200000`,
  files: FILES,
  counting: 'one row per property name (max executed runs); repeated rows are collapsed, never summed; precondition skips are not counted',
  thresholds: { perCriticalProperty: MIN_PER_PROPERTY, aggregate: MIN_AGGREGATE },
  totals: {
    properties: properties.length,
    criticalProperties: Object.keys(CRITICAL).length,
    aggregateRuns: aggregate,
    criticalAggregateRuns: criticalAggregate,
    repeatedLedgerRowsCollapsed: repeatedRows,
    wallMsElapsed: wallMs,
    wallMsSumOfProperties: properties.reduce((a, p) => a + p.wallMs, 0),
    filesRunConcurrently: !flag('sequential'),
  },
  met: { perCriticalProperty: blocking.every((p) => !p.startsWith('critical property')), aggregate: aggregate >= MIN_AGGREGATE },
  problems: blocking,
  properties,
  criticalDescriptions: CRITICAL,
};

const md = [
  `# P13 property/fuzz ledger ${DATE}`,
  '',
  `HEAD ${gitSha}, node ${process.version}, fast-check ${fcVersion}.`,
  `Command: \`${evidence.command}\`.`,
  `Counting rule: one row per property name (max executed runs); repeats are collapsed, never summed; precondition skips are not counted.`,
  '',
  `Result: ${blocking.length === 0 ? 'thresholds met' : 'THRESHOLDS NOT MET'}. ${properties.length} properties, aggregate ${aggregate} executed cases (critical subset ${criticalAggregate}); bar: ${MIN_PER_PROPERTY} per critical property, ${MIN_AGGREGATE} aggregate. Elapsed ${(wallMs / 1000).toFixed(1)} s (files run ${flag('sequential') ? 'sequentially' : 'concurrently'}).`,
  '',
  '| Property | Critical | Runs | Skips | Seed | Wall ms | File |',
  '|---|---|---:|---:|---:|---:|---|',
  ...properties.map((p) => `| ${p.name} | ${p.critical ? 'yes' : 'no'} | ${p.runs} | ${p.skips} | ${p.seed} | ${p.wallMs} | ${p.file} |`),
  '',
  ...(blocking.length === 0 ? [] : ['Problems:', ...blocking.map((p) => `- ${p}`), '']),
  'Run counts are executed cases, not distinct inputs: properties over small domains (for example one byte position and value of one fixture proof, about 50k combinations) revisit inputs at 100000 cases; the exhaustive tests in the same files cover those domains completely.',
  '',
  'Scope: structural and behavioural checks of the adapter code against synthetic fixtures. Fixed seeds make every run reproducible. Signatures are not verified by the adapter proof checks; this is not a protocol proof and not a review.',
  '',
].join('\n');

if (!flag('no-write')) {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(join(EVIDENCE_DIR, `fuzz-ledger-${DATE}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
  writeFileSync(join(EVIDENCE_DIR, `fuzz-ledger-${DATE}.md`), md);
}
console.log(md);
if (blocking.length > 0) {
  console.error(`FAILED: ${blocking.length} problem(s). Logs: ${LOG_DIR}`);
  process.exit(1);
}
