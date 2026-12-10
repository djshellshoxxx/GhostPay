/**
 * One transaction hash settles at most one record per store namespace (E3-bughunt-1). Verified and reverted need a
 * recorded hash, the hash is claimed with the store's compare-and-set port so two tabs cannot both win, the same record
 * may re-observe its own hash after a reorg, and importBackup honours the claim. Synthetic records; no network.
 */
import { describe, expect, it } from 'vitest';
import { sha256, stringToBytes } from 'viem';
import { P13Error, toResultAsync } from './errors.js';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, encodeRecord, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';

const NS = 'p13:claims:eip155-31337';
const ID_A = 'aa'.repeat(16);
const ID_B = 'bb'.repeat(16);
const ID_Y = '11'.repeat(16);
const ID_Z = 'cc'.repeat(16);
const TX = `0x${'5a'.repeat(32)}`;
const OTHER_TX = `0x${'6b'.repeat(32)}`;
const SALT_KEY = `${NS}/claim-salt`;
const CLAIM_KEY_RE = /\/tx-[0-9a-f]{64}$/;

const codeOf = async (fn: () => Promise<unknown>): Promise<string> => {
  const r = await toResultAsync(fn);
  return r.ok ? 'ok' : r.code;
};

function record(recordId: string, overrides: Partial<ConfidentialRecordV1> = {}): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId,
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${recordId.slice(0, 2).repeat(32)}`,
    planDigest: `sha256:${recordId.slice(0, 2).repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(15_000_037n),
    sessionEpoch: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

async function setup<K extends KvPort = ReturnType<typeof createMemoryKv>>(kv: K = createMemoryKv() as unknown as K) {
  const sealer = createAesGcmSealer(await generateRecordKey());
  return { kv, sealer, store: new ConfidentialRecordStore(kv, sealer, NS) };
}

/** Creates the record and moves it to `authorized`; returns the next revision. */
async function authorize(store: ConfidentialRecordStore, id: string): Promise<number> {
  await store.create(record(id));
  await store.update(id, 1, { state: 'reviewed', updatedAt: NOW });
  await store.update(id, 2, { state: 'authorized', updatedAt: NOW });
  return 3;
}

describe('verified and reverted need a transaction hash (E3-bughunt-1 a)', () => {
  it('a record submitted without a hash cannot reach verified or reverted', async () => {
    const { store } = await setup();
    const rev = await authorize(store, ID_A);
    const sub = await store.update(ID_A, rev, { state: 'submitted', updatedAt: NOW });
    expect(sub.evidence?.txHash).toBeUndefined();
    expect(await codeOf(() => store.update(ID_A, sub.revision, { state: 'verified', updatedAt: NOW, evidence: { reason: 'delivered' } }))).toBe('P13_TRANSITION');
    expect(await codeOf(() => store.update(ID_A, sub.revision, { state: 'reverted', updatedAt: NOW, evidence: { reason: 'reverted' } }))).toBe('P13_TRANSITION');
    expect((await store.load(ID_A))?.state).toBe('submitted');
  });

  it('the hash may arrive with the verdict itself', async () => {
    const { store } = await setup();
    const rev = await authorize(store, ID_A);
    const sub = await store.update(ID_A, rev, { state: 'submitted', updatedAt: NOW });
    const v = await store.update(ID_A, sub.revision, { state: 'verified', updatedAt: NOW, evidence: { txHash: TX, reason: 'delivered' } });
    expect(v.evidence).toEqual({ txHash: TX, reason: 'delivered' });
  });

  it('a verdict on a record with a recorded hash names that hash (main rule: terminal evidence names the transaction)', async () => {
    const { store } = await setup();
    const rev = await authorize(store, ID_A);
    const sub = await store.update(ID_A, rev, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    expect(await codeOf(() => store.update(ID_A, sub.revision, { state: 'reverted', updatedAt: NOW, evidence: { reason: 'reverted' } }))).toBe('P13_TRANSITION');
    const rv = await store.update(ID_A, sub.revision, { state: 'reverted', updatedAt: NOW, evidence: { txHash: TX, reason: 'reverted' } });
    expect(rv.evidence).toEqual({ txHash: TX, reason: 'reverted' });
  });

  it('a new record cannot be created already carrying a hash (it would skip the claim)', async () => {
    const { store } = await setup();
    expect(await codeOf(() => store.create(record(ID_A, { evidence: { txHash: TX } })))).toBe('P13_RECORD_INVALID');
  });
});

describe('one hash, one record per namespace (E3-bughunt-1 b)', () => {
  it('two records with the same hash cannot both reach verified', async () => {
    const { store } = await setup();
    const a = await authorize(store, ID_A);
    const b = await authorize(store, ID_B);
    const subA = await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    await store.update(ID_A, subA.revision, { state: 'verified', updatedAt: NOW, evidence: { txHash: TX, reason: 'delivered' } });

    // The second record is refused when it first records the hash ...
    expect(await codeOf(() => store.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_RECORD_CONFLICT');
    // ... and when the hash only arrives with the verdict.
    const subB = await store.update(ID_B, b, { state: 'submitted', updatedAt: NOW });
    for (const [state, reason] of [['verified', 'delivered'], ['reverted', 'reverted']] as const) {
      expect(await codeOf(() => store.update(ID_B, subB.revision, { state, updatedAt: NOW, evidence: { txHash: TX, reason } }))).toBe('P13_RECORD_CONFLICT');
    }
    const after = await store.load(ID_B);
    expect(after?.state).toBe('submitted');
    expect(after?.evidence?.txHash).toBeUndefined();
    expect((await store.list()).filter((e) => e.status === 'ok' && e.summary.state === 'verified')).toHaveLength(1);
  });

  it('a different hash is unaffected', async () => {
    const { store } = await setup();
    const a = await authorize(store, ID_A);
    const b = await authorize(store, ID_B);
    await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const subB = await store.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: OTHER_TX } });
    expect(subB.evidence?.txHash).toBe(OTHER_TX);
  });

  it('the same hash in another namespace is a separate claim', async () => {
    const kv = createMemoryKv();
    const one = await setup(kv);
    const sealer = createAesGcmSealer(await generateRecordKey());
    const two = new ConfidentialRecordStore(kv, sealer, 'p13:claims:eip155-1');
    const a = await authorize(one.store, ID_A);
    await one.store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const b = await authorize(two, ID_B);
    expect((await two.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } })).state).toBe('submitted');
  });

  it('the same record may re-observe its own hash after a reorg', async () => {
    const { store, kv, sealer } = await setup();
    const rev = await authorize(store, ID_A);
    const sub = await store.update(ID_A, rev, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const v1 = await store.update(ID_A, sub.revision, { state: 'verified', updatedAt: NOW, evidence: { txHash: TX, reason: 'delivered' } });
    const back = await store.update(ID_A, v1.revision, { state: 'submitted', updatedAt: NOW + 1 });
    const v2 = await store.update(ID_A, back.revision, { state: 'verified', updatedAt: NOW + 2, evidence: { txHash: TX, reason: 'delivered' } });
    expect(v2.state).toBe('verified');
    expect(v2.evidence?.txHash).toBe(TX);
    // Re-verifying again after a reload (a fresh store, no cached salt) re-claims idempotently.
    const back2 = await store.update(ID_A, v2.revision, { state: 'submitted', updatedAt: NOW + 3 });
    const reloaded = new ConfidentialRecordStore(kv, sealer, NS);
    expect((await reloaded.update(ID_A, back2.revision, { state: 'verified', updatedAt: NOW + 4, evidence: { txHash: TX, reason: 'delivered' } })).state).toBe('verified');
    expect(claimKeys(kv)).toHaveLength(1);
  });

  it('a reorg rollback of a verified record is never blocked by the claim', async () => {
    const { store, kv } = await setup();
    const rev = await authorize(store, ID_A);
    const sub = await store.update(ID_A, rev, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const v = await store.update(ID_A, sub.revision, { state: 'verified', updatedAt: NOW, evidence: { txHash: TX, reason: 'delivered' } });
    // Even with every claim gone (data from before claims existed), the rollback and the carried hash still work.
    for (const k of [...kv.raw.keys()]) if (CLAIM_KEY_RE.test(k)) kv.raw.delete(k);
    expect((await store.update(ID_A, v.revision, { state: 'submitted', updatedAt: NOW + 1 })).evidence?.txHash).toBe(TX);
  });

  it('a racing pair of claims has exactly one winner (two tabs, interleaved)', async () => {
    const base = createMemoryKv();
    // Every compare-and-set yields first, so both tabs have read "no claim yet" before either writes.
    const slow: KvPort = {
      get: (k) => base.get(k),
      keys: (p) => base.keys(p),
      compareAndSet: async (k, e, n) => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
        return base.compareAndSet(k, e, n);
      },
    };
    const sealer: RecordSealer = createAesGcmSealer(await generateRecordKey());
    const tab1 = new ConfidentialRecordStore(slow, sealer, NS);
    const tab2 = new ConfidentialRecordStore(slow, sealer, NS);
    const a = await authorize(tab1, ID_A);
    const b = await authorize(tab1, ID_B);
    const results = await Promise.all([
      codeOf(() => tab1.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } })),
      codeOf(() => tab2.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } })),
    ]);
    expect([...results].sort()).toEqual(['P13_RECORD_CONFLICT', 'ok']);
    const holders = (await tab1.list()).filter((e) => e.status === 'ok' && e.summary.state === 'submitted');
    expect(holders).toHaveLength(1);
  });

  it('a claim that cannot be read is refused, never overwritten', async () => {
    const { store, kv } = await setup();
    const a = await authorize(store, ID_A);
    const b = await authorize(store, ID_B);
    await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const claimKey = [...kv.raw.keys()].find((k) => CLAIM_KEY_RE.test(k)) ?? '';
    expect(claimKey).not.toBe('');
    kv.raw.set(claimKey, Uint8Array.from([1, 2, 3]));
    expect(await codeOf(() => store.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_RECORD_CONFLICT');
    expect(kv.raw.get(claimKey)).toEqual(Uint8Array.from([1, 2, 3]));
  });

  it('claims are not records: not listed, not exported, not counted, and the key does not show the hash', async () => {
    const kv = createMemoryKv();
    const sealer = createAesGcmSealer(await generateRecordKey());
    const store = new ConfidentialRecordStore(kv, sealer, NS, { maxRecords: 2 });
    const a = await authorize(store, ID_A);
    await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    // One record, one claim and the per-namespace claim salt (R3-01): none but the record is listed, exported or counted.
    expect([...kv.raw.keys()]).toHaveLength(3);
    expect([...kv.raw.keys()].filter((k) => k === SALT_KEY)).toHaveLength(1);
    expect(await store.list()).toHaveLength(1);
    expect((await store.exportBackup()).records).toHaveLength(1);
    for (const k of kv.raw.keys()) expect(k.includes(TX.slice(2))).toBe(false);
    // One more record still fits under the cap of 2.
    await store.create(record(ID_B));
  });
});

