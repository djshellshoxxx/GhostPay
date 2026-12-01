import { describe, expect, it } from 'vitest';
import { checkAnnouncement, decodeMetaAddress, deriveStealthPayment, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { deriveChainKeys, deriveInvoiceKeyRange, deriveInvoiceKeys, publicKeyHex } from './derive.js';
import { MetadataHardeningError } from './guard.js';
import { SEED } from './testutil.testutil.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof MetadataHardeningError) return e.code;
    throw e;
  }
  return 'NO_THROW';
}

/** Non-repeating test seed of `n` bytes (1, 2, 3, ...). */
const seedOfLength = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i % 255) + 1);

describe('MH-ID-1 per-invoice keys', () => {
  it('is deterministic and distinct per index', () => {
    const a = deriveInvoiceKeys(SEED, 0);
    const a2 = deriveInvoiceKeys(SEED, 0);
    const b = deriveInvoiceKeys(SEED, 1);
    expect(a.metaAddress).toBe(a2.metaAddress);
    expect(publicKeyHex(a.signer.publicKey)).toBe(publicKeyHex(a2.signer.publicKey));
    expect(a.metaAddress).not.toBe(b.metaAddress);
    expect(publicKeyHex(a.signer.publicKey)).not.toBe(publicKeyHex(b.signer.publicKey));
  });

  // Independently recomputed with raw @noble hkdf + secp256k1 (spend=block0, view=block1).
  it('pins a regression vector (HKDF stream + rejection sampler)', () => {
    expect(deriveInvoiceKeys(SEED, 0).metaAddress).toMatchInlineSnapshot(`"st:eth:0x02d5f412f6d3a9c69a86a0a1b0978cfccb0dc046988b21deae0075ca04bd3d70440335f8a036cfb5713aac932a416540ee39b469224682b58151490e91ec7db48562"`);
  });

  it('keys pass decodeMetaAddress and spend != view != signer', () => {
    const k = deriveInvoiceKeys(SEED, 7);
    const d = decodeMetaAddress(k.metaAddress);
    expect(bytesToHex(d.spendingPublicKey)).not.toBe(bytesToHex(d.viewingPublicKey));
    expect(publicKeyHex(k.signer.publicKey)).not.toBe(bytesToHex(d.spendingPublicKey));
    expect(publicKeyHex(k.signer.publicKey)).not.toBe(bytesToHex(d.viewingPublicKey));
  });

  it('scanner finds payments for all i < N (5 invoices, none shared)', () => {
    const range = deriveInvoiceKeyRange(SEED, 0, 5);
    expect(new Set(range.map((r) => r.metaAddress)).size).toBe(5);
    expect(new Set(range.map((r) => publicKeyHex(r.signer.publicKey))).size).toBe(5);
    for (const target of range) {
      const pay = deriveStealthPayment(target.metaAddress);
      const ann = {
        stealthAddress: pay.stealthAddress,
        ephemeralPublicKey: '0x' + bytesToHex(pay.ephemeralPublicKey),
        metadata: '0x' + bytesToHex(pay.metadataPrefix),
      };
      const hits = range.filter((r) => checkAnnouncement(ann, r.keys.viewingSecret, r.keys.spendingPublicKey).matches);
      expect(hits.map((h) => h.index)).toEqual([target.index]);
    }
  });

  it('different seeds give different keys', () => {
    const other = SEED.map((b) => b ^ 0xff);
    expect(deriveInvoiceKeys(other, 0).metaAddress).not.toBe(deriveInvoiceKeys(SEED, 0).metaAddress);
  });

  it('secrets stay redacted', () => {
    const k = deriveInvoiceKeys(SEED, 0);
    expect(() => JSON.stringify(k.keys.spendingSecret)).toThrow();
    expect(() => JSON.stringify(k.signer.secret)).toThrow();
    expect(unsafeRevealSecret(k.signer.secret)).toHaveLength(32);
  });

  it('rejects bad seed, index and range', () => {
    expect(() => deriveInvoiceKeys(new Uint8Array(31), 0)).toThrow(MetadataHardeningError);
    expect(() => deriveInvoiceKeys(SEED, -1)).toThrow(MetadataHardeningError);
    expect(() => deriveInvoiceKeys(SEED, 1.5)).toThrow(MetadataHardeningError);
    expect(() => deriveInvoiceKeys(SEED, 2 ** 32)).toThrow(MetadataHardeningError);
    expect(() => deriveInvoiceKeyRange(SEED, 0, 10_001)).toThrow(MetadataHardeningError);
    expect(() => deriveInvoiceKeyRange(SEED, 2 ** 32 - 1, 2)).toThrow(MetadataHardeningError);
    expect(deriveInvoiceKeyRange(SEED, 0, 0)).toEqual([]);
  });
});

