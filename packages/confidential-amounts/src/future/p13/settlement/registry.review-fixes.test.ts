/**
 * GP-P13-CV M3 review fixes for the settlement registry (R1-SEC-03/04/05/06/07/12/15). Each block names its finding.
 * Entries are planted with hand-made sealed documents where the registry would never write them itself.
 */
import { canonicalize } from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from '../cipher.js';
import { toResultAsync } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { createMemoryKv, type KvPort } from '../store.js';
import { evidenceKeyDigest as ek } from './evidence-key.js';
import { LIMITS, type RegistryEntryV1 } from './model.js';
import { createSettlementRegistry, type SettlementRegistry } from './registry.js';

const NS = 'p13:review-fixes:eip155-31337';
const KEY = `p13-settle:${NS}/registry`;
const SCHEMA = 'ghostpay.p13.settlement-registry/v1';
const AAD = new TextEncoder().encode(`${SCHEMA}|${KEY}`);
const id = (n: number): string => n.toString(16).padStart(32, '0');
const dig = (n: number, tag = 'a'): string => `sha256:${n.toString(16).padStart(63, '0')}${tag}`;
const R1 = id(1);
const R2 = id(2);
const R3 = id(3);
const INV1 = dig(1);
const INV2 = dig(2);
const STM1 = dig(0xb1, 'b');
const STM2 = dig(0xb2, 'b');
const TX1 = `0x${'11'.repeat(32)}`;
const TX2 = `0x${'22'.repeat(32)}`;
const CHAIN = 11155111;
const AT1 = 'a1'.repeat(16);
const AT2 = 'a2'.repeat(16);

const code = async (fn: () => Promise<unknown>): Promise<string> => {
  const r = await toResultAsync(fn);
  return r.ok ? 'ok' : r.code;
};

const newSealer = async (seed = 0x1313): Promise<RecordSealer> =>
  createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(seed) });

type CountingKv = KvPort & { readonly raw: Map<string, Uint8Array>; casCalls: number };
function counting(kv = createMemoryKv()): CountingKv {
  const out = {
    raw: kv.raw,
    casCalls: 0,
    get: (k: string) => kv.get(k),
    keys: (p: string) => kv.keys(p),
    compareAndSet: (k: string, e: Uint8Array | undefined, n: Uint8Array) => {
      out.casCalls++;
      return kv.compareAndSet(k, e, n);
    },
  };
  return out;
}

async function setup() {
  const kv = counting();
  const sealer = await newSealer();
  return { kv, sealer, reg: createSettlementRegistry({ kv, sealer, namespace: NS }) };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const other = (s: Setup): SettlementRegistry => createSettlementRegistry({ kv: s.kv, sealer: s.sealer, namespace: NS });

const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  recordId: R1,
  invoiceDigest: INV1,
  statementDigest: STM1,
  phase: 'locked',
  chainId: CHAIN,
  txHash: null,
  evidenceKeyDigest: null,
  attempt: null,
  ...over,
});
const submitted = (over: Record<string, unknown> = {}) => entry({ phase: 'submitted', txHash: TX1, ...over });
const bound = (over: Record<string, unknown> = {}) =>
  entry({ phase: 'bound', txHash: TX1, evidenceKeyDigest: ek(CHAIN, TX1), ...over });
const doc = (entries: unknown[], generation = 1): unknown => ({ schema: SCHEMA, generation, entries });

async function plant(s: Setup, d: unknown): Promise<void> {
  s.kv.raw.set(KEY, await s.sealer.seal(AAD, new TextEncoder().encode(canonicalize(d))));
}
const snapshot = (s: Setup): string => Buffer.from(s.kv.raw.get(KEY) ?? []).toString('hex');

async function toSubmitted(s: Setup, rid = R1, inv = INV1, tx = TX1) {
  await s.reg.reserve(rid, inv, STM1, CHAIN);
  return s.reg.markSubmitted(rid, tx);
}
async function toBound(s: Setup, rid = R1, inv = INV1, tx = TX1) {
  await toSubmitted(s, rid, inv, tx);
  return s.reg.bindEvidence(rid, CHAIN, tx, ek(CHAIN, tx));
}

describe('R1-SEC-03: release is bound to the recorded transaction', () => {
  it.each(['reverted', 'reorged'] as const)('%s with another tx or chain is a conflict and changes nothing', async (reason) => {
    const s = await setup();
    await toBound(s);
    const before = snapshot(s);
    const calls = s.kv.casCalls;
    expect(await code(() => s.reg.release(R1, reason, CHAIN, TX2))).toBe('P13_RECORD_CONFLICT');
    expect(await code(() => s.reg.release(R1, reason, CHAIN + 1, TX1))).toBe('P13_RECORD_CONFLICT');
    expect(snapshot(s)).toBe(before);
    expect(s.kv.casCalls).toBe(calls);
    expect((await s.reg.get(R1))?.phase).toBe('bound');
  });

  it('a refused release keeps the invoice held; the matching release frees it', async () => {
    const s = await setup();
    await toSubmitted(s);
    expect(await code(() => s.reg.release(R1, 'reverted', CHAIN, TX2))).toBe('P13_RECORD_CONFLICT');
    expect(await code(() => s.reg.reserve(R2, INV1, STM2, CHAIN))).toBe('P13_RECORD_CONFLICT');
    expect((await s.reg.release(R1, 'reverted', CHAIN, TX1)).phase).toBe('released');
    expect((await s.reg.reserve(R2, INV1, STM2, CHAIN)).phase).toBe('locked');
  });

  it('keeps idempotent repeats, and refuses a repeat that names another tx', async () => {
    const s = await setup();
    await toBound(s);
    const reorged = await s.reg.release(R1, 'reorged', CHAIN, TX1);
    expect(await s.reg.release(R1, 'reorged', CHAIN, TX1)).toEqual(reorged);
    const done = await s.reg.release(R1, 'reverted', CHAIN, TX1);
    const calls = s.kv.casCalls;
    expect(await s.reg.release(R1, 'reverted', CHAIN, TX1)).toEqual(done);
    expect(s.kv.casCalls).toBe(calls);
    expect(await code(() => s.reg.release(R1, 'reverted', CHAIN, TX2))).toBe('P13_RECORD_CONFLICT');
  });

  it('an entry without a tx has nothing to release; malformed tx or chain are invalid', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    expect(await code(() => s.reg.release(R1, 'reverted', CHAIN, TX1))).toBe('P13_TRANSITION');
    await s.reg.abandon(R1);
    expect(await code(() => s.reg.release(R1, 'reverted', CHAIN, TX1))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.release(R1, 'reverted', CHAIN, 'x'))).toBe('P13_RECORD_INVALID');
    expect(await code(() => s.reg.release(R1, 'reverted', 0, TX1))).toBe('P13_RECORD_INVALID');
    expect(await code(() => s.reg.release(R3, 'reverted', CHAIN, TX1))).toBe('P13_TRANSITION');
  });
});

