import { describe, expect, it } from 'vitest';
import { canonicalize, encodeBase64Url } from '@ghostpay/invoice-schema';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from './cipher.js';
import { CTM_ASSET, NOW, seededBytes } from './fixtures.testutil.js';
import { amountsFromGross, decodeRecord, encodeRecord, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type BackupV1 } from './store.js';

const NS = 'p13:recovery-integrity:eip155-31337';
const ID = '0123456789abcdef0123456789abcdef';
const KEY = `${NS}/${ID}`;

function record(): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: ID,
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
  };
}

async function history() {
  const sealer = createAesGcmSealer(await generateRecordKey(), {
    subtle: globalThis.crypto.subtle,
    rng: seededBytes(0x1306),
  });
  const kv = createMemoryKv();
  const source = new ConfidentialRecordStore(kv, sealer, NS);
  await source.create(record());
  const first = await source.exportBackup();
  await source.update(ID, 1, { state: 'reviewed', updatedAt: NOW });
  const second = await source.exportBackup();
  const secondBytes = Uint8Array.from(kv.raw.get(KEY) ?? []);
  await source.update(ID, 2, { state: 'authorized', updatedAt: NOW });
  const third = await source.exportBackup();
  const thirdBytes = Uint8Array.from(kv.raw.get(KEY) ?? []);
  return { sealer, first, second, secondBytes, third, thirdBytes };
}

/** Encodes the documented GPC1 envelope around deliberately malformed, authenticated record plaintext. */
async function sealRaw(sealer: RecordSealer, plaintext: Uint8Array): Promise<Uint8Array> {
  const header = new Uint8Array(25);
  header.set([0x47, 0x50, 0x43, 0x31, 1]);
  header.set(Buffer.from(ID, 'hex'), 5);
  new DataView(header.buffer).setUint32(21, 4, false);
  const ns = new TextEncoder().encode(NS);
  const aad = new Uint8Array(header.length + 1 + ns.length);
  aad.set(header);
  aad[header.length] = ns.length;
  aad.set(ns, header.length + 1);
  const sealed = await sealer.seal(aad, plaintext);
  const envelope = new Uint8Array(header.length + sealed.length);
  envelope.set(header);
  envelope.set(sealed, header.length);
  return envelope;
}

function terminalBytes(state: 'verified' | 'reverted', evidence?: unknown): Uint8Array {
  const raw = JSON.parse(new TextDecoder().decode(encodeRecord(record()))) as Record<string, unknown>;
  raw['revision'] = 4;
  raw['state'] = state;
  if (evidence !== undefined) raw['evidence'] = evidence;
  return new TextEncoder().encode(canonicalize(raw));
}

