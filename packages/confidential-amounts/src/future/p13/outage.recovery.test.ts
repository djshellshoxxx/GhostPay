/**
 * P13-A07 protocol-outage recovery: with the network (relayer, RPC, KMS) refusing every connection and, separately,
 * the key-value port failing, local backup export, backup import, reload reconciliation and inspection must work or
 * fail closed without settling anything and without plaintext amounts in stored bytes, backups or error text.
 * Synthetic records, seeded randomness, cleartext fixture protocol. This does not exercise a live protocol outage.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { toResultAsync } from './errors.js';
import { decideOperation } from './gate.js';
import { CTM_ASSET, NOW, seededBytes } from './fixtures.testutil.js';
import { authorizePlan } from './plan.js';
import { amountsFromGross, encodeRecord, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';

const NS = 'p13:profile-1:eip155-31337';
const GROSS = 15_000_037n; // fee 37500, net 14962537
const TX = `0x${'77'.repeat(32)}`;
/** Hash of the verified record: one transaction settles at most one record per namespace (settlement claims). */
const TX_VERIFIED = `0x${'78'.repeat(32)}`;
const ids = { submitted: '10'.repeat(16), verified: '20'.repeat(16), reviewed: '30'.repeat(16), prepared: '40'.repeat(16) };

const record = (recordId: string): ConfidentialRecordV1 => ({
  schema: 'ghostpay.confidential-record/v1', recordId, revision: 1, state: 'prepared', protocolId: 'ctm-cleartext',
  asset: CTM_ASSET, assetDigest: assetDigest(CTM_ASSET), invoiceDigest: `keccak256:${'ab'.repeat(32)}`,
  planDigest: `sha256:${recordId.slice(0, 2).repeat(32)}`, feePolicy: 'seller_pays', amounts: amountsFromGross(GROSS),
  sessionEpoch: 1, createdAt: NOW, updatedAt: NOW,
});

/** Network down: every fetch is refused and counted. A recovery path that needs the protocol would show up here. */
function networkDown() {
  const calls: string[] = [];
  vi.stubGlobal('fetch', (input: unknown) => {
    calls.push(String(input));
    return Promise.reject(new TypeError('fetch failed: ECONNREFUSED'));
  });
  return calls;
}

async function seeded() {
  const key = await generateRecordKey();
  const sealer = createAesGcmSealer(key, { subtle: globalThis.crypto.subtle, rng: seededBytes(11) });
  const kv = createMemoryKv();
  const store = new ConfidentialRecordStore(kv, sealer, NS);
  for (const id of Object.values(ids)) await store.create(record(id));
  const adv = async (id: string, rev: number, ...states: ConfidentialRecordV1['state'][]) => {
    let r = rev;
    const tx = id === ids.verified ? TX_VERIFIED : TX;
    for (const state of states) {
      const evidence = state === 'submitted' ? { txHash: tx } : state === 'verified' ? { txHash: tx, reason: 'delivered' as const } : undefined;
      r = (await store.update(id, r, { state, updatedAt: NOW + r, ...(evidence ? { evidence } : {}) })).revision;
    }
  };
  await adv(ids.submitted, 1, 'reviewed', 'authorized', 'submitted');
  await adv(ids.verified, 1, 'reviewed', 'authorized', 'submitted', 'verified');
  await adv(ids.reviewed, 1, 'reviewed');
  return { key, sealer, kv, store };
}

/** Decimal, hex and 8-byte big/little-endian renderings of every amount of the fixture. */
function amountNeedles(): Buffer[] {
  const out: Buffer[] = [];
  for (const v of [GROSS, GROSS / 400n, GROSS - GROSS / 400n]) {
    out.push(Buffer.from(v.toString(10)), Buffer.from(v.toString(16).padStart(8, '0'), 'utf8'));
    const be = Buffer.alloc(8);
    be.writeBigUInt64BE(v);
    out.push(be, Buffer.from(be).reverse());
  }
  return out;
}
const leaks = (bytes: Uint8Array): number => amountNeedles().filter((n) => Buffer.from(bytes).includes(n)).length;

afterEach(() => vi.unstubAllGlobals());

it('control: the leak scan flags the unencrypted record encoding', () => {
  expect(leaks(encodeRecord(record(ids.prepared)))).toBeGreaterThan(0);
});

