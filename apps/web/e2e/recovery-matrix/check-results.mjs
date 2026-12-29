// Prints one line per matrix case from Playwright's JSON report and fails unless every case ran once and passed.
// Usage: node check-results.mjs <results.json> <number of extra playwright arguments>
// With no extra arguments the run must also contain every id in cases.json, so a deleted or renamed case is an error.
import { existsSync, readFileSync } from 'node:fs';

const [file, extra = '0'] = process.argv.slice(2);
if (file === undefined || !existsSync(file)) {
  console.error('recovery-matrix: no results were written; nothing passed.');
  process.exit(1);
}
const report = JSON.parse(readFileSync(file, 'utf8'));
const rows = [];
// Known defects outside this suite's reach (`openDefect` in fixtures.ts). They are listed so that a green run cannot
// read as "nothing is wrong"; docs/audits/payment-recovery-qualification-20261224.md has the details.
const defects = new Map();
const walk = (suite) => {
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests) {
      const id = /^\[([A-Z]\d+[a-z]?)\] /.exec(spec.title)?.[1];
      const attempts = test.results.length;
      const last = test.results.at(-1);
      // `expected` also covers test.fail(): only a run whose own status is "passed" counts here.
      const passed = test.status === 'expected' && attempts === 1 && last?.status === 'passed';
      for (const note of [...test.annotations ?? [], ...last?.annotations ?? []]) {
        if (note.type !== 'open-defect' && note.type !== 'defect-not-seen') continue;
        const key = `${note.description} ${note.type}`;
        defects.set(key, { ...note, cases: new Set([...defects.get(key)?.cases ?? [], id]) });
      }
      rows.push({ id, title: spec.title, file: spec.file, status: passed ? 'pass' : last?.status ?? 'not run', passed, ms: last?.duration ?? 0 });
    }
  }
  for (const child of suite.suites ?? []) walk(child);
};
for (const suite of report.suites ?? []) walk(suite);

const problems = [];
for (const error of report.errors ?? []) problems.push(`runner error: ${String(error.message ?? error).split('\n')[0]}`);
if (rows.length === 0) problems.push('no case ran');
const seen = new Set();
for (const row of rows) {
  if (row.id === undefined) problems.push(`no case id: ${row.title}`);
  else if (seen.has(row.id)) problems.push(`duplicate case id ${row.id}`);
  seen.add(row.id);
  if (!row.passed) problems.push(`${row.id ?? row.title}: ${row.status}`);
}
if (Number(extra) === 0) {
  const expected = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
  for (const id of expected) if (!seen.has(id)) problems.push(`${id}: missing`);
  for (const id of seen) if (id !== undefined && !expected.includes(id)) problems.push(`${id}: not listed in cases.json`);
}
rows.sort((a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true }));
for (const row of rows) console.log(`${row.status.padEnd(8)} ${(row.ms / 1000).toFixed(1).padStart(6)}s  ${row.title}  (${row.file})`);
console.log(`recovery-matrix: ${rows.filter((r) => r.passed).length}/${rows.length} passed${Number(extra) === 0 ? '' : ' (partial run)'}`);
for (const { type, description, cases } of [...defects.values()].sort((a, b) => a.description.localeCompare(b.description, 'en', { numeric: true }))) {
  console.log(type === 'open-defect' ? `known open defect ${description} [${[...cases].join(', ')}]`
    : `defect no longer seen, tighten the case and close it: ${description} [${[...cases].join(', ')}]`);
}
for (const problem of problems) console.error(`recovery-matrix: ${problem}`);
process.exit(problems.length === 0 ? 0 : 1);