describe('R1-SEC-04: bindEvidence requires digestOf({chainId, txHash})', () => {
  it('refuses a foreign or arbitrary evidence key and leaves the entry unchanged', async () => {
    const s = await setup();
    await toSubmitted(s);
    const before = await s.reg.get(R1);
    const snap = snapshot(s);
    for (const bad of [ek(CHAIN, TX2), ek(CHAIN + 1, TX1), `sha256:${'00'.repeat(32)}`]) {
      expect(await code(() => s.reg.bindEvidence(R1, CHAIN, TX1, bad))).toBe('P13_RECORD_CONFLICT');
    }
    expect(await s.reg.get(R1)).toEqual(before);
    expect(snapshot(s)).toBe(snap);
    const good = ek(CHAIN, TX1);
    expect(await s.reg.bindEvidence(R1, CHAIN, TX1, good)).toMatchObject({ phase: 'bound', evidenceKeyDigest: good });
    const calls = s.kv.casCalls;
    expect((await s.reg.bindEvidence(R1, CHAIN, TX1, good)).phase).toBe('bound');
    expect(s.kv.casCalls).toBe(calls);
    expect(await code(() => s.reg.bindEvidence(R1, CHAIN, TX1, `sha256:${'00'.repeat(32)}`))).toBe('P13_RECORD_CONFLICT');
  });

  it('a stored bound entry whose key is not the digest of its own (chain, tx) is refused on read', async () => {
    const s = await setup();
    await plant(s, doc([bound({ evidenceKeyDigest: ek(CHAIN, TX2) })]));
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_INVALID');
    await plant(s, doc([bound()]));
    expect((await other(s).list()).map((e) => e.phase)).toEqual(['bound']);
  });
});

describe('R1-SEC-05: signing phase', () => {
  it('markSigning moves locked to signing with the attempt, idempotently for the same attempt', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    const e = await s.reg.markSigning(R1, AT1);
    expect(e).toEqual({
      recordId: R1,
      invoiceDigest: INV1,
      statementDigest: STM1,
      phase: 'signing',
      chainId: CHAIN,
      txHash: null,
      evidenceKeyDigest: null,
      attempt: AT1,
    });
    expect(Object.isFrozen(e)).toBe(true);
    const calls = s.kv.casCalls;
    expect(await s.reg.markSigning(R1, AT1)).toEqual(e);
    expect(s.kv.casCalls).toBe(calls);
    expect(await other(s).get(R1)).toEqual(e);
    // the idempotent reserve of the same record returns the signing entry, it does not reset it
    expect((await s.reg.reserve(R1, INV1, STM1, CHAIN)).phase).toBe('signing');
  });

  it('a different attempt on a signing entry is a conflict and changes nothing', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.markSigning(R1, AT1);
    const snap = snapshot(s);
    expect(await code(() => other(s).markSigning(R1, AT2))).toBe('P13_RECORD_CONFLICT');
    expect(snapshot(s)).toBe(snap);
    expect((await s.reg.get(R1))?.attempt).toBe(AT1);
  });

  it('markSigning only applies to locked entries; unknown records and malformed attempts are refused', async () => {
    const s = await setup();
    expect(await code(() => s.reg.markSigning(R1, AT1))).toBe('P13_TRANSITION');
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    for (const bad of ['', AT1.toUpperCase(), AT1.slice(1), `${AT1}0`, 'g'.repeat(32)]) {
      expect(await code(() => s.reg.markSigning(R1, bad)), bad).toBe('P13_RECORD_INVALID');
    }
    expect(await code(() => s.reg.markSigning(R1, 7 as unknown as string))).toBe('P13_RECORD_INVALID');
    await s.reg.abandon(R1);
    expect(await code(() => s.reg.markSigning(R1, AT1))).toBe('P13_TRANSITION');
    await toSubmitted(s, R2, INV2, TX2);
    expect(await code(() => s.reg.markSigning(R2, AT1))).toBe('P13_TRANSITION');
    await s.reg.bindEvidence(R2, CHAIN, TX2, ek(CHAIN, TX2));
    expect(await code(() => s.reg.markSigning(R2, AT1))).toBe('P13_TRANSITION');
  });

  it('cancelSigning releases only with the matching attempt (wallet refused definitively)', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    expect(await code(() => s.reg.cancelSigning(R1, AT1))).toBe('P13_TRANSITION');
    await s.reg.markSigning(R1, AT1);
    const snap = snapshot(s);
    expect(await code(() => s.reg.cancelSigning(R1, AT2))).toBe('P13_RECORD_CONFLICT');
    expect(snapshot(s)).toBe(snap);
    const e = await s.reg.cancelSigning(R1, AT1);
    expect(e).toMatchObject({ phase: 'released', txHash: null, evidenceKeyDigest: null, attempt: null });
    expect((await s.reg.reserve(R2, INV1, STM2, CHAIN)).phase).toBe('locked');
    // a repeat after the release landed converges without a write; nothing is signing any more
    const calls = s.kv.casCalls;
    expect(await s.reg.cancelSigning(R1, AT1)).toEqual(e);
    expect(s.kv.casCalls).toBe(calls);
    await toSubmitted(s, R3, dig(3), TX2);
    expect(await code(() => s.reg.cancelSigning(R3, AT1))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.cancelSigning(id(9), AT1))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.cancelSigning(R2, 'zz'))).toBe('P13_RECORD_INVALID');
  });

  it('abandon from signing is a transition error; other phases cannot touch a signing entry', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.markSigning(R1, AT1);
    expect(await code(() => s.reg.abandon(R1))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.bindEvidence(R1, CHAIN, TX1, ek(CHAIN, TX1)))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.release(R1, 'reverted', CHAIN, TX1))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.release(R1, 'reorged', CHAIN, TX1))).toBe('P13_TRANSITION');
    expect((await s.reg.get(R1))?.phase).toBe('signing');
  });

  it('a signing entry blocks every other reservation of its invoice', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.markSigning(R1, AT1);
    expect(await code(() => s.reg.reserve(R2, INV1, STM2, CHAIN))).toBe('P13_RECORD_CONFLICT');
    expect((await s.reg.reserve(R2, INV2, STM2, CHAIN)).phase).toBe('locked');
  });

  it('markSubmitted accepts locked or signing, clears the attempt, and is idempotent', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.markSigning(R1, AT1);
    const e = await s.reg.markSubmitted(R1, TX1);
    expect(e).toMatchObject({ phase: 'submitted', txHash: TX1, attempt: null });
    const calls = s.kv.casCalls;
    expect(await s.reg.markSubmitted(R1, TX1)).toEqual(e);
    expect(s.kv.casCalls).toBe(calls);
    // locked -> submitted without signing still works
    await s.reg.reserve(R2, INV2, STM2, CHAIN);
    expect((await s.reg.markSubmitted(R2, TX2)).phase).toBe('submitted');
  });

  it('markSubmitted on a signing entry with a hash another entry holds conflicts and leaves it signing', async () => {
    const s = await setup();
    await toSubmitted(s);
    await s.reg.reserve(R2, INV2, STM2, CHAIN);
    await s.reg.markSigning(R2, AT1);
    expect(await code(() => s.reg.markSubmitted(R2, TX1))).toBe('P13_RECORD_CONFLICT');
    expect(await s.reg.get(R2)).toMatchObject({ phase: 'signing', attempt: AT1 });
  });

  it('two tabs: tab B can neither abandon nor re-reserve while tab A is signing (R1-SEC-05 race)', async () => {
    const s = await setup();
    const a = s.reg;
    const b = other(s);
    expect((await a.reserve(R1, INV1, STM1, CHAIN)).phase).toBe('locked');
    expect((await b.reserve(R1, INV1, STM1, CHAIN)).phase).toBe('locked');
    await a.markSigning(R1, AT1);
    expect(await code(() => b.abandon(R1))).toBe('P13_TRANSITION');
    expect(await code(() => b.reserve(R2, INV1, STM2, CHAIN))).toBe('P13_RECORD_CONFLICT');
    expect(await code(() => b.markSigning(R1, AT2))).toBe('P13_RECORD_CONFLICT');
    const e = await a.markSubmitted(R1, TX1);
    expect(e).toMatchObject({ phase: 'submitted', txHash: TX1 });
    expect((await b.list()).map((x) => `${x.recordId}:${x.phase}`)).toEqual([`${R1}:submitted`]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['signing without an attempt', entry({ phase: 'signing' })],
    ['signing with a malformed attempt', entry({ phase: 'signing', attempt: AT1.toUpperCase() })],
    ['signing with a tx', entry({ phase: 'signing', attempt: AT1, txHash: TX1 })],
    ['signing with evidence', entry({ phase: 'signing', attempt: AT1, evidenceKeyDigest: ek(CHAIN, TX1) })],
    ['an attempt on a locked entry', entry({ attempt: AT1 })],
    ['an attempt on a submitted entry', submitted({ attempt: AT1 })],
    ['an attempt on a released entry', entry({ phase: 'released', attempt: AT1 })],
    ['an attempt of the wrong type', entry({ phase: 'signing', attempt: 5 })],
    ['a missing attempt key', Object.fromEntries(Object.entries(entry()).filter(([k]) => k !== 'attempt'))],
  ])('decode refuses %s', async (_n, e) => {
    const s = await setup();
    await plant(s, doc([e]));
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_INVALID');
  });

  it('decode accepts a well-formed signing entry', async () => {
    const s = await setup();
    await plant(s, doc([entry({ phase: 'signing', attempt: AT1 })]));
    expect(await s.reg.get(R1)).toMatchObject({ phase: 'signing', attempt: AT1 });
  });
});

