/**
 * Real WebCrypto AES-GCM and the real P13 store, using synthetic records and seeded scheduling.
 * 4 seeds x 24 records x 5 backup generations exercise import order and observed revision floors.
 * Rollback assertions apply to a store instance that observed newer state, not an unseen old backup
 * opened in a fresh session. These tests do not qualify key backup UX or on-chain settlement.
 */
import { decodeBase64Url, encodeBase64Url } from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW, seededBytes } from './fixtures.testutil.js';
import { amountsFromGross, encodeRecord, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type BackupV1 } from './store.js';

const SEEDS = [0x52431301, 0x52431302, 0x52431303, 0x52431304];
const NS = 'p13:profile-a:eip155-31337';

function record(index: number): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1', recordId: index.toString(16).padStart(32, '0'),
    revision: 1, state: 'prepared', protocolId: 'ctm-cleartext', asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET), invoiceDigest: `keccak256:${'ab'.repeat(32)}`,
    planDigest: `sha256:${index.toString(16).padStart(64, '0')}`, feePolicy: 'seller_pays',
    amounts: amountsFromGross(1_000_000n + BigInt(index)), sessionEpoch: 1, createdAt: NOW, updatedAt: NOW,
  };
}

function shuffled<T>(items: readonly T[], rng: (n: number) => Uint8Array): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const bytes = rng(4);
    const selected = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0) % (index + 1);
    [result[index], result[selected]] = [result[selected]!, result[index]!];
  }
  return result;
}

