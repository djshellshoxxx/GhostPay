/** FZ-03 regression, unhooked: no storage hook; plain concurrent calls on one store over the in-memory KV. */
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';

/**
 * In-memory KV with per-operation latency of 0-2 ms, as an IndexedDB-like backend would have. No targeted hook. The
 * latency comes from a seeded xorshift32 sequence (not a security use), so each iteration's schedule is reproducible.
 */
function jitterKv(seed: number): KvPort {
  const b = createMemoryKv();
  let x = seed >>> 0 || 1;
  const next = (): number => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
  const d = <T>(f: () => Promise<T>) => new Promise<T>((res, rej) => setTimeout(() => void f().then(res, rej), next() % 3));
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
      const store = new ConfidentialRecordStore(jitterKv(0x9e3779b9 + i), createAesGcmSealer(await generateRecordKey()), NS);
      await store.create(rec());
      const u = code(store.update(ID, 1, { state: 'reviewed', updatedAt: NOW }));
      
      const [l, ld] = await Promise.all([store.list(), code(store.load(ID))]);
      results.push(`${i}:${l.map((e) => e.status).join()}|${await u}|${ld}`);
    }
    expect(results.every((r) => !r.includes('corrupt') && !r.includes('ROLLBACK'))).toBe(true);
  });
});