describe('R1-SEC-06: capacity and prune', () => {
  const MAXCHAIN = Number.MAX_SAFE_INTEGER;
  const F = (c: string, n: number): string => c.repeat(n);
  /** Largest legal entry of each phase (longest chain id, every non-null field at full length). */
  const maximal = (phase: string, n: number): RegistryEntryV1 => {
    const tx = `0x${n.toString(16).padStart(64, '0')}`;
    const hasTx = phase !== 'locked' && phase !== 'signing';
    return {
      recordId: n.toString(16).padStart(32, '0'),
      invoiceDigest: `sha256:${n.toString(16).padStart(64, '0')}`,
      statementDigest: `sha256:${F('f', 64)}`,
      phase: phase as RegistryEntryV1['phase'],
      chainId: MAXCHAIN,
      txHash: hasTx ? tx : null,
      evidenceKeyDigest: phase === 'bound' ? ek(MAXCHAIN, tx) : null,
      attempt: phase === 'signing' ? F('f', 32) : null,
    };
  };

  it('the largest legal entry is a bound one', () => {
    const sizes = Object.fromEntries(
      ['locked', 'signing', 'submitted', 'bound', 'released', 'manual-review'].map((p) => [p, canonicalize(maximal(p, 1)).length]),
    );
    const max = Math.max(...Object.values(sizes));
    expect(sizes['bound']).toBe(max);
  });

  it('the worst-case document (entry cap, largest entries, largest generation) seals under the byte cap', async () => {
    const sealer = await newSealer();
    const entries = Array.from({ length: LIMITS.registryEntries }, (_v, i) => maximal('bound', i + 1));
    const plain = new TextEncoder().encode(canonicalize({ schema: SCHEMA, generation: Number.MAX_SAFE_INTEGER, entries }));
    const sealed = await sealer.seal(AAD, plain);
    expect(sealed.length).toBe(12 + plain.length + 16);
    expect(sealed.length).toBeLessThanOrEqual(LIMITS.registrySealedBytes);
    // and the cap is not wastefully low: one more worst-case entry per 100 would still fit
    const perEntry = canonicalize(maximal('bound', 1)).length + 1; // plus its separating comma
    expect(sealed.length + 100 * perEntry).toBeLessThanOrEqual(LIMITS.registrySealedBytes);
    // measured values the LIMITS note refers to
    expect([perEntry, sealed.length]).toEqual([460, 942_198]);
  });

  it('every transition succeeds on the last entry of a registry filled to the entry cap with largest entries', async () => {
    const s = await setup();
    const GEN = Number.MAX_SAFE_INTEGER - 40;
    const filler = Array.from({ length: LIMITS.registryEntries - 1 }, (_v, i) => maximal('bound', i + 2));
    // the last entry sorts last (largest record id) and starts `locked`
    const last = { ...maximal('locked', 0), recordId: 'ffffffffffffffffffffffffffffffff', invoiceDigest: `sha256:${F('0', 64)}` };
    await plant(s, doc([...filler, last].map((e) => ({ ...e })), GEN));
    const lastId = 'ffffffffffffffffffffffffffffffff';
    const reg = other(s);
    const check = async (label: string, op: () => Promise<unknown>): Promise<void> => {
      expect(await code(op), label).toBe('ok');
      expect(s.kv.raw.get(KEY)?.length ?? 0, label).toBeLessThanOrEqual(LIMITS.registrySealedBytes);
    };
    const T = `0x${F('e', 64)}`;
    await check('markSigning', () => reg.markSigning(lastId, AT1));
    await check('cancelSigning', () => reg.cancelSigning(lastId, AT1));
    // a second record id for the same invoice after the release, to walk the full lifecycle
    const full = (await reg.list()).length;
    expect(full).toBe(LIMITS.registryEntries);
    await check('prune', () => reg.prune([lastId]));
    await check('reserve', () => reg.reserve(lastId, `sha256:${F('0', 64)}`, STM1, MAXCHAIN));
    await check('markSigning 2', () => reg.markSigning(lastId, AT2));
    await check('markSubmitted', () => reg.markSubmitted(lastId, T));
    await check('bindEvidence', () => reg.bindEvidence(lastId, MAXCHAIN, T, ek(MAXCHAIN, T)));
    await check('release reorged', () => reg.release(lastId, 'reorged', MAXCHAIN, T));
    await check('bindEvidence again', () => reg.bindEvidence(lastId, MAXCHAIN, T, ek(MAXCHAIN, T)));
    await check('release reverted', () => reg.release(lastId, 'reverted', MAXCHAIN, T));
    await check('bind re-included', () => reg.bindEvidence(lastId, MAXCHAIN, T, ek(MAXCHAIN, T)));
    await check('manual-review write', async () => {
      const r = await toResultAsync(() => reg.markSubmitted(lastId, `0x${F('d', 64)}`));
      if (r.ok || r.code !== 'P13_RECORD_CONFLICT') throw new Error('expected the review conflict');
    });
    expect((await reg.get(lastId))?.phase).toBe('manual-review');
    expect((await reg.list()).length).toBe(LIMITS.registryEntries);
    // at the entry cap a new record is refused; the refusal changes nothing
    const snap = snapshot(s);
    expect(await code(() => reg.reserve(id(0x7777), dig(0x7777), STM1, CHAIN))).toBe('P13_RECORD_LIMIT');
    expect(snapshot(s)).toBe(snap);
  }, 120_000);

  it('a write at the largest generation is refused instead of producing an unsafe number', async () => {
    const s = await setup();
    await plant(s, doc([entry()], Number.MAX_SAFE_INTEGER));
    expect((await s.reg.list()).length).toBe(1);
    expect(await code(() => s.reg.markSigning(R1, AT1))).toBe('P13_RECORD_LIMIT');
    expect((await s.reg.get(R1))?.phase).toBe('locked');
  });

  describe('prune', () => {
    it('removes only released entries that never held a tx, and returns them', async () => {
      const s = await setup();
      await s.reg.reserve(R1, INV1, STM1, CHAIN);
      await s.reg.abandon(R1);
      await s.reg.reserve(R2, INV2, STM2, CHAIN);
      await s.reg.markSigning(R2, AT1);
      await s.reg.cancelSigning(R2, AT1);
      await s.reg.reserve(R3, INV1, STM1, CHAIN);
      const removed = await s.reg.prune([R2, R1, R2]);
      expect(removed.map((e) => e.recordId)).toEqual([R1, R2]);
      expect(Object.isFrozen(removed)).toBe(true);
      expect(removed.every((e) => e.phase === 'released' && e.txHash === null && Object.isFrozen(e))).toBe(true);
      expect((await s.reg.list()).map((e) => e.recordId)).toEqual([R3]);
      // survives a fresh object
      expect((await other(s).list()).map((e) => e.recordId)).toEqual([R3]);
    });

    it('anything else is a transition error and nothing is removed', async () => {
      const s = await setup();
      await s.reg.reserve(R1, INV1, STM1, CHAIN);
      await s.reg.abandon(R1);
      await toSubmitted(s, R2, INV2, TX2);
      await s.reg.release(R2, 'reverted', CHAIN, TX2); // released but it held a tx: never pruned
      await s.reg.reserve(R3, INV1, STM1, CHAIN);
      const snap = snapshot(s);
      const calls = s.kv.casCalls;
      for (const ids of [[R1, R2], [R1, R3], [R3], [id(9), R3], [R2, id(9), R1]]) {
        expect(await code(() => s.reg.prune(ids)), ids.join()).toBe('P13_TRANSITION');
      }
      await s.reg.markSigning(R3, AT1);
      const snap2 = snapshot(s);
      expect(await code(() => s.reg.prune([R1, R3]))).toBe('P13_TRANSITION');
      expect(snapshot(s)).toBe(snap2);
      expect(snap).not.toBe(snap2);
      expect(s.kv.casCalls).toBe(calls + 1);
      expect((await s.reg.list()).length).toBe(3);
    });

    it('is retry-idempotent: unknown ids are ignored, so a repeat after a lost acknowledgment succeeds with nothing removed', async () => {
      const s = await setup();
      await s.reg.reserve(R1, INV1, STM1, CHAIN);
      await s.reg.abandon(R1);
      await s.reg.reserve(R2, INV2, STM2, CHAIN);
      await s.reg.abandon(R2);
      await s.reg.reserve(R3, INV1, STM1, CHAIN);
      let lose = true;
      const kv: KvPort = {
        get: (k) => s.kv.get(k),
        keys: (p) => s.kv.keys(p),
        compareAndSet: async (k, e, n) => {
          const ok = await s.kv.compareAndSet(k, e, n);
          if (lose) {
            lose = false;
            throw new Error('connection lost');
          }
          return ok;
        },
      };
      const reg = createSettlementRegistry({ kv, sealer: s.sealer, namespace: NS });
      await expect(reg.prune([R1, R2])).rejects.toThrow('connection lost');
      const calls = s.kv.casCalls;
      const snap = snapshot(s);
      expect(await reg.prune([R1, R2])).toEqual([]); // already pruned
      expect(s.kv.casCalls).toBe(calls);
      expect(snapshot(s)).toBe(snap);
      expect((await reg.list()).map((e) => e.recordId)).toEqual([R3]);
    });

    it('known ids are pruned and unknown ones ignored in one call; only the removed entries are returned', async () => {
      const s = await setup();
      await s.reg.reserve(R1, INV1, STM1, CHAIN);
      await s.reg.abandon(R1);
      await s.reg.reserve(R3, INV1, STM1, CHAIN);
      expect((await s.reg.prune([id(9), R1])).map((e) => e.recordId)).toEqual([R1]);
      expect((await s.reg.list()).map((e) => e.recordId)).toEqual([R3]);
      expect(await s.reg.prune([id(9), R1])).toEqual([]);
    });

    it('refuses submitted, bound and manual-review entries', async () => {
      const s = await setup();
      await toSubmitted(s, R1, INV1, TX1);
      expect(await code(() => s.reg.prune([R1]))).toBe('P13_TRANSITION');
      await s.reg.bindEvidence(R1, CHAIN, TX1, ek(CHAIN, TX1));
      expect(await code(() => s.reg.prune([R1]))).toBe('P13_TRANSITION');
      await s.reg.markSubmitted(R1, TX2).catch(() => undefined);
      expect((await s.reg.get(R1))?.phase).toBe('manual-review');
      expect(await code(() => s.reg.prune([R1]))).toBe('P13_TRANSITION');
    });

    it('an empty list writes nothing; malformed input is invalid', async () => {
      const s = await setup();
      await s.reg.reserve(R1, INV1, STM1, CHAIN);
      const calls = s.kv.casCalls;
      expect(await s.reg.prune([])).toEqual([]);
      expect(s.kv.casCalls).toBe(calls);
      expect(await code(() => s.reg.prune('x' as unknown as string[]))).toBe('P13_RECORD_INVALID');
      expect(await code(() => s.reg.prune(['nope']))).toBe('P13_RECORD_INVALID');
      expect(await code(() => s.reg.prune([R1, 5 as unknown as string]))).toBe('P13_RECORD_INVALID');
      expect(await code(() => s.reg.prune(new Array<string>(LIMITS.registryEntries + 1).fill(R1)))).toBe('P13_RECORD_INVALID');
    });

    it('frees space: a registry filled to the cap accepts a new record after pruning', async () => {
      const s = await setup();
      const entries = Array.from({ length: LIMITS.registryEntries }, (_v, i) =>
        entry({ recordId: id(i + 1), invoiceDigest: dig(i + 1), phase: 'released' }),
      );
      await plant(s, doc(entries));
      const nid = id(LIMITS.registryEntries + 1);
      expect(await code(() => s.reg.reserve(nid, dig(LIMITS.registryEntries + 1), STM1, CHAIN))).toBe('P13_RECORD_LIMIT');
      expect((await s.reg.prune([id(1), id(2)])).length).toBe(2);
      expect((await s.reg.reserve(nid, dig(LIMITS.registryEntries + 1), STM1, CHAIN)).phase).toBe('locked');
    });
  });
});

