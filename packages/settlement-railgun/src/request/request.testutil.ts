// Test-only helpers for src/request (excluded from coverage and from the build). SYNTHETIC data only: the signing keys
// are the scalars 7 and 8, the 0zk addresses come from the anvil capture.
import { fileURLToPath } from 'node:url';
import { bech32m } from '@scure/base';
import { CAPTURE } from '../fixtures.testutil.js';
import type { InvoiceFacts, RailgunRequestBody } from './index.js';

/** The parts of a validated `@ghostpay/invoice-schema` invoice that these tests read. */
export interface RealInvoice {
  readonly chainId: number;
  readonly token: string;
  readonly amountPolicy: { readonly mode: string; readonly tokenAmount?: string };
  readonly expiresAt: number;
  readonly signer: string;
}
export interface RealSignedInvoice {
  readonly invoice: RealInvoice;
  readonly signature: string;
}
interface InvoiceSchema {
  invoiceDigest(invoice: RealInvoice): Uint8Array;
  signerPublicKeyHex(signingKey: Uint8Array): string;
  verifyInvoiceSignature(signed: RealSignedInvoice): boolean;
  checkExpiry(invoice: RealInvoice, nowSeconds: number): { readonly invoiceExpired: boolean };
  encodeFragment(signed: RealSignedInvoice, options: { readonly passphrase: string; readonly scryptN: number }): Promise<string>;
}
interface InvoiceFixtures {
  readonly NOW: number;
  sampleSigned(overrides?: Record<string, unknown>, seed?: string): RealSignedInvoice;
}
interface Reference {
  readonly N: bigint;
  decompress(bytes: Uint8Array): unknown;
  refEcdsaVerify(sig64: Uint8Array, digest: Uint8Array, pub: unknown, lowS: boolean): boolean;
}

/**
 * The real invoice code, loaded from source by relative path. settlement-railgun must not depend on invoice-schema, so
 * there is no package edge. The path is a variable because the tsconfig `rootDir` keeps foreign sources out of the
 * typecheck; the shapes above are the ones these tests use.
 */
const load = async <T>(file: string): Promise<T> =>
  (await import(/* @vite-ignore */ fileURLToPath(new URL(`../../../invoice-schema/src/${file}`, import.meta.url)))) as T;
export const schema = await load<InvoiceSchema>('index.ts');
export const fixtures = await load<InvoiceFixtures>('fixtures.testutil.ts');
/** Plain bigint secp256k1 that shares no code with noble or viem. */
export const reference = await load<Reference>('secp256k1-ref.testutil.ts');

export const NOW = fixtures.NOW;
export const LOCAL = 31337;
export const TOKEN = CAPTURE.token.address.toLowerCase() as `0x${string}`;
export const PAYEE_0ZK = CAPTURE.wallets.payee.railgunAddress;
export const ATTACKER_0ZK = CAPTURE.wallets.payer.railgunAddress;
export const AMOUNT = '1250000';

/** 32-byte big-endian scalar. The invoice fixtures sign with 7. */
export const scalar = (n: number): Uint8Array => {
  const k = new Uint8Array(32);
  k[31] = n;
  return k;
};
export const SELLER_KEY = scalar(7);
export const ATTACKER_KEY = scalar(8);

export const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const bytesOf = (h: string): Uint8Array => Uint8Array.from(h.replace(/^0x/, '').match(/../g) ?? [], (b) => parseInt(b, 16));

/** The same 0zk keys, encoded for one EVM chain instead of "all chains". */
export function forChain(address: string, chainId: number): string {
  const data = bech32m.fromWords(bech32m.decode(address as `0zk1${string}`, 127).words);
  const net = new Uint8Array(8);
  new DataView(net.buffer).setBigUint64(0, BigInt(chainId));
  new TextEncoder().encode('railgun').forEach((x, i) => {
    net[i] = (net[i] as number) ^ x;
  });
  data.set(net, 33);
  return bech32m.encode('0zk', bech32m.toWords(data), 127);
}

/** A real fixed-amount invoice, signed by invoice-schema with {@link SELLER_KEY}. */
export const realInvoice = (overrides: Record<string, unknown> = {}, seed = 'railgun-request'): RealSignedInvoice =>
  fixtures.sampleSigned({ chainId: LOCAL, token: TOKEN, amountPolicy: { mode: 'fixed_token', tokenAmount: AMOUNT }, ...overrides }, seed);

/** What the payer's app knows after it opened the invoice. */
export const factsOf = (signed: RealSignedInvoice): InvoiceFacts => ({
  digest: `0x${hexOf(schema.invoiceDigest(signed.invoice))}`,
  signatureValid: schema.verifyInvoiceSignature(signed),
  signer: signed.invoice.signer,
  chainId: signed.invoice.chainId,
  token: signed.invoice.token,
  amountPolicy: signed.invoice.amountPolicy,
  expiresAt: signed.invoice.expiresAt,
});

/** What the payee signs for an invoice. */
export const bodyFor = (i: InvoiceFacts, overrides: Record<string, unknown> = {}): Omit<RailgunRequestBody, 'v' | 'signer'> =>
  ({
    invoiceDigest: i.digest,
    chainId: i.chainId,
    token: i.token,
    amount: i.amountPolicy.tokenAmount ?? AMOUNT,
    railgunAddress: PAYEE_0ZK,
    issuedAt: NOW,
    expiresAt: i.expiresAt,
    ...overrides,
  }) as Omit<RailgunRequestBody, 'v' | 'signer'>;
