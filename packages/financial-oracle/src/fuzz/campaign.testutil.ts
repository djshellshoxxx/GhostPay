// Seeded campaign runner: scales budgets, records actual counts/runtime/memory, and preserves failing seeds.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { ORACLE_MAX_GROSS, ORACLE_MAX_NET } from '../oracle/router.js';
import { UINT256_MAX } from '../oracle/spec.js';

/** FIN_ORACLE_SCALE=1 runs the full mission budgets; the default keeps `npm test` fast (2 %). */
export const SCALE: number = (() => {
  const raw = process.env['FIN_ORACLE_SCALE'];
  if (raw === undefined || raw === '') return 0.02;
  if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(raw)) throw new Error('FIN_ORACLE_SCALE must be a plain decimal');
  return Number(raw);
})();

/** Base seed; each campaign derives its own so runs are reproducible one by one. */
export const BASE_SEED: number = Number.parseInt(process.env['FIN_ORACLE_SEED'] ?? '20261209', 10);

export function runs(fullBudget: number): number {
  return Math.max(200, Math.round(fullBudget * SCALE));
}

export interface CampaignRecord {
  readonly campaign: string;
  readonly seed: number;
  readonly numRuns: number;
  readonly ms: number;
  readonly rssMb: number;
  readonly ok: boolean;
  readonly counterexample?: string;
}

/** Runs one fast-check property and appends a JSON line to $FIN_ORACLE_EVIDENCE_DIR/campaigns.jsonl. */
export function campaign<T>(name: string, seedOffset: number, fullBudget: number, arb: fc.Arbitrary<T>, check: (v: T) => void): CampaignRecord {
  const seed = BASE_SEED + seedOffset;
  const numRuns = runs(fullBudget);
  const t0 = process.hrtime.bigint();
  const res = fc.check(fc.property(arb, (v) => {
    check(v);
  }), { seed, numRuns, endOnFailure: false });
  const ms = Number((process.hrtime.bigint() - t0) / 1_000_000n);
  const rec: CampaignRecord = {
    campaign: name,
    seed,
    numRuns: res.numRuns,
    ms,
    rssMb: Math.round(process.memoryUsage().rss / 1_048_576),
    ok: !res.failed,
    ...(res.failed ? { counterexample: fc.stringify(res.counterexample) } : {}),
  };
  const dir = process.env['FIN_ORACLE_EVIDENCE_DIR'];
  if (dir !== undefined && dir !== '') {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'campaigns.jsonl'), `${JSON.stringify(rec)}\n`);
  }
  if (res.failed) throw new Error(`${name} failed (seed ${seed}, path ${res.counterexamplePath ?? '?'}): ${rec.counterexample ?? ''}\n${String(res.errorInstance)}`);
  return rec;
}

const around = (centre: bigint, span: bigint): fc.Arbitrary<bigint> => fc.bigInt({ min: centre - span < 0n ? 0n : centre - span, max: centre + span });

/** Gross amounts biased toward fee transitions, decimal powers and the overflow bound. */
export const grossArb: fc.Arbitrary<bigint> = fc.oneof(
  { arbitrary: fc.bigInt({ min: 0n, max: 2_000n }), weight: 3 },
  { arbitrary: fc.tuple(fc.bigInt({ min: 0n, max: 10n ** 30n }), fc.bigInt({ min: -3n, max: 3n })).map(([k, d]) => (400n * k + d < 0n ? 0n : 400n * k + d)), weight: 3 },
  { arbitrary: fc.tuple(fc.integer({ min: 0, max: 77 }), fc.bigInt({ min: -2n, max: 2n })).map(([e, d]) => (10n ** BigInt(e) + d < 0n ? 0n : 10n ** BigInt(e) + d)), weight: 2 },
  { arbitrary: around(ORACLE_MAX_GROSS, 1_000n), weight: 2 },
  { arbitrary: fc.bigInt({ min: 0n, max: UINT256_MAX }), weight: 3 },
  { arbitrary: fc.bigInt({ min: UINT256_MAX - 1_000n, max: UINT256_MAX + 1_000n }), weight: 1 },
);

/** Net amounts biased toward multiples of 399 and the representable maximum. */
export const netArb: fc.Arbitrary<bigint> = fc.oneof(
  { arbitrary: fc.bigInt({ min: 0n, max: 2_000n }), weight: 3 },
  { arbitrary: fc.tuple(fc.bigInt({ min: 0n, max: 10n ** 30n }), fc.bigInt({ min: -3n, max: 3n })).map(([k, d]) => (399n * k + d < 0n ? 0n : 399n * k + d)), weight: 3 },
  { arbitrary: around(ORACLE_MAX_NET, 1_000n), weight: 2 },
  { arbitrary: fc.bigInt({ min: 0n, max: UINT256_MAX }), weight: 3 },
  { arbitrary: fc.bigInt({ min: UINT256_MAX - 10n, max: UINT256_MAX + 10n }), weight: 1 },
);
