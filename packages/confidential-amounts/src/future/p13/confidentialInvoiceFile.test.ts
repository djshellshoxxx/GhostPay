import { describe, expect, it } from 'vitest';
import { canonicalize, encodeFragment, parsePaymentRequestFile, signInvoice } from '@ghostpay/invoice-schema';
import { generateRecordKey } from './cipher.js';
import { createConfidentialRequestFileCodec, MAX_CONFIDENTIAL_REQUEST_FILE_BYTES } from './confidentialInvoiceFile.js';
import { sampleInvoice } from './fixtures.testutil.js';
import { resolveInvoicePrivacyMode, signConfidentialInvoice } from './terms.js';

const header = new TextEncoder().encode('GhostPay/confidential-request/v1\n');
const seller = new Uint8Array(32);
seller[31] = 7;
const modes = ['confidential-fhe', 'shielded-zk'] as const;
function request(mode: typeof modes[number] = 'confidential-fhe', invoice = sampleInvoice({ memo: 'Café' })) {
  return signConfidentialInvoice(invoice, mode, {
    protocolId: mode === 'confidential-fhe' ? 'ct1-zama' : 'shielded-pool',
    manifestDigest: `sha256:${'aa'.repeat(32)}`,
  }, seller);
}

// Independent wire encoder to exercise the receiving path, including malformed plaintext from a holder of the file key.
async function encryptBytes(key: CryptoKey, plaintext: Uint8Array<ArrayBuffer>) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: header, tagLength: 128,
  }, key, plaintext));
  return Uint8Array.of(...header, ...iv, ...body);
}

describe('protected confidential invoice file', () => {
  it.each(modes)('round trips %s across key handles, and pins the authenticated header and canonical UTF-8 bytes', async (mode) => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const getKey = () => crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const sender = createConfidentialRequestFileCodec(await getKey());
    const receiverKey = await getKey();
    const receiver = createConfidentialRequestFileCodec(receiverKey);
    const req = request(mode);
    const file = await sender.seal(req);
    expect(file.slice(0, header.length)).toEqual(header);
    expect(await sender.seal(req)).not.toEqual(file);
    const plaintext = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: Uint8Array.from(file.slice(header.length, header.length + 12)), tagLength: 128, additionalData: header,
    }, receiverKey, Uint8Array.from(file.slice(header.length + 12)));
    expect(new Uint8Array(plaintext)).toEqual(new TextEncoder().encode(canonicalize(req)));
    expect(file.byteLength).toBe(header.byteLength + 12 + plaintext.byteLength + 16);
    const opened = await receiver.open(file);
    expect(opened).toEqual(req);
    expect(resolveInvoicePrivacyMode(opened.signedInvoice, opened.terms)).toBe(mode);
    await expect(encodeFragment(req.signedInvoice, { encrypt: true })).rejects.toThrow();
    expect(() => parsePaymentRequestFile(canonicalize(req))).toThrow();
  });

  it('refuses the wrong key, any ciphertext/tag or version mutation, truncated files, and plaintext input', async () => {
    const codec = createConfidentialRequestFileCodec(await generateRecordKey());
    const file = await codec.seal(request());
    const wrong = createConfidentialRequestFileCodec(await generateRecordKey());
    await expect(wrong.open(file)).rejects.toMatchObject({ code: 'P13_RECORD_AUTH' });
    for (const index of [0, header.length, file.length - 1]) {
      const changed = Uint8Array.from(file);
      changed[index] = (changed[index] ?? 0) ^ 1;
      await expect(codec.open(changed)).rejects.toMatchObject({
        code: index === 0 ? 'P13_INVOICE_INCOMPATIBLE' : 'P13_RECORD_AUTH',
      });
    }
    await expect(codec.open(file.slice(0, -1))).rejects.toMatchObject({ code: 'P13_RECORD_AUTH' });
    await expect(codec.open(header)).rejects.toMatchObject({ code: 'P13_RECORD_LIMIT' });
    await expect(codec.open(new TextEncoder().encode(canonicalize(request())))).rejects.toMatchObject({ code: 'P13_INVOICE_INCOMPATIBLE' });
  });

  it('authenticates the signed request after decryption and before export', async () => {
    const key = await generateRecordKey();
    const codec = createConfidentialRequestFileCodec(key);
    const req = request();
    const enc = new TextEncoder();
    const legacy = { ...req, signedInvoice: signInvoice(req.signedInvoice.invoice, seller) };
    for (const [value, code] of [
      [legacy, 'P13_INVOICE_INCOMPATIBLE'], [{ signedInvoice: req.signedInvoice }, 'P13_INVOICE_INCOMPATIBLE'],
      [{ ...req, terms: request('shielded-zk').terms }, 'P13_TERMS_MISMATCH'],
      [{ ...req, signature: req.terms.signature }, 'P13_INVOICE_INCOMPATIBLE'],
    ] as const) {
      await expect(codec.open(await encryptBytes(key, enc.encode(canonicalize(value))))).rejects.toMatchObject({ code });
      await expect(codec.seal(value as never)).rejects.toMatchObject({ code });
    }
    for (const payload of [
      Uint8Array.of(0xc3, 0x28), enc.encode('\uFEFF' + canonicalize(req)),
      enc.encode('{"signedInvoice":null,' + canonicalize(req).slice(1)),
    ]) {
      await expect(codec.open(await encryptBytes(key, payload))).rejects.toMatchObject({ code: 'P13_INVOICE_INCOMPATIBLE' });
    }
  });

  it('rejects malformed UTF-8 even if replacement decoding would reconstruct a valid signed invoice', async () => {
    const key = await generateRecordKey();
    const codec = createConfidentialRequestFileCodec(key);
    const signed = request('confidential-fhe', sampleInvoice({ memo: '\uFFFD' }));
    const canonical = canonicalize(signed);
    const [before, after] = canonical.split('\uFFFD');
    expect(before).toBeDefined();
    expect(after).toBeDefined();
    const enc = new TextEncoder();
    const malformed = Uint8Array.of(...enc.encode(before), 0xff, ...enc.encode(after));
    expect(new TextDecoder().decode(malformed)).toBe(canonical);
    await expect(codec.open(await encryptBytes(key, malformed))).rejects.toMatchObject({ code: 'P13_INVOICE_INCOMPATIBLE' });
  });

  it('accepts the exact total 16 KiB limit and refuses the next UTF-8 byte on both paths', async () => {
    expect(MAX_CONFIDENTIAL_REQUEST_FILE_BYTES).toBe(16_384);
    const key = await generateRecordKey();
    const codec = createConfidentialRequestFileCodec(key);
    // Change only the last description to hit the wire boundary. Re-sign every change.
    const invoiceWithText = (chars: number) => sampleInvoice({
      lineItems: Array.from({ length: 50 }, (_, i) => ({
        description: i < 49 ? 'é'.repeat(122) : 'x'.repeat(chars),
        quantity: '1', unitMinorUnits: '1',
      })),
    });
    const exact = request('confidential-fhe', invoiceWithText(73));
    const file = await codec.seal(exact);
    expect(file.byteLength).toBe(16_384);
    expect(await codec.open(file)).toEqual(exact);
    const larger = request('confidential-fhe', invoiceWithText(74));
    await expect(codec.seal(larger)).rejects.toMatchObject({ code: 'P13_RECORD_LIMIT' });
    const oversized = await encryptBytes(key, new TextEncoder().encode(canonicalize(larger)));
    expect(oversized.length).toBe(16_385);
    await expect(codec.open(oversized)).rejects.toMatchObject({ code: 'P13_RECORD_LIMIT' });
  });
});