describe('importBackup honours the claim (E3-bughunt-1 b)', () => {
  async function twoStores() {
    const sealer = createAesGcmSealer(await generateRecordKey());
    return {
      sealer,
      source: new ConfidentialRecordStore(createMemoryKv(), sealer, NS),
      target: new ConfidentialRecordStore(createMemoryKv(), sealer, NS),
    };
  }

  it('does not import a record whose hash another local record holds', async () => {
    const { source, target } = await twoStores();
    const a = await authorize(source, ID_A);
    await source.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const b = await authorize(target, ID_B);
    await target.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const report = await target.importBackup(await source.exportBackup());
    expect(report).toEqual({ inserted: 0, replacedOlder: 0, keptNewerOrEqual: 0, conflicts: 1 });
    expect(await target.load(ID_A)).toBeUndefined();
  });

  it('claims the hash of an imported record, so a later local record cannot take it', async () => {
    const { source, target } = await twoStores();
    const a = await authorize(source, ID_A);
    await source.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    expect((await target.importBackup(await source.exportBackup())).inserted).toBe(1);
    const b = await authorize(target, ID_B);
    expect(await codeOf(() => target.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_RECORD_CONFLICT');
  });

  it('claims the hash when a newer revision of a stored record adds it', async () => {
    const { source, target } = await twoStores();
    const a = await authorize(source, ID_A);
    await target.importBackup(await source.exportBackup()); // authorized, no hash yet
    await source.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    expect((await target.importBackup(await source.exportBackup())).replacedOlder).toBe(1);
    const b = await authorize(target, ID_B);
    expect(await codeOf(() => target.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_RECORD_CONFLICT');
  });

  it('a backup with two records on one hash imports one of them', async () => {
    const { sealer, target } = await twoStores();
    const envelopes: string[] = [];
    for (const id of [ID_A, ID_B]) {
      const s = new ConfidentialRecordStore(createMemoryKv(), sealer, NS);
      const rev = await authorize(s, id);
      await s.update(id, rev, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
      envelopes.push(...(await s.exportBackup()).records);
    }
    const report = await target.importBackup({ schema: 'ghostpay.confidential-backup/v1', namespace: NS, records: envelopes });
    expect(report.inserted).toBe(1);
    expect(report.conflicts).toBe(1);
  });

  it('a legacy verified record without a hash is still imported, and claims nothing (recovery of existing records)', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const kv = createMemoryKv();
    const target = new ConfidentialRecordStore(kv, sealer, NS);
    const legacy = record(ID_A, { revision: 4, state: 'verified', evidence: { reason: 'delivered' } });
    const env = await forgeEnvelope(sealer, legacy);
    const report = await target.importBackup({ schema: 'ghostpay.confidential-backup/v1', namespace: NS, records: [env] });
    expect(report).toEqual({ inserted: 1, replacedOlder: 0, keptNewerOrEqual: 0, conflicts: 0 });
    expect((await target.load(ID_A))?.state).toBe('verified');
    // It names no transaction, so it cannot hold one: no salt and no claim are written for it.
    expect(kv.raw.has(SALT_KEY)).toBe(false);
    expect(claimKeys(kv)).toHaveLength(0);
  });
});

/** Seals `r` exactly as the store does, bypassing the store's own checks (header layout and AAD as in store.ts). */
async function forgeEnvelope(sealer: RecordSealer, r: ConfidentialRecordV1): Promise<string> {
  const h = new Uint8Array(25);
  h.set([0x47, 0x50, 0x43, 0x31, 1], 0);
  for (let i = 0; i < 16; i++) h[5 + i] = Number.parseInt(r.recordId.slice(i * 2, i * 2 + 2), 16);
  new DataView(h.buffer).setUint32(21, r.revision, false);
  const ns = new TextEncoder().encode(NS);
  const aad = new Uint8Array(h.length + 1 + ns.length);
  aad.set(h, 0);
  aad[h.length] = ns.length;
  aad.set(ns, h.length + 1);
  const sealed = await sealer.seal(aad, encodeRecord(r));
  const out = new Uint8Array(h.length + sealed.length);
  out.set(h, 0);
  out.set(sealed, h.length);
  return Buffer.from(out).toString('base64url');
}

const saltAad = (key: string): Uint8Array => new TextEncoder().encode(`GhostPay/p13/tx-claim-salt/v1\n${key}`);
const claimKeys = (kv: { readonly raw: Map<string, Uint8Array> }): string[] => [...kv.raw.keys()].filter((k) => CLAIM_KEY_RE.test(k));
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

describe('the claim key is keyed by a per-namespace random salt (R3-01)', () => {
  /** Opens the namespace's claim salt the way the store sealed it (record sealer, AAD bound to the salt key). */
  async function openSalt(sealer: RecordSealer, kv: { readonly raw: Map<string, Uint8Array> }, ns = NS): Promise<Uint8Array> {
    const key = `${ns}/claim-salt`;
    return sealer.open(saltAad(key), kv.raw.get(key) ?? new Uint8Array());
  }

  it('a claim key cannot be recomputed from the namespace and the public hash alone', async () => {
    const { store, kv, sealer } = await setup();
    const a = await authorize(store, ID_A);
    await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const stored = claimKeys(kv);
    expect(stored).toHaveLength(1);
    const enc = (s: string): Uint8Array => stringToBytes(s);
    const digest = (...parts: Uint8Array[]): string => `${NS}/tx-${sha256(cat(...parts)).slice(2)}`;
    // The formula before this fix, the same without the salt under the current domain, and with an all-zero salt.
    const candidates = [
      digest(enc(`GhostPay/p13/tx-claim/v1\n${NS}\n${TX}`)),
      digest(enc('GhostPay/p13/tx-claim/v2\n'), enc(`${NS}\n${TX}`)),
      digest(enc('GhostPay/p13/tx-claim/v2\n'), new Uint8Array(32), enc(`${NS}\n${TX}`)),
    ];
    for (const c of candidates) expect(stored).not.toContain(c);
    // With the stored salt the same layout does reproduce the key: it is keyed, not random per claim.
    const salt = await openSalt(sealer, kv);
    expect(salt).toHaveLength(32);
    expect(stored).toEqual([digest(enc('GhostPay/p13/tx-claim/v2\n'), salt, enc(`${NS}\n${TX}`))]);
  });

  it('two namespaces and two stores holding the same hash do not share a claim key or a salt', async () => {
    const one = await setup();
    const two = await setup();
    for (const { store } of [one, two]) {
      const a = await authorize(store, ID_A);
      await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    }
    expect(claimKeys(one.kv)).toHaveLength(1);
    expect(claimKeys(two.kv)).toHaveLength(1);
    expect(claimKeys(one.kv)[0]).not.toBe(claimKeys(two.kv)[0]);
    expect(one.kv.raw.get(SALT_KEY)).not.toEqual(two.kv.raw.get(SALT_KEY));
  });

  it('the salt is created on first need, once, and read back by later stores', async () => {
    const { store, kv, sealer } = await setup();
    const a = await authorize(store, ID_A);
    expect(kv.raw.has(SALT_KEY)).toBe(false); // no hash recorded yet: no claim, no salt
    await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const first = Uint8Array.from(kv.raw.get(SALT_KEY) ?? []);
    expect(first.length).toBeGreaterThan(0);
    // A later store on the same kv keeps the salt and honours the claim made under it.
    const later = new ConfidentialRecordStore(kv, sealer, NS);
    const b = await authorize(later, ID_B);
    expect(await codeOf(() => later.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_RECORD_CONFLICT');
    expect(kv.raw.get(SALT_KEY)).toEqual(first);
    expect(claimKeys(kv)).toHaveLength(1);
  });

  it('the salt is created with one compare-and-set and re-read (not re-opened) on every later claim', async () => {
    const base = createMemoryKv();
    const calls = { saltGet: 0, saltCas: 0 };
    const counting: KvPort = {
      get: (k) => {
        if (k === SALT_KEY) calls.saltGet += 1;
        return base.get(k);
      },
      keys: (p) => base.keys(p),
      compareAndSet: (k, e, n) => {
        if (k === SALT_KEY) calls.saltCas += 1;
        return base.compareAndSet(k, e, n);
      },
    };
    const { store } = await setup(counting);
    const a = await authorize(store, ID_A);
    const b = await authorize(store, ID_B);
    await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    await store.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: OTHER_TX } });
    // Every claim reads the salt key, so a salt lost or replaced in this session is noticed (P13-29 port fix); the
    // stored bytes are compared with the envelope this store last saw, so an unchanged salt is not opened again.
    // Each claim also re-reads the salt after its claim write (audit FZ-01), so two claims make four reads.
    expect(calls).toEqual({ saltGet: 4, saltCas: 1 });
  });

  it('two stores racing to create the salt converge on one salt and claim consistently', async () => {
    const base = createMemoryKv();
    const saltWrites: string[] = [];
    // Every compare-and-set yields first, so both stores have sealed their own salt before either writes.
    const slow: KvPort = {
      get: (k) => base.get(k),
      keys: (p) => base.keys(p),
      compareAndSet: async (k, e, n) => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
        const won = await base.compareAndSet(k, e, n);
        if (k === SALT_KEY && won) saltWrites.push(k);
        return won;
      },
    };
    const sealer = createAesGcmSealer(await generateRecordKey());
    const tab1 = new ConfidentialRecordStore(slow, sealer, NS);
    const tab2 = new ConfidentialRecordStore(slow, sealer, NS);
    const a = await authorize(tab1, ID_A);
    const b = await authorize(tab1, ID_B);
    const results = await Promise.all([
      codeOf(() => tab1.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } })),
      codeOf(() => tab2.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } })),
    ]);
    // One salt was stored, so both computed the same claim key and exactly one record won the hash.
    expect(saltWrites).toHaveLength(1);
    expect([...results].sort()).toEqual(['P13_RECORD_CONFLICT', 'ok']);
    expect(claimKeys(base)).toHaveLength(1);
  });

  it('concurrent claims in one store create the salt once', async () => {
    const base = createMemoryKv();
    let saltCas = 0;
    const slow: KvPort = {
      get: (k) => base.get(k),
      keys: (p) => base.keys(p),
      compareAndSet: async (k, e, n) => {
        if (k === SALT_KEY) saltCas += 1;
        for (let i = 0; i < 3; i++) await Promise.resolve();
        return base.compareAndSet(k, e, n);
      },
    };
    const { store } = await setup(slow);
    const a = await authorize(store, ID_A);
    const b = await authorize(store, ID_B);
    const results = await Promise.all([
      codeOf(() => store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } })),
      codeOf(() => store.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: OTHER_TX } })),
    ]);
    expect(results).toEqual(['ok', 'ok']);
    expect(saltCas).toBe(1);
  });

  describe('an unreadable salt fails closed', () => {
    async function claimed() {
      const ctx = await setup();
      const a = await authorize(ctx.store, ID_A);
      const b = await authorize(ctx.store, ID_B);
      await ctx.store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
      return { ...ctx, b };
    }
    const expectRefused = async (ctx: Awaited<ReturnType<typeof claimed>>, before: Uint8Array): Promise<void> => {
      // A fresh store has no cached salt: it must read the stored one and refuse, writing neither a claim nor a record.
      const fresh = new ConfidentialRecordStore(ctx.kv, ctx.sealer, NS);
      const claimsBefore = claimKeys(ctx.kv);
      const err = await fresh.update(ID_B, ctx.b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: OTHER_TX } }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(P13Error);
      expect((err as P13Error).code).toBe('P13_RECORD_CONFLICT');
      expect((err as P13Error).message).toBe('claim salt unreadable'); // fixed text, no key, hash or amount
      expect(claimKeys(ctx.kv)).toEqual(claimsBefore);
      expect((await fresh.load(ID_B))?.state).toBe('authorized');
      expect(ctx.kv.raw.get(SALT_KEY)).toEqual(before); // kept, never overwritten
    };

    it('a modified salt envelope', async () => {
      const ctx = await claimed();
      const bytes = Uint8Array.from(ctx.kv.raw.get(SALT_KEY) ?? []);
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
      ctx.kv.raw.set(SALT_KEY, bytes);
      await expectRefused(ctx, bytes);
    });

    it('a deleted salt while claims exist (a new salt would switch every recorded claim off)', async () => {
      const ctx = await claimed();
      ctx.kv.raw.delete(SALT_KEY);
      const fresh = new ConfidentialRecordStore(ctx.kv, ctx.sealer, NS);
      const claimsBefore = claimKeys(ctx.kv);
      // The same hash on another record must still be refused, and no replacement salt may be written.
      expect(await codeOf(() => fresh.update(ID_B, ctx.b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_RECORD_CONFLICT');
      expect(await codeOf(() => fresh.update(ID_B, ctx.b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: OTHER_TX } }))).toBe('P13_RECORD_CONFLICT');
      expect(ctx.kv.raw.has(SALT_KEY)).toBe(false);
      expect(claimKeys(ctx.kv)).toEqual(claimsBefore);
      expect((await fresh.load(ID_B))?.state).toBe('authorized');
    });

    it('a salt of the wrong length', async () => {
      const ctx = await claimed();
      const short = await ctx.sealer.seal(saltAad(SALT_KEY), new Uint8Array(16));
      ctx.kv.raw.set(SALT_KEY, short);
      await expectRefused(ctx, short);
    });

    it('a salt moved from another namespace (the value is bound to its key)', async () => {
      const ctx = await claimed();
      const other = 'p13:claims:eip155-1';
      const foreign = new ConfidentialRecordStore(ctx.kv, ctx.sealer, other);
      const f = await authorize(foreign, ID_Z);
      await foreign.update(ID_Z, f, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
      const moved = Uint8Array.from(ctx.kv.raw.get(`${other}/claim-salt`) ?? []);
      expect(moved.length).toBeGreaterThan(0);
      ctx.kv.raw.set(SALT_KEY, moved);
      await expectRefused(ctx, moved);
    });

    it('a salt that disappears between the compare-and-set and the read', async () => {
      const base = createMemoryKv();
      const flaky: KvPort = {
        get: (k) => (k === SALT_KEY ? Promise.resolve(undefined) : base.get(k)),
        keys: (p) => base.keys(p),
        compareAndSet: (k, e, n) => (k === SALT_KEY ? Promise.resolve(false) : base.compareAndSet(k, e, n)),
      };
      const { store } = await setup(flaky);
      const a = await authorize(store, ID_A);
      const r = await toResultAsync(() => store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }));
      expect(r.ok ? 'ok' : r.code).toBe('P13_RECORD_CONFLICT');
      expect((await store.load(ID_A))?.state).toBe('authorized');
    });

    it('a failure is not remembered: once the salt reads again, the same store claims', async () => {
      const ctx = await claimed();
      const good = Uint8Array.from(ctx.kv.raw.get(SALT_KEY) ?? []);
      const bad = Uint8Array.from(good);
      bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 1;
      ctx.kv.raw.set(SALT_KEY, bad);
      const fresh = new ConfidentialRecordStore(ctx.kv, ctx.sealer, NS);
      const req = { state: 'submitted', updatedAt: NOW, evidence: { txHash: OTHER_TX } } as const;
      expect(await codeOf(() => fresh.update(ID_B, ctx.b, req))).toBe('P13_RECORD_CONFLICT');
      ctx.kv.raw.set(SALT_KEY, good);
      expect((await fresh.update(ID_B, ctx.b, req)).state).toBe('submitted');
    });

    it('importBackup refuses before writing anything when a record needs the claim', async () => {
      const ctx = await claimed();
      const bytes = Uint8Array.from(ctx.kv.raw.get(SALT_KEY) ?? []);
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
      ctx.kv.raw.set(SALT_KEY, bytes);
      const target = new ConfidentialRecordStore(ctx.kv, ctx.sealer, NS);
      // A backup that needs no claim does not touch the unreadable salt.
      expect((await target.importBackup({ schema: 'ghostpay.confidential-backup/v1', namespace: NS, records: [] })).inserted).toBe(0);
      // Y (no hash) sorts before Z (a hash): without the up-front read Y would be written before Z is refused.
      const source = new ConfidentialRecordStore(createMemoryKv(), ctx.sealer, NS);
      await authorize(source, ID_Y);
      const s = await authorize(source, ID_Z);
      await source.update(ID_Z, s, { state: 'submitted', updatedAt: NOW, evidence: { txHash: OTHER_TX } });
      expect(await codeOf(async () => target.importBackup(await source.exportBackup()))).toBe('P13_RECORD_CONFLICT');
      expect(await target.load(ID_Y)).toBeUndefined();
      expect(await target.load(ID_Z)).toBeUndefined();
      expect(ctx.kv.raw.get(SALT_KEY)).toEqual(bytes);
    });
  });

  it('the salt key is not a record: not listed, counted, exported or capped', async () => {
    const kv = createMemoryKv();
    const sealer = createAesGcmSealer(await generateRecordKey());
    const store = new ConfidentialRecordStore(kv, sealer, NS, { maxRecords: 1 });
    const a = await authorize(store, ID_A);
    await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    expect(kv.raw.has(SALT_KEY)).toBe(true);
    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed.every((e) => e.status === 'ok')).toBe(true); // never a `corrupt` entry for the salt
    expect((await store.exportBackup()).records).toHaveLength(1);
    expect((await store.reconcileAfterReload(1, NOW)).corrupt).toBe(0);
    // The cap counts the one record only: a second record is refused by the cap, not by the salt or the claim.
    expect(await codeOf(() => store.create(record(ID_B)))).toBe('P13_RECORD_LIMIT');
    const roomy = new ConfidentialRecordStore(kv, sealer, NS, { maxRecords: 2 });
    expect((await roomy.create(record(ID_B))).recordId).toBe(ID_B);
  });

  it('importBackup claims under the local salt, and a backup without hashes creates no salt', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const srcKv = createMemoryKv();
    const dstKv = createMemoryKv();
    const source = new ConfidentialRecordStore(srcKv, sealer, NS);
    const target = new ConfidentialRecordStore(dstKv, sealer, NS);
    const a = await authorize(source, ID_A);
    await authorize(source, ID_B);
    expect((await target.importBackup(await source.exportBackup())).inserted).toBe(2);
    expect(dstKv.raw.has(SALT_KEY)).toBe(false); // no hash in the backup: no claim and no salt needed
    await source.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    expect((await target.importBackup(await source.exportBackup())).replacedOlder).toBe(1);
    // The target claimed under its own salt: its claim key is not the source's.
    expect(claimKeys(dstKv)).toHaveLength(1);
    expect(claimKeys(dstKv)[0]).not.toBe(claimKeys(srcKv)[0]);
    expect(dstKv.raw.get(SALT_KEY)).not.toEqual(srcKv.raw.get(SALT_KEY));
    const bKey = await authorize(target, ID_Z);
    expect(await codeOf(() => target.update(ID_Z, bKey, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_RECORD_CONFLICT');
  });
});

