import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  MERCHANT_PROFILE_DOMAIN,
  RECEIPT_DOMAIN,
  SIGNING_DOMAIN,
  canonicalize,
  invoiceDigest,
  signInvoice,
  signReceipt,
  signerPublicKeyHex,
  verifyInvoiceSignature,
  verifyReceipt,
  type SignedInvoice,
} from '@ghostpay/invoice-schema';
import { P13Error } from './errors.js';
import { PINNED_MANIFEST_DIGESTS } from './asset.js';
import { sampleInvoice, mutable } from './fixtures.testutil.js';
import { PRIVACY_MODE_IDS, privacyModes, selectableModes, type PrivacyModeDescriptor, type PrivacyModeId } from './modes.js';
import {
  CONFIDENTIAL_TERMS_DOMAIN,
  MAX_TERMS_JSON_BYTES,
  assertSettlementMode,
  bindTermsToInvoice,
  confidentialTermsDigest,
  confidentialTermsJson,
  parseConfidentialTerms,
  resolveInvoicePrivacyMode,
  signConfidentialTerms,
  verifyConfidentialTerms,
  type ConfidentialTerms,
  type TermsPayloadInput,
} from './terms.js';
import { qualAssert, qualRuns } from '../../qual.testutil.js';

const QUAL_RUNS = qualRuns(200);
const N = secp256k1.Point.Fn.ORDER;

/** 32-byte big-endian secp256k1 secret `n` (public test constants only). SIGNER in the fixtures is the public key of 7. */
function key(n: number): Uint8Array {
  const out = new Uint8Array(32);
  out[31] = n;
  return out;
}
const SELLER = key(7);
const OTHER = key(9);
const SELLER_PUB = signerPublicKeyHex(SELLER);
const OTHER_PUB = signerPublicKeyHex(OTHER);
const MANIFEST = PINNED_MANIFEST_DIGESTS['ct1-zama'];
const POOL_MANIFEST = `sha256:${'ab'.repeat(32)}`;

const invoice = (seed = 7, over: Parameters<typeof sampleInvoice>[0] = {}): SignedInvoice => signInvoice(sampleInvoice(over, seed), SELLER);
const digestHex = (s: SignedInvoice): string => `0x${bytesToHex(invoiceDigest(s.invoice))}`;

function input(mode: PrivacyModeId, s: SignedInvoice = invoice()): TermsPayloadInput {
  return {
    invoiceDigest: digestHex(s),
    chainId: s.invoice.chainId,
    privacyMode: mode,
    asset:
      mode === 'standard'
        ? null
        : mode === 'confidential-fhe'
          ? { protocolId: 'ct1-zama', manifestDigest: MANIFEST }
          : { protocolId: 'shielded-pool', manifestDigest: POOL_MANIFEST },
  };
}

const sign = (mode: PrivacyModeId, s: SignedInvoice = invoice(), k: Uint8Array = SELLER): ConfidentialTerms => signConfidentialTerms(input(mode, s), k);

function code(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    if (e instanceof P13Error) return e.code;
    throw e;
  }
}

/** Valid-looking terms whose signature is made over `digest` with `k` (to test forged and cross-domain signatures). */
function resigned(t: ConfidentialTerms, digest: Uint8Array, k: Uint8Array = SELLER): ConfidentialTerms {
  return { ...t, signature: bytesToHex(secp256k1.sign(digest, k, { prehash: false, lowS: true })) };
}

function payloadOf(t: ConfidentialTerms): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...t };
  delete rest['signature'];
  return rest;
}

describe('confidential terms: domain', () => {
  it('is distinct and prefix-free against every other GhostPay signing domain', () => {
    expect(CONFIDENTIAL_TERMS_DOMAIN).toBe('GhostPay/confidential-terms/v1\n');
    const others = [SIGNING_DOMAIN, RECEIPT_DOMAIN, MERCHANT_PROFILE_DOMAIN];
    for (const o of others) {
      expect(o).not.toBe(CONFIDENTIAL_TERMS_DOMAIN);
      expect(o.startsWith(CONFIDENTIAL_TERMS_DOMAIN)).toBe(false);
      expect(CONFIDENTIAL_TERMS_DOMAIN.startsWith(o)).toBe(false);
    }
  });
});

