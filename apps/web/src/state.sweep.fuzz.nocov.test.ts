import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttemptLockManager } from './lib/duplicateAttemptJournal';
import type { SweepLock } from './lib/sweep';
import { isUnresolvedSweepLock, parseSweepJournal, SWEEP_JOURNAL_KEY, sweepAttemptKey } from './lib/sweepAttemptJournal';
import { createSweepOrigin, type SweepOrigin, type SweepTab } from './test/sweepTabs';

/*
 * FABLE-P1 seeded model fuzz and stress for the sweep journal (lightweight; not a production qualification).
 * Several tabs (some with lagging localStorage views that ignore other tabs' writes and events) run random
 * concurrent bursts of begin / re-sign / resolve / abandon / refresh, with mirror tampering, storage events and
 * injected unreachable-store failures. After every burst the authoritative snapshot is checked:
 *   I1 linearizable admission: per key, at most one fresh begin of a burst fulfils, and none while the snapshot
 *      before the burst held an unresolved lock for that key;
 *   I2 no lost update: an unresolved lock in the snapshot before a burst is still there afterwards unless an operation
 *      of that burst targeted its key;
 *   I3 a fulfilled begin is in the snapshot right after its burst unless a later operation of the burst replaced it;
 *   I4 an unreachable-store failure writes nothing.
 * Seeds: SWEEP_FUZZ_SEED (default below) and SWEEP_FUZZ_RUNS scenarios; a failing case prints its seed.
 * A mutation control runs the same model without mutual exclusion and must be caught.
 */

const SEED = Number(process.env['SWEEP_FUZZ_SEED'] ?? 0x5eed_0f1b);
const RUNS = Number(process.env['SWEEP_FUZZ_RUNS'] ?? 40);
const OWNERS = ['0x5555555555555555555555555555555555555555', '0x6666666666666666666666666666666666666666', '0x7777777777777777777777777777777777777777'] as const;
const CHAIN = 84532;
const STATUSES: SweepLock['status'][] = ['included', 'reverted', 'expired', 'refused', 'replaced'];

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

interface Violation { readonly seed: number; readonly step: number; readonly what: string }
/** Executed operation counts per kind (reported, so the campaign size is evidence rather than a nominal target). */
const counts = new Map<string, number>();

type Op =
  | { readonly kind: 'begin'; readonly tab: number; readonly lock: SweepLock; readonly resign: boolean }
  | { readonly kind: 'resolve'; readonly tab: number; readonly owner: string; readonly status: SweepLock['status'] }
  | { readonly kind: 'abandon'; readonly tab: number; readonly owner: string }
  | { readonly kind: 'refresh'; readonly tab: number }
  | { readonly kind: 'event'; readonly tab: number }
  | { readonly kind: 'tamper'; readonly garbage: boolean };

const keyOf = (owner: string): string => sweepAttemptKey(CHAIN, owner);

async function snapshotLocks(origin: SweepOrigin): Promise<readonly SweepLock[] | undefined> {
  try {
    return parseSweepJournal((await origin.readSnapshot()) ?? null);
  } catch {
    return undefined; // a malformed snapshot is checked by the deterministic tests, not here
  }
}