describe('the claim salt under in-session storage loss (port fix of the cached salt)', () => {
  /** Moves a record from `authorized` to `submitted` with `tx`; returns the code. */
  const submit = (store: ConfidentialRecordStore, id: string, rev: number, tx: string): Promise<string> =>
    codeOf(() => store.update(id, rev, { state: 'submitted', updatedAt: NOW, evidence: { txHash: tx } }));

  it('a whole-namespace wipe does not leave claims without a salt: the store restores the salt it holds', async () => {
    const { store, kv, sealer } = await setup();
    const a = await authorize(store, ID_A);
    expect(await submit(store, ID_A, a, TX)).toBe('ok');
    const salt = await sealer.open(saltAad(SALT_KEY), kv.raw.get(SALT_KEY) ?? new Uint8Array());
    kv.raw.clear(); // storage loss within the session (as the model fuzz doWipe)
    const b = await authorize(store, ID_B);
    expect(await submit(store, ID_B, b, OTHER_TX)).toBe('ok');
    // The claim was written together with a salt key holding the same salt, never under a salt that is not stored.
    expect(kv.raw.has(SALT_KEY)).toBe(true);
    expect(await sealer.open(saltAad(SALT_KEY), kv.raw.get(SALT_KEY) ?? new Uint8Array())).toEqual(salt);
    expect(claimKeys(kv)).toHaveLength(1);
    // A later store (next session or another tab) reads that salt, so it can still file claims and it honours B's claim.
    const later = new ConfidentialRecordStore(kv, sealer, NS);
    const z = await authorize(later, ID_Z);
    expect(await submit(later, ID_Z, z, OTHER_TX)).toBe('P13_RECORD_CONFLICT');
    expect(await submit(later, ID_Z, z, `0x${'7c'.repeat(32)}`)).toBe('ok');
  });

  it('a store that holds a salt refuses a different stored salt, writing nothing', async () => {
    const { store, kv, sealer } = await setup();
    const a = await authorize(store, ID_A);
    const b = await authorize(store, ID_B);
    expect(await submit(store, ID_A, a, TX)).toBe('ok');
    // Another salt takes the key (for example a second tab after the salt was lost): claims made under the two salts
    // could not see each other, so the store with the old salt fails closed rather than claim under either.
    const other = await sealer.seal(saltAad(SALT_KEY), new Uint8Array(32).fill(9));
    kv.raw.set(SALT_KEY, other);
    const claimsBefore = claimKeys(kv);
    expect(await submit(store, ID_B, b, OTHER_TX)).toBe('P13_RECORD_CONFLICT');
    expect(claimKeys(kv)).toEqual(claimsBefore);
    expect(kv.raw.get(SALT_KEY)).toEqual(other);
    expect((await store.load(ID_B))?.state).toBe('authorized');
  });

  it('a store that holds a salt refuses a modified salt envelope instead of ignoring it', async () => {
    const { store, kv } = await setup();
    const a = await authorize(store, ID_A);
    const b = await authorize(store, ID_B);
    expect(await submit(store, ID_A, a, TX)).toBe('ok');
    const bytes = Uint8Array.from(kv.raw.get(SALT_KEY) ?? []);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    kv.raw.set(SALT_KEY, bytes);
    expect(await submit(store, ID_B, b, OTHER_TX)).toBe('P13_RECORD_CONFLICT');
    expect(kv.raw.get(SALT_KEY)).toEqual(bytes);
  });

  it('the same salt sealed again (a new envelope) is accepted', async () => {
    const { store, kv, sealer } = await setup();
    const a = await authorize(store, ID_A);
    const b = await authorize(store, ID_B);
    expect(await submit(store, ID_A, a, TX)).toBe('ok');
    const salt = await sealer.open(saltAad(SALT_KEY), kv.raw.get(SALT_KEY) ?? new Uint8Array());
    const resealed = await sealer.seal(saltAad(SALT_KEY), salt);
    expect(resealed).not.toEqual(kv.raw.get(SALT_KEY));
    kv.raw.set(SALT_KEY, resealed);
    expect(await submit(store, ID_B, b, OTHER_TX)).toBe('ok');
    // The claims made before and after the new envelope are under one salt: both still refuse another record.
    const z = await authorize(store, ID_Z);
    expect(await submit(store, ID_Z, z, TX)).toBe('P13_RECORD_CONFLICT');
    expect(await submit(store, ID_Z, z, OTHER_TX)).toBe('P13_RECORD_CONFLICT');
  });

  it('a salt removed alone while its claims stay is not restored by a store that never held it (R3-01)', async () => {
    const { store, kv, sealer } = await setup();
    const a = await authorize(store, ID_A);
    expect(await submit(store, ID_A, a, TX)).toBe('ok');
    kv.raw.delete(SALT_KEY);
    const fresh = new ConfidentialRecordStore(kv, sealer, NS);
    const b = await authorize(fresh, ID_B);
    expect(await submit(fresh, ID_B, b, OTHER_TX)).toBe('P13_RECORD_CONFLICT');
    expect(kv.raw.has(SALT_KEY)).toBe(false);
    // The store that holds the salt restores it, and the claims become usable again for every store.
    const y = await authorize(store, ID_Y);
    expect(await submit(store, ID_Y, y, `0x${'7c'.repeat(32)}`)).toBe('ok');
    expect(await submit(fresh, ID_B, b, TX)).toBe('P13_RECORD_CONFLICT');
    expect(await submit(fresh, ID_B, b, OTHER_TX)).toBe('ok');
  });
});