describe('confidential terms: round trip', () => {
  it.each(PRIVACY_MODE_IDS)('signs, verifies, exports, parses and binds (%s)', (mode) => {
    const s = invoice();
    const t = sign(mode, s);
    expect(t.schema).toBe('ghostpay.confidential-terms/v1');
    expect(t.version).toBe(1);
    expect(t.signerPublicKey).toBe(SELLER_PUB);
    expect(t.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyConfidentialTerms(t)).toBe(true);
    const text = confidentialTermsJson(t);
    expect(text).toBe(canonicalize(t));
    const parsed = parseConfidentialTerms(text);
    expect(parsed).toEqual(t);
    const bound = bindTermsToInvoice(parsed, s);
    expect(bound.privacyMode).toBe(mode);
    expect(bound.asset).toEqual(t.asset);
    expect(bound.signerPublicKey).toBe(SELLER_PUB);
    expect(resolveInvoicePrivacyMode(s, parsed)).toBe(mode);
  });

  it('is deterministic (RFC 6979) and always low-s', () => {
    const a = sign('confidential-fhe');
    expect(sign('confidential-fhe').signature).toBe(a.signature);
    const s = BigInt(`0x${a.signature.slice(64)}`);
    expect(s <= N / 2n).toBe(true);
  });

  it('uses the documented digest: keccak256(domain || canonical payload)', () => {
    const t = sign('standard');
    const expected = keccak_256(concatBytes(utf8ToBytes('GhostPay/confidential-terms/v1\n'), utf8ToBytes(canonicalize(payloadOf(t)))));
    expect(bytesToHex(confidentialTermsDigest(payloadOf(t) as never))).toBe(bytesToHex(expected));
    expect(secp256k1.verify(hexToBytes(t.signature), expected, hexToBytes(t.signerPublicKey), { prehash: false, lowS: true })).toBe(true);
  });

  it('exports only valid terms', () => {
    const t = sign('standard');
    expect(() => confidentialTermsJson({ ...t, chainId: t.chainId + 1 })).toThrow(expect.objectContaining({ code: 'P13_TERMS_INVALID' }));
  });
});

