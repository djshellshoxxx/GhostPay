import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { canonicalize } from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from '../cipher.js';
import { P13Error, toResultAsync } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { P13_STATES, type P13State } from '../lifecycle.js';
import { createMemoryKv, type KvPort } from '../store.js';
import { evidenceKeyDigest as ek } from './evidence-key.js';
import { LIMITS, type RegistryEntryV1, type RegistryPhase } from './model.js';
import { compareWithRecord, createSettlementRegistry, type SettlementRegistry } from './registry.js';

const NS = 'p13:registry-test:eip155-31337';
const KEY = `p13-settle:${NS}/registry`;
const AAD = (key: string): Uint8Array => new TextEncoder().encode(`ghostpay.p13.settlement-registry/v1|${key}`);
const R1 = '00000000000000000000000000000001';
const R2 = '00000000000000000000000000000002';
const R3 = '00000000000000000000000000000003';
const INV1 = `keccak256:${'a1'.repeat(32)}`;
const INV2 = `keccak256:${'a2'.repeat(32)}`;
const STM1 = `sha256:${'b1'.repeat(32)}`;
const STM2 = `sha256:${'b2'.repeat(32)}`;
const TX1 = `0x${'11'.repeat(32)}`;
const TX2 = `0x${'22'.repeat(32)}`;
const CHAIN = 11155111;
const AT1 = 'a1'.repeat(16);
/** The evidence keys the registry accepts: `digestOf({chainId, txHash})` of the recorded tx (R1-SEC-04). */
const EV1 = ek(CHAIN, TX1);
const EV2 = ek(CHAIN, TX2);

const code = async (fn: () => Promise<unknown>): Promise<string> => {
  const r = await toResultAsync(fn);
  return r.ok ? 'ok' : r.code;
};

async function newSealer(seed = 0x1313): Promise<RecordSealer> {
  return createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(seed) });
}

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

async function setup(namespace = NS) {
  const kv = counting();
  const sealer = await newSealer();
  const reg = createSettlementRegistry({ kv, sealer, namespace });
  return { kv, sealer, reg };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const reserve = (reg: SettlementRegistry, id = R1, inv = INV1, stm = STM1, chain = CHAIN) => reg.reserve(id, inv, stm, chain);

/** The caller rule (spec section 6): reserve, then markSigning before the wallet is asked, then markSubmitted. */
async function toSigning(reg: SettlementRegistry, id = R1, inv = INV1, stm = STM1, chain = CHAIN, attempt = AT1) {
  await reserve(reg, id, inv, stm, chain);
  return reg.markSigning(id, attempt);
}

async function toSubmitted({ reg }: Setup, id = R1, inv = INV1, tx = TX1) {
  await toSigning(reg, id, inv);
  return reg.markSubmitted(id, tx);
}

async function toBound(s: Setup, id = R1, inv = INV1, tx = TX1) {
  await toSubmitted(s, id, inv, tx);
  return s.reg.bindEvidence(id, CHAIN, tx, ek(CHAIN, tx));
}

/** Seals hand-made JSON exactly like the registry does, to craft documents the registry would never write. */
async function sealDoc(sealer: RecordSealer, doc: unknown, key = KEY): Promise<Uint8Array> {
  return sealer.seal(AAD(key), new TextEncoder().encode(canonicalize(doc)));
}

function entry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    recordId: R1,
    invoiceDigest: INV1,
    statementDigest: STM1,
    phase: 'locked',
    chainId: CHAIN,
    txHash: null,
    evidenceKeyDigest: null,
    attempt: null,
    ...over,
  };
}

const doc = (entries: unknown[], generation = 1): unknown => ({ schema: 'ghostpay.p13.settlement-registry/v1', generation, entries });

async function plant(s: Setup, d: unknown): Promise<void> {
  s.kv.raw.set(KEY, await sealDoc(s.sealer, d));
}

describe('namespace and key', () => {
  it('accepts the store namespace shape and refuses others', async () => {
    const kv = createMemoryKv();
    const sealer = await newSealer();
    expect(() => createSettlementRegistry({ kv, sealer, namespace: NS })).not.toThrow();
    for (const bad of ['', 'Upper', 'has/slash', '-lead', 'a'.repeat(129), 'sp ace']) {
      expect(() => createSettlementRegistry({ kv, sealer, namespace: bad })).toThrow(P13Error);
    }
    expect(() => createSettlementRegistry({ kv, sealer, namespace: 7 as unknown as string })).toThrow(P13Error);
    expect(() => createSettlementRegistry({ kv, sealer, namespace: 'a'.repeat(128) })).not.toThrow();
  });

  it('refuses deps that are not an object with P13_RECORD_INVALID, not a foreign TypeError (FE-7)', () => {
    for (const deps of [null, undefined, 5, 'deps']) {
      expect(() => createSettlementRegistry(deps as never)).toThrow(expect.objectContaining({ code: 'P13_RECORD_INVALID' }));
    }
  });

  it('writes exactly one key and no plaintext id, tx hash or digest', async () => {
    const s = await setup();
    await toBound(s);
    await toSigning(s.reg, R2, INV2, STM2, 1);
    await s.reg.markSubmitted(R2, TX2);
    expect([...s.kv.raw.keys()]).toEqual([KEY]);
    expect(KEY).not.toContain(R1);
    const ascii = [R1, R2, TX1, TX2, TX1.slice(2), INV1, INV2, STM1, EV1, 'sha256', 'keccak256', 'recordId', 'locked'];
    const raw = [R1, R2, TX1.slice(2), TX2.slice(2), INV1.slice(10), INV2.slice(10), STM1.slice(7), EV1.slice(7)];
    for (const bytes of s.kv.raw.values()) {
      const buf = Buffer.from(bytes);
      for (const n of ascii) expect(buf.includes(Buffer.from(n, 'utf8')), `ascii ${n.slice(0, 8)}`).toBe(false);
      for (const n of raw) expect(buf.includes(Buffer.from(n, 'hex')), `raw ${n.slice(0, 8)}`).toBe(false);
    }
  });
});

