import { afterAll, describe, expect, it } from 'vitest';
import { SecretBox, SecretBoxError, assertNoSecretBox } from './secretBox.js';
import { SecretScope, withScope, withScopeAsync } from './scope.js';

// Bounded stress: allocation/access/disposal cycles and asynchronous cleanup/rejection sequences.
// Reproduce with SECRETBOX_FUZZ_SEED=<seed>. Counts are asserted and printed for the handoff.
const SEED = Number(process.env['SECRETBOX_FUZZ_SEED'] ?? 20261209);
const CYCLES = 5_000;
const ASYNC_SEQUENCES = 1_000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const zero = (b: Uint8Array): boolean => b.every((x) => x === 0);
const code = async (fn: () => unknown): Promise<string | undefined> => {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return e instanceof SecretBoxError ? e.code : `other:${e instanceof Error ? e.name : typeof e}`;
  }
};

const done = { cycles: 0, asyncSequences: 0 };
afterAll(() => console.log(`SECRETBOX_STRESS_SUMMARY ${JSON.stringify({ seed: SEED, ...done })}`));

describe(`bounded allocation, access and disposal cycles (seed ${SEED})`, () => {
  it(`${CYCLES} cycles: every view handed out by use()/useAsync() is zeroed and no disposed box is usable`, async () => {
    const rng = mulberry32(SEED + 1);
    const leftovers: Uint8Array[] = [];
    for (let i = 0; i < CYCLES; i++) {
      const ctx = `seed=${SEED} cycle=${i}`;
      const len = rng() < 0.02 ? 65_536 : 1 + Math.floor(rng() * 128);
      const via = Math.floor(rng() * 3);
      const secret = new Uint8Array(len);
      for (let j = 0; j < len; j++) secret[j] = 1 + Math.floor(rng() * 255);
      const box = via === 0 ? SecretBox.copyOf(secret.slice()) : via === 1 ? SecretBox.random(len, { rng: { getRandomValues: (x) => { (x as unknown as Uint8Array).set(secret); return x; } } }) : withScope((s) => s.keep(s.box(secret.slice(), 'cyc')));
      expect(box.equals(secret), ctx).toBe(true);
      box.use((v) => { leftovers.push(v); });
      await box.useAsync((v) => { leftovers.push(v); return Promise.resolve(); });
      expect(SecretBox.isSecretBox(box)).toBe(true);
      assertNoSecretBox({ ok: [1, 2, 3] });
      if (rng() < 0.5) {
        const t = box.take();
        expect(t.length, ctx).toBe(len);
        t.fill(0);
      } else box.dispose();
      expect(box.disposed, ctx).toBe(true);
      expect(await code(() => box.use(() => 0)), ctx).toBe('DISPOSED');
      done.cycles++;
    }
    expect(done.cycles).toBe(CYCLES);
    expect(leftovers.every(zero), 'a lent copy was left live').toBe(true);
  });
});

describe(`known defect probe (informational, never fails; see handoff)`, () => {
  it('records whether withScope() leaves a rejecting promise unhandled (repair owned by open PR #914)', async () => {
    const seen: unknown[] = [];
    const h = (r: unknown): void => { seen.push(r); };
    process.on('unhandledRejection', h);
    try {
      expect(await code(() => withScope(() => Promise.reject(new Error('probe'))))).toBe('ASYNC_IN_SYNC_USE');
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      process.off('unhandledRejection', h);
    }
    console.log(`SECRETBOX_KNOWN_DEFECT_PROBE ${JSON.stringify({ withScopeRejectionUnhandledEvents: seen.length, defectPresent: seen.length > 0 })}`);
  });
});

describe(`asynchronous cleanup and rejection sequences (seed ${SEED})`, () => {
  it(`${ASYNC_SEQUENCES} sequences zero the views they handed out and raise no unhandled rejection (use, useAsync, withScopeAsync, resolving withScope)`, async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown): void => { unhandled.push(r); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const rng = mulberry32(SEED + 2);
      const lents: Uint8Array[] = [];
      for (let i = 0; i < ASYNC_SEQUENCES; i++) {
        const ctx = `seed=${SEED} seq=${i}`;
        const box = SecretBox.copyOf(Uint8Array.of(1 + (i % 250), 2, 3, 4, 5, 6, 7, 8));
        const kind = Math.floor(rng() * 7);
        const delay = Math.floor(rng() * 3);
        const wait = (): Promise<void> => new Promise((r) => setTimeout(r, delay));
        if (kind === 0) expect(await code(() => box.use(async (v) => { lents.push(v); await wait(); throw new Error('r'); })), ctx).toBe('ASYNC_IN_SYNC_USE');
        else if (kind === 1) expect(await code(() => box.useAsync(async (v) => { lents.push(v); await wait(); throw new RangeError('r'); })), ctx).toBe('other:RangeError');
        else if (kind === 2) expect(await code(() => box.useAsync((v) => { lents.push(v); throw new TypeError('sync'); })), ctx).toBe('other:TypeError');
        else if (kind === 3) {
          const p = box.useAsync(async (v) => { lents.push(v); await wait(); return 1; });
          box.dispose();
          expect(await p, ctx).toBe(1);
        } else if (kind === 4) {
          let t: Uint8Array | undefined;
          expect(await code(() => withScopeAsync(async (s) => { t = s.track(new Uint8Array(4).fill(9)); s.box(new Uint8Array(4).fill(8)); await wait(); throw new Error('scope'); })), ctx).toBe('other:Error');
          lents.push(t!);
        } else if (kind === 5) {
          // Resolving promise on purpose: withScope() leaks the REJECTION of a rejecting promise as an unhandled
          // rejection on current main (confirmed defect, repair owned by open PR #914; see the handoff).
          let t: Uint8Array | undefined;
          expect(await code(() => withScope((s) => { t = s.track(new Uint8Array(4).fill(7)); return Promise.resolve(1); })), ctx).toBe('ASYNC_IN_SYNC_USE');
          lents.push(t!);
        } else {
          const s = new SecretScope();
          const t = s.track(new Uint8Array(4).fill(6));
          const closer = (async () => { await wait(); s.close(); })();
          await closer;
          s.close();
          lents.push(t);
        }
        box.dispose();
        done.asyncSequences++;
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled, 'unhandled rejections').toEqual([]);
      expect(lents.every(zero), 'a temporary copy was left live').toBe(true);
      expect(done.asyncSequences).toBe(ASYNC_SEQUENCES);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
