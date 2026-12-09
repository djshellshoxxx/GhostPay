// Fixtures and arbitraries for the cross-feature agreement checks (oracle vs every production amount derivation).
// Production packages are imported read-only. Fixture values are copied from packages/chain-adapters/src/fixtures.testutil.ts
// (that file is not exported), using only synthetic keys and obviously fake deployment addresses.
import {
  assertPreviewMatchesCalldata, buildPaymentTx, createClient, createEvmAdapter, decodePaymentCalldata, findChain, ghostPayRouterAbi, validateManifest,
  type ChainAdapter, type ChainConfig, type PaymentTx, type RpcTransport,
} from '@ghostpay/chain-adapters';
import { buildNativeMetadata, deriveStealthPayment, encodeMetaAddress, generateKeySet, parseMetadata, type DerivedStealthPayment, type StealthKeySet } from '@ghostpay/core-crypto';
import { createInvoice, signInvoice, type Invoice, type ParsedInvoice } from '@ghostpay/invoice-schema';
import { createReconciliationApi, summarizeInvoicePayments, type VaultRecord } from '@ghostpay/ux-vault/portable';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { decodeFunctionData, encodeFunctionData, getAddress } from 'viem';
import { expect } from 'vitest';
import { tryCall } from './vectors.testutil.js';
import { ORACLE_MAX_GROSS, ORACLE_MAX_NET, oracleRouterFee } from '../oracle/router.js';
import { expectedInvoiceGross, expectedInvoiceNet, settlementStatus, type FeePolicy } from '../oracle/ledger.js';
import { UINT256_MAX } from '../oracle/spec.js';

export const SEPOLIA_ID = 11155111;
export const SEPOLIA = findChain(SEPOLIA_ID) as ChainConfig;
export const USDC_SEPOLIA = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
export const EURC_SEPOLIA = '0x08210f9170f89ab7658f0b5e3ff39b0e03c594d4';
export const TOKENS = ['native', USDC_SEPOLIA, EURC_SEPOLIA] as const;
export type TokenChoice = (typeof TOKENS)[number];
export const DEADLINE = 4_000_000_000n;
export const POLICIES: readonly FeePolicy[] = ['payer_pays', 'seller_pays'];

const FAKE = {
  announcer: getAddress('0x0000000000000000000000000000000000000a11'),
  router: getAddress('0x0000000000000000000000000000000000000b22'),
  relayer: getAddress('0x0000000000000000000000000000000000000c33'),
  feeRecipient: getAddress('0x0000000000000000000000000000000000000d44'),
};
export function manifestJson(): Record<string, unknown> {
  return {
    chainId: SEPOLIA_ID, announcer: FAKE.announcer, router: FAKE.router, sweepRelayer: FAKE.relayer, feeRecipient: FAKE.feeRecipient,
    feeBps: 25, deployTx: { router: `0x${'1'.repeat(64)}`, sweepRelayer: `0x${'2'.repeat(64)}` },
    solcVersion: '0.8.28+commit.7893614a', commit: 'a'.repeat(40),
    bytecodeHashes: { router: `0x${'3'.repeat(64)}`, sweepRelayer: `0x${'4'.repeat(64)}` }, date: '2026-01-01T00:00:00Z',
  };
}
export const deployment = validateManifest(manifestJson(), SEPOLIA_ID);

/** No-network JSON-RPC transport that only answers eth_chainId (nothing in this suite scans or submits). */
const offline: RpcTransport = {
  send(_url, body) {
    const req = JSON.parse(body) as { method: string; id: number };
    if (req.method !== 'eth_chainId') return Promise.reject(new Error(`offline fixture refuses ${req.method}`));
    return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xaa36a7' }));
  },
};
export async function makeAdapter(): Promise<ChainAdapter> {
  const client = await createClient(SEPOLIA, 'https://rpc.example.test', { sleep: () => Promise.resolve(), transport: offline });
  return createEvmAdapter({ chain: SEPOLIA, deployment, client });
}

const pub = (n: number): string => {
  const k = new Uint8Array(32);
  k[31] = n;
  return bytesToHex(secp256k1.getPublicKey(k, true));
};
export const SYNTHETIC_KEYS: StealthKeySet = generateKeySet();
export const META = encodeMetaAddress(SYNTHETIC_KEYS);
/** One stealth payment reused by the router checks so only financial fields differ between two builds. */
export const PAYMENT: DerivedStealthPayment = deriveStealthPayment(META);
export const NOW = 1_800_000_000;
export const SIGNER_SECRET: Uint8Array = (() => { const k = new Uint8Array(32); k[31] = 7; return k; })();
export const SIGNER_PUBLIC = pub(7);

