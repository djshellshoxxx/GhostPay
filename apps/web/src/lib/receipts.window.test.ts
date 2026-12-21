// @vitest-environment node
import { bytesToHex } from '@noble/hashes/utils.js';
import { routerNet } from '@ghostpay/chain-adapters';
import { buildErc20Metadata, deriveStealthPayment } from '@ghostpay/core-crypto';
import { createInvoice, encodeFragment, invoiceDigest, parseFragment, signInvoice } from '@ghostpay/invoice-schema';
import { beforeEach, describe, expect, it } from 'vitest';
import { bindReceiptToInvoice, receiptBindingForInvoice, signReceipt } from './receipts';
import type { ScanMatch } from './scanClient';
import { clearSession, generateSession, withSessionSecrets } from './session';

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const TX_HASH = `0x${'a'.repeat(64)}`;
const BLOCK_HASH = `0x${'b'.repeat(64)}`;
const NOW = 1_700_000_000;
const EXPIRES_AT = NOW + 3600;
const NET = routerNet(1_000_000n);

async function makeInvoice(opts: { timestamp?: number; expiresAt?: number } = {}) {
  const seller = generateSession();
  const timestamp = opts.timestamp ?? NOW;
  const expiresAt = opts.expiresAt ?? timestamp + 3600;
  const invoice = createInvoice({
    chainId: 84532,
    metaAddress: seller.metaAddress,
    fiat: { currency: 'USD', minorUnits: '0' },
    token: USDC,
    amountPolicy: { mode: 'fixed_token', tokenAmount: '1000000' },
    quote: { source: 'seller:fixed', timestamp, expiresAt: timestamp + 600, maxSlippageBps: 50 },
    expiresAt,
    lineItems: [{ description: 'WP-4 test', quantity: '1', unitMinorUnits: '0' }],
    tax: { rateBps: 0, minorUnits: '0' },
    feePolicy: 'seller_pays',
    memo: 'WP-4 test memo',
    signer: seller.signerPublicKey,
  });
  const signed = withSessionSecrets((secrets) => signInvoice(invoice, secrets.signingKey));
  const parsed = await parseFragment(await encodeFragment(signed));
  const digest = `0x${bytesToHex(invoiceDigest(signed.invoice))}`;
  return { seller, parsed, digest };
}

function makeMatch(metaAddress: string, overrides: Partial<ScanMatch> & { blockTimestamp?: string | undefined } = {}): ScanMatch {
  const derived = deriveStealthPayment(metaAddress);
  const { blockTimestamp, ...rest } = overrides;
  const announcement = {
    id: `${BLOCK_HASH}:0`,
    transactionHash: TX_HASH,
    blockNumber: 120n,
    blockHash: BLOCK_HASH,
    logIndex: 0,
    schemeId: 1n,
    caller: `0x${'1'.repeat(40)}`,
    stealthAddress: derived.stealthAddress,
    ephemeralPublicKey: `0x${Buffer.from(derived.ephemeralPublicKey).toString('hex')}`,
    metadata: `0x${Buffer.from(buildErc20Metadata(derived.viewTag, USDC, NET)).toString('hex')}`,
    ...(blockTimestamp === undefined ? {} : { blockTimestamp }),
  };
  return {
    chainId: 84532,
    announcement,
    stealthAddress: derived.stealthAddress,
    metadata: { kind: 'erc20', token: USDC, netAmount: NET, viewTag: derived.viewTag[0]! },
    viaRouter: true,
    tagMatches: true,
    receipt: 'verified',
    ...rest,
  } as unknown as ScanMatch;
}

function translationKey(error: unknown): string | undefined {
  return (error as { translation?: { key?: string } } | undefined)?.translation?.key;
}

function expectLocalizedKey(fn: () => unknown, expectedKey: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TypeError);
  expect(translationKey(caught)).toBe(expectedKey);
}

beforeEach(clearSession);

