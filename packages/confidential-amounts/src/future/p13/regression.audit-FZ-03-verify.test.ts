/** FZ-03 regression, unhooked: no storage hook; plain concurrent calls on one store over the in-memory KV. */
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';

/** In-memory KV with random per-operation latency, as an IndexedDB-like backend would have. No targeted hook. */
function jitterKv(): KvPort {
  const b = createMemoryKv();
  const d = <T>(f: () => Promise<T>) => new Promise<T>((res, rej) => setTimeout(() => void f().then(res, rej), (globalThis.crypto.getRandomValues(new Uint8Array(1))[0] ?? 0) % 3));
  return { get: (k) => d(() => b.get(k)), keys: (p) => d(() => b.keys(p)), compareAndSet: (k, e, n) => d(() => b.compareAndSet(k, e, n)) };
}

const NS = 'p13:fz03v:eip155-31337';
const ID = '0c'.repeat(16);
const rec = (): ConfidentialRecordV1 => ({
  schema: 'ghostpay.confidential-record/v1', recordId: ID, revision: 1, state: 'prepared', protocolId: 'ctm-cleartext',
  asset: CTM_ASSET, assetDigest: assetDigest(CTM_ASSET), invoiceDigest: `keccak256:${'0c'.repeat(32)}`,
  planDigest: `sha256:${'0c'.repeat(32)}`, feePolicy: 'seller_pays', amounts: amountsFromGross(15_000_037n),
  sessionEpoch: 1, createdAt: NOW, updatedAt: NOW,
});
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'raw');

describe('FZ-03: concurrent list, load and update on one store never report rollback or corrupt', () => {
  it('concurrent list + update on one store', async () => {
    const results: string[] = [];
    for (let i = 0; i < 60; i++) {
      const store = new ConfidentialRecordStore(jitterKv(), createAesGcmSealer(await generateRecordKey()), NS);
      await store.create(rec());
      const u = code(store.update(ID, 1, { state: 'reviewed', updatedAt: NOW }));
      
      const [l, ld] = await Promise.all([store.list(), code(store.load(ID))]);
      results.push(`${i}:${l.map((e) => e.status).join()}|${await u}|${ld}`);
    }
    expect(results.every((r) => !r.includes('corrupt') && !r.includes('ROLLBACK'))).toBe(true);
  });
});