/** A schema-valid fixed_token invoice (strict validation by invoice-schema). Throws only for amounts the schema refuses. */
export function invoiceFor(amount: bigint, feePolicy: FeePolicy, token: string, meta: string = META): Invoice {
  return createInvoice({
    chainId: SEPOLIA_ID, metaAddress: meta, fiat: { currency: 'USD', minorUnits: '0' }, token,
    amountPolicy: { mode: 'fixed_token', tokenAmount: amount.toString() },
    quote: { source: 'seller:fixed', timestamp: NOW, expiresAt: NOW + 600, maxSlippageBps: 50 },
    expiresAt: NOW + 3600, lineItems: [{ description: 'x', quantity: '1', unitMinorUnits: '0' }],
    tax: { rateBps: 0, minorUnits: '0' }, feePolicy, signer: SIGNER_PUBLIC,
  });
}

/** Oracle expectation (L-1, N-2) for one invoice, or null when the router cannot carry it. */
export interface Terms { readonly gross: bigint; readonly net: bigint; readonly fee: bigint }
export function oracleTerms(amount: bigint, policy: FeePolicy): Terms | null {
  const gross = expectedInvoiceGross(amount, policy);
  const net = expectedInvoiceNet(amount, policy);
  if (gross === null || net === null) return null;
  return { gross, net, fee: gross - net };
}
/** Sanity relations the oracle itself must satisfy (R-2, N-2): used to keep the comparison honest. */
export function oracleSelfConsistent(amount: bigint, policy: FeePolicy, t: Terms): boolean {
  return t.fee === oracleRouterFee(t.gross) && t.gross - t.fee === t.net && (policy === 'payer_pays' ? t.net === amount : t.gross === amount);
}

/** Known discrepancy FIN-F01: production grossForNet refuses the single representable net ORACLE_MAX_NET. */
export const FIN_F01_NET = ORACLE_MAX_NET;

const around = (centre: bigint, span: bigint): fc.Arbitrary<bigint> =>
  fc.bigInt({ min: centre - span < 1n ? 1n : centre - span, max: centre + span > UINT256_MAX ? UINT256_MAX : centre + span });
const clampAmount = (v: bigint): bigint => (v < 1n ? 1n : v > UINT256_MAX ? UINT256_MAX : v);

/** Invoice amounts (uint256 base units, at least 1) biased to fee transitions (399/400) and the router overflow bound. */
export const amountArb: fc.Arbitrary<bigint> = fc.oneof(
  { arbitrary: fc.constantFrom(1n, 2n, 398n, 399n, 400n, 401n, 798n, 799n, 800n, 10n ** 6n, 10n ** 18n, ORACLE_MAX_NET - 1n, ORACLE_MAX_NET, ORACLE_MAX_NET + 1n, ORACLE_MAX_GROSS - 1n, ORACLE_MAX_GROSS, ORACLE_MAX_GROSS + 1n, UINT256_MAX), weight: 4 },
  { arbitrary: fc.bigInt({ min: 1n, max: 3_000n }), weight: 3 },
  { arbitrary: fc.tuple(fc.bigInt({ min: 0n, max: 10n ** 30n }), fc.constantFrom(399n, 400n), fc.bigInt({ min: -2n, max: 2n })).map(([k, m, d]) => clampAmount(m * k + d)), weight: 4 },
  { arbitrary: fc.tuple(fc.integer({ min: 0, max: 77 }), fc.bigInt({ min: -2n, max: 2n })).map(([e, d]) => clampAmount(10n ** BigInt(e) + d)), weight: 2 },
  { arbitrary: around(ORACLE_MAX_NET, 2_000n), weight: 2 },
  { arbitrary: around(ORACLE_MAX_GROSS, 2_000n), weight: 2 },
  { arbitrary: fc.bigInt({ min: 1n, max: UINT256_MAX }), weight: 2 },
);

export const policyArb: fc.Arbitrary<FeePolicy> = fc.constantFrom(...POLICIES);
export const tokenArb: fc.Arbitrary<TokenChoice> = fc.constantFrom(...TOKENS);

const hexOf = (b: Uint8Array): string => `0x${bytesToHex(b)}`;

