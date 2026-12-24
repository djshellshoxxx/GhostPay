/**
 * FZ-02 regression (audit 2026-12-09, found by `stress.audit-concurrency.test.ts` properties `audit.concurrency.claims-race` and
 * `audit.concurrency.single-store-burst`): a write that COMMITTED is reported as failed with `P13_RECORD_ROLLBACK`.
 *
 * `create` and `update` call `#observe(next, env)` after their compare-and-set succeeded. When another operation of the
 * SAME store instance reads and advances the record while the first operation's compare-and-set is resolving (storage
 * calls are async: IndexedDB, or any awaiting port), the watermark is already higher and `#observe` throws
 * "record revision went backwards". The record was written, but the caller gets a non-retryable rollback error,
 * contradicting "a failed operation changes no storage" (DEVIATIONS P13-45 names claims as the only exception). `#remember`
 * already says "A newer concurrent write may already have been observed after our CAS committed. Never lower that
 * watermark", but `#observe` throws before that case is reached.
 *
 * Deterministic: a storage hook runs the second operation at a fixed point; no timing. Each test asserts the guarded
 * behaviour: after its compare-and-set commits, a write only raises the watermark and resolves. Synthetic records, in-memory storage.
 */
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';

const NS = 'p13:fz02:eip155-31337';
const ID = '0a'.repeat(16);

function record(): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: ID,
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${'0a'.repeat(32)}`,
    planDigest: `sha256:${'0a'.repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(15_000_037n),
    sessionEpoch: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/** Storage whose record compare-and-set runs `after` once, after applying and before acknowledging. */
function hooked(base: ReturnType<typeof createMemoryKv>, after: () => Promise<void>): KvPort {
  let fired = false;
  return {
    get: (k) => base.get(k),
    keys: (p) => base.keys(p),
    async compareAndSet(k, e, n) {
      const ok = await base.compareAndSet(k, e, n);
      if (ok && !fired && k === `${NS}/${ID}`) {
        fired = true;
        await after();
      }
      return ok;
    },
  };
}

describe('FZ-02: a committed write resolves even when the same store observed a newer revision meanwhile', () => {
  it('update: the committed transition resolves even if the same store advanced the record meanwhile', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const base = createMemoryKv();
    await new ConfidentialRecordStore(base, sealer, NS).create(record());
    let armed = false;
    const store: ConfidentialRecordStore = new ConfidentialRecordStore(
      hooked(base, async () => {
        if (!armed) return;
        armed = false;
        // A second operation of the same tab (e.g. an authorize click) sees revision 2 and commits revision 3.
        await store.update(ID, 2, { state: 'authorized', updatedAt: NOW });
      }),
      sealer,
      NS,
    );
    armed = true;
    let outcome = 'ok';
    try {
      await store.update(ID, 1, { state: 'reviewed', updatedAt: NOW });
    } catch (e) {
      outcome = (e as { code?: string }).code ?? 'raw';
    }
    const stored = await new ConfidentialRecordStore(base, sealer, NS).load(ID);
    expect(stored?.revision).toBe(3); // both writes committed
    expect(outcome).toBe('ok'); // was P13_RECORD_ROLLBACK although revision 2 was written
  });

  it('create: the created record resolves even if the same store advanced it meanwhile', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const base = createMemoryKv();
    const store: ConfidentialRecordStore = new ConfidentialRecordStore(
      hooked(base, async () => {
        await store.update(ID, 1, { state: 'reviewed', updatedAt: NOW });
      }),
      sealer,
      NS,
    );
    let outcome = 'ok';
    try {
      await store.create(record());
    } catch (e) {
      outcome = (e as { code?: string }).code ?? 'raw';
    }
    expect((await new ConfidentialRecordStore(base, sealer, NS).load(ID))?.revision).toBe(2);
    expect(outcome).toBe('ok'); // was P13_RECORD_ROLLBACK although the record was created
  });
});
