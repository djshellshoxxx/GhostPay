import { ghostPaySweepRelayerAbi, type Address, type Hex } from '@ghostpay/chain-adapters';
import { encodeFunctionData, encodeFunctionResult } from 'viem/utils';
import { describe, expect, it } from 'vitest';
import { FAKE_SWEEP_RELAYER } from '../test/fakeManifest';
import { mockRpc } from '../test/mockRpc';
import { reconcileRelayedOrder, reconcileSweepLock, RELAYED_EXPIRY_MARGIN_SECONDS, type RelayedOrderRef, type SweepLock } from './sweep';

const OWNER = '0x5555555555555555555555555555555555555555' as Address;
const HASH_A: Hex = `0x${'aa'.repeat(32)}`;
const HASH_B: Hex = `0x${'bb'.repeat(32)}`;
const BLOCK = { number: '0x10', hash: `0x${'f1'.repeat(32)}` };
const NOW = 1_800_000_000;

const receipt = (transactionHash: Hex, status: '0x0' | '0x1') =>
  ({ transactionHash, status, blockNumber: BLOCK.number, blockHash: BLOCK.hash });

describe('HD-3: reconcileSweepLock re-checks previously included locks against reorgs', () => {
  const includedDirect: SweepLock = { chainId: 84532, owner: OWNER, nonce: 0, expectedHash: HASH_A, status: 'included' };

  const legacy: SweepLock = { chainId: 84532, owner: OWNER, expectedHash: HASH_A, status: 'included' };
  it.each(['missing', 'reverted'] as const)('re-locks a hash-only legacy order when its previously successful receipt is %s', async (outcome) => {
    const methods: string[] = [];
    const rpc = mockRpc(84532, (method) => {
      methods.push(method);
      if (method === 'eth_getTransactionReceipt') return outcome === 'missing' ? null : receipt(HASH_A, '0x0');
      if (method === 'eth_getBlockByNumber') return BLOCK;
      throw new Error(`unexpected ${method}`);
    });
    const next = await reconcileSweepLock(rpc, legacy);
    expect(next).toEqual({ ...legacy, status: 'unknown-after-handoff' });
    expect(methods).toEqual(outcome === 'missing' ? ['eth_getTransactionReceipt'] : ['eth_getTransactionReceipt', 'eth_getBlockByNumber']);
    const restored = mockRpc(84532, (method) => method === 'eth_getTransactionReceipt' ? receipt(HASH_A, '0x1') : BLOCK);
    expect(await reconcileSweepLock(restored, next)).toEqual(legacy);
  });

  it('reports an unverifiable hash-only legacy receipt as uncertain', async () => {
    const rpc = mockRpc(84532, () => receipt(HASH_B, '0x1'));
    await expect(reconcileSweepLock(rpc, legacy)).rejects.toThrow(/outcome is still unknown/);
  });

  it('keeps an included direct lock unchanged when its receipt still matches the canonical block', async () => {
    const rpc = mockRpc(84532, (method) => {
      if (method === 'eth_getTransactionReceipt') return receipt(HASH_A, '0x1');
      if (method === 'eth_getBlockByNumber') return BLOCK;
      throw new Error(`unexpected ${method}`);
    });
    expect(await reconcileSweepLock(rpc, includedDirect)).toBe(includedDirect);
  });

  it('downgrades an included direct lock to unknown-after-handoff when the receipt and transaction are absent after a reorg', async () => {
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_getTransactionReceipt') return null;
      if (method === 'eth_getTransactionCount') {
        expect(params).toEqual([OWNER, 'finalized']);
        return '0x0';
      }
      if (method === 'eth_getTransactionByHash') {
        expect(params).toEqual([HASH_A]);
        return null;
      }
      throw new Error(`unexpected ${method}`);
    });
    expect(await reconcileSweepLock(rpc, includedDirect)).toEqual({ ...includedDirect, status: 'unknown-after-handoff' });
  });

  it('downgrades an included direct lock to submitted when unmined but still known to the RPC', async () => {
    const rpc = mockRpc(84532, (method) => {
      if (method === 'eth_getTransactionReceipt') return null;
      if (method === 'eth_getTransactionCount') return '0x0';
      if (method === 'eth_getTransactionByHash') return { hash: HASH_A };
      throw new Error(`unexpected ${method}`);
    });
    expect(await reconcileSweepLock(rpc, includedDirect)).toEqual({ ...includedDirect, status: 'submitted' });
  });

  it('conservatively downgrades an included direct lock to submitted when transaction lookup fails after a missing receipt', async () => {
    const rpc = mockRpc(84532, (method) => {
      if (method === 'eth_getTransactionReceipt') return null;
      if (method === 'eth_getTransactionCount') return '0x0';
      if (method === 'eth_getTransactionByHash') throw new Error('rpc unavailable');
      throw new Error(`unexpected ${method}`);
    });
    expect(await reconcileSweepLock(rpc, includedDirect)).toEqual({ ...includedDirect, status: 'submitted' });
  });

  it('resolves an included direct lock as replaced when absent and its nonce is finalized by another transaction', async () => {
    const rpc = mockRpc(84532, (method) => {
      if (method === 'eth_getTransactionReceipt') return null;
      if (method === 'eth_getTransactionCount') return '0x1';
      throw new Error(`unexpected ${method}`);
    });
    expect(await reconcileSweepLock(rpc, includedDirect)).toEqual({ ...includedDirect, status: 'replaced' });
  });

  it('updates an included direct lock to reverted when the reorged branch includes it as reverted', async () => {
    const rpc = mockRpc(84532, (method) => {
      if (method === 'eth_getTransactionReceipt') return receipt(HASH_A, '0x0');
      if (method === 'eth_getBlockByNumber') return BLOCK;
      throw new Error(`unexpected ${method}`);
    });
    expect(await reconcileSweepLock(rpc, includedDirect)).toEqual({ ...includedDirect, status: 'reverted' });
  });

  it('keeps an included direct lock intact and throws when receipt verification fails', async () => {
    const rpc = mockRpc(84532, (method) => {
      if (method === 'eth_getTransactionReceipt') throw new Error('receipt timeout');
      if (method === 'eth_getTransactionCount') return '0x0';
      throw new Error(`unexpected ${method}`);
    });
    await expect(reconcileSweepLock(rpc, includedDirect)).rejects.toThrow(/outcome is still unknown/);
  });

  it('settles on another recorded same-nonce hash when a reorg mined that sibling instead', async () => {
    const lock: SweepLock = { ...includedDirect, otherHashes: [HASH_B] };
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_getTransactionReceipt') return params[0] === HASH_B ? receipt(HASH_B, '0x1') : null;
      if (method === 'eth_getBlockByNumber') return BLOCK;
      throw new Error(`unexpected ${method}`);
    });
    expect(await reconcileSweepLock(rpc, lock)).toEqual({ ...includedDirect, expectedHash: HASH_B, otherHashes: [HASH_A], status: 'included' });
  });

  it('re-checks previously included relayed orders and downgrades them when unused before finalized expiry', async () => {
    const order: RelayedOrderRef = { relayer: FAKE_SWEEP_RELAYER, nonce: 7n, deadline: NOW + 1200 };
    const lock: SweepLock = { chainId: 84532, owner: OWNER, order, status: 'included' };
    const nonceCall = encodeFunctionData({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', args: [OWNER, 7n] });
    const makeRpc = (opts: { usedLatest: boolean; finalTs: number; usedFinal?: boolean }) =>
      mockRpc(84532, (method, params) => {
        if (method === 'eth_getBlockByNumber') {
          return { hash: BLOCK.hash, number: BLOCK.number, timestamp: `0x${opts.finalTs.toString(16)}` };
        }
        if (method === 'eth_call') {
          const [call, tag] = params as [{ to: string; data: string }, unknown];
          if (call.to !== order.relayer || call.data !== nonceCall) throw new Error('unexpected eth_call');
          const used = tag === 'latest' ? opts.usedLatest : opts.usedFinal === true;
          return encodeFunctionResult({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', result: used });
        }
        throw new Error(`unexpected ${method}`);
      });

    expect(await reconcileRelayedOrder(makeRpc({ usedLatest: true, finalTs: NOW }), lock)).toBe(lock);
    expect(await reconcileRelayedOrder(makeRpc({ usedLatest: false, finalTs: NOW }), lock)).toEqual({ ...lock, status: 'unknown-after-handoff' });
    expect(await reconcileRelayedOrder(
      makeRpc({ usedLatest: false, finalTs: order.deadline + RELAYED_EXPIRY_MARGIN_SECONDS + 1, usedFinal: false }),
      lock,
    )).toEqual({ ...lock, status: 'expired' });
  });
});