/** Runs one seeded scenario; returns the invariant violations found. */
async function scenario(seed: number, opts: { readonly mutantNoLock?: boolean; readonly steps?: number } = {}): Promise<Violation[]> {
  const rnd = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const origin = createSweepOrigin({ fastIndexedDb: true });
  vi.stubGlobal('indexedDB', origin.indexedDB);
  const violations: Violation[] = [];
  let unreachable = false;
  const passthrough: AttemptLockManager = { request: (_name, cb) => cb() };
  const locks = (): AttemptLockManager => {
    if (unreachable) throw new Error('no Web Locks');
    return opts.mutantNoLock === true ? passthrough : origin.locks;
  };
  const tabs: SweepTab[] = Array.from({ length: 2 + Math.floor(rnd() * 2) }, () => origin.openTab({ lagging: rnd() < 0.4, locks }));
  for (const t of tabs) await t.store.refresh();
  const owned = new Map<string, SweepLock>(); // last lock each (tab, owner) committed, for abandon
  let hashCounter = 1;
  const hash = (): `0x${string}` => `0x${(hashCounter++).toString(16).padStart(64, '0')}`;

  const steps = opts.steps ?? 6;
  for (let step = 0; step < steps; step += 1) {
    unreachable = rnd() < 0.08;
    const burst: Op[] = [];
    const size = 1 + Math.floor(rnd() * 3);
    for (let i = 0; i < size; i += 1) {
      const tab = Math.floor(rnd() * tabs.length);
      const owner = pick(OWNERS);
      const r = rnd();
      if (r < 0.45) {
        const held = tabs[tab]!.store.get(CHAIN, owner);
        const resign = held !== undefined && held.status === 'unknown-after-handoff' && held.order === undefined && held.nonce !== undefined && rnd() < 0.3;
        const lock: SweepLock = rnd() < 0.5 && !resign
          ? { chainId: CHAIN, owner, order: { relayer: '0x2222222222222222222222222222222222222222', nonce: BigInt(hashCounter++), deadline: 1_800_000_000 }, status: 'unknown-after-handoff' }
          : { chainId: CHAIN, owner, nonce: resign ? held.nonce : Math.floor(rnd() * 4), expectedHash: hash(), status: 'unknown-after-handoff' };
        burst.push({ kind: 'begin', tab, lock, resign });
      } else if (r < 0.65) burst.push({ kind: 'resolve', tab, owner, status: pick(STATUSES) });
      else if (r < 0.75) burst.push({ kind: 'abandon', tab, owner });
      else if (r < 0.85) burst.push({ kind: 'refresh', tab });
      else if (r < 0.95) burst.push({ kind: 'event', tab });
      else burst.push({ kind: 'tamper', garbage: rnd() < 0.3 });
    }
    const before = await snapshotLocks(origin);
    const beforeText = await origin.readSnapshot();
    const targeted = new Set<string>();
    for (const op of burst) {
      if (op.kind === 'begin') targeted.add(keyOf(op.lock.owner));
      if (op.kind === 'resolve' || op.kind === 'abandon') targeted.add(keyOf(op.owner));
    }
    for (const op of burst) counts.set(op.kind + (unreachable ? ':unreachable' : ''), (counts.get(op.kind + (unreachable ? ':unreachable' : '')) ?? 0) + 1);
    const results = await Promise.allSettled(burst.map(async (op) => {
      const t = op.kind === 'tamper' ? undefined : tabs[op.tab]!;
      switch (op.kind) {
        case 'begin': {
          const replaces = op.resign ? t!.store.get(CHAIN, op.lock.owner) : undefined;
          const lock = await t!.store.begin(op.lock, replaces);
          owned.set(`${String(op.tab)}:${keyOf(op.lock.owner)}`, lock);
          return lock;
        }
        case 'resolve': {
          const from = t!.store.get(CHAIN, op.owner);
          return from === undefined ? 'none' : t!.store.resolve(from, { ...from, status: op.status });
        }
        case 'abandon': {
          const lock = owned.get(`${String(op.tab)}:${keyOf(op.owner)}`);
          return lock === undefined ? undefined : t!.store.abandon(lock);
        }
        case 'refresh': return t!.store.refresh();
        case 'event': t!.deliver(SWEEP_JOURNAL_KEY); return undefined;
        case 'tamper':
          origin.shared.set(SWEEP_JOURNAL_KEY, op.garbage ? '{not json' : '[]');
          return undefined;
      }
    }));
    for (const t of tabs) await t.store.refresh();
    const after = await snapshotLocks(origin);
    const fail = (what: string): void => { violations.push({ seed, step, what }); };

    if (unreachable && (await origin.readSnapshot()) !== beforeText) fail('I4 unreachable store wrote');
    if (before !== undefined && after !== undefined) {
      // I1: fresh (non re-sign) begins per key.
      const fresh = new Map<string, number>();
      burst.forEach((op, i) => {
        if (op.kind !== 'begin' || op.resign || results[i]!.status !== 'fulfilled') return;
        const k = keyOf(op.lock.owner);
        fresh.set(k, (fresh.get(k) ?? 0) + 1);
      });
      for (const [k, n] of fresh) {
        const held = before.find((l) => keyOf(l.owner) === k);
        const blockedBefore = held !== undefined && isUnresolvedSweepLock(held);
        const resolvedInBurst = burst.some((op) => (op.kind === 'resolve' || op.kind === 'abandon') && keyOf(op.owner) === k);
        if (n > 1 && !resolvedInBurst) fail(`I1 ${String(n)} fresh admissions for ${k}`);
        if (blockedBefore && !resolvedInBurst) fail(`I1 admission over an unresolved lock for ${k}`);
      }
      // I2: no lost update for untargeted keys.
      for (const l of before) {
        if (!isUnresolvedSweepLock(l) || targeted.has(keyOf(l.owner))) continue;
        if (!after.some((a) => keyOf(a.owner) === keyOf(l.owner) && isUnresolvedSweepLock(a))) fail(`I2 lost unresolved lock ${keyOf(l.owner)}`);
      }
      // I3: a fulfilled begin is present unless another op of the burst touched its key.
      burst.forEach((op, i) => {
        if (op.kind !== 'begin' || results[i]!.status !== 'fulfilled') return;
        const k = keyOf(op.lock.owner);
        const others = burst.filter((o, j) => j !== i && ((o.kind === 'begin' && keyOf(o.lock.owner) === k) || ((o.kind === 'resolve' || o.kind === 'abandon') && keyOf(o.owner) === k)));
        if (others.length === 0 && !after.some((a) => keyOf(a.owner) === k)) fail(`I3 admitted lock missing for ${k}`);
      });
    }
    // Clear latched tabs so the scenario keeps exercising admission.
    for (const t of tabs) if (t.store.isBroken()) await t.store.discard();
  }
  return violations;
}

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('FABLE-P1 seeded model fuzz (lightweight)', () => {
  it(`holds I1-I4 for ${String(RUNS)} seeded multi-tab scenarios (seed ${String(SEED)})`, async () => {
    const all: Violation[] = [];
    for (let i = 0; i < RUNS; i += 1) all.push(...await scenario(SEED + i));
    if (all.length > 0) console.error('sweep journal fuzz violations', all.slice(0, 5));
    console.info('sweep journal fuzz', JSON.stringify({ seed: SEED, runs: RUNS, ops: Object.fromEntries([...counts].sort()) }));
    expect(all).toEqual([]);
  }, 600_000);

  it('mutation control: the same model without the Web Lock is caught', async () => {
    let found: Violation[] = [];
    for (let i = 0; i < RUNS && found.length === 0; i += 1) found = await scenario(SEED + i, { mutantNoLock: true, steps: 10 });
    expect(found.length).toBeGreaterThan(0);
  }, 600_000);
});

