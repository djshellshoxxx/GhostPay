/**
 * CV-13: crash recovery between the settlement registry and the P13 record store. The documented order is registry
 * first, record second (spec section 6). The real ConfidentialRecordStore and the registry share one memory kv; each
 * step of each flow is crashed before the registry write, between the two writes and after both, then everything is
 * reopened from storage (fresh objects, nothing in memory). Asserted at every crash point:
 *  - compareWithRecord classifies the (registry entry, record state) pair as the table says;
 *  - no invoice ever has two live (locked, signing, submitted, bound) claims, and a second tab cannot take it;
 *  - retrying the step from the reopened objects converges on the same final state as an uninterrupted run.
 * A second block loses the acknowledgment of each write (applied, then threw) and retries.
 */
import { describe, expect, it } from 'vitest';
import { assetDigest } from '../asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from '../cipher.js';
import { toResultAsync } from '../errors.js';
import { CTM_ASSET, NOW, seededBytes } from '../fixtures.testutil.js';
import type { P13State } from '../lifecycle.js';
import { amountsFromGross, type ConfidentialRecordV1, type RecordEvidence } from '../record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from '../store.js';
import { evidenceKeyDigest as ek } from './evidence-key.js';
import { compareWithRecord, createSettlementRegistry, type RegistryComparison, type SettlementRegistry } from './registry.js';

const NS = 'p13:crash:eip155-31337';
const REG_KEY = `p13-settle:${NS}/registry`;
const R1 = '0123456789abcdef0123456789abcdef';
const R2 = 'fedcba9876543210fedcba9876543210';
const INV = `keccak256:${'a1'.repeat(32)}`;
const STM1 = `sha256:${'b1'.repeat(32)}`;
const STM2 = `sha256:${'b2'.repeat(32)}`;
const TX = `0x${'11'.repeat(32)}`;
const TX_OTHER = `0x${'22'.repeat(32)}`;
const CHAIN = 31337;
const ATTEMPT = 'a1'.repeat(16);
const LIVE = new Set(['locked', 'signing', 'submitted', 'bound']);

const record = (): ConfidentialRecordV1 => ({
  schema: 'ghostpay.confidential-record/v1',
  recordId: R1,
  revision: 1,
  state: 'prepared',
  protocolId: 'ctm-cleartext',
  asset: CTM_ASSET,
  assetDigest: assetDigest(CTM_ASSET),
  invoiceDigest: `keccak256:${'ab'.repeat(32)}`,
  planDigest: `sha256:${'cd'.repeat(32)}`,
  feePolicy: 'seller_pays',
  amounts: amountsFromGross(15_000_037n),
  sessionEpoch: 1,
  createdAt: NOW,
  updatedAt: NOW,
});

type Cmp = RegistryComparison;
interface RecordStep {
  readonly state: P13State;
  readonly evidence?: RecordEvidence;
}
interface Step {
  readonly name: string;
  /** Registry write; `throws` lists the codes it may end in (a review conflict, or its repeat). */
  readonly reg: (r: SettlementRegistry) => Promise<unknown>;
  readonly throws?: readonly string[];
  /** Record write that follows the registry write (absent: the record does not change at this step). */
  readonly rec?: RecordStep;
  /** Classification of R1's pair after the registry write only, and after the step is complete. */
  readonly afterReg: Cmp;
  readonly done: Cmp;
  /** Registry phase after the step. */
  readonly phase: string;
}

const reserve1: Step['reg'] = (r) => r.reserve(R1, INV, STM1, CHAIN);
const signing: Step['reg'] = (r) => r.markSigning(R1, ATTEMPT);
const submit: Step['reg'] = (r) => r.markSubmitted(R1, TX);
const bind: Step['reg'] = (r) => r.bindEvidence(R1, CHAIN, TX, ek(CHAIN, TX));
const delivered: RecordStep = { state: 'verified', evidence: { txHash: TX, reason: 'delivered' } };
const submitted: RecordStep = { state: 'submitted', evidence: { txHash: TX } };

