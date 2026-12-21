import { describe, expect, it, vi } from 'vitest';
import {
  bindReceiptToInvoice, parseVerifiedReceipt, receiptJson, signReceipt, SignedReceiptError,
  validateReceiptPayload, verifyReceipt, type ReceiptInvoiceBinding,
} from './receipts.js';
import { C10_BINDING, C10_FIELDS, C10_KEY, C10_PAYLOAD, C10_RECEIPT } from './receipts.c10.testutil.js';

describe('C10 signed receipt data boundaries', () => {
  it('refuses an accessor that presents different invoice digests to verification and binding', () => {
    const otherDigest = `0x${'d'.repeat(64)}`;
    let reads = 0;
    const input = { ...C10_RECEIPT };
    Object.defineProperty(input, 'invoiceDigest', {
      enumerable: true, get: () => ++reads === 1 ? C10_FIELDS.invoiceDigest : otherDigest,
    });
    expect(() => bindReceiptToInvoice(input, { ...C10_BINDING, invoiceDigest: otherDigest }))
      .toThrow(expect.objectContaining({ code: 'SIGNATURE' }));
    expect(reads).toBe(0);
  });

  it.each(Object.keys(C10_RECEIPT))('does not invoke a receipt getter for %s', (key) => {
    const getter = vi.fn(() => Reflect.get(C10_RECEIPT, key) as unknown);
    const input = { ...C10_RECEIPT };
    Object.defineProperty(input, key, { enumerable: true, get: getter });
    expect(verifyReceipt(input)).toBe(false);
    expect(() => receiptJson(input)).toThrow(expect.objectContaining({ code: 'EXPORT_INVALID' }));
    expect(getter).not.toHaveBeenCalled();
  });

  it('refuses payload accessors before signing and does not expose their error text', () => {
    const getter = vi.fn(() => { throw new Error('synthetic-private-marker'); });
    const input = { ...C10_FIELDS };
    Object.defineProperty(input, 'amountMinorUnits', { enumerable: true, get: getter });
    expect(() => signReceipt(input, C10_KEY)).toThrow(expect.objectContaining({ code: 'SCHEMA' }));
    expect(getter).not.toHaveBeenCalled();
  });

  it('validates payload data properties without executing accessors', () => {
    const getter = vi.fn(() => C10_PAYLOAD.amountMinorUnits);
    const input = { ...C10_PAYLOAD };
    Object.defineProperty(input, 'amountMinorUnits', { enumerable: true, get: getter });
    expect(() => validateReceiptPayload(input)).toThrow(SignedReceiptError);
    expect(getter).not.toHaveBeenCalled();
  });

  it('retains detached immutable evidence after the caller changes a verified input', () => {
    const input = { ...C10_RECEIPT };
    const bound = bindReceiptToInvoice(input, C10_BINDING);
    input.amountMinorUnits = '999';
    input.signature = '0'.repeat(128);
    expect(bound.receipt).toEqual(C10_RECEIPT);
    expect(bound.receipt).not.toBe(input);
    expect(Object.isFrozen(bound.receipt)).toBe(true);
    expect(verifyReceipt(bound.receipt)).toBe(true);
  });

  it('does not let a binding getter mutate evidence after its signature was checked', () => {
    const input = { ...C10_RECEIPT };
    const getter = vi.fn(() => { input.amountMinorUnits = '999'; return C10_FIELDS.invoiceDigest; });
    const binding = { ...C10_BINDING, amountMinorUnits: '999' };
    Object.defineProperty(binding, 'invoiceDigest', { enumerable: true, get: getter });
    expect(() => bindReceiptToInvoice(input, binding)).toThrow(SignedReceiptError);
    expect(getter).not.toHaveBeenCalled();
    expect(input).toEqual(C10_RECEIPT);
  });

  it.each([1, 'true', {}, []])('requires a boolean invoice signature result, not %j', (value) => {
    const binding = { ...C10_BINDING, invoiceSignatureValid: value } as unknown as ReceiptInvoiceBinding;
    expect(() => bindReceiptToInvoice(C10_RECEIPT, binding))
      .toThrow(expect.objectContaining({ code: 'SIGNER_MISMATCH' }));
  });

  it('exports exactly the verified data when source properties are nonenumerable', () => {
    const input = { ...C10_RECEIPT };
    Object.defineProperty(input, 'invoiceDigest', { value: C10_FIELDS.invoiceDigest, enumerable: false });
    expect(parseVerifiedReceipt(receiptJson(input))).toEqual(C10_RECEIPT);
  });

  it('uses descriptor values rather than proxy property reads when taking its snapshot', () => {
    const propertyRead = vi.fn(() => { throw new Error('synthetic-private-marker'); });
    const input = new Proxy({ ...C10_RECEIPT }, { get: propertyRead });
    expect(bindReceiptToInvoice(input, C10_BINDING).receipt).toEqual(C10_RECEIPT);
    expect(parseVerifiedReceipt(receiptJson(input))).toEqual(C10_RECEIPT);
    expect(propertyRead).not.toHaveBeenCalled();
  });

  it('contains reflection failures without including caller-provided details', () => {
    const input = new Proxy({ ...C10_PAYLOAD }, {
      ownKeys: () => { throw new Error('synthetic-private-marker'); },
    });
    expect(() => validateReceiptPayload(input)).toThrow(expect.objectContaining({ code: 'SCHEMA' }));
    expect(verifyReceipt(input)).toBe(false);
  });

  it('replaces a caller-supplied receipt error from reflection with a local diagnostic', () => {
    const external = new SignedReceiptError('SCHEMA', { name: 'synthetic-private-marker' });
    external.message = 'synthetic-private-marker';
    const input = new Proxy({ ...C10_PAYLOAD }, {
      ownKeys: () => { throw external; },
    });
    expect(() => validateReceiptPayload(input)).toThrow(expect.objectContaining({
      code: 'SCHEMA',
      values: { name: 'Receipt payload' },
      message: 'Receipt validation failed (SCHEMA).',
    }));
  });

  it('does not inspect an arbitrary thrown object while containing reflection errors', () => {
    const external = new Proxy(new Error('synthetic-private-marker'), {
      getPrototypeOf: () => { throw new Error('synthetic-private-marker'); },
    });
    const input = new Proxy({ ...C10_PAYLOAD }, {
      ownKeys: () => { throw external; },
    });
    expect(() => validateReceiptPayload(input)).toThrow(expect.objectContaining({
      code: 'SCHEMA',
      values: { name: 'Receipt payload' },
      message: 'Receipt validation failed (SCHEMA).',
    }));
  });

  it('reports invalid curve points with the receipt error contract', () => {
    expect(() => validateReceiptPayload({ ...C10_PAYLOAD, signerPublicKey: `02${'f'.repeat(64)}` }))
      .toThrow(expect.objectContaining({ code: 'SIGNER_KEY' }));
  });

  it('preserves null-prototype records and the established signed vector', () => {
    const input = Object.assign(Object.create(null) as Record<string, unknown>, C10_RECEIPT);
    expect(bindReceiptToInvoice(input, C10_BINDING).receipt).toEqual(C10_RECEIPT);
    expect(signReceipt(C10_FIELDS, C10_KEY)).toEqual(C10_RECEIPT);
  });

  it('preserves the existing plain full-payload signing input while deriving its own signer and version', () => {
    expect(signReceipt(C10_PAYLOAD, C10_KEY)).toEqual(C10_RECEIPT);
    const fieldsWithMetadata = { ...C10_FIELDS, version: 9, signerPublicKey: 'ignored-public-metadata' };
    expect(signReceipt(fieldsWithMetadata, C10_KEY)).toEqual(C10_RECEIPT);
  });
});
