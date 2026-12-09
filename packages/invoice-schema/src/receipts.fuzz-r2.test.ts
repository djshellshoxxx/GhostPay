import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { InvoiceError } from './errors.js';
import {
  SignedReceiptError,
  bindReceiptToInvoice,
  canonicalReceiptPayload,
  parseVerifiedReceipt,
  receiptDigest,
  receiptJson,
  signReceipt,
  validateReceiptPayload,
  type ReceiptInvoiceBinding,
  type ReceiptPayload,
  type SignedReceipt,
} from './receipts.js';
import {
  allPaths,
  assertNoPollution,
  editTree,
  rawJson,
  replaceFirst,
  textMutation,
  treeEdit,
  within,
  HOSTILE_STRINGS,
} from './fuzz-r2.testutil.js';

const KEY = Uint8Array.from([...new Array<number>(31).fill(0), 7]);
const OTHER_KEY = Uint8Array.from([...new Array<number>(31).fill(0), 8]);
const FIELDS = {
  invoiceDigest: `0x${'a'.repeat(64)}`, chainId: 84532, txHash: `0x${'b'.repeat(64)}`,
  stealthAddress: `0x${'c'.repeat(40)}`, asset: `0x${'d'.repeat(40)}`, amountMinorUnits: '1000', issuedAt: 1_800_000_000,
};
const SIGNED: SignedReceipt = signReceipt(FIELDS, KEY);
const OTHER: SignedReceipt = signReceipt({ ...FIELDS, amountMinorUnits: '7' }, OTHER_KEY);
const JSON_TEXT = receiptJson(SIGNED);
const PAYLOAD: ReceiptPayload = { ...FIELDS, version: 1, signerPublicKey: SIGNED.signerPublicKey };
const RECEIPT_ERRORS = [SignedReceiptError, InvoiceError] as const;

/** Successful parse must be a fixed point of the package's own exporter. */
function assertRoundTrip(r: SignedReceipt): void {
  const again = receiptJson(r);
  expect(parseVerifiedReceipt(again)).toEqual(r);
  expect(receiptJson(parseVerifiedReceipt(again))).toBe(again);
}