describe('R1-SEC-07: a read newer than any seen must descend from the last seen document', () => {
  it('the finding scenario: reset to generation 1, extend past the old head with a fresh object', async () => {
    const s = await setup();
    const a = s.reg;
    await a.reserve(R1, INV1, STM1, CHAIN);
    const gen1 = Uint8Array.from(s.kv.raw.get(KEY) ?? []);
    await a.markSubmitted(R1, TX1);
    await a.bindEvidence(R1, CHAIN, TX1, ek(CHAIN, TX1)); // generation 3, bound
    expect((await a.get(R1))?.phase).toBe('bound');
    s.kv.raw.set(KEY, gen1); // storage reset
    const b = other(s);
    await b.abandon(R1);
    await b.reserve(R2, INV1, STM2, CHAIN);
    await b.markSubmitted(R2, TX2); // generation 4, beyond A's head 3
    expect(await code(() => a.list())).toBe('P13_RECORD_ROLLBACK');
    expect(await code(() => a.get(R1))).toBe('P13_RECORD_ROLLBACK');
    expect(await code(() => a.reserve(R3, INV2, STM1, CHAIN))).toBe('P13_RECORD_ROLLBACK');
  });

  const seenSubmitted = [submitted()];
  const seenBound = [bound()];
  it.each<[string, unknown[], unknown[]]>([
    ['a bound entry disappears', seenBound, []],
    ['a submitted entry disappears', seenSubmitted, []],
    ['a released entry that held a tx disappears', [submitted({ phase: 'released' })], []],
    ['a manual-review entry disappears', [submitted({ phase: 'manual-review' })], []],
    ['a seen tx hash is replaced', seenSubmitted, [submitted({ txHash: TX2 })]],
    ['a seen tx hash becomes null', seenSubmitted, [entry({ phase: 'released' })]],
    ['a bound entry returns to locked', seenBound, [entry()]],
    ['a submitted entry returns to locked', seenSubmitted, [entry()]],
    ['a submitted entry returns to signing', seenSubmitted, [entry({ phase: 'signing', attempt: AT1 })]],
    ['a manual-review entry leaves review', [submitted({ phase: 'manual-review' })], [submitted()]],
    ['a manual-review entry without a tx disappears', [entry({ phase: 'manual-review' })], []],
    ['a manual-review entry without a tx leaves review', [entry({ phase: 'manual-review' })], [entry({ phase: 'released' })]],
    ['a manual-review entry without a tx changes its chain id', [entry({ phase: 'manual-review' })], [entry({ phase: 'manual-review', chainId: CHAIN + 1 })]],
    ['a manual-review entry replaces its tx', [submitted({ phase: 'manual-review' })], [submitted({ phase: 'manual-review', txHash: TX2 })]],
    ['a released entry that held a tx loses it', [submitted({ phase: 'released' })], [entry({ phase: 'released' })]],
    ['the chain id changes', seenSubmitted, [submitted({ chainId: CHAIN + 1 })]],
    ['the invoice digest changes', seenSubmitted, [submitted({ invoiceDigest: INV2 })]],
    ['the statement digest changes', seenSubmitted, [submitted({ statementDigest: STM2 })]],
  ])('refuses a newer document where %s', async (_n, before, after) => {
    const s = await setup();
    await plant(s, doc(before, 1));
    const reader = other(s);
    expect((await reader.list()).length).toBe(before.length);
    await plant(s, doc(after, 2));
    expect(await code(() => reader.list())).toBe('P13_RECORD_ROLLBACK');
    // a fresh object has seen nothing and cannot know
    expect(await code(() => other(s).list())).toBe('ok');
  });

  it.each<[string, unknown[], unknown[]]>([
    ['locked to signing, submitted, bound', [entry()], [bound()]],
    ['locked to released (abandon)', [entry()], [entry({ phase: 'released' })]],
    ['signing to released (cancel)', [entry({ phase: 'signing', attempt: AT1 })], [entry({ phase: 'released' })]],
    ['signing to submitted', [entry({ phase: 'signing', attempt: AT1 })], [submitted()]],
    ['signing unchanged', [entry({ phase: 'signing', attempt: AT1 })], [entry({ phase: 'signing', attempt: AT1 })]],
    ['bound to submitted (reorg)', seenBound, seenSubmitted],
    ['bound to released (revert)', seenBound, [submitted({ phase: 'released' })]],
    ['released with tx back to bound (re-included)', [submitted({ phase: 'released' })], seenBound],
    ['submitted to manual-review', seenSubmitted, [submitted({ phase: 'manual-review' })]],
    ['released without a tx to manual-review', [entry({ phase: 'released' })], [entry({ phase: 'manual-review' })]],
    ['released without a tx pruned', [entry({ phase: 'released' })], []],
    ['manual-review without a tx gains the late tx', [entry({ phase: 'manual-review' })], [submitted({ phase: 'manual-review' })]],
    ['released without a tx to manual-review with the late tx', [entry({ phase: 'released' })], [submitted({ phase: 'manual-review' })]],
    ['locked entry pruned after abandon (vanishes)', [entry()], []],
    ['signing entry pruned after cancel (vanishes)', [entry({ phase: 'signing', attempt: AT1 })], []],
    ['a tx-less signing entry returns to locked (abandoned, pruned, reserved again)', [entry({ phase: 'signing', attempt: AT1 })], [entry()]],
    ['a tx-less signing entry is signed again under another attempt', [entry({ phase: 'signing', attempt: AT1 })], [entry({ phase: 'signing', attempt: AT2 })]],
    ['a tx-less released entry is reserved again with other digests and chain', [entry({ phase: 'released' })], [entry({ invoiceDigest: INV2, statementDigest: STM2, chainId: CHAIN + 1 })]],
    ['a tx-less released entry is reserved again and broadcast', [entry({ phase: 'released' })], [submitted()]],
    ['new entries appear', [], [entry(), entry({ recordId: R2, invoiceDigest: INV2 })]],
  ])('accepts a legitimate newer document: %s', async (_n, before, after) => {
    const s = await setup();
    await plant(s, doc(before, 1));
    const reader = other(s);
    await reader.list();
    await plant(s, doc(after, 3));
    expect((await reader.list()).length).toBe(after.length);
  });

  it('a legitimate multi-writer sequence passes on every object, including prune', async () => {
    const s = await setup();
    const regs = [s.reg, other(s), other(s)];
    const [a, b, c] = regs as [SettlementRegistry, SettlementRegistry, SettlementRegistry];
    await a.reserve(R1, INV1, STM1, CHAIN);
    await b.markSigning(R1, AT1);
    await c.markSubmitted(R1, TX1);
    await a.bindEvidence(R1, CHAIN, TX1, ek(CHAIN, TX1));
    await b.release(R1, 'reorged', CHAIN, TX1);
    await c.bindEvidence(R1, CHAIN, TX1, ek(CHAIN, TX1));
    await a.release(R1, 'reverted', CHAIN, TX1);
    await b.reserve(R2, INV1, STM2, CHAIN);
    await c.markSigning(R2, AT2);
    await a.cancelSigning(R2, AT2);
    await b.reserve(R3, INV2, STM1, CHAIN);
    await c.abandon(R3);
    // everyone last saw R2 and R3 as released without a tx, so another object may prune them
    for (const r of regs) await r.list();
    expect((await a.prune([R2, R3])).length).toBe(2);
    for (const r of regs) expect((await r.list()).map((e) => e.recordId)).toEqual([R1]);
    // R1 was released with a tx: it stays
    expect((await b.get(R1))?.phase).toBe('released');
  });

  describe('R2: an entry last seen without a tx may legitimately vanish or come back (abandon, cancel, prune, reserve again)', () => {
    it('abandon + prune by another object leaves the stale object reading fine', async () => {
      const s = await setup();
      const a = s.reg;
      const b = other(s);
      await a.reserve(R1, INV1, STM1, CHAIN); // A last saw R1 `locked`
      await b.abandon(R1);
      await b.prune([R1]);
      expect(await a.list()).toEqual([]);
      expect(await a.get(R1)).toBeUndefined();
      // and it keeps working after further writes by the other object
      await b.reserve(R2, INV1, STM2, CHAIN);
      expect((await a.list()).map((e) => e.recordId)).toEqual([R2]);
      expect((await a.reserve(R3, INV2, STM1, CHAIN)).phase).toBe('locked');
    });

    it('abandon + prune + reserve again (other digests, other chain) by another object', async () => {
      const s = await setup();
      const a = s.reg;
      const b = other(s);
      await a.reserve(R1, INV1, STM1, CHAIN);
      await b.abandon(R1);
      await b.prune([R1]);
      await b.reserve(R1, INV2, STM2, CHAIN + 1);
      await b.markSigning(R1, AT1);
      expect(await a.get(R1)).toMatchObject({ invoiceDigest: INV2, statementDigest: STM2, chainId: CHAIN + 1, phase: 'signing', attempt: AT1 });
      await b.markSubmitted(R1, TX1);
      expect(await a.get(R1)).toMatchObject({ phase: 'submitted', txHash: TX1 });
    });

    it('repro 2: A reserves R1 and R2; B signs, cancels and prunes R1; A then writes R2', async () => {
      const s = await setup();
      const a = s.reg;
      const b = other(s);
      await a.reserve(R1, INV1, STM1, CHAIN);
      await a.reserve(R2, INV2, STM2, CHAIN);
      await b.markSigning(R1, AT1);
      await b.cancelSigning(R1, AT1);
      await b.prune([R1]);
      expect((await a.markSigning(R2, AT1)).phase).toBe('signing');
      expect((await b.list()).map((e) => e.recordId)).toEqual([R2]);
    });

    it('a stale object that saw the entry signing reads a cancel, prune and re-reserve', async () => {
      const s = await setup();
      const a = s.reg;
      const b = other(s);
      await a.reserve(R1, INV1, STM1, CHAIN);
      await a.markSigning(R1, AT1); // A last saw R1 `signing`
      await b.cancelSigning(R1, AT1);
      await b.prune([R1]);
      await b.reserve(R1, INV1, STM1, CHAIN);
      expect(await a.get(R1)).toMatchObject({ phase: 'locked', attempt: null });
    });

    it('the object that pruned reads its own world, and a fresh object agrees', async () => {
      const s = await setup();
      const a = s.reg;
      const b = other(s);
      await a.reserve(R1, INV1, STM1, CHAIN);
      await b.abandon(R1);
      await b.prune([R1]);
      await b.reserve(R1, INV2, STM2, CHAIN);
      expect((await a.list()).map((e) => `${e.recordId}:${e.invoiceDigest}`)).toEqual((await other(s).list()).map((e) => `${e.recordId}:${e.invoiceDigest}`));
    });

    it('an entry that held a tx is still strict: it cannot vanish, and its tx cannot change', async () => {
      const s = await setup();
      const a = s.reg;
      const b = other(s);
      await toSubmitted(s); // A last saw R1 `submitted` with TX1
      await b.release(R1, 'reverted', CHAIN, TX1);
      expect((await a.get(R1))?.phase).toBe('released');
      // the entry is not prunable; planting a document without it is a rollback
      await plant(s, doc([], 10));
      expect(await code(() => a.list())).toBe('P13_RECORD_ROLLBACK');
    });
  });
});