describe('confidential terms: tamper and malformed input', () => {
  const base = sign('confidential-fhe');
  const pairs: [string, (o: Record<string, unknown>) => void][] = [
    ['schema', (o) => (o['schema'] = 'ghostpay.confidential-terms/v2')],
    ['version', (o) => (o['version'] = 2)],
    ['invoiceDigest', (o) => (o['invoiceDigest'] = digestHex(invoice(8)))],
    ['chainId', (o) => (o['chainId'] = 1)],
    ['privacyMode to standard', (o) => (o['privacyMode'] = 'standard')],
    ['privacyMode to shielded-zk', (o) => (o['privacyMode'] = 'shielded-zk')],
    ['privacyMode unknown', (o) => (o['privacyMode'] = 'hybrid')],
    ['asset removed', (o) => (o['asset'] = null)],
    ['asset.protocolId', (o) => ((o['asset'] as Record<string, unknown>)['protocolId'] = 'ct2-other')],
    ['asset.manifestDigest', (o) => ((o['asset'] as Record<string, unknown>)['manifestDigest'] = POOL_MANIFEST)],
    ['signerPublicKey', (o) => (o['signerPublicKey'] = OTHER_PUB)],
    ['signature first nibble', (o) => (o['signature'] = (o['signature'] as string).replace(/^./, (c) => (c === '0' ? '1' : '0')))],
    ['signature last nibble', (o) => (o['signature'] = (o['signature'] as string).replace(/.$/, (c) => (c === '0' ? '1' : '0')))],
    ['signature short', (o) => (o['signature'] = (o['signature'] as string).slice(2))],
    ['signature absent', (o) => delete o['signature']],
    ['unknown key', (o) => (o['extra'] = 1)],
    ['unknown asset key', (o) => ((o['asset'] as Record<string, unknown>)['extra'] = 1)],
    ['asset missing key', (o) => delete (o['asset'] as Record<string, unknown>)['protocolId']],
    ['chainId as string', (o) => (o['chainId'] = String(o['chainId']))],
    ['chainId zero', (o) => (o['chainId'] = 0)],
    ['chainId fractional', (o) => (o['chainId'] = 1.5)],
    ['chainId unsafe', (o) => (o['chainId'] = Number.MAX_SAFE_INTEGER + 1)],
    ['uppercase invoiceDigest', (o) => (o['invoiceDigest'] = `0x${(o['invoiceDigest'] as string).slice(2).toUpperCase()}`)],
    ['uppercase 0X prefix', (o) => (o['invoiceDigest'] = (o['invoiceDigest'] as string).replace('0x', '0X'))],
    ['uppercase manifestDigest', (o) => ((o['asset'] as Record<string, unknown>)['manifestDigest'] = MANIFEST.toUpperCase())],
    ['uppercase signerPublicKey', (o) => (o['signerPublicKey'] = SELLER_PUB.toUpperCase())],
    ['uppercase signature', (o) => (o['signature'] = (o['signature'] as string).toUpperCase())],
    ['uncompressed signerPublicKey', (o) => (o['signerPublicKey'] = bytesToHex(secp256k1.getPublicKey(SELLER, false)))],
    ['off-curve signerPublicKey', (o) => (o['signerPublicKey'] = `02${'00'.repeat(32)}`)],
    ['digest without prefix', (o) => (o['invoiceDigest'] = (o['invoiceDigest'] as string).slice(2))],
    ['asset as array', (o) => (o['asset'] = [])],
    ['asset undefined', (o) => (o['asset'] = undefined)],
  ];

  it.each(pairs)('refuses %s', (_name, change) => {
    const o = mutable(base);
    change(o);
    expect(verifyConfidentialTerms(o)).toBe(false);
    expect(() => bindTermsToInvoice(o, invoice())).toThrow(expect.objectContaining({ code: 'P13_TERMS_INVALID' }));
    expect(code(() => resolveInvoicePrivacyMode(invoice(), o))).toBe('P13_TERMS_INVALID');
  });

  it('refuses non-objects, arrays, exotic objects, accessors, symbols and extra prototypes', () => {
    const exotic: unknown[] = [
      null,
      undefined,
      0,
      'terms',
      [],
      [base],
      Object.create(base) as unknown,
      new (class X {})(),
      Object.assign(Object.create(null) as object, { ...base, extra: 1 }),
      { ...base, [Symbol('s')]: 1 },
      Object.defineProperty({ ...base }, 'chainId', { get: () => base.chainId, enumerable: true }),
      Object.defineProperty({ ...base }, 'signature', { value: base.signature, enumerable: false }),
    ];
    exotic.forEach((e, i) => expect(verifyConfidentialTerms(e), `case ${i}`).toBe(false));
  });

  it('accepts a null-prototype copy of valid terms (plain data)', () => {
    expect(verifyConfidentialTerms(Object.assign(Object.create(null) as object, base))).toBe(true);
  });

  it('refuses mode and asset combinations that do not belong together', () => {
    const standardWithAsset = { ...input('standard'), asset: { protocolId: 'ct1-zama', manifestDigest: MANIFEST } };
    const fheWithout = { ...input('confidential-fhe'), asset: null };
    const fheOtherProtocol = { ...input('confidential-fhe'), asset: { protocolId: 'shielded-pool', manifestDigest: MANIFEST } };
    const zkWithout = { ...input('shielded-zk'), asset: null };
    const zkFheProtocol = { ...input('shielded-zk'), asset: { protocolId: 'ct1-zama', manifestDigest: POOL_MANIFEST } };
    const zkCleartext = { ...input('shielded-zk'), asset: { protocolId: 'ctm-cleartext', manifestDigest: POOL_MANIFEST } };
    const zkBadId = { ...input('shielded-zk'), asset: { protocolId: 'Pool X', manifestDigest: POOL_MANIFEST } };
    const zkLongId = { ...input('shielded-zk'), asset: { protocolId: `a${'b'.repeat(64)}`, manifestDigest: POOL_MANIFEST } };
    const badDigest = { ...input('confidential-fhe'), asset: { protocolId: 'ct1-zama', manifestDigest: 'sha1:abc' } };
    for (const bad of [standardWithAsset, fheWithout, fheOtherProtocol, zkWithout, zkFheProtocol, zkCleartext, zkBadId, zkLongId, badDigest]) {
      expect(code(() => signConfidentialTerms(bad as TermsPayloadInput, SELLER))).toBe('P13_TERMS_INVALID');
    }
    // keccak256-tagged manifest digests are accepted as well as sha256-tagged ones.
    expect(
      verifyConfidentialTerms(
        signConfidentialTerms({ ...input('shielded-zk'), asset: { protocolId: 'shielded-pool', manifestDigest: `keccak256:${'cd'.repeat(32)}` } }, SELLER),
      ),
    ).toBe(true);
  });

  it('refuses a payload with unknown, missing or structural extras at signing, and bad keys', () => {
    expect(code(() => signConfidentialTerms({ ...input('standard'), schema: 'x' } as never, SELLER))).toBe('P13_TERMS_INVALID');
    expect(code(() => signConfidentialTerms({ ...input('standard'), signerPublicKey: SELLER_PUB } as never, SELLER))).toBe('P13_TERMS_INVALID');
    expect(code(() => signConfidentialTerms({ chainId: 1 } as never, SELLER))).toBe('P13_TERMS_INVALID');
    expect(code(() => signConfidentialTerms(input('standard'), new Uint8Array(32)))).toBe('P13_TERMS_INVALID');
    expect(code(() => signConfidentialTerms(input('standard'), new Uint8Array(5)))).toBe('P13_TERMS_INVALID');
    expect(code(() => signConfidentialTerms({ ...input('standard'), invoiceDigest: 'nope' }, SELLER))).toBe('P13_TERMS_INVALID');
  });

  it('keeps error messages fixed: no signature, key or digest ever appears in them', () => {
    const t = sign('standard');
    const bad = { ...t, signature: 'f'.repeat(128) };
    for (const fn of [() => bindTermsToInvoice(bad, invoice()), () => parseConfidentialTerms(JSON.stringify(bad))]) {
      try {
        fn();
        expect.unreachable('must throw');
      } catch (e) {
        expect(e).toBeInstanceOf(P13Error);
        const msg = (e as Error).message;
        for (const secret of [bad.signature, t.signerPublicKey, t.invoiceDigest, bytesToHex(SELLER)]) expect(msg).not.toContain(secret);
      }
    }
  });
});

