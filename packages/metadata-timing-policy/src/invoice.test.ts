import { beforeAll, describe, expect, it, vi } from 'vitest';
import { canonicalize, createInvoice, encodeBase64Url, encodeFragment, FRAGMENT_PREFIX,
  parseFragment, signInvoice, verifyInvoiceSignature, type Invoice } from '@ghostpay/invoice-schema';
import { prepareReviewedInvoice, reissueEncodingOptions, reviewInvoice, type InvoicePolicy } from './index.js';

import { key, policy, publicKey, sample } from './fixture.testutil.js';
const { signer } = policy;
const passphrase = 'synthetic local test passphrase';
let invoice: Invoice;
let fragment: string;
beforeAll(async () => {
  invoice = createInvoice(sample);
  fragment = await encodeFragment(signInvoice(invoice, key));
});

describe('offline signed-invoice policy', () => {
  it.each(['plaintext', 'key-in-link', 'passphrase'] as const)('round-trips a new minimal invoice preserving %s protection', async protection => {
    const encoding = protection === 'passphrase' ? { passphrase, scryptN: 32768 } : { encrypt: protection === 'key-in-link' };
    const options = protection === 'passphrase' ? { passphrase } : {};
    const input = await encodeFragment(signInvoice(invoice, key), encoding);
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network request'));
    try {
      const review = await reviewInvoice(input, policy, options);
      expect(review.omitted).toEqual(['memo']);
      expect(review.emptied).toEqual(['lineItems']);
      expect(review.regenerated).toEqual(['nonce', 'signature']);
      expect(review.protection).toBe(protection);
      expect([review, review.retained, review.omitted, review.emptied, review.regenerated, review.warnings].every(Object.isFrozen)).toBe(true);
      const summary = JSON.stringify(review);
      for (const secret of ['PRIVATE', invoice.metaAddress, signer, input, passphrase, invoice.nonce]) expect(summary).not.toContain(secret);
      const prepared = await prepareReviewedInvoice(input, policy, review.digest, options);
      const projected = prepared.unsignedInvoice;
      expect(prepared.protection).toBe(protection);
      expect(projected).not.toHaveProperty('memo');
      expect(projected.lineItems).toEqual([]);
      expect(projected.nonce).not.toBe(invoice.nonce);
      const expected = { ...invoice, nonce: projected.nonce, lineItems: [] };
      delete expected.memo;
      expect(projected).toEqual(expected);
      const original = await parseFragment(input, options);
      expect(original.invoice).toEqual(invoice);
      expect(verifyInvoiceSignature({ invoice: projected, signature: original.signature })).toBe(false);
      const outputOptions = reissueEncodingOptions(prepared.protection, options.passphrase);
      const result = await parseFragment(await encodeFragment(signInvoice(projected, key), outputOptions), { ...options, requirePinnedSigner: true, pinnedSigners: [signer] });
      expect(result.encrypted).toBe(protection !== 'plaintext');
      expect(result.passphraseProtected).toBe(protection === 'passphrase');
      expect(result.invoice).toEqual(projected);
      expect(result.trust).toBe('trusted-seller');
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

  it('fails closed before encoding when the requested passphrase is absent or the protection level is unknown', () => {
    for (const missing of [undefined, '']) expect(() => reissueEncodingOptions('passphrase', missing)).toThrow('PASSPHRASE_REQUIRED');
    for (const mode of ['plaintext', 'key-in-link'] as const)
      expect(() => reissueEncodingOptions(mode, passphrase)).toThrow('INVALID_POLICY');
    expect(() => reissueEncodingOptions('future-mode' as 'plaintext')).toThrow('INVALID_POLICY');
  });

  it('preserves version 2 buffer/fee terms, distinguishes already empty fields and compatible projection', async () => {
    const v2 = createInvoice({ ...sample, bufferPolicy: { accepted: true, minWei: '1', maxWei: '10', refund: 'none' } });
    const source = await encodeFragment(signInvoice(v2, key));
    const compatible = { ...policy, mode: 'compatible' as const };
    const receipt = await reviewInvoice(source, compatible);
    expect(receipt.retained).toEqual(expect.arrayContaining(['signer', 'bufferPolicy', 'memo', 'lineItems', 'feePolicy']));
    expect(receipt.emptied).toEqual([]);
    expect(receipt.omitted).toEqual([]);
    const { unsignedInvoice } = await prepareReviewedInvoice(source, compatible, receipt.digest);
    expect(unsignedInvoice).toEqual({ ...v2, nonce: unsignedInvoice.nonce });
    const minimal = await reviewInvoice(source, policy);
    const prepared = await prepareReviewedInvoice(source, policy, minimal.digest);
    const reopened = await reviewInvoice(await encodeFragment(signInvoice(prepared.unsignedInvoice, key)), policy);
    expect(reopened.retained).toContain('lineItems');
    expect(reopened.omitted).toEqual([]);
    expect(reopened.emptied).toEqual([]);
  });

  it('rejects forged signatures, unknown fields and unsupported versions through the canonical parser', async () => {
    const signature = signInvoice(invoice, key).signature;
    for (const inv of [{ ...invoice, memo: 'unauthenticated' }, { ...invoice, extra: 'PRIVATE' }, { ...invoice, v: 9 }]) {
      const raw = FRAGMENT_PREFIX + encodeBase64Url(new TextEncoder().encode(canonicalize({ alg: 'none', inv, sig: signature })));
      await expect(reviewInvoice(raw, policy)).rejects.toHaveProperty('code');
    }
    await expect(reviewInvoice(FRAGMENT_PREFIX + 'a'.repeat(22000), policy)).rejects.toMatchObject({ code: 'FRAGMENT_TOO_LARGE' });
    await expect(reviewInvoice(fragment, { ...policy, signer: publicKey(4) })).rejects.toMatchObject({ code: 'UNTRUSTED_SIGNER' });
  });

  it('binds exact source, mode and signer scope, and refuses unsupported policies and chains', async () => {
    const r = await reviewInvoice(fragment, policy);
    expect(await reviewInvoice(fragment, policy)).toEqual(r);
    const edited = signInvoice({ ...invoice, memo: 'edited' }, key);
    for (const content of [await encodeFragment(edited), await encodeFragment(signInvoice(invoice, key), { encrypt: true })])
      await expect(prepareReviewedInvoice(content, policy, r.digest)).rejects.toMatchObject({ code: 'REVIEW_REQUIRED' });
    await expect(prepareReviewedInvoice(fragment, { ...policy, mode: 'compatible' }, r.digest)).rejects.toMatchObject({ code: 'REVIEW_REQUIRED' });
    await expect(prepareReviewedInvoice(fragment, { ...policy, sessionEpoch: 2 }, r.digest)).rejects.toMatchObject({ code: 'REVIEW_REQUIRED' });
    for (const change of [{ chainId: 1 }, { chainId: 84532 }])
      await expect(reviewInvoice(fragment, { ...policy, ...change })).rejects.toMatchObject({ code: 'WRONG_CHAIN' });
    for (const bad of [null, { ...policy, revision: 'future' }, { ...policy, mode: 'unknown' }, { ...policy, sessionEpoch: -1 }, { ...policy, extra: true }, { ...policy, signer: 'x' }, Object.create(policy) as unknown])
      await expect(reviewInvoice(fragment, bad as InvoicePolicy)).rejects.toMatchObject({ code: 'INVALID_POLICY' });
  });

  it('refuses locked or cancelled operations before revealing a draft, including a lock during decryption', async () => {
    const input = await encodeFragment(signInvoice(invoice, key), { encrypt: true });
    const approved = await reviewInvoice(input, policy);
    await expect(reviewInvoice(input, policy, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    const failing = new AbortController();
    const failures = [
      reviewInvoice('invalid', policy, { signal: failing.signal }),
      prepareReviewedInvoice('invalid', policy, approved.digest, { signal: failing.signal }),
    ];
    failing.abort();
    for (const failure of failures) await expect(failure).rejects.toMatchObject({ code: 'CANCELLED' });
    const controller = new AbortController();
    const pending = prepareReviewedInvoice(input, policy, approved.digest, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
