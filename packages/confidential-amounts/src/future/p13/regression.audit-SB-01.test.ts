/**
 * SB-01 regression (audit): a record that can never have had an on-chain effect (prepared, reviewed, cancelled) can record
 * and claim a transaction hash, and that claim is never released, so the record that really paid with that hash can
 * never record it or reach a verdict. Expected: only a record that may have had an effect can claim a hash (the claim
 * must not be squatted by unsent or cancelled local work). Synthetic records; no network.
 */
import { describe, expect, it } from 'vitest';
import { toResultAsync } from './errors.js';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, encodeRecord, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv } from './store.js';

const NS = 'p13:sb01:eip155-31337';
const TX = `0x${'5a'.repeat(32)}`;
const ID_A = 'aa'.repeat(16);
const ID_B = 'bb'.repeat(16);

const codeOf = async (fn: () => Promise<unknown>): Promise<string> => {
  const r = await toResultAsync(fn);
  return r.ok ? 'ok' : r.code;
};

function record(recordId: string): ConfidentialRecordV1 {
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
  };
}

async function submitB(store: ConfidentialRecordStore): Promise<string> {
  await store.create(record(ID_B));
  await store.update(ID_B, 1, { state: 'reviewed', updatedAt: NOW });
  await store.update(ID_B, 2, { state: 'authorized', updatedAt: NOW });
  return codeOf(() => store.update(ID_B, 3, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }));
}

/** Seals `r` as the store does (header GPC1|v1|id|revision, AAD = header + namespace): a legacy envelope. */
async function legacyEnvelope(sealer: RecordSealer, r: ConfidentialRecordV1): Promise<string> {
  const h = new Uint8Array(25);
  h.set([0x47, 0x50, 0x43, 0x31, 1], 0);
  h.set(Buffer.from(r.recordId, 'hex'), 5);
  new DataView(h.buffer).setUint32(21, r.revision, false);
  const ns = new TextEncoder().encode(NS);
  const aad = new Uint8Array([...h, ns.length, ...ns]);
  return Buffer.from([...h, ...(await sealer.seal(aad, encodeRecord(r)))]).toString('base64url');
}

describe('SB-01: only a record that may have had an effect records or claims a transaction hash', () => {
  it('update refuses a transaction hash on prepared, reviewed or cancelled with P13_TRANSITION', async () => {
    const store = new ConfidentialRecordStore(createMemoryKv(), createAesGcmSealer(await generateRecordKey()), NS);
    await store.create(record(ID_A));
    expect(await codeOf(() => store.update(ID_A, 1, { state: 'cancelled', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_TRANSITION');
    expect((await store.load(ID_A))?.revision).toBe(1);
  });

  it('import counts a legacy cancelled record carrying a hash as a conflict and does not claim the hash', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const legacy: ConfidentialRecordV1 = { ...record(ID_A), revision: 2, state: 'cancelled', evidence: { txHash: TX } };
    const kv = createMemoryKv();
    const restored = new ConfidentialRecordStore(kv, sealer, NS);
    const report = await restored.importBackup({
      schema: 'ghostpay.confidential-backup/v1',
      namespace: NS,
      records: [await legacyEnvelope(sealer, legacy)],
    });
    expect(report).toEqual({ inserted: 0, replacedOlder: 0, keptNewerOrEqual: 0, conflicts: 1 });
    expect([...kv.raw.keys()].some((k) => k.includes('/tx-'))).toBe(false);
    expect(await submitB(restored)).toBe('ok');
  });

  for (const target of ['cancelled', 'reviewed'] as const) {
    it(`prepared -> ${target} with a txHash does not block the paying record`, async () => {
      const store = new ConfidentialRecordStore(createMemoryKv(), createAesGcmSealer(await generateRecordKey()), NS);
      await store.create(record(ID_A));
      // Refused (P13_TRANSITION) before any claim; it used to succeed and claim TX for A forever.
      await codeOf(() => store.update(ID_A, 1, { state: target, updatedAt: NOW, evidence: { txHash: TX } }));
      expect(await submitB(store)).toBe('ok');
    });
  }

  it('a restored backup with a cancelled record carrying a txHash does not block the paying record', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const source = new ConfidentialRecordStore(createMemoryKv(), sealer, NS);
    await source.create(record(ID_A));
    await codeOf(() => source.update(ID_A, 1, { state: 'cancelled', updatedAt: NOW, evidence: { txHash: TX } }));
    const backup = await source.exportBackup();
    const restored = new ConfidentialRecordStore(createMemoryKv(), sealer, NS);
    await restored.importBackup(JSON.parse(JSON.stringify(backup)));
    expect(await submitB(restored)).toBe('ok');
  });
});
