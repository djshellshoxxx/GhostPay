import { createHash } from 'node:crypto';
import fc from 'fast-check';

function bounded(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  const n = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error('QUALIFICATION_BUDGET_INVALID');
  return n;
}
export const BUDGET = Object.freeze({
  cases: bounded('GP_QUAL_CASES', 32, 4096),
  stress: bounded('GP_QUAL_STRESS', 16, 512),
  schedules: bounded('GP_QUAL_SCHEDULES', 16, 1024),
});
export const SEED = process.env.GP_QUAL_SEED ?? 'ghostpay-qualification-20261201';
if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(SEED)) throw new Error('QUALIFICATION_SEED_INVALID');
export function propertyOptions(label: string) {
  return { seed: createHash('sha256').update(`${SEED}:${label}`).digest().readInt32BE(0), numRuns: BUDGET.cases,
    verbose: 0 as const };
}
export function samples<T>(label: string, arbitrary: fc.Arbitrary<T>, count = BUDGET.stress): T[] {
  if (!Number.isSafeInteger(count) || count < 1 || count > 4096) throw new Error('QUALIFICATION_BUDGET_INVALID');
  return fc.sample(arbitrary, { seed: propertyOptions(label).seed, numRuns: count });
}
export { fc };
