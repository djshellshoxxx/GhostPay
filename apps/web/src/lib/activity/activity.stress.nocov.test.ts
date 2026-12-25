/**
 * Stress over the activity layer: a 10,000-row fixture built through the real mappers, hundreds of filter/sort/search
 * runs over it, thousands of scope switches and snapshot-acceptance races checked against a model, and bulk formatting.
 * Bounds are deliberately generous (a 2 vCPU CI runner must not flake); they exist to catch quadratic blow-ups and leaks.
 */
import { describe, expect, it } from 'vitest';
import { buildExactAmount, describeAmount, formatCompactUnits, formatExactUnits } from './format';
import { createMapContext, rowFromReconciliationRecord, rowFromWalletAttempt, type MapContext } from './map';
import { applyActivityQuery, compareActivityRows, type ActivityQuery, type QueryOptions } from './query';
import { acceptSnapshot, switchScope, type HistorySnapshot } from './scope';
import {
  ACCOUNT, BASE_SEPOLIA, SELLER, SEPOLIA, SEPOLIA_USDC, makeRow, mulberry32, resolution, validAttempt, validRecord, without,
} from './testkit.testutil';
import { type ActivityAmount, type ActivityRow } from './types';

const SEED = Number(process.env['ACTIVITY_STRESS_SEED'] ?? 0x57e55) >>> 0;
const ROWS = 10_000;
const QUERY_RUNS = 300;
const SCOPE_OPS = 6_000;
const FORMAT_OPS = 3_000;
const TIME_BUDGET_MS = 90_000;
const HEAP_BUDGET_BYTES = 800 * 1024 * 1024;

type Rand = () => number;
const int = (rand: Rand, n: number): number => Math.floor(rand() * n);
const pick = <T,>(rand: Rand, xs: readonly T[]): T => xs[int(rand, xs.length)] as T;
const hex = (rand: Rand, bytes: number): string => `0x${Array.from({ length: bytes }, () => int(rand, 256).toString(16).padStart(2, '0')).join('')}`;

function buildFixture(rand: Rand): { ctx: MapContext; rows: ActivityRow[]; rejected: number } {
  const made = createMapContext({ scope: { sellerKeyId: SELLER, account: ACCOUNT, chainIds: [SEPOLIA, BASE_SEPOLIA] } });
  if (!made.ok) throw new Error('scope');
  const ctx = made.ctx;
  const rows: ActivityRow[] = [];
  let rejected = 0;
  const evidence = [['verified-at-scan', 'verified-router-scan'], ['pending-at-scan', 'router-scan-candidate'], ['unverified-at-scan', 'verified-router-scan'],
    ['invalidated-after-reorg', 'verified-router-scan']] as const;
  const states = ['not-found', 'pending', 'confirmed', 'reverted', 'mismatch', 'replaced', 'nonce-consumed', 'rpc-error'] as const;
  for (let i = 0; i < ROWS / 2; i += 1) {
    const [evidenceStatus, evidenceSource] = pick(rand, evidence);
    const result = rowFromReconciliationRecord(validRecord({
      chainId: pick(rand, [SEPOLIA, BASE_SEPOLIA]), transactionHash: hex(rand, 32), blockHash: hex(rand, 32), stealthAddress: hex(rand, 20), logIndex: int(rand, 50),
      asset: pick(rand, ['native', SEPOLIA_USDC, hex(rand, 20)]), amountMinorUnits: String(1 + int(rand, 2 ** 40)) + String(int(rand, 1e9)),
      blockTimestamp: String(1_600_000_000 + int(rand, 100_000_000)), recordedAt: 1_600_000_000_000 + int(rand, 1e11), evidenceStatus, evidenceSource,
      ...(rand() < 0.3 ? { invoiceDigest: hex(rand, 32) } : {}),
    }), ctx);
    if (result.ok) rows.push(result.row); else rejected += 1;
  }
  for (let i = 0; i < ROWS / 2; i += 1) {
    const submitted = rand() < 0.9;
    const base = validAttempt({
      id: `${int(rand, 2 ** 32).toString(16).padStart(8, '0')}-0000-0000-0000-${i.toString(16).padStart(12, '0')}`, chainId: pick(rand, [SEPOLIA, BASE_SEPOLIA]),
      createdAt: 1_600_000_000_000 + int(rand, 1e11), kind: pick(rand, ['payment', 'approval', 'registry', 'transaction']),
      status: submitted ? 'submitted' : 'unknown', ...(submitted ? { hash: hex(rand, 32), ...(rand() < 0.5 ? { nonce: int(rand, 500) } : {}) } : {}),
    });
    const withoutHash = submitted ? base : without(base, 'hash');
    const result = rowFromWalletAttempt(withoutHash, submitted && rand() < 0.7 ? resolution(pick(rand, states), { reorged: rand() < 0.1 }) : undefined, ctx);
    if (result.ok) rows.push(result.row); else rejected += 1;
  }
  return { ctx, rows, rejected };
}

