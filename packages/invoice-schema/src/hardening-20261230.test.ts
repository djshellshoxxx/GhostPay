import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { JsonParseError } from './errors.js';
import { canonicalize } from './json.js';
import {
  receiptDigest,
  signReceipt,
  SignedReceiptError,
  validateReceiptPayload,
  verifyReceipt,
  type ReceiptPayload,
} from './receipts.js';

const KEY = Uint8Array.from([...new Array<number>(31).fill(0), 7]);

describe('invoice-schema receipt time and canonicalize DAG bounds', () => {
  it('caps issuedAt at 9999-12-31T23:59:59Z in signReceipt while keeping read/verify permissive (P12F-019)', () => {
    const fields = {
      invoiceDigest: `0x${'a'.repeat(64)}`,
      chainId: 84532,
      txHash: `0x${'b'.repeat(64)}`,
      stealthAddress: `0x${'c'.repeat(40)}`,
      asset: 'native' as const,
      amountMinorUnits: '1000',
      issuedAt: 253_402_300_799,
    };
    expect(signReceipt(fields, KEY).issuedAt).toBe(253_402_300_799);
    expect(() => signReceipt({ ...fields, issuedAt: 253_402_300_800 }, KEY)).toThrow(SignedReceiptError);
    expect(() => signReceipt({ ...fields, issuedAt: 253_402_300_800 }, KEY)).toThrow(
      expect.objectContaining({ code: 'ISSUE_TIME' }),
    );

    const signerPublicKey = bytesToHex(secp256k1.getPublicKey(KEY, true));
    for (const issuedAt of [253_402_300_800, 9_000_000_000_000]) {
      const payload: ReceiptPayload = { ...fields, version: 1, signerPublicKey, issuedAt };
      const external = {
        ...payload,
        signature: bytesToHex(secp256k1.sign(receiptDigest(payload), KEY, { prehash: false, lowS: true })),
      };
      expect(validateReceiptPayload(payload).issuedAt).toBe(issuedAt);
      expect(verifyReceipt(external)).toBe(true);
    }
  });

  it('rejects DAG exponential blowups in canonicalize', () => {
    // 196,607 visited nodes at depth 17: over the node budget, far under the depth limit.
    let dag: unknown = { leaf: 1 };
    for (let i = 0; i < 16; i++) dag = [dag, dag];
    expect(() => canonicalize(dag)).toThrow(JsonParseError);
  });

  it('allows exactly 100,000 visited nodes and rejects one more', () => {
    const zeros = (count: number): number[] => new Array<number>(count).fill(0);
    // The array itself is one node.
    expect(canonicalize(zeros(99_999))).toBe(`[${zeros(99_999).join(',')}]`);
    expect(() => canonicalize(zeros(100_000))).toThrow(JsonParseError);
  });
});
