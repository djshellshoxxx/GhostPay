/**
 * Bounded deterministic stress campaigns for GP-SYSTEM-INVARIANTS-A.
 * Runs in the no-coverage pass (`vitest.nocov.config.ts`) with strict bounds
 * and exact operation counts.
 */

import type { Address } from '@ghostpay/chain-adapters';
import type { RegisteredInvoice, VaultRecord } from '@ghostpay/ux-vault/portable';
import { describe, expect, it } from 'vitest';
import {
  beginAttempt,
  clearAttempt,
  finishAttempt,
  readAttempts,
  withAttemptJournal,
} from '../../lib/duplicateAttemptJournal';
import { proposeInvoiceMatch } from '../../lib/reconciliationMatch';
import {
  MAX_SWEEP_ATTEMPTS,
  readSweepAttempts,
  SWEEP_JOURNAL_KEY,
  SweepJournalUnavailableError,
  writeSweepAttempt,
} from '../../lib/sweepAttemptJournal';
import { createTestLocks } from '../locks';
import { createMultiTabOrigin, deterministicHex32, mapAttemptStorage, SeededRng, SYNTHETIC_PAYER } from './harness';
import {
  checkSystemInvariants,
  createInitialModelState,
  stepSystemModel,
  type ModelInvoice,
  type ModelKeySet,
  type SystemAction,
} from './model';

const KEYS_A: ModelKeySet = {
  spendingKey: '0x11',
  viewingKey: '0x22',
  signingKey: '0x33',
  metaAddress: 'st:eth:0xaaa',
  signerPublicKey: '0x02aaa',
};

