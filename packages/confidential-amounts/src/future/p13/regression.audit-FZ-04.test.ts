/**
 * FZ-04 regression (audit 2026-12-09, found by `stress.audit-cap-race.test.ts` property `audit.concurrency.cap-race`): the record
 * cap is checked (`#ownKeys().length < maxRecords`) before the compare-and-set, so tabs that all count before any of them
 * writes each pass the check. With more than `2 * maxRecords` racing creates, the stored count exceeds the read
 * tolerance and `list`, `exportBackup(Pages)`, `importBackup` and `reconcileAfterReload` refuse with
 * `P13_RECORD_LIMIT` permanently (nothing deletes records), contradicting the store comment that reads tolerate twice
 * the cap "so inspection, export and reconciliation never lock out". Reachable only with a small configured
 * `maxRecords` or an implausible number of racing creates at the default 10,000.
 *
 * Deterministic: a barrier releases the three `keys()` calls together, before any write. Asserts the guarded behaviour
 * (reads use a fixed bound independent of the configured cap, so they stay available after racing tabs). Synthetic records, in-memory storage.
 */
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';

const NS = 'p13:fz04:eip155-31337';
const TABS = 3;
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

describe('FZ-04: reads stay available after racing creates overshoot a small configured cap', () => {
  it('after racing tabs, list and export still work', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const base = createMemoryKv();
    const waiting: (() => void)[] = [];
    const barrier: KvPort = {
      get: (k) => base.get(k),
      compareAndSet: (k, e, n) => base.compareAndSet(k, e, n),
      keys: (p) =>
        new Promise((resolve) => {
          waiting.push(() => void base.keys(p).then(resolve));
          if (waiting.length === TABS) for (const go of waiting.splice(0)) go();
        }),
    };
    const results = await Promise.allSettled(
      Array.from({ length: TABS }, (_, i) => new ConfidentialRecordStore(barrier, sealer, NS, { maxRecords: 1 }).create(record(i))),
    );
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(TABS); // every tab passed the cap check
    const reader = new ConfidentialRecordStore(base, sealer, NS, { maxRecords: 1 });
    let listed = 'ok';
    let exported = 'ok';
    await reader.list().catch((e: { code?: string }) => (listed = e.code ?? 'raw'));
    await reader.exportBackupPages().catch((e: { code?: string }) => (exported = e.code ?? 'raw'));
    expect({ listed, exported }).toEqual({ listed: 'ok', exported: 'ok' }); // was P13_RECORD_LIMIT for both
  });
});
