import { tokensForChain, type Address } from '@ghostpay/chain-adapters';
import { deriveStealthPayment, type PublicAnnouncement } from '@ghostpay/core-crypto';
import { keccak256, parseTransaction } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { mockRpc } from '../test/mockRpc';
import { sweepFeeFields } from './opStackFee';
import { clearSession, generateSession } from './session';
import { directSweep, isUnresolvedAttempt, reconcileSweepLock, type DirectSweepAttempt, type SweepTarget } from './sweep';

// R2-7: a direct sweep on Polygon Amoy must sign a priority fee the network's nodes accept. Signing gasPrice / 10 left a
// transaction Bor refuses as underpriced, and a lock that "Check status" could never resolve. The mock node copies what
// live Amoy nodes answered on 2026-12-03 (bor v2.13.0-beta2): eth_gasPrice 56 gwei, base fee 30 gwei, and
// eth_sendRawTransaction of a 5.6 gwei tip refused with "gas tip cap ..., minimum needed 25000000000".
const AMOY = 80002;
const GWEI = 10n ** 9n;
const BOR_MIN_TIP = 25n * GWEI;
const DEST = '0x6666666666666666666666666666666666666666' as Address;
const NOW = 1_800_000_000;
const manifest = fakeManifest(AMOY);
const USDC = tokensForChain(AMOY).find((t) => t.symbol === 'USDC')!.address;
const hex = (v: bigint): string => `0x${v.toString(16)}`;

let target: SweepTarget;
beforeEach(() => {
  const pub = generateSession();
  const p = deriveStealthPayment(pub.metaAddress);
  const bytes = (b: Uint8Array): string => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
  const announcement: PublicAnnouncement = {
    schemeId: 1n, stealthAddress: p.stealthAddress, ephemeralPublicKey: bytes(p.ephemeralPublicKey), metadata: bytes(p.viewTag),
  };
  target = { chainId: AMOY, token: 'native', owner: p.stealthAddress, announcement };
});
afterEach(() => clearSession());

function amoyNode(gasPrice: bigint, sent: { raws: `0x${string}`[] }) {
  return mockRpc(AMOY, (method, params) => {
    switch (method) {
      case 'eth_gasPrice': return hex(gasPrice);
      case 'eth_maxPriorityFeePerGas': return hex(26n * GWEI);
      case 'eth_getBlockByNumber': return { number: '0x33f0000', hash: `0x${'ab'.repeat(32)}`, parentHash: `0x${'cd'.repeat(32)}`, timestamp: hex(BigInt(NOW)), baseFeePerGas: hex(30n * GWEI) };
      case 'eth_getTransactionCount': return '0x0';
      case 'eth_getBalance': return hex(10n ** 18n);
      case 'eth_estimateGas': return (params[0] as { data?: string }).data === undefined ? '0x5208' : '0xc350';
      case 'eth_call': return `0x${'0'.repeat(63)}1`;
      case 'eth_getTransactionReceipt':
      case 'eth_getTransactionByHash': return null;
      case 'eth_sendRawTransaction': {
        const raw = params[0] as `0x${string}`;
        sent.raws.push(raw);
        const tip = parseTransaction(raw).maxPriorityFeePerGas ?? 0n;
        if (tip < BOR_MIN_TIP) throw new Error(`transaction gas price below minimum: gas tip cap ${tip}, minimum needed ${BOR_MIN_TIP}`);
        return keccak256(raw);
      }
      default: throw new Error(`unexpected ${method}`);
    }
  });
}

/** Runs a direct sweep as Sweep.tsx does: the lock is persisted in onBeforeHandoff before the RPC sees the bytes. */
async function sweepOnAmoy(gasPrice: bigint, t: SweepTarget, amount: bigint, replaceNonce?: number) {
  const sent = { raws: [] as `0x${string}`[] };
  const rpc = amoyNode(gasPrice, sent);
  let lock: DirectSweepAttempt | undefined;
  const outcome = await directSweep({
    target: t, manifest, destination: DEST, amount, rpc, nowSeconds: NOW,
    onBeforeHandoff: (a) => { lock = a; },
    ...(replaceNonce === undefined ? {} : { replaceNonce }),
  }).then((r) => ({ ok: true as const, r }), (e: unknown) => ({ ok: false as const, e }));
  const signedTip = sent.raws.length === 0 ? undefined : parseTransaction(sent.raws[0]!).maxPriorityFeePerGas;
  const reconciled = lock === undefined ? undefined : await reconcileSweepLock(rpc, lock);
  return { outcome, signedTip, lock, reconciled };
}

