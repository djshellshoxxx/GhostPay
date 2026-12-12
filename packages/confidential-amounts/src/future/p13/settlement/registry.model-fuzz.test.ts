/**
 * Seeded model-based fuzz of the settlement registry: 2000 random operations per seed over 6 record ids, 4 invoice
 * digests, 5 tx hashes and 2 signing attempts. Operations: reserve, abandon, markSigning, cancelSigning, markSubmitted,
 * bindEvidence (valid and junk evidence keys), tx-bound release, prune, get. Two modes, 3 seeds each:
 *  lockstep: two registry objects on one kv, both read after every step, so each sees every generation;
 *  stale: three registry objects on one kv, each reads only when it acts (stale views between steps) with the rollback
 *         check active. Nothing is refreshed before a prune and pruned ids are reserved again, so an object that last saw
 *         an entry `locked` or abandoned (`released`, no tx, no attempt) regularly reads after another object pruned and
 *         re-reserved it: that must never read as a rollback. Signing entries and cancelled tombstones (released, attempt
 *         kept) are never pruned, so they are held strictly.
 *         Honest counters: before every operation each object's last view of every entry is compared with the stored
 *         document; a view that differs is counted as lenient (last seen `locked` or abandoned, no tx, no attempt) or
 *         strict (anything else), and the run asserts both kinds were exercised. `strictVanishes === 0` only checks that the
 *         model never prunes a strict entry (it cannot); the implementation is checked by I1, which would show a spurious
 *         rollback or a missed one. Seeds 0x130c01..03 carry the coverage counters; the extra stale seeds do not.
 *         The periodic REFRESH reads (every object lists) update the views and are counted the same way.
 * Model rules (spec section 6, round 3): cancelSigning keeps the attempt on the released entry; markSubmitted writes
 * `submitted` only from `signing`, moves `locked` and tx-less released entries to review (storing the hash when free),
 * and always conflicts on a review entry; prune removes only released entries with neither tx nor attempt.
 * After every step, against a plain in-memory model written from the spec table (not from the implementation):
 *  I1 the result (value or error code) equals the model's, so no spurious P13_RECORD_ROLLBACK appears in these seeds (a stale view of `signing` read after another object
 *     submitted and reverted is exercised by the extra stale seeds and by registry.review-fixes.test.ts);
 *  I2 lockstep: both registries list exactly the model's entries (stale: checked every REFRESH steps);
 *  I3 the stored document (opened directly) satisfies the decode invariants: sorted unique ids, unique (chain, tx),
 *     no two locked/signing/submitted/bound entries share an invoice, phase/tx/evidence/attempt consistency (an attempt
 *     only on signing, or on released without a tx);
 *  I4 the stored generation increases by exactly 1 on a write and is unchanged otherwise (including on any throw
 *     that the model says writes nothing);
 *  I5 no tx is bound twice and no plaintext id/tx/digest/attempt appears in the stored bytes.
 * A failing run prints the seed, step and the last operations; rerun that seed to reproduce.
 */
import { describe, expect, it } from 'vitest';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from '../cipher.js';
import { P13Error } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { createMemoryKv } from '../store.js';
import { evidenceKeyDigest as ek } from './evidence-key.js';
import type { RegistryEntryV1, RegistryPhase } from './model.js';
import { createSettlementRegistry, type SettlementRegistry } from './registry.js';

const NS = 'p13:registry-fuzz:eip155-31337';
const KEY = `p13-settle:${NS}/registry`;
const SEEDS = [0x13_0c_01, 0x13_0c_02, 0x13_0c_03];
/**
 * Extra stale-mode seeds that reach `signing -> submitted -> released` (reverted) under a view that last saw `signing`,
 * which the first three seeds do not. They run with the full invariants and results but without the coverage counters
 * (several never reach `bound`), which are tuned to the first three seeds.
 */