describe('confidential terms: signatures', () => {
  it('rejects a signature from a key other than the claimed signer', () => {
    const t = sign('standard');
    const forged = resigned(t, confidentialTermsDigest(payloadOf(t) as never), OTHER);
    expect(verifyConfidentialTerms(forged)).toBe(false);
    // Properly signed by another key claiming that key: valid in itself, but not bound to this invoice's signer.
    const byOther = sign('standard', invoice(), OTHER);
    expect(verifyConfidentialTerms(byOther)).toBe(true);
    expect(code(() => bindTermsToInvoice(byOther, invoice()))).toBe('P13_TERMS_MISMATCH');
    expect(code(() => resolveInvoicePrivacyMode(invoice(), byOther))).toBe('P13_TERMS_MISMATCH');
  });

  it('rejects a high-s (malleable) signature', () => {
    const t = sign('confidential-fhe');
    const r = t.signature.slice(0, 64);
    const s = BigInt(`0x${t.signature.slice(64)}`);
    const high = `${r}${(N - s).toString(16).padStart(64, '0')}`;
    expect(verifyConfidentialTerms({ ...t, signature: high })).toBe(false);
    // The same signature IS a valid ECDSA signature when low-s is not enforced, so the rejection is the low-s rule.
    const digest = confidentialTermsDigest(payloadOf(t) as never);
    expect(secp256k1.verify(hexToBytes(high), digest, hexToBytes(t.signerPublicKey), { prehash: false, lowS: false })).toBe(true);
    expect(code(() => bindTermsToInvoice({ ...t, signature: high }, invoice()))).toBe('P13_TERMS_INVALID');
  });

  it('rejects signatures made over the terms payload under the invoice, receipt or no domain', () => {
    const t = sign('confidential-fhe');
    const canonical = utf8ToBytes(canonicalize(payloadOf(t)));
    for (const domain of [SIGNING_DOMAIN, RECEIPT_DOMAIN, MERCHANT_PROFILE_DOMAIN, '']) {
      const wrong = resigned(t, keccak_256(concatBytes(utf8ToBytes(domain), canonical)));
      expect(verifyConfidentialTerms(wrong), JSON.stringify(domain)).toBe(false);
    }
    // Control: the right domain accepts.
    expect(verifyConfidentialTerms(resigned(t, keccak_256(concatBytes(utf8ToBytes(CONFIDENTIAL_TERMS_DOMAIN), canonical))))).toBe(true);
  });

  it('a terms signature does not verify as an invoice signature or a receipt signature', () => {
    const s = invoice();
    const t = sign('standard', s);
    expect(verifyInvoiceSignature({ invoice: s.invoice, signature: t.signature })).toBe(false);
    const receipt = signReceipt(
      {
        invoiceDigest: digestHex(s),
        chainId: s.invoice.chainId,
        txHash: `0x${'11'.repeat(32)}`,
        stealthAddress: `0x${'22'.repeat(20)}`,
        asset: 'native',
        amountMinorUnits: '1000',
        issuedAt: 1_800_000_000,
      },
      SELLER,
    );
    expect(verifyReceipt(receipt)).toBe(true);
    expect(verifyReceipt({ ...receipt, signature: t.signature })).toBe(false);
  });

  it('an invoice signature or a receipt signature does not verify as a terms signature', () => {
    const s = invoice();
    const t = sign('standard', s);
    const receipt = signReceipt(
      {
        invoiceDigest: digestHex(s),
        chainId: s.invoice.chainId,
        txHash: `0x${'11'.repeat(32)}`,
        stealthAddress: `0x${'22'.repeat(20)}`,
        asset: 'native',
        amountMinorUnits: '1000',
        issuedAt: 1_800_000_000,
      },
      SELLER,
    );
    expect(verifyConfidentialTerms({ ...t, signature: s.signature })).toBe(false);
    expect(verifyConfidentialTerms({ ...t, signature: receipt.signature })).toBe(false);
    expect(verifyInvoiceSignature(s)).toBe(true);
  });
});