describe('FABLE-P1 stress (lightweight)', () => {
  it('100 concurrent same-key begins from 4 tabs admit exactly one per round, 25 rounds', async () => {
    const origin = createSweepOrigin({ fastIndexedDb: true });
    vi.stubGlobal('indexedDB', origin.indexedDB);
    const tabs = Array.from({ length: 4 }, (_, i) => origin.openTab({ lagging: i % 2 === 1 }));
    for (const t of tabs) await t.store.refresh();
    let n = 1;
    for (let round = 0; round < 25; round += 1) {
      const results = await Promise.allSettled(tabs.map((t) => t.store.begin({ chainId: CHAIN, owner: OWNERS[0], nonce: round, expectedHash: `0x${(n++).toString(16).padStart(64, '0')}`, status: 'unknown-after-handoff' })));
      const won = results.filter((r) => r.status === 'fulfilled');
      expect(won).toHaveLength(1);
      const lock = (won[0] as PromiseFulfilledResult<SweepLock>).value;
      const owner = tabs[results.indexOf(won[0]!)]!;
      expect(await owner.store.resolve(lock, { ...lock, status: 'included' })).toBe('recorded');
      for (const t of tabs) if (t.store.isBroken()) await t.store.discard();
    }
  }, 600_000);

  it('100 interruption cycles: a mirror write killed after the commit always leaves the lock blocking after reload', async () => {
    const origin = createSweepOrigin({ fastIndexedDb: true });
    vi.stubGlobal('indexedDB', origin.indexedDB);
    for (let cycle = 0; cycle < 100; cycle += 1) {
      const tab = origin.openTab();
      await tab.store.refresh();
      tab.storage.setItem = () => { throw new Error('killed'); };
      const lock: SweepLock = { chainId: CHAIN, owner: OWNERS[cycle % 3]!, nonce: cycle, expectedHash: `0x${(cycle + 1).toString(16).padStart(64, '0')}`, status: 'unknown-after-handoff' };
      await expect(tab.store.begin(lock)).rejects.toThrow();
      const reloaded = origin.openTab();
      await reloaded.store.refresh();
      expect(reloaded.store.get(CHAIN, lock.owner)).toEqual(lock);
      await expect(reloaded.store.begin({ ...lock, expectedHash: `0x${'f'.repeat(64)}` })).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
      expect(await reloaded.store.resolve(lock, { ...lock, status: 'included' })).toBe('recorded');
    }
  }, 600_000);
});