describe('direct sweep on Polygon Amoy signs a tip the node accepts (R2-7)', () => {
  it.each([56n, 160n])('native sweep at eth_gasPrice %s gwei is handed off and leaves no stuck lock', async (gp) => {
    const { outcome, signedTip } = await sweepOnAmoy(gp * GWEI, target, 10n ** 18n);
    expect(signedTip).toBeDefined();
    expect(signedTip! >= BOR_MIN_TIP).toBe(true);
    expect(outcome.ok, outcome.ok ? '' : `sweep failed: ${(outcome.e as Error).name}`).toBe(true);
    // A refused handoff would throw DirectSweepOutcomeUnknownError and leave a lock Check status cannot resolve.
    expect(outcome.ok && outcome.r.attempt.status).toBe('submitted');
  });

  it('ERC-20 (USDC) sweep is handed off with an acceptable tip', async () => {
    const { outcome, signedTip } = await sweepOnAmoy(56n * GWEI, { ...target, token: USDC }, 777n);
    expect(signedTip! >= BOR_MIN_TIP).toBe(true);
    expect(outcome.ok).toBe(true);
  });

  it('a same-nonce re-sign also signs an acceptable tip', async () => {
    const first = await sweepOnAmoy(56n * GWEI, target, 10n ** 18n);
    if (first.reconciled !== undefined && isUnresolvedAttempt(first.reconciled)) {
      const again = await sweepOnAmoy(56n * GWEI, target, 10n ** 18n, first.reconciled.nonce);
      expect(again.signedTip! >= BOR_MIN_TIP).toBe(true);
      expect(again.outcome.ok).toBe(true);
    } else {
      expect(first.outcome.ok).toBe(true);
    }
  });
});

describe('sweepFeeFields', () => {
  it('signs the whole gas price as the tip on BNB Smart Chain, whose base fee is fixed at zero (chain 97, live 0.11 gwei)', () => {
    // Validators there include only transactions paying about the gas price; gasPrice / 10 (0.011 gwei) is never mined.
    for (const chainId of [97, 56]) {
      const fields = sweepFeeFields(110_000_000n, chainId);
      expect(fields.maxPriorityFeePerGas).toBe(110_000_000n);
      expect(fields.maxPriorityFeePerGas >= 50_000_000n).toBe(true);
      expect(fields.maxFeePerGas >= fields.maxPriorityFeePerGas).toBe(true);
      expect(fields.maxFeePerGas).toBe(220_000_000n);
    }
  });

  it('applies the 25 gwei floor on Polygon mainnet too, and never signs a zero tip on any chain', () => {
    expect(sweepFeeFields(56n * GWEI, 137).maxPriorityFeePerGas).toBe(25n * GWEI);
    expect(sweepFeeFields(9n, 11155111)).toEqual({ maxFeePerGas: 18n, maxPriorityFeePerGas: 1n });
    expect(sweepFeeFields(0n, 11155111).maxPriorityFeePerGas).toBe(1n);
  });

  it('keeps gasPrice / 10 and twice the price on chains without a known floor', () => {
    expect(sweepFeeFields(100n * GWEI, 11155111)).toEqual({ maxFeePerGas: 200n * GWEI, maxPriorityFeePerGas: 10n * GWEI });
  });

  it('applies the Amoy floor and never lets the tip exceed the cap (seeded sweep over prices)', () => {
    let seed = 0x9e3779b9;
    const next = (): bigint => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return BigInt(seed); };
    for (let i = 0; i < 500; i += 1) {
      const gasPrice = next() * 1000n % (2_000n * GWEI);
      const { maxFeePerGas, maxPriorityFeePerGas } = sweepFeeFields(gasPrice, AMOY);
      expect(maxPriorityFeePerGas >= BOR_MIN_TIP || maxPriorityFeePerGas === maxFeePerGas).toBe(true);
      expect(maxPriorityFeePerGas <= maxFeePerGas).toBe(true);
      expect(maxFeePerGas >= gasPrice * 2n).toBe(true);
    }
    expect(sweepFeeFields(0n, AMOY).maxFeePerGas >= BOR_MIN_TIP).toBe(true);
  });
});
