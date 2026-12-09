/**
 * Seeded model-based fuzz of the settlement registry: 2000 random operations over 6 record ids, 4 invoice digests and
 * 5 tx hashes, issued through two registry objects that share one kv (interleaved, so each one sees the other's writes).
 * After every step, against a plain in-memory model written from the spec table (not from the implementation):
 *  I1 the result (value or error code) equals the model's;
 *  I2 both registries list exactly the model's entries;
 *  I3 the stored document (opened directly) satisfies the decode invariants: sorted unique ids, unique (chain, tx),
 *     no two locked/submitted/bound entries share an invoice, phase/tx/evidence consistency;
 *  I4 the stored generation increases by exactly 1 on a write and is unchanged otherwise (including on any throw
 *     that the model says writes nothing);
 *  I5 no tx is bound twice and no plaintext id/tx/digest appears in the stored bytes.
 * A failing run prints the seed, step and the last operations; rerun that seed to reproduce.
 */
import { describe, expect, it } from 'vitest';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from '../cipher.js';
import { P13Error } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { createMemoryKv } from '../store.js';
import type { RegistryEntryV1, RegistryPhase } from './model.js';
import { createSettlementRegistry, type SettlementRegistry } from './registry.js';

const NS = 'p13:registry-fuzz:eip155-31337';
const KEY = `p13-settle:${NS}/registry`;
const SEEDS = [0x13_0c_01, 0x13_0c_02, 0x13_0c_03];
const STEPS = 2000;
const EPOCH = 60;
const IDS = [1, 2, 3, 4, 5, 6].map((i) => i.toString(16).padStart(32, '0'));
const INVS = [1, 2, 3, 4].map((i) => `sha256:${i.toString(16).padStart(2, '0').repeat(32)}`);
const STMS = [1, 2].map((i) => `sha256:${(0xb0 + i).toString(16).repeat(32)}`);
const EVS = [1, 2, 3].map((i) => `sha256:${(0xc0 + i).toString(16).repeat(32)}`);
const TXS = [1, 2, 3, 4, 5].map((i) => `0x${(0xe0 + i).toString(16).repeat(32)}`);
const CHAINS = [1, 2];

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

type M = { -readonly [K in keyof RegistryEntryV1]: RegistryEntryV1[K] };
type Verdict = { code: string; wrote: boolean };
const OK: Verdict = { code: 'ok', wrote: false };
const wrote = (code = 'ok'): Verdict => ({ code, wrote: true });
const refuse = (code: string): Verdict => ({ code, wrote: false });

/** Plain model of spec section 6. */
class Model {
  readonly map = new Map<string, M>();
  generation = 0;

  #live = (inv: string, except: string): boolean =>
    [...this.map.values()].some((x) => x.recordId !== except && x.invoiceDigest === inv && x.phase !== 'released');

