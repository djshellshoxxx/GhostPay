/**
 * Audit fuzz/stress plumbing (2026-12-09 audit campaign; test-only, excluded from coverage by `*.testutil.ts`).
 *
 * - `auditRuns(defaultRuns, 'cheap' | 'heavy')`: the CI default, or `P13_AUDIT_RUNS` (cheap pure properties) /
 *   `P13_AUDIT_RUNS_HEAVY` (stateful, crypto, concurrency properties; falls back to `P13_AUDIT_RUNS`). A set but
 *   malformed value throws, so a typo never silently becomes a small run.
 * - `auditAssert` / `auditAssertAsync`: `fc.check` with a fixed seed; appends one JSON row per property to the file
 *   named by `P13_AUDIT_LEDGER` (name, file, numRuns = executed cases only, numSkips, seed, ms, failed) and then fails
 *   the test with fast-check's report, exactly as `fc.assert` would.
 * Synthetic data only; nothing here touches a network.
 */
import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import fc from 'fast-check';
import { expect } from 'vitest';

/** Fixed seed of every audit property (distinct from the qualification seed 20261209). */
export const AUDIT_SEED = 1_209_2026;

function envInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`${name} must be a positive decimal integer`);
  return Number(raw);
}

/** Run count for one property. */
export function auditRuns(defaultRuns: number, weight: 'cheap' | 'heavy' = 'cheap'): number {
  const heavy = weight === 'heavy' ? envInt('P13_AUDIT_RUNS_HEAVY') : undefined;
  return heavy ?? envInt('P13_AUDIT_RUNS') ?? defaultRuns;
}

/** Test timeout (ms) scaled with the run count: `perRunMs` per case, at least 60 s. */
export function auditTimeout(runs: number, perRunMs: number): number {
  return Math.max(60_000, Math.ceil(runs * perRunMs) + 30_000);
}

const seen = new Set<string>();
function claim(name: string): void {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`audit property name ${JSON.stringify(name)} must be a slug`);
  if (seen.has(name)) throw new Error(`audit property name ${name} used twice in one file`);
  seen.add(name);
}

function testFile(): string {
  const p = expect.getState().testPath;
  return p === undefined ? 'unknown' : relative(process.cwd(), p);
}

/** Appends a free-form measurement row (stress wall times, memory) to the ledger. */
export function auditNote(name: string, data: Record<string, unknown>): void {
  const path = process.env['P13_AUDIT_LEDGER'];
  if (path === undefined || path === '') return;
  appendFileSync(path, `${JSON.stringify({ kind: 'note', name, file: testFile(), ...data })}\n`);
}

function finish<Ts>(name: string, r: fc.RunDetails<Ts>, ms: number): void {
  const path = process.env['P13_AUDIT_LEDGER'];
  if (path !== undefined && path !== '') {
    const row = { kind: 'property', name, file: testFile(), numRuns: r.numRuns, numSkips: r.numSkips, seed: r.seed, ms: Math.round(ms), failed: r.failed };
    appendFileSync(path, `${JSON.stringify(row)}\n`);
  }
  if (r.failed) {
    const cause = r.errorInstance instanceof Error ? r.errorInstance.message : String(r.errorInstance);
    throw new Error(`${fc.defaultReportMessage(r) ?? `property ${name} failed`}\nCause: ${cause.slice(0, 2000)}`);
  }
}

export function auditAssert<Ts>(name: string, property: fc.IPropertyWithHooks<Ts>, numRuns: number, extra: Partial<fc.Parameters<Ts>> = {}): void {
  claim(name);
  const t0 = performance.now();
  const r = fc.check(property, { seed: AUDIT_SEED, numRuns, ...extra });
  finish(name, r, performance.now() - t0);
}

export async function auditAssertAsync<Ts>(
  name: string,
  property: fc.IAsyncPropertyWithHooks<Ts>,
  numRuns: number,
  extra: Partial<fc.Parameters<Ts>> = {},
): Promise<void> {
  claim(name);
  const t0 = performance.now();
  const r = await fc.check(property, { seed: AUDIT_SEED, numRuns, ...extra });
  finish(name, r, performance.now() - t0);
}