describe('seed checks (CR-7 length, CR-8 repeated byte)', () => {
  it('needs a seed of 32 to 64 bytes at every entry point', () => {
    for (const n of [0, 31, 65, 1024]) {
      expect(codeOf(() => deriveInvoiceKeys(seedOfLength(n), 0))).toBe('INVALID_INPUT');
      expect(codeOf(() => deriveInvoiceKeyRange(seedOfLength(n), 0, 0))).toBe('INVALID_INPUT');
      expect(codeOf(() => deriveChainKeys(seedOfLength(n), 31337))).toBe('INVALID_INPUT');
    }
    for (const n of [32, 33, 64]) {
      expect(deriveInvoiceKeys(seedOfLength(n), 0).metaAddress).toMatch(/^st:eth:0x[0-9a-f]{132}$/);
    }
  });
  it('rejects a seed that repeats one byte (all 0x00, all 0xff, ...) at every entry point (CR-8)', () => {
    for (const [length, byte] of [[32, 0x00], [32, 0xff], [32, 0x07], [48, 0x01], [64, 0x5a]] as const) {
      const seed = new Uint8Array(length).fill(byte);
      expect(codeOf(() => deriveInvoiceKeys(seed, 0))).toBe('INVALID_INPUT');
      expect(codeOf(() => deriveInvoiceKeyRange(seed, 0, 0))).toBe('INVALID_INPUT');
      expect(codeOf(() => deriveChainKeys(seed, 31337))).toBe('INVALID_INPUT');
    }
    // One differing byte anywhere is enough: the check is not a prefix test.
    for (const at of [0, 15, 31]) {
      const seed = new Uint8Array(32).fill(0x07);
      seed[at] = 0x08;
      expect(codeOf(() => deriveInvoiceKeys(seed, 0))).toBe('NO_THROW');
    }
  });
  it('a range equals the single-key derivations and leaves the seed untouched', () => {
    const seed = SEED.slice();
    const opts = { chainId: 84532, signerMode: 'per-chain' } as const;
    const range = deriveInvoiceKeyRange(seed, 255, 4, opts);
    const single = [255, 256, 257, 258].map((i) => deriveInvoiceKeys(SEED, i, opts));
    expect(range.map((k) => k.metaAddress)).toEqual(single.map((k) => k.metaAddress));
    expect(range.map((k) => publicKeyHex(k.signer.publicKey))).toEqual(single.map((k) => publicKeyHex(k.signer.publicKey)));
    expect(seed).toEqual(SEED);
  });
});