const EXTRA_STALE_SEEDS = [0x77_00_05, 0x77_00_16, 0x77_00_1d, 0x77_00_28, 0x77_00_2b, 0x77_00_2e, 0x77_00_31, 0x77_00_36];
const STEPS = 2000;
const EPOCH = 60;
const REFRESH = 25;
const IDS = [1, 2, 3, 4, 5, 6].map((i) => i.toString(16).padStart(32, '0'));
const INVS = [1, 2, 3, 4].map((i) => `keccak256:${i.toString(16).padStart(2, '0').repeat(32)}`);
const STMS = [1, 2].map((i) => `sha256:${(0xb0 + i).toString(16).repeat(32)}`);
const JUNK = [1, 2, 3].map((i) => `sha256:${(0xc0 + i).toString(16).repeat(32)}`);
const TXS = [1, 2, 3, 4, 5].map((i) => `0x${(0xe0 + i).toString(16).repeat(32)}`);
const ATTEMPTS = [1, 2].map((i) => `${(0xa0 + i).toString(16)}`.repeat(16));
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

  #taken = (e: M, tx: string): boolean => [...this.map.values()].some((x) => x.recordId !== e.recordId && x.chainId === e.chainId && x.txHash === tx);

  #review(e: M, lateTx?: string): Verdict {
    this.#set(e, { phase: 'manual-review', evidenceKeyDigest: null, attempt: null, ...(lateTx !== undefined ? { txHash: lateTx } : {}) });
    return this.#finish(wrote('P13_RECORD_CONFLICT'));
  }

  reserve(id: string, inv: string, stm: string, chain: number): Verdict {
    const e = this.map.get(id);
    if (e) return e.invoiceDigest === inv && e.statementDigest === stm && e.chainId === chain ? OK : refuse('P13_RECORD_CONFLICT');
    if (this.#live(inv, id)) return refuse('P13_RECORD_CONFLICT');
    this.map.set(id, { recordId: id, invoiceDigest: inv, statementDigest: stm, phase: 'locked', chainId: chain, txHash: null, evidenceKeyDigest: null, attempt: null });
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

  markSigning(id: string, attempt: string): Verdict {
    const e = this.map.get(id);
    if (!e) return refuse('P13_TRANSITION');
    if (e.phase === 'signing') return e.attempt === attempt ? OK : refuse('P13_RECORD_CONFLICT');
    if (e.phase !== 'locked') return refuse('P13_TRANSITION');
    this.#set(e, { phase: 'signing', attempt });
    return this.#finish(wrote());
  }

  cancelSigning(id: string, attempt: string): Verdict {
    const e = this.map.get(id);
    // A cancelled attempt (released, attempt kept) repeats idempotently; an abandoned entry has no attempt to repeat.
    if (e && e.phase === 'released' && e.attempt !== null) return e.attempt === attempt ? OK : refuse('P13_RECORD_CONFLICT');
    if (!e || e.phase !== 'signing') return refuse('P13_TRANSITION');
    if (e.attempt !== attempt) return refuse('P13_RECORD_CONFLICT');
    this.#set(e, { phase: 'released' });
    return this.#finish(wrote());
  }

  markSubmitted(id: string, tx: string): Verdict {
    const e = this.map.get(id);
    if (!e) return refuse('P13_TRANSITION');
    if (e.phase === 'manual-review') {
      // Always a conflict; the hash is stored only when the entry holds none and nobody else has it (a repeat writes nothing).
      if (e.txHash !== null || this.#taken(e, tx)) return refuse('P13_RECORD_CONFLICT');
      return this.#review(e, tx);
    }
    if (e.phase === 'signing') {
      if (this.#taken(e, tx)) return refuse('P13_RECORD_CONFLICT');
      this.#set(e, { phase: 'submitted', txHash: tx, attempt: null });
      return this.#finish(wrote());
    }
    if (e.txHash === tx) return e.phase === 'released' ? refuse('P13_TRANSITION') : OK;
    // locked (no signing attempt recorded) and tx-less released entries keep a free hash in review; others keep their own tx.
    return this.#review(e, e.txHash === null && !this.#taken(e, tx) ? tx : undefined);
  }

  bind(id: string, chain: number, tx: string, ev: string): Verdict {
    const e = this.map.get(id);
    if (!e || e.phase === 'locked' || e.phase === 'signing') return refuse('P13_TRANSITION');
    if (e.txHash !== tx || e.chainId !== chain) return refuse('P13_RECORD_CONFLICT');
    if (ev !== ek(chain, tx)) return refuse('P13_RECORD_CONFLICT');
    if (e.phase === 'manual-review') return refuse('P13_RECORD_CONFLICT');
    if (e.phase === 'bound') return OK;
    if (e.phase === 'released' && this.#live(e.invoiceDigest, id)) return this.#review(e);
    this.#set(e, { phase: 'bound', evidenceKeyDigest: ev });
    return this.#finish(wrote());
  }

  release(id: string, reason: 'reorged' | 'reverted', chain: number, tx: string): Verdict {
    const e = this.map.get(id);
    if (!e) return refuse('P13_TRANSITION');
    if (e.txHash !== null && (e.chainId !== chain || e.txHash !== tx)) return refuse('P13_RECORD_CONFLICT');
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

  prune(ids: readonly string[]): Verdict {
    // Unknown ids are ignored (already pruned); every known one must be released with neither a tx nor an attempt.
    const known = ids.flatMap((id) => {
      const e = this.map.get(id);
      return e === undefined ? [] : [e];
    });
    if (known.some((e) => e.phase !== 'released' || e.txHash !== null || e.attempt !== null)) return refuse('P13_TRANSITION');
    if (known.length === 0) return OK;
    for (const e of known) this.map.delete(e.recordId);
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
  const live = entries.filter((e) => e.phase === 'locked' || e.phase === 'signing' || e.phase === 'submitted' || e.phase === 'bound').map((e) => e.invoiceDigest);
  expect(new Set(live).size, `${where}: invoice live twice`).toBe(live.length);
  for (const e of entries) {
    if (e.phase === 'locked' || e.phase === 'signing') expect(e.txHash, where).toBeNull();
    if (e.phase === 'submitted' || e.phase === 'bound') expect(e.txHash, where).not.toBeNull();
    if (e.phase === 'bound') expect(e.evidenceKeyDigest, where).toBe(ek(e.chainId, e.txHash as string));
    if (e.phase !== 'bound') expect(e.evidenceKeyDigest, where).toBeNull();
    if (e.phase === 'signing') expect(e.attempt, where).not.toBeNull();
    if (e.attempt !== null) expect((e.phase === 'signing' || e.phase === 'released') && e.txHash === null, `${where}: attempt on ${e.phase}`).toBe(true);
  }
  const bound = entries.filter((e) => e.phase === 'bound').map((e) => `${String(e.chainId)}:${String(e.txHash)}`);
  expect(new Set(bound).size, `${where}: tx bound twice`).toBe(bound.length);
}

type Mode = 'lockstep' | 'stale';

async function runFuzz(seed: number, mode: Mode, tuned = true): Promise<void> {
  const rnd = prng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
  const sealer = createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(seed) });
  const objects = mode === 'lockstep' ? 2 : 3;
  // `manual-review` is absorbing by design, so storage is wiped (fresh kv, registries, model) every EPOCH steps.
  let kv = createMemoryKv();
  let regs: SettlementRegistry[] = [];
  let model = new Model();
  let pruned = new Set<string>();
  // What each object last saw (the entries of the document it read or wrote last), to classify stale reads honestly.
  let views: Map<string, M>[] = [];
  let lastGen = 0;
  const fresh = (): void => {
    kv = createMemoryKv();
    regs = Array.from({ length: objects }, () => createSettlementRegistry({ kv, sealer, namespace: NS }));
    model = new Model();
    pruned = new Set();
    views = regs.map(() => new Map<string, M>());
    lastGen = 0;
  };
  const trace: string[] = [];
  const seen = new Set<RegistryPhase>();
  const ops = new Set<string>();
  let writes = 0;
  let refusals = 0;
  let prunes = 0;
  let lenientVanishes = 0;
  let strictVanishes = 0;
  let lenientReappearances = 0;
  let lenientStaleReads = 0;
  let strictStaleReads = 0;
  fresh();

  const snapshot = (): Map<string, M> => new Map(model.sorted().map((e) => [e.recordId, e]));
  // Spec: only an entry last seen locked or released with neither a tx nor an attempt is held leniently.
  const lenient = (e: M): boolean => e.txHash === null && e.attempt === null && (e.phase === 'locked' || e.phase === 'released');
  const sameEntry = (a: M, b: M | undefined): boolean => b !== undefined && JSON.stringify(a) === JSON.stringify(b);
  /** Counts how each object's stale view of each entry differs from the stored document it is about to read. */
  const classifyStale = (obj: number): void => {
    for (const [vid, seenEntry] of views[obj] ?? []) {
      if (sameEntry(seenEntry, model.map.get(vid))) continue;
      if (lenient(seenEntry)) lenientStaleReads++;
      else strictStaleReads++;
    }
  };

  const compareAll = async (where: string): Promise<void> => {
    const want = model.sorted();
    for (const r of regs) expect([...(await r.list())], where).toEqual(want);
  };

  for (let step = 0; step < STEPS; step++) {
    if (step % EPOCH === 0 && step > 0) fresh();
    const who = Math.floor(rnd() * regs.length);
    const reg = regs[who] as SettlementRegistry;
    const staleLenient = (pid: string): boolean => views.some((v, o) => o !== who && v.has(pid) && lenient(v.get(pid) as M));
    const staleStrict = (pid: string): boolean => views.some((v, o) => o !== who && v.has(pid) && !lenient(v.get(pid) as M));
    const id = pick(IDS);
    const r = rnd();
    const tag = (s: string): string => `#${String(step)} ${s}`;
    const known = model.map.get(id);
    let expected: Verdict;
    let run: () => Promise<unknown>;
    let name: string;
    if (r < 0.17) {
      // Often the id of an entry that was pruned, so stale objects see it reserved again (other digests, other chain).
      const rid = pruned.size > 0 && rnd() < 0.15 ? pick([...pruned]) : id;
      const [inv, stm, chain] = [pick(INVS), pick(STMS), pick(CHAINS)] as const;
      name = 'reserve';
      trace.push(tag(`reserve ${rid.slice(-1)} inv${INVS.indexOf(inv)} stm${STMS.indexOf(stm)} c${chain}`));
      expected = model.reserve(rid, inv, stm, chain);
      if (expected.wrote && pruned.has(rid) && staleLenient(rid)) lenientReappearances++;
      run = () => reg.reserve(rid, inv, stm, chain);
    } else if (r < 0.26) {
      name = 'abandon';
      trace.push(tag(`abandon ${id.slice(-1)}`));
      expected = model.abandon(id);
      run = () => reg.abandon(id);
    } else if (r < 0.33) {
      const at = pick(ATTEMPTS);
      name = 'markSigning';
      trace.push(tag(`signing ${id.slice(-1)} at${ATTEMPTS.indexOf(at)}`));
      expected = model.markSigning(id, at);
      run = () => reg.markSigning(id, at);
    } else if (r < 0.4) {
      const at = known?.attempt != null && rnd() < 0.8 ? known.attempt : pick(ATTEMPTS);
      name = 'cancelSigning';
      trace.push(tag(`cancelSigning ${id.slice(-1)} at${ATTEMPTS.indexOf(at)}`));
      expected = model.cancelSigning(id, at);
      run = () => reg.cancelSigning(id, at);
    } else if (r < 0.54) {
      const tx = pick(TXS);
      name = 'markSubmitted';
      trace.push(tag(`submit ${id.slice(-1)} tx${TXS.indexOf(tx)}`));
      expected = model.markSubmitted(id, tx);
      run = () => reg.markSubmitted(id, tx);
    } else if (r < 0.7) {
      const tx = known?.txHash != null && rnd() < 0.85 ? known.txHash : pick(TXS);
      const chain = known !== undefined && rnd() < 0.9 ? known.chainId : pick(CHAINS);
      const ev = rnd() < 0.9 ? ek(chain, tx) : pick(JUNK);
      name = 'bindEvidence';
      trace.push(tag(`bind ${id.slice(-1)} c${chain} tx${TXS.indexOf(tx)} ${ev === ek(chain, tx) ? 'ev-ok' : 'ev-junk'}`));
      expected = model.bind(id, chain, tx, ev);
      run = () => reg.bindEvidence(id, chain, tx, ev);
    } else if (r < 0.78) {
      const reason = rnd() < 0.5 ? 'reorged' : 'reverted';
      const tx = known?.txHash != null && rnd() < 0.85 ? known.txHash : pick(TXS);
      const chain = known !== undefined && rnd() < 0.9 ? known.chainId : pick(CHAINS);
      name = `release(${reason})`;
      trace.push(tag(`release ${id.slice(-1)} ${reason} c${chain} tx${TXS.indexOf(tx)}`));
      expected = model.release(id, reason, chain, tx);
      run = () => reg.release(id, reason, chain, tx);
    } else if (r < 0.93) {
      // Prune what the model says is prunable, with an occasional unprunable or unknown id mixed in.
      const prunable = [...model.map.values()].filter((e) => e.phase === 'released' && e.txHash === null && e.attempt === null).map((e) => e.recordId);
      const ids = new Set<string>();
      if (prunable.length > 0) for (let k = 0; k < 1 + Math.floor(rnd() * 3); k++) ids.add(pick(prunable));
      if (rnd() < 0.25) ids.add(id);
      if (rnd() < 0.2 && pruned.size > 0) ids.add(pick([...pruned]));
      const list = [...ids];
      name = 'prune';
      trace.push(tag(`prune ${list.map((x) => x.slice(-1)).join(',') || '-'}`));
      const removing = list.filter((x) => model.map.has(x));
      expected = model.prune([...new Set(list)].sort());
      if (expected.wrote) {
        for (const x of removing) {
          pruned.add(x);
          if (staleLenient(x)) lenientVanishes++;
          if (staleStrict(x)) strictVanishes++;
        }
        prunes++;
      }
      run = () => reg.prune(list);
    } else {
      name = 'get';
      trace.push(tag(`read ${id.slice(-1)}`));
      expected = OK;
      run = async () => {
        expect((await reg.get(id))?.phase).toBe(model.map.get(id)?.phase);
      };
    }
    ops.add(name);
    const where = `${mode} seed ${seed.toString(16)} step ${String(step)}\n${trace.slice(-8).join('\n')}`;

    let actual = 'ok';
    let thrown: unknown;
    if (mode === 'stale') classifyStale(who);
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
      for (const secret of [id, ...TXS, ...INVS, ...STMS, ...JUNK, ...ATTEMPTS]) expect((thrown as P13Error).message, where).not.toContain(secret);
    }

    views[who] = snapshot();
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
      for (const needle of [id, ...TXS, ...INVS, ...ATTEMPTS]) expect(Buffer.from(stored.bytes).includes(Buffer.from(needle, 'utf8')), where).toBe(false);
    } else {
      expect(want, where).toEqual([]);
    }
    for (const e of want) seen.add(e.phase);
    // Lockstep: every registry object sees every generation. Stale: objects only see what they read when they act, and are
    // compared with the model every REFRESH steps (a read that is stale but legitimate must never be refused).
    if (mode === 'lockstep' || step % REFRESH === REFRESH - 1) {
      if (mode === 'stale') for (const o of regs.keys()) classifyStale(o);
      await compareAll(where);
      views = regs.map(() => snapshot());
    }
  }

  if (!tuned) return;
  for (const phase of ['locked', 'signing', 'submitted', 'bound', 'released', 'manual-review'] as const) expect(seen.has(phase), `phase ${phase} never reached`).toBe(true);
  for (const op of ['reserve', 'abandon', 'markSigning', 'cancelSigning', 'markSubmitted', 'bindEvidence', 'release(reorged)', 'release(reverted)', 'prune', 'get']) {
    expect(ops.has(op), `operation ${op} never issued`).toBe(true);
  }
  expect(prunes).toBeGreaterThan(5);
  if (mode === 'stale') {
    expect(lenientVanishes, 'stale objects never saw an abandoned entry vanish').toBeGreaterThan(5);
    expect(strictVanishes, 'an entry held strictly (signing, tombstone, tx) vanished').toBe(0);
    expect(lenientReappearances, 'stale objects never saw an abandoned id reserved again').toBeGreaterThan(0);
    expect(lenientStaleReads, 'no stale read of a lenient entry was exercised').toBeGreaterThan(20);
    expect(strictStaleReads, 'no stale read of a strict entry (signing, tombstone, tx, review) was exercised').toBeGreaterThan(20);
  }
  expect(writes).toBeGreaterThan(100);
  expect(refusals).toBeGreaterThan(100);
}

describe('settlement registry model fuzz', () => {
  for (const seed of EXTRA_STALE_SEEDS) {
    it(`stale views, extra seed 0x${seed.toString(16)}: results match the model, no spurious rollback`, async () => {
      await runFuzz(seed, 'stale', false);
    }, 120_000);
  }
  for (const seed of SEEDS) {
    it(`lockstep: two objects match the model over ${String(STEPS)} operations (seed 0x${seed.toString(16)})`, async () => {
      await runFuzz(seed, 'lockstep');
    }, 120_000);
  }
  for (const seed of SEEDS) {
    it(`stale views: three objects on one kv, rollback check active, match the model over ${String(STEPS)} operations (seed 0x${seed.toString(16)})`, async () => {
      await runFuzz(seed, 'stale');
    }, 120_000);
  }
});
