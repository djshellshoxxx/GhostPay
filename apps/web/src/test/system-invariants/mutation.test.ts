/**
 * Critical-guard mutation suite: disables each critical safety guard
 * in the independent system model one at a time and proves that `checkSystemInvariants`
 * kills 100% (17/17) of mutants on targeted witness sequences.
 */

import { describe, expect, it } from 'vitest';
import {
  checkSystemInvariants,
  createInitialModelState,
  MODEL_DISCLOSURE_TTL_MS,
  stepSystemModel,
  type ModelInvoice,
  type ModelKeySet,
  type ModelMutationToggles,
  type SystemAction,
} from './model';

const KEYS_A: ModelKeySet = {
  spendingKey: '0x11',
  viewingKey: '0x22',
  signingKey: '0x33',
  metaAddress: 'st:eth:0xaaa',
  signerPublicKey: '0x02aaa',
};

const KEYS_B: ModelKeySet = {
  spendingKey: '0x44',
  viewingKey: '0x55',
  signingKey: '0x66',
  metaAddress: 'st:eth:0xbbb',
  signerPublicKey: '0x02bbb',
};

const INV_1: ModelInvoice = {
  digest: '0xinv-mut-1',
  chainId: 84532,
  asset: 'native',
  grossMinorUnits: 10_000n,
  feeMinorUnits: 25n,
  netMinorUnits: 9_975n,
  feePolicy: 'seller_pays',
  metaAddress: KEYS_A.metaAddress,
  signerPublicKey: KEYS_A.signerPublicKey,
  createdAt: 1_750_000_000,
  expiresAt: 1_750_003_600,
  minimalMetadata: true,
  hasMemoOrItems: false,
  signatureValid: true,
};

interface MutantCase {
  readonly name: keyof ModelMutationToggles;
  readonly expectedInvariant: string;
  readonly sequence: readonly SystemAction[];
}

