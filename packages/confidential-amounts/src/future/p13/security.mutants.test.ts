/**
 * Killer tests found by mutation testing of the P13 signed-terms and mode-catalogue assertions
 * (scripts/mutate-security.mjs, task D2). Each test names the mutant ids it kills; written fail-first against the
 * surviving mutants. Public test keys and synthetic invoices only.
 */
import { describe, expect, it } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { invoiceDigest, signInvoice, type SignedInvoice } from '@ghostpay/invoice-schema';
import { P13Error } from './errors.js';
import { PINNED_MANIFEST_DIGESTS, digestOf } from './asset.js';
import { copyText } from './copy.js';
import { sampleInvoice } from './fixtures.testutil.js';
import { modeDisclosureDigest, privacyModes } from './modes.js';
import {
  MAX_TERMS_JSON_BYTES,
  assertSettlementMode,
  bindTermsToInvoice,
  confidentialTermsDigest,
  confidentialTermsJson,
  parseConfidentialTerms,
  verifyConfidentialTerms,
  signConfidentialTerms,
  type TermsPayloadInput,
} from './terms.js';

const key = (n: number): Uint8Array => {
  const out = new Uint8Array(32);
  out[31] = n;
  return out;
};
const SELLER = key(7);
const MANIFEST = PINNED_MANIFEST_DIGESTS['ct1-zama'];
const signed = (): SignedInvoice => signInvoice(sampleInvoice({}, 7), SELLER);
const base = (s: SignedInvoice = signed()): TermsPayloadInput => ({
  invoiceDigest: `0x${bytesToHex(invoiceDigest(s.invoice))}`,
  chainId: s.invoice.chainId,
  privacyMode: 'confidential-fhe',
  asset: { protocolId: 'ct1-zama', manifestDigest: MANIFEST },
});

function terms(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    if (e instanceof P13Error) return { code: e.code, message: e.message };
    throw e;
  }
  return { code: 'ok', message: '' };
}
const sign = (over: Record<string, unknown>) => (): unknown => signConfidentialTerms({ ...base(), ...over }, SELLER);

describe('terms.ts killers', () => {
  it('sanity: the base payload signs and verifies', () => {
    expect(terms(sign({})).code).toBe('ok');
  });

  it('T02: signing always yields a low-s signature (verification refuses high-s, so a high-s signature would be unusable)', () => {
    const half = secp256k1.Point.Fn.ORDER >> 1n;
    for (let chainId = 1; chainId <= 64; chainId++) {
      const t = signConfidentialTerms({ ...base(), chainId }, SELLER);
      expect(BigInt(`0x${t.signature.slice(64)}`) <= half).toBe(true);
      expect(verifyConfidentialTerms(t)).toBe(true);
    }
  });

  it('T31: chainId 0 is not a valid terms chain', () => {
    expect(terms(sign({ chainId: 0 })).code).toBe('P13_TERMS_INVALID');
    expect(terms(sign({ chainId: 1 })).code).toBe('ok');
  });

  it('T32: an unknown privacy mode (for example "hybrid") is refused even with a well-formed asset', () => {
    const asset = { protocolId: 'shielded-pool', manifestDigest: `sha256:${'ab'.repeat(32)}` };
    expect(terms(sign({ privacyMode: 'hybrid', asset })).code).toBe('P13_TERMS_INVALID');
    expect(terms(sign({ privacyMode: 'shielded-zk', asset })).code).toBe('ok');
  });

  it('T25: standard terms need an explicit null asset, not undefined', () => {
    expect(terms(sign({ privacyMode: 'standard', asset: undefined })).code).toBe('P13_TERMS_INVALID');
    expect(terms(sign({ privacyMode: 'standard', asset: null })).code).toBe('ok');
  });

  it('T33: a signer key that matches the shape but is not a curve point is refused when hashing', () => {
    const t = signConfidentialTerms(base(), SELLER);
    let off: string | undefined;
    for (let x = 1n; off === undefined; x++) {
      const candidate = `02${x.toString(16).padStart(64, '0')}`;
      try {
        secp256k1.Point.fromHex(candidate);
      } catch {
        off = candidate;
      }
    }
    const { signature: _signature, ...payload } = t;
    void _signature;
    expect(terms(() => confidentialTermsDigest({ ...payload, signerPublicKey: off }))).toEqual({
      code: 'P13_TERMS_INVALID',
      message: 'signer key is not a curve point',
    });
  });

  it('T35: the invoice digest must be lower-case hex', () => {
    const b = base();
    const upper = `0x${b.invoiceDigest.slice(2).toUpperCase()}`;
    expect(upper).not.toBe(b.invoiceDigest);
    expect(terms(sign({ invoiceDigest: upper })).code).toBe('P13_TERMS_INVALID');
  });

  it('T36: the manifest digest must be a full 32-byte digest', () => {
    for (const manifestDigest of ['sha256:', 'sha256:abc', `sha256:${'ab'.repeat(31)}`, `sha256:${'ab'.repeat(33)}`]) {
      expect(terms(sign({ asset: { protocolId: 'ct1-zama', manifestDigest } })).code).toBe('P13_TERMS_INVALID');
    }
  });

  it('T38 T39: the size cap is measured in bytes and is inclusive', () => {
    const json = confidentialTermsJson(signConfidentialTerms(base(), SELLER));
    const pad = (n: number): string => `${json}${' '.repeat(n - new TextEncoder().encode(json).byteLength)}`;
    expect(terms(() => parseConfidentialTerms(pad(MAX_TERMS_JSON_BYTES))).code).toBe('ok');
    expect(terms(() => parseConfidentialTerms(pad(MAX_TERMS_JSON_BYTES + 1)))).toEqual({ code: 'P13_TERMS_INVALID', message: 'terms too large' });
    // 40 000 two-byte characters: under the cap as UTF-16 units, over it as bytes.
    expect(terms(() => parseConfidentialTerms('é'.repeat(40_000)))).toEqual({ code: 'P13_TERMS_INVALID', message: 'terms too large' });
  });

  it('T40: settlement availability comes from the catalogue, not from the caller list (E2-protocol-3)', () => {
    // Kills a mutant that drops the selectableModes(undefined) intersection in assertSettlementMode.
    expect(terms(() => assertSettlementMode('confidential-fhe', 'confidential-fhe', ['confidential-fhe']))).toEqual({
      code: 'P13_MODE_UNAVAILABLE',
      message: 'the required privacy mode is not available',
    });
    expect(terms(() => assertSettlementMode('standard', 'standard', ['standard'])).code).toBe('ok');
  });

  it('T41: binding returns a frozen copy of the verified asset, not the caller object (E1-crypto-03)', () => {
    // Kills a mutant that returns `terms.asset` from the live object or skips the freeze of the copy.
    const s = signed();
    const t = signConfidentialTerms(base(s), SELLER);
    const bound = bindTermsToInvoice(t, s);
    expect(bound.asset).not.toBe(t.asset);
    expect(Object.isFrozen(bound.asset)).toBe(true);
  });
});

describe('modes.ts killers', () => {
  it('M13: the disclosure digest covers the exact text of every shown line', () => {
    for (const d of privacyModes()) {
      const expected = digestOf({ mode: d, lines: d.copyKeys.map((k) => ({ key: k, text: copyText(k) ?? '' })) });
      expect(modeDisclosureDigest(d.id)).toBe(expected);
      expect(modeDisclosureDigest(d)).toBe(expected);
    }
  });
});
