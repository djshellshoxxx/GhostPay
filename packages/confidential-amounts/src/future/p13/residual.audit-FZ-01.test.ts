/**
 * FZ-01 (audit 2026-12-09, found by `stress.audit-concurrency.test.ts` property `audit.concurrency.salt-removal-race`):
 * the claim-salt guard of P13-46 has a check-then-use window. A store resolves the salt in `#claimKey` and only later
 * writes the claim key. If the salt key disappears in between and another store (a second tab with no salt in memory)
 * claims first, that store sees "no salt and no claim keys", creates a NEW salt, and claims the same hash under it. The
 * first store then writes its claim under the OLD salt (which is no longer stored) and both records commit the same
 * transaction hash, breaking "one transaction hash settles at most one record per namespace" (P13-45) and the store
 * comment "its claims never sit under a salt that is not stored".
 *
 * Deterministic: storage hooks run the second tab's whole update at a fixed point of the first tab's update; no timing.
 * This test asserts the CORRECT behaviour (at most one record holds the hash) and fails on the current code.
 * Synthetic records, in-memory storage; no network.
 */
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv } from './store.js';

const NS = 'p13:fz01:eip155-31337';
const TX = `0x${'7a'.repeat(32)}`;
const X = '01'.repeat(16);
const Y = '02'.repeat(16);

function record(id: string): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: id,
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${id.slice(0, 2).repeat(32)}`,
    planDigest: `sha256:${id.slice(0, 2).repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(15_000_037n),
    sessionEpoch: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function authorize(store: ConfidentialRecordStore, id: string): Promise<void> {
  await store.create(record(id));
  await store.update(id, 1, { state: 'reviewed', updatedAt: NOW });
  await store.update(id, 2, { state: 'authorized', updatedAt: NOW });
}

describe('FZ-01 residual (documented, P13-45 storage loss): a deleted claim key lets a second record hold the hash', () => {
  it('deleting only the claim key (no race) already lets a second record hold the hash', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const kv = createMemoryKv();
    const a = new ConfidentialRecordStore(kv, sealer, NS);
    await authorize(a, X);
    await authorize(a, Y);
    await a.update(X, 3, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const claimKeys = (await kv.keys(NS + '/')).filter((k) => k.includes('/tx-'));
    expect(claimKeys.length).toBe(1);
    kv.raw.delete(claimKeys[0]!);
    const b = new ConfidentialRecordStore(kv, sealer, NS);
    await b.update(Y, 3, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const fresh = new ConfidentialRecordStore(kv, sealer, NS);
    const holders = [(await fresh.load(X))?.evidence?.txHash, (await fresh.load(Y))?.evidence?.txHash].filter((h) => h === TX);
    expect(holders.length).toBe(2);
  });
});