describe('A07 recovery while the protocol network is unavailable', () => {
  it('exports a ciphertext-only backup and restores it into a fresh store with zero network calls', async () => {
    const calls = networkDown();
    const { key, kv, store } = await seeded();
    for (const bytes of kv.raw.values()) expect(leaks(bytes)).toBe(0);

    const backup = await store.exportBackup();
    const text = JSON.stringify(backup);
    expect(leaks(Buffer.from(text))).toBe(0);
    expect(text).not.toContain('delivered');
    expect(text).not.toContain(TX);
    expect(text).not.toContain(TX_VERIFIED);

    const freshKv = createMemoryKv();
    const fresh = new ConfidentialRecordStore(freshKv, createAesGcmSealer(key, { subtle: globalThis.crypto.subtle, rng: seededBytes(12) }), NS);
    expect(await fresh.importBackup(JSON.parse(text))).toEqual({ inserted: 4, replacedOlder: 0, keptNewerOrEqual: 0, conflicts: 0 });
    for (const bytes of freshKv.raw.values()) expect(leaks(bytes)).toBe(0);
    expect((await fresh.load(ids.verified))?.state).toBe('verified');
    expect((await fresh.load(ids.submitted))?.state).toBe('submitted');
    expect(calls).toEqual([]);
  });

  it('reload reconciliation settles nothing: pending work becomes unknown, a verified record stays as recorded', async () => {
    const calls = networkDown();
    const { kv, sealer } = await seeded();
    const reloaded = new ConfidentialRecordStore(kv, sealer, NS);
    const report = await reloaded.reconcileAfterReload(2, NOW + 600);
    expect(report).toEqual({ total: 4, invalidatedReviews: 1, stalePlans: 2, needsReconciliation: 1, corrupt: 0 });
    expect((await reloaded.load(ids.submitted))?.state).toBe('unknown');
    expect((await reloaded.load(ids.reviewed))?.state).toBe('prepared');
    expect((await reloaded.load(ids.verified))?.state).toBe('verified');
    // No outage-induced transition ever lands in a paid state.
    const states = (await reloaded.list()).map((e) => (e.status === 'ok' ? e.summary.state : 'corrupt'));
    expect(states.filter((s) => s === 'verified')).toHaveLength(1);
    // Retrying changes nothing (the unknown record is still reported as needing reconciliation, with the same
    // revision), and the stored bytes still carry no plaintext amount.
    const revision = (await reloaded.load(ids.submitted))?.revision;
    expect(await reloaded.reconcileAfterReload(2, NOW + 601)).toMatchObject({ invalidatedReviews: 0, needsReconciliation: 1 });
    expect((await reloaded.load(ids.submitted))?.revision).toBe(revision);
    for (const bytes of kv.raw.values()) expect(leaks(bytes)).toBe(0);
    expect(calls).toEqual([]);
  });

  it('gate keeps inspect, export and recover open and every settlement operation refused', () => {
    networkDown();
    for (const op of ['inspect', 'export', 'recover'] as const) {
      expect(decideOperation(op, 'not a config', 31337)).toEqual({ ok: true, value: { mode: 'read-only' } });
    }
    for (const op of ['authorize', 'sign', 'submit', 'wrap', 'unwrap', 'decrypt', 'transfer'] as const) {
      const r = decideOperation(op, { enabled: true }, 31337);
      expect(r.ok ? 'ok' : r.code, op).toBe('P13_SETTLEMENT_DISABLED');
    }
    const a = authorizePlan({ enabled: true }, 31337);
    expect(a.ok ? 'ok' : a.code).toBe('P13_SETTLEMENT_DISABLED');
  });
});

describe('A07 recovery while the storage port is unavailable', () => {
  /** Storage that can be switched off; while off every call rejects with text that must not reach a caller verbatim. */
  function flaky(inner: KvPort) {
    const state = { down: false, calls: 0 };
    const gate = <T>(f: () => Promise<T>): Promise<T> => {
      state.calls += 1;
      return state.down ? Promise.reject(new Error(`storage offline ${GROSS}`)) : f();
    };
    const kv: KvPort = {
      get: (k) => gate(() => inner.get(k)),
      compareAndSet: (k, e, n) => gate(() => inner.compareAndSet(k, e, n)),
      keys: (p) => gate(() => inner.keys(p)),
    };
    return { kv, state };
  }

  it('fails closed during the outage, leaves stored bytes untouched, and succeeds with the same input afterwards', async () => {
    const { key, store } = await seeded();
    const backup = await store.exportBackup();
    const target = createMemoryKv();
    const { kv, state } = flaky(target);
    const fresh = new ConfidentialRecordStore(kv, createAesGcmSealer(key, { subtle: globalThis.crypto.subtle, rng: seededBytes(13) }), NS);

    state.down = true;
    const during = await toResultAsync(() => fresh.importBackup(backup));
    expect(during.ok).toBe(false);
    expect(JSON.stringify(during)).not.toContain(GROSS.toString());
    expect((await toResultAsync(() => fresh.exportBackup())).ok).toBe(false);
    expect((await toResultAsync(() => fresh.reconcileAfterReload(2, NOW))).ok).toBe(false);
    expect(target.raw.size).toBe(0);

    state.down = false;
    expect(await fresh.importBackup(backup)).toEqual({ inserted: 4, replacedOlder: 0, keptNewerOrEqual: 0, conflicts: 0 });
    expect((await fresh.load(ids.verified))?.state).toBe('verified');
    for (const bytes of target.raw.values()) expect(leaks(bytes)).toBe(0);
  });

  it('a write that dies mid-reconciliation keeps the stored revision and the next reconciliation completes it', async () => {
    const { key, kv: seed, store } = await seeded();
    expect((await store.list()).length).toBe(4);
    const before = new Map([...seed.raw].map(([k, v]) => [k, Uint8Array.from(v)]));
    const { kv, state } = flaky(seed);
    const sealer = createAesGcmSealer(key, { subtle: globalThis.crypto.subtle, rng: seededBytes(14) });
    const reloaded = new ConfidentialRecordStore(kv, sealer, NS);
    await reloaded.list();
    state.down = true;
    expect((await toResultAsync(() => reloaded.reconcileAfterReload(2, NOW + 600))).ok).toBe(false);
    expect([...seed.raw].every(([k, v]) => Buffer.from(before.get(k) ?? []).equals(Buffer.from(v)))).toBe(true);
    state.down = false;
    expect(await reloaded.reconcileAfterReload(2, NOW + 600)).toMatchObject({ needsReconciliation: 1 });
    expect((await reloaded.load(ids.submitted))?.state).toBe('unknown');
  });
});
