import { describe, expect, it, vi } from 'vitest';
import { findChain, type BlockRef, type RpcClient } from '@ghostpay/chain-adapters';
import { CanonicalSourceChecks, type SourcePair } from './sourceChecks.js';
import { Metrics } from './metrics.js';
import type { AlertEvent } from './alerts.js';

const HASH = `0x${'11'.repeat(32)}` as const;

function makeRpc(chainId: number, tip: bigint) {
  return {
    chainId,
    request: vi.fn(),
    getLogs: vi.fn(),
    blockNumber: vi.fn(() => Promise.resolve(tip)),
    getBlock: vi.fn<(number: bigint) => Promise<BlockRef | null>>((number) =>
      Promise.resolve({ number, hash: HASH, parentHash: HASH, timestamp: 1_700_000_000n }),
    ),
  } satisfies RpcClient;
}

function setupPair(chainId: number, primaryTip: bigint, secondaryTip: bigint, finalityDepth: number, maxLagBlocks?: number) {
  const primary = makeRpc(chainId, primaryTip);
  const secondary = makeRpc(chainId, secondaryTip);
  const events: AlertEvent[] = [];
  const metrics = new Metrics();
  const pair: SourcePair = {
    primary,
    secondary,
    finalityDepth,
    ...(maxLagBlocks === undefined ? {} : { maxLagBlocks }),
  };
  const checks = new CanonicalSourceChecks(new Map([[chainId, pair]]), { send: (e) => { events.push(e); } }, metrics);
  return { primary, secondary, events, metrics, checks };
}

describe('CanonicalSourceChecks secondary-RPC lag decoupling (C3)', () => {
  it.each(['primary', 'secondary'] as const)('accepts 900 blocks of %s lag on configured Base Sepolia and refuses 901', async (behind) => {
    const base = findChain(84532)!;
    expect(base).toMatchObject({ blockTimeMs: 200, finalityDepth: 10_000 });
    const pairAtLag = (lag: bigint) => setupPair(
      base.chainId,
      behind === 'primary' ? 50_000n - lag : 50_000n,
      behind === 'secondary' ? 50_000n - lag : 50_000n,
      base.finalityDepth,
    );

    const ok = pairAtLag(900n);
    await ok.checks.ensureAgreement(base.chainId);
    expect(ok.primary.getBlock).toHaveBeenCalledWith(39_101n);
    expect(ok.secondary.getBlock).toHaveBeenCalledWith(39_101n);
    expect(ok.events).toEqual([]);

    const stalled = pairAtLag(901n);
    await expect(stalled.checks.ensureAgreement(base.chainId)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });
    expect(stalled.events).toEqual([]);
    expect(stalled.primary.getBlock).not.toHaveBeenCalled();
    expect(stalled.secondary.getBlock).not.toHaveBeenCalled();
  });

  it('keeps the 90-block boundary on a two-second chain with a synthetic 10,000-block depth', async () => {
    const opSepolia = 11155420;
    const ok = setupPair(opSepolia, 50_000n, 49_910n, 10_000);
    await ok.checks.ensureAgreement(opSepolia);
    expect(ok.primary.getBlock).toHaveBeenCalledWith(39_911n);
    expect(ok.events).toEqual([]);

    const stalled = setupPair(opSepolia, 50_000n, 49_909n, 10_000);
    await expect(stalled.checks.ensureAgreement(opSepolia)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });
    expect(stalled.events).toEqual([]);
    expect(stalled.primary.getBlock).not.toHaveBeenCalled();

    // Also catches symmetric lag when primary falls behind secondary.
    const primaryStalled = setupPair(opSepolia, 49_500n, 50_000n, 10_000);
    await expect(primaryStalled.checks.ensureAgreement(opSepolia)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });
    expect(primaryStalled.primary.getBlock).not.toHaveBeenCalled();
  });

  it('bounds lag on sub-second L2s (Arbitrum Sepolia, finalityDepth 14_400) and Ethereum Sepolia (finalityDepth 128)', async () => {
    const arbSepolia = 421614; // blockTimeMs = 250 -> 3 min = 720 blocks
    const arbOk = setupPair(arbSepolia, 100_000n, 99_280n, 14_400);
    await arbOk.checks.ensureAgreement(arbSepolia);
    const arbLag = setupPair(arbSepolia, 100_000n, 99_279n, 14_400);
    await expect(arbLag.checks.ensureAgreement(arbSepolia)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });
    expect(arbLag.primary.getBlock).not.toHaveBeenCalled();

    const ethSepolia = 11155111; // blockTimeMs = 12000 -> 3 min = 15 blocks
    const ethOk = setupPair(ethSepolia, 10_000n, 9_985n, 128);
    await ethOk.checks.ensureAgreement(ethSepolia);
    const ethLag = setupPair(ethSepolia, 10_000n, 9_984n, 128);
    await expect(ethLag.checks.ensureAgreement(ethSepolia)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });
    expect(ethLag.primary.getBlock).not.toHaveBeenCalled();
  });

  it('bounds lag on unknown chains using the safe fallback ceiling instead of multi-thousand-block finalityDepth', async () => {
    const unknownChain = 999999; // fallback ceiling = 120 blocks
    const ok = setupPair(unknownChain, 50_000n, 49_880n, 10_000);
    await ok.checks.ensureAgreement(unknownChain);
    const stalled = setupPair(unknownChain, 50_000n, 49_879n, 10_000);
    await expect(stalled.checks.ensureAgreement(unknownChain)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });
    expect(stalled.primary.getBlock).not.toHaveBeenCalled();
  });

  it('never weakens small-finality chains below their finalityDepth', async () => {
    const fuji = 43113; // At 1400 ms per block, the 12-block finality depth is tighter than three minutes.
    const ok = setupPair(fuji, 1_000n, 988n, 12);
    await ok.checks.ensureAgreement(fuji);
    const lag = setupPair(fuji, 1_000n, 987n, 12);
    await expect(lag.checks.ensureAgreement(fuji)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });
  });

  it('honors an explicit maxLagBlocks override while capping by finalityDepth and failing closed on invalid values', async () => {
    const baseSepolia = 84532;
    const tightOk = setupPair(baseSepolia, 50_000n, 49_975n, 10_000, 25);
    await tightOk.checks.ensureAgreement(baseSepolia);
    const tightLag = setupPair(baseSepolia, 50_000n, 49_974n, 10_000, 25);
    await expect(tightLag.checks.ensureAgreement(baseSepolia)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });

    // Explicit override larger than finalityDepth must never weaken finalityDepth.
    const cappedByFinality = setupPair(baseSepolia, 1_000n, 989n, 10, 50);
    await expect(cappedByFinality.checks.ensureAgreement(baseSepolia)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const bad = setupPair(baseSepolia, 1_000n, 1_000n, 10, invalid);
      await expect(bad.checks.ensureAgreement(baseSepolia)).rejects.toMatchObject({ code: 'rpc_unavailable', status: 503 });
      expect(bad.primary.blockNumber).not.toHaveBeenCalled();
    }
  });
});