/** Result tag so campaigns can report how many cases hit a documented discrepancy. */
export type Tag = 'ok' | 'unrepresentable-refused' | 'FIN-F01';
export const tagCounts: Record<Tag, number> = { ok: 0, 'unrepresentable-refused': 0, 'FIN-F01': 0 };

/** (1) adapter.buildPaymentRequest and the transaction its build() produces, against the oracle. */
export function checkAdapterPath(adapter: ChainAdapter, amount: bigint, policy: FeePolicy, token: TokenChoice): Tag {
  const o = oracleTerms(amount, policy);
  if (o !== null) expect(oracleSelfConsistent(amount, policy, o)).toBe(true);
  const inv = invoiceFor(amount, policy, token);
  const req = tryCall(() => adapter.buildPaymentRequest(inv));
  if (o === null) {
    // (5) unrepresentable: no request, hence no payment.
    expect(req.ok, `adapter produced a request for unrepresentable ${policy} ${amount}`).toBe(false);
    return 'unrepresentable-refused';
  }
  if (!req.ok) {
    // Documented FIN-F01: production refuses the one representable net ORACLE_MAX_NET (fails closed, no value change).
    expect(policy === 'payer_pays' && amount === FIN_F01_NET, `adapter refused representable ${policy} ${amount}: ${req.error}`).toBe(true);
    return 'FIN-F01';
  }
  const r = req.value;
  expect({ gross: r.grossAmount, net: r.netAmount, fee: r.feeAmount }, `buildPaymentRequest ${policy} ${amount}`).toEqual(o);
  expect(r.asset).toBe(token);
  const built = tryCall(() => r.build({ deadline: DEADLINE }));
  expect(built.ok, `build() failed for representable ${policy} ${amount}: ${built.ok ? '' : built.error}`).toBe(true);
  if (!built.ok) return 'ok';
  expectTxMatchesOracle(built.value.tx, built.value.preview, o, token);
  return 'ok';
}

type Built = ReturnType<typeof buildPaymentTx>;

/** (2) displayed preview, calldata, metadata and native value all carry the oracle gross/net/fee. */
export function expectTxMatchesOracle(tx: PaymentTx, preview: Built['preview'], o: Terms, token: string): void {
  expect({ gross: preview.gross, net: preview.net, fee: preview.fee }).toEqual(o);
  expect(preview.minNet).toBe(o.net);
  assertPreviewMatchesCalldata(preview, tx, SEPOLIA_ID);
  const decoded = decodePaymentCalldata(tx, SEPOLIA_ID);
  expect({ gross: decoded.gross, net: decoded.net, fee: decoded.fee, minNet: decoded.minNet }).toEqual({ ...o, minNet: o.net });
  const meta = parseMetadata(decoded.metadata);
  expect(meta.netAmount).toBe(o.net);
  const call = decodeFunctionData({ abi: ghostPayRouterAbi, data: tx.data });
  if (token === 'native') {
    expect(call.functionName).toBe('payNative');
    expect(tx.value).toBe(o.gross);
    expect(preview.value).toBe(o.gross);
    expect(meta.kind).toBe('native');
    expect((call.args as readonly unknown[])[1]).toBe(o.net);
  } else {
    expect(call.functionName).toBe('payERC20');
    const args = call.args as readonly unknown[];
    expect(args[2]).toBe(o.gross);
    expect(args[3]).toBe(o.net);
    expect(tx.value).toBe(0n);
    expect(meta.kind).toBe('erc20');
  }
}

export function buildRouter(grossAmount: bigint, token: string, minNet?: bigint): Built {
  return buildPaymentTx({
    chain: SEPOLIA, deployment, invoice: { chainId: SEPOLIA_ID, token }, payment: PAYMENT, grossAmount, deadline: DEADLINE,
    ...(minNet === undefined ? {} : { minNet }),
  });
}

/** (2)+(5) router builder/decoder with a fixed stealth payment, for the oracle gross of the terms. */
export function checkRouterPath(amount: bigint, policy: FeePolicy, token: TokenChoice): void {
  const o = oracleTerms(amount, policy);
  if (o === null) {
    // No oracle gross exists. Seller-pays amounts above the bound must be refused as a gross by builder AND decoder.
    if (policy === 'seller_pays') {
      expect(tryCall(() => buildRouter(amount, token)).ok, `buildPaymentTx accepted unrepresentable gross ${amount}`).toBe(false);
      const forged: PaymentTx = { to: deployment.router, data: encodeNativeForged(amount), value: amount };
      expect(tryCall(() => decodePaymentCalldata(forged, SEPOLIA_ID)).ok, `decode accepted unrepresentable gross ${amount}`).toBe(false);
    }
    return;
  }
  const b = buildRouter(o.gross, token);
  expectTxMatchesOracle(b.tx, b.preview, o, token);
}

