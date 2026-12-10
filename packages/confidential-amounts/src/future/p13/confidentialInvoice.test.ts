import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalize, invoiceDigest, parseStrictJson, signInvoice, verifyInvoiceSignature } from '@ghostpay/invoice-schema';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { digestOf, PINNED_MANIFEST_DIGESTS } from './asset.js';
import { sampleInvoice } from './fixtures.testutil.js';
import { selectableModes } from './modes.js';
import {
  assertSettlementMode,
  bindTermsToInvoice,
  resolveInvoicePrivacyMode,
  signConfidentialInvoice,
  signConfidentialTerms,
} from './terms.js';

const seller = new Uint8Array(32);
seller[31] = 7;
const other = new Uint8Array(32);
other[31] = 9;
const bindings = [
  ['confidential-fhe', { protocolId: 'ct1-zama', manifestDigest: PINNED_MANIFEST_DIGESTS['ct1-zama'] }],
  ['shielded-zk', { protocolId: 'shielded-pool', manifestDigest: `sha256:${'bb'.repeat(32)}` }],
] as const;
const incompatible = { code: 'P13_INVOICE_INCOMPATIBLE' };
const badTerms = { code: 'P13_TERMS_INVALID' };
const mismatch = { code: 'P13_TERMS_MISMATCH' };

describe.each(bindings)('seller-signed confidential invoice (%s)', (mode, asset) => {
  it.each([1, 2])('commits to one set of signed terms and the complete v%i invoice', (version) => {
    const invoice = sampleInvoice(version === 1 ? {} : {
      bufferPolicy: { accepted: false, minWei: '0', maxWei: '0', refund: 'none' },
    });
    const { signedInvoice, terms } = signConfidentialInvoice(invoice, mode, asset, seller);
    const wire = parseStrictJson(canonicalize(signedInvoice));
    const termsDigest = `sha256:${createHash('sha256').update(canonicalize(terms), 'utf8').digest('hex')}`;
    expect(signedInvoice.termsDigest).toBe(termsDigest);
    expect(resolveInvoicePrivacyMode(wire, terms)).toBe(mode);
    expect(bindTermsToInvoice(terms, wire).asset).toEqual(asset);
    expect(() => assertSettlementMode(resolveInvoicePrivacyMode(wire, terms), 'standard', selectableModes(undefined)))
      .toThrow(expect.objectContaining({ code: 'P13_MODE_UNAVAILABLE' }));

    const payload = { schema: 'ghostpay.confidential-invoice/v1', invoice, termsDigest };
    const digest = keccak_256(concatBytes(utf8ToBytes('GhostPay/confidential-invoice/v1\n'), utf8ToBytes(canonicalize(payload))));
    expect(secp256k1.verify(hexToBytes(signedInvoice.signature), digest, hexToBytes(invoice.signer), {
      prehash: false, lowS: true,
    })).toBe(true);
    expect(verifyInvoiceSignature(signedInvoice)).toBe(false);
    expect(verifyInvoiceSignature({ invoice, signature: terms.signature })).toBe(false);
    expect(() => resolveInvoicePrivacyMode(wire, undefined)).toThrow(expect.objectContaining(badTerms));
    expect(() => resolveInvoicePrivacyMode({ invoice, signature: signedInvoice.signature }, undefined)).toThrow(expect.objectContaining(incompatible));

    const ordinary = signInvoice(invoice, seller);
    expect(resolveInvoicePrivacyMode(ordinary, undefined)).toBe('standard');
    expect(resolveInvoicePrivacyMode(ordinary, terms)).toBe(mode);
    expect(() => resolveInvoicePrivacyMode({ ...signedInvoice, signature: ordinary.signature }, terms)).toThrow(expect.objectContaining(incompatible));
  });

  it('rejects another valid sidecar, including a second mode or asset signed by the same seller', () => {
    const invoice = sampleInvoice();
    const { signedInvoice, terms } = signConfidentialInvoice(invoice, mode, asset, seller);
    const fields = { invoiceDigest: `0x${bytesToHex(invoiceDigest(invoice))}`, chainId: invoice.chainId };
    for (const sidecar of [
      signConfidentialTerms({ ...fields, privacyMode: 'standard', asset: null }, seller),
      ...bindings.filter(([otherMode]) => otherMode !== mode).map(([privacyMode, otherAsset]) =>
        signConfidentialTerms({ ...fields, privacyMode, asset: otherAsset }, seller)),
      signConfidentialTerms({ ...fields, privacyMode: mode, asset: { ...asset, manifestDigest: `sha256:${'aa'.repeat(32)}` } }, seller),
      signConfidentialTerms({ ...fields, privacyMode: mode, asset }, other),
      signConfidentialInvoice(sampleInvoice({}, 99), mode, asset, seller).terms,
    ]) {
      expect(() => resolveInvoicePrivacyMode(signedInvoice, sidecar)).toThrow(expect.objectContaining(mismatch));
    }
    for (const invalid of [null, {}, { ...terms, signature: signedInvoice.signature }]) {
      expect(() => resolveInvoicePrivacyMode(signedInvoice, invalid)).toThrow(expect.objectContaining(badTerms));
    }
  });

  it('rejects incomplete, ambiguous and unsupported envelopes, including partial stripping', () => {
    const invoice = sampleInvoice();
    const { signedInvoice, terms } = signConfidentialInvoice(invoice, mode, asset, seller);
    const { signature, schema, termsDigest } = signedInvoice;
    for (const invalid of [
      null, invoice, { invoice, termsDigest, signature }, { invoice, schema, signature },
      { invoice, schema: undefined, signature }, { ...signedInvoice, schema: 'ghostpay.confidential-invoice/v2' },
      { ...signedInvoice, termsDigest: `sha256:${'00'.repeat(32)}` }, { ...signedInvoice, invoice: sampleInvoice({}, 99) },
      { ...signedInvoice, signature: terms.signature }, { ...signedInvoice, terms }, { signedInvoice, terms },
      { ...signedInvoice, get schema() { throw new Error('untrusted'); } },
      Object.assign(Object.create(signedInvoice) as object, { signature }),
      Object.defineProperty({ ...signedInvoice }, 'schema', { value: schema, enumerable: false }),
      { ...signedInvoice, [Symbol('extra')]: true },
    ]) {
      for (const sidecar of [undefined, terms]) {
        expect(() => resolveInvoicePrivacyMode(invalid, sidecar)).toThrow(expect.objectContaining(incompatible));
      }
    }
  });
});

