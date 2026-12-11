/**
 * FZ-03 regression (audit 2026-12-09, found by `stress.audit-concurrency.test.ts` property `audit.concurrency.single-store-burst`):
 * an ordinary in-flight read of the SAME store instance is reported as a storage rollback. `load` (and `update`'s initial
 * read) open the envelope after an awaited `get`; if another operation of the same store commits a newer revision in
 * between, `#observe` throws `P13_RECORD_ROLLBACK` ("record revision went backwards"), the code reserved for a storage
 * writer restoring an older envelope (P13-7). `list()` catches the same error and reports the healthy record as
 * `corrupt` (so `reconcileAfterReload` counts it as corrupt). No storage was rolled back in either case.
 *
 * Deterministic: a storage hook commits the newer revision between the `get` and the open. Each test asserts the
 * guarded behaviour: a read below the watermark re-reads the key once and returns the newer revision. Synthetic records, in-memory storage.
 */
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';

const NS = 'p13:fz03:eip155-31337';
const ID = '0b'.repeat(16);

function record(): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: ID,
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${'0b'.repeat(32)}`,
    planDigest: `sha256:${'0b'.repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(15_000_037n),
    sessionEpoch: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/** Storage whose next armed record `get` returns the bytes it read, but only after `between` ran. */
function staleRead(base: ReturnType<typeof createMemoryKv>, between: () => Promise<void>): KvPort & { arm(): void } {
  let armed = false;
  return {
    arm: () => void (armed = true),
    async get(k) {
      const v = await base.get(k);
      if (armed && k === `${NS}/${ID}`) {
        armed = false;
        await between();
      }
      return v;
    },
    keys: (p) => base.keys(p),
    compareAndSet: (k, e, n) => base.compareAndSet(k, e, n),
  };
}

async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? 'raw';
  }
}

describe('FZ-03: a same-store in-flight read re-reads the newer revision instead of reporting rollback or corrupt', () => {
  it('load racing an update of the same store is not a rollback', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const base = createMemoryKv();
    const kv = staleRead(base, async () => {
      await store.update(ID, 1, { state: 'reviewed', updatedAt: NOW });
    });
    const store = new ConfidentialRecordStore(kv, sealer, NS);
    await store.create(record());
    kv.arm();
    expect(await outcome(store.load(ID))).toBe('ok'); // was P13_RECORD_ROLLBACK
  });

  it('list racing an update of the same store reports the record ok, not corrupt', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const base = createMemoryKv();
    const kv = staleRead(base, async () => {
      await store.update(ID, 1, { state: 'reviewed', updatedAt: NOW });
    });
    const store = new ConfidentialRecordStore(kv, sealer, NS);
    await store.create(record());
    kv.arm();
    const list = await store.list();
    expect(list.map((e) => e.status)).toEqual(['ok']); // was ['corrupt']
  });
});
