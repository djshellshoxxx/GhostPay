import { describe, expect, it } from 'vitest';
import { JsonParseError, canonicalize } from './json.js';
import { SignedReceiptError, validateReceiptPayload } from './receipts.js';

describe('invoice-schema receipt time and canonicalize DAG bounds', () => {
  it('rejects receipt issuedAt past MAX_INVOICE_TIME (9999-12-31T23:59:59Z)', () => {
    const base = {
      version: 1 as const,
      invoiceDigest: `0x${'a'.repeat(64)}`,
      chainId: 84532,
      txHash: `0x${'b'.repeat(64)}`,
      stealthAddress: `0x${'c'.repeat(40)}`,
      asset: 'native' as const,
      amountMinorUnits: '1000',
      issuedAt: 253_402_300_799,
      signerPublicKey: '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc',
    };
    expect(validateReceiptPayload(base).issuedAt).toBe(253_402_300_799);
    expect(() => validateReceiptPayload({ ...base, issuedAt: 253_402_300_800 })).toThrow(SignedReceiptError);
  });

  it('rejects DAG exponential blowups in canonicalize', () => {
    let dag: unknown = { leaf: 1 };
    for (let i = 0; i < 16; i++) dag = [dag, dag];
    expect(() => canonicalize(dag)).toThrow(JsonParseError);
  });
});