describe('P13 multi-record encrypted recovery composition', () => {
  it.each(SEEDS)('preserves state under shuffled backups, reload and observed rollback, seed %i', async seed => {
    const rng = seededBytes(seed);
    const sealer = createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(seed ^ 0x1300) });
    const sourceKv = createMemoryKv();
    const source = new ConfidentialRecordStore(sourceKv, sealer, NS);
    const current = Array.from({ length: 24 }, (_, i) => record(i + 1));
    for (const row of current) await source.create(row);
    const originalBytes = new Map([...sourceKv.raw].map(([key, bytes]) => [key, Uint8Array.from(bytes)]));
    const generations: { backup: BackupV1; records: readonly ConfidentialRecordV1[] }[] = [
      { backup: await source.exportBackup(), records: [...current] },
    ];
    for (let stage = 1; stage <= 4; stage++) {
      for (let index = 0; index < current.length; index++) {
        const destination = index % 6; // Four each: prepared, reviewed, authorized, submitted, verified, reverted.
        if (destination < stage) continue;
        const previous = current[index]!;
        const state = stage === 1 ? 'reviewed' : stage === 2 ? 'authorized' : stage === 3 ? 'submitted'
          : destination === 4 ? 'verified' : 'reverted';
        const txHash = `0x${(index + 1).toString(16).padStart(64, '0')}`;
        current[index] = await source.update(previous.recordId, previous.revision, {
          state, updatedAt: NOW + stage,
          ...(stage < 3 ? {} : { evidence: { txHash, ...(stage === 4 ? { reason: destination === 4 ? 'delivered' as const : 'reverted' as const } : {}) } }),
        });
      }
      generations.push({ backup: await source.exportBackup(), records: [...current] });
    }
    const targetKv = createMemoryKv();
    const target = new ConfidentialRecordStore(targetKv, sealer, NS);
    const model = new Map<string, ConfidentialRecordV1>();
    for (const generation of shuffled(generations, rng)) {
      const expected = { inserted: 0, replacedOlder: 0, keptNewerOrEqual: 0, conflicts: 0 };
      for (const incoming of generation.records) {
        const previous = model.get(incoming.recordId);
        if (previous === undefined) expected.inserted++;
        else if (previous.revision < incoming.revision) expected.replacedOlder++;
        else expected.keptNewerOrEqual++;
        if (previous === undefined || previous.revision < incoming.revision) model.set(incoming.recordId, incoming);
      }
      expect(await target.importBackup({ ...generation.backup, records: shuffled(generation.backup.records, rng) })).toEqual(expected);
      for (const row of model.values()) expect(encodeRecord((await target.load(row.recordId))!)).toEqual(encodeRecord(row));
    }
    expect([...model.values()].map(row => row.revision)).toEqual(current.map(row => row.revision));

    // A new instance starts with no historical watermark. Reconciliation first observes the restored
    // state, invalidates only old reviews, and preserves uncertain/terminal transaction identities.
    const reloaded = new ConfidentialRecordStore(targetKv, sealer, NS);
    expect(await reloaded.reconcileAfterReload(2, NOW + 100)).toEqual({
      total: 24, invalidatedReviews: 4, stalePlans: 8, needsReconciliation: 8, corrupt: 0,
    });
    for (const row of current) {
      const restored = (await reloaded.load(row.recordId))!;
      expect(restored.sessionEpoch).toBe(1);
      expect(restored.amounts.gross.reveal(value => value)).toBe(row.amounts.gross.reveal(value => value));
      expect(restored.evidence?.txHash).toBe(row.evidence?.txHash);
      if (row.state === 'reviewed') expect(restored).toMatchObject({ state: 'prepared', revision: row.revision + 1 });
      else if (row.state === 'submitted') expect(restored).toMatchObject({ state: 'unknown', revision: row.revision + 1, evidence: { reason: 'reloaded' } });
      else expect(encodeRecord(restored)).toEqual(encodeRecord(row));
    }
    expect(await reloaded.importBackup(generations[4]!.backup)).toEqual({ inserted: 0, replacedOlder: 0, keptNewerOrEqual: 24, conflicts: 0 });
    const latestBytes = new Map([...targetKv.raw].map(([key, bytes]) => [key, Uint8Array.from(bytes)]));
    const rollbackRows = shuffled(current.filter(row => row.revision > 1), rng);
    for (const row of rollbackRows) {
      const key = `${NS}/${row.recordId}`;
      targetKv.raw.set(key, Uint8Array.from(originalBytes.get(key)!));
      await expect(reloaded.load(row.recordId)).rejects.toMatchObject({ code: 'P13_RECORD_ROLLBACK' });
    }
    expect((await reloaded.list()).filter(entry => entry.status === 'corrupt')).toHaveLength(20);
    expect((await reloaded.exportBackup()).records).toHaveLength(24); // Preserve inspectable ciphertext.
    expect(await reloaded.importBackup(generations[4]!.backup)).toEqual({ inserted: 0, replacedOlder: 0, keptNewerOrEqual: 4, conflicts: 20 });
    for (const row of rollbackRows) {
      const key = `${NS}/${row.recordId}`;
      expect(targetKv.raw.get(key)).toEqual(originalBytes.get(key));
      targetKv.raw.set(key, latestBytes.get(key)!);
      expect((await reloaded.load(row.recordId))!.revision).toBeGreaterThan(1);
    }
    expect((await reloaded.list()).every(entry => entry.status === 'ok')).toBe(true);
  }, 30_000);

  it.each(SEEDS)('stages the entire shuffled batch before rejecting foreign or corrupted envelopes, seed %i', async seed => {
    const rng = seededBytes(seed);
    const sealer = createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(seed ^ 0x2300) });
    const source = new ConfidentialRecordStore(createMemoryKv(), sealer, NS);
    for (let index = 1; index <= 24; index++) await source.create(record(index));
    const valid = await source.exportBackup();
    const invalid: string[] = [];
    for (const namespace of ['p13:profile-b:eip155-31337', 'p13:profile-a:eip155-11155111', 'p13:profile-b:eip155-11155111']) {
      const foreign = new ConfidentialRecordStore(createMemoryKv(), sealer, namespace);
      await foreign.create(record(100 + invalid.length));
      invalid.push((await foreign.exportBackup()).records[0]!);
    }
    const wrongKey = createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(seed ^ 0x3300) });
    const foreignKey = new ConfidentialRecordStore(createMemoryKv(), wrongKey, NS);
    await foreignKey.create(record(103));
    invalid.push((await foreignKey.exportBackup()).records[0]!);
    for (const location of ['header', 'nonce', 'ciphertext', 'tag']) {
      const changed = Uint8Array.from(decodeBase64Url(valid.records[0]!));
      const at = location === 'header' ? 21 : location === 'nonce' ? 25 : location === 'ciphertext' ? 40 : changed.length - 1;
      changed[at] = changed[at]! ^ 1;
      invalid.push(encodeBase64Url(changed));
    }
    const targetKv = createMemoryKv();
    const target = new ConfidentialRecordStore(targetKv, sealer, NS);
    await target.create(record(1000));
    const before = new Map([...targetKv.raw].map(([key, value]) => [key, Uint8Array.from(value)]));
    for (const envelope of shuffled(invalid, rng)) {
      const candidate = { ...valid, records: shuffled([...valid.records, envelope], rng) };
      await expect(target.importBackup(candidate)).rejects.toMatchObject({ code: 'P13_RECORD_AUTH', message: 'record could not be opened' });
      expect(targetKv.raw).toEqual(before);
      expect(await target.load(record(1000).recordId)).toMatchObject({ state: 'prepared', revision: 1 });
    }
    expect(invalid).toHaveLength(8);
    expect(await target.importBackup({ ...valid, records: shuffled(valid.records, rng) }))
      .toEqual({ inserted: 24, replacedOlder: 0, keptNewerOrEqual: 0, conflicts: 0 });
    expect((await target.list()).filter(entry => entry.status === 'ok')).toHaveLength(25);
  }, 30_000);
});
