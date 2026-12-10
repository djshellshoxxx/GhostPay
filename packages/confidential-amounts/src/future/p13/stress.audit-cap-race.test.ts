/**
 * Audit concurrency stress (2026-12-09): concurrent creates of distinct ids from many tabs against a configured record
 * cap. The configured cap limits writes on a best-effort basis; reads are bounded only by MAX_READ_RECORDS
 * (store.ts `#ownKeys`), so inspection, export and reconciliation never lock out. This property
 * measures how far racing tabs overshoot the cap and whether list/export stay available.
 * Synthetic records, in-memory storage, AES-GCM sealer; no network.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { P13Error } from './errors.js';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';
import { auditAssertAsync, auditNote, auditRuns, auditTimeout } from '../../audit-fuzz.testutil.js';

const NS = 'p13:audit-cap:eip155-31337';
const idOf = (i: number): string => (i + 1).toString(16).padStart(32, '0');
function record(i: number): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: idOf(i),
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${'ab'.repeat(32)}`,
    planDigest: `sha256:${'cd'.repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(1_000_000n),
    sessionEpoch: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}
function yielding(base: KvPort, seed: number): KvPort {
  let x = seed >>> 0 || 1;
  const rnd = (): number => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 2 ** 32;
  };
  const y = async (): Promise<void> => {
    for (let i = Math.floor(rnd() * 3); i > 0; i--) await new Promise<void>((r) => setImmediate(r));
  };
  return {
    get: async (k) => (await y(), base.get(k)),
    compareAndSet: async (k, e, n) => (await y(), base.compareAndSet(k, e, n)),
    keys: async (p) => (await y(), base.keys(p)),
  };
}

let sealer: RecordSealer;
beforeAll(async () => {
  sealer = createAesGcmSealer(await generateRecordKey());
});

const RUNS = auditRuns(60, 'heavy');

describe('audit concurrency stress: record cap under racing tabs', () => {
  // FZ-04 regression (2026-12-09 audit): before the fix this failed at the fixed seed (cap 1, 3 tabs, 3 stored -> list
  // refused with P13_RECORD_LIMIT). Reads are now bounded by MAX_READ_RECORDS, independent of the configured cap.
  // Deterministic regression: `regression.audit-FZ-04.test.ts`.
  it('racing creates may overshoot the configured cap but never lock out reads', async () => {
    let maxOvershoot = 0;
    let lockouts = 0;
    await auditAssertAsync(
      'audit.concurrency.cap-race',
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 2, max: 12 }), fc.integer(), async (cap, tabs, seed) => {
        const kv = createMemoryKv();
        await Promise.all(
          Array.from({ length: tabs }, async (_, i) => {
            try {
              await new ConfidentialRecordStore(yielding(kv, seed + i), sealer, NS, { maxRecords: cap }).create(record(i));
            } catch (e) {
              if (!(e instanceof P13Error)) throw e;
              expect(e.code).toBe('P13_RECORD_LIMIT');
            }
          }),
        );
        const stored = kv.raw.size;
        maxOvershoot = Math.max(maxOvershoot, stored - cap);
        let listed = 'ok';
        try {
          await new ConfidentialRecordStore(kv, sealer, NS, { maxRecords: cap }).list();
        } catch (e) {
          if (!(e instanceof P13Error)) throw e;
          listed = e.code;
          lockouts++;
        }
        // Reads are bounded by MAX_READ_RECORDS, not the configured cap, so racing tabs never lock out inspection.
        expect(listed, `cap ${cap}, ${tabs} tabs, ${stored} stored`).toBe('ok');
      }),
      RUNS,
    );
    auditNote('audit.concurrency.cap-race', { maxOvershoot, lockouts });
  }, auditTimeout(RUNS, 20));
});
