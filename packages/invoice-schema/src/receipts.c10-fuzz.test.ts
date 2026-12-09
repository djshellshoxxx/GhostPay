import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  bindReceiptToInvoice, MAX_RECEIPT_JSON_BYTES, parseVerifiedReceipt, verifyReceipt,
  type ReceiptInvoiceBinding,
} from './receipts.js';
import { C10_BINDING, C10_RECEIPT } from './receipts.c10.testutil.js';

// Keep the real verification implementation. Instrument only signing, which these APIs must never invoke.
vi.mock('@noble/curves/secp256k1.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@noble/curves/secp256k1.js')>();
  return { ...actual, secp256k1: { ...actual.secp256k1, sign: vi.fn(() => { throw new Error('Unexpected receipt signing'); }) } };
});

const RUNS = 10_000;
const JSON_RECEIPT = JSON.stringify(C10_RECEIPT);
const fields = Object.keys(C10_RECEIPT) as (keyof typeof C10_RECEIPT)[];
const counter = fc.integer({ min: 1, max: 1_000_000 });

function campaign<T>(name: string, seed: number, arbitrary: fc.Arbitrary<T>, check: (value: T) => void): void {
  let cases = 0;
  fc.assert(fc.property(arbitrary, (value) => { cases += 1; check(value); }), { seed, numRuns: RUNS });
  expect(cases).toBe(RUNS);
  console.info(JSON.stringify({ campaign: `c10-signed-${name}`, seed, cases }));
}