describe('R1-SEC-12: the stored value is length-checked before it is copied', () => {
  it('an oversize typed array is refused by its intrinsic length without being iterated or copied', async () => {
    let iterated = 0;
    class Spy extends Uint8Array {
      override [Symbol.iterator](): ReturnType<Uint8Array[typeof Symbol.iterator]> {
        iterated++;
        return super[Symbol.iterator]();
      }
    }
    const big = new Spy(LIMITS.registrySealedBytes + 1);
    const kv: KvPort = { get: () => Promise.resolve(big), keys: () => Promise.resolve([]), compareAndSet: () => Promise.resolve(false) };
    const reg = createSettlementRegistry({ kv, sealer: await newSealer(), namespace: NS });
    expect(await code(() => reg.list())).toBe('P13_RECORD_LIMIT');
    expect(await code(() => reg.reserve(R1, INV1, STM1, CHAIN))).toBe('P13_RECORD_LIMIT');
    expect(iterated).toBe(0);
  });

  it('a subclass that lies about its length cannot dodge the cap', async () => {
    class Liar extends Uint8Array {}
    Object.defineProperty(Liar.prototype, 'length', { get: () => 1 });
    const kv: KvPort = {
      get: () => Promise.resolve(new Liar(LIMITS.registrySealedBytes + 1)),
      keys: () => Promise.resolve([]),
      compareAndSet: () => Promise.resolve(false),
    };
    const reg = createSettlementRegistry({ kv, sealer: await newSealer(), namespace: NS });
    expect(await code(() => reg.list())).toBe('P13_RECORD_LIMIT');
  });

  it('an over-long own iterator is never consulted: the copy is exactly the intrinsic bytes', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    const real = s.kv.raw.get(KEY) as Uint8Array;
    let yielded = 0;
    class Evil extends Uint8Array {
      override *[Symbol.iterator](): ReturnType<Uint8Array[typeof Symbol.iterator]> {
        for (let i = 0; i < LIMITS.registrySealedBytes + 5000; i++) {
          yielded++;
          yield 0;
        }
      }
    }
    const opened: number[] = [];
    const sealer: RecordSealer = {
      ...s.sealer,
      open: (a, b) => {
        opened.push(b.length);
        return s.sealer.open(a, b);
      },
    };
    const kv: KvPort = { get: () => Promise.resolve(new Evil(real)), keys: () => Promise.resolve([]), compareAndSet: () => Promise.resolve(false) };
    const list = await createSettlementRegistry({ kv, sealer, namespace: NS }).list();
    expect(list.length).toBe(1);
    expect(yielded).toBe(0);
    expect(opened).toEqual([real.length]);
  });

  it('a detached buffer is a coded failure, not a raw TypeError', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    const copy = Uint8Array.from(s.kv.raw.get(KEY) as Uint8Array);
    structuredClone(copy.buffer, { transfer: [copy.buffer] });
    const kv: KvPort = { get: () => Promise.resolve(copy), keys: () => Promise.resolve([]), compareAndSet: () => Promise.resolve(false) };
    expect(await code(() => createSettlementRegistry({ kv, sealer: s.sealer, namespace: NS }).list())).toBe('P13_RECORD_AUTH');
  });

  it('a value that is not a typed array is invalid, and a valid cross-subclass value still reads', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    const stored = s.kv.raw.get(KEY) as Uint8Array;
    const bad: KvPort = { get: () => Promise.resolve([1, 2, 3] as unknown as Uint8Array), keys: () => Promise.resolve([]), compareAndSet: () => Promise.resolve(false) };
    expect(await code(() => createSettlementRegistry({ kv: bad, sealer: s.sealer, namespace: NS }).list())).toBe('P13_RECORD_INVALID');
    class Sub extends Uint8Array {}
    const ok: KvPort = { get: () => Promise.resolve(Sub.from(stored)), keys: () => Promise.resolve([]), compareAndSet: () => Promise.resolve(false) };
    expect((await createSettlementRegistry({ kv: ok, sealer: s.sealer, namespace: NS }).list()).length).toBe(1);
  });
});