const QUERIES: readonly { readonly q: ActivityQuery; readonly o: QueryOptions }[] = [
  { q: {}, o: {} },
  { q: {}, o: { order: 'oldest-first' } },
  { q: { directions: ['incoming'] }, o: {} },
  { q: { directions: ['outgoing'], statuses: ['submitted', 'unknown', 'pending'] }, o: {} },
  { q: { chainIds: [BASE_SEPOLIA], privacyModes: ['stealth'] }, o: { maxRows: 500 } },
  { q: { assets: ['native', SEPOLIA_USDC] }, o: {} },
  { q: { dateRange: { fromSeconds: 1_650_000_000, toSeconds: 1_680_000_000 } }, o: {} },
  { q: { dateRange: { fromSeconds: 1_650_000_000 } }, o: { dateClock: 'block' } },
  { q: { dateRange: { toSeconds: 1_650_000_000 } }, o: { dateClock: 'recorded', order: 'oldest-first' } },
  { q: { text: 'ab' }, o: {} },
  { q: { text: '0xff' }, o: { maxRows: 50 } },
  { q: { text: 'a'.repeat(130) }, o: {} },
  { q: { statuses: ['needs-reconciliation'], directions: ['incoming', 'outgoing'], dateRange: { fromSeconds: 0 } }, o: {} },
];

function assertSorted(rows: readonly ActivityRow[], order: 'newest-first' | 'oldest-first', label: string): void {
  for (let i = 1; i < rows.length; i += 1) {
    if (compareActivityRows(rows[i - 1] as ActivityRow, rows[i] as ActivityRow, order) > 0) throw new Error(`${label}: out of order at ${String(i)}`);
  }
}