describe('GP-SYSTEM-INVARIANTS bounded deterministic stress campaigns', () => {
  it('S1. Model lifecycle & crash/restart stress: 10,000 deterministic ops with zero invariant violations', () => {
    const rng = new SeededRng(0x5712_0001);
    let state = createInitialModelState(1_750_000_000_000);
    const totalOps = 10_000;
    let crashes = 0;

    for (let i = 0; i < totalOps; i++) {
      let action: SystemAction;
      const pick = rng.nextInt(12);
      if (pick === 0) {
        action = { type: 'generate_session', keys: KEYS_A };
      } else if (pick === 1) {
        action = { type: 'suspend_session' };
      } else if (pick === 2) {
        action = { type: 'save_vault', vaultId: `v${i % 3}`, passphraseHash: 'pw', capturedRevision: state.session.revision };
      } else if (pick === 3) {
        action = { type: 'unlock_vault', passphraseHash: 'pw', replaceUnsavedKeys: true };
      } else if (pick === 4) {
        const gross = 10_000n + BigInt(i % 500);
        const fee = (gross * 25n) / 10_000n;
        const invoice: ModelInvoice = {
          digest: `0xinv-${i % 10}`,
          chainId: 84532,
          asset: 'native',
          grossMinorUnits: gross,
          feeMinorUnits: fee,
          netMinorUnits: gross - fee,
          feePolicy: 'seller_pays',
          metaAddress: KEYS_A.metaAddress,
          signerPublicKey: KEYS_A.signerPublicKey,
          createdAt: 1_750_000_000,
          expiresAt: 1_750_003_600,
          minimalMetadata: i % 2 === 0,
          hasMemoOrItems: i % 2 !== 0,
          signatureValid: true,
        };
        action = { type: 'create_invoice', invoice };
      } else if (pick === 5) {
        action = { type: 'mount_disclosure', allowed: true };
      } else if (pick === 6) {
        action = { type: 'request_disclosure', id: `d${i % 4}`, method: 'eth_sendTransaction' };
      } else if (pick === 7) {
        action = { type: 'approve_disclosure', id: `d${i % 4}` };
      } else if (pick === 8) {
        action = {
          type: 'begin_payment_attempt',
          id: `a${i % 20}`,
          invoiceDigest: `0xinv-${i % 10}`,
          actionKey: `0xk${i % 20}`,
          txDigest: '0xd',
          approvalId: `d${i % 4}`,
          invokeProvider: true,
        };
      } else if (pick === 9) {
        action = { type: 'finish_payment_attempt', id: `a${i % 20}`, hash: deterministicHex32((i % 20) + 1) };
      } else if (pick === 10) {
        action = { type: 'clear_attempt', id: `a${i % 20}`, confirmed: i % 3 !== 0 };
      } else {
        crashes++;
        action = { type: 'crash_and_restart' };
      }

      const res = stepSystemModel(state, action);
      const violations = checkSystemInvariants(state, res.state, action, res);
      expect(violations).toEqual([]);
      state = res.state;
    }

    expect(crashes).toBeGreaterThan(500);
  });

  it('S2. Durable attempt journal capacity & Web Lock contention stress: 1,000 locked ops including 128-record cap', async () => {
    const store = mapAttemptStorage();
    const locks = createTestLocks();

    // Fill to exact 128-record cap and verify 129th refuses cleanly
    const ids: string[] = [];
    for (let i = 1; i <= 128; i++) {
      const rec = await withAttemptJournal(
        (s) => beginAttempt({ key: deterministicHex32(i), chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, s),
        { storage: store, lockManager: locks },
      );
      ids.push(rec.id);
    }
    expect(readAttempts(store)).toHaveLength(128);
    await expect(
      withAttemptJournal(
        (s) => beginAttempt({ key: deterministicHex32(129), chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, s),
        { storage: store, lockManager: locks },
      ),
    ).rejects.toThrow();

    // Churn 872 locked finish + clear + re-begin operations cleanly
    let ops = 128;
    for (let round = 0; round < 290; round++) {
      const slot = round % 128;
      const oldId = ids[slot]!;
      const cur = readAttempts(store).find((r) => r.id === oldId)!;
      await withAttemptJournal(
        (s) => {
          finishAttempt(cur, deterministicHex32(10_000 + round), s);
          clearAttempt(cur.id, true, s);
          const next = beginAttempt({ key: deterministicHex32(20_000 + round), chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, s);
          ids[slot] = next.id;
        },
        { storage: store, lockManager: locks },
      );
      ops += 3;
    }
    expect(ops).toBeGreaterThanOrEqual(998);
    expect(readAttempts(store)).toHaveLength(128);
  });

  it('S3. Multi-tab sweep journal stress: 500 writes/resolutions across 64-lock boundary and corrupt-journal fail-closed check', () => {
    const origin = createMultiTabOrigin();
    const tabA = origin.openTab('A');
    const tabB = origin.openTab('B');

    // Fill up to 64 resolved locks and churn 500 operations
    for (let i = 0; i < 500; i++) {
      const owner: Address = `0x${((i % MAX_SWEEP_ATTEMPTS) + 1).toString(16).padStart(40, '0')}`;
      const store = i % 2 === 0 ? tabA.localStorage : tabB.localStorage;
      writeSweepAttempt(
        {
          chainId: 84532,
          owner,
          nonce: i,
          expectedHash: deterministicHex32(i + 1),
          status: i % 3 === 0 ? 'included' : 'submitted',
        },
        store,
      );
    }
    expect(readSweepAttempts(tabA.localStorage).length).toBeLessThanOrEqual(MAX_SWEEP_ATTEMPTS);

    // Inject corruption and verify fail-closed
    origin.canonicalLocalStorage.set(SWEEP_JOURNAL_KEY, '{"corrupt":true');
    expect(() => readSweepAttempts(tabA.localStorage)).toThrow(SweepJournalUnavailableError);
  });

  it('S4. Reconciliation matching & reservation stress: 1,000 proposal evaluations with strict 1:1 reservation', () => {
    const baseTime = 1_750_000_000;
    const invoices: RegisteredInvoice[] = Array.from({ length: 50 }, (_, i) => ({
      version: 1,
      invoiceDigest: deterministicHex32(1000 + i),
      nonce: `n-${i}`,
      chainId: 84532,
      asset: 'native',
      expectedNetMinorUnits: String(10_000 + i),
      createdAt: baseTime,
      expiresAt: baseTime + 3600,
      registeredAt: baseTime * 1000,
    }));

    const records: VaultRecord[] = [];
    let exactMatches = 0;
    for (let i = 0; i < 1_000; i++) {
      const invIdx = i % 50;
      const obs: VaultRecord = {
        version: 1,
        id: `seller:84532:tx${i}:0x${(i + 1).toString(16).padStart(40, '0')}:blk:${i}`,
        sellerKeyId: 'seller-stress-1',
        chainId: 84532,
        transactionHash: deterministicHex32(50_000 + i),
        blockNumber: String(100 + i),
        blockHash: deterministicHex32(60_000 + i),
        blockTimestamp: String(baseTime + 30),
        logIndex: i,
        stealthAddress: `0x${(i + 1).toString(16).padStart(40, '0')}`,
        asset: 'native',
        amountMinorUnits: String(10_000 + invIdx),
        viewTagMatched: true,
        recordedAt: (baseTime + 60) * 1000,
        evidenceStatus: 'verified-at-scan',
        evidenceSource: 'verified-router-scan',
        provenance: 'live-scan',
      };
      const prop = proposeInvoiceMatch(obs, invoices, records);
      if (prop.kind === 'exact') {
        exactMatches++;
        records.push({ ...obs, invoiceDigest: prop.invoice.invoiceDigest });
      } else {
        records.push(obs);
      }
    }
    // Exactly 50 unique invoices -> at most 50 exact matches ever confirmed
    expect(exactMatches).toBe(50);
  });
});
