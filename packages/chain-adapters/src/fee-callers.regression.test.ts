import { parseMetadata } from '@ghostpay/core-crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createEvmAdapter } from './adapter.js';
import { validateManifest } from './deployments.js';
import { ChainAdapterError } from './errors.js';
import { SEPOLIA, USDC_SEPOLIA, invoiceFor, manifestJson, recipient } from './fixtures.testutil.js';
import { assertPreviewMatchesCalldata, decodePaymentCalldata } from './router.js';
import { createClient } from './rpc.js';
import { fakeTransport, noSleep } from './rpc.testutil.js';
import type { Hex } from './types.js';

// Independent forward oracle: the deployed router's fixed 25/10_000 floor fee.
// Deliberately do not use grossForNet, routerFee, routerNet or their inverse formula.
const MAX_GROSS = ((1n << 256n) - 1n) / 25n;
const netOf = (gross: bigint): bigint => gross - gross / 400n;
const MAX_NET = netOf(MAX_GROSS);
function firstGross(net: bigint): bigint {
  let low = 1n;
  let high = MAX_GROSS;
  while (low < high) {
    const mid = (low + high) / 2n;
    if (netOf(mid) >= net) high = mid;
    else low = mid + 1n;
  }
  return low;
}

const deployment = validateManifest(manifestJson(), SEPOLIA.chainId);
const { meta } = recipient();
const adapterPromise = createClient(SEPOLIA, 'https://rpc.example.test', {
  sleep: noSleep,
  transport: fakeTransport((method) => {
    if (method !== 'eth_chainId') throw new Error(`Unexpected network operation: ${method}`);
    return '0xaa36a7';
  }),
}).then((client) => createEvmAdapter({ chain: SEPOLIA, deployment, client }));
const DEADLINE = 4_000_000_000n;
const SIGNATURE: Hex = `0x${'11'.repeat(32)}${'22'.repeat(32)}1b`;
const METHODS = ['native', 'erc20', 'permit', 'buffer'] as const;
const NETS = [1n, 398n, 399n, 400n, 401n, 797n, 798n, 799n, 800n, MAX_NET - 1n, MAX_NET];

describe.each(METHODS)('fee inverse through actual payment adapter: %s', (method) => {
  const token = method === 'native' ? 'native' : USDC_SEPOLIA.toLowerCase();
  const extras = method === 'permit' ? { permitSignature: SIGNATURE }
    : method === 'buffer' ? { buffer: { bufferWei: 17n, maxBufferWei: 19n } } : {};

  it.each(NETS)('delivers exactly payer net %s with minimal debit and matching calldata', async (net) => {
    const adapter = await adapterPromise;
    const request = adapter.buildPaymentRequest(invoiceFor(meta, {
      token, feePolicy: 'payer_pays', amountPolicy: { mode: 'fixed_token', tokenAmount: net.toString() },
    }));
    const expectedGross = firstGross(net);
    expect(request).toMatchObject({ grossAmount: expectedGross, netAmount: net, feeAmount: expectedGross - net });
    expect(netOf(expectedGross - 1n)).toBeLessThan(net);
    const built = request.build({ deadline: DEADLINE, now: 1n, ...extras });
    const decoded = decodePaymentCalldata(built.tx, SEPOLIA.chainId);
    expect(decoded).toMatchObject({ gross: expectedGross, fee: expectedGross - net, net, minNet: net });
    expect(parseMetadata(decoded.metadata)).toMatchObject({ netAmount: net });
    expect(built.tx.value).toBe(method === 'native' ? expectedGross : method === 'buffer' ? 17n : 0n);
    expect(built.preview).toEqual(decoded);
    assertPreviewMatchesCalldata(built.preview, built.tx, SEPOLIA.chainId);
  });

  it.each([1n, 399n, 400n, 401n, 799n, 800n, MAX_GROSS])('preserves seller-pays gross %s', async (gross) => {
    const adapter = await adapterPromise;
    const request = adapter.buildPaymentRequest(invoiceFor(meta, {
      token, feePolicy: 'seller_pays', amountPolicy: { mode: 'fixed_token', tokenAmount: gross.toString() },
    }));
    const net = netOf(gross);
    expect(request).toMatchObject({ grossAmount: gross, netAmount: net, feeAmount: gross - net });
    const built = request.build({ deadline: DEADLINE, now: 1n, ...extras });
    expect(decodePaymentCalldata(built.tx, SEPOLIA.chainId)).toMatchObject({ gross, net, minNet: net, fee: gross - net });
    expect(parseMetadata(built.preview.metadata)).toMatchObject({ netAmount: net });
    expect(built.tx.value).toBe(method === 'native' ? gross : method === 'buffer' ? 17n : 0n);
    assertPreviewMatchesCalldata(built.preview, built.tx, SEPOLIA.chainId);
  });

  it.each([
    ['payer_pays', 0n], ['payer_pays', -1n], ['payer_pays', MAX_NET + 1n],
    ['seller_pays', 0n], ['seller_pays', -1n], ['seller_pays', MAX_GROSS + 1n],
  ] as const)('refuses %s out-of-range amount %s before transaction construction', async (feePolicy, amount) => {
    const adapter = await adapterPromise;
    expect(() => adapter.buildPaymentRequest(invoiceFor(meta, {
      token, feePolicy, amountPolicy: { mode: 'fixed_token', tokenAmount: amount.toString() },
    }))).toThrow(ChainAdapterError);
    expect(() => adapter.buildPaymentRequest(invoiceFor(meta, {
      token, feePolicy, amountPolicy: { mode: 'fixed_token', tokenAmount: amount.toString() },
    }))).toThrow(/INVALID_INPUT/);
  });
});

it('matches the independent binary-search oracle through the adapter for 300 seeded full-domain nets', async () => {
  const adapter = await adapterPromise;
  fc.assert(fc.property(fc.bigInt({ min: 1n, max: MAX_NET }), (net) => {
    const request = adapter.buildPaymentRequest(invoiceFor(meta, {
      feePolicy: 'payer_pays', amountPolicy: { mode: 'fixed_token', tokenAmount: net.toString() },
    }));
    const gross = firstGross(net);
    expect(request).toMatchObject({ grossAmount: gross, netAmount: net, feeAmount: gross - net });
    expect(netOf(gross - 1n)).toBeLessThan(net);
  }), { numRuns: 300, seed: 7962026 });
});
