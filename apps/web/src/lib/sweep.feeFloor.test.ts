import { tokensForChain, type Address } from '@ghostpay/chain-adapters';
import { deriveStealthPayment, type PublicAnnouncement } from '@ghostpay/core-crypto';
import { keccak256, parseTransaction } from 'viem/utils';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { mockRpc } from '../test/mockRpc';
import { sweepFeeFields } from './opStackFee';
import { quoteBuffer } from './pay';
import { clearSession, generateSession } from './session';
import { directSweep, reviewDirectSweep, type SweepTarget } from './sweep';

/**
 * A direct sweep must sign a priority fee the chain's nodes accept. Minimums, from the client releases:
 * Polygon (Bor v2.13.2 `params.BorDefaultTxPoolPriceLimit`, PIP-35) 25 gwei; BNB Smart Chain (official node config of
 * bsc v1.8.3) 0.1 gwei on testnet and 0.05 gwei on mainnet, with a base fee of zero.
 */
const GWEI = 10n ** 9n;
const DEST = '0x6666666666666666666666666666666666666666' as Address;
const NOW = 1_800_000_000;
const BALANCE = 10n ** 18n;
const hex = (v: bigint): string => `0x${v.toString(16)}`;

afterEach(() => clearSession());

function sweepTarget(chainId: number, token: SweepTarget['token']): SweepTarget {
  const p = deriveStealthPayment(generateSession().metaAddress);
  const bytes = (b: Uint8Array): string => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
  const announcement: PublicAnnouncement = {
    schemeId: 1n, stealthAddress: p.stealthAddress, ephemeralPublicKey: bytes(p.ephemeralPublicKey), metadata: bytes(p.viewTag),
  };
  return { chainId, token, owner: p.stealthAddress, announcement };
}

/** A node that refuses a tip below `minTip`, as the txpool of both clients does. */
function node(chainId: number, gasPrice: bigint, minTip: bigint, raws: `0x${string}`[]) {
  return mockRpc(chainId, (method, params) => {
    switch (method) {
      case 'eth_gasPrice': return hex(gasPrice);
      case 'eth_getTransactionCount': return '0x0';
      case 'eth_getBalance': return hex(BALANCE);
      case 'eth_estimateGas': return (params[0] as { data?: string }).data === undefined ? '0x5208' : '0xc350';
      case 'eth_call': return `0x${'0'.repeat(63)}1`;
      case 'eth_sendRawTransaction': {
        const raw = params[0] as `0x${string}`;
        raws.push(raw);
        const tip = parseTransaction(raw).maxPriorityFeePerGas ?? 0n;
        if (tip < minTip) throw new Error(`transaction gas price below minimum: gas tip cap ${tip}, minimum needed ${minTip}`);
        return keccak256(raw);
      }
      default: throw new Error(`unexpected ${method}`);
    }
  });
}

/** Reviews then signs, as Sweep.tsx does. */
async function sweep(chainId: number, gasPrice: bigint, minTip: bigint, token: SweepTarget['token'] = 'native') {
  const raws: `0x${string}`[] = [];
  const input = {
    target: sweepTarget(chainId, token), manifest: fakeManifest(chainId), destination: DEST,
    amount: token === 'native' ? BALANCE : 777n, rpc: node(chainId, gasPrice, minTip, raws), nowSeconds: NOW,
  };
  const review = await reviewDirectSweep(input);
  const outcome = await directSweep({ ...input, review });
  return { review, outcome, signed: parseTransaction(raws[0]!) };
}

describe('direct sweep signs a tip the chain accepts', () => {
  it.each([
    // chain, eth_gasPrice, node minimum, expected tip, expected max fee
    [80002, 56n * GWEI, 25n * GWEI, 25n * GWEI, 112n * GWEI],
    [80002, 10n * GWEI, 25n * GWEI, 25n * GWEI, 35n * GWEI],
    [80002, 300n * GWEI, 25n * GWEI, 30n * GWEI, 600n * GWEI],
    [97, GWEI / 10n, GWEI / 10n, GWEI / 10n, GWEI / 5n],
    [97, 3n * GWEI, GWEI / 10n, 3n * GWEI, 6n * GWEI],
    [97, GWEI / 20n, GWEI / 10n, GWEI / 10n, (GWEI * 3n) / 20n],
  ])('native, chain %s at %s wei: tip accepted, and the shown fee and swept amount match the signed fields', async (chainId, gasPrice, minTip, tip, maxFee) => {
    const { review, outcome, signed } = await sweep(chainId, gasPrice, minTip);
    expect(outcome.attempt.status).toBe('submitted');
    expect(signed.maxPriorityFeePerGas).toBe(tip);
    expect(signed.maxFeePerGas).toBe(maxFee);
    expect(review.maxGasCost).toBe(signed.gas! * maxFee);
    expect(review.feeBudget).toBe(review.maxGasCost);
    expect(signed.value).toBe(BALANCE - review.maxGasCost);
    expect(review.sent).toBe(signed.value);
  });

  it('ERC-20 sweep on Polygon Amoy', async () => {
    const usdc = tokensForChain(80002).find((t) => t.symbol === 'USDC')!.address;
    const { review, outcome, signed } = await sweep(80002, 56n * GWEI, 25n * GWEI, usdc);
    expect(outcome.attempt.status).toBe('submitted');
    expect(signed.maxPriorityFeePerGas).toBe(25n * GWEI);
    expect(review.maxGasCost).toBe(signed.gas! * signed.maxFeePerGas!);
  });
});

describe('sweepFeeFields per chain', () => {
  it('applies the Polygon and BNB Smart Chain mainnet minimums', () => {
    expect(sweepFeeFields(56n * GWEI, 137).maxPriorityFeePerGas).toBe(25n * GWEI);
    expect(sweepFeeFields(GWEI / 100n, 56)).toEqual({ maxFeePerGas: (GWEI * 6n) / 100n, maxPriorityFeePerGas: GWEI / 20n });
  });

  it('keeps a tenth as the tip and twice the price as the cap on every other chain', () => {
    for (const chainId of [1, 10, 8453, 42161, 43113, 43114, 84532, 421614, 11155111, 11155420]) {
      expect(sweepFeeFields(100n, chainId)).toEqual({ maxFeePerGas: 200n, maxPriorityFeePerGas: 10n });
    }
  });
});

describe('the payer gas buffer is sized with the same fields as the sweep it funds', () => {
  it('uses the Polygon Amoy minimum', async () => {
    const q = await quoteBuffer(node(80002, 10n * GWEI, 25n * GWEI, []), NOW);
    expect(q.maxFeePerGas).toBe(35n * GWEI);
    expect(q.bufferWei).toBe((q.gasLimit * 35n * GWEI * 12n) / 10n);
  });
});
