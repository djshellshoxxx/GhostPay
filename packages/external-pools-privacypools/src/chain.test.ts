import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { EIP1967_IMPLEMENTATION_SLOT, createViemPpChainReader, type PpViemLike } from './chain.js';
import { IMPL_SLOT } from './fakes.testutil.js';

const A: Address = '0x1111111111111111111111111111111111111111';
const B: Address = '0x2222222222222222222222222222222222222222';
const HASH: Hex = `0x${'ab'.repeat(32)}`;
const WORD: Hex = `0x${'00'.repeat(31)}01`;
const LOG = { address: A, topics: [HASH], data: '0x' as Hex, logIndex: 0, blockNumber: 5n, transactionHash: HASH };

type Receipt = Awaited<ReturnType<PpViemLike['getTransactionReceipt']>>;
function reader(over: { word?: Hex | undefined; receipt?: Receipt; seen?: unknown[] } = {}): ReturnType<typeof createViemPpChainReader> {
  const seen = over.seen ?? [];
  return createViemPpChainReader(() => ({
    getCode: () => Promise.resolve('0x60'),
    getBlockNumber: () => Promise.resolve(7n),
    request: () => Promise.resolve([]),
    call: (args) => {
      seen.push(args);
      return Promise.resolve(args.account === undefined ? { data: '0x01' } : {});
    },
    getStorageAt: (args) => {
      seen.push(args);
      return Promise.resolve('word' in over ? over.word : WORD);
    },
    getTransactionReceipt: () => Promise.resolve(over.receipt ?? { status: 'success', logs: [LOG] }),
  }));
}

describe('createViemPpChainReader', () => {
  it('pins the EIP-1967 slot', () => {
    expect(EIP1967_IMPLEMENTATION_SLOT).toBe(IMPL_SLOT);
  });

  it('keeps the base reads and adds storage, a sender-specific call and receipt logs', async () => {
    const seen: unknown[] = [];
    const r = reader({ seen });
    expect(await r.getBlockNumber(31337)).toBe(7n);
    expect(await r.getStorageAt(31337, A, EIP1967_IMPLEMENTATION_SLOT)).toBe(WORD);
    expect(await r.callFrom(31337, B, A, '0x1234')).toBe('0x');
    expect(seen).toContainEqual({ account: B, to: A, data: '0x1234' });
    expect(await r.getTransactionLogs(31337, HASH)).toEqual([LOG]);
  });

  it('says what is needed when the RPC has pruned the receipt', async () => {
    const gone = createViemPpChainReader(() => ({
      getCode: () => Promise.resolve('0x60'),
      getBlockNumber: () => Promise.resolve(7n),
      request: () => Promise.resolve([]),
      call: () => Promise.resolve({}),
      getStorageAt: () => Promise.resolve(WORD),
      getTransactionReceipt: () => Promise.reject(new Error('Transaction receipt with hash could not be found')),
    }));
    await expect(gone.getTransactionLogs(31337, HASH)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE', message: expect.stringMatching(/keeps history/) as string });
  });

  it('returns no logs for a reverted transaction', async () => {
    expect(await reader({ receipt: { status: 'reverted', logs: [LOG] } }).getTransactionLogs(31337, HASH)).toEqual([]);
  });

  it.each<[string, object]>([
    ['another transaction', { ...LOG, transactionHash: WORD }],
    ['a bad address', { ...LOG, address: '0x12' }],
    ['bad data', { ...LOG, data: '0x1' }],
    ['a bad topic', { ...LOG, topics: ['0x12'] }],
    ['a negative index', { ...LOG, logIndex: -1 }],
    ['a negative block number', { ...LOG, blockNumber: -1n }],
    ['no block number', { ...LOG, blockNumber: undefined }],
    ['sparse topics', { ...LOG, topics: (() => { const a: string[] = []; a.length = 1; return a; })() }],
  ])('rejects a receipt log with %s', async (_n, log) => {
    // malformed on purpose: what a broken or hostile RPC could return
    await expect(reader({ receipt: { status: 'success', logs: [log] } as unknown as Receipt }).getTransactionLogs(31337, HASH)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });
  });

  it('rejects malformed receipt status and non-array logs', async () => {
    for (const badReceipt of [{ status: 'pending', logs: [] }, { status: undefined, logs: [] }, { status: 'success', logs: null }]) {
      await expect(reader({ receipt: badReceipt as unknown as Receipt }).getTransactionLogs(31337, HASH)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });
    }
  });

  it('rejects bad input, a bad storage word and a disallowed chain', async () => {
    await expect(reader({ word: undefined }).getStorageAt(31337, A, IMPL_SLOT)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });
    await expect(reader().getStorageAt(31337, '0x12', IMPL_SLOT)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(reader().callFrom(31337, B, A, '0x1')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(reader().getTransactionLogs(31337, '0x12')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(reader().getStorageAt(1, A, IMPL_SLOT)).rejects.toMatchObject({ code: 'CHAIN_NOT_ALLOWED' });
  });
});
