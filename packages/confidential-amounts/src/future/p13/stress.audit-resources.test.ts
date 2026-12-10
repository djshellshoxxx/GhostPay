/**
 * Audit resource stress (2026-12-09): a store filled to the 10,000-record cap (create throughput per 1,000-record
 * bucket, cap refusal, list, paged export, restore into an empty device, reconcile, claims on a full store), oversized
 * stored values, a maximum-size backup page, and heap use before and after. Wall times and memory are recorded in the
 * audit ledger (`P13_AUDIT_LEDGER`); the bounds asserted here are generous sanity limits, not performance targets.
 * Synthetic records, in-memory storage, AES-GCM sealer; no network.
 */
import { describe, expect, it } from 'vitest';
import { encodeBase64Url } from '@ghostpay/invoice-schema';
import { P13Error } from './errors.js';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, MAX_BACKUP_RECORDS, MAX_STORE_RECORDS } from './store.js';
import { auditNote } from '../../audit-fuzz.testutil.js';

const NS = 'p13:audit-res:eip155-31337';
const idOf = (i: number): string => (i + 1).toString(16).padStart(32, '0');
const mb = (n: number): number => Math.round((n / 1024 / 1024) * 10) / 10;

function record(i: number): ConfidentialRecordV1 {
  const h = (i % 251).toString(16).padStart(2, '0');
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: idOf(i),
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${h.repeat(32)}`,
    planDigest: `sha256:${h.repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(1_000_000n + BigInt(i)),
    sessionEpoch: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof P13Error) return e.code;
    throw e;
  }
}

