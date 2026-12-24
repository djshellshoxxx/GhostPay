/** FZ-02 regression, unhooked: two independent calls on one store, storage acks the CAS after a delay. */
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';

const NS = 'p13:fz02v:eip155-31337';
const ID = '0b'.repeat(16);
const rec = (): ConfidentialRecordV1 => ({
  schema: 'ghostpay.confidential-record/v1', recordId: ID, revision: 1, state: 'prepared', protocolId: 'ctm-cleartext',
  asset: CTM_ASSET, assetDigest: assetDigest(CTM_ASSET), invoiceDigest: `keccak256:${'0b'.repeat(32)}`,
  planDigest: `sha256:${'0b'.repeat(32)}`, feePolicy: 'seller_pays', amounts: amountsFromGross(15_000_037n),
  sessionEpoch: 1, createdAt: NOW, updatedAt: NOW,
});

describe('FZ-02: a committed write with a slow acknowledgement resolves alongside a newer same-store write', () => {
it('update: slow CAS ack + concurrent load/update on same store', async () => {
  const sealer = createAesGcmSealer(await generateRecordKey());
  const base = createMemoryKv();
  await new ConfidentialRecordStore(base, sealer, NS).create(rec());
  let slow = true;
  let applied!: () => void;
  const appliedP = new Promise<void>((r) => (applied = r));
  let release!: () => void;
  const ackGate = new Promise<void>((r) => (release = r));
  const kv: KvPort = {
    get: (k) => base.get(k), keys: (p) => base.keys(p),
    async compareAndSet(k, e, n) {
      const ok = await base.compareAndSet(k, e, n);
      // Commit applied, acknowledgement held until the second operation has finished (IDB oncomplete latency).
      if (slow) { slow = false; applied(); await ackGate; }
      return ok;
    },
  };
  const codeOf = (e: unknown): string => (e as { code?: string }).code ?? 'raw';
  const store = new ConfidentialRecordStore(kv, sealer, NS);
  const a = store.update(ID, 1, { state: 'reviewed', updatedAt: NOW }).then(() => 'ok', codeOf);
  await appliedP;
  const cur = await store.load(ID);
  const b = await store.update(ID, cur!.revision, { state: 'authorized', updatedAt: NOW }).then(() => 'ok', codeOf);
  release();
  expect(b).toBe('ok');
  expect((await new ConfidentialRecordStore(base, sealer, NS).load(ID))?.revision).toBe(3);
  expect(await a).toBe('ok');
});
});
