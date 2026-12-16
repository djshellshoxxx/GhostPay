#!/usr/bin/env node
// Runs the whole offline-recovery qualification once, in order, against one shared synthetic fixture set, and writes the
// numbers that docs/qualification/tor/W3_EVIDENCE.md quotes: per-suite counts, tool versions, the reader build hash, the
// evidence records and a table of them. Needs Chromium (GHOSTPAY_CHROMIUM or /opt/pw-browsers), strace and `unshare -rn`.
//   node scripts/qualification/tor-recovery/run.mjs [--out DIR] [--seed S] [--runs N] [--only suite,suite]
// Exit status: 0 every suite complete with no failure, no stale todo (a known-gap test that now passes) and no fixture
// secret in the outputs; 1 otherwise; 2 usage.
// Nothing here is Tor Browser evidence; every record says which kind of run produced it.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanBuffer } from './lib/canary.mjs';
import { generateFixtureSet } from './lib/context.mjs';
import { fixtureCanaries } from './lib/hygiene.mjs';
import { capabilities, repoRoot } from './lib/sandbox.mjs';
import { parseTap } from './lib/tap.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const SUITES = [
  { name: 'lib', files: () => readdirSync(join(here, 'lib')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => join(here, 'lib', f)) },
  ...['scenarios.journal', 'scenarios.journal.faults', 'scenarios.keys', 'independence', 'secret-hygiene', 'offline-separation', 'native-kit', 'guidance']
    .map((name) => ({ name, files: () => [join(here, `${name}.test.mjs`)] })),
];