describe('audit resource stress: full 10,000-record store', () => {
  it('fills to the cap, refuses one more, lists, exports in pages, restores, reconciles and claims within bounds', async () => {
    const heap0 = process.memoryUsage().heapUsed;
    const sealer = createAesGcmSealer(await generateRecordKey());
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, sealer, NS);
    const buckets: number[] = [];
    const tAll = performance.now();
    let t = performance.now();
    for (let i = 0; i < MAX_STORE_RECORDS; i++) {
      await store.create(record(i));
      if ((i + 1) % 1000 === 0) {
        buckets.push(Math.round(performance.now() - t));
        t = performance.now();
      }
    }
    const createMs = Math.round(performance.now() - tAll);
    expect(await code(store.create(record(MAX_STORE_RECORDS)))).toBe('P13_RECORD_LIMIT');

    let t1 = performance.now();
    const list = await store.list();
    const listMs = Math.round(performance.now() - t1);
    expect(list).toHaveLength(MAX_STORE_RECORDS);
    expect(list.every((e) => e.status === 'ok')).toBe(true);

    t1 = performance.now();
    const pages = await store.exportBackupPages();
    const exportMs = Math.round(performance.now() - t1);
    expect(pages).toHaveLength(MAX_STORE_RECORDS / MAX_BACKUP_RECORDS);
    expect(await code(store.exportBackup())).toBe('P13_RECORD_LIMIT');

    const kv2 = createMemoryKv();
    const other = new ConfidentialRecordStore(kv2, sealer, NS);
    t1 = performance.now();
    let inserted = 0;
    for (const p of pages) inserted += (await other.importBackup(p)).inserted;
    const importMs = Math.round(performance.now() - t1);
    expect(inserted).toBe(MAX_STORE_RECORDS);
    // A second restore of the same pages inserts nothing and is allowed on a full store.
    const again = await other.importBackup(pages[0]);
    expect(again).toEqual({ inserted: 0, replacedOlder: 0, keptNewerOrEqual: MAX_BACKUP_RECORDS, conflicts: 0 });

    t1 = performance.now();
    const rep = await store.reconcileAfterReload(2, NOW + 1);
    const reconcileMs = Math.round(performance.now() - t1);
    expect(rep.total).toBe(MAX_STORE_RECORDS);
    expect(rep.stalePlans).toBe(MAX_STORE_RECORDS);

    // Claims on a full store: 200 records walked to a verdict, each with its own hash.
    t1 = performance.now();
    for (let i = 0; i < 200; i++) {
      const id = idOf(i);
      await store.update(id, 1, { state: 'reviewed', updatedAt: NOW + 2 });
      await store.update(id, 2, { state: 'authorized', updatedAt: NOW + 2 });
      const tx = `0x${(i + 1).toString(16).padStart(64, '0')}`;
      await store.update(id, 3, { state: 'submitted', updatedAt: NOW + 2, evidence: { txHash: tx } });
      await store.update(id, 4, { state: 'verified', updatedAt: NOW + 2, evidence: { txHash: tx, reason: 'delivered' } });
    }
    const claimMs = Math.round(performance.now() - t1);
    const claimKeys = [...kv.raw.keys()].filter((k) => k.includes('/tx-')).length;
    expect(claimKeys).toBe(200);
    expect((await store.list()).length).toBe(MAX_STORE_RECORDS);

    const heap1 = process.memoryUsage().heapUsed;
    const rawBytes = [...kv.raw.values()].reduce((a, v) => a + v.length, 0);
    const firstBucket = buckets[0] ?? 1;
    const lastBucket = buckets[buckets.length - 1] ?? 1;
    auditNote('audit.resources.store-10k', {
      createMs,
      createBucketsMs: buckets,
      lastToFirstBucketRatio: Math.round((lastBucket / Math.max(1, firstBucket)) * 100) / 100,
      listMs,
      exportMs,
      importMs,
      reconcileMs,
      claim200Ms: claimMs,
      storedMiB: mb(rawBytes),
      heapBeforeMiB: mb(heap0),
      heapAfterMiB: mb(heap1),
    });
    // Sanity bounds only (generous; a pathological blow-up would exceed them by far).
    expect(createMs).toBeLessThan(300_000);
    expect(listMs + exportMs + importMs + reconcileMs).toBeLessThan(300_000);
  }, 900_000);

  it('oversized and hostile stored values are reported corrupt quickly and never block listing or export', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, sealer, NS);
    await store.create(record(0));
    kv.raw.set(`${NS}/${idOf(1)}`, new Uint8Array(16 * 1024 * 1024)); // 16 MiB value under a record key
    kv.raw.set(`${NS}/${idOf(2)}`, new Uint8Array(0));
    kv.raw.set(`${NS}/${idOf(3)}`, Uint8Array.from([0x47, 0x50, 0x43, 0x31, 1, ...new Uint8Array(200)]));
    const t0 = performance.now();
    const list = await store.list();
    const ms = performance.now() - t0;
    expect(list.filter((e) => e.status === 'corrupt')).toHaveLength(3);
    expect(list.filter((e) => e.status === 'ok')).toHaveLength(1);
    expect(await code(store.load(idOf(1)))).toBe('P13_RECORD_LIMIT');
    // Export keeps corrupt ciphertext (it is exported as-is, never deleted).
    const t1 = performance.now();
    const b = await store.exportBackup();
    const exportMs = performance.now() - t1;
    expect(b.records).toHaveLength(4);
    // Re-import of that backup refuses the whole backup (the 16 MiB entry exceeds the entry bound) and writes nothing.
    const before = [...kv.raw.keys()].length;
    expect(await code(store.importBackup(b))).not.toBe('ok');
    expect([...kv.raw.keys()].length).toBe(before);
    auditNote('audit.resources.hostile-values', { listMs: Math.round(ms), exportMs: Math.round(exportMs) });
    expect(ms).toBeLessThan(10_000);
  }, 120_000);

  it('a maximum backup page (1,000 entries) and a page of maximum-length base64url entries are bounded', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, sealer, NS);
    for (let i = 0; i < MAX_BACKUP_RECORDS; i++) await store.create(record(i));
    const page = await store.exportBackup();
    const fresh = new ConfidentialRecordStore(createMemoryKv(), sealer, NS);
    let t0 = performance.now();
    expect((await fresh.importBackup(page)).inserted).toBe(MAX_BACKUP_RECORDS);
    const importMs = performance.now() - t0;
    // 1,000 entries of the longest accepted base64url length (87,456 chars, ~85 MiB of text): refused, nothing written.
    const longest = 'A'.repeat(87_456);
    const hostile = { schema: page.schema, namespace: page.namespace, records: Array.from({ length: MAX_BACKUP_RECORDS }, () => longest) };
    const kv3 = createMemoryKv();
    const s3 = new ConfidentialRecordStore(kv3, sealer, NS);
    const heap0 = process.memoryUsage().heapUsed;
    t0 = performance.now();
    expect(await code(s3.importBackup(hostile))).not.toBe('ok');
    const hostileMs = performance.now() - t0;
    const heap1 = process.memoryUsage().heapUsed;
    expect(kv3.raw.size).toBe(0);
    auditNote('audit.resources.backup-page', { importMs: Math.round(importMs), hostileMs: Math.round(hostileMs), hostileHeapDeltaMiB: mb(heap1 - heap0), b64: encodeBase64Url(new Uint8Array(3)).length });
    expect(hostileMs).toBeLessThan(10_000);
  }, 300_000);
});