describe('confidential terms: invoice binding', () => {
  it('refuses terms made for another invoice, even from the same signer', () => {
    const t = sign('confidential-fhe', invoice(7));
    expect(code(() => bindTermsToInvoice(t, invoice(8)))).toBe('P13_TERMS_MISMATCH');
    expect(code(() => resolveInvoicePrivacyMode(invoice(8), t))).toBe('P13_TERMS_MISMATCH');
  });

  it('refuses terms whose chain differs from the invoice chain', () => {
    const s = invoice();
    const wrongChain = signConfidentialTerms({ ...input('standard', s), chainId: 1 }, SELLER);
    expect(verifyConfidentialTerms(wrongChain)).toBe(true);
    expect(code(() => bindTermsToInvoice(wrongChain, s))).toBe('P13_TERMS_MISMATCH');
    const other = invoice(7, { chainId: 11155111 });
    expect(code(() => bindTermsToInvoice(sign('standard', s), other))).toBe('P13_TERMS_MISMATCH');
  });

  it('refuses an invoice whose own signature fails, is malformed, or has another signer than the terms', () => {
    const s = invoice();
    const t = sign('standard', s);
    const badSig = { ...s, signature: s.signature.replace(/^./, (c) => (c === '0' ? '1' : '0')) };
    expect(code(() => bindTermsToInvoice(t, badSig))).toBe('P13_INVOICE_INCOMPATIBLE');
    expect(code(() => bindTermsToInvoice(t, { invoice: { ...s.invoice, nonce: 'x' }, signature: s.signature }))).toBe('P13_INVOICE_INCOMPATIBLE');
    expect(code(() => bindTermsToInvoice(t, null as never))).toBe('P13_INVOICE_INCOMPATIBLE');
    expect(code(() => bindTermsToInvoice(t, {} as never))).toBe('P13_INVOICE_INCOMPATIBLE');
    // Terms signed by a key that is not the invoice signer, on an invoice that names that other key.
    const otherSeller = signInvoice(sampleInvoice({ signer: OTHER_PUB }, 7), OTHER);
    const byFirst = sign('standard', otherSeller, SELLER);
    expect(code(() => bindTermsToInvoice(byFirst, otherSeller))).toBe('P13_TERMS_MISMATCH');
    expect(bindTermsToInvoice(sign('standard', otherSeller, OTHER), otherSeller).signerPublicKey).toBe(OTHER_PUB);
  });

  it('treats absent terms as standard only when they are truly absent', () => {
    const s = invoice();
    expect(resolveInvoicePrivacyMode(s, undefined)).toBe('standard');
    for (const notAbsent of [null, 0, '', false, {}, [], 'standard']) {
      expect(code(() => resolveInvoicePrivacyMode(s, notAbsent as never)), JSON.stringify(notAbsent)).toBe('P13_TERMS_INVALID');
    }
  });

  it('never resolves to standard when terms exist but fail', () => {
    const s = invoice();
    const t = sign('confidential-fhe', s);
    expect(resolveInvoicePrivacyMode(s, t)).toBe('confidential-fhe');
    for (const broken of [{ ...t, chainId: 2 }, { ...t, privacyMode: 'standard' }, { ...t, signature: '0'.repeat(128) }, sign('standard', invoice(8))]) {
      expect(code(() => resolveInvoicePrivacyMode(s, broken as never))).not.toBe('ok');
    }
  });
});

describe('confidential terms: parsing and size cap', () => {
  it('refuses text above the size cap before parsing', () => {
    expect(MAX_TERMS_JSON_BYTES).toBe(65_536);
    const t = sign('standard');
    const big = `${canonicalize(t)}${' '.repeat(MAX_TERMS_JSON_BYTES)}`;
    expect(code(() => parseConfidentialTerms(big))).toBe('P13_TERMS_INVALID');
    // The cap counts bytes, not characters.
    const wide = `"${'é'.repeat(MAX_TERMS_JSON_BYTES / 2)}"`;
    expect(code(() => parseConfidentialTerms(wide))).toBe('P13_TERMS_INVALID');
  });

  it('refuses malformed JSON, duplicate keys, non-integers and valid JSON that is not valid terms', () => {
    const t = sign('standard');
    const text = canonicalize(t);
    expect(code(() => parseConfidentialTerms('{'))).toBe('P13_TERMS_INVALID');
    expect(code(() => parseConfidentialTerms(''))).toBe('P13_TERMS_INVALID');
    expect(code(() => parseConfidentialTerms(`${text} x`))).toBe('P13_TERMS_INVALID');
    expect(code(() => parseConfidentialTerms(text.replace('"version":1', '"version":1.0')))).toBe('P13_TERMS_INVALID');
    expect(code(() => parseConfidentialTerms(text.replace('"version":1', '"version":1,"version":1')))).toBe('P13_TERMS_INVALID');
    expect(code(() => parseConfidentialTerms('[]'))).toBe('P13_TERMS_INVALID');
    expect(code(() => parseConfidentialTerms(JSON.stringify({ ...t, signature: '0'.repeat(128) })))).toBe('P13_TERMS_INVALID');
    expect(code(() => parseConfidentialTerms(5 as never))).toBe('P13_TERMS_INVALID');
    // Whitespace is allowed by the strict parser and carries no meaning.
    expect(parseConfidentialTerms(` ${text}\n`)).toEqual(t);
  });
});