describe('receipts fuzz round 2', () => {
  it('regression: an off-curve or bad-prefix signer key is a typed SIGNER_KEY error, not a raw curve Error', () => {
    for (const k of ['02' + 'f'.repeat(64), '04' + '1'.repeat(64), '00' + '0'.repeat(64), '05' + '1'.repeat(64)]) {
      const bad = { ...PAYLOAD, signerPublicKey: k };
      for (const fn of [validateReceiptPayload, canonicalReceiptPayload, receiptDigest] as const) {
        expect(() => fn(bad)).toThrow(SignedReceiptError);
        expect(() => fn(bad)).toThrow(expect.objectContaining({ code: 'SIGNER_KEY' }));
      }
    }
  });

  it('validateReceiptPayload: random 66-hex signer keys are a valid point or SIGNER_KEY', () => {
    const hex = fc.string({ unit: fc.constantFrom(...'0123456789abcdef'.split('')), minLength: 64, maxLength: 64 });
    fc.assert(
      fc.property(fc.constantFrom('00', '01', '02', '03', '04', '05', 'ff'), hex, (prefix, body) => {
        const out = within(() => validateReceiptPayload({ ...PAYLOAD, signerPublicKey: prefix + body }), [SignedReceiptError]);
        if (out.ok) expect(['02', '03']).toContain(prefix);
        else expect(out.error).toMatchObject({ code: 'SIGNER_KEY' });
      }),
      { seed: 0x5ec6, numRuns: 300 },
    );
  });

  it('regression: accessor fields are read once, so validated output cannot differ from what was checked', () => {
    let reads = 0;
    const tricky = { ...PAYLOAD } as Record<string, unknown>;
    Object.defineProperty(tricky, 'chainId', {
      enumerable: true,
      get: () => (reads++ < 2 ? PAYLOAD.chainId : 'evil'),
    });
    const out = within(() => canonicalReceiptPayload(tricky as unknown as ReceiptPayload), [SignedReceiptError]);
    if (out.ok) expect(out.value).toBe(canonicalReceiptPayload(PAYLOAD));
  });

  it('validateReceiptPayload: field-level type confusion returns a valid equal copy or a SignedReceiptError', () => {
    const paths = allPaths(PAYLOAD);
    fc.assert(
      fc.property(fc.nat(), treeEdit, (pi, edit) => {
        const mutated = editTree(PAYLOAD, paths[pi % paths.length] as (string | number)[], edit);
        const out = within(() => validateReceiptPayload(mutated), [SignedReceiptError]);
        if (out.ok) {
          expect(out.value).toEqual(mutated);
          expect(validateReceiptPayload(out.value)).toEqual(out.value);
        }
      }),
      { seed: 0x5ec1, numRuns: 600 },
    );
    assertNoPollution();
  });

  it('parseVerifiedReceipt: tree mutations of a signed export re-serialised in sorted order', () => {
    const tree = JSON.parse(JSON_TEXT) as unknown;
    const paths = allPaths(tree);
    fc.assert(
      fc.property(fc.nat(), treeEdit, (pi, edit) => {
        const text = rawJson(editTree(tree, paths[pi % paths.length] as (string | number)[], edit));
        const out = within(() => parseVerifiedReceipt(text), RECEIPT_ERRORS);
        if (out.ok) {
          // A mutated payload can only be accepted if the signature still covers it, i.e. it is the original.
          expect(out.value).toEqual(SIGNED);
          assertRoundTrip(out.value);
        }
      }),
      { seed: 0x5ec2, numRuns: 500 },
    );
    assertNoPollution();
  });

  it('parseVerifiedReceipt: text mutations (dup/proto keys, numbers, truncation, splices, nesting)', () => {
    fc.assert(
      fc.property(textMutation, (mutate) => {
        const text = mutate(JSON_TEXT);
        const out = within(() => parseVerifiedReceipt(text), RECEIPT_ERRORS);
        if (out.ok) {
          expect(out.value).toEqual(SIGNED);
          assertRoundTrip(out.value);
        }
      }),
      { seed: 0x5ec3, numRuns: 500 },
    );
    // Formatting whitespace is accepted (parse is not canonical-only) but must not change the value.
    expect(parseVerifiedReceipt(JSON.stringify(JSON.parse(JSON_TEXT), null, 2))).toEqual(SIGNED);
    assertNoPollution();
  });

  it('parseVerifiedReceipt: arbitrary strings and size limits', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 400 }), (s) => {
        expect(within(() => parseVerifiedReceipt(s), RECEIPT_ERRORS).ok).toBe(false);
      }),
      { seed: 0x5ec4, numRuns: 300 },
    );
    // 65 536 bytes of multibyte padding inside a valid document exceeds the byte limit before parsing.
    const big = replaceFirst(JSON_TEXT, '{', `{${' '.repeat(65_536)}`);
    const r = within(() => parseVerifiedReceipt(big), [SignedReceiptError]);
    expect(r.ok).toBe(false);
    expect(within(() => parseVerifiedReceipt('é'.repeat(32_769)), [SignedReceiptError]).ok).toBe(false);
  });

  it('bindReceiptToInvoice: hostile bindings and receipts return a consistent binding or a SignedReceiptError', () => {
    const base: ReceiptInvoiceBinding = {
      invoiceDigest: FIELDS.invoiceDigest, chainId: FIELDS.chainId, asset: FIELDS.asset,
      amountMinorUnits: FIELDS.amountMinorUnits, invoiceSignerPublicKey: SIGNED.signerPublicKey,
      invoiceSignatureValid: true,
    };
    const str = fc.oneof(
      fc.constantFrom(...HOSTILE_STRINGS),
      fc.constantFrom(
        FIELDS.invoiceDigest.toUpperCase().replace('0X', '0x'), FIELDS.asset.toUpperCase().replace('0X', '0x'),
        ` ${SIGNED.signerPublicKey.toUpperCase()} `, OTHER.signerPublicKey, SIGNED.signerPublicKey, FIELDS.txHash,
        FIELDS.stealthAddress, '1000', '01000',
      ),
    );
    const binding = fc.record(
      {
        invoiceDigest: str, chainId: fc.constantFrom(84532, 1, 0, -1, Number.NaN), asset: str, amountMinorUnits: str,
        invoiceSignerPublicKey: str, invoiceSignatureValid: fc.boolean(), trustedSignerPublicKey: str, txHash: str,
        stealthAddress: str,
      },
      { requiredKeys: [] },
    );
    const receipt = fc.constantFrom<unknown>(SIGNED, OTHER, { ...SIGNED, chainId: 1 }, null, {}, [], 'x', {
      ...SIGNED,
      signature: OTHER.signature,
    });
    fc.assert(
      fc.property(receipt, binding, (rcpt, over) => {
        const b: ReceiptInvoiceBinding = { ...base, ...over };
        const out = within(() => bindReceiptToInvoice(rcpt, b), [SignedReceiptError]);
        if (!out.ok) return;
        const r = out.value.receipt;
        expect(r.invoiceDigest).toBe(b.invoiceDigest.toLowerCase());
        expect(r.chainId).toBe(b.chainId);
        expect(r.asset).toBe(b.asset.toLowerCase());
        expect(r.amountMinorUnits).toBe(b.amountMinorUnits);
        if (b.trustedSignerPublicKey !== undefined) {
          expect(out.value.signerMatch).toBe('explicitly-trusted-key');
          expect(r.signerPublicKey).toBe(b.trustedSignerPublicKey.trim().toLowerCase());
        } else {
          expect(out.value.signerMatch).toBe('invoice-signing-key');
          expect(b.invoiceSignatureValid).toBe(true);
          expect(r.signerPublicKey).toBe(b.invoiceSignerPublicKey.toLowerCase());
        }
      }),
      { seed: 0x5ec5, numRuns: 600 },
    );
  });
});

