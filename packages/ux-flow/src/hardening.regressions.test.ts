import { describe, expect, it } from 'vitest';
import {
  FlowError,
  UndoQueue,
  assertInvoice,
  assertTolerance,
  assertTransfer,
  buildReturnUrl,
  checkSignedReturn,
  confirm,
  decodeProof,
  encodeProof,
  isAllowedReturn,
  newInvoice,
  reconcile,
  transition,
  verifyProofOffline,
  type ExpectedProof,
  type Invoice,
  type InvoiceEvent,
  type Proof,
  type ReturnInvoice,
  type SignedReturnState,
  type SubmitInput,
  type Tolerance,
  type Transfer,
  type UndoOptions,
} from './index.js';

const TX1 = '0x' + '1'.repeat(64);
const NONCE1 = 'a'.repeat(32);

function makeInv(): Invoice {
  return newInvoice({
    nonce: NONCE1,
    chainId: 8453,
    token: 'usdc',
    expected: 1_000n,
    issuedAt: 1000,
    expiresAt: 5000,
  });
}

function makeTx(): Transfer {
  return {
    txHash: TX1,
    chainId: 8453,
    token: 'usdc',
    amount: 1_000n,
    observedAt: 2000,
  };
}

function catchFlowCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e instanceof FlowError ? e.code : `RAW:${e instanceof Error ? e.name : typeof e}`;
  }
}

