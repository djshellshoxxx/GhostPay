/**
 * Seeded, bounded fuzz of SyncedPool.append, the parser boundary for decoded pool logs.
 * Each step builds a random batch, optionally corrupts it, and compares the result with an independent oracle:
 * an invalid batch must throw PoolSdkError and leave the mirror unchanged; a valid one must be stored in chain order.
 * The seeds are the regression record; add minimized failing seeds, never replace existing ones.
 */
import { describe, expect, it } from 'vitest';
import { PoolSdkError } from './errors.js';
import { SNARK_SCALAR_FIELD } from './field.js';
import type { PoolEvt } from './sync.js';
import { SyncedPool } from './sync.js';
import { POOL, foreignDeposit, wd } from './fixtures.testutil.js';

const SEEDS = [0x5f0c0001, 0x5f0c0002, 0x5f0c0003, 0x0dd5eed5, 0x00816816];
const STEPS = 60;

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Mutable = { -readonly [K in keyof PoolEvt]: unknown } & Record<string, unknown>;

/** Independent validity oracle; deliberately does not call SDK helpers. */
function valid(batch: readonly Record<string, unknown>[], last: bigint, toBlock: bigint): boolean {
  const seen = new Set<string>();
  const inField = (x: unknown): boolean => typeof x === 'bigint' && x >= 0n && x < SNARK_SCALAR_FIELD;
  for (const e of batch) {
    const b = e['blockNumber'];
    const li = e['logIndex'];
    if (typeof b !== 'bigint' || b <= last || b > toBlock) return false;
    if (typeof li !== 'number' || !Number.isSafeInteger(li) || li < 0) return false;
    const key = `${b}:${li}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (e['kind'] === 'deposit' && !inField(e['commitment'])) return false;
    if (e['kind'] === 'withdraw' && !inField(e['newCommitment'])) return false;
    if (e['kind'] === 'ragequit' && !(inField(e['commitment']) && inField(e['label']) && inField(e['value']))) return false;
  }
  return true;
}

describe.each(SEEDS)('seeded append fuzz %#', (seed) => {
  it('rejects invalid batches atomically and stores valid ones in chain order', () => {
    const rnd = prng(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const s = new SyncedPool(31337, POOL, 1n);
    let accepted = 0;
    let rejected = 0;
    let n = 1;
    for (let step = 0; step < STEPS; step++) {
      const last = s.lastBlock;
      const toBlock = last + 1n + BigInt(Math.floor(rnd() * 3));
      const batch: Mutable[] = [];
      const size = Math.floor(rnd() * 4);
      for (let i = 0; i < size; i++) {
        const block = last + 1n + BigInt(Math.floor(rnd() * Number(toBlock - last)));
        const base = foreignDeposit(n++, block);
        const kind = pick(['deposit', 'withdraw', 'ragequit'] as const);
        const e: PoolEvt = kind === 'deposit' ? base
          : kind === 'withdraw' ? wd(BigInt(90000 + n), 1n, BigInt(70000 + n), block, base.logIndex)
            : { ...base, kind: 'ragequit' };
        batch.push({ ...e });
      }
      if (batch.length > 0 && rnd() < 0.5) {
        const target = pick(batch);
        const mutation = pick(['dupPosition', 'numberBlock', 'lowBlock', 'highBlock', 'logIndex', 'field'] as const);
        if (mutation === 'dupPosition') batch.push({ ...target });
        else if (mutation === 'numberBlock') target['blockNumber'] = Number(target['blockNumber']);
        else if (mutation === 'lowBlock') target['blockNumber'] = last;
        else if (mutation === 'highBlock') target['blockNumber'] = toBlock + 1n;
        else if (mutation === 'logIndex') target['logIndex'] = pick([-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, 1n, '1']);
        else {
          const k = target['kind'] === 'deposit' ? 'commitment' : target['kind'] === 'withdraw' ? 'newCommitment' : pick(['commitment', 'label', 'value']);
          target[k] = SNARK_SCALAR_FIELD + BigInt(Math.floor(rnd() * 3));
        }
      }
      const before = { events: [...s.events], size: s.tree.size, root: s.tree.root(), last: s.lastBlock };
      const ok = valid(batch, last, toBlock);
      if (ok) {
        s.append(batch as unknown as PoolEvt[], toBlock);
        accepted++;
        expect(s.lastBlock).toBe(toBlock);
        expect(s.events.length).toBe(before.events.length + batch.length);
        expect(s.tree.size).toBe(before.size + batch.filter((e) => e['kind'] !== 'ragequit').length);
      } else {
        expect(() => s.append(batch as unknown as PoolEvt[], toBlock)).toThrow(PoolSdkError);
        rejected++;
        expect(s.events).toEqual(before.events);
        expect(s.tree.size).toBe(before.size);
        expect(s.tree.root()).toBe(before.root);
        expect(s.lastBlock).toBe(before.last);
      }
      // Stored order is strictly increasing by (block, logIndex).
      for (let i = 1; i < s.events.length; i++) {
        const a = s.events[i - 1] as PoolEvt;
        const b = s.events[i] as PoolEvt;
        expect(a.blockNumber < b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex < b.logIndex)).toBe(true);
      }
    }
    // Both branches must actually be exercised for the seed to count.
    expect(accepted).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
  });
});