/** A signed receipt whose amount reads as the signed value only on the first read, then as `later`. */
function amountFlipper(later: string): { receipt: SignedReceipt; reads: () => number } {
  let n = 0;
  const receipt = { ...SIGNED } as Record<string, unknown>;
  Object.defineProperty(receipt, 'amountMinorUnits', { enumerable: true, configurable: true, get: () => (n++ < 1 ? SIGNED.amountMinorUnits : later) });
  return { receipt: receipt as unknown as SignedReceipt, reads: () => n };
}

describe('receipts: the verified snapshot is what callers get (accessors in-process only)', () => {
  const binding = (amountMinorUnits: string): ReceiptInvoiceBinding => ({
    invoiceDigest: FIELDS.invoiceDigest, chainId: FIELDS.chainId, asset: FIELDS.asset, amountMinorUnits,
    invoiceSignerPublicKey: SIGNED.signerPublicKey, invoiceSignatureValid: true,
  });

  it('bindReceiptToInvoice refuses an amount the signature does not cover', () => {
    const { receipt } = amountFlipper('999999');
    let error: unknown;
    try { bindReceiptToInvoice(receipt, binding('999999')); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(SignedReceiptError);
    expect((error as SignedReceiptError).code).toBe('RECEIPT_AMOUNT_MISMATCH');
  });

  it('bindReceiptToInvoice returns the verified values, not the caller object', () => {
    const { receipt, reads } = amountFlipper('999999');
    const bound = bindReceiptToInvoice(receipt, binding('1000'));
    expect(reads()).toBe(1);
    expect(bound.receipt).not.toBe(receipt);
    expect(Object.getOwnPropertyDescriptor(bound.receipt, 'amountMinorUnits')).toMatchObject({ value: '1000', writable: true });
    expect(bound.receipt).toEqual(SIGNED);
  });

  it('receiptJson exports the verified amount', () => {
    const { receipt } = amountFlipper('999999');
    expect(receiptJson(receipt)).toBe(JSON_TEXT);
  });

  it('verifyReceipt reads the signature once', () => {
    let n = 0;
    const receipt = { ...SIGNED } as Record<string, unknown>;
    Object.defineProperty(receipt, 'signature', { enumerable: true, get: () => { n++; return SIGNED.signature; } });
    expect(bindReceiptToInvoice(receipt, binding('1000')).receipt).toEqual(SIGNED);
    expect(n).toBe(1);
  });
});
