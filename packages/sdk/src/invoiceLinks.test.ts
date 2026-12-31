import {
  encodeFragment, invoiceDigest, openFragment, parseFragment, parsePaymentRequestFile,
  serializePaymentRequestFile, signerPublicKeyHex,
} from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import { NOW, SIGNER, SIGNING_KEY, input, key, testRng } from './fixtures.testutil.js';
import {
  SdkConfigError, SdkInputError, SdkInvoiceError, TypedEmitter,
  buildInvoice, createClient, encodeInvoiceLink, parseInvoiceLink, signInvoiceWith, verifyFragment, verifyInvoice,
  type SdkEvent, type VerifyOptions,
} from './index.js';

const signed = signInvoiceWith(buildInvoice(input({
  chainId: 84532, amountPolicy: { mode: 'fixed_token', tokenAmount: '1500000' },
}), testRng()), SIGNING_KEY);

describe('portable checkout invoice links', () => {
  it('preserves a signed v2 token request through the checkout file format and an independent payer client', async () => {
    const seller = createClient().invoices;
    const invoice = seller.build(input({
      chainId: 84532,
      token: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
      amountPolicy: { mode: 'fixed_token', tokenAmount: '9007199254740993' },
      bufferPolicy: { accepted: true, minWei: '1', maxWei: '1000000000000000', refund: 'none' },
      lineItems: [],
      memo: 'Private request 🌐',
    }), testRng());
    expect(invoice.v).toBe(2);
    const request = seller.sign(invoice, SIGNING_KEY);
    const fragment = await seller.toLink(request, { encrypt: true, rng: testRng() });
    const file = serializePaymentRequestFile(fragment);
    const received = parsePaymentRequestFile(file);
    expect(received.fragment).toBe(fragment);
    const opened = await openFragment(received.fragment, { requirePinnedSigner: true, pinnedSigners: [SIGNER] });
    expect(opened).toMatchObject({ status: 'ok', parsed: { encrypted: true, signature: request.signature, invoice } });
    const payer = createClient({ now: () => NOW * 1000 }).invoices;
    const policy = { pinnedSigners: [SIGNER], expectedChainId: invoice.chainId };
    const checked = await payer.verify(received.fragment, policy);
    expect(checked).toMatchObject({ parsed: true, invoice, verdict: { ok: true, trust: 'trusted-seller' } });
    if (!checked.parsed) throw new Error('request rejected');
    expect(invoiceDigest(checked.invoice)).toEqual(invoiceDigest(invoice));
    await expect(payer.verify(received.fragment, { ...policy, nowSeconds: invoice.expiresAt }))
      .resolves.toMatchObject({ parsed: true, verdict: { ok: false, blockers: ['invoice-expired'] } });
  });

  it('interoperates with the checkout schema for HTTPS, local development and bare encrypted fragments', async () => {
    const client = createClient({ now: () => NOW * 1000 });
    const fragment = await encodeFragment(signed, { encrypt: true, rng: testRng() });
    for (const prefix of ['', 'https://pay.example.test/GhostPay/', 'http://127.0.0.1:5173/', 'http://localhost/', 'http://[::1]/']) {
      const link = prefix + fragment;
      const result = await client.invoices.verify(link, { expectedChainId: 84532, pinnedSigners: [SIGNER] });
      expect(result.parsed && result.verdict.trust).toBe('trusted-seller');
      expect((await client.invoices.parseLink(link)).invoice).toEqual(signed.invoice);
      if (prefix) expect(await encodeInvoiceLink(signed, { baseUrl: prefix, encrypt: true, rng: testRng() })).toBe(link);
    }
  });

  it('names a link from a newer version, alone or after a checkout page', async () => {
    const client = createClient({ now: () => NOW * 1000 });
    for (const link of ['#gpi=v2.abc', 'https://pay.example.test/GhostPay/#gpi=v2.abc']) {
      await expect(parseInvoiceLink(link)).rejects.toMatchObject({ name: 'SdkInvoiceError', invoiceCode: 'NEWER_VERSION' });
      await expect(client.invoices.verify(link, { pinnedSigners: [SIGNER] })).resolves.toEqual({ parsed: false, invoiceCode: 'NEWER_VERSION', verdict: undefined });
    }
    await expect(parseInvoiceLink('http://pay.example.test/#gpi=v2.abc')).rejects.toBeInstanceOf(SdkInputError);
  });

  it('refuses unsafe page prefixes even with a valid signed fragment, with no sensitive event fields', async () => {
    const events: SdkEvent[] = [];
    const client = createClient({ now: () => NOW * 1000, onEvent: (event) => { events.push(event); } });
    const fragment = await encodeFragment(signed);
    for (const baseUrl of [
      'http://pay.example.test/', 'http://localhost.example.test/', 'http://127.1/', 'https://@pay.example.test/',
      'https://user:pass@pay.example.test/', 'https:pay.example.test/', 'https:///pay.example.test/', 'https://pay.example.test/\\path',
      ' https://pay.example.test/', 'https://pay.example.test/a\tb', 'javascript:void(0)', 'file:///pay', 'data:,text', 'https://[bad',
    ]) {
      await expect(encodeInvoiceLink(signed, { baseUrl })).rejects.toBeInstanceOf(SdkInputError);
      await expect(parseInvoiceLink(baseUrl + fragment)).rejects.toBeInstanceOf(SdkInputError);
      await expect(client.invoices.verify(baseUrl + fragment)).resolves.toMatchObject({ parsed: false });
    }
    for (const baseUrl of ['https://pay.example.test/?', 'https://pay.example.test/#']) {
      await expect(encodeInvoiceLink(signed, { baseUrl })).rejects.toBeInstanceOf(SdkInputError);
    }
    expect(events.every((event) => event.type === 'invoice.rejected')).toBe(true);
    expect(JSON.stringify(events)).not.toContain(fragment);
  });

  it('reports passphrase encryption accurately even if options change while the link is generated', async () => {
    const events: SdkEvent[] = [];
    const client = createClient();
    client.on((event) => { if (event.type === 'invoice.linked') Reflect.set(event, 'encrypted', false); });
    client.on((event) => { events.push(event); });
    const passphrase = 'indigo-river-lantern';
    const options = { passphrase, rng: testRng(), scryptN: 2 ** 15 };
    const pending = client.invoices.toLink(signed, options);
    Reflect.deleteProperty(options, 'passphrase');
    const link = await pending;
    expect((await parseFragment(link, { passphrase })).passphraseProtected).toBe(true);
    expect(events).toMatchObject([{ type: 'invoice.linked', encrypted: true, length: link.length }]);
    expect(JSON.stringify(events)).not.toContain(passphrase);
  });

  it('verifies a separately shared passphrase with the existing chain and signer policy', async () => {
    const events: SdkEvent[] = [];
    const client = createClient({ now: () => NOW * 1000, onEvent: (event) => { events.push(event); } });
    const passphrase = 'violet comet maple lantern';
    const page = 'https://pay.example.test/GhostPay/';
    const link = await client.invoices.toLink(signed, { baseUrl: page, passphrase, rng: testRng(), scryptN: 2 ** 15 });
    const policy = { expectedChainId: 84532, pinnedSigners: [SIGNER] };
    const withPassphrase = { ...policy, passphrase };
    await expect(client.invoices.verify(link, withPassphrase)).resolves.toMatchObject({
      parsed: true, invoice: signed.invoice, verdict: { ok: true, trust: 'trusted-seller' },
    });
    await expect(verifyFragment(link.slice(page.length), { ...withPassphrase, nowSeconds: NOW, expectedChainId: 8453 }))
      .resolves.toMatchObject({ parsed: true, verdict: { ok: false, blockers: ['chain-mismatch'] } });
    for (const [credentials, invoiceCode] of [
      [policy, 'PASSPHRASE_REQUIRED'],
      [{ ...policy, passphrase: 'different synthetic passphrase' }, 'PASSPHRASE'],
      [{ ...policy, passphrase: 'short' }, 'PASSPHRASE_POLICY'],
    ] as const) {
      await expect(client.invoices.verify(link, credentials)).resolves.toEqual({ parsed: false, invoiceCode, verdict: undefined });
    }
    const unprotected = await client.invoices.toLink(signed, { baseUrl: page });
    await expect(client.invoices.verify(unprotected, withPassphrase))
      .resolves.toEqual({ parsed: false, invoiceCode: 'PASSPHRASE_UNEXPECTED', verdict: undefined });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(passphrase);
    expect(serialized).not.toContain(link);
    expect(serialized).not.toContain('different synthetic passphrase');
  });

  it('preserves non-enumerable privacy options and refuses a malformed encryption switch', async () => {
    const options = Object.defineProperty({ rng: testRng() }, 'encrypt', { value: true });
    const link = await encodeInvoiceLink(signed, options);
    expect((await parseFragment(link)).encrypted).toBe(true);
    const strict = Object.defineProperty({}, 'requirePinnedSigner', { value: true });
    await expect(parseInvoiceLink(link, strict)).rejects.toBeInstanceOf(SdkInvoiceError);
    await expect(encodeInvoiceLink(signed, { encrypt: 'true' as unknown as boolean })).rejects.toBeInstanceOf(SdkInputError);
  });

  it('returns typed errors for malformed link and verification arguments from untyped callers', async () => {
    const api = createClient({ now: () => NOW * 1000 }).invoices;
    const fragment = await api.toLink(signed, { encrypt: true });
    for (const value of [null, true, 'bad policy', []]) {
      await expect(api.verify(fragment, value as never)).rejects.toBeInstanceOf(SdkInputError);
      await expect(api.toLink(value as never)).rejects.toBeInstanceOf(SdkInvoiceError);
    }
  });

  it('captures chain and signer policy before asynchronous invoice decryption', async () => {
    const fragment = await encodeFragment(signed, { encrypt: true, rng: testRng() });
    const pins: string[] = [];
    const policy = { nowSeconds: NOW, expectedChainId: 11155111, pinnedSigners: pins };
    const verify = verifyFragment(fragment, policy);
    const parse = parseInvoiceLink(fragment, { pinnedSigners: pins });
    const strict = parseInvoiceLink(fragment, { pinnedSigners: pins, requirePinnedSigner: true });
    policy.expectedChainId = 84532;
    pins.push(SIGNER);
    await expect(strict).rejects.toBeInstanceOf(SdkInvoiceError);
    expect((await parse).trust).toBe('valid-signature');
    expect(await verify).toMatchObject({ parsed: true, verdict: { blockers: ['chain-mismatch'], trust: 'valid-signature' } });
    await expect(parseInvoiceLink(fragment, { pinnedSigners: [SIGNER, 1] as unknown as string[] })).rejects.toBeInstanceOf(SdkInputError);
  });

  it('rejects malformed verification policy and invoice fields, and never promotes coerced flags', async () => {
    const fragment = await encodeFragment(signed);
    const parsed = await parseFragment(fragment);
    for (const policy of [{ mode: 'unknown' }, { mode: null }, { expectedChainId: 0 }, { expectedChainId: NaN }]) {
      await expect(verifyFragment(fragment, { nowSeconds: NOW, ...policy } as VerifyOptions)).rejects.toBeInstanceOf(SdkInputError);
    }
    await expect(verifyFragment('', { nowSeconds: NaN })).rejects.toBeInstanceOf(SdkInvoiceError);
    const altered = { ...parsed, invoice: { ...parsed.invoice, expiresAt: NaN } };
    expect(() => verifyInvoice(altered, { nowSeconds: NOW })).toThrow(SdkInputError);
    const forged = { ...parsed, verification: { signatureValid: 'false' as unknown as boolean, signerPinned: true } };
    expect(verifyInvoice(forged, { nowSeconds: NOW }).blockers).toContain('invalid-signature');
    const changed = { ...parsed, invoice: { ...parsed.invoice, memo: 'Different terms' } };
    expect(verifyInvoice(changed, { nowSeconds: NOW }).blockers).toContain('invalid-signature');
  });

  it('binds direct trust to explicitly pinned signer keys, even when a valid signed pair is swapped', async () => {
    const original = await parseInvoiceLink(await encodeInvoiceLink(signed), { pinnedSigners: [SIGNER] });
    const otherKey = key(8);
    const otherSigned = signInvoiceWith({ ...signed.invoice, signer: signerPublicKeyHex(otherKey) }, otherKey);
    const swapped = { ...original, ...otherSigned };
    const policy = { nowSeconds: NOW, pinnedSigners: [SIGNER.toUpperCase()] };
    const untrusted = { signature: 'valid', trust: 'valid-signature', mayShowVerifiedSeller: false };
    expect(verifyInvoice(swapped, policy)).toMatchObject(untrusted);
    expect(verifyInvoice(original, { nowSeconds: NOW })).toMatchObject(untrusted);
    expect(verifyInvoice({ ...swapped, verification: { signatureValid: true, signerPinned: true } }, policy)).toMatchObject(untrusted);
    const hidden = Object.defineProperty({ ...original }, 'verification', { enumerable: false });
    const verified = verifyInvoice(hidden, policy);
    policy.pinnedSigners.length = 0;
    expect(verified).toMatchObject({ trust: 'trusted-seller', mayShowVerifiedSeller: true });
    expect(verifyInvoice(hidden, policy)).toMatchObject(untrusted);
  });

  it('prevents listeners from changing verification blockers for other listeners', async () => {
    const client = createClient({ now: () => (NOW + 7200) * 1000 });
    client.on((event) => { if (event.type === 'invoice.verified') (event.blockers as string[]).length = 0; });
    const events: SdkEvent[] = [];
    client.on((event) => { events.push(event); });
    const result = await client.invoices.verify(await encodeFragment(signed));
    expect(result).toMatchObject({ parsed: true, verdict: { blockers: ['invoice-expired'] } });
    expect(events).toMatchObject([{ type: 'invoice.verified', ok: false, blockers: ['invoice-expired'] }]);
    expect(() => new TypedEmitter().on(42 as never)).toThrow(SdkInputError);
    expect(() => createClient({ onEvent: 42 as never })).toThrow(SdkConfigError);
    expect(() => createClient({ now: 42 as never })).toThrow(SdkConfigError);
  });
});