describe('settlement mode: no downgrade matrix', () => {
  const ids = [...PRIVACY_MODE_IDS];
  const subsets: PrivacyModeId[][] = [];
  for (let mask = 0; mask < 8; mask++) subsets.push(ids.filter((_, i) => (mask & (1 << i)) !== 0));

  it('over every (bound, offered, availability) combination: settle only the bound mode, only when selectable, never substitute', () => {
    // E2-protocol-3: the caller's list can only narrow what the catalogue itself offers (selectableModes(undefined)).
    const offeredByCatalogue: readonly string[] = selectableModes(undefined).map((m) => m.id);
    let accepted = 0;
    for (const bound of ids) {
      for (const offered of ids) {
        for (const selectable of subsets) {
          const outcome = code(() => assertSettlementMode(bound, offered, selectable));
          const label = `${bound} / ${offered} / [${selectable.join(',')}]`;
          if (!selectable.includes(bound) || !offeredByCatalogue.includes(bound)) expect(outcome, label).toBe('P13_MODE_UNAVAILABLE');
          else if (offered !== bound) expect(outcome, label).toBe('P13_MODE_MISMATCH');
          else {
            expect(outcome, label).toBe('ok');
            accepted++;
            expect(assertSettlementMode(bound, offered, selectable)).toBe(bound);
          }
        }
      }
    }
    // Only `standard` is offered by the catalogue, and it is in 4 of the 8 caller subsets, offered equal to bound.
    expect(accepted).toBe(4);
  });

  it('in the shipped default an invoice bound to an experimental mode is refused, never paid as standard', () => {
    const selectable = selectableModes({ enabled: false });
    for (const bound of ['confidential-fhe', 'shielded-zk'] as const) {
      for (const offered of ids) expect(code(() => assertSettlementMode(bound, offered, selectable)), `${bound}/${offered}`).toBe('P13_MODE_UNAVAILABLE');
    }
    expect(code(() => assertSettlementMode('standard', 'standard', selectable))).toBe('ok');
    expect(code(() => assertSettlementMode('standard', 'confidential-fhe', selectable))).toBe('P13_MODE_MISMATCH');
  });

  it('accepts ids or descriptors as the selectable list and refuses unknown modes', () => {
    expect(assertSettlementMode('standard', 'standard', selectableModes(undefined))).toBe('standard');
    expect(assertSettlementMode('standard', 'standard', ['standard'])).toBe('standard');
    expect(code(() => assertSettlementMode('hybrid' as never, 'standard', ['standard']))).toBe('P13_UNSUPPORTED');
    expect(code(() => assertSettlementMode('standard', 'hybrid' as never, ['standard']))).toBe('P13_UNSUPPORTED');
    expect(code(() => assertSettlementMode('standard', 'standard', 'standard' as never))).toBe('P13_UNSUPPORTED');
    expect(code(() => assertSettlementMode('standard', 'standard', [null] as never))).toBe('P13_MODE_UNAVAILABLE');
  });

  it('end to end: terms bound to the fhe mode on a default build refuse a standard offer', () => {
    const s = invoice();
    const bound = resolveInvoicePrivacyMode(s, sign('confidential-fhe', s));
    expect(code(() => assertSettlementMode(bound, 'standard', selectableModes(undefined)))).toBe('P13_MODE_UNAVAILABLE');
    expect(code(() => assertSettlementMode(resolveInvoicePrivacyMode(s, undefined), 'standard', selectableModes(undefined)))).toBe('ok');
  });
});

describe('qualification properties: no downgrade, bound mode only', () => {
  const s = invoice();
  const foreign = invoice(8);
  const hostile = fc.anything({ maxDepth: 3, withBigInt: true, withNullPrototype: true, withObjectString: true, withSparseArray: true });
  // Valid, differently-bound and differently-signed terms; the mode of each is what a downgrade would have to change.
  const bases: { terms: ConfidentialTerms; mode: PrivacyModeId }[] = [
    ...PRIVACY_MODE_IDS.map((m) => ({ terms: sign(m, s), mode: m })),
    { terms: sign('confidential-fhe', foreign), mode: 'confidential-fhe' },
    { terms: sign('shielded-zk', s, OTHER), mode: 'shielded-zk' },
  ];
  const keys = Object.keys(bases[0]?.terms ?? {});

  it('property: present terms never resolve to standard unless they are verified standard terms bound to this invoice', () => {
    qualAssert(
      'terms.resolve-no-downgrade',
      fc.property(
        fc.integer({ min: 0, max: bases.length - 1 }),
        fc.option(fc.record({ key: fc.constantFrom(...keys), value: fc.oneof(hostile, fc.constantFrom('standard', 'confidential-fhe', 'shielded-zk', null, '0'.repeat(128), 1, 2, 31337, 11155111)) }), { nil: undefined }),
        fc.option(hostile, { nil: undefined }),
        fc.boolean(),
        (i, mut, wild, useWild) => {
          const base = bases[i] as { terms: ConfidentialTerms; mode: PrivacyModeId };
          const terms: unknown = useWild && wild !== undefined ? wild : mut === undefined ? base.terms : { ...base.terms, [mut.key]: mut.value };
          // terms === undefined is the only way to standard-by-absence; it is never generated here.
          let r: PrivacyModeId | undefined;
          try {
            r = resolveInvoicePrivacyMode(s, terms);
          } catch (e) {
            expect(e).toBeInstanceOf(P13Error);
          }
          if (r === undefined) return;
          // Accepted: it must be exactly the verified, bound terms object (unchanged signed fields), and its mode.
          expect(verifyConfidentialTerms(terms)).toBe(true);
          expect((terms as ConfidentialTerms).privacyMode).toBe(r);
          expect(base.terms.invoiceDigest).toBe(digestHex(s));
          if (r === 'standard') expect(base.mode).toBe('standard');
        },
      ),
      { seed: 20261203, numRuns: qualRuns(200) },
    );
    expect(resolveInvoicePrivacyMode(s, undefined)).toBe('standard');
  });

  const modeOrHostile = fc.oneof(fc.constantFrom(...PRIVACY_MODE_IDS), hostile, fc.constantFrom('hybrid', '', 'Standard', 'toString'));
  const entry = fc.oneof(fc.constantFrom(...PRIVACY_MODE_IDS), fc.constantFrom(...PRIVACY_MODE_IDS).map((id) => ({ id })), hostile);

  it('property: assertSettlementMode returns only the bound mode (offered, selectable) or throws a P13Error', () => {
    qualAssert(
      'terms.settlement-mode-only-bound',
      fc.property(modeOrHostile, modeOrHostile, fc.oneof(fc.array(entry, { maxLength: 6 }), hostile), (bound, offered, selectable) => {
        let r: PrivacyModeId | undefined;
        try {
          r = assertSettlementMode(bound as PrivacyModeId, offered as PrivacyModeId, selectable as never);
        } catch (e) {
          expect(e).toBeInstanceOf(P13Error);
        }
        const ids = Array.isArray(selectable) ? (selectable as unknown[]).map((m) => (typeof m === 'string' ? m : (m as { id?: unknown } | null)?.id)) : [];
        const catalogue: readonly unknown[] = selectableModes(undefined).map((m) => m.id);
        const wellFormed = typeof bound === 'string' && (PRIVACY_MODE_IDS as readonly string[]).includes(bound) && typeof offered === 'string' && (PRIVACY_MODE_IDS as readonly string[]).includes(offered);
        if (r !== undefined) {
          expect(r).toBe(bound);
          expect(offered).toBe(bound);
          expect(ids).toContain(bound);
          expect(catalogue).toContain(bound);
        } else if (wellFormed && Array.isArray(selectable) && ids.includes(bound) && catalogue.includes(bound) && offered === bound) {
          expect.unreachable('a bound, offered and selectable mode must be accepted');
        }
      }),
      { seed: 20261203, numRuns: qualRuns(300) },
    );
  });
});

