/**
 * Regression tests for the two qualification scripts (scripts/p13-qual-fuzz.mjs, scripts/mutate-security.mjs), P13-21
 * and P13-22.
 *
 * Bad arguments must make each script exit non-zero with a short message BEFORE any vitest run starts. "No vitest run
 * started" is asserted two ways: the script finishes well inside a short timeout (a real run takes minutes), and the
 * side effects that precede the first run (the fuzz log directory, a modified source file) are absent.
 * The restore-on-interrupt behaviour and the verdict rules of the mutation harness are tested against its exported
 * primitives in a child process, so no real mutation run is needed. The fuzz script's verdict is tested with a stub
 * `npx` that runs nothing: an empty ledger must fail closed and write no evidence.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FUZZ = join(PKG, 'scripts', 'p13-qual-fuzz.mjs');
const MUTATE = join(PKG, 'scripts', 'mutate-security.mjs');
const MUTATE_URL = pathToFileURL(MUTATE).href;

const EVIDENCE = join(PKG, '..', '..', 'docs', 'future', 'modules', 'P13-confidential-amounts', 'evidence');
const PROBE_DATE = '29990101'; // never a real evidence date; cleaned up below even when a test fails

let tmp: string;
let stubBin: string;
const probeEvidence = () => [`fuzz-ledger-${PROBE_DATE}.json`, `fuzz-ledger-${PROBE_DATE}.md`].map((f) => join(EVIDENCE, f));
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'p13-qual-scripts-'));
  // Safety net: `npx` resolves to a stub that exits 0 at once, so even a script that wrongly accepts bad arguments
  // can never start a real (hours-long) vitest run or touch a source file while these tests run.
  stubBin = join(tmp, 'bin');
  mkdirSync(stubBin);
  writeFileSync(join(stubBin, 'npx'), '#!/bin/sh\nexit 0\n'); // npx-guard-ok: creates the stub, runs nothing
  chmodSync(join(stubBin, 'npx'), 0o755); // npx-guard-ok: creates the stub, runs nothing
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const f of probeEvidence()) rmSync(f, { force: true });
});

function runScript(script: string, args: string[], extraEnv: Record<string, string> = {}) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: dirname(dirname(script)),
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, PATH: `${stubBin}:${process.env['PATH'] ?? ''}`, ...extraEnv },
  });
  return { status: r.status, signal: r.signal, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ms: Date.now() - t0 };
}

function expectRejected(r: ReturnType<typeof runScript>) {
  expect(r.signal).toBeNull(); // not killed by the test timeout: it refused by itself
  expect(r.status).not.toBeNull();
  expect(r.status).not.toBe(0);
  expect(r.ms).toBeLessThan(15_000); // no vitest run was started
  const lines = r.stderr.trim().split('\n').filter((l) => l !== '');
  expect(lines.length).toBeGreaterThanOrEqual(1);
  expect(lines.length).toBeLessThanOrEqual(3);
}

describe('p13-qual-fuzz.mjs argument validation', () => {
  const bad: [string, string[]][] = [
    ['non-numeric --min-per-property', ['--min-per-property', 'abc']],
    ['suffix --min-per-property 100k', ['--min-per-property', '100k']],
    ['NaN --min-aggregate', ['--min-aggregate', 'NaN']],
    ['Infinity --runs', ['--runs', 'Infinity']],
    ['non-integer --runs', ['--runs', '1.5']],
    ['exponent --runs', ['--runs', '1e3']],
    ['zero --runs', ['--runs', '0']],
    ['negative --min-aggregate', ['--min-aggregate', '-5']],
    ['empty --runs', ['--runs', '']],
    ['--runs without a value at the end', ['--runs']],
    ['--min-per-property followed by another flag', ['--min-per-property', '--no-write']],
    ['unknown flag', ['--runz', '5']],
    ['unknown boolean flag', ['--parallel']],
    ['positional argument', ['stray']],
    ['bad --date', ['--date', '../x']],
    ['--log-dir without a value', ['--log-dir']],
    ['a flag given twice', ['--runs', '5', '--runs', '6']],
    ['a single-dash flag', ['-runs', '5']],
  ];
  for (const [name, args] of bad) {
    it(`rejects ${name} before any run`, () => {
      const logDir = join(tmp, `fuzz-${name.replace(/[^a-z0-9]+/gi, '-')}`);
      const r = runScript(FUZZ, [...args, '--no-write', ...(args.includes('--log-dir') ? [] : ['--log-dir', logDir])]);
      expectRejected(r);
      expect(existsSync(logDir)).toBe(false); // the log directory is created only after validation
      expect(r.stdout).toBe(''); // no evidence markdown printed
    });
  }

  it('rejects an invalid P13_QUAL_RUNS default as well', () => {
    const logDir = join(tmp, 'fuzz-env');
    const r = runScript(FUZZ, ['--no-write', '--log-dir', logDir], { P13_QUAL_RUNS: 'lots' });
    expectRejected(r);
    expect(existsSync(logDir)).toBe(false);
  });

  it('writes no evidence for a rejected command', () => {
    const r = runScript(FUZZ, ['--min-per-property', 'abc', '--date', PROBE_DATE, '--log-dir', join(tmp, 'fuzz-evidence')]);
    expectRejected(r);
    for (const f of probeEvidence()) expect(existsSync(f)).toBe(false);
  });

  it('fails closed when the runs produced no ledger rows, and writes no evidence', () => {
    // The stub `npx` exits 0 without running anything: every job "passes" but no property reports a run count.
    const logDir = join(tmp, 'fuzz-empty-ledger');
    const r = runScript(FUZZ, ['--runs', '1', '--min-per-property', '1', '--min-aggregate', '1', '--date', PROBE_DATE, '--log-dir', logDir]);
    expect(r.signal).toBeNull();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/critical property missing from ledger/);
    expect(r.stderr).toMatch(/FAIL/);
    for (const f of probeEvidence()) expect(existsSync(f)).toBe(false);
  });
});

describe('mutate-security.mjs argument validation', () => {
  const bad: [string, string[], RegExp?][] = [
    ['no arguments', []],
    ['unknown option', ['/nonexistent-copy', '--onyl', 'M01-select-filter'], /unknown option/],
    ['mistyped --killers', ['/nonexistent-copy', '--killer'], /unknown option/],
    ['--only without a value', ['/nonexistent-copy', '--only']],
    ['--only with an empty list', ['/nonexistent-copy', '--only', ',']],
    ['--only with an unmatched id', ['/nonexistent-copy', '--only', 'nope-1'], /nope-1/],
    ['--only with one good and one unmatched id', ['/nonexistent-copy', '--only', 'M01-select-filter,nope-2'], /nope-2/],
    ['--out without a value', ['/nonexistent-copy', '--only', 'M01-select-filter', '--out']],
    ['--label without a value', ['/nonexistent-copy', '--label']],
    ['--out followed by another option', ['/nonexistent-copy', '--out', '--killers']],
    ['two roots', ['/a', '/b']],
    ['an option given twice', ['/nonexistent-copy', '--killers', '--killers']],
  ];
  for (const [name, args, msg] of bad) {
    it(`rejects ${name} before any run`, () => {
      const r = runScript(MUTATE, args);
      expectRejected(r);
      expect(r.stderr).toMatch(/usage:/i);
      if (msg) expect(r.stderr).toMatch(msg);
      expect(r.stdout).not.toMatch(/baseline/);
    });
  }
});

describe('mutate-security.mjs self-mutation guard', () => {
  it('refuses a copy whose src is a symlink into the checkout that holds the script, and touches nothing', () => {
    // A stand-in "main checkout" holding its own copy of the script, so no real source is ever at risk.
    const fakeMain = join(tmp, 'fake-main');
    const fakePkg = join(fakeMain, 'packages', 'confidential-amounts');
    mkdirSync(join(fakePkg, 'scripts'), { recursive: true });
    mkdirSync(join(fakePkg, 'src', 'backends'), { recursive: true });
    copyFileSync(MUTATE, join(fakePkg, 'scripts', 'mutate-security.mjs'));
    const fakeProof = join(fakePkg, 'src', 'backends', 'zama-artifacts.ts');
    copyFileSync(join(PKG, 'src', 'backends', 'zama-artifacts.ts'), fakeProof);
    const before = readFileSync(fakeProof, 'utf8');

    const copy = join(tmp, 'symlinked-copy');
    const copyPkg = join(copy, 'packages', 'confidential-amounts');
    mkdirSync(copyPkg, { recursive: true });
    symlinkSync(join(fakePkg, 'src'), join(copyPkg, 'src'), 'dir');

    const r = runScript(join(fakePkg, 'scripts', 'mutate-security.mjs'), [copy, '--only', 'A01-handle-regex']);
    expectRejected(r);
    expect(r.stderr).toMatch(/refusing/i);
    expect(r.stdout).not.toMatch(/baseline/);
    expect(readFileSync(fakeProof, 'utf8')).toBe(before);
  });

  it('refuses the main checkout itself', () => {
    const r = runScript(MUTATE, [resolve(PKG, '..', '..'), '--only', 'A01-handle-regex']);
    expectRejected(r);
    expect(r.stderr).toMatch(/refusing/i);
  });

  it('allows a plain copy outside the main checkout', () => {
    const file = join(tmp, 'plain-copy', 'src', 'a.ts');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'x');
    const r = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `import { assertOutsideMainCheckout } from ${JSON.stringify(MUTATE_URL)}; assertOutsideMainCheckout(${JSON.stringify(file)});`],
      { encoding: 'utf8', timeout: 20_000 },
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});

describe('mutate-security.mjs restores the mutated file when interrupted', () => {
  const ORIGINAL = 'ORIGINAL CONTENT\n';

  /** Child that applies a mutation through the harness primitives, announces it, then idles or throws. */
  function harness(file: string, after: 'idle' | 'throw') {
    const code = `
      import { installRestoreHandlers, applyMutation } from ${JSON.stringify(MUTATE_URL)};
      installRestoreHandlers();
      applyMutation(${JSON.stringify(file)}, 'MUTATED CONTENT\\n', ${JSON.stringify(ORIGINAL)});
      console.log('ready');
      ${after === 'throw' ? "setTimeout(() => { throw new Error('boom'); }, 50);" : 'setInterval(() => {}, 1000);'}
    `;
    return spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function waitExit(child: ReturnType<typeof harness>) {
    return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
      child.on('close', (code, signal) => res({ code, signal }));
    });
  }

  function ready(child: ReturnType<typeof harness>) {
    return new Promise<void>((res, rej) => {
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += String(d);
        if (buf.includes('ready')) res();
      });
      child.on('close', () => rej(new Error('harness exited before ready')));
    });
  }

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    it(`restores the file and exits non-zero on ${sig}`, async () => {
      const file = join(tmp, `sig-${sig}.txt`);
      writeFileSync(file, ORIGINAL);
      const child = harness(file, 'idle');
      const done = waitExit(child);
      await ready(child);
      expect(readFileSync(file, 'utf8')).toBe('MUTATED CONTENT\n');
      child.kill(sig);
      const { code, signal } = await done;
      expect(signal).toBeNull(); // handled, not killed by the default disposition
      expect(code).not.toBeNull();
      expect(code).not.toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(ORIGINAL);
    });
  }

  it('restores the file and exits non-zero on an uncaught exception', async () => {
    const file = join(tmp, 'uncaught.txt');
    writeFileSync(file, ORIGINAL);
    const child = harness(file, 'throw');
    const done = waitExit(child);
    await ready(child);
    const { code } = await done;
    expect(code).not.toBe(0);
    expect(code).not.toBeNull();
    expect(readFileSync(file, 'utf8')).toBe(ORIGINAL);
  });

  it('does not rewrite a file after a normal restore', () => {
    const file = join(tmp, 'normal.txt');
    writeFileSync(file, ORIGINAL);
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { applyMutation } from ${JSON.stringify(MUTATE_URL)};
         const restore = applyMutation(${JSON.stringify(file)}, 'MUTATED', ${JSON.stringify(ORIGINAL)});
         restore();`,
      ],
      { encoding: 'utf8', timeout: 20_000 },
    );
    expect(r.status).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(ORIGINAL);
  });
});

describe('mutate-security.mjs verdict rules', () => {
  /** Runs `expr` against the harness exports in a child process and returns its JSON output. */
  function evalHarness(expr: string): unknown {
    const r = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `import * as h from ${JSON.stringify(MUTATE_URL)}; console.log(JSON.stringify(${expr}));`],
      { encoding: 'utf8', timeout: 20_000 },
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout) as unknown;
  }

  it('counts a mutant as killed only when a test failed; load failures, timeouts and empty runs are not kills', () => {
    const failedTest = { numFailedTests: 1, numFailedTestSuites: 1, numPassedTests: 3, testResults: [{ name: '/x/src/a.test.ts', assertionResults: [{ status: 'failed' }] }] };
    const loadError = { numFailedTests: 0, numFailedTestSuites: 1, numPassedTests: 0, testResults: [{ name: '/x/src/a.test.ts', assertionResults: [] }] };
    const green = { numFailedTests: 0, numFailedTestSuites: 0, numPassedTests: 5, testResults: [] };
    const empty = { numFailedTests: 0, numFailedTestSuites: 0, numPassedTests: 0, testResults: [] };
    const counterLags = { numFailedTests: 0, numFailedTestSuites: 1, numPassedTests: 2, testResults: [{ name: '/x/src/b.test.ts', assertionResults: [{ status: 'failed' }] }] };
    const out = evalHarness(
      `[h.classify(1, ${JSON.stringify(failedTest)}, false), h.classify(1, ${JSON.stringify(loadError)}, false), h.classify(0, ${JSON.stringify(green)}, false), h.classify(0, ${JSON.stringify(empty)}, false), h.classify(1, undefined, false), h.classify(0, ${JSON.stringify(green)}, true), h.classify(1, ${JSON.stringify(green)}, false), h.classify(1, ${JSON.stringify(counterLags)}, false)]`,
    ) as { status: string }[];
    expect(out.map((x) => x.status)).toEqual(['killed', 'error', 'survived', 'error', 'error', 'timeout', 'error', 'killed']);
  });

  it('has unique mutant ids, and every declared-equivalent mutant carries an argument', () => {
    const out = evalHarness('h.MUTANTS.map((m) => ({ id: m.id, eq: m.equivalent ?? null, tests: m.tests.length }))') as { id: string; eq: string | null; tests: number }[];
    expect(new Set(out.map((m) => m.id)).size).toBe(out.length);
    for (const m of out) {
      expect(m.tests).toBeGreaterThan(0);
      if (m.eq !== null) expect(m.eq.length).toBeGreaterThan(40);
    }
  });
});