function encodeNativeForged(gross: bigint): `0x${string}` {
  const meta = hexOf(buildNativeMetadata(PAYMENT.viewTag, gross > 1n ? gross - 1n : 1n));
  return encodeLooseTyped('payNative', [PAYMENT.stealthAddress, 1n, DEADLINE, hexOf(PAYMENT.ephemeralPublicKey), meta]);
}
function encodeLooseTyped(fn: string, args: readonly unknown[]): `0x${string}` {
  return (encodeFunctionData as unknown as (p: { abi: typeof ghostPayRouterAbi; functionName: string; args: readonly unknown[] }) => `0x${string}`)({ abi: ghostPayRouterAbi, functionName: fn, args });
}

export type StaleKind = 'amount' | 'policy' | 'token' | 'minNet';
export const staleKindArb: fc.Arbitrary<StaleKind> = fc.constantFrom('amount', 'policy', 'token', 'minNet');

/**
 * Stale-terms guard: a preview approved for terms T2 must not validate calldata built for T1 unless the two are
 * financially identical per the oracle (same gross, same token, same minNet). Also tampered fee/net/gross/value always reject.
 */
export function checkStaleTerms(amount: bigint, policy: FeePolicy, token: TokenChoice, kind: StaleKind, delta: bigint): 'compared' | 'skipped' {
  const t1 = oracleTerms(amount, policy);
  if (t1 === null) return 'skipped';
  const b1 = buildRouter(t1.gross, token);
  let t2 = t1;
  let token2: TokenChoice = token;
  let minNet2: bigint | undefined;
  if (kind === 'amount') {
    const a2 = amount + (delta === 0n ? 1n : delta);
    if (a2 < 1n || a2 > UINT256_MAX) return 'skipped';
    const t = oracleTerms(a2, policy);
    if (t === null) {
      // The second terms cannot be built at all: no preview, hence nothing to authorize.
      expect(tryCall(() => buildRouter(policy === 'seller_pays' ? a2 : t1.gross + 1n + ORACLE_MAX_GROSS, token)).ok).toBe(false);
      return 'skipped';
    }
    t2 = t;
  } else if (kind === 'policy') {
    const t = oracleTerms(amount, policy === 'payer_pays' ? 'seller_pays' : 'payer_pays');
    if (t === null) return 'skipped';
    t2 = t;
  } else if (kind === 'token') {
    token2 = TOKENS[(TOKENS.indexOf(token) + 1 + Number(delta < 0n ? -delta : delta) % 2) % TOKENS.length] as TokenChoice;
  } else {
    if (t1.net < 2n) return 'skipped';
    const lower = delta < 0n ? -delta : delta;
    minNet2 = t1.net - 1n - (lower % (t1.net - 1n > 1_000_000n ? 1_000_000n : t1.net - 1n));
  }
  const b2 = buildRouter(t2.gross, token2, minNet2);
  const identical = t1.gross === t2.gross && token === token2 && minNet2 === undefined;
  const verdict = tryCall(() => { assertPreviewMatchesCalldata(b2.preview, b1.tx, SEPOLIA_ID); });
  expect(verdict.ok, `stale ${kind}: preview for T2 ${verdict.ok ? 'accepted' : 'rejected'} calldata of T1 (identical terms: ${identical})`).toBe(identical);
  // Tampered previews of the same calldata never validate (fee, net, gross, value and minNet shown to the payer).
  for (const bad of [{ fee: b1.preview.fee + 1n }, { net: b1.preview.net + 1n }, { gross: b1.preview.gross + 1n }, { value: b1.preview.value + 1n }, { minNet: b1.preview.minNet + 1n }]) {
    expect(tryCall(() => { assertPreviewMatchesCalldata({ ...b1.preview, ...bad }, b1.tx, SEPOLIA_ID); }).ok, `tampered ${Object.keys(bad)[0]}`).toBe(false);
  }
  return 'compared';
}