describe('backup import participates in same-session rollback protection', () => {
  it('remembers an inserted revision before any load or list', async () => {
    const h = await history();
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, h.sealer, NS);
    expect(await store.importBackup(h.third)).toMatchObject({ inserted: 1 });
    kv.raw.set(KEY, h.secondBytes);
    await expect(store.load(ID)).rejects.toMatchObject({ code: 'P13_RECORD_ROLLBACK' });
    expect(await store.list()).toEqual([{ status: 'corrupt', key: KEY }]);
    expect(kv.raw.get(KEY)).toEqual(h.secondBytes);
  });

  it('remembers a replacement revision before any subsequent read', async () => {
    const h = await history();
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, h.sealer, NS);
    await store.importBackup(h.first);
    expect(await store.importBackup(h.third)).toMatchObject({ replacedOlder: 1 });
    kv.raw.set(KEY, h.secondBytes);
    await expect(store.load(ID)).rejects.toMatchObject({ code: 'P13_RECORD_ROLLBACK' });
  });

  it('remembers a valid local revision observed while keeping an older backup', async () => {
    const h = await history();
    const kv = createMemoryKv();
    kv.raw.set(KEY, h.thirdBytes);
    const store = new ConfidentialRecordStore(kv, h.sealer, NS);
    expect(await store.importBackup(h.second)).toMatchObject({ keptNewerOrEqual: 1 });
    kv.raw.set(KEY, h.secondBytes);
    await expect(store.load(ID)).rejects.toMatchObject({ code: 'P13_RECORD_ROLLBACK' });
  });

  it('cannot restore an older observed record after its storage entry disappears', async () => {
    const h = await history();
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, h.sealer, NS);
    await store.importBackup(h.third);
    await store.load(ID);
    kv.raw.delete(KEY);
    expect(await store.importBackup(h.second)).toMatchObject({ inserted: 0, conflicts: 1 });
    expect(kv.raw.has(KEY)).toBe(false);
    expect(await store.importBackup(h.third)).toMatchObject({ inserted: 1, conflicts: 0 });
    expect((await store.load(ID))?.revision).toBe(3);
  });

  it('reports a rolled-back local record as a conflict without replacing its bytes', async () => {
    const h = await history();
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, h.sealer, NS);
    await store.importBackup(h.third);
    await store.load(ID);
    kv.raw.set(KEY, h.secondBytes);
    expect(await store.importBackup(h.third)).toMatchObject({ replacedOlder: 0, conflicts: 1 });
    expect(kv.raw.get(KEY)).toEqual(h.secondBytes);
  });

  it('does not remember a divergent backup revision that it refuses', async () => {
    const h = await history();
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, h.sealer, NS);
    await store.importBackup(h.first);
    const other = new ConfidentialRecordStore(createMemoryKv(), h.sealer, NS);
    await other.create({ ...record(), planDigest: `sha256:${'ef'.repeat(32)}` });
    await other.update(ID, 1, { state: 'reviewed', updatedAt: NOW });
    await other.update(ID, 2, { state: 'authorized', updatedAt: NOW });
    expect(await store.importBackup(await other.exportBackup())).toMatchObject({ conflicts: 1 });
    expect((await store.load(ID))?.revision).toBe(1);
    expect(await store.importBackup(h.second)).toMatchObject({ replacedOlder: 1 });
  });

  it('does not raise a false rollback after a concurrent newer write wins following import CAS', async () => {
    const h = await history();
    const kv = createMemoryKv();
    let observeConcurrentWrite = false;
    const store = new ConfidentialRecordStore({
      ...kv,
      compareAndSet: async (key, expected, next) => {
        const committed = await kv.compareAndSet(key, expected, next);
        if (committed && observeConcurrentWrite) {
          observeConcurrentWrite = false;
          kv.raw.set(KEY, h.thirdBytes);
          await store.load(ID);
        }
        return committed;
      },
    }, h.sealer, NS);
    observeConcurrentWrite = true;
    expect(await store.importBackup(h.second)).toMatchObject({ inserted: 1 });
    expect((await store.load(ID))?.revision).toBe(3);
    kv.raw.set(KEY, h.secondBytes);
    await expect(store.load(ID)).rejects.toMatchObject({ code: 'P13_RECORD_ROLLBACK' });
  });
});

describe('terminal record decoding preserves evidence requirements across recovery', () => {
  it.each([
    ['verified', undefined],
    ['verified', {}],
    ['verified', { reason: 'underpaid' }],
    ['verified', { reason: 'reverted' }],
    ['reverted', undefined],
    ['reverted', {}],
    ['reverted', { reason: 'confirmations' }],
    ['reverted', { reason: 'delivered' }],
  ] as const)('refuses %s without its matching evidence reason (%j)', (state, evidence) => {
    expect(() => decodeRecord(terminalBytes(state, evidence))).toThrowError(expect.objectContaining({ code: 'P13_RECORD_INVALID' }));
  });

  it.each([
    ['verified', 'delivered'],
    ['reverted', 'reverted'],
  ] as const)('preserves legacy %s records with matching reason and no transaction hash', (state, reason) => {
    const restored = decodeRecord(terminalBytes(state, { reason }));
    expect(restored.state).toBe(state);
    expect(restored.evidence).toEqual({ reason });
    expect(encodeRecord(restored)).toEqual(terminalBytes(state, { reason }));
  });

  it('refuses a malformed authenticated terminal import before any staged record is written', async () => {
    const h = await history();
    const malformed = await sealRaw(h.sealer, terminalBytes('verified'));
    const validSource = new ConfidentialRecordStore(createMemoryKv(), h.sealer, NS);
    await validSource.create({ ...record(), recordId: 'ab'.repeat(16) });
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, h.sealer, NS);
    const backup: BackupV1 = { schema: 'ghostpay.confidential-backup/v1', namespace: NS, records: [...(await validSource.exportBackup()).records, encodeBase64Url(malformed)] };
    await expect(store.importBackup(backup)).rejects.toMatchObject({ code: 'P13_RECORD_INVALID' });
    expect(kv.raw.size).toBe(0);
  });

  it('keeps malformed terminal ciphertext inspectable as corrupt and exportable without a paid summary', async () => {
    const h = await history();
    const malformed = await sealRaw(h.sealer, terminalBytes('verified', { reason: 'zero-delivery' }));
    const kv = createMemoryKv();
    kv.raw.set(KEY, malformed);
    const store = new ConfidentialRecordStore(kv, h.sealer, NS);
    expect(await store.list()).toEqual([{ status: 'corrupt', key: KEY }]);
    expect(await store.exportBackup()).toEqual({ schema: 'ghostpay.confidential-backup/v1', namespace: NS, records: [encodeBase64Url(malformed)] });
    expect(kv.raw.get(KEY)).toEqual(malformed);
  });
});