const authorize: Step = { name: 'reserve + authorize', reg: reserve1, rec: { state: 'authorized' }, afterReg: 'record-behind', done: 'consistent', phase: 'locked' };
const markSigning: Step = { name: 'markSigning', reg: signing, afterReg: 'consistent', done: 'consistent', phase: 'signing' };
const markSubmitted: Step = { name: 'markSubmitted + submitted', reg: submit, rec: submitted, afterReg: 'record-behind', done: 'consistent', phase: 'submitted' };

const FLOWS: readonly { readonly name: string; readonly steps: readonly Step[] }[] = [
  {
    name: 'happy path with a reorg and a re-inclusion',
    steps: [
      authorize,
      markSigning,
      markSubmitted,
      { name: 'bindEvidence + verified', reg: bind, rec: delivered, afterReg: 'record-behind', done: 'consistent', phase: 'bound' },
      // Registry first goes back to submitted while the record still says verified: the lifecycle allows verified -> submitted
      // (reorg), so the record is behind, not contradicting.
      { name: 'release(reorged) + submitted', reg: (r) => r.release(R1, 'reorged', CHAIN, TX), rec: submitted, afterReg: 'record-behind', done: 'consistent', phase: 'submitted' },
      { name: 'bindEvidence again + verified', reg: bind, rec: delivered, afterReg: 'record-behind', done: 'consistent', phase: 'bound' },
    ],
  },
  {
    name: 'reverted, invoice taken by another record, old tx re-included',
    steps: [
      authorize,
      markSigning,
      markSubmitted,
      {
        name: 'release(reverted) + reverted',
        reg: (r) => r.release(R1, 'reverted', CHAIN, TX),
        rec: { state: 'reverted', evidence: { txHash: TX, reason: 'reverted' } },
        afterReg: 'record-behind',
        done: 'consistent',
        phase: 'released',
      },
      { name: 'another record reserves the freed invoice', reg: (r) => r.reserve(R2, INV, STM2, CHAIN), afterReg: 'consistent', done: 'consistent', phase: 'released' },
      {
        name: 'old tx re-included: bindEvidence -> manual-review + submitted',
        reg: bind,
        throws: ['P13_RECORD_CONFLICT'],
        rec: submitted,
        afterReg: 'manual-review',
        done: 'manual-review',
        phase: 'manual-review',
      },
    ],
  },
  {
    name: 'abandoned before authorization',
    steps: [
      { name: 'reserve', reg: reserve1, afterReg: 'record-behind', done: 'record-behind', phase: 'locked' },
      { name: 'abandon + cancelled', reg: (r) => r.abandon(R1), rec: { state: 'cancelled' }, afterReg: 'record-behind', done: 'consistent', phase: 'released' },
    ],
  },
  {
    name: 'wallet refused: cancelSigning leaves the record authorized (record cannot be cancelled)',
    steps: [authorize, markSigning, { name: 'cancelSigning', reg: (r) => r.cancelSigning(R1, ATTEMPT), afterReg: 'record-behind', done: 'record-behind', phase: 'released' }],
  },
  {
    name: 'signing recorded before the record is authorized',
    steps: [
      { name: 'reserve', reg: reserve1, afterReg: 'record-behind', done: 'record-behind', phase: 'locked' },
      { name: 'markSigning + authorized', reg: signing, rec: { state: 'authorized' }, afterReg: 'record-behind', done: 'consistent', phase: 'signing' },
      markSubmitted,
    ],
  },
  {
    name: 'reverted, invoice still free, old tx re-included (released -> bound)',
    steps: [
      authorize,
      markSigning,
      markSubmitted,
      {
        name: 'release(reverted) + reverted',
        reg: (r) => r.release(R1, 'reverted', CHAIN, TX),
        rec: { state: 'reverted', evidence: { txHash: TX, reason: 'reverted' } },
        afterReg: 'record-behind',
        done: 'consistent',
        phase: 'released',
      },
      // The registry binds the re-included tx first; the record still says reverted until it writes submitted, then verified.
      { name: 'bindEvidence (released -> bound)', reg: bind, afterReg: 'record-behind', done: 'record-behind', phase: 'bound' },
      { name: 'record submitted', reg: () => Promise.resolve(undefined), rec: submitted, afterReg: 'record-behind', done: 'record-behind', phase: 'bound' },
      { name: 'record verified', reg: () => Promise.resolve(undefined), rec: delivered, afterReg: 'record-behind', done: 'consistent', phase: 'bound' },
    ],
  },
  {
    name: 'bound entry released as reverted: the record still says verified and needs two writes',
    steps: [
      authorize,
      markSigning,
      markSubmitted,
      { name: 'bindEvidence + verified', reg: bind, rec: delivered, afterReg: 'record-behind', done: 'consistent', phase: 'bound' },
      // bound -> released directly; the record needs verified -> submitted -> reverted.
      { name: 'release(reverted) (bound -> released)', reg: (r) => r.release(R1, 'reverted', CHAIN, TX), afterReg: 'record-behind', done: 'record-behind', phase: 'released' },
      { name: 'record submitted', reg: () => Promise.resolve(undefined), rec: submitted, afterReg: 'record-behind', done: 'record-behind', phase: 'released' },
      {
        name: 'record reverted',
        reg: () => Promise.resolve(undefined),
        rec: { state: 'reverted', evidence: { txHash: TX, reason: 'reverted' } },
        afterReg: 'record-behind',
        done: 'consistent',
        phase: 'released',
      },
    ],
  },
];

