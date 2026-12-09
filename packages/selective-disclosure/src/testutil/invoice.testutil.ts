import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { SecretBox } from '@ghostpay/secret-box';
import { createInvoice, type Invoice, type NewInvoice, type RandomSource } from '@ghostpay/invoice-schema';

/** Deterministic test-only RNG (sha256 counter mode). */
export function seededRng(seed: string): RandomSource {
  let counter = 0;
  return {
    getRandomValues<T extends ArrayBufferView | null>(array: T): T {
      if (array === null) return array;
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      let off = 0;
      while (off < view.length) {
        const block = sha256(utf8ToBytes(`${seed}:${counter++}`));
        const n = Math.min(block.length, view.length - off);
        view.set(block.subarray(0, n), off);
        off += n;
      }
      return array;
    },
  };
}

export const secretKey = (n: number): Uint8Array => {
  const k = new Uint8Array(32);
  k[31] = n;
  return k;
};
/** A fresh SecretBox over `secretKey(n)` (the raw bytes are a throwaway copy). */
export const secretBox = (n: number): SecretBox => SecretBox.copyOf(secretKey(n), { label: `test${n}` });
export const pubHex = (n: number): `0x${string}` => `0x${bytesToHex(secp256k1.getPublicKey(secretKey(n), true))}`;
const pub = (n: number): string => bytesToHex(secp256k1.getPublicKey(secretKey(n), true));

export const NOW = 1_800_000_000;

export function newInvoiceInput(overrides: Partial<NewInvoice> = {}): NewInvoice {
  return {
    chainId: 8453,
    metaAddress: `st:eth:0x${pub(3)}${pub(4)}`,
    fiat: { currency: 'USD', minorUnits: '12345' },
    token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    amountPolicy: { mode: 'fiat_quote' },
    quote: { source: 'chainlink:usdc-usd', timestamp: NOW, expiresAt: NOW + 600, maxSlippageBps: 50 },
    expiresAt: NOW + 3600,
    lineItems: [
      { description: 'Consulting, 2 hours', quantity: '2', unitMinorUnits: '5000' },
      { description: 'Café — état des lieux', quantity: '1', unitMinorUnits: '2000' },
    ],
    tax: { rateBps: 500, minorUnits: '345' },
    feePolicy: 'seller_pays',
    memo: 'Thanks! Ref #42',
    signer: pub(7),
    ...overrides,
  };
}

export function sampleInvoice(overrides: Partial<NewInvoice> = {}, seed = 'sample'): Invoice {
  return createInvoice(newInvoiceInput(overrides), seededRng(seed));
}