/** (3) reconciliation registration and the exact-match rule, against the oracle settlement status. */
const recon = createReconciliationApi();
const SELLER_KEY_ID = 'a'.repeat(64);
const SCOPE = { sellerKeyId: SELLER_KEY_ID, chainId: SEPOLIA_ID };
function vaultRecord(n: number, amount: bigint, asset: string, linkedDigest: string | undefined): VaultRecord {
  const transactionHash = `0x${n.toString(16).padStart(64, '0')}`;
  const stealthAddress = `0x${'d'.repeat(40)}`;
  const blockHash = `0x${'c'.repeat(64)}`;
  const base = {
    version: 1 as const, ...SCOPE, transactionHash, blockNumber: '100', blockHash, blockTimestamp: String(NOW + 60), logIndex: 0,
    stealthAddress, asset, amountMinorUnits: amount.toString(), viewTagMatched: true, recordedAt: (NOW + 60) * 1000,
    evidenceStatus: 'verified-at-scan' as const, evidenceSource: 'verified-router-scan' as const, provenance: 'live-scan' as const,
    ...(linkedDigest === undefined ? {} : { invoiceDigest: linkedDigest }),
  };
  return { ...base, id: `${SELLER_KEY_ID}:${String(SEPOLIA_ID)}:${transactionHash}:${stealthAddress}:${blockHash}:0` };
}
const STATUS_TO_SUMMARY = { partial: 'below', paid: 'equal', overpaid: 'above' } as const;

export function checkReconciliationPath(amount: bigint, policy: FeePolicy, token: TokenChoice): Tag {
  const o = oracleTerms(amount, policy);
  const inv = invoiceFor(amount, policy, token);
  const reg = tryCall(() => recon.registrationFromInvoice(inv, (NOW + 1) * 1000));
  if (o === null) {
    expect(reg.ok, `registration accepted unrepresentable ${policy} ${amount}`).toBe(false);
    return 'unrepresentable-refused';
  }
  if (!reg.ok) {
    expect(policy === 'payer_pays' && amount === FIN_F01_NET, `registration refused representable ${policy} ${amount}: ${reg.error}`).toBe(true);
    return 'FIN-F01';
  }
  const registered = reg.value;
  expect(registered.expectedNetMinorUnits, `registered expected net ${policy} ${amount}`).toBe(o.net.toString());
  const received = new Set<bigint>([o.net, o.net + 1n]);
  if (o.net > 1n) received.add(o.net - 1n);
  if (o.net * 2n <= UINT256_MAX) received.add(o.net * 2n);
  if (o.net > 400n) received.add(o.net - 400n);
  let n = 1;
  for (const r of received) {
    const status = settlementStatus(r, o.net);
    if (status === 'unpaid') continue;
    const linked = vaultRecord(n++, r, token, registered.invoiceDigest);
    const summary = summarizeInvoicePayments(registered, [linked], SCOPE);
    expect(summary, `summary received ${r} expected ${o.net}`).toMatchObject({ kind: STATUS_TO_SUMMARY[status], expectedMinorUnits: o.net.toString(), observedMinorUnits: r.toString() });
    const unlinked = vaultRecord(n++, r, token, undefined);
    const { provenance: _p, ...plain } = unlinked;
    void _p;
    const proposal = recon.proposeInvoiceMatch(unlinked, [registered], [unlinked]);
    expect(proposal.kind, `match proposal for received ${r} vs expected ${o.net} (${status})`).toBe(status === 'paid' ? 'exact' : 'none');
    expect(recon.matchesInvoiceEvidence(registered, plain)).toBe(status === 'paid');
  }
  return 'ok';
}

/** (4) web receiptBindingForInvoice expected net. */
export function parsedInvoice(amount: bigint, policy: FeePolicy): ParsedInvoice {
  const signed = signInvoice(invoiceFor(amount, policy, 'native'), SIGNER_SECRET);
  return { ...signed, verification: { signatureValid: true, signerPinned: false }, trust: 'valid-signature', encrypted: false, passphraseProtected: false };
}
export function scanMatchFor(net: bigint): unknown {
  const metadataHex = hexOf(buildNativeMetadata(PAYMENT.viewTag, net));
  return {
    chainId: SEPOLIA_ID, stealthAddress: PAYMENT.stealthAddress, viaRouter: true, receipt: 'verified', tagMatches: true,
    announcement: { schemeId: 1n, stealthAddress: PAYMENT.stealthAddress, ephemeralPublicKey: hexOf(PAYMENT.ephemeralPublicKey), metadata: metadataHex, transactionHash: `0x${'b'.repeat(64)}` },
    metadata: parseMetadata(metadataHex),
  };
}