describe('reserve', () => {
  it('creates a frozen locked entry and survives a fresh registry object', async () => {
    const s = await setup();
    const e = await reserve(s.reg);
    expect(e).toEqual({ recordId: R1, invoiceDigest: INV1, statementDigest: STM1, phase: 'locked', chainId: CHAIN, txHash: null, evidenceKeyDigest: null, attempt: null });
    expect(Object.isFrozen(e)).toBe(true);
    const other = createSettlementRegistry({ kv: s.kv, sealer: s.sealer, namespace: NS });
    expect(await other.get(R1)).toEqual(e);
  });

  it('is idempotent for identical data and does not write', async () => {
    const s = await setup();
    const first = await reserve(s.reg);
    expect(s.kv.casCalls).toBe(1);
    const before = Uint8Array.from(s.kv.raw.get(KEY) ?? []);
    expect(await reserve(s.reg)).toEqual(first);
    expect(s.kv.casCalls).toBe(1);
    expect(Buffer.from(s.kv.raw.get(KEY) ?? []).equals(Buffer.from(before))).toBe(true);
  });

  it.each([
    ['other invoice', INV2, STM1, CHAIN],
    ['other statement', INV1, STM2, CHAIN],
    ['other chain', INV1, STM1, CHAIN + 1],
  ])('refuses the same record id with %s and writes nothing', async (_n, inv, stm, chain) => {
    const s = await setup();
    await reserve(s.reg);
    const calls = s.kv.casCalls;
    expect(await code(() => s.reg.reserve(R1, inv, stm, chain))).toBe('P13_RECORD_CONFLICT');
    expect(s.kv.casCalls).toBe(calls);
  });

  it('refuses an invoice held by another live entry, but allows it once released', async () => {
    const s = await setup();
    await reserve(s.reg);
    expect(await code(() => reserve(s.reg, R2))).toBe('P13_RECORD_CONFLICT');
    await s.reg.abandon(R1);
    expect((await reserve(s.reg, R2)).phase).toBe('locked');
    expect((await s.reg.list()).map((e) => e.recordId)).toEqual([R1, R2]);
  });

  it('keeps entries sorted by record id whatever the insertion order', async () => {
    const s = await setup();
    await reserve(s.reg, R3, `keccak256:${'d3'.repeat(32)}`);
    await reserve(s.reg, R1, INV1);
    await reserve(s.reg, R2, INV2);
    expect((await s.reg.list()).map((e) => e.recordId)).toEqual([R1, R2, R3]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['record id', async () => (await setup()).reg.reserve('XYZ', INV1, STM1, CHAIN)],
    ['uppercase record id', async () => (await setup()).reg.reserve(R1.replace('1', 'A'), INV1, STM1, CHAIN)],
    ['invoice digest', async () => (await setup()).reg.reserve(R1, 'keccak256:12', STM1, CHAIN)],
    ['statement digest', async () => (await setup()).reg.reserve(R1, INV1, 'nope', CHAIN)],
    ['sha256 invoice digest', async () => (await setup()).reg.reserve(R1, `sha256:${'a1'.repeat(32)}`, STM1, CHAIN)],
    ['keccak256 statement digest', async () => (await setup()).reg.reserve(R1, INV1, `keccak256:${'b1'.repeat(32)}`, CHAIN)],
    ['chain id 0', async () => (await setup()).reg.reserve(R1, INV1, STM1, 0)],
    ['fractional chain id', async () => (await setup()).reg.reserve(R1, INV1, STM1, 1.5)],
    ['unsafe chain id', async () => (await setup()).reg.reserve(R1, INV1, STM1, 2 ** 53)],
  ])('rejects an invalid %s', async (_n, fn) => {
    expect(await code(fn)).toBe('P13_RECORD_INVALID');
  });

  it('the sha256 spelling of a live keccak256 invoice is refused: one invoice, one key', async () => {
    const s = await setup();
    await reserve(s.reg, R1, INV1);
    const before = [...s.kv.raw.values()].map((b) => Buffer.from(b).toString('hex'));
    expect(await code(() => reserve(s.reg, R2, `sha256:${INV1.slice(10)}`))).toBe('P13_RECORD_INVALID');
    expect([...s.kv.raw.values()].map((b) => Buffer.from(b).toString('hex'))).toEqual(before);
    expect(await code(() => reserve(s.reg, R2, INV1))).toBe('P13_RECORD_CONFLICT');
  });

  it('error messages never echo inputs', async () => {
    const s = await setup();
    await reserve(s.reg);
    const e = await reserve(s.reg, R2).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(P13Error);
    const msg = (e as P13Error).message;
    for (const v of [R1, R2, INV1, STM1, String(CHAIN)]) expect(msg).not.toContain(v);
  });
});

describe('abandon', () => {
  it('releases a locked entry with no tx and is idempotent afterwards', async () => {
    const s = await setup();
    await reserve(s.reg);
    const e = await s.reg.abandon(R1);
    expect(e).toMatchObject({ phase: 'released', txHash: null, evidenceKeyDigest: null });
    const calls = s.kv.casCalls;
    expect(await s.reg.abandon(R1)).toEqual(e);
    expect(s.kv.casCalls).toBe(calls);
  });

  it('refuses submitted, bound, reverted-released and manual-review entries, and unknown records', async () => {
    const s = await setup();
    await toSubmitted(s);
    expect(await code(() => s.reg.abandon(R1))).toBe('P13_TRANSITION');
    await s.reg.bindEvidence(R1, CHAIN, TX1, EV1);
    expect(await code(() => s.reg.abandon(R1))).toBe('P13_TRANSITION');
    await s.reg.release(R1, 'reverted', CHAIN, TX1);
    expect(await code(() => s.reg.abandon(R1))).toBe('P13_TRANSITION');
    await toSubmitted(s, R2, INV2, TX2);
    await expect(s.reg.markSubmitted(R2, TX1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect((await s.reg.get(R2))?.phase).toBe('manual-review');
    expect(await code(() => s.reg.abandon(R2))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.abandon(R3))).toBe('P13_TRANSITION');
  });
});

describe('markSubmitted', () => {
  it('moves signing to submitted with the hash, clearing the attempt, idempotently', async () => {
    const s = await setup();
    await toSigning(s.reg);
    const e = await s.reg.markSubmitted(R1, TX1);
    expect(e).toMatchObject({ phase: 'submitted', txHash: TX1, evidenceKeyDigest: null, attempt: null });
    const calls = s.kv.casCalls;
    expect(await s.reg.markSubmitted(R1, TX1)).toEqual(e);
    expect(s.kv.casCalls).toBe(calls);
  });

  it('is idempotent for the same hash while bound', async () => {
    const s = await setup();
    const bound = await toBound(s);
    const calls = s.kv.casCalls;
    expect(await s.reg.markSubmitted(R1, TX1)).toEqual(bound);
    expect(s.kv.casCalls).toBe(calls);
  });

  it.each<[string, (s: Setup) => Promise<unknown>]>([
    ['submitted', (s) => toSubmitted(s)],
    ['bound', (s) => toBound(s)],
    [
      'reverted-released',
      async (s) => {
        await toSubmitted(s);
        await s.reg.release(R1, 'reverted', CHAIN, TX1);
      },
    ],
    [
      'abandoned',
      async (s) => {
        await reserve(s.reg);
        await s.reg.abandon(R1);
      },
    ],
  ])('a different hash on a %s entry writes manual-review, then conflicts', async (_n, prepare) => {
    const s = await setup();
    await prepare(s);
    const prior = await s.reg.get(R1);
    await expect(s.reg.markSubmitted(R1, TX2)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT', retryable: false });
    const after = await s.reg.get(R1);
    expect(after?.phase).toBe('manual-review');
    // An entry that held a tx keeps it; one that never did (abandoned) stores the late hash.
    expect(after?.txHash).toBe(prior?.txHash ?? TX2);
    expect(after?.evidenceKeyDigest).toBeNull();
  });

  it('refuses a hash another entry already uses without writing', async () => {
    const s = await setup();
    await toSubmitted(s);
    await toSigning(s.reg, R2, INV2);
    const calls = s.kv.casCalls;
    expect(await code(() => s.reg.markSubmitted(R2, TX1))).toBe('P13_RECORD_CONFLICT');
    expect(s.kv.casCalls).toBe(calls);
    expect((await s.reg.get(R2))?.phase).toBe('signing');
  });

  it('allows the same hash on different chains', async () => {
    const s = await setup();
    await toSubmitted(s);
    await toSigning(s.reg, R2, INV2, STM1, 1);
    expect((await s.reg.markSubmitted(R2, TX1)).phase).toBe('submitted');
  });

  it('refuses a released entry resubmitted with its own hash and unknown records; a review entry always conflicts', async () => {
    const s = await setup();
    await toSubmitted(s);
    await s.reg.release(R1, 'reverted', CHAIN, TX1);
    expect(await code(() => s.reg.markSubmitted(R1, TX1))).toBe('P13_TRANSITION');
    await toSubmitted(s, R2, INV2, TX2);
    await s.reg.markSubmitted(R2, TX1).catch(() => undefined);
    // the review entry holds TX2: its own hash again and another hash both conflict, whatever was stored first
    const calls = s.kv.casCalls;
    expect(await code(() => s.reg.markSubmitted(R2, TX2))).toBe('P13_RECORD_CONFLICT');
    expect(await code(() => s.reg.markSubmitted(R2, TX1))).toBe('P13_RECORD_CONFLICT');
    expect(s.kv.casCalls).toBe(calls);
    expect(await code(() => s.reg.markSubmitted(R3, TX2))).toBe('P13_TRANSITION');
  });

  it('rejects a malformed hash', async () => {
    const s = await setup();
    await reserve(s.reg);
    for (const bad of ['0x12', TX1.toUpperCase(), TX1.slice(2), `${TX1}00`]) {
      expect(await code(() => s.reg.markSubmitted(R1, bad))).toBe('P13_RECORD_INVALID');
    }
  });
});

describe('bindEvidence', () => {
  it('binds a submitted entry and is idempotent for the same evidence', async () => {
    const s = await setup();
    await toSubmitted(s);
    const e = await s.reg.bindEvidence(R1, CHAIN, TX1, EV1);
    expect(e).toMatchObject({ phase: 'bound', txHash: TX1, evidenceKeyDigest: EV1 });
    const calls = s.kv.casCalls;
    expect(await s.reg.bindEvidence(R1, CHAIN, TX1, EV1)).toEqual(e);
    expect(s.kv.casCalls).toBe(calls);
  });

  it('refuses different evidence on a bound entry', async () => {
    const s = await setup();
    await toBound(s);
    const calls = s.kv.casCalls;
    expect(await code(() => s.reg.bindEvidence(R1, CHAIN, TX1, EV2))).toBe('P13_RECORD_CONFLICT');
    expect(s.kv.casCalls).toBe(calls);
    expect((await s.reg.get(R1))?.evidenceKeyDigest).toBe(EV1);
  });

  it('refuses another tx hash or chain without writing', async () => {
    const s = await setup();
    await toSubmitted(s);
    const calls = s.kv.casCalls;
    expect(await code(() => s.reg.bindEvidence(R1, CHAIN, TX2, EV1))).toBe('P13_RECORD_CONFLICT');
    expect(await code(() => s.reg.bindEvidence(R1, CHAIN + 1, TX1, EV1))).toBe('P13_RECORD_CONFLICT');
    expect(s.kv.casCalls).toBe(calls);
    expect((await s.reg.get(R1))?.phase).toBe('submitted');
  });

  it('refuses locked and unknown entries (transition) and a review entry (conflict, as the call that moved it there)', async () => {
    const s = await setup();
    await reserve(s.reg);
    expect(await code(() => s.reg.bindEvidence(R1, CHAIN, TX1, EV1))).toBe('P13_TRANSITION');
    await toSubmitted(s, R2, INV2, TX2);
    await s.reg.markSubmitted(R2, TX1).catch(() => undefined);
    expect(await code(() => s.reg.bindEvidence(R2, CHAIN, TX2, EV2))).toBe('P13_RECORD_CONFLICT');
    expect(await code(() => s.reg.bindEvidence(R3, CHAIN, TX2, EV1))).toBe('P13_TRANSITION');
  });

  it('rebinds a reverted-released entry when nobody else holds the invoice', async () => {
    const s = await setup();
    await toBound(s);
    await s.reg.release(R1, 'reverted', CHAIN, TX1);
    expect(await s.reg.bindEvidence(R1, CHAIN, TX1, EV1)).toMatchObject({ phase: 'bound', evidenceKeyDigest: EV1 });
  });

  it('moves a re-included released entry to manual-review when another entry holds the invoice', async () => {
    const s = await setup();
    await toSubmitted(s);
    await s.reg.release(R1, 'reverted', CHAIN, TX1);
    await reserve(s.reg, R2, INV1, STM2);
    await expect(s.reg.bindEvidence(R1, CHAIN, TX1, EV1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect(await s.reg.get(R1)).toMatchObject({ phase: 'manual-review', txHash: TX1, evidenceKeyDigest: null });
    expect((await s.reg.get(R2))?.phase).toBe('locked');
    // The resulting document is still readable by a fresh registry (no silent repair, no refusal).
    expect((await createSettlementRegistry({ kv: s.kv, sealer: s.sealer, namespace: NS }).list()).length).toBe(2);
    expect(await code(() => reserve(s.reg, R3, INV1))).toBe('P13_RECORD_CONFLICT');
  });

  it('rejects malformed arguments', async () => {
    const s = await setup();
    await toSubmitted(s);
    expect(await code(() => s.reg.bindEvidence(R1, 0, TX1, EV1))).toBe('P13_RECORD_INVALID');
    expect(await code(() => s.reg.bindEvidence(R1, CHAIN, 'x', EV1))).toBe('P13_RECORD_INVALID');
    expect(await code(() => s.reg.bindEvidence(R1, CHAIN, TX1, 'x'))).toBe('P13_RECORD_INVALID');
    // A well-formed key with another digest tag is a malformed argument, not a conflict.
    const before = await s.reg.get(R1);
    expect(await code(() => s.reg.bindEvidence(R1, CHAIN, TX1, `keccak256:${EV1.slice(7)}`))).toBe('P13_RECORD_INVALID');
    expect(await s.reg.get(R1)).toEqual(before);
  });
});

describe('release', () => {
  it('reorged: bound returns to submitted keeping the hash; submitted is idempotent', async () => {
    const s = await setup();
    await toBound(s);
    const e = await s.reg.release(R1, 'reorged', CHAIN, TX1);
    expect(e).toMatchObject({ phase: 'submitted', txHash: TX1, evidenceKeyDigest: null });
    const calls = s.kv.casCalls;
    expect(await s.reg.release(R1, 'reorged', CHAIN, TX1)).toEqual(e);
    expect(s.kv.casCalls).toBe(calls);
  });

  it('reverted: submitted or bound go to released keeping the hash; released is idempotent', async () => {
    const s = await setup();
    await toSubmitted(s);
    expect(await s.reg.release(R1, 'reverted', CHAIN, TX1)).toMatchObject({ phase: 'released', txHash: TX1, evidenceKeyDigest: null });
    await toBound(s, R2, INV2, TX2);
    expect(await s.reg.release(R2, 'reverted', CHAIN, TX2)).toMatchObject({ phase: 'released', txHash: TX2, evidenceKeyDigest: null });
    const calls = s.kv.casCalls;
    expect((await s.reg.release(R2, 'reverted', CHAIN, TX2)).phase).toBe('released');
    expect(s.kv.casCalls).toBe(calls);
  });

  it('refuses the other phases', async () => {
    const s = await setup();
    await reserve(s.reg);
    expect(await code(() => s.reg.release(R1, 'reorged', CHAIN, TX1))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.release(R1, 'reverted', CHAIN, TX1))).toBe('P13_TRANSITION');
    await s.reg.abandon(R1);
    expect(await code(() => s.reg.release(R1, 'reverted', CHAIN, TX1))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.release(R1, 'reorged', CHAIN, TX1))).toBe('P13_TRANSITION');
    await toSubmitted(s, R2, INV2, TX2);
    await s.reg.release(R2, 'reverted', CHAIN, TX2);
    expect(await code(() => s.reg.release(R2, 'reorged', CHAIN, TX2))).toBe('P13_TRANSITION');
    await toSubmitted(s, R3, `keccak256:${'d3'.repeat(32)}`, TX1);
    await s.reg.markSubmitted(R3, TX2).catch(() => undefined);
    expect(await code(() => s.reg.release(R3, 'reorged', CHAIN, TX1))).toBe('P13_TRANSITION');
    expect(await code(() => s.reg.release(R3, 'reverted', CHAIN, TX1))).toBe('P13_TRANSITION');
  });

  it('refuses unknown records and reasons', async () => {
    const s = await setup();
    expect(await code(() => s.reg.release(R1, 'reverted', CHAIN, TX1))).toBe('P13_TRANSITION');
    await toSubmitted(s);
    expect(await code(() => s.reg.release(R1, 'gone' as 'reverted', CHAIN, TX1))).toBe('P13_RECORD_INVALID');
  });
});

describe('flows', () => {
  it('reorg, re-inclusion with the same tx and a second reorg', async () => {
    const s = await setup();
    await toBound(s);
    await s.reg.release(R1, 'reorged', CHAIN, TX1);
    expect((await s.reg.bindEvidence(R1, CHAIN, TX1, EV1)).phase).toBe('bound');
    await s.reg.release(R1, 'reorged', CHAIN, TX1);
    expect((await s.reg.get(R1))?.phase).toBe('submitted');
  });

  it('revert frees the invoice for a fresh record, then the old tx is re-included', async () => {
    const s = await setup();
    await toBound(s);
    await s.reg.release(R1, 'reverted', CHAIN, TX1);
    await toSigning(s.reg, R2, INV1, STM2);
    await s.reg.markSubmitted(R2, TX2);
    await expect(s.reg.bindEvidence(R1, CHAIN, TX1, EV1)).rejects.toMatchObject({ code: 'P13_RECORD_CONFLICT' });
    expect((await s.reg.get(R1))?.phase).toBe('manual-review');
    expect((await s.reg.bindEvidence(R2, CHAIN, TX2, EV2)).phase).toBe('bound');
  });

  it('get returns undefined for an unknown record and list is frozen', async () => {
    const s = await setup();
    expect(await s.reg.get(R1)).toBeUndefined();
    expect(await s.reg.list()).toEqual([]);
    await reserve(s.reg);
    const l = await s.reg.list();
    expect(Object.isFrozen(l)).toBe(true);
    expect(Object.isFrozen(l[0])).toBe(true);
    expect(await code(() => s.reg.get('nope'))).toBe('P13_RECORD_INVALID');
  });

  it('an empty registry reads as generation 0 without writing', async () => {
    const s = await setup();
    await s.reg.list();
    expect(s.kv.raw.size).toBe(0);
    expect(s.kv.casCalls).toBe(0);
  });
});

describe('storage integrity on read', () => {
  it('a wrong sealer key fails authentication', async () => {
    const s = await setup();
    await reserve(s.reg);
    const wrong = createSettlementRegistry({ kv: s.kv, sealer: await newSealer(9), namespace: NS });
    expect(await code(() => wrong.list())).toBe('P13_RECORD_AUTH');
    expect(await code(() => reserve(wrong, R2, INV2))).toBe('P13_RECORD_AUTH');
  });

  it('corrupt bytes, truncation and an empty value fail authentication, and stay untouched', async () => {
    const s = await setup();
    await reserve(s.reg);
    const good = Uint8Array.from(s.kv.raw.get(KEY) ?? []);
    for (const bad of [Uint8Array.from(good, (b, i) => (i === 20 ? b ^ 1 : b)), good.subarray(0, good.length - 1), new Uint8Array(0)]) {
      s.kv.raw.set(KEY, Uint8Array.from(bad));
      const fresh = createSettlementRegistry({ kv: s.kv, sealer: s.sealer, namespace: NS });
      expect(await code(() => fresh.list())).toBe('P13_RECORD_AUTH');
      expect(await code(() => reserve(fresh, R2, INV2))).toBe('P13_RECORD_AUTH');
      expect(Buffer.from(s.kv.raw.get(KEY) ?? []).equals(Buffer.from(bad))).toBe(true);
    }
  });

  it('a document copied from another namespace fails authentication (AAD binds the key)', async () => {
    const x = await setup('p13:ns-x:eip155-1');
    await reserve(x.reg);
    const y = createSettlementRegistry({ kv: x.kv, sealer: x.sealer, namespace: 'p13:ns-y:eip155-1' });
    const keyX = 'p13-settle:p13:ns-x:eip155-1/registry';
    const keyY = 'p13-settle:p13:ns-y:eip155-1/registry';
    x.kv.raw.set(keyY, Uint8Array.from(x.kv.raw.get(keyX) ?? []));
    expect(await code(() => y.list())).toBe('P13_RECORD_AUTH');
    expect((await x.reg.list()).length).toBe(1);
  });

  it('refuses an oversize sealed value before opening it', async () => {
    const s = await setup();
    s.kv.raw.set(KEY, new Uint8Array(LIMITS.registrySealedBytes + 1));
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_LIMIT');
  });

  it('detects rollback to an older generation by the same registry object', async () => {
    const s = await setup();
    await reserve(s.reg);
    const gen1 = Uint8Array.from(s.kv.raw.get(KEY) ?? []);
    await reserve(s.reg, R2, INV2);
    expect((await s.reg.list()).length).toBe(2);
    s.kv.raw.set(KEY, gen1);
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_ROLLBACK');
    expect(await code(() => reserve(s.reg, R3, `keccak256:${'d3'.repeat(32)}`))).toBe('P13_RECORD_ROLLBACK');
    expect(Buffer.from(s.kv.raw.get(KEY) ?? []).equals(Buffer.from(gen1))).toBe(true);
    // A new registry object has seen nothing newer and cannot know.
    expect((await createSettlementRegistry({ kv: s.kv, sealer: s.sealer, namespace: NS }).list()).length).toBe(1);
  });

  it('detects a registry that disappeared and a same-generation replacement', async () => {
    const s = await setup();
    await reserve(s.reg);
    const stored = Uint8Array.from(s.kv.raw.get(KEY) ?? []);
    s.kv.raw.delete(KEY);
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_ROLLBACK');
    s.kv.raw.set(KEY, await sealDoc(s.sealer, doc([entry({ recordId: R2, invoiceDigest: INV2 })], 1)));
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_ROLLBACK');
    s.kv.raw.set(KEY, stored);
    expect((await s.reg.list()).length).toBe(1);
  });

  it('a same-generation replacement of another length is a rollback too', async () => {
    const s = await setup();
    await reserve(s.reg);
    const longer = doc([entry(), entry({ recordId: R2, invoiceDigest: INV2 })], 1);
    s.kv.raw.set(KEY, await sealDoc(s.sealer, longer));
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_ROLLBACK');
  });

  it('rollback is also seen on the CAS retry re-read', async () => {
    const s = await setup();
    await reserve(s.reg);
    const gen1 = Uint8Array.from(s.kv.raw.get(KEY) ?? []);
    await reserve(s.reg, R2, INV2);
    const kv: KvPort = {
      get: (k) => s.kv.get(k),
      keys: (p) => s.kv.keys(p),
      compareAndSet: () => {
        s.kv.raw.set(KEY, gen1);
        return Promise.resolve(false);
      },
    };
    const reg = createSettlementRegistry({ kv, sealer: s.sealer, namespace: NS });
    expect((await reg.list()).length).toBe(2);
    expect(await code(() => reserve(reg, R3, `keccak256:${'d3'.repeat(32)}`))).toBe('P13_RECORD_ROLLBACK');
  });
});

describe('decode invariants (authenticated but malformed documents)', () => {
  const locked = (over: Record<string, unknown> = {}) => entry(over);
  const submitted = (over: Record<string, unknown> = {}) => entry({ phase: 'submitted', txHash: TX1, ...over });
  const bound = (over: Record<string, unknown> = {}) => entry({ phase: 'bound', txHash: TX1, evidenceKeyDigest: EV1, ...over });
  const second = (over: Record<string, unknown> = {}) => entry({ recordId: R2, invoiceDigest: INV2, ...over });

  it('the positive control passes', async () => {
    const s = await setup();
    await plant(s, doc([bound(), second({ phase: 'released', txHash: TX2 })], 7));
    expect((await s.reg.list()).map((e) => e.phase)).toEqual(['bound', 'released']);
    expect(await s.reg.reserve(R3, INV2, STM1, CHAIN).then((e) => e.phase)).toBe('locked');
    const gen = (await s.reg.list()).length;
    expect(gen).toBe(3);
  });

  it.each<[string, unknown[]]>([
    ['duplicate record id', [locked(), locked({ invoiceDigest: INV2 })]],
    ['unsorted entries', [second(), locked()]],
    ['duplicate (chain, tx)', [submitted(), second({ phase: 'submitted', txHash: TX1 })]],
    ['two live entries for one invoice', [locked(), second({ invoiceDigest: INV1 })]],
    ['bound without evidence', [bound({ evidenceKeyDigest: null })]],
    ['bound without tx', [bound({ txHash: null })]],
    ['evidence on a submitted entry', [submitted({ evidenceKeyDigest: EV1 })]],
    ['evidence on a released entry', [submitted({ phase: 'released', evidenceKeyDigest: EV1 })]],
    ['locked with a tx', [locked({ txHash: TX1 })]],
    ['unknown phase', [locked({ phase: 'paid' })]],
    ['extra key', [{ ...locked(), note: 'x' }]],
    ['missing key', [Object.fromEntries(Object.entries(locked()).filter(([k]) => k !== 'txHash'))]],
    ['bad record id', [locked({ recordId: 'ABC' })]],
    ['bad invoice digest', [locked({ invoiceDigest: 'keccak256:00' })]],
    ['bad statement digest', [locked({ statementDigest: 5 })]],
    ['sha256 invoice digest', [locked({ invoiceDigest: `sha256:${'a1'.repeat(32)}` })]],
    ['keccak256 statement digest', [locked({ statementDigest: `keccak256:${'b1'.repeat(32)}` })]],
    ['keccak256 evidence key digest', [bound({ evidenceKeyDigest: `keccak256:${EV1.slice(7)}` })]],
    ['bad evidence digest', [bound({ evidenceKeyDigest: 'x' })]],
    ['bad tx hash', [submitted({ txHash: '0x12' })]],
    ['uppercase tx hash', [submitted({ txHash: `0x${'AB'.repeat(32)}` })]],
    ['chain id 0', [locked({ chainId: 0 })]],
    ['phase of the wrong type', [locked({ phase: 3 })]],
    ['entry not an object', ['x']],
  ])('refuses %s as P13_RECORD_INVALID', async (_n, entries) => {
    const s = await setup();
    await plant(s, doc(entries));
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_INVALID');
    expect(await code(() => reserve(s.reg, R3, `keccak256:${'d3'.repeat(32)}`))).toBe('P13_RECORD_INVALID');
  });

  it.each<[string, unknown]>([
    ['unknown schema', { schema: 'ghostpay.p13.settlement-registry/v2', generation: 1, entries: [] }],
    ['generation 0', doc([], 0)],
    ['negative generation (non-canonical number)', { schema: 'ghostpay.p13.settlement-registry/v1', generation: 'x', entries: [] }],
    ['extra document key', { ...(doc([]) as object), more: 1 }],
    ['missing entries', { schema: 'ghostpay.p13.settlement-registry/v1', generation: 1 }],
    ['entries not an array', { schema: 'ghostpay.p13.settlement-registry/v1', generation: 1, entries: {} }],
  ])('refuses a document with %s', async (_n, d) => {
    const s = await setup();
    await plant(s, d);
    expect(await code(() => s.reg.list())).toBe('P13_RECORD_INVALID');
  });

  it('refuses non-canonical, non-JSON and non-UTF-8 plaintext', async () => {
    const s = await setup();
    const canonical = canonicalize(doc([locked()]));
    const seal = (b: Uint8Array) => s.sealer.seal(AAD(KEY), b);
    const enc = new TextEncoder();
    for (const bytes of [enc.encode(` ${canonical}`), enc.encode(JSON.stringify(JSON.parse(canonical), null, 1)), enc.encode('not json'), Uint8Array.from([0xff, 0xfe]), enc.encode(`${String.fromCharCode(0xfeff)}${canonical}`)]) {
      s.kv.raw.set(KEY, await seal(bytes));
      expect(await code(() => s.reg.list())).toBe('P13_RECORD_INVALID');
    }
    s.kv.raw.set(KEY, await seal(enc.encode(canonical)));
    expect((await s.reg.list()).length).toBe(1);
  });

  it('an entry is never repaired or rewritten by a refused read', async () => {
    const s = await setup();
    await plant(s, doc([locked(), locked({ invoiceDigest: INV2 })]));
    const before = Uint8Array.from(s.kv.raw.get(KEY) ?? []);
    await code(() => s.reg.list());
    await code(() => reserve(s.reg, R3, `keccak256:${'d3'.repeat(32)}`));
    expect(s.kv.casCalls).toBe(0);
    expect(Buffer.from(s.kv.raw.get(KEY) ?? []).equals(Buffer.from(before))).toBe(true);
  });
});

describe('limits (compressing sealer keeps the document small enough to reach the entry cap)', () => {
  const zip = (raw: RecordSealer): RecordSealer => ({
    seal: (aad, pt) => raw.seal(aad, deflateRawSync(pt)),
    open: async (aad, sealed) => inflateRawSync(await raw.open(aad, sealed)),
  });
  const idOf = (i: number): string => i.toString(16).padStart(32, '0');
  const digestOf = (i: number): string => `keccak256:${i.toString(16).padStart(64, '0')}`;
  const many = (n: number): Record<string, unknown>[] =>
    Array.from({ length: n }, (_, i) => entry({ recordId: idOf(i + 1), invoiceDigest: digestOf(i + 1) }));

  it('refuses a document with more entries than the cap, and a write that would exceed it', async () => {
    const kv = counting();
    const sealer = zip(await newSealer());
    const reg = createSettlementRegistry({ kv, sealer, namespace: NS });
    kv.raw.set(KEY, await sealDoc(sealer, doc(many(LIMITS.registryEntries + 1))));
    expect(await code(() => reg.list())).toBe('P13_RECORD_LIMIT');
    kv.raw.set(KEY, await sealDoc(sealer, doc(many(LIMITS.registryEntries))));
    expect((await reg.list()).length).toBe(LIMITS.registryEntries);
    expect(await code(() => reg.reserve(idOf(LIMITS.registryEntries + 1), digestOf(LIMITS.registryEntries + 1), STM1, CHAIN))).toBe('P13_RECORD_LIMIT');
    expect(kv.casCalls).toBe(0);
    // Idempotent repeat at the cap still works and does not write.
    expect((await reg.reserve(idOf(1), digestOf(1), STM1, CHAIN)).recordId).toBe(idOf(1));
  });

  it('byte cap backstop: a write whose sealed value would exceed the cap is refused, one just under it succeeds', async () => {
    // LIMITS.registryEntries is sized so real entries never reach the byte cap (registry.review-fixes.test.ts proves the
    // worst case); a sealer with extra per-value overhead is what reaches the backstop here.
    const raw = await newSealer();
    const padded = (n: number): RecordSealer => ({
      seal: async (aad, pt) => {
        const sealed = await raw.seal(aad, pt);
        const out = new Uint8Array(sealed.length + n);
        out.set(sealed);
        return out;
      },
      open: (aad, sealed) => raw.open(aad, sealed.subarray(0, sealed.length - n)),
    });
    // Filler entries are `released` and share one invoice digest, so only size matters.
    const fill = (n: number) => Array.from({ length: n }, (_, i) => entry({ recordId: idOf(i + 1), invoiceDigest: INV1, phase: 'released' }));
    const fourth = entry({ recordId: idOf(4), invoiceDigest: digestOf(4) });
    const sealedLen = canonicalize(doc([...fill(3), fourth], 2)).length + 28; // nonce 12 + tag 16
    const pad = LIMITS.registrySealedBytes - sealedLen;
    expect(pad).toBeGreaterThan(0);
    const kv = counting();
    const sealer = padded(pad);
    await plant({ kv, sealer, reg: createSettlementRegistry({ kv, sealer, namespace: NS }) }, doc(fill(3)));
    expect(kv.raw.get(KEY)?.length ?? 0).toBeLessThan(LIMITS.registrySealedBytes);
    const reg = createSettlementRegistry({ kv, sealer, namespace: NS });
    expect((await reg.reserve(idOf(4), digestOf(4), STM1, CHAIN)).phase).toBe('locked');
    expect(kv.raw.get(KEY)?.length ?? 0).toBe(LIMITS.registrySealedBytes);
    const calls = kv.casCalls;
    expect(await code(() => reg.reserve(idOf(5), digestOf(5), STM1, CHAIN))).toBe('P13_RECORD_LIMIT');
    expect(kv.casCalls).toBe(calls);
    expect((await reg.list()).length).toBe(4);
  });
});

describe('compare-and-set contention and lost acknowledgments', () => {
  function flaky(inner: CountingKv, failures: number): KvPort & { attempts: number } {
    const out = {
      attempts: 0,
      get: (k: string) => inner.get(k),
      keys: (p: string) => inner.keys(p),
      compareAndSet: (k: string, e: Uint8Array | undefined, n: Uint8Array) => {
        out.attempts++;
        return out.attempts <= failures ? Promise.resolve(false) : inner.compareAndSet(k, e, n);
      },
    };
    return out;
  }

  it.each([0, 1, 7])('succeeds after %i lost races', async (n) => {
    const inner = counting();
    const kv = flaky(inner, n);
    const reg = createSettlementRegistry({ kv, sealer: await newSealer(), namespace: NS });
    expect((await reserve(reg)).phase).toBe('locked');
    expect(kv.attempts).toBe(n + 1);
    expect(inner.raw.size).toBe(1);
  });

  it.each([8, 20])('gives up with a retryable conflict after %i lost races (8 attempts at most)', async (n) => {
    const inner = counting();
    const kv = flaky(inner, n);
    const reg = createSettlementRegistry({ kv, sealer: await newSealer(), namespace: NS });
    const err = await reserve(reg).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(P13Error);
    expect(err).toMatchObject({ code: 'P13_RECORD_CONFLICT', retryable: true });
    expect(kv.attempts).toBe(LIMITS.registryCasRetries);
    expect(inner.raw.size).toBe(0);
  });

  it('re-reads on contention: a competing writer reserving the same invoice turns the retry into a conflict', async () => {
    const s = await setup();
    const other = createSettlementRegistry({ kv: s.kv, sealer: s.sealer, namespace: NS });
    let raced = false;
    const kv: KvPort = {
      get: (k) => s.kv.get(k),
      keys: (p) => s.kv.keys(p),
      compareAndSet: async (k, e, n) => {
        if (!raced) {
          raced = true;
          await reserve(other, R2, INV1, STM2);
        }
        return s.kv.compareAndSet(k, e, n);
      },
    };
    const reg = createSettlementRegistry({ kv, sealer: s.sealer, namespace: NS });
    expect(await code(() => reserve(reg))).toBe('P13_RECORD_CONFLICT');
    expect((await other.list()).map((e) => e.recordId)).toEqual([R2]);
  });

  it('two writers on different records both land through retries', async () => {
    const s = await setup();
    const other = createSettlementRegistry({ kv: s.kv, sealer: s.sealer, namespace: NS });
    await Promise.all([reserve(s.reg, R1, INV1), reserve(other, R2, INV2)]);
    expect((await s.reg.list()).map((e) => e.recordId)).toEqual([R1, R2]);
  });

  it('a lost acknowledgment (applied, then threw) converges on retry without another write', async () => {
    const s = await setup();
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
    await expect(reserve(reg)).rejects.toThrow('connection lost');
    expect(s.kv.casCalls).toBe(1);
    const e = await reserve(reg);
    expect(e.phase).toBe('locked');
    expect(s.kv.casCalls).toBe(1);
    await reg.markSigning(R1, AT1);
    expect(s.kv.casCalls).toBe(2);
    // A transition survives the same fault.
    lose = true;
    await expect(reg.markSubmitted(R1, TX1)).rejects.toThrow('connection lost');
    expect((await reg.markSubmitted(R1, TX1)).phase).toBe('submitted');
    expect(s.kv.casCalls).toBe(3);
  });

  it('a lost acknowledgment on the manual-review write still leaves the entry in review', async () => {
    const s = await setup();
    await toSubmitted(s);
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
    await expect(reg.markSubmitted(R1, TX2)).rejects.toThrow('connection lost');
    // The entry keeps TX1; the repeat is the same different-hash call on a review entry.
    expect(await code(() => reg.markSubmitted(R1, TX2))).toBe('P13_RECORD_CONFLICT');
    expect((await reg.get(R1))?.phase).toBe('manual-review');
  });

  it('an unusable sealer output is refused and nothing is written', async () => {
    const s = await setup();
    const sealer: RecordSealer = { open: s.sealer.open.bind(s.sealer), seal: () => Promise.reject(new P13Error('P13_INTERNAL', 'rng failure')) };
    const reg = createSettlementRegistry({ kv: s.kv, sealer, namespace: NS });
    expect(await code(() => reserve(reg))).toBe('P13_INTERNAL');
    expect(s.kv.raw.size).toBe(0);
  });
});

describe('compareWithRecord', () => {
  const e = (phase: RegistryPhase): RegistryEntryV1 => ({
    recordId: R1,
    invoiceDigest: INV1,
    statementDigest: STM1,
    phase,
    chainId: CHAIN,
    txHash: phase === 'locked' || phase === 'signing' ? null : TX1,
    evidenceKeyDigest: phase === 'bound' ? EV1 : null,
    attempt: phase === 'signing' ? 'a1'.repeat(16) : null,
  });
  const table: Record<RegistryPhase, { consistent: P13State[]; behind: P13State[] }> = {
    locked: { consistent: ['authorized'], behind: ['reviewed'] },
    signing: { consistent: ['authorized'], behind: ['reviewed'] },
    submitted: { consistent: ['submitted', 'unknown'], behind: ['authorized', 'verified'] },
    bound: { consistent: ['verified'], behind: ['reverted', 'submitted', 'unknown'] },
    // released holding a tx: a broadcast happened, so a cancelled record is a contradiction (manual-review)
    released: { consistent: ['reverted'], behind: ['submitted', 'unknown', 'authorized', 'verified'] },
    'manual-review': { consistent: [], behind: [] },
  };

  it.each(Object.keys(table) as RegistryPhase[])('full table for %s over every record state', (phase) => {
    for (const state of P13_STATES) {
      const want = table[phase].consistent.includes(state) ? 'consistent' : table[phase].behind.includes(state) ? 'record-behind' : 'manual-review';
      expect(compareWithRecord(e(phase), state), `${phase} vs ${state}`).toBe(want);
    }
  });

  it.each([
    ['abandoned', null],
    ['tombstone', 'a1'.repeat(16)],
  ])('a released entry without a tx (%s) is consistent only with cancelled, behind authorized and reviewed, manual-review otherwise (MM-08)', (_n, attempt) => {
    const rel: RegistryEntryV1 = { ...e('released'), txHash: null, attempt };
    const behind: P13State[] = ['authorized', 'reviewed'];
    for (const state of P13_STATES) {
      const want = state === 'cancelled' ? 'consistent' : behind.includes(state) ? 'record-behind' : 'manual-review';
      expect(compareWithRecord(rel, state), `released without tx vs ${state}`).toBe(want);
    }
    // a record at reverted always carries a tx: that pair proves a broadcast the registry never recorded
    for (const state of ['reverted', 'submitted', 'unknown', 'verified', 'prepared'] as const) expect(compareWithRecord(rel, state)).toBe('manual-review');
  });

  it('a cancelled signing attempt (released, no tx, attempt kept) against an authorized record is record-behind (OD-5)', () => {
    // P13 core has no authorized -> cancelled edge, so the record stays authorized after cancelSigning.
    const tomb: RegistryEntryV1 = { ...e('released'), txHash: null, attempt: 'a1'.repeat(16) };
    expect(compareWithRecord(tomb, 'authorized')).toBe('record-behind');
    expect(compareWithRecord(tomb, 'cancelled')).toBe('consistent');
    expect(compareWithRecord(tomb, 'verified')).toBe('manual-review');
  });

  it('refuses a malformed entry or record state with P13_RECORD_INVALID (FE-2)', () => {
    const bad = (entry: unknown, state: unknown = 'verified'): void =>
      expect(() => compareWithRecord(entry as RegistryEntryV1, state as P13State)).toThrow(expect.objectContaining({ code: 'P13_RECORD_INVALID' }));
    bad(null);
    bad(undefined);
    bad(7);
    bad('released');
    bad([]);
    bad({ ...e('released'), phase: 'foo' });
    bad({ ...e('released'), phase: 'constructor' });
    bad({ ...e('released'), phase: '__proto__' });
    bad({ ...e('released'), phase: 'toString' });
    const noTx: Record<string, unknown> = { ...e('released') };
    delete noTx['txHash'];
    bad(noTx);
    bad({ ...e('released'), txHash: undefined });
    bad({ ...e('locked'), txHash: TX1 });
    bad({ ...e('signing'), txHash: TX1 });
    bad({ ...e('submitted'), txHash: null });
    bad({ ...e('bound'), txHash: null });
    bad({ ...e('released'), extra: 1 });
    bad({ ...e('released'), txHash: 'nothex' });
    bad(Object.create(e('released')));
    bad(e('released'), 'constructor');
    bad(e('released'), '__proto__');
    bad(e('released'), 'nonsense');
    expect(() => compareWithRecord(e('released'), undefined as unknown as P13State)).toThrow(expect.objectContaining({ code: 'P13_RECORD_INVALID' }));
    bad(e('released'), null);
    bad(e('manual-review'), 7);
  });

  it('accepts frozen entries as returned by get and list (FE-2)', () => {
    expect(compareWithRecord(Object.freeze(e('bound')), 'verified')).toBe('consistent');
    expect(compareWithRecord(Object.freeze({ ...e('released'), txHash: null }), 'cancelled')).toBe('consistent');
  });

  it('spot checks the decisive rows', () => {
    expect(compareWithRecord(e('bound'), 'verified')).toBe('consistent');
    // verified -> submitted is a lifecycle edge (reorg): the record may still say verified while the entry is back to submitted.
    expect(compareWithRecord(e('submitted'), 'verified')).toBe('record-behind');
    // released -> bound (a reverted tx re-included): the record still says reverted until it writes submitted, then verified.
    expect(compareWithRecord(e('bound'), 'reverted')).toBe('record-behind');
    // release(reverted) from bound: the record still says verified and needs verified -> submitted -> reverted.
    expect(compareWithRecord(e('released'), 'verified')).toBe('record-behind');
    // a released entry holding a tx was authorized before signing, like a submitted one: reviewed is a contradiction.
    expect(compareWithRecord(e('released'), 'reviewed')).toBe('manual-review');
    expect(compareWithRecord(e('locked'), 'prepared')).toBe('manual-review');
    expect(compareWithRecord(e('manual-review'), 'verified')).toBe('manual-review');
  });
});