describe('signer modes and linkability copy', () => {
  it('long-lived signer is shared across indices and says so', () => {
    const a = deriveInvoiceKeys(SEED, 0, { signerMode: 'long-lived' });
    const b = deriveInvoiceKeys(SEED, 1, { signerMode: 'long-lived' });
    expect(publicKeyHex(a.signer.publicKey)).toBe(publicKeyHex(b.signer.publicKey));
    expect(a.metaAddress).not.toBe(b.metaAddress);
    expect(a.linkability.join(' ')).toMatch(/share one signer/);
  });
  it('per-chain signer needs a chain and is shared per chain only', () => {
    expect(() => deriveInvoiceKeys(SEED, 0, { signerMode: 'per-chain' })).toThrow(MetadataHardeningError);
    const a = deriveInvoiceKeys(SEED, 0, { chainId: 11155111, signerMode: 'per-chain' });
    const b = deriveInvoiceKeys(SEED, 1, { chainId: 11155111, signerMode: 'per-chain' });
    const c = deriveInvoiceKeys(SEED, 1, { chainId: 84532, signerMode: 'per-chain' });
    expect(publicKeyHex(a.signer.publicKey)).toBe(publicKeyHex(b.signer.publicKey));
    expect(publicKeyHex(a.signer.publicKey)).not.toBe(publicKeyHex(c.signer.publicKey));
    expect(a.linkability.join(' ')).toMatch(/same chain/);
  });
  it('per-invoice warns about signer pinning', () => {
    expect(deriveInvoiceKeys(SEED, 0).linkability.join(' ')).toMatch(/pin/);
  });
  it('the chain key says every invoice using it shares its meta-address and signer', () => {
    for (const chainId of [31337, 11155111, 84532]) {
      const copy = deriveChainKeys(SEED, chainId).linkability.join(' ');
      expect(copy).toMatch(/All invoices that use this chain key share one meta-address and one signer key/);
      expect(copy).toMatch(/same router and payer wallet/);
    }
  });
});

describe('MH-ID-2 per-chain keys', () => {
  it('differ per chain and from chain-agnostic keys', () => {
    const s = deriveChainKeys(SEED, 11155111);
    const b = deriveChainKeys(SEED, 84532);
    const none = deriveInvoiceKeys(SEED, 0);
    expect(s.metaAddress).not.toBe(b.metaAddress);
    expect(s.metaAddress).not.toBe(none.metaAddress);
    expect(publicKeyHex(s.signer.publicKey)).not.toBe(publicKeyHex(b.signer.publicKey));
  });
  it('a payment to chain A meta-address is not found with chain B keys', () => {
    const a = deriveChainKeys(SEED, 11155111);
    const b = deriveChainKeys(SEED, 84532);
    const pay = deriveStealthPayment(a.metaAddress);
    const ann = {
      stealthAddress: pay.stealthAddress,
      ephemeralPublicKey: '0x' + bytesToHex(pay.ephemeralPublicKey),
      metadata: '0x' + bytesToHex(pay.metadataPrefix),
    };
    expect(checkAnnouncement(ann, a.keys.viewingSecret, a.keys.spendingPublicKey).matches).toBe(true);
    expect(checkAnnouncement(ann, b.keys.viewingSecret, b.keys.spendingPublicKey).matches).toBe(false);
  });
  it('the chain-level key is not the key of any invoice index (spec k_c: index absent)', () => {
    for (const chainId of [31337, 11155111, 84532]) {
      const chainKey = deriveChainKeys(SEED, chainId);
      const invoices = deriveInvoiceKeyRange(SEED, 0, 16, { chainId });
      expect(invoices.map((k) => k.metaAddress)).not.toContain(chainKey.metaAddress);
      expect(invoices.map((k) => publicKeyHex(k.signer.publicKey))).not.toContain(publicKeyHex(chainKey.signer.publicKey));
      expect(chainKey.chainId).toBe(chainId);
      expect(chainKey).not.toHaveProperty('index');
      // The signer is the per-chain one, shared with per-chain invoice keys on the same chain.
      const perChain = deriveInvoiceKeys(SEED, 5, { chainId, signerMode: 'per-chain' });
      expect(publicKeyHex(chainKey.signer.publicKey)).toBe(publicKeyHex(perChain.signer.publicKey));
      expect(chainKey.signerMode).toBe('per-chain');
    }
  });
  it('refuses mainnet and unknown chains', () => {
    expect(() => deriveChainKeys(SEED, 1)).toThrowError(/testnet/);
    expect(() => deriveInvoiceKeys(SEED, 0, { chainId: 8453 })).toThrow(MetadataHardeningError);
  });
});
