/**
 * Qualification plumbing for fast-check properties (test-only; excluded from coverage by `*.testutil.ts`).
 *
 * - `qualRuns(default)` returns the CI default, or `P13_QUAL_RUNS` when it is a positive integer (scale-up runs).
 * - `qualAssert(name, property, params)` is `fc.assert` that also appends ONE JSON line to the file named by
 *   `P13_QUAL_LEDGER` (when set): `{name, numRuns, numSkips, seed, file, ms}`. `numRuns` counts executed cases only
 *   (precondition skips are reported separately and never counted). A property is identified by its unique `name`; the
 *   ledger reader keeps one row per name (max `numRuns`), so re-running a property never adds to a total.
 * A failing property is appended with `failed: true`, then the test fails with fast-check's report (seed, path,
 * counterexample), exactly as `fc.assert` would.
 */
import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import fc from 'fast-check';
import { expect } from 'vitest';

/** Run count: `P13_QUAL_RUNS` if it is a positive safe integer, else `defaultRuns`. */
export function qualRuns(defaultRuns: number): number {
  const raw = process.env['P13_QUAL_RUNS'];
  if (raw === undefined || raw === '') return defaultRuns;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : defaultRuns;
}

const seen = new Set<string>();

function claim(name: string): void {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`qual property name ${JSON.stringify(name)} must be a stable slug`);
  if (seen.has(name)) throw new Error(`qual property name ${name} is used twice in one test file`);
  seen.add(name);
}

function testFile(): string {
  const p = expect.getState().testPath;
  return p === undefined ? 'unknown' : relative(process.cwd(), p);
}

function record<Ts>(name: string, r: fc.RunDetails<Ts>, ms: number): void {
  const path = process.env['P13_QUAL_LEDGER'];
  if (path === undefined || path === '') return;
  const row = { name, numRuns: r.numRuns, numSkips: r.numSkips, seed: r.seed, file: testFile(), ms: Math.round(ms), ...(r.failed ? { failed: true } : {}) };
  appendFileSync(path, `${JSON.stringify(row)}\n`);
}

function finish<Ts>(name: string, r: fc.RunDetails<Ts>, ms: number): void {
  record(name, r, ms);
  if (r.failed) throw new Error(fc.defaultReportMessage(r) ?? `property ${name} failed`);
}

/** Synchronous `fc.assert` with ledger recording. */
export function qualAssert<Ts>(name: string, property: fc.IPropertyWithHooks<Ts>, params: fc.Parameters<Ts>): void {
  claim(name);
  const t0 = performance.now();
  const r = fc.check(property, params);
  finish(name, r, performance.now() - t0);
}

/** Asynchronous `fc.assert` with ledger recording. */
export async function qualAssertAsync<Ts>(name: string, property: fc.IAsyncPropertyWithHooks<Ts>, params: fc.Parameters<Ts>): Promise<void> {
  claim(name);
  const t0 = performance.now();
  const r = await fc.check(property, params);
  finish(name, r, performance.now() - t0);
}
