/**
 * P13-A09 behavioural lifecycle scenarios over the real encrypted store and `interpretEvidence`: a reorg after a
 * verdict, delayed decryption, and evidence that must never verify (underpaid, zero, hash-only). The transition table
 * itself is covered in lifecycle.test.ts. Synthetic records, cleartext fixture only; no chain or network.
 */
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { toResultAsync } from './errors.js';
import { CTM_ASSET, NOW, PINNED_PAYMENT, genuinePaymentLogs, seededBytes } from './fixtures.testutil.js';
import { interpretEvidence, type EvidenceInput } from './lifecycle.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { SecretAmount } from './secret.js';
import { ConfidentialRecordStore, createMemoryKv } from './store.js';

const NS = 'p13:profile-1:eip155-31337';
const ID = '0123456789abcdef0123456789abcdef';
const GROSS = 400_000n; // fee 1000, net 399000
const TX = `0x${'77'.repeat(32)}`;
const TX2 = `0x${'88'.repeat(32)}`;
const NET = GROSS - GROSS / 400n;

const base = (over: Partial<EvidenceInput> = {}): EvidenceInput => ({
  receipt: 'success',
  confirmations: 5,
  minConfirmations: 3,
  expectedNet: SecretAmount.from(NET),
  logs: genuinePaymentLogs(),
  pinned: PINNED_PAYMENT,
  txHash: TX,
  ...over,
});

async function submittedStore() {
  const sealer = createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(3) });
  const kv = createMemoryKv();
  const store = new ConfidentialRecordStore(kv, sealer, NS);
  const rec: ConfidentialRecordV1 = {
    schema: 'ghostpay.confidential-record/v1', recordId: ID, revision: 1, state: 'prepared', protocolId: 'ctm-cleartext',
    asset: CTM_ASSET, assetDigest: assetDigest(CTM_ASSET), invoiceDigest: `keccak256:${'ab'.repeat(32)}`,
    planDigest: `sha256:${'cd'.repeat(32)}`, feePolicy: 'seller_pays', amounts: amountsFromGross(GROSS),
    sessionEpoch: 1, createdAt: NOW, updatedAt: NOW,
  };
  await store.create(rec);
  let rev = 1;
  let t = NOW;
  const step = async (state: ConfidentialRecordV1['state'], evidence?: ConfidentialRecordV1['evidence']) => {
    t += 1;
    const r = await store.update(ID, rev, { state, updatedAt: t, ...(evidence ? { evidence } : {}) });
    rev = r.revision;
    return r;
  };
  await step('reviewed');
  await step('authorized');
  await step('submitted', { txHash: TX });
  return { kv, sealer, store, step, rev: () => rev };
}

/** What a caller must do with a verdict: persist it only through the store, which re-checks the reason. */
const persist = (s: Awaited<ReturnType<typeof submittedStore>>, v: ReturnType<typeof interpretEvidence>) =>
  toResultAsync(() => s.step(v.state, { txHash: TX, reason: v.reason }));