interface Env {
  readonly kv: ReturnType<typeof createMemoryKv>;
  readonly sealer: RecordSealer;
}

async function newEnv(): Promise<Env> {
  const sealer = createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(0xc13) });
  const kv = createMemoryKv();
  const store = new ConfidentialRecordStore(kv, sealer, NS);
  await store.create(record());
  await store.update(R1, 1, { state: 'reviewed', updatedAt: NOW + 1 });
  return { kv, sealer };
}

/** Objects reopened from storage: nothing survives from before a crash. */
function open(env: Env, kv: KvPort = env.kv): { reg: SettlementRegistry; store: ConfidentialRecordStore } {
  return { reg: createSettlementRegistry({ kv, sealer: env.sealer, namespace: NS }), store: new ConfidentialRecordStore(kv, env.sealer, NS) };
}

/** Idempotent record write: a record already in the target state is left alone. */
async function advance(store: ConfidentialRecordStore, rec: RecordStep, tick: number): Promise<void> {
  const cur = await store.load(R1);
  if (cur === undefined) throw new Error('record missing');
  if (cur.state === rec.state) return;
  await store.update(R1, cur.revision, { state: rec.state, updatedAt: Math.max(cur.updatedAt, NOW) + 1 + tick, ...(rec.evidence !== undefined ? { evidence: rec.evidence } : {}) });
}

/** The registry write of a step; tolerates the codes the step is allowed to end in. */
async function regWrite(reg: SettlementRegistry, step: Step): Promise<void> {
  const r = await toResultAsync(() => step.reg(reg));
  if (r.ok) return;
  // A non-P13 failure (a lost acknowledgment from the kv) reaches the caller as an infrastructure error.
  if (r.code === 'P13_INTERNAL') throw new Error('storage failed');
  expect(step.throws ?? [], `${step.name}: unexpected ${r.code}`).toContain(r.code);
}

const pairOf = async (env: Env, sink?: Map<string, Cmp>): Promise<{ phase: string; state: P13State; cmp: Cmp }> => {
  const { reg, store } = open(env);
  const entry = await reg.get(R1);
  const rec = await store.load(R1);
  if (entry === undefined || rec === undefined) throw new Error('pair missing');
  const cmp = compareWithRecord(entry, rec.state);
  sink?.set(`${entry.phase}/${rec.state}`, cmp);
  return { phase: entry.phase, state: rec.state, cmp };
};

async function assertExclusive(env: Env, label: string): Promise<void> {
  const { reg } = open(env);
  const all = await reg.list();
  const live = all.filter((e) => LIVE.has(e.phase) && e.invoiceDigest === INV);
  expect(live.length, `${label}: two live claims on one invoice`).toBeLessThanOrEqual(1);
  // A second tab on a copy of the storage cannot take the invoice while any entry other than a released one holds it.
  const copy = createMemoryKv();
  for (const [k, v] of env.kv.raw) copy.raw.set(k, Uint8Array.from(v));
  const tab = open(env, copy).reg;
  const blocked = all.some((e) => e.invoiceDigest === INV && e.phase !== 'released');
  const out = await toResultAsync(() => tab.reserve('00000000000000000000000000000003', INV, STM2, CHAIN));
  expect(out.ok ? 'taken' : out.code, `${label}: second tab`).toBe(blocked ? 'P13_RECORD_CONFLICT' : 'taken');
}