const MUTANT_CASES: readonly MutantCase[] = [
  {
    name: 'disableKeySeparation',
    expectedInvariant: 'INV-01',
    sequence: [{ type: 'generate_session', keys: { ...KEYS_A, viewingKey: KEYS_A.spendingKey } }],
  },
  {
    name: 'disableSuspendedGuard',
    expectedInvariant: 'INV-03',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'suspend_session' },
      { type: 'create_invoice', invoice: INV_1 },
    ],
  },
  {
    name: 'disableSoleCopyProtection',
    expectedInvariant: 'INV-04',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'save_vault', vaultId: 'v1', passphraseHash: 'pw', capturedRevision: 1 },
      { type: 'generate_session', keys: KEYS_B },
      { type: 'unlock_vault', passphraseHash: 'pw' },
    ],
  },
  {
    name: 'disableVaultStepUpPersistence',
    expectedInvariant: 'INV-05',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'save_vault', vaultId: 'v1', passphraseHash: 'pw', capturedRevision: 1 },
      { type: 'delete_vault', expectedVaultId: 'v1', passphraseHash: 'pw' },
    ],
  },
  {
    name: 'disableDisclosureExpiry',
    expectedInvariant: 'INV-08',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INV_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      { type: 'tick_clock', deltaWallMs: MODEL_DISCLOSURE_TTL_MS + 1, deltaMonotonicMs: MODEL_DISCLOSURE_TTL_MS + 1 },
      {
        type: 'begin_payment_attempt',
        id: 'a1',
        invoiceDigest: INV_1.digest,
        actionKey: '0xk1',
        txDigest: '0xd1',
        approvalId: 'd1',
        invokeProvider: true,
      },
    ],
  },
  {
    name: 'disablePendingDisclosureClockGuard',
    expectedInvariant: 'INV-08',
    sequence: [
      { type: 'mount_disclosure', allowed: true },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'tick_clock', deltaWallMs: MODEL_DISCLOSURE_TTL_MS + 1, deltaMonotonicMs: MODEL_DISCLOSURE_TTL_MS + 1 },
      { type: 'approve_disclosure', id: 'd1' },
    ],
  },
  {
    name: 'disableDuplicateAttemptBlock',
    expectedInvariant: 'INV-10',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INV_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      {
        type: 'begin_payment_attempt',
        id: 'a1',
        invoiceDigest: INV_1.digest,
        actionKey: '0xk1',
        txDigest: '0xd1',
        approvalId: 'd1',
        invokeProvider: true,
      },
      {
        type: 'begin_payment_attempt',
        id: 'a2',
        invoiceDigest: INV_1.digest,
        actionKey: '0xk1',
        txDigest: '0xd1',
        approvalId: 'd1',
        invokeProvider: true,
      },
    ],
  },
  {
    name: 'disableHashImmutability',
    expectedInvariant: 'INV-11',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INV_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      {
        type: 'begin_payment_attempt',
        id: 'a1',
        invoiceDigest: INV_1.digest,
        actionKey: '0xk1',
        txDigest: '0xd1',
        approvalId: 'd1',
        invokeProvider: true,
      },
      { type: 'finish_payment_attempt', id: 'a1', hash: `0x${'a'.repeat(64)}` },
      { type: 'finish_payment_attempt', id: 'a1', hash: `0x${'b'.repeat(64)}` },
    ],
  },
  {
    name: 'disableClearConfirmation',
    expectedInvariant: 'INV-13',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INV_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      {
        type: 'begin_payment_attempt',
        id: 'a1',
        invoiceDigest: INV_1.digest,
        actionKey: '0xk1',
        txDigest: '0xd1',
        approvalId: 'd1',
        invokeProvider: true,
      },
      { type: 'clear_attempt', id: 'a1', confirmed: false },
    ],
  },
  {
    name: 'disableUnsavedClearGuard',
    expectedInvariant: 'INV-13',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INV_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      {
        type: 'begin_payment_attempt',
        id: 'a1',
        invoiceDigest: INV_1.digest,
        actionKey: '0xk1',
        txDigest: '0xd1',
        approvalId: 'd1',
        invokeProvider: true,
      },
      { type: 'finish_payment_attempt', id: 'a1', hash: `0x${'a'.repeat(64)}`, persistFails: true },
      { type: 'clear_attempt', id: 'a1', confirmed: true },
    ],
  },
  {
    name: 'disablePostCrashInvokedProtection',
    expectedInvariant: 'INV-12',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INV_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      {
        type: 'begin_payment_attempt',
        id: 'a1',
        invoiceDigest: INV_1.digest,
        actionKey: '0xk1',
        txDigest: '0xd1',
        approvalId: 'd1',
        invokeProvider: true,
      },
      { type: 'crash_and_restart' },
      { type: 'remove_unsent_attempt', id: 'a1' },
    ],
  },
  {
    name: 'disableReconciliationReservation',
    expectedInvariant: 'INV-17',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INV_1 },
      {
        type: 'scan_page',
        nextBlock: 101n,
        blockHash: `0x${'1'.repeat(64)}`,
        dualRpcDisagrees: false,
        observation: {
          id: 'obs1',
          chainId: 84532,
          txHash: `0x${'a'.repeat(64)}`,
          stealthAddress: '0x2222222222222222222222222222222222222222',
          asset: 'native',
          netMinorUnits: 9_975n,
          blockNumber: 100n,
          blockHash: `0x${'1'.repeat(64)}`,
          blockTimestamp: 1_750_000_050,
          viaRouter: true,
          status: 'verified-at-scan',
        },
      },
      {
        type: 'scan_page',
        nextBlock: 102n,
        blockHash: `0x${'2'.repeat(64)}`,
        dualRpcDisagrees: false,
        observation: {
          id: 'obs2',
          chainId: 84532,
          txHash: `0x${'b'.repeat(64)}`,
          stealthAddress: '0x3333333333333333333333333333333333333333',
          asset: 'native',
          netMinorUnits: 9_975n,
          blockNumber: 101n,
          blockHash: `0x${'2'.repeat(64)}`,
          blockTimestamp: 1_750_000_060,
          viaRouter: true,
          status: 'verified-at-scan',
        },
      },
      { type: 'confirm_reconciliation_match', observationId: 'obs1', invoiceDigest: INV_1.digest },
      { type: 'confirm_reconciliation_match', observationId: 'obs2', invoiceDigest: INV_1.digest },
    ],
  },
  {
    name: 'disableReceiptAmountBinding',
    expectedInvariant: 'INV-18',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INV_1 },
      {
        type: 'scan_page',
        nextBlock: 101n,
        blockHash: `0x${'1'.repeat(64)}`,
        dualRpcDisagrees: false,
        observation: {
          id: 'obs-wrong-amt',
          chainId: 84532,
          txHash: `0x${'a'.repeat(64)}`,
          stealthAddress: '0x2222222222222222222222222222222222222222',
          asset: 'native',
          netMinorUnits: 1n,
          blockNumber: 100n,
          blockHash: `0x${'1'.repeat(64)}`,
          blockTimestamp: 1_750_000_050,
          viaRouter: true,
          status: 'verified-at-scan',
        },
      },
      { type: 'issue_bound_receipt', observationId: 'obs-wrong-amt', invoiceDigest: INV_1.digest },
    ],
  },
  {
    name: 'disableLateReceiptRefusal',
    expectedInvariant: 'INV-18',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INV_1 },
      {
        type: 'scan_page',
        nextBlock: 101n,
        blockHash: `0x${'1'.repeat(64)}`,
        dualRpcDisagrees: false,
        observation: {
          id: 'obs-late-mut',
          chainId: 84532,
          txHash: `0x${'d'.repeat(64)}`,
          stealthAddress: '0x2222222222222222222222222222222222222222',
          asset: 'native',
          netMinorUnits: 9_975n,
          blockNumber: 100n,
          blockHash: `0x${'1'.repeat(64)}`,
          blockTimestamp: INV_1.expiresAt + 30,
          viaRouter: true,
          status: 'verified-at-scan',
        },
      },
      { type: 'confirm_reconciliation_match', observationId: 'obs-late-mut', invoiceDigest: INV_1.digest, acceptLate: true },
      { type: 'issue_bound_receipt', observationId: 'obs-late-mut', invoiceDigest: INV_1.digest, windowMode: 'block-time' },
    ],
  },
  {
    name: 'disableScannerReorgPinClamp',
    expectedInvariant: 'INV-16',
    sequence: [
      { type: 'scan_page', nextBlock: 50n, blockHash: `0x${'1'.repeat(64)}`, dualRpcDisagrees: true },
    ],
  },
  {
    name: 'disableSweepBrokenLatch',
    expectedInvariant: 'INV-19',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'corrupt_sweep_journal' },
      {
        type: 'begin_sweep',
        key: '84532:0x2222222222222222222222222222222222222222',
        chainId: 84532,
        owner: '0x2222222222222222222222222222222222222222',
        mode: 'direct',
        nonce: 0,
        expectedHash: `0x${'c'.repeat(64)}`,
        destinationSafe: true,
      },
    ],
  },
  {
    name: 'disableSweepBrokenResolveGuard',
    expectedInvariant: 'INV-19',
    sequence: [
      { type: 'generate_session', keys: KEYS_A },
      {
        type: 'begin_sweep',
        key: '84532:0x2222222222222222222222222222222222222222',
        chainId: 84532,
        owner: '0x2222222222222222222222222222222222222222',
        mode: 'direct',
        nonce: 0,
        expectedHash: `0x${'c'.repeat(64)}`,
        destinationSafe: true,
      },
      { type: 'corrupt_sweep_journal' },
      { type: 'resolve_sweep', key: '84532:0x2222222222222222222222222222222222222222', status: 'included' },
    ],
  },
];

describe('Critical-guard mutation suite (17/17 kill target)', () => {
  it('unmutated model passes every witness sequence with zero invariant violations', () => {
    for (const tc of MUTANT_CASES) {
      let state = createInitialModelState(1_750_000_000_000);
      for (const action of tc.sequence) {
        const res = stepSystemModel(state, action);
        expect(checkSystemInvariants(state, res.state, action, res), tc.name).toEqual([]);
        state = res.state;
      }
    }
  });

  it.each(MUTANT_CASES)('kills mutant $name via invariant $expectedInvariant', (tc) => {
    const toggles: ModelMutationToggles = { [tc.name]: true };
    let state = createInitialModelState(1_750_000_000_000);
    const detected: string[] = [];
    for (const action of tc.sequence) {
      const res = stepSystemModel(state, action, toggles);
      const violations = checkSystemInvariants(state, res.state, action, res);
      for (const v of violations) detected.push(v.id);
      state = res.state;
    }
    expect(detected).toContain(tc.expectedInvariant);
  });
});
