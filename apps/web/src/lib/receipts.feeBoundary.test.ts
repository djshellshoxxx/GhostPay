import { buildErc20Metadata, buildNativeMetadata, deriveStealthPayment, parseMetadata } from '@ghostpay/core-crypto';
import type { Hex } from '@ghostpay/chain-adapters';
import { createInvoice, encodeFragment, parseFragment, signInvoice } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it } from 'vitest';
import { makeParsed, NOW, USDC_84532 } from '../test/invoiceFixtures';
import { FAKE_ROUTER } from '../test/fakeManifest';
import {
  bindReceiptToInvoice, parseVerifiedReceipt, receiptBindingForInvoice, receiptJson, signReceipt,
} from './receipts';
import { clearSession, getSessionPublic, withSessionSecrets } from './session';
import type { ScanMatch } from './scanClient';

// The oracle is the contract's forward 25/10_000 floor fee, independent of its inverse helper.
const contractNet = (gross: bigint): bigint => gross - gross / 400n;
const MAX_GROSS = ((1n << 256n) - 1n) / 25n;
const MAX_NET = contractNet(MAX_GROSS);
const THRESHOLDS = [1n, 398n, 399n, 400n, 401n, 797n, 798n, 799n, 800n];
const policies = ['payer_pays', 'seller_pays'] as const;
const assets = ['native', USDC_84532] as const;
const transactionHash: Hex = `0x${'b'.repeat(64)}`;
const blockHash: Hex = `0x${'c'.repeat(64)}`;

async function fixture(amount: bigint, feePolicy: typeof policies[number], asset: typeof assets[number]) {
  const baseline = await makeParsed({ token: asset, feePolicy });
  // Imported signed invoices support uint256-range amounts even where the create form's text limit is lower.
  const invoice = createInvoice({
    ...baseline.parsed.invoice, amountPolicy: { mode: 'fixed_token', tokenAmount: amount.toString() },
  });
  const signed = withSessionSecrets((secrets) => signInvoice(invoice, secrets.signingKey));
  const parsed = await parseFragment(await encodeFragment(signed));
  const payment = deriveStealthPayment(parsed.invoice.metaAddress);
  const seller = getSessionPublic();
  if (seller === undefined) throw new Error('Signed invoice fixture requires a session');
  const expectedNet = feePolicy === 'payer_pays' ? amount : contractNet(amount);
  // A synthetic verified-scan seam, with real stealth ownership and metadata encoding.
  const matchWithAmount = (net: bigint): ScanMatch => {
    const metadata: Hex = `0x${bytesToHex(asset === 'native'
      ? buildNativeMetadata(payment.viewTag, net)
      : buildErc20Metadata(payment.viewTag, asset, net))}`;
    return {
      chainId: parsed.invoice.chainId, stealthAddress: payment.stealthAddress,
      viaRouter: true, receipt: 'verified', tagMatches: true,
      announcement: {
        schemeId: 1n, stealthAddress: payment.stealthAddress, caller: FAKE_ROUTER,
        ephemeralPublicKey: `0x${bytesToHex(payment.ephemeralPublicKey)}`, metadata,
        transactionHash, blockHash, blockNumber: 100n, blockTimestamp: String(NOW + 60),
        logIndex: 0, id: `${blockHash}:0`,
      },
      metadata: parseMetadata(metadata),
    };
  };
  const match = matchWithAmount(expectedNet);
  const bind = (candidate = match) => withSessionSecrets((secrets) =>
    receiptBindingForInvoice(parsed, candidate, seller.signerPublicKey, secrets.keys, NOW + 60));
  return { bind, match, matchWithAmount, expectedNet };
}

afterEach(() => { clearSession(); });

describe.each(policies)('receipt fee boundary for %s', (feePolicy) => {
  describe.each(assets)('asset %s', (asset) => {
    const maximum = feePolicy === 'payer_pays' ? MAX_NET : MAX_GROSS;
    it.each([...THRESHOLDS, maximum - 1n, maximum])('binds exactly %s base units and preserves signed receipt amounts', async (amount) => {
      const { bind, match, matchWithAmount, expectedNet } = await fixture(amount, feePolicy, asset);
      const binding = bind();
      expect(binding.amountMinorUnits).toBe(expectedNet.toString());
      expect(binding.asset).toBe(asset);
      const signed = withSessionSecrets((secrets) => signReceipt({
        invoiceDigest: binding.invoiceDigest, chainId: binding.chainId, asset: binding.asset,
        amountMinorUnits: expectedNet.toString(), txHash: transactionHash,
        stealthAddress: match.stealthAddress.toLowerCase(), issuedAt: NOW + 60,
      }, secrets.signingKey));
      const restored = parseVerifiedReceipt(receiptJson(signed));
      expect(restored.amountMinorUnits).toBe(expectedNet.toString());
      expect(bindReceiptToInvoice(restored, binding).signerMatch).toBe('invoice-signing-key');
      expect(() => bind(matchWithAmount(expectedNet + 1n))).toThrow(/amount/);
      if (expectedNet > 1n) expect(() => bind(matchWithAmount(expectedNet - 1n))).toThrow(/amount/);
    });

    it('refuses a signed invoice whose amount is one base unit beyond the router limit', async () => {
      const { bind } = await fixture(maximum + 1n, feePolicy, asset);
      expect(bind).toThrow(/INVALID_INPUT/);
    });
  });
});