it('refuses signing for a different embedded signer, ordinary mode, or outside the P13 test networks', () => {
  const [mode, asset] = bindings[0];
  expect(() => signConfidentialInvoice(sampleInvoice(), mode, asset, other)).toThrow(expect.objectContaining(incompatible));
  expect(() => signConfidentialInvoice(sampleInvoice(), 'standard' as never, null as never, seller)).toThrow(expect.objectContaining(badTerms));
  expect(() => signConfidentialInvoice(sampleInvoice({ chainId: 1 }), mode, asset, seller))
    .toThrow(expect.objectContaining({ code: 'P13_NETWORK_REFUSED' }));
});

it('accepts standard only with a verified ordinary signature and no confidential envelope fields', () => {
  const invoice = sampleInvoice();
  const ordinary = signInvoice(invoice, seller);
  for (const value of [undefined, {}, { ...ordinary, signature: '0'.repeat(128) }, { ...ordinary, schema: undefined },
    { ...ordinary, termsDigest: undefined }, { ...ordinary, terms: null }]) {
    expect(() => resolveInvoicePrivacyMode(value, undefined)).toThrow(expect.objectContaining(incompatible));
  }
});

it('refuses a seller-authenticated confidential envelope committing to ordinary terms or an unsupported chain', () => {
  for (const chainId of [31337, 1]) {
    const invoice = sampleInvoice({ chainId });
    const terms = signConfidentialTerms({
      invoiceDigest: `0x${bytesToHex(invoiceDigest(invoice))}`,
      chainId, privacyMode: 'standard', asset: null,
    }, seller);
    const payload = { invoice, schema: 'ghostpay.confidential-invoice/v1', termsDigest: digestOf(terms) };
    const digest = keccak_256(concatBytes(utf8ToBytes('GhostPay/confidential-invoice/v1\n'), utf8ToBytes(canonicalize(payload))));
    const signature = bytesToHex(secp256k1.sign(digest, seller, { prehash: false, lowS: true }));
    expect(() => resolveInvoicePrivacyMode({ ...payload, signature }, terms)).toThrow(
      expect.objectContaining(chainId === 31337 ? mismatch : { code: 'P13_NETWORK_REFUSED' }),
    );
  }
});

it('requires fields on the wire even when the matching signed value exists on Object.prototype', () => {
  const invoice = sampleInvoice();
  const [mode, asset] = bindings[0];
  const { signedInvoice, terms } = signConfidentialInvoice(invoice, mode, asset, seller);
  const { schema, ...partial } = signedInvoice;
  const { manifestDigest, ...partialAsset } = asset;
  try {
    Object.defineProperty(Object.prototype, 'schema', { value: schema, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'manifestDigest', { value: manifestDigest, configurable: true, writable: true });
    expect(() => resolveInvoicePrivacyMode(partial, terms)).toThrow(expect.objectContaining(incompatible));
    expect(() => resolveInvoicePrivacyMode(signedInvoice, { ...terms, asset: partialAsset })).toThrow(expect.objectContaining(badTerms));
  } finally {
    Reflect.deleteProperty(Object.prototype, 'schema');
    Reflect.deleteProperty(Object.prototype, 'manifestDigest');
  }
});