describe('FABLE-P4 bound-receipt payment time window', () => {
  it('Test 1: binds an already-expired invoice when the verified payment settled before expiresAt', async () => {
    const { seller, parsed } = await makeInvoice({ timestamp: NOW, expiresAt: EXPIRES_AT });
    expect(Math.floor(Date.now() / 1000)).toBeGreaterThan(EXPIRES_AT);
    const match = makeMatch(seller.metaAddress, { blockTimestamp: String(NOW + 120) });
    const binding = withSessionSecrets((secrets) =>
      receiptBindingForInvoice(parsed, match, seller.signerPublicKey, secrets.keys),
    );
    expect(binding).toMatchObject({
      chainId: 84532,
      txHash: TX_HASH,
      amountMinorUnits: NET.toString(),
    });
  });

  it('Test 1b: enforces exact [quote.timestamp - 300s, expiresAt) blockTimestamp boundaries', async () => {
    const futureStart = Math.floor(Date.now() / 1000) + 1000;
    const futureExpiry = futureStart + 3600;
    const { seller, parsed } = await makeInvoice({ timestamp: futureStart, expiresAt: futureExpiry });

    const earliestOk = makeMatch(seller.metaAddress, { blockTimestamp: String(futureStart - 300) });
    const latestOk = makeMatch(seller.metaAddress, { blockTimestamp: String(futureExpiry - 1) });
    const tooEarly = makeMatch(seller.metaAddress, { blockTimestamp: String(futureStart - 301) });
    const atExpiry = makeMatch(seller.metaAddress, { blockTimestamp: String(futureExpiry) });
    const afterExpiry = makeMatch(seller.metaAddress, { blockTimestamp: String(futureExpiry + 1) });

    withSessionSecrets((secrets) => {
      expect(receiptBindingForInvoice(parsed, earliestOk, seller.signerPublicKey, secrets.keys)).toBeDefined();
      expect(receiptBindingForInvoice(parsed, latestOk, seller.signerPublicKey, secrets.keys)).toBeDefined();
      expectLocalizedKey(() => receiptBindingForInvoice(parsed, tooEarly, seller.signerPublicKey, secrets.keys), 'receipt.validation.paidBeforeInvoice');
      expectLocalizedKey(() => receiptBindingForInvoice(parsed, atExpiry, seller.signerPublicKey, secrets.keys), 'receipt.validation.paidAfterExpiry');
      expectLocalizedKey(() => receiptBindingForInvoice(parsed, afterExpiry, seller.signerPublicKey, secrets.keys), 'receipt.validation.paidAfterExpiry');
    });
  });

  it('Test 2: refuses missing, empty or non-decimal blockTimestamp values', async () => {
    const futureStart = Math.floor(Date.now() / 1000) + 1000;
    const { seller, parsed } = await makeInvoice({ timestamp: futureStart, expiresAt: futureStart + 3600 });
    for (const badTs of [undefined, '', '0x65', '-1', '01', '12.3', 'abc']) {
      const match = makeMatch(seller.metaAddress, { blockTimestamp: badTs });
      withSessionSecrets((secrets) => {
        expectLocalizedKey(() => receiptBindingForInvoice(parsed, match, seller.signerPublicKey, secrets.keys), 'receipt.validation.paymentTimeUnavailable');
      });
    }
  });

  it('Test 3: checks verified router completeness before payment timestamp availability', async () => {
    const futureStart = Math.floor(Date.now() / 1000) + 1000;
    const { seller, parsed } = await makeInvoice({ timestamp: futureStart, expiresAt: futureStart + 3600 });
    const claimedWithoutTime = makeMatch(seller.metaAddress, {
      viaRouter: false,
      receipt: 'claimed',
      blockTimestamp: undefined,
    });
    withSessionSecrets((secrets) => {
      expectLocalizedKey(() => receiptBindingForInvoice(parsed, claimedWithoutTime, seller.signerPublicKey, secrets.keys), 'receipt.validation.completePayment');
    });
  });

  it('Test 4: refuses a payment whose blockTimestamp is at or after expiry even while wall clock is still unexpired', async () => {
    const nowWall = Math.floor(Date.now() / 1000);
    const { seller, parsed } = await makeInvoice({ timestamp: nowWall - 60, expiresAt: nowWall + 3600 });
    const settledAtExpiry = makeMatch(seller.metaAddress, { blockTimestamp: String(nowWall + 3600) });
    withSessionSecrets((secrets) => {
      expectLocalizedKey(() => receiptBindingForInvoice(parsed, settledAtExpiry, seller.signerPublicKey, secrets.keys), 'receipt.validation.paidAfterExpiry');
    });
  });

  it('Test 6: completes full signReceipt + bindReceiptToInvoice verification for an expired invoice paid on time', async () => {
    const { seller, parsed, digest } = await makeInvoice({ timestamp: NOW, expiresAt: EXPIRES_AT });
    const match = makeMatch(seller.metaAddress, { blockTimestamp: String(NOW + 120) });
    const receipt = withSessionSecrets((secrets) => {
      const binding = receiptBindingForInvoice(parsed, match, seller.signerPublicKey, secrets.keys);
      return signReceipt(
        {
          invoiceDigest: binding.invoiceDigest,
          chainId: binding.chainId,
          txHash: binding.txHash ?? TX_HASH,
          stealthAddress: (binding.stealthAddress ?? match.stealthAddress).toLowerCase(),
          asset: binding.asset,
          amountMinorUnits: binding.amountMinorUnits,
          issuedAt: Math.floor(Date.now() / 1000),
        },
        secrets.signingKey,
      );
    });
    const checked = bindReceiptToInvoice(receipt, {
      invoiceDigest: digest,
      chainId: parsed.invoice.chainId,
      asset: USDC,
      amountMinorUnits: NET.toString(),
      invoiceSignerPublicKey: seller.signerPublicKey,
      invoiceSignatureValid: true,
      txHash: TX_HASH,
      stealthAddress: match.stealthAddress,
    });
    expect(checked.signerMatch).toBe('invoice-signing-key');
  });
});