async function runUntil(env: Env, steps: readonly Step[], count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const { reg, store } = open(env);
    const step = steps[i] as Step;
    await regWrite(reg, step);
    if (step.rec !== undefined) await advance(store, step.rec, i);
  }
}

describe('crash at every point of every step: registry first, record second', () => {
  const POINTS = ['before the registry write', 'between the registry and the record write', 'after both writes'] as const;
  for (const flow of FLOWS) {
    flow.steps.forEach((step, k) => {
      for (const point of POINTS) {
        if (point === 'after both writes' && step.rec === undefined) continue;
        it(`${flow.name} / step ${String(k + 1)} (${step.name}) / crash ${point}`, async () => {
          const env = await newEnv();
          await runUntil(env, flow.steps, k);
          const prev = flow.steps[k - 1];
          // Crash.
          let want: Cmp;
          let phase: string | undefined = prev?.phase;
          if (point === 'before the registry write') {
            want = prev?.done ?? 'record-behind';
          } else {
            const { reg, store } = open(env);
            await regWrite(reg, step);
            if (point === 'after both writes' && step.rec !== undefined) await advance(store, step.rec, k);
            phase = step.phase;
            want = point === 'between the registry and the record write' ? step.afterReg : step.done;
          }
          const label = `${flow.name} #${String(k + 1)} ${point}`;
          // Reopen from storage and classify.
          if (prev === undefined && point === 'before the registry write') {
            expect(await open(env).reg.get(R1)).toBeUndefined();
          } else {
            const pair = await pairOf(env);
            expect(pair.phase, label).toBe(phase);
            expect(pair.cmp, `${label}: ${pair.phase}/${pair.state}`).toBe(want);
          }
          await assertExclusive(env, label);
          // Recover: repeat the step from reopened objects, then finish the flow; the end state is the clean run's.
          const { reg, store } = open(env);
          await regWrite(reg, step);
          if (step.rec !== undefined) await advance(store, step.rec, k);
          expect((await pairOf(env)).cmp, `${label}: after retry`).toBe(step.done);
          await assertExclusive(env, `${label}: after retry`);
          for (let i = k + 1; i < flow.steps.length; i++) {
            const next = open(env);
            await regWrite(next.reg, flow.steps[i] as Step);
            if ((flow.steps[i] as Step).rec !== undefined) await advance(next.store, (flow.steps[i] as Step).rec as RecordStep, i);
            expect((await pairOf(env)).cmp, `${label}: finishing step ${String(i + 1)}`).toBe((flow.steps[i] as Step).done);
            await assertExclusive(env, `${label}: finishing step ${String(i + 1)}`);
          }
        }, 30_000);
      }
    });
  }
});

describe('lost acknowledgments: each write applied but reported as failed', () => {
  /** A kv that applies the next write to `key` and then throws, once. */
  function losing(inner: KvPort, state: { key: string | undefined }): KvPort {
    return {
      get: (k) => inner.get(k),
      keys: (p) => inner.keys(p),
      compareAndSet: async (k, e, n) => {
        const ok = await inner.compareAndSet(k, e, n);
        if (ok && state.key !== undefined && k.startsWith(state.key)) {
          state.key = undefined;
          throw new Error('connection lost');
        }
        return ok;
      },
    };
  }

  for (const target of ['registry', 'record'] as const) {
    it(`a lost ${target} acknowledgment on every step of the happy path retries to the clean end state`, async () => {
      const flow = FLOWS[0] as (typeof FLOWS)[number];
      const env = await newEnv();
      const state: { key: string | undefined } = { key: undefined };
      const kv = losing(env.kv, state);
      let lost = 0;
      for (const [i, step] of flow.steps.entries()) {
        const prefix = target === 'registry' ? REG_KEY : `${NS}/${R1}`;
        const run = async (): Promise<void> => {
          const { reg, store } = open(env, kv);
          await regWrite(reg, step);
          if (step.rec !== undefined) await advance(store, step.rec, i);
        };
        if (target === 'record' && step.rec === undefined) {
          await run();
          continue;
        }
        state.key = prefix;
        const first = await toResultAsync(run);
        if (!first.ok) lost++;
        // The write that was lost is already in storage; a retry from reopened objects converges.
        state.key = undefined;
        await run();
        const pair = await pairOf(env);
        expect(pair.cmp, `step ${String(i + 1)} ${step.name}`).toBe(step.done);
        expect(pair.phase).toBe(step.phase);
        await assertExclusive(env, `lost ${target} ack at step ${String(i + 1)}`);
      }
      expect(lost).toBeGreaterThanOrEqual(target === 'registry' ? flow.steps.length : flow.steps.filter((s) => s.rec !== undefined).length);
    });
  }
});

