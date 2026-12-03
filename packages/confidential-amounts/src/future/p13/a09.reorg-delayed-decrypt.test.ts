/**
 * P13-A09 acceptance: "Reorg and delayed decryption: Evidence state rolls back; no duplicate settlement."
 * Uses only existing exports of lifecycle.ts, store.ts and fixtures.testutil.ts. Synthetic fixtures; no network.
 */
import { describe, expect, it } from 'vitest';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { CTM_ASSET, NOW, PINNED_PAYMENT, genuinePaymentLogs } from './fixtures.testutil.js';
import { assetDigest } from './asset.js';
import { guarded, interpretEvidence, assertTransition, type EpochSource, type OperationContext } from './lifecycle.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { SecretAmount } from './secret.js';
import { ConfidentialRecordStore, createMemoryKv } from './store.js';

const NS = 'p13:a09:eip155-31337';
const ID = 'a09a09a09a09a09a09a09a09a09a09a0';
const TX = `0x${'5a'.repeat(32)}`;
const OTHER_TX = `0x${'6b'.repeat(32)}`;

/** Error code of a thrown P13 error, or 'none' if the call succeeded. */
async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn();
    return 'none';
  } catch (e) {
    return (e as { code?: string }).code ?? 'non-p13';
  }
}

function record(overrides: Partial<ConfidentialRecordV1> = {}): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: ID,
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${'ab'.repeat(32)}`,
    planDigest: `sha256:${'cd'.repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(15_000_037n),
    sessionEpoch: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

async function newStore(kv = createMemoryKv()): Promise<ConfidentialRecordStore> {
  return new ConfidentialRecordStore(kv, createAesGcmSealer(await generateRecordKey()), NS);
}

/** Drives a fresh record prepared -> reviewed -> authorized -> submitted (with `txHash`); returns the submitted revision. */
async function submit(store: ConfidentialRecordStore, txHash: string): Promise<number> {
  await store.create(record());
  let rev = 1;
  for (const state of ['reviewed', 'authorized'] as const) {
    await store.update(ID, rev, { state, updatedAt: NOW });
    rev += 1;
  }
  await store.update(ID, rev, { state: 'submitted', updatedAt: NOW, evidence: { txHash } });
  return rev + 1;
}

/** Evidence verdict for a genuine router payment with a successful, confirmed receipt and a decrypted delivery. */
function deliveredVerdict(logs = genuinePaymentLogs()) {
  return interpretEvidence({
    receipt: 'success',
    confirmations: 3,
    minConfirmations: 2,
    expectedNet: SecretAmount.from(1000n),
    delivered: SecretAmount.from(1000n),
    logs,
    pinned: PINNED_PAYMENT,
  });
}

function epochSource(initial: number): EpochSource & { bump(): void } {
  let value = initial;
  return { current: () => value, bump: () => void (value += 1) };
}

function opContext(epoch: number, controller = new AbortController(), deadlineMs = NOW + 60_000): OperationContext {
  return { operationId: 'a09-op', sessionEpoch: epoch, signal: controller.signal, deadlineMs };
}

describe('P13-A09 reorg and delayed decryption', () => {
  describe('(a) verified evidence rolls back on a reorg observation', () => {
    it('the delivered verdict is verified only with genuine router/token provenance', () => {
      expect(deliveredVerdict()).toEqual({ state: 'verified', reason: 'delivered' });
      expect(deliveredVerdict([])).toEqual({ state: 'unknown', reason: 'unverified-source' });
    });

    it('verified -> submitted is the only exit from verified, and a reorg moves the stored record back to submitted', async () => {
      const store = await newStore();
      const rev = await submit(store, TX);
      const verified = await store.update(ID, rev, { state: 'verified', updatedAt: NOW, evidence: { reason: 'delivered' } });
      expect(verified.state).toBe('verified');

      // Reorg observation: the payment is no longer confirmed, so it is observed as pending again.
      const rolledBack = await store.update(ID, verified.revision, { state: 'submitted', updatedAt: NOW + 1 });
      expect(rolledBack.state).toBe('submitted');
      expect((await store.load(ID))?.state).toBe('submitted');
      // The recorded transaction hash survives the rollback.
      expect(rolledBack.evidence?.txHash).toBe(TX);
    });

    it('a rolled-back record is not verified again without fresh delivery evidence', async () => {
      const store = await newStore();
      const rev = await submit(store, TX);
      const verified = await store.update(ID, rev, { state: 'verified', updatedAt: NOW, evidence: { reason: 'delivered' } });
      const rolledBack = await store.update(ID, verified.revision, { state: 'submitted', updatedAt: NOW + 1 });
      expect(await codeOf(() => store.update(ID, rolledBack.revision, { state: 'verified', updatedAt: NOW + 2 }))).toBe('P13_TRANSITION');
      expect((await store.load(ID))?.state).toBe('submitted');
    });

    it('a reorg from verified cannot land on reverted or unknown directly (must go through submitted)', () => {
      expect(() => assertTransition('verified', 'unknown')).toThrow();
      expect(() => assertTransition('verified', 'reverted')).toThrow();
      expect(() => assertTransition('verified', 'submitted')).not.toThrow();
    });
  });

  describe('(b) re-observing the same payment does not create a second settlement', () => {
    it('re-observing with the same transaction hash re-verifies the one record; no second record appears', async () => {
      const store = await newStore();
      const rev = await submit(store, TX);
      const verified = await store.update(ID, rev, { state: 'verified', updatedAt: NOW, evidence: { reason: 'delivered' } });
      const rolledBack = await store.update(ID, verified.revision, { state: 'submitted', updatedAt: NOW + 1 });
      const again = await store.update(ID, rolledBack.revision, { state: 'verified', updatedAt: NOW + 2, evidence: { reason: 'delivered' } });

      expect(again.state).toBe('verified');
      expect(again.evidence?.txHash).toBe(TX);
      const entries = await store.list();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ status: 'ok', summary: { recordId: ID, state: 'verified' } });
    });

    it('a second verified write on an already verified record is refused (no double settlement)', async () => {
      const store = await newStore();
      const rev = await submit(store, TX);
      const verified = await store.update(ID, rev, { state: 'verified', updatedAt: NOW, evidence: { reason: 'delivered' } });
      expect(await codeOf(() => store.update(ID, verified.revision, { state: 'verified', updatedAt: NOW + 1, evidence: { reason: 'delivered' } }))).toBe('P13_TRANSITION');
      expect(() => assertTransition('verified', 'verified')).toThrow();
    });

    it('the same record id cannot be created twice (second settlement path refused)', async () => {
      const store = await newStore();
      await submit(store, TX);
      expect(await codeOf(() => store.create(record()))).toBe('P13_RECORD_CONFLICT');
    });

    it('after a reorg, a different transaction hash for the same record is refused and the record is unchanged', async () => {
      const store = await newStore();
      const rev = await submit(store, TX);
      const verified = await store.update(ID, rev, { state: 'verified', updatedAt: NOW, evidence: { reason: 'delivered' } });
      const rolledBack = await store.update(ID, verified.revision, { state: 'submitted', updatedAt: NOW + 1 });
      expect(
        await codeOf(() => store.update(ID, rolledBack.revision, { state: 'verified', updatedAt: NOW + 2, evidence: { txHash: OTHER_TX, reason: 'delivered' } })),
      ).toBe('P13_TRANSITION');
      const after = await store.load(ID);
      expect(after?.state).toBe('submitted');
      expect(after?.evidence?.txHash).toBe(TX);
    });

    it('a re-filed observation goes unknown -> submitted with the same hash, never a new authorization', async () => {
      const store = await newStore();
      const rev = await submit(store, TX);
      const unknown = await store.update(ID, rev, { state: 'unknown', updatedAt: NOW + 1 });
      const refiled = await store.update(ID, unknown.revision, { state: 'submitted', updatedAt: NOW + 2 });
      expect(refiled.state).toBe('submitted');
      expect(refiled.evidence?.txHash).toBe(TX);
      expect(await codeOf(() => store.update(ID, refiled.revision, { state: 'authorized', updatedAt: NOW + 3 }))).toBe('P13_TRANSITION');
    });
  });

  describe('(c) delayed decryption cannot verify a record that moved on, or enter a newer session', () => {
    it('a late delivered verdict cannot verify a reverted record', async () => {
      const store = await newStore();
      const rev = await submit(store, TX);
      const reverted = await store.update(ID, rev, { state: 'reverted', updatedAt: NOW, evidence: { reason: 'reverted' } });
      expect(await codeOf(() => store.update(ID, reverted.revision, { state: 'verified', updatedAt: NOW + 1, evidence: { reason: 'delivered' } }))).toBe('P13_TRANSITION');
      expect((await store.load(ID))?.state).toBe('reverted');
    });

    it('a late delivered verdict cannot verify a cancelled record (cancelled is terminal)', async () => {
      const store = await newStore();
      await store.create(record());
      const cancelled = await store.update(ID, 1, { state: 'cancelled', updatedAt: NOW });
      expect(await codeOf(() => store.update(ID, cancelled.revision, { state: 'verified', updatedAt: NOW + 1, evidence: { reason: 'delivered' } }))).toBe('P13_TRANSITION');
    });

    it('a verdict computed under an old session epoch is dropped by guarded() when the epoch changed', async () => {
      const store = await newStore();
      const rev = await submit(store, TX);
      const epoch = epochSource(1);
      const ctx = opContext(1);
      // Decryption finishes after the user locked/changed account: the epoch moved on while the work was in flight.
      const outcome = await codeOf(() =>
        guarded(ctx, epoch, () => NOW, () => {
          epoch.bump();
          return Promise.resolve(deliveredVerdict());
        }),
      );
      expect(outcome).toBe('P13_STALE');
      // Nothing persisted: the caller never reached store.update.
      expect((await store.load(ID))?.state).toBe('submitted');
      expect((await store.load(ID))?.revision).toBe(rev);
    });

    it('a late verdict after cancellation is dropped by guarded() (P13_CANCELLED) and never persisted', async () => {
      const store = await newStore();
      await submit(store, TX);
      const controller = new AbortController();
      const epoch = epochSource(1);
      const outcome = await codeOf(() =>
        guarded(opContext(1, controller), epoch, () => NOW, () => {
          controller.abort();
          return Promise.resolve(deliveredVerdict());
        }),
      );
      expect(outcome).toBe('P13_CANCELLED');
      expect((await store.load(ID))?.state).toBe('submitted');
    });

    it('a late verdict past the operation deadline is dropped by guarded() (P13_STALE)', async () => {
      const epoch = epochSource(1);
      const outcome = await codeOf(() =>
        guarded(opContext(1, new AbortController(), NOW + 10), epoch, () => NOW + 11, () => Promise.resolve(deliveredVerdict())),
      );
      expect(outcome).toBe('P13_STALE');
    });

    it('a verdict with no matching epoch change passes guarded() and may then drive a legitimate transition', async () => {
      const store = await newStore();
      const rev = await submit(store, TX);
      const epoch = epochSource(1);
      const verdict = await guarded(opContext(1), epoch, () => NOW, () => Promise.resolve(deliveredVerdict()));
      expect(verdict).toEqual({ state: 'verified', reason: 'delivered' });
      const verified = await store.update(ID, rev, { state: 'verified', updatedAt: NOW, evidence: { reason: 'delivered' } });
      expect(verified.state).toBe('verified');
    });
  });
});