describe('R1-SEC-15 (registry part): submitted and bound entries must hold a tx', () => {
  it('refuses a submitted entry with a null tx, and a bound entry with a null tx', async () => {
    const s = await setup();
    await plant(s, doc([entry({ phase: 'submitted' })]));
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_INVALID');
    await plant(s, doc([entry({ phase: 'bound', evidenceKeyDigest: ek(CHAIN, TX1) })]));
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_INVALID');
  });

  it('a released or manual-review entry may have no tx (abandoned, then a late hash), and decodes', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.abandon(R1);
    await expect(s.reg.markSubmitted(R1, TX1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect(await other(s).get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX1 });
  });

  it('a manual-review entry without a tx decodes (documents written before the late hash was stored)', async () => {
    const s = await setup();
    await plant(s, doc([entry({ phase: 'manual-review' })]));
    expect(await s.reg.get(R1)).toMatchObject({ phase: 'manual-review', txHash: null });
  });
});

describe('R2: a late markSubmitted never loses the broadcast hash', () => {
  it('after abandon: the hash and chain are stored in the manual-review entry, and survive a fresh object', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.abandon(R1);
    await expect(s.reg.markSubmitted(R1, TX1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT', retryable: false });
    const want = { phase: 'manual-review', txHash: TX1, chainId: CHAIN, evidenceKeyDigest: null, attempt: null };
    expect(await s.reg.get(R1)).toMatchObject(want);
    expect(await other(s).get(R1)).toMatchObject(want);
  });

  it('after cancelSigning (the wallet refused, then the hash arrived anyway)', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.markSigning(R1, AT1);
    await s.reg.cancelSigning(R1, AT1);
    await expect(s.reg.markSubmitted(R1, TX1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect(await s.reg.get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX1, attempt: null });
  });

  it('the cancelSigning race: B cancels with the readable attempt and reserves R2; A late hash stays in the R1 review entry', async () => {
    const s = await setup();
    const a = s.reg;
    const b = other(s);
    await a.reserve(R1, INV1, STM1, CHAIN);
    await a.markSigning(R1, AT1);
    const seen = await b.get(R1);
    await b.cancelSigning(R1, seen?.attempt as string);
    await b.reserve(R2, INV1, STM2, CHAIN);
    await expect(a.markSubmitted(R1, TX1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect(await b.get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX1 });
    expect(await b.get(R2)).toMatchObject({ phase: 'locked', txHash: null });
    // the hash is on record for R1: R2 cannot claim it, and the invoice is still held
    expect(await code(() => b.markSubmitted(R2, TX1))).toBe('P13_RECORD_CONFLICT');
    expect(await code(() => b.reserve(R3, INV1, STM1, CHAIN))).toBe('P13_RECORD_CONFLICT');
    // nothing can prune the review entry
    expect(await code(() => b.prune([R1]))).toBe('P13_TRANSITION');
  });

  it('a manual-review entry without a tx takes the late hash and still reports the conflict', async () => {
    const s = await setup();
    await plant(s, doc([entry({ phase: 'manual-review' })]));
    await expect(s.reg.markSubmitted(R1, TX1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect(await other(s).get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX1 });
  });

  it('a manual-review entry that holds another tx keeps it: conflict, nothing written', async () => {
    const s = await setup();
    await toSubmitted(s);
    await s.reg.markSubmitted(R1, TX2).catch(() => undefined); // review, keeps TX1
    const snap = snapshot(s);
    const calls = s.kv.casCalls;
    await expect(s.reg.markSubmitted(R1, TX2)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect(snapshot(s)).toBe(snap);
    expect(s.kv.casCalls).toBe(calls);
    expect(await s.reg.get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX1 });
  });

  it('a repeat with the stored hash on a review entry is a transition error and writes nothing', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.abandon(R1);
    await s.reg.markSubmitted(R1, TX1).catch(() => undefined);
    const calls = s.kv.casCalls;
    expect(await code(() => s.reg.markSubmitted(R1, TX1))).toBe('P13_TRANSITION');
    expect(s.kv.casCalls).toBe(calls);
  });

  it('a hash another entry already holds is not stored twice: the entry goes to review without it', async () => {
    const s = await setup();
    await toSubmitted(s, R2, INV2, TX1);
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.abandon(R1);
    await expect(s.reg.markSubmitted(R1, TX1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect(await s.reg.get(R1)).toMatchObject({ phase: 'manual-review', txHash: null });
    expect(await s.reg.get(R2)).toMatchObject({ phase: 'submitted', txHash: TX1 });
    // a review entry without a tx and a hash held elsewhere: conflict, nothing written
    const calls = s.kv.casCalls;
    await expect(s.reg.markSubmitted(R1, TX1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect(s.kv.casCalls).toBe(calls);
  });

  it('the late hash is on the same chain as the entry; the same hash on another chain is a different transaction', async () => {
    const s = await setup();
    await toSubmitted(s, R2, INV2, TX1);
    await s.reg.reserve(R1, INV1, STM1, CHAIN + 1);
    await s.reg.abandon(R1);
    await s.reg.markSubmitted(R1, TX1).catch(() => undefined);
    expect(await s.reg.get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX1, chainId: CHAIN + 1 });
  });

  it('a lost acknowledgment of the review write: the hash is already stored and the retry is a transition error', async () => {
    const s = await setup();
    await s.reg.reserve(R1, INV1, STM1, CHAIN);
    await s.reg.abandon(R1);
    let lose = true;
    const kv: KvPort = {
      get: (k) => s.kv.get(k),
      keys: (p) => s.kv.keys(p),
      compareAndSet: async (k, e, n) => {
        const ok = await s.kv.compareAndSet(k, e, n);
        if (lose) {
          lose = false;
          throw new Error('connection lost');
        }
        return ok;
      },
    };
    const reg = createSettlementRegistry({ kv, sealer: s.sealer, namespace: NS });
    await expect(reg.markSubmitted(R1, TX1)).rejects.toThrow('connection lost');
    expect(await code(() => reg.markSubmitted(R1, TX1))).toBe('P13_TRANSITION');
    expect(await reg.get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX1 });
  });

  it('a stale object that saw the entry released reads the review entry with the hash', async () => {
    const s = await setup();
    const a = s.reg;
    const b = other(s);
    await a.reserve(R1, INV1, STM1, CHAIN);
    await a.abandon(R1); // A last saw R1 released, no tx
    await b.markSubmitted(R1, TX1).catch(() => undefined);
    expect(await a.get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX1 });
  });
});
