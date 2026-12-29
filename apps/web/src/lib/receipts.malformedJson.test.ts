// A receipt file that is not strict JSON is reported through the receipt catalog (receipt.validation.malformed),
// like every other receipt failure, never as an untranslated invoice-schema JSON error.
import { describe, expect, it } from 'vitest';
import { LocalizedTypeError } from './errors';
import { MAX_RECEIPT_JSON_BYTES, parseVerifiedReceipt, validateReceiptPayload } from './receipts';

describe('receipt import: malformed JSON', () => {
  it.each(['', '{', '{"payload":', 'not json', '{"a":1,"a":2}', '[1,2', '1e400', '﻿{}'])('%j is a localized malformed-receipt error', (text) => {
    let error: unknown;
    try { parseVerifiedReceipt(text); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(LocalizedTypeError);
    expect((error as LocalizedTypeError).translation).toEqual({ key: 'receipt.validation.malformed' });
  });
});

describe('receipt import: the malformed mapping does not mask other receipt errors', () => {
  it('an oversized receipt keeps its own receipt.validation.fileLarge key', () => {
    let error: unknown;
    try { parseVerifiedReceipt(`{"x":"${'a'.repeat(MAX_RECEIPT_JSON_BYTES)}"}`); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(LocalizedTypeError);
    expect((error as LocalizedTypeError).translation).toEqual({ key: 'receipt.validation.fileLarge' });
  });

  it('a receipt validation code from the shared codec still maps by its own code, not to malformed', () => {
    let error: unknown;
    try { validateReceiptPayload('not an object'); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(LocalizedTypeError);
    expect((error as LocalizedTypeError).translation).toMatchObject({ key: 'receipt.error.object' });
  });
});
