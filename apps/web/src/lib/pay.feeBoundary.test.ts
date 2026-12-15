import { erc20Abi, ghostPayRouterAbi, type BuiltPayment } from '@ghostpay/chain-adapters';
import { parseMetadata } from '@ghostpay/core-crypto';
import { encodeFragment, parseFragment, signInvoice, type Invoice } from '@ghostpay/invoice-schema';
import { decodeFunctionData } from 'viem/utils';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { makeParsed, NOW, USDC_84532 } from '../test/invoiceFixtures';
import {
  assertApproveTx, assertReadyToSend, BUFFER_QUOTE_TTL_SECONDS, buildApproveTx, buildFinal,
  createPayContext, decodeForDisplay, reviewInvoice, type PayContext,
} from './pay';
import { clearSession, withSessionSecrets } from './session';

// Independent oracle: search the Solidity 25/10_000 forward rule, rather than reusing
// grossForNet, routerFee, routerNet, or the PR's closed-form inverse.
const MAX_GROSS = ((1n << 256n) - 1n) / 25n;
const forwardNet = (gross: bigint): bigint => gross - gross * 25n / 10_000n;
const MAX_NET = forwardNet(MAX_GROSS);
const THRESHOLDS = [1n, 398n, 399n, 400n, 401n, 797n, 798n, 799n, 800n, MAX_NET - 1n, MAX_NET];
const TOKENS = ['native', USDC_84532] as const;
const POLICIES = ['payer_pays', 'seller_pays'] as const;
type Token = typeof TOKENS[number];
type FeePolicy = typeof POLICIES[number];

function oracleGross(net: bigint): bigint {
  if (net < 1n || net > MAX_NET) throw new RangeError('Unrepresentable expected net');
  let low = 1n;
  let high = MAX_GROSS;
  while (low < high) {
    const middle = (low + high) / 2n;
    if (forwardNet(middle) < net) low = middle + 1n;
    else high = middle;
  }
  return low;
}

async function contextFor(token: Token, feePolicy: FeePolicy, amount: bigint): Promise<PayContext> {
  // The local entry form deliberately caps decimal text. Imported signed invoices
  // accept the complete uint256 schema domain, so construct that real input route.
  const original = await makeParsed({ token, feePolicy, lineItems: [] });
  const invoice: Invoice = {
    ...original.parsed.invoice,
    amountPolicy: { mode: 'fixed_token', tokenAmount: amount.toString() },
  };
  const signed = withSessionSecrets(({ signingKey }) => signInvoice(invoice, signingKey));
  const parsed = await parseFragment(await encodeFragment(signed));
  expect(parsed.verification.signatureValid).toBe(true);
  const review = reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) });
  expect(review.blockers).toEqual([]);
  return createPayContext(review, undefined, { nowSeconds: NOW });
}

function assertBuiltAmounts(built: BuiltPayment, ctx: PayContext, gross: bigint, net: bigint): void {
  const expected = { gross, fee: gross - net, net, minNet: net };
  expect(ctx.request).toMatchObject({ grossAmount: gross, feeAmount: gross - net, netAmount: net });
  expect(built.preview).toMatchObject(expected);
  expect(decodeForDisplay(built, 84532)).toMatchObject(expected);
  expect(parseMetadata(built.preview.metadata).netAmount).toBe(net);
  expect(() => assertReadyToSend(built, ctx)).not.toThrow();

  const raw = decodeFunctionData({ abi: ghostPayRouterAbi, data: built.tx.data });
  if (raw.functionName === 'payNative') {
    expect(raw.args[1]).toBe(net);
    expect(built.tx.value).toBe(gross);
  } else if (raw.functionName === 'payERC20' || raw.functionName === 'payERC20WithBuffer') {
    expect(raw.args[2]).toBe(gross);
    expect(raw.args[3]).toBe(net);
    if (raw.functionName === 'payERC20') expect(built.tx.value).toBe(0n);
  } else {
    throw new Error('Unexpected router method');
  }
}

afterEach(() => { clearSession(); });

describe.each(TOKENS)('web payment fee boundaries for %s', (token) => {
  describe.each(POLICIES)('%s signed invoices', (feePolicy) => {
    it.each(THRESHOLDS)('preserves exact reviewed and encoded amounts for %s base units', async (amount) => {
      const gross = feePolicy === 'payer_pays' ? oracleGross(amount) : amount;
      const net = forwardNet(gross);
      if (feePolicy === 'payer_pays') {
        expect(net).toBe(amount);
        expect(gross === 1n || forwardNet(gross - 1n) < amount).toBe(true);
      }
      const ctx = await contextFor(token, feePolicy, amount);
      const built = buildFinal(ctx, { nowSeconds: NOW });
      expect(built.preview.method).toBe(token === 'native' ? 'payNative' : 'payERC20');
      assertBuiltAmounts(built, ctx, gross, net);
    });

    it('rejects the next amount beyond the policy-specific router limit', async () => {
      const amount = (feePolicy === 'payer_pays' ? MAX_NET : MAX_GROSS) + 1n;
      await expect(contextFor(token, feePolicy, amount)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    });

    it('rejects zero before an invalid signed invoice can reach payment review', async () => {
      await expect(contextFor(token, feePolicy, 0n)).rejects.toMatchObject({ code: 'SCHEMA', path: 'amountPolicy.tokenAmount' });
    });
  });

  it.each([MAX_GROSS - 1n, MAX_GROSS])('accepts seller-pays gross at the upper boundary %s', async (gross) => {
    const ctx = await contextFor(token, 'seller_pays', gross);
    assertBuiltAmounts(buildFinal(ctx, { nowSeconds: NOW }), ctx, gross, forwardNet(gross));
  });
});

describe.each(POLICIES)('ERC-20 approval and recovery buffer with %s', (feePolicy) => {
  it('approves exactly the boundary gross and forwards the native recovery buffer without a checkout fee', async () => {
    const amount = feePolicy === 'payer_pays' ? MAX_NET : MAX_GROSS;
    const ctx = await contextFor(USDC_84532, feePolicy, amount);
    const approval = buildApproveTx(USDC_84532, ctx.request.router, ctx.request.grossAmount);
    const decodedApproval = decodeFunctionData({ abi: erc20Abi, data: approval.data });
    expect(decodedApproval.functionName).toBe('approve');
    expect(decodedApproval.args).toEqual([ctx.request.router, MAX_GROSS]);
    expect(() => assertApproveTx(approval, USDC_84532, ctx.request.router, MAX_GROSS)).not.toThrow();

    const bufferWei = 401n;
    const built = buildFinal(ctx, {
      nowSeconds: NOW,
      buffer: {
        bufferWei, maxFeePerGas: 1n, gasLimit: 1n, safetyBps: 2000n,
        quotedAt: NOW, expiresAt: NOW + BUFFER_QUOTE_TTL_SECONDS, gasSource: 'default',
      },
    });
    assertBuiltAmounts(built, ctx, MAX_GROSS, MAX_NET);
    expect(built.preview.method).toBe('payERC20WithBuffer');
    expect(built.tx.value).toBe(bufferWei);
    expect(built.preview).toMatchObject({ value: bufferWei, maxBufferWei: bufferWei });
    const raw = decodeFunctionData({ abi: ghostPayRouterAbi, data: built.tx.data });
    if (raw.functionName !== 'payERC20WithBuffer') throw new Error('Expected buffer payment');
    expect(raw.args[5]).toBe(bufferWei);
  });
});
