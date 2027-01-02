import { describe, expect, it } from 'vitest';
import { mockRpc } from '../../test/mockRpc';
import { rpcChainReader } from './chain';

const A = '0x1111111111111111111111111111111111111111';
const H = `0x${'22'.repeat(32)}` as const;
const word = `0x${'0'.repeat(24)}${'33'.repeat(20)}`;

function reader(answers: Record<string, unknown>) {
  const rpc = mockRpc(11155111, (method) => {
    if (!(method in answers)) throw new Error(`unexpected ${method}`);
    return answers[method];
  });
  return { rpc, chain: rpcChainReader(rpc) };
}

describe('pool chain reader over the app RPC client', () => {
  it('reads code, storage, calls, logs and the head through the Settings RPC', async () => {
    const { rpc, chain } = reader({
      eth_getCode: '0x60', eth_getStorageAt: word, eth_call: '0x01', eth_blockNumber: '0x10',
      eth_getLogs: [{ address: A, topics: [H], data: '0x', logIndex: '0x2', blockNumber: '0x5', transactionHash: H }],
    });
    await expect(chain.getCode(11155111, A)).resolves.toBe('0x60');
    await expect(chain.getStorageAt(11155111, A, H)).resolves.toBe(word);
    await expect(chain.call(11155111, A, '0x01')).resolves.toBe('0x01');
    await expect(chain.callFrom(11155111, A, A, '0x')).resolves.toBe('0x01');
    await expect(chain.getBlockNumber(11155111)).resolves.toBe(16n);
    await expect(chain.getLogs(11155111, { address: A, fromBlock: 1n, toBlock: 2n })).resolves.toMatchObject([{ logIndex: 2, blockNumber: 5n }]);
    expect(rpc.calls.find((c) => c.method === 'eth_call' && (c.params[0] as { from?: string }).from === A)).toBeDefined();
  });

  it('returns the logs of a successful receipt, none for a reverted one, and names a pruned receipt', async () => {
    const log = { address: A, topics: [H], data: '0x', logIndex: '0x0', blockNumber: '0x7', transactionHash: H };
    await expect(reader({ eth_getTransactionReceipt: { status: '0x1', logs: [log] } }).chain.getTransactionLogs(11155111, H))
      .resolves.toMatchObject([{ blockNumber: 7n }]);
    await expect(reader({ eth_getTransactionReceipt: { status: '0x0', logs: [log] } }).chain.getTransactionLogs(11155111, H)).resolves.toEqual([]);
    await expect(reader({ eth_getTransactionReceipt: null }).chain.getTransactionLogs(11155111, H)).rejects.toThrow(/keeps history/);
  });

  it('answers only for its own chain', async () => {
    const { chain } = reader({ eth_getCode: '0x' });
    await expect(chain.getCode(84532, A)).rejects.toThrow();
  });

  it('rejects malformed block numbers, receipt statuses, and coerced log quantities', async () => {
    for (const badQty of ['', 'false', '-5', '0x', '123', null, true]) {
      await expect(reader({ eth_blockNumber: badQty }).chain.getBlockNumber(11155111)).rejects.toThrow();
    }
    const log = { address: A, topics: [H], data: '0x', logIndex: '0x0', blockNumber: '0x7', transactionHash: H };
    for (const badReceipt of [
      { status: '0x2', logs: [log] },
      { status: undefined, logs: [log] },
      { status: '0x1', logs: 'bad' },
      { status: '0x1', logs: [{ ...log, logIndex: '' }] },
      { status: '0x1', logs: [{ ...log, blockNumber: '-5' }] },
      { status: '0x1', logs: [null] },
    ]) {
      await expect(reader({ eth_getTransactionReceipt: badReceipt }).chain.getTransactionLogs(11155111, H)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });
    }
  });
});
