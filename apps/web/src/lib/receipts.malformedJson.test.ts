// A receipt file that is not strict JSON is reported through the receipt catalog (receipt.validation.malformed),
// like every other receipt failure, never as an untranslated invoice-schema JSON error.
import { describe, expect, it } from 'vitest';
import { LocalizedTypeError } from './errors';
import { parseVerifiedReceipt } from './receipts';

describe('receipt import: malformed JSON', () => {
  it.each(['', '{', '{"payload":', 'not json', '{"a":1,"a":2}', '[1,2', '1e400', '﻿{}'])('%j is a localized malformed-receipt error', (text) => {
    let error: unknown;
    try { parseVerifiedReceipt(text); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(LocalizedTypeError);
    expect((error as LocalizedTypeError).translation).toEqual({ key: 'receipt.validation.malformed' });
  });
});