function usage(message) {
  process.stderr.write(`${message}\nusage: node run.mjs [--out DIR] [--seed S] [--runs N] [--only suite,suite]\nsuites: ${SUITES.map((s) => s.name).join(', ')}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
const opt = (name) => {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith('--')) usage(`${name} needs a value`);
  return value;
};
for (const a of args) if (a.startsWith('--') && !['--out', '--seed', '--runs', '--only'].includes(a)) usage(`unknown option ${a}`);
const out = resolve(opt('--out') ?? mkdtempSync(join(tmpdir(), 'w3-run-')));
const seed = opt('--seed');
const runs = opt('--runs');
const only = opt('--only')?.split(',');
if (only !== undefined) for (const n of only) if (!SUITES.some((s) => s.name === n)) usage(`unknown suite ${n}`);
mkdirSync(out, { recursive: true });
if (readdirSync(out).length > 0) usage(`output directory is not empty: ${out}`);

const chromium = process.env.GHOSTPAY_CHROMIUM ?? (existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
const env = { ...process.env, ...(chromium === undefined ? {} : { GHOSTPAY_CHROMIUM: chromium }), ...(existsSync('/opt/pw-browsers') && process.env.PLAYWRIGHT_BROWSERS_PATH === undefined ? { PLAYWRIGHT_BROWSERS_PATH: '/opt/pw-browsers' } : {}) };
Object.assign(process.env, env);
const caps = await capabilities();
if (!caps.netns || !caps.strace) usage(`this run needs unshare -rn and strace (found netns=${caps.netns}, strace=${caps.strace})`);

const fixtureDir = join(out, 'fixtures');
const evidenceFile = join(out, 'evidence.jsonl');
await generateFixtureSet(fixtureDir, seed);
const manifest = JSON.parse(readFileSync(join(fixtureDir, 'manifest.json'), 'utf8'));
const runEnv = { ...env, W3_FIXTURE_DIR: fixtureDir, W3_EVIDENCE_FILE: evidenceFile, ...(runs === undefined ? {} : { W3_RUNS: runs }) };

const first = (command, argv) => (spawnSync(command, argv, { encoding: 'utf8' }).stdout ?? '').split('\n')[0].trim();
const versions = {
  node: process.version, strace: first('strace', ['-V']), unshare: first('unshare', ['--version']), kernel: first('uname', ['-r']),
  chromium: chromium === undefined ? 'not found' : first(chromium, ['--version']), commit: first('git', ['-C', repoRoot, 'rev-parse', 'HEAD']),
  netns: caps.netns, readerSha256: manifest.reader.sha256, readerBytes: manifest.reader.bytes, fixtureSeed: manifest.seed,
};

const results = [];
for (const suite of SUITES.filter((s) => only === undefined || only.includes(s.name))) {
  const started = Date.now();
  const log = join(out, `${suite.name}.tap`);
  const text = await new Promise((resolveRun) => {
    const chunks = [];
    const child = spawn(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=tap', ...suite.files()], { cwd: repoRoot, env: runEnv });
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => chunks.push(c));
    child.on('close', () => resolveRun(Buffer.concat(chunks).toString('utf8')));
  });
  writeFileSync(log, text);
  const tap = parseTap(text);
  results.push({ suite: suite.name, wallMs: Date.now() - started, log, files: suite.files().length, ...tap });
  process.stdout.write(`${suite.name.padEnd(26)} tests=${tap.tests} pass=${tap.pass} fail=${tap.fail} todo=${tap.todo} skipped=${tap.skipped} (${((Date.now() - started) / 1000).toFixed(1)} s)\n`);
}

// Secret hygiene of the run's own outputs: no fixture passphrase, key or record value may appear in a log or record.
const fx = JSON.parse(readFileSync(join(fixtureDir, 'manifest.json'), 'utf8'));
const canaries = Object.values(fixtureCanaries({
  journal: fx.journal, keystore: fx.keystore, vectorKeystore: fx.vectorKeystore, spec18: { passphrase: fx.spec18.passphrase, expected: fx.spec18.expected },
})).flat();
const outputs = [...results.map((r) => r.log), evidenceFile].filter((f) => existsSync(f));
const outputHits = outputs.flatMap((file) => scanBuffer(readFileSync(file), canaries).map((h) => `${h.label}/${h.variant} in ${file}`));

const records = existsSync(evidenceFile) ? readFileSync(evidenceFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const latest = new Map(records.map((r) => [r.id, r]));
const table = ['| ID | Kind of run | Outcome |', '|---|---|---|', ...[...latest.values()].sort((a, b) => a.id.localeCompare(b.id)).map((r) => `| ${r.id} | ${r.classification} | ${String(r.outcome ?? '').replace(/\|/g, '/')} |`)].join('\n');
writeFileSync(join(out, 'evidence-table.md'), `${table}\n`);

const totals = results.reduce((t, r) => ({ tests: t.tests + (r.tests ?? 0), pass: t.pass + (r.pass ?? 0), fail: t.fail + (r.fail ?? 0), todo: t.todo + (r.todo ?? 0), skipped: t.skipped + (r.skipped ?? 0) }), { tests: 0, pass: 0, fail: 0, todo: 0, skipped: 0 });
const staleTodos = results.flatMap((r) => r.staleTodos.map((t) => ({ suite: r.suite, ...t })));
const ok = results.every((r) => r.complete && r.fail === 0 && r.cancelled === 0 && r.failures.length === 0) && outputHits.length === 0 && staleTodos.length === 0;
const summary = { ok, versions, totals, staleTodos, outputSecretHits: outputHits, canariesChecked: canaries.length, suites: results.map(({ log: _log, ...r }) => r), evidenceRecords: latest.size };
writeFileSync(join(out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
for (const t of staleTodos) process.stdout.write(`STALE TODO in ${t.suite}: "${t.name}" now passes; remove its \`todo\` option so it guards the fix (reason was: ${t.reason})\n`);
process.stdout.write(`\ntotal tests=${totals.tests} pass=${totals.pass} fail=${totals.fail} todo=${totals.todo} skipped=${totals.skipped}\noutput secret hits=${outputHits.length} (canaries checked: ${canaries.length})\nevidence records=${latest.size}\nout: ${out}\nresult: ${ok ? 'OK' : 'FAILED'}\n`);
process.exit(ok ? 0 : 1);