describe('C10 signed receipt generated boundary campaigns', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected receipt network request'));
    vi.mocked(secp256k1.sign).mockClear();
  });
  afterEach(() => {
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(secp256k1.sign).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('rejects generated malformed JSON without leaking supplied text', () => {
    campaign('json', 12610001, fc.tuple(fc.integer({ min: 0, max: 4 }), fc.string({ maxLength: 40 })), ([kind, noise]) => {
      const text = [JSON_RECEIPT + '!' + noise, JSON_RECEIPT.slice(1), JSON_RECEIPT.slice(0, -1),
        '{"version":NaN,' + noise, '["synthetic-private-marker",' + noise][kind]!;
      expect(() => parseVerifiedReceipt(text)).toThrow();
    });
  });

  it('rejects duplicate decoded keys, including escaped key spellings', () => {
    campaign('duplicate-keys', 12610002, fc.tuple(fc.constantFrom(...fields), fc.boolean()), ([key, escaped]) => {
      const spelling = escaped ? key.replace(/^./, (first) => `\\u${first.charCodeAt(0).toString(16).padStart(4, '0')}`) : key;
      const text = `${JSON_RECEIPT.slice(0, -1)},"${spelling}":${JSON.stringify(C10_RECEIPT[key])}}`;
      expect(() => parseVerifiedReceipt(text)).toThrow();
    });
  });

  it('enforces the byte bound before parsing oversized files', () => {
    campaign('oversize', 12610003, fc.tuple(fc.integer({ min: 1, max: 128 }), fc.boolean()), ([extra, multibyte]) => {
      const text = multibyte ? 'é'.repeat(MAX_RECEIPT_JSON_BYTES / 2 + extra) : JSON_RECEIPT.padEnd(MAX_RECEIPT_JSON_BYTES + extra, ' ');
      expect(() => parseVerifiedReceipt(text)).toThrow(expect.objectContaining({ code: 'FILE_LARGE' }));
    });
  });

  it('rejects invalid Unicode and non-ASCII signed-field substitutions', () => {
    campaign('unicode', 12610004, fc.tuple(fc.integer({ min: 0xd800, max: 0xdfff }), fc.constantFrom('invoiceDigest', 'asset', 'signature')), ([unit, key]) => {
      const value = { ...C10_RECEIPT, [key]: `${String.fromCharCode(unit)}synthetic-private-marker` };
      expect(verifyReceipt(value)).toBe(false);
      expect(() => parseVerifiedReceipt(JSON.stringify(value))).toThrow();
    });
  });

  it('rejects unexpected properties and accessors without invoking them', () => {
    campaign('object-shape', 12610005, fc.tuple(fc.constantFrom(...fields), counter, fc.boolean()), ([key, n, accessor]) => {
      const value = { ...C10_RECEIPT };
      let reads = 0;
      if (accessor) Object.defineProperty(value, key, { enumerable: true, get: () => { reads += 1; return C10_RECEIPT[key]; } });
      else Object.defineProperty(value, `unexpected-${n}`, { value: 'https://example.invalid/private-invoice#fragment', enumerable: true });
      expect(verifyReceipt(value)).toBe(false);
      expect(reads).toBe(0);
    });
  });

  it('rejects amount overflow and non-integer precision encodings', () => {
    campaign('amount', 12610006, fc.tuple(counter, fc.integer({ min: 0, max: 6 })), ([n, kind]) => {
      const amount = [`${n}.0`, `1e${n}`, `+${n}`, `-${n}`, `0${n}`, ((1n << 256n) + BigInt(n)).toString(), `${n} `][kind]!;
      expect(verifyReceipt({ ...C10_RECEIPT, amountMinorUnits: amount })).toBe(false);
    });
  });

  it('rejects invalid chain identifiers and timestamp numbers', () => {
    campaign('integer-policy', 12610007, fc.tuple(counter, fc.integer({ min: 0, max: 5 }), fc.boolean()), ([n, kind, time]) => {
      const value = [0, -n, Number.MAX_SAFE_INTEGER + n, n + 0.5, Number.NaN, Number.POSITIVE_INFINITY][kind]!;
      expect(verifyReceipt({ ...C10_RECEIPT, [time ? 'issuedAt' : 'chainId']: value })).toBe(false);
    });
  });

  it('rejects canonical but unsigned mutations of payment facts', () => {
    campaign('signed-facts', 12610008, fc.tuple(counter, fc.integer({ min: 0, max: 6 })), ([n, kind]) => {
      const changes = [
        { invoiceDigest: `0x${n.toString(16).padStart(64, '0')}` },
        { txHash: `0x${n.toString(16).padStart(64, '0')}` },
        { stealthAddress: `0x${n.toString(16).padStart(40, '0')}` },
        { asset: `0x${n.toString(16).padStart(40, '0')}` },
        { amountMinorUnits: (1000n + BigInt(n)).toString() },
        { issuedAt: C10_RECEIPT.issuedAt + n }, { chainId: C10_RECEIPT.chainId + n },
      ];
      expect(verifyReceipt({ ...C10_RECEIPT, ...changes[kind] })).toBe(false);
    });
  }, 120_000);

  it('rejects mutated compact signatures and digests', () => {
    campaign('signature-digest', 12610009, fc.tuple(counter, fc.integer({ min: 0, max: 127 }), fc.boolean()), ([n, index, signature]) => {
      const key = signature ? 'signature' : 'invoiceDigest';
      const original = C10_RECEIPT[key];
      const offset = signature ? index : 2 + index % 64;
      const changed = ((parseInt(original[offset]!, 16) + 1 + n % 15) % 16).toString(16);
      expect(verifyReceipt({ ...C10_RECEIPT, [key]: original.slice(0, offset) + changed + original.slice(offset + 1) })).toBe(false);
    });
  }, 120_000);

  it('rejects replay under different invoice, payment or trust bindings', () => {
    campaign('binding-replay', 12610010, fc.tuple(counter, fc.integer({ min: 0, max: 6 })), ([n, kind]) => {
      const changes = [
        { invoiceDigest: `0x${n.toString(16).padStart(64, '0')}` }, { chainId: C10_BINDING.chainId + n },
        { asset: `0x${n.toString(16).padStart(40, '0')}` }, { amountMinorUnits: (1000n + BigInt(n)).toString() },
        { txHash: `0x${n.toString(16).padStart(64, '0')}` }, { stealthAddress: `0x${n.toString(16).padStart(40, '0')}` },
        { trustedSignerPublicKey: `02${'0'.repeat(64)}` },
      ];
      const binding: ReceiptInvoiceBinding = { ...C10_BINDING, ...changes[kind] };
      expect(() => bindReceiptToInvoice(C10_RECEIPT, binding)).toThrow();
      expect(C10_RECEIPT.amountMinorUnits).toBe('1000');
    });
  }, 120_000);
});