  #set(e: M, patch: Partial<M>): void {
    Object.assign(e, patch);
  }

  #finish(v: Verdict): Verdict {
    if (v.wrote) this.generation++;
    return v;
  }

  #review(e: M): Verdict {
    this.#set(e, { phase: 'manual-review', evidenceKeyDigest: null });
    return this.#finish(wrote('P13_RECORD_CONFLICT'));
  }

  reserve(id: string, inv: string, stm: string, chain: number): Verdict {
    const e = this.map.get(id);
    if (e) return e.invoiceDigest === inv && e.statementDigest === stm && e.chainId === chain ? OK : refuse('P13_RECORD_CONFLICT');
    if (this.#live(inv, id)) return refuse('P13_RECORD_CONFLICT');
    this.map.set(id, { recordId: id, invoiceDigest: inv, statementDigest: stm, phase: 'locked', chainId: chain, txHash: null, evidenceKeyDigest: null });
    return this.#finish(wrote());
  }

  abandon(id: string): Verdict {
    const e = this.map.get(id);
    if (!e) return refuse('P13_TRANSITION');
    if (e.phase === 'released' && e.txHash === null) return OK;
    if (e.phase !== 'locked') return refuse('P13_TRANSITION');
    this.#set(e, { phase: 'released' });
    return this.#finish(wrote());
  }

  markSubmitted(id: string, tx: string): Verdict {
    const e = this.map.get(id);
    if (!e || e.phase === 'manual-review') return refuse('P13_TRANSITION');
    if (e.phase === 'locked') {
      if ([...this.map.values()].some((x) => x.recordId !== id && x.chainId === e.chainId && x.txHash === tx)) return refuse('P13_RECORD_CONFLICT');
      this.#set(e, { phase: 'submitted', txHash: tx });
      return this.#finish(wrote());
    }
    if (e.txHash === tx) return e.phase === 'released' ? refuse('P13_TRANSITION') : OK;
    return this.#review(e);
  }

  bind(id: string, chain: number, tx: string, ev: string): Verdict {
    const e = this.map.get(id);
    if (!e || e.phase === 'locked') return refuse('P13_TRANSITION');
    if (e.txHash !== tx || e.chainId !== chain) return refuse('P13_RECORD_CONFLICT');
    if (e.phase === 'manual-review') return refuse('P13_TRANSITION');
    if (e.phase === 'bound') return e.evidenceKeyDigest === ev ? OK : refuse('P13_RECORD_CONFLICT');
    if (e.phase === 'released' && this.#live(e.invoiceDigest, id)) return this.#review(e);
    this.#set(e, { phase: 'bound', evidenceKeyDigest: ev });
    return this.#finish(wrote());
  }

  release(id: string, reason: 'reorged' | 'reverted'): Verdict {
    const e = this.map.get(id);
    if (!e) return refuse('P13_TRANSITION');
    if (reason === 'reorged') {
      if (e.phase === 'submitted') return OK;
      if (e.phase !== 'bound') return refuse('P13_TRANSITION');
      this.#set(e, { phase: 'submitted', evidenceKeyDigest: null });
      return this.#finish(wrote());
    }
    if (e.phase === 'released' && e.txHash !== null) return OK;
    if (e.phase !== 'submitted' && e.phase !== 'bound') return refuse('P13_TRANSITION');
    this.#set(e, { phase: 'released', evidenceKeyDigest: null });
    return this.#finish(wrote());
  }

  sorted(): M[] {
    return [...this.map.values()].sort((a, b) => (a.recordId < b.recordId ? -1 : 1)).map((e) => ({ ...e }));
  }
}

interface Stored {
  readonly generation: number;
  readonly entries: readonly RegistryEntryV1[];
  readonly bytes: Uint8Array;
}

async function readStored(sealer: RecordSealer, kv: ReturnType<typeof createMemoryKv>): Promise<Stored | undefined> {
  const bytes = kv.raw.get(KEY);
  if (bytes === undefined) return undefined;
  const plain = await sealer.open(new TextEncoder().encode(`ghostpay.p13.settlement-registry/v1|${KEY}`), bytes);
  const d = JSON.parse(new TextDecoder().decode(plain)) as { generation: number; entries: RegistryEntryV1[] };
  return { generation: d.generation, entries: d.entries, bytes };
}

function assertInvariants(entries: readonly RegistryEntryV1[], where: string): void {
  const ids = entries.map((e) => e.recordId);
  expect(ids, where).toEqual([...new Set(ids)].sort());
  const txs = entries.filter((e) => e.txHash !== null).map((e) => `${String(e.chainId)}:${String(e.txHash)}`);
  expect(new Set(txs).size, `${where}: tx used twice`).toBe(txs.length);
  const live = entries.filter((e) => e.phase === 'locked' || e.phase === 'submitted' || e.phase === 'bound').map((e) => e.invoiceDigest);
  expect(new Set(live).size, `${where}: invoice live twice`).toBe(live.length);
  for (const e of entries) {
    if (e.phase === 'locked') expect(e.txHash, where).toBeNull();
    if (e.phase === 'bound') expect(e.txHash !== null && e.evidenceKeyDigest !== null, where).toBe(true);
    if (e.phase !== 'bound') expect(e.evidenceKeyDigest, where).toBeNull();
  }
  const bound = entries.filter((e) => e.phase === 'bound').map((e) => `${String(e.chainId)}:${String(e.txHash)}`);
  expect(new Set(bound).size, `${where}: tx bound twice`).toBe(bound.length);
}

describe('settlement registry model fuzz', () => {
  it.each(SEEDS)(`matches the model over ${String(STEPS)} interleaved operations (seed %i)`, async (seed) => {
    const rnd = prng(seed);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const sealer = createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(seed) });
    // `manual-review` is absorbing by design, so storage is wiped (fresh kv, registries, model) every EPOCH steps.
    let kv = createMemoryKv();
    let regs: SettlementRegistry[] = [];
    let model = new Model();
    const fresh = (): void => {
      kv = createMemoryKv();
      regs = [0, 1].map(() => createSettlementRegistry({ kv, sealer, namespace: NS }));
      model = new Model();
      lastGen = 0;
    };
    const trace: string[] = [];
    const seen = new Set<RegistryPhase>();
    let writes = 0;
    let refusals = 0;
    let lastGen = 0;
    fresh();

    for (let step = 0; step < STEPS; step++) {
      if (step % EPOCH === 0 && step > 0) fresh();
      const reg = pick(regs);
      const id = pick(IDS);
      const r = rnd();
      const tag = (s: string): string => `#${String(step)} ${s}`;
      let expected: Verdict;
      let run: () => Promise<unknown>;
      if (r < 0.22) {
        const [inv, stm, chain] = [pick(INVS), pick(STMS), pick(CHAINS)] as const;
        trace.push(tag(`reserve ${id.slice(-1)} inv${INVS.indexOf(inv)} stm${STMS.indexOf(stm)} c${chain}`));
        expected = model.reserve(id, inv, stm, chain);
        run = () => reg.reserve(id, inv, stm, chain);
      } else if (r < 0.28) {
        trace.push(tag(`abandon ${id.slice(-1)}`));
        expected = model.abandon(id);
        run = () => reg.abandon(id);
      } else if (r < 0.5) {
        const tx = pick(TXS);
        trace.push(tag(`submit ${id.slice(-1)} tx${TXS.indexOf(tx)}`));
        expected = model.markSubmitted(id, tx);
        run = () => reg.markSubmitted(id, tx);
      } else if (r < 0.75) {
        const known = model.map.get(id);
        const tx = known?.txHash != null && rnd() < 0.85 ? known.txHash : pick(TXS);
        const chain = known !== undefined && rnd() < 0.9 ? known.chainId : pick(CHAINS);
        const ev = pick(EVS);
        trace.push(tag(`bind ${id.slice(-1)} c${chain} tx${TXS.indexOf(tx)} ev${EVS.indexOf(ev)}`));
        expected = model.bind(id, chain, tx, ev);
        run = () => reg.bindEvidence(id, chain, tx, ev);
      } else if (r < 0.93) {
        const reason = rnd() < 0.5 ? 'reorged' : 'reverted';
        trace.push(tag(`release ${id.slice(-1)} ${reason}`));
        expected = model.release(id, reason);
        run = () => reg.release(id, reason);
      } else {
        trace.push(tag(`read ${id.slice(-1)}`));
        expected = OK;
        run = async () => {
          expect((await reg.get(id))?.phase).toBe(model.map.get(id)?.phase);
        };
      }
      const where = `seed ${seed.toString(16)} step ${String(step)}\n${trace.slice(-8).join('\n')}`;

      let actual = 'ok';
      let thrown: unknown;
      try {
        await run();
      } catch (e) {
        thrown = e;
        actual = e instanceof P13Error ? e.code : `non-P13: ${String(e)}`;
      }
      expect(actual, where).toBe(expected.code);
      if (thrown !== undefined) {
        refusals++;
        expect((thrown as P13Error).retryable, where).toBe(false);
        for (const secret of [id, ...TXS, ...INVS, ...STMS, ...EVS]) expect((thrown as P13Error).message, where).not.toContain(secret);
      }

      const stored = await readStored(sealer, kv);
      const generation = stored?.generation ?? 0;
      expect(generation, where).toBe(model.generation);
      expect(generation, where).toBe(expected.wrote ? lastGen + 1 : lastGen);
      if (expected.wrote) writes++;
      lastGen = generation;

      const want = model.sorted();
      if (stored !== undefined) {
        assertInvariants(stored.entries, where);
        expect(stored.entries, where).toEqual(want);
        for (const needle of [id, ...TXS, ...INVS]) expect(Buffer.from(stored.bytes).includes(Buffer.from(needle, 'utf8')), where).toBe(false);
      } else {
        expect(want, where).toEqual([]);
      }
      for (const e of want) seen.add(e.phase);
      // Both registry objects see the same entries (each has its own rollback watermark).
      for (const r2 of regs) expect([...(await r2.list())], where).toEqual(want);
    }

    for (const phase of ['locked', 'submitted', 'bound', 'released', 'manual-review'] as const) expect(seen.has(phase), `phase ${phase} never reached`).toBe(true);
    expect(writes).toBeGreaterThan(100);
    expect(refusals).toBeGreaterThan(100);
  });
});