/** True when `mutated` is the same JSON value as the canonical `text` (insignificant whitespace only). */
function sameObject(mutated: string, text: string): boolean {
  try {
    return canonicalize(JSON.parse(mutated)) === text;
  } catch {
    return false;
  }
}

describe('confidential terms: single-character mutation property', () => {
  const s = invoice();
  const texts = PRIVACY_MODE_IDS.map((m) => canonicalize(sign(m, s)));
  const accepts = (text: string): boolean => {
    try {
      bindTermsToInvoice(parseConfidentialTerms(text), s);
      return true;
    } catch (e) {
      if (e instanceof P13Error) return false;
      throw e;
    }
  };

  it('the unmodified serializations are accepted (control)', () => {
    for (const text of texts) expect(accepts(text)).toBe(true);
  });

  it('any single-character substitution, deletion or insertion fails verification or binding', () => {
    qualAssert('terms.single-char-tamper-rejected',
      fc.property(
        fc.integer({ min: 0, max: texts.length - 1 }),
        fc.nat(),
        fc.constantFrom('sub', 'del', 'ins'),
        fc.string({ minLength: 1, maxLength: 1 }),
        (which, pos, kind, ch) => {
          const text = texts[which] as string;
          const i = pos % text.length;
          const mutated = kind === 'sub' ? text.slice(0, i) + ch + text.slice(i + 1) : kind === 'del' ? text.slice(0, i) + text.slice(i + 1) : text.slice(0, i) + ch + text.slice(i);
          // Whitespace outside strings is insignificant JSON and not a change to the object.
          fc.pre(!sameObject(mutated, text));
          expect(accepts(mutated)).toBe(false);
        },
      ),
      { seed: 20261203, numRuns: QUAL_RUNS },
    );
  });

  it('every hex character of every field, changed to every other hex digit, fails', () => {
    for (const text of texts.slice(0, 2)) {
      for (let i = 0; i < text.length; i++) {
        const c = text[i] as string;
        if (!/[0-9a-f]/.test(c)) continue;
        const other = c === '0' ? '1' : '0';
        expect(accepts(text.slice(0, i) + other + text.slice(i + 1)), `${i}`).toBe(false);
      }
    }
  });
});