describe('known gap: a definitive wallet refusal cannot cancel the authorized record', () => {
  it('registry released (cancelSigning) pairs with record authorized as record-behind, and the lifecycle has no authorized -> cancelled edge', async () => {
    const env = await newEnv();
    const flow = FLOWS[3] as (typeof FLOWS)[number];
    await runUntil(env, flow.steps, flow.steps.length);
    const pair = await pairOf(env);
    expect(pair).toMatchObject({ phase: 'released', state: 'authorized', cmp: 'record-behind' });
    const { store } = open(env);
    const cur = await store.load(R1);
    const out = await toResultAsync(() => store.update(R1, cur?.revision ?? 0, { state: 'cancelled', updatedAt: NOW + 50 }));
    expect(out.ok ? 'ok' : out.code).toBe('P13_TRANSITION');
  });
});

describe('a different hash after a crash never leaves two claims', () => {
  it('markSubmitted with another tx after a crash in submitted goes to manual-review and the invoice stays held', async () => {
    const env = await newEnv();
    await runUntil(env, FLOWS[0]?.steps ?? [], 3);
    const { reg } = open(env);
    expect((await toResultAsync(() => reg.markSubmitted(R1, TX_OTHER))).ok).toBe(false);
    expect((await reg.get(R1))?.phase).toBe('manual-review');
    expect((await pairOf(env)).cmp).toBe('manual-review');
    await assertExclusive(env, 'review');
  });
});

describe('a late hash after a cancelled attempt, or without a recorded attempt, is kept in review and a retry gets the same answer', () => {
  it('cancelSigning, then the hash arrives: the tombstone becomes a review entry holding it, and a crash-retry conflicts again without writing', async () => {
    const env = await newEnv();
    const flow = FLOWS[3] as (typeof FLOWS)[number];
    await runUntil(env, flow.steps, flow.steps.length);
    expect(await open(env).reg.get(R1)).toMatchObject({ phase: 'released', txHash: null, attempt: ATTEMPT });
    // the cancelled attempt cannot be pruned, so the late hash always finds its own entry
    expect((await toResultAsync(() => open(env).reg.prune([R1]))).ok).toBe(false);
    const first = await toResultAsync(() => open(env).reg.markSubmitted(R1, TX));
    expect(first.ok ? 'ok' : first.code).toBe('P13_RECORD_CONFLICT');
    const stored = Buffer.from(env.kv.raw.get(REG_KEY) ?? []).toString('hex');
    const retry = await toResultAsync(() => open(env).reg.markSubmitted(R1, TX));
    expect(retry.ok ? 'ok' : retry.code).toBe('P13_RECORD_CONFLICT');
    expect(Buffer.from(env.kv.raw.get(REG_KEY) ?? []).toString('hex')).toBe(stored);
    expect(await open(env).reg.get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX, attempt: null });
    expect((await pairOf(env)).cmp).toBe('manual-review');
    await assertExclusive(env, 'late hash after cancel');
  });

  it('markSubmitted on a locked entry (markSigning skipped) goes to review with the hash, never to submitted', async () => {
    const env = await newEnv();
    await runUntil(env, FLOWS[0]?.steps ?? [], 1);
    const out = await toResultAsync(() => open(env).reg.markSubmitted(R1, TX));
    expect(out.ok ? 'ok' : out.code).toBe('P13_RECORD_CONFLICT');
    expect(await open(env).reg.get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX });
    expect((await pairOf(env)).cmp).toBe('manual-review');
    await assertExclusive(env, 'locked then hash');
  });
});