describe('activity stress', () => {
  it(`handles ${String(ROWS)} rows, ${String(QUERY_RUNS)} queries, ${String(SCOPE_OPS)} scope operations and ${String(FORMAT_OPS)} format operations within bounds`, () => {
    const rand = mulberry32(SEED);
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    let operations = 0;

    // 1. Map 10,000 sources.
    const { ctx, rows, rejected } = buildFixture(rand);
    operations += ROWS;
    expect(rejected, `seed=${String(SEED)} fixture rejections`).toBe(0);
    expect(rows.length, `seed=${String(SEED)}`).toBe(ROWS);
    expect(new Set(rows.map((r) => r.id)).size, `seed=${String(SEED)} row ids unique`).toBe(ROWS);
    expect(rows.every((r) => r.scopeKey === ctx.scope.key && r.status !== 'finalized')).toBe(true);

    // 2. Repeated filter / sort / search over the full fixture, with a determinism check on a reversed copy.
    const reversed = [...rows].reverse();
    let queryRowsSeen = 0;
    for (let run = 0; run < QUERY_RUNS; run += 1) {
      const { q, o } = QUERIES[run % QUERIES.length] as (typeof QUERIES)[number];
      const out = applyActivityQuery(rows, q, o);
      operations += 1;
      const label = `seed=${String(SEED)} run=${String(run)} query=${JSON.stringify(q)}`;
      expect(out.issue, label).toBeNull();
      expect(out.totalCount, label).toBe(ROWS);
      expect(out.rows.length, label).toBeLessThanOrEqual(o.maxRows ?? 20_000);
      expect(out.matchedCount, label).toBeGreaterThanOrEqual(out.rows.length);
      assertSorted(out.rows, o.order ?? 'newest-first', label);
      queryRowsSeen += out.rows.length;
      if (run % 20 === 0) {
        const again = applyActivityQuery(reversed, q, o);
        operations += 1;
        expect(again.rows.map((r) => r.id), `${label}: permutation`).toEqual(out.rows.map((r) => r.id));
      }
    }
    expect(queryRowsSeen, `seed=${String(SEED)} queries returned rows`).toBeGreaterThan(QUERY_RUNS * 100);

    // 3. Scope switching and snapshot acceptance races, checked against a model.
    const scopes = ['scope-a', 'scope-b', 'scope-c', 'scope-d'];
    const pools = new Map(scopes.map((s) => [s, Array.from({ length: 400 }, (_, i) => makeRow({ id: `${s}:${String(i)}`, scopeKey: s }))]));
    let shown: HistorySnapshot = { scopeKey: 'scope-a', generation: 0, rows: [] };
    let minted = 0;
    const inFlight: HistorySnapshot[] = [];
    let acceptedCount = 0;
    let staleCount = 0;
    let crossScope = 0;
    for (let op = 0; op < SCOPE_OPS; op += 1) {
      operations += 1;
      const label = `seed=${String(SEED)} scope op=${String(op)}`;
      const roll = rand();
      if (roll < 0.15) {
        minted += 1;
        const result = switchScope(shown, pick(rand, scopes), minted);
        expect(result.accepted, label).toBe(true);
        if (result.accepted) shown = result.snapshot;
        // Every result already in flight is now older than the shown snapshot, whatever scope it was for.
      } else if (roll < 0.6 || inFlight.length === 0) {
        minted += 1;
        const scope = pick(rand, scopes);
        inFlight.push({ scopeKey: scope, generation: minted, rows: (pools.get(scope) as ActivityRow[]).slice(0, 1 + int(rand, 400)) });
      } else {
        // Half the time the newest request lands (the common case); otherwise any in-flight result lands out of order.
        const incoming = inFlight.splice(rand() < 0.5 ? inFlight.length - 1 : int(rand, inFlight.length), 1)[0] as HistorySnapshot;
        const expected = incoming.scopeKey === shown.scopeKey && incoming.generation > shown.generation;
        const result = acceptSnapshot(shown, incoming);
        expect(result.accepted, `${label}: model says ${String(expected)}`).toBe(expected);
        if (result.accepted) { shown = result.snapshot; acceptedCount += 1; }
        else if (incoming.scopeKey !== shown.scopeKey) crossScope += 1;
        else staleCount += 1;
      }
      expect(shown.rows.every((r) => r.scopeKey === shown.scopeKey), `${label}: another scope's rows are displayed`).toBe(true);
    }
    expect(acceptedCount, `seed=${String(SEED)} accepted`).toBeGreaterThan(100);
    expect(crossScope, `seed=${String(SEED)} cross-scope rejections`).toBeGreaterThan(100);
    expect(staleCount, `seed=${String(SEED)} stale rejections`).toBeGreaterThan(10);

    // 4. Bulk formatting of random amounts.
    for (let i = 0; i < FORMAT_OPS; i += 1) {
      operations += 1;
      let value = 0n;
      for (let k = 0; k < 1 + int(rand, 9); k += 1) value = (value << 30n) | BigInt(int(rand, 2 ** 30));
      const decimals = int(rand, 37);
      const exact = formatExactUnits(value, decimals);
      const compact = formatCompactUnits(value, decimals);
      const amount: ActivityAmount = { kind: 'exact', ...(buildExactAmount(value, decimals, 'TKN') as object) } as ActivityAmount;
      expect(exact, `seed=${String(SEED)} format op=${String(i)}`).toBeDefined();
      expect(compact, `seed=${String(SEED)} format op=${String(i)}`).toBeDefined();
      expect(JSON.stringify(describeAmount(amount, { masked: true })), `seed=${String(SEED)} mask op=${String(i)}`).not.toMatch(/\p{Nd}/u);
    }

    const elapsed = performance.now() - started;
    const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
    process.stdout.write(`activity stress: seed=${String(SEED)} operations=${String(operations)} elapsedMs=${String(Math.round(elapsed))} heapGrowthMB=${String(Math.round(heapGrowth / 1048576))}\n`);
    expect(operations, `seed=${String(SEED)}`).toBeGreaterThanOrEqual(10_000);
    expect(elapsed, `seed=${String(SEED)} total time`).toBeLessThan(TIME_BUDGET_MS);
    expect(heapGrowth, `seed=${String(SEED)} heap growth`).toBeLessThan(HEAP_BUDGET_BYTES);
  }, 180_000);
});