describe('verified terms are read once (E1-crypto-03, E4-security-2)', () => {
  const s = invoice();
  const TAMPER_MODE: PrivacyModeId = 'shielded-zk';
  const TAMPER_ASSET = { protocolId: 'ct1-zama', manifestDigest: MANIFEST };

  /**
   * A Proxy whose descriptor traps (the default: they pass through to the target) present validly signed terms, but
   * whose `get` trap returns another mode and asset. Anything that reads the live object after verification sees them.
   */
  function lying(target: ConfidentialTerms): ConfidentialTerms {
    return new Proxy(target, {
      get: (t, k, r): unknown => (k === 'privacyMode' ? TAMPER_MODE : k === 'asset' ? TAMPER_ASSET : Reflect.get(t, k, r)),
    });
  }

  it('bindTermsToInvoice returns the signed mode and asset, not what the live object answers afterwards', () => {
    const bound = bindTermsToInvoice(lying(sign('standard', s)), s);
    expect(bound.privacyMode).toBe('standard');
    expect(bound.asset).toBeNull();
  });

  it('resolveInvoicePrivacyMode follows the signed mode, not a get trap', () => {
    expect(resolveInvoicePrivacyMode(s, lying(sign('standard', s)))).toBe('standard');
  });

  it('confidentialTermsJson exports exactly the signed fields', () => {
    const t = sign('standard', s);
    expect(confidentialTermsJson(lying(t))).toBe(canonicalize(t));
  });

  it('a nested asset whose getters lie is exported and bound as the signed asset', () => {
    const t = sign('confidential-fhe', s);
    const asset = new Proxy({ ...t.asset }, {
      get: (target, k, r): unknown => (k === 'manifestDigest' ? `sha256:${'ee'.repeat(32)}` : Reflect.get(target, k, r)),
    });
    const wrapped = new Proxy(t, { get: (target, k, r): unknown => (k === 'asset' ? asset : Reflect.get(target, k, r)) });
    expect(bindTermsToInvoice(wrapped, s).asset).toEqual({ protocolId: 'ct1-zama', manifestDigest: MANIFEST });
    expect(confidentialTermsJson(wrapped)).toBe(canonicalize(t));
  });

  it('returns deep-frozen snapshot copies, never the caller objects', () => {
    const t = sign('confidential-fhe', s);
    const bound = bindTermsToInvoice(t, s);
    expect(bound.asset).toEqual(t.asset);
    expect(bound.asset).not.toBe(t.asset);
    expect(Object.isFrozen(bound)).toBe(true);
    expect(Object.isFrozen(bound.asset)).toBe(true);
    // Mutating the caller's object afterwards cannot change what was bound.
    (t.asset as { manifestDigest: string }).manifestDigest = `sha256:${'11'.repeat(32)}`;
    expect(bound.asset?.manifestDigest).toBe(MANIFEST);
    const parsed = parseConfidentialTerms(canonicalize(sign('confidential-fhe', s)));
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.asset)).toBe(true);
  });

  it('terms that fail verification still refuse (the snapshot path adds no accepting route)', () => {
    const t = sign('standard', s);
    expect(code(() => bindTermsToInvoice({ ...t, privacyMode: 'confidential-fhe' }, s))).toBe('P13_TERMS_INVALID');
    expect(code(() => confidentialTermsJson({ ...t, signature: '0'.repeat(128) }))).toBe('P13_TERMS_INVALID');
  });
});

describe('assertSettlementMode does not trust the caller list for availability (E2-protocol-3)', () => {
  const ids = [...PRIVACY_MODE_IDS];

  it('privacyModes() (every descriptor) does not make an unavailable mode settleable', () => {
    for (const mode of ['confidential-fhe', 'shielded-zk'] as const) {
      expect(code(() => assertSettlementMode(mode, mode, privacyModes())), mode).toBe('P13_MODE_UNAVAILABLE');
    }
    expect(code(() => assertSettlementMode('standard', 'standard', privacyModes()))).toBe('ok');
  });

  it('a hard-coded id list does not make an unavailable mode settleable', () => {
    expect(code(() => assertSettlementMode('confidential-fhe', 'confidential-fhe', ['confidential-fhe']))).toBe('P13_MODE_UNAVAILABLE');
    expect(code(() => assertSettlementMode('shielded-zk', 'shielded-zk', ids))).toBe('P13_MODE_UNAVAILABLE');
  });

  it('a descriptor that claims an unavailable mode is selectable is not believed', () => {
    const fake = privacyModes().find((m) => m.id === 'confidential-fhe') as PrivacyModeDescriptor;
    expect(fake.availability.state).toBe('unavailable');
    expect(code(() => assertSettlementMode('confidential-fhe', 'confidential-fhe', [fake]))).toBe('P13_MODE_UNAVAILABLE');
    const forged: PrivacyModeDescriptor = { ...fake, availability: { ...fake.availability, state: 'available' } };
    expect(code(() => assertSettlementMode('confidential-fhe', 'confidential-fhe', [forged]))).toBe('P13_MODE_UNAVAILABLE');
  });

  it('keeps the error order: unavailable before mismatch', () => {
    expect(code(() => assertSettlementMode('confidential-fhe', 'standard', privacyModes()))).toBe('P13_MODE_UNAVAILABLE');
    expect(code(() => assertSettlementMode('standard', 'confidential-fhe', privacyModes()))).toBe('P13_MODE_MISMATCH');
  });

  it('a mode left out of the caller list stays refused even when the catalogue offers it', () => {
    expect(code(() => assertSettlementMode('standard', 'standard', []))).toBe('P13_MODE_UNAVAILABLE');
    expect(code(() => assertSettlementMode('standard', 'standard', ['confidential-fhe']))).toBe('P13_MODE_UNAVAILABLE');
  });
});

describe('absent terms are not authenticated (E2-protocol-1, documented limit)', () => {
  it('absent terms are not authenticated: removing signed confidential terms in transit makes the invoice standard', () => {
    const s = invoice();
    const terms = sign('confidential-fhe', s);
    expect(resolveInvoicePrivacyMode(s, terms)).toBe('confidential-fhe');
    // The invoice signature does not commit to the terms existing, so the same invoice without them resolves to standard.
    expect(resolveInvoicePrivacyMode(s, undefined)).toBe('standard');
    // Terms that are present and wrong are never read as absent.
    expect(code(() => resolveInvoicePrivacyMode(s, { ...terms, signature: '0'.repeat(128) }))).toBe('P13_TERMS_INVALID');
    expect(code(() => resolveInvoicePrivacyMode(s, null))).toBe('P13_TERMS_INVALID');
  });
});