describe('A09 reorg and delayed decryption (behavioural)', () => {
  it('verified, then reorged back to submitted, then verified again only on the recorded transaction', async () => {
    const s = await submittedStore();
    const first = interpretEvidence(base({ delivered: SecretAmount.from(NET) }));
    expect(first).toEqual({ state: 'verified', reason: 'delivered', txHash: TX });
    expect((await s.step('verified', { txHash: TX, reason: 'delivered' })).state).toBe('verified');

    // Reorg: the confirming block is gone. Depth drops below the minimum, so the same delivery is not a verdict.
    expect(interpretEvidence(base({ confirmations: 0, receipt: 'none' })).state).toBe('unknown');
    expect((await s.step('submitted')).state).toBe('submitted');

    // The record is pending again and a stale "delivered" note must not survive as a current verdict.
    const pending = await s.store.load(ID);
    expect(pending?.state).toBe('submitted');
    expect(pending?.evidence?.reason).not.toBe('delivered');
    expect(pending?.evidence?.txHash).toBe(TX);

    // Delivery observed on a replacement transaction is never recorded under the original hash.
    const replaced = await toResultAsync(() => s.step('verified', { txHash: TX2, reason: 'delivered' }));
    expect(replaced.ok ? 'ok' : replaced.code).toBe('P13_TRANSITION');
    expect((await s.store.load(ID))?.state).toBe('submitted');

    expect((await s.step('verified', { txHash: TX, reason: 'delivered' })).state).toBe('verified');
  });

  it('a reload after the reorg parks the record at unknown, never back at a paid state, and never resends', async () => {
    const s = await submittedStore();
    await s.step('verified', { txHash: TX, reason: 'delivered' });
    await s.step('submitted');
    const reloaded = new ConfidentialRecordStore(s.kv, s.sealer, NS);
    expect(await reloaded.reconcileAfterReload(2, NOW + 100)).toMatchObject({ needsReconciliation: 1 });
    const r = await reloaded.load(ID);
    expect(r?.state).toBe('unknown');
    expect(r?.evidence).toEqual({ txHash: TX, reason: 'reloaded' });
    // Unknown may be re-filed as pending or concluded; it can never return to authorized (no second send).
    const resend = await toResultAsync(() => reloaded.update(ID, r?.revision ?? 0, { state: 'authorized', updatedAt: NOW + 101 }));
    expect(resend.ok ? 'ok' : resend.code).toBe('P13_TRANSITION');
  });

  it('delayed decryption: unknown stays unknown until the amount is decrypted, then verifies once', async () => {
    const s = await submittedStore();
    const reloaded = new ConfidentialRecordStore(s.kv, s.sealer, NS);
    await reloaded.reconcileAfterReload(2, NOW + 100);
    const early = interpretEvidence(base());
    expect(early).toEqual({ state: 'unknown', reason: 'not-decrypted' });
    const cur = await reloaded.load(ID);
    const kept = await reloaded.update(ID, cur?.revision ?? 0, { state: 'unknown', updatedAt: NOW + 101, evidence: { txHash: TX, reason: early.reason } });
    expect(kept.state).toBe('unknown');
    const late = interpretEvidence(base({ delivered: SecretAmount.from(NET) }));
    const done = await reloaded.update(ID, kept.revision, { state: late.state, updatedAt: NOW + 102, evidence: { txHash: TX, reason: late.reason } });
    expect(done.state).toBe('verified');
    // Verified is not re-issued by a second decryption: only a reorg (back to submitted) can move it.
    const again = await toResultAsync(() => reloaded.update(ID, done.revision, { state: 'verified', updatedAt: NOW + 103, evidence: { txHash: TX, reason: 'delivered' } }));
    expect(again.ok ? 'ok' : again.code).toBe('P13_TRANSITION');
  });
});

describe('A09 evidence that must never verify', () => {
  const cases: readonly [string, Partial<EvidenceInput>, string][] = [
    ['underpaid by one unit', { delivered: SecretAmount.from(NET - 1n) }, 'underpaid'],
    ['zero delivery', { delivered: SecretAmount.from(0n, { min: 0n, max: 10n }) }, 'zero-delivery'],
    ['hash and successful receipt only (no decryption)', {}, 'not-decrypted'],
    ['hash only (no receipt)', { receipt: 'none' }, 'no-receipt'],
    ['full delivery but too few confirmations', { delivered: SecretAmount.from(NET), confirmations: 2 }, 'confirmations'],
    ['full delivery but logs from another router', { delivered: SecretAmount.from(NET), logs: [] }, 'unverified-source'],
  ];
  it.each(cases)('%s never verifies and the store refuses to persist it as verified', async (_name, over, reason) => {
    const verdict = interpretEvidence(base(over));
    expect(verdict.state).not.toBe('verified');
    expect(verdict.reason).toBe(reason);
    const s = await submittedStore();
    if (verdict.state === 'unknown') {
      expect((await persist(s, verdict)).ok).toBe(true);
      expect((await s.store.load(ID))?.state).toBe('unknown');
    }
    // Forcing the verdict's reason into a verified record is refused by the store (needs 'delivered').
    const forced = await toResultAsync(() => s.step('verified', { txHash: TX, reason: verdict.reason as 'underpaid' }));
    expect(forced.ok ? 'ok' : forced.code).toBe('P13_TRANSITION');
    expect(['verified']).not.toContain((await s.store.load(ID))?.state);
  });

  it('a bare transaction hash with no reason cannot verify or revert a submitted record', async () => {
    const s = await submittedStore();
    for (const state of ['verified', 'reverted'] as const) {
      const r = await toResultAsync(() => s.step(state, { txHash: TX }));
      expect(r.ok ? 'ok' : r.code, state).toBe('P13_TRANSITION');
    }
    expect((await s.store.load(ID))?.state).toBe('submitted');
  });
});
