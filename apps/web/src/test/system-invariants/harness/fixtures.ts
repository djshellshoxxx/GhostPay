/**
 * Synthetic transaction, invoice, settlement, scan-match, and keystore fixtures
 * reusing GhostPay's real cryptographic primitives with bounded scrypt params
 * (`N = 16384`) for fast, deterministic execution.
 */

import { grossForNet, routerSplit, type Address, type Hex, type ScannedAnnouncement } from '@ghostpay/chain-adapters';
import { buildErc20Metadata, buildNativeMetadata, deriveStealthPayment } from '@ghostpay/core-crypto';
import type { ParsedInvoice } from '@ghostpay/invoice-schema';
import type { KeystoreOptions } from '../../../lib/keystore';
import type { ScanMatch } from '../../../lib/scanClient';
import { getSessionPublic } from '../../../lib/session';
import { FAKE_ROUTER } from '../../fakeManifest';
import { makeParsed, NOW, USDC_84532 } from '../../invoiceFixtures';

export const FAST_SCRYPT: KeystoreOptions = Object.freeze({ scrypt: { N: 16384, r: 8, p: 1 } });
export const SYNTHETIC_PASSPHRASE = 'correct horse battery staple test';
export const SYNTHETIC_PAYER: Address = '0x5555555555555555555555555555555555555555';
export const SYNTHETIC_DESTINATION: Address = '0x7777777777777777777777777777777777777777';

const toHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;

export interface SyntheticSettlementFixture {
  readonly parsed: ParsedInvoice;
  readonly fragment: string;
  readonly link: string;
  readonly match: ScanMatch;
  readonly expectedNet: bigint;
  readonly expectedGross: bigint;
  readonly expectedFee: bigint;
  readonly stealthAddress: Address;
  readonly txHash: Hex;
  readonly blockHash: Hex;
}

/**
 * Generates a fresh seller session, signs a fixed-token invoice, derives a valid
 * stealth payment to that seller, and constructs a verified router `ScanMatch`
 * matching the invoice's exact net minor units.
 */
export async function createSyntheticSettlementFixture(opts: {
  readonly token?: 'native' | Address;
  readonly tokenAmount?: string;
  readonly feePolicy?: 'seller_pays' | 'payer_pays';
  readonly minimalMetadata?: boolean;
  readonly blockNumber?: bigint;
  readonly txIndex?: number;
  readonly receiptStatus?: ScanMatch['receipt'];
  readonly viaRouter?: boolean;
} = {}): Promise<SyntheticSettlementFixture> {
  const token = opts.token ?? USDC_84532;
  const feePolicy = opts.feePolicy ?? 'seller_pays';
  const { parsed, fragment, link } = await makeParsed({
    token,
    tokenAmount: opts.tokenAmount ?? '100',
    feePolicy,
    minimalMetadata: opts.minimalMetadata ?? false,
  });
  const pub = getSessionPublic();
  if (pub === undefined) throw new Error('Expected active seller session');

  const policy = parsed.invoice.amountPolicy;
  if (policy.mode !== 'fixed_token') throw new Error('Expected fixed_token invoice');
  const wanted = BigInt(policy.tokenAmount);
  const gross = feePolicy === 'payer_pays' ? grossForNet(wanted) : wanted;
  const split = routerSplit(gross);
  const stealth = deriveStealthPayment(pub.metaAddress);
  const metadataBytes =
    token === 'native'
      ? buildNativeMetadata(stealth.viewTag, split.net)
      : buildErc20Metadata(stealth.viewTag, token, split.net);

  const blockNumber = opts.blockNumber ?? 200n;
  const txIndex = opts.txIndex ?? 1;
  const txHash: Hex = `0x${(blockNumber * 1000n + BigInt(txIndex)).toString(16).padStart(64, '0')}`;
  const blockHash: Hex = `0x${blockNumber.toString(16).padStart(64, '0')}`;

  const announcement: ScannedAnnouncement = {
    id: `84532:${txHash}:${String(txIndex)}`,
    schemeId: 1n,
    stealthAddress: stealth.stealthAddress,
    caller: FAKE_ROUTER,
    ephemeralPublicKey: toHex(stealth.ephemeralPublicKey),
    metadata: toHex(metadataBytes),
    blockNumber,
    blockHash,
    transactionHash: txHash,
    logIndex: txIndex,
  };

  const match: ScanMatch = {
    chainId: parsed.invoice.chainId,
    announcement,
    stealthAddress: stealth.stealthAddress,
    viaRouter: opts.viaRouter ?? true,
    tagMatches: true,
    receipt: opts.receiptStatus ?? 'verified',
    metadata:
      token === 'native'
        ? { kind: 'native', viewTag: stealth.viewTag[0] ?? 0, netAmount: split.net }
        : { kind: 'erc20', viewTag: stealth.viewTag[0] ?? 0, token, netAmount: split.net },
  };

  return {
    parsed,
    fragment,
    link,
    match,
    expectedNet: split.net,
    expectedGross: gross,
    expectedFee: split.fee,
    stealthAddress: stealth.stealthAddress,
    txHash,
    blockHash,
  };
}

export function deterministicHex32(n: number): Hex {
  return `0x${Math.max(1, n).toString(16).padStart(64, '0')}`;
}

export { NOW, toHex };
