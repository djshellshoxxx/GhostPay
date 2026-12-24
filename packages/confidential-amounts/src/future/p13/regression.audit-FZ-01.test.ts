/**
 * FZ-01 regression (audit 2026-12-09, found by `stress.audit-concurrency.test.ts` property `audit.concurrency.salt-removal-race`):
 * the claim-salt guard of P13-46 has a check-then-use window. A store resolves the salt in `#claimKey` and only later
 * writes the claim key. If the salt key disappears in between and another store (a second tab with no salt in memory)
 * claims first, that store sees "no salt and no claim keys", creates a NEW salt, and claims the same hash under it. The
 * first store then writes its claim under the OLD salt (which is no longer stored) and both records commit the same
 * transaction hash, breaking "one transaction hash settles at most one record per namespace" (P13-45) and the store
 * comment "its claims never sit under a salt that is not stored".
 *
 * Deterministic: storage hooks run the second tab's whole update at a fixed point of the first tab's update; no timing.
 * Asserts the guarded behaviour: after claiming, the store re-reads the salt and refuses (`P13_RECORD_CONFLICT`) when it
 * is no longer the salt it claimed under, so at most one record holds the hash.
 * Synthetic records, in-memory storage; no network.
 */
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';

const NS = 'p13:fz01:eip155-31337';
const SALT_KEY = `${NS}/claim-salt`;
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

describe('FZ-01: a claim made under a salt that was replaced meanwhile is refused before the record is written', () => {
  it('a second tab must not settle the same hash under a fresh salt while the first tab claims under the removed one', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const kv = createMemoryKv();
    const setup = new ConfidentialRecordStore(kv, sealer, NS);
    await authorize(setup, X);
    await authorize(setup, Y);

    const tabB = new ConfidentialRecordStore(kv, sealer, NS);
    let fired = false;
    // Tab A's storage: right after A has created and stored the salt (fresh namespace), the salt key is lost and
    // tab B runs its whole update before A continues to write its claim key.
    const kvA: KvPort = {
      get: (k) => kv.get(k),
      keys: (p) => kv.keys(p),
      async compareAndSet(k, e, n) {
        const ok = await kv.compareAndSet(k, e, n);
        if (k === SALT_KEY && ok && !fired) {
          fired = true;
          kv.raw.delete(SALT_KEY);
          await tabB.update(Y, 3, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }).catch(() => undefined);
        }
        return ok;
      },
    };
    const tabA = new ConfidentialRecordStore(kvA, sealer, NS);
    await tabA.update(X, 3, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }).catch(() => undefined);
    expect(fired).toBe(true);

    const fresh = new ConfidentialRecordStore(kv, sealer, NS);
    const holders = [(await fresh.load(X))?.evidence?.txHash, (await fresh.load(Y))?.evidence?.txHash].filter((h) => h === TX);
    // Correct behaviour (P13-45): at most one record of the namespace holds the hash.
    expect(holders.length).toBeLessThanOrEqual(1);
  });
});
