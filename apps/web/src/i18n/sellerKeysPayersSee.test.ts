import { describe, expect, it } from 'vitest';
import { defaultCatalogLoader, shippedCatalogs, SOURCE_CATALOG } from './catalog';

// Seller keys shows this hint under the bare signing key, with no sentence before it. The move to catalog keys dropped
// its subject, so every catalog opened mid-quotation with the message payers see.
const KEY = 'sellerKeys.payersSee';

describe('signing-key hint on Seller keys', () => {
  it('names who sees the quoted message in every shipped catalog instead of opening with the quotation', async () => {
    expect(SOURCE_CATALOG.messages[KEY]).toMatch(/^Payers see “signature matches key …”\. /);
    expect(shippedCatalogs()).toEqual(['en', 'ar', 'es', 'ja']);
    for (const locale of shippedCatalogs()) {
      const text = (await defaultCatalogLoader(locale))?.messages[KEY] ?? '';
      expect(text, locale).toMatch(/[“«「]/);
      expect(text, locale).not.toMatch(/^\s*[“«「"]/);
    }
  });
});