describe('classification coverage', () => {
  /** Each flow is walked once from scratch; the pair is read after the registry write and again after the record write. */
  async function observe(): Promise<Map<string, Cmp>> {
    const sink = new Map<string, Cmp>();
    for (const flow of FLOWS) {
      const env = await newEnv();
      for (const [i, step] of flow.steps.entries()) {
        const { reg, store } = open(env);
        await regWrite(reg, step);
        await pairOf(env, sink);
        if (step.rec !== undefined) await advance(store, step.rec, i);
        await pairOf(env, sink);
      }
    }
    // A different hash on a submitted entry: review, while the record says submitted.
    const env = await newEnv();
    await runUntil(env, FLOWS[0]?.steps ?? [], 3);
    await toResultAsync(() => open(env).reg.markSubmitted(R1, TX_OTHER));
    await pairOf(env, sink);
    return sink;
  }

  it('every reachable (registry phase, record state) pair is classified as the table says (self-contained)', async () => {
    const expected: Record<string, Cmp> = {
      'locked/reviewed': 'record-behind',
      'locked/authorized': 'consistent',
      'signing/authorized': 'consistent',
      'signing/reviewed': 'record-behind',
      'submitted/authorized': 'record-behind',
      'submitted/submitted': 'consistent',
      // verified -> submitted is a lifecycle edge (reorg), so the release('reorged') crash window is record-behind.
      'submitted/verified': 'record-behind',
      'bound/reverted': 'record-behind',
      'bound/submitted': 'record-behind',
      'bound/verified': 'consistent',
      'released/submitted': 'record-behind',
      'released/reverted': 'consistent',
      'released/reviewed': 'record-behind',
      'released/verified': 'record-behind',
      'released/cancelled': 'consistent',
      'released/authorized': 'record-behind',
      'manual-review/reverted': 'manual-review',
      'manual-review/submitted': 'manual-review',
    };
    const observed = await observe();
    for (const [pair, cmp] of Object.entries(expected)) expect(observed.get(pair), pair).toBe(cmp);
    for (const [pair, cmp] of observed) expect(expected[pair], `unexpected pair ${pair}`).toBe(cmp);
  }, 30_000);
});

describe('two registry writes with no record catch-up are deliberate manual-review lags', () => {
  // Apart from writes that detect a conflict and move the entry to the manual-review phase, one registry write from a
  // consistent pair is never manual-review (see "classification coverage"); two can be.
  it('markSubmitted then bindEvidence while the record still says authorized: (bound, authorized) is manual-review', async () => {
    const env = await newEnv();
    await runUntil(env, FLOWS[0]?.steps ?? [], 2);
    expect(await pairOf(env)).toEqual({ phase: 'signing', state: 'authorized', cmp: 'consistent' });
    await open(env).reg.markSubmitted(R1, TX);
    expect(await pairOf(env)).toEqual({ phase: 'submitted', state: 'authorized', cmp: 'record-behind' });
    await open(env).reg.bindEvidence(R1, CHAIN, TX, ek(CHAIN, TX));
    expect(await pairOf(env)).toEqual({ phase: 'bound', state: 'authorized', cmp: 'manual-review' });
    await assertExclusive(env, '(bound, authorized)');
  });

  it('bindEvidence then release(reorged) after a revert while the record still says reverted: (submitted, reverted) is manual-review', async () => {
    const env = await newEnv();
    await runUntil(env, FLOWS[1]?.steps ?? [], 4);
    expect(await pairOf(env)).toEqual({ phase: 'released', state: 'reverted', cmp: 'consistent' });
    await open(env).reg.bindEvidence(R1, CHAIN, TX, ek(CHAIN, TX));
    expect(await pairOf(env)).toEqual({ phase: 'bound', state: 'reverted', cmp: 'record-behind' });
    await open(env).reg.release(R1, 'reorged', CHAIN, TX);
    expect(await pairOf(env)).toEqual({ phase: 'submitted', state: 'reverted', cmp: 'manual-review' });
    await assertExclusive(env, '(submitted, reverted)');
  });
});
