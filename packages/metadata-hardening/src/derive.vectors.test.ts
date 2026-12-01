/**
 * MH-ID-1 / MH-ID-2 known-answer vectors. `test-vectors/mh-derive-v1.json` is written by
 * `scripts/gen-derive-vectors.mjs`, which uses node:crypto (OpenSSL) only and never imports this package,
 * so a change to the info encoding (byte order, labels, role names, signer scope) fails here.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CompressedPoint } from '@ghostpay/core-crypto';
import { hexToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { deriveChainKeys, deriveInvoiceKeys, publicKeyHex, type DeriveOptions, type SignerMode } from './derive.js';
import { SEED } from './testutil.testutil.js';

interface InvoiceVector {
  readonly seed: string;
  readonly index: number;
  readonly chainId: number | null;
  readonly signerMode: SignerMode;
  readonly metaAddress: string;
  readonly signerPublicKey: string;
}

interface ChainVector {
  readonly seed: string;
  readonly chainId: number;
  readonly metaAddress: string;
  readonly signerPublicKey: string;
}

interface DeriveVectors {
  readonly seeds: Readonly<Record<string, string>>;
  readonly invoice: readonly InvoiceVector[];
  readonly chain: readonly ChainVector[];
}

const V = JSON.parse(readFileSync(new URL('../test-vectors/mh-derive-v1.json', import.meta.url), 'utf8')) as DeriveVectors;
const CHAINS = [31337, 11155111, 84532] as const;

function seedOf(name: string): Uint8Array {
  const hex = V.seeds[name];
  if (hex === undefined) throw new Error('vector names an unknown seed');
  return hexToBytes(hex);
}

function optionsOf(v: InvoiceVector): DeriveOptions {
  return v.chainId === null ? { signerMode: v.signerMode } : { chainId: v.chainId, signerMode: v.signerMode };
}

describe('MH-ID derive known-answer vectors (test-vectors/mh-derive-v1.json)', () => {
  it('cover byte order (258, 0x01020304), the largest index, every chain, no chain, every signer mode and a 64-byte seed', () => {
    const indices = new Set(V.invoice.map((v) => v.index));
    for (const i of [0, 258, 0x01020304, 2 ** 32 - 1]) expect(indices.has(i)).toBe(true);
    expect(new Set(V.invoice.map((v) => v.chainId))).toEqual(new Set([null, ...CHAINS]));
    expect(new Set(V.invoice.map((v) => v.signerMode))).toEqual(new Set(['per-invoice', 'per-chain', 'long-lived']));
    expect(Object.values(V.seeds).map((hex) => hex.length / 2).sort((a, b) => a - b)).toEqual([32, 64]);
    expect(V.invoice.length).toBeGreaterThanOrEqual(60);
  });

  it('deriveInvoiceKeys reproduces every invoice vector exactly', () => {
    const got = V.invoice.map((v) => {
      const k = deriveInvoiceKeys(seedOf(v.seed), v.index, optionsOf(v));
      return { ...v, metaAddress: k.metaAddress, signerPublicKey: publicKeyHex(k.signer.publicKey) };
    });
    expect(got).toEqual(V.invoice);
  });

  it('deriveChainKeys reproduces every chain vector exactly (invoice index absent from the info)', () => {
    expect(new Set(V.chain.map((v) => `${v.seed}/${v.chainId}`)).size).toBe(Object.keys(V.seeds).length * CHAINS.length);
    const got = V.chain.map((v) => {
      const k = deriveChainKeys(seedOf(v.seed), v.chainId);
      return { ...v, metaAddress: k.metaAddress, signerPublicKey: publicKeyHex(k.signer.publicKey) };
    });
    expect(got).toEqual(V.chain);
  });

  it('the committed file equals a fresh run of the independent node:crypto generator (--check)', () => {
    const script = fileURLToPath(new URL('../scripts/gen-derive-vectors.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/^OK: /);
  });
});

describe('MH-ID derive: key domains do not collide', () => {
  it('a per-chain signer differs from the per-invoice signer of invoice 0 on that chain', () => {
    for (const chainId of CHAINS) {
      const perChain = deriveInvoiceKeys(SEED, 0, { chainId, signerMode: 'per-chain' });
      const perInvoice = deriveInvoiceKeys(SEED, 0, { chainId });
      expect(publicKeyHex(perChain.signer.publicKey)).not.toBe(publicKeyHex(perInvoice.signer.publicKey));
    }
  });

  it('the long-lived signer differs from the chain-agnostic per-invoice signer of invoice 0', () => {
    const longLived = deriveInvoiceKeys(SEED, 0, { signerMode: 'long-lived' });
    const perInvoice = deriveInvoiceKeys(SEED, 0);
    expect(publicKeyHex(longLived.signer.publicKey)).not.toBe(publicKeyHex(perInvoice.signer.publicKey));
  });

  it('no public key repeats across roles, chains, indices and signer scopes', () => {
    const seen = new Map<string, string>();
    const add = (key: CompressedPoint, where: string): void => {
      const hex = publicKeyHex(key);
      expect(seen.get(hex), `${where} repeats a key`).toBeUndefined();
      seen.set(hex, where);
    };
    for (const chainId of [undefined, ...CHAINS]) {
      const opts: DeriveOptions = chainId === undefined ? {} : { chainId };
      for (let i = 0; i < 8; i++) {
        const k = deriveInvoiceKeys(SEED, i, opts);
        add(k.keys.spendingPublicKey, `spend ${chainId} #${i}`);
        add(k.keys.viewingPublicKey, `view ${chainId} #${i}`);
        add(k.signer.publicKey, `per-invoice signer ${chainId} #${i}`);
      }
      if (chainId !== undefined) add(deriveInvoiceKeys(SEED, 0, { chainId, signerMode: 'per-chain' }).signer.publicKey, `per-chain signer ${chainId}`);
    }
    add(deriveInvoiceKeys(SEED, 0, { signerMode: 'long-lived' }).signer.publicKey, 'long-lived signer');
    expect(seen.size).toBe(4 * 8 * 3 + 3 + 1);
  });
});
