import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  buildInvoice,
  createClient,
  encodeInvoiceLink,
  parseInvoiceLink,
  signInvoiceWith,
  type EncodeOptions,
  type GhostPayClient,
  type LinkOptions,
  type ParseOptions,
  type RandomSource,
} from './index.js';
import { SIGNER, SIGNING_KEY, input, testRng } from './fixtures.testutil.js';

describe('public SDK type exports', () => {
  it('re-exports RandomSource, EncodeOptions, and ParseOptions with public API parity', async () => {
    expectTypeOf<Parameters<typeof buildInvoice>[1]>().toEqualTypeOf<RandomSource | undefined>();
    expectTypeOf<Parameters<GhostPayClient['invoices']['build']>[1]>().toEqualTypeOf<RandomSource | undefined>();
    expectTypeOf<Parameters<typeof parseInvoiceLink>[1]>().toEqualTypeOf<ParseOptions | undefined>();
    expectTypeOf<Parameters<GhostPayClient['invoices']['parseLink']>[1]>().toEqualTypeOf<ParseOptions | undefined>();
    expectTypeOf<LinkOptions>().toExtend<EncodeOptions>();

    const rng: RandomSource = testRng();
    const encodeOpts: EncodeOptions = { encrypt: true, rng };
    const linkOpts: LinkOptions = { ...encodeOpts, baseUrl: 'https://pay.example.test/checkout' };
    const parseOpts: ParseOptions = { pinnedSigners: [SIGNER], requirePinnedSigner: true };

    const invoice = buildInvoice(input(), rng);
    const signed = signInvoiceWith(invoice, SIGNING_KEY);
    const link = await encodeInvoiceLink(signed, linkOpts);
    const parsed = await parseInvoiceLink(link, parseOpts);

    expect(parsed.invoice).toEqual(invoice);
    expect(parsed.encrypted).toBe(true);
    expect(parsed.verification.signerPinned).toBe(true);
    expect(parsed.trust).toBe('trusted-seller');

    const client = createClient();
    const clientInvoice = client.invoices.build(input(), rng);
    const clientSigned = client.invoices.sign(clientInvoice, SIGNING_KEY);
    const clientLink = await client.invoices.toLink(clientSigned, linkOpts);
    const clientParsed = await client.invoices.parseLink(clientLink, parseOpts);

    expect(clientParsed.invoice).toEqual(clientInvoice);
    expect(clientParsed.encrypted).toBe(true);
    expect(clientParsed.verification.signerPinned).toBe(true);
  });
});