describe('ux-flow security hardening regressions', () => {
  describe('proof.ts object boundary and TOCTOU hardening', () => {
    it('throws FlowError PROOF_FORMAT for null or non-object encodeProof input', () => {
      expect(catchFlowCode(() => encodeProof(null as unknown as Proof))).toBe('PROOF_FORMAT');
      expect(catchFlowCode(() => encodeProof([] as unknown as Proof))).toBe('PROOF_FORMAT');
    });

    it('snapshots Proof properties once so mutating getters cannot inject JSON or bypass checks', () => {
      let nonceReads = 0;
      const evilProof: Proof = {
        get nonce() {
          nonceReads += 1;
          return nonceReads === 1 ? NONCE1 : `${NONCE1}","injected":1,"x":"`;
        },
        chainId: 8453,
        txHash: TX1,
      };
      const encoded = encodeProof(evilProof);
      expect(nonceReads).toBe(1);
      expect(decodeProof(encoded)).toEqual({ nonce: NONCE1, chainId: 8453, txHash: TX1 });

      const throwingProof: Proof = {
        get nonce(): string {
          throw new Error('boom');
        },
        chainId: 8453,
        txHash: TX1,
      };
      expect(catchFlowCode(() => encodeProof(throwingProof))).toBe('PROOF_FORMAT');
    });
  });

  describe('ret.ts fail-closed boundary hardening', () => {
    const validCode = encodeProof({ nonce: NONCE1, chainId: 8453, txHash: TX1 });

    it('throws FlowError BAD_RETURN instead of TypeError when path is not a string', () => {
      expect(catchFlowCode(() => buildReturnUrl('https://shop.example', validCode, null as unknown as string))).toBe(
        'BAD_RETURN',
      );
      expect(catchFlowCode(() => buildReturnUrl('https://shop.example', validCode, 123 as unknown as string))).toBe(
        'BAD_RETURN',
      );
    });

    it('fails closed in isAllowedReturn on null invoice or throwing returnOrigin getter', () => {
      expect(isAllowedReturn(null as unknown as ReturnInvoice, 'https://shop.example/done')).toBe(false);
      const throwingInv: ReturnInvoice = {
        get returnOrigin(): string {
          throw new Error('trap');
        },
      };
      expect(isAllowedReturn(throwingInv, 'https://shop.example/done')).toBe(false);
    });

    it('fails closed in verifyProofOffline on null, non-string txHash, or throwing getters', () => {
      expect(verifyProofOffline(validCode, null as unknown as ExpectedProof)).toEqual({
        ok: false,
        error: 'MISMATCH',
      });
      expect(
        verifyProofOffline(validCode, {
          nonce: NONCE1,
          chainId: 8453,
          txHash: 123 as unknown as string,
        }),
      ).toEqual({ ok: false, error: 'MISMATCH' });

      const throwingExpected: ExpectedProof = {
        nonce: NONCE1,
        chainId: 8453,
        get txHash(): string {
          throw new Error('expected getter trap');
        },
      };
      expect(verifyProofOffline(validCode, throwingExpected)).toEqual({
        ok: false,
        error: 'MISMATCH',
      });
    });

    it('snapshots SignedReturnState fields once in checkSignedReturn', () => {
      let originReads = 0;
      let nonceReads = 0;
      let signedText = '';
      const evilState: SignedReturnState = {
        get returnOrigin() {
          originReads += 1;
          return originReads === 1 ? 'https://shop.example' : 'https://evil.example';
        },
        get nonce() {
          nonceReads += 1;
          return nonceReads === 1 ? NONCE1 : 'b'.repeat(32);
        },
        signature: 'AQ',
      };
      expect(
        checkSignedReturn(evilState, (msg) => {
          signedText = new TextDecoder().decode(msg);
          return true;
        }),
      ).toBe(true);
      expect(originReads).toBe(1);
      expect(nonceReads).toBe(1);
      expect(signedText).toBe(`ghostpay-return-v1\nhttps://shop.example\n${NONCE1}`);
    });
  });

  describe('reconcile.ts sparse-array and getter TOCTOU hardening', () => {
    it('rejects null or malformed assert* inputs with FlowError', () => {
      expect(catchFlowCode(() => assertInvoice(null as unknown as Invoice))).toBe('BAD_INVOICE');
      expect(catchFlowCode(() => assertTransfer(null as unknown as Transfer))).toBe('BAD_TX_HASH');
      expect(catchFlowCode(() => assertTolerance(null as unknown as Tolerance))).toBe('BAD_TOLERANCE');
    });

    it('rejects sparse arrays in invoices, transfers, and inv.txs with FlowError', () => {
      const sparseInv = new Array<Invoice>(1);
      expect(catchFlowCode(() => reconcile(sparseInv, []))).toBe('BAD_INVOICE');

      const sparseTx = new Array<Transfer>(1);
      expect(catchFlowCode(() => reconcile([makeInv()], sparseTx))).toBe('BAD_TX_HASH');

      const sparseTxsInv: Invoice = {
        ...makeInv(),
        txs: new Array<string>(1),
      };
      expect(catchFlowCode(() => assertInvoice(sparseTxsInv))).toBe('BAD_INVOICE');
    });

    it('snapshots getter-backed Proof objects and catches getter throws in confirm()', () => {
      let txReads = 0;
      const evilProofObj: Proof = {
        nonce: NONCE1,
        chainId: 8453,
        get txHash() {
          txReads += 1;
          return txReads === 1 ? TX1 : '0x' + '2'.repeat(64);
        },
      };
      const res = confirm([makeInv()], evilProofObj, [makeTx()]);
      expect(txReads).toBe(1);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.invoices[0]?.confirmedTx).toBe(TX1);
      }

      const throwingProofObj: Proof = {
        nonce: NONCE1,
        chainId: 8453,
        get txHash(): string {
          throw new Error('proof getter trap');
        },
      };
      expect(confirm([makeInv()], throwingProofObj, [makeTx()])).toEqual({
        ok: false,
        error: 'BAD_PROOF',
      });
    });

    it('blocks Invoice.txs getter TOCTOU and catches throwing array element getters', () => {
      let txsReads = 0;
      const toctouInv: Invoice = {
        ...makeInv(),
        get txs(): readonly string[] {
          txsReads += 1;
          return txsReads === 1 ? [] : (null as unknown as readonly string[]);
        },
      };
      assertInvoice(toctouInv);
      expect(txsReads).toBe(1);

      const throwingTxsArray: string[] = [];
      Object.defineProperty(throwingTxsArray, 0, {
        get() {
          throw new Error('elem trap');
        },
        enumerable: true,
      });
      const badArrInv: Invoice = { ...makeInv(), txs: throwingTxsArray };
      expect(catchFlowCode(() => assertInvoice(badArrInv))).toBe('BAD_INVOICE');

      const throwingInvList: Invoice[] = [];
      Object.defineProperty(throwingInvList, 0, {
        get() {
          throw new Error('inv list elem trap');
        },
        enumerable: true,
      });
      expect(catchFlowCode(() => reconcile(throwingInvList, []))).toBe('BAD_INVOICE');
    });

    it('throws FlowError instead of raw errors when event or invoice getters throw in transition()', () => {
      const throwingEvent = {
        type: 'suggest',
        get txHash(): string {
          throw new Error('ev trap');
        },
      } as unknown as InvoiceEvent;
      expect(catchFlowCode(() => transition(makeInv(), throwingEvent))).toBe('INVALID_TRANSITION');

      const nullProtoType = Object.create(null) as unknown;
      expect(
        catchFlowCode(() => transition(makeInv(), { type: nullProtoType } as unknown as InvoiceEvent)),
      ).toBe('INVALID_TRANSITION');

      const throwingToStringType = {
        toString() {
          throw new Error('toString trap');
        },
      };
      expect(
        catchFlowCode(() => transition(makeInv(), { type: throwingToStringType } as unknown as InvoiceEvent)),
      ).toBe('INVALID_TRANSITION');
    });
  });

  describe('undo.ts clock, type coercion, overflow, and restore hardening', () => {
    it('rejects non-function clock and non-plain UndoOptions cleanly with FlowError', () => {
      expect(catchFlowCode(() => new UndoQueue(null as unknown as () => number))).toBe('BAD_CLOCK');
      expect(catchFlowCode(() => new UndoQueue(() => 1000, null as unknown as UndoOptions))).toBe('BAD_OPTION');
      expect(catchFlowCode(() => new UndoQueue(() => 1000, [] as unknown as UndoOptions))).toBe('BAD_OPTION');
      expect(
        catchFlowCode(() => new UndoQueue(() => 1000, { minDelayMs: null as unknown as number })),
      ).toBe('BAD_OPTION');
      expect(
        catchFlowCode(() => new UndoQueue(() => 1000, { maxDelayMs: null as unknown as number })),
      ).toBe('BAD_OPTION');
      expect(
        catchFlowCode(() => new UndoQueue(() => 1000, { maxPending: null as unknown as number })),
      ).toBe('BAD_OPTION');
    });

    it('rejects non-string id/kind in submit() and markExecuted() instead of regex-coercing numbers', () => {
      let t = 1000;
      const q = new UndoQueue(() => t);
      expect(catchFlowCode(() => q.submit(null as unknown as SubmitInput))).toBe('BAD_CHANGE');
      expect(
        catchFlowCode(() =>
          q.submit({
            id: 12345 as unknown as string,
            kind: 'limit',
            summary: 'ok',
            payload: '{}',
            delayMs: 2000,
          }),
        ),
      ).toBe('BAD_CHANGE');
      expect(
        catchFlowCode(() =>
          q.submit({
            id: 'chg_1',
            kind: 123 as unknown as string,
            summary: 'ok',
            payload: '{}',
            delayMs: 2000,
          }),
        ),
      ).toBe('BAD_CHANGE');

      q.submit({ id: 'chg_1', kind: 'limit', summary: 'ok', payload: '{}', delayMs: 2000 });
      t = 3000;
      q.activate('chg_1');
      expect(catchFlowCode(() => q.markExecuted('chg_1', 999 as unknown as string))).toBe('INVALID_TRANSITION');
      expect(catchFlowCode(() => q.markExecuted(999 as unknown as string, 'tx_1'))).toBe('INVALID_TRANSITION');
    });

    it('rejects now + delayMs exceeding Number.MAX_SAFE_INTEGER', () => {
      const q = new UndoQueue(() => Number.MAX_SAFE_INTEGER - 10, { maxDelayMs: 100_000 });
      expect(
        catchFlowCode(() =>
          q.submit({
            id: 'chg_overflow',
            kind: 'limit',
            summary: 'ok',
            payload: '{}',
            delayMs: 2000,
          }),
        ),
      ).toBe('BAD_CHANGE');
    });

    it('enforces single-read restore, sparse rejection, throwing array elements, and status timestamp invariants', () => {
      const q = new UndoQueue(() => 1000);
      expect(catchFlowCode(() => UndoQueue.restore(() => 1000, { lastNow: 1000, items: new Array(1) }))).toBe(
        'BAD_SNAPSHOT',
      );

      const throwingItems: unknown[] = [];
      Object.defineProperty(throwingItems, 0, {
        get() {
          throw new Error('snapshot elem trap');
        },
        enumerable: true,
      });
      expect(
        catchFlowCode(() => UndoQueue.restore(() => 1000, { lastNow: 1000, items: throwingItems })),
      ).toBe('BAD_SNAPSHOT');

      let statusReads = 0;
      const mutatingItem = {
        id: 'chg_1',
        kind: 'limit',
        summary: 'ok',
        payload: '{}',
        createdAt: 1000,
        activatesAt: 5000,
        get status() {
          statusReads += 1;
          return statusReads === 1 ? 'pending' : 'executed';
        },
      };
      expect(
        catchFlowCode(() => UndoQueue.restore(() => 1000, { lastNow: 1000, items: [mutatingItem] })),
      ).toBe('BAD_SNAPSHOT');

      const badCancelledAt = {
        id: 'chg_2',
        kind: 'limit',
        summary: 'ok',
        payload: '{}',
        createdAt: 1000,
        activatesAt: 5000,
        status: 'cancelled',
        cancelledAt: 999,
      };
      expect(
        catchFlowCode(() => UndoQueue.restore(() => 1000, { lastNow: 1000, items: [badCancelledAt] })),
      ).toBe('BAD_SNAPSHOT');

      const equalCancelledAt = {
        id: 'chg_2b',
        kind: 'limit',
        summary: 'ok',
        payload: '{}',
        createdAt: 1000,
        activatesAt: 5000,
        status: 'cancelled',
        cancelledAt: 5000,
      };
      expect(
        catchFlowCode(() => UndoQueue.restore(() => 1000, { lastNow: 1000, items: [equalCancelledAt] })),
      ).toBe('BAD_SNAPSHOT');

      const badActivatedAt = {
        id: 'chg_3',
        kind: 'limit',
        summary: 'ok',
        payload: '{}',
        createdAt: 1000,
        activatesAt: 5000,
        status: 'activated',
        activatedAt: 4999,
      };
      expect(
        catchFlowCode(() => UndoQueue.restore(() => 1000, { lastNow: 5000, items: [badActivatedAt] })),
      ).toBe('BAD_SNAPSHOT');
      expect(q.list()).toEqual([]);
    });
  });
});
