import { describe, expect, it } from 'vitest';
import { MAX_LOGS_PER_QUERY, NULLIFIED_TOPIC, readLogs } from '../chain.js';
import { CAPTURE, type CapturedReceipt } from '../fixtures.testutil.js';
import type { ChainReader } from '../port.js';
import { PROXY, SUBMITTER, TOKEN, capturedTransactions, lower, reason, receiptOf } from '../testkit.testutil.js';
import type { Hex } from '../util.js';
import { createChainReader } from './json-rpc-reader.js';

const hex = (n: number): Hex => `0x${n.toString(16)}`;
const WORD = `0x${'11'.repeat(32)}` as const;
const HASH = lower(CAPTURE.transfer.receipt.transactionHash);
const BLOCK = CAPTURE.transfer.receipt.blockNumber;

/** Receipt, log and transaction as a node sends them. */
function rawReceipt(r: CapturedReceipt, over: object = {}, logOver: object = {}): Record<string, unknown> {
  return {
    transactionHash: r.transactionHash, status: hex(r.status), to: r.to, from: r.from, blockNumber: hex(r.blockNumber), blockHash: r.blockHash, gasUsed: r.gasUsed,
    logs: r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data, logIndex: hex(l.logIndex), blockNumber: hex(r.blockNumber), transactionHash: r.transactionHash, removed: false, ...logOver })), ...over,
  };
}
const rawLogs = (over: object = {}): unknown[] => (rawReceipt(CAPTURE.transfer.receipt).logs as { topics: Hex[] }[]).filter((l) => l.topics[0] === NULLIFIED_TOPIC).map((l) => ({ ...l, ...over }));
const rawTx = (over: object = {}): object => ({ hash: HASH, from: CAPTURE.transfer.receipt.from, to: CAPTURE.transfer.receipt.to, input: CAPTURE.transfer.transaction.data, blockNumber: hex(BLOCK), value: '0x0', ...over });

/** A reader over one fixed answer, and what was asked. */
function over(answer: unknown): { readonly reader: ChainReader; readonly asked: [string, readonly unknown[]][] } {
  const asked: [string, readonly unknown[]][] = [];
  return { asked, reader: createChainReader({ request: (method, params) => {
    asked.push([method, params]);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  } }) };
}
const range = { address: PROXY, fromBlock: BigInt(BLOCK), toBlock: BigInt(BLOCK), topic0: NULLIFIED_TOPIC };

describe('chain reader over JSON-RPC', () => {
  it('sends the read methods with their parameters and parses the answers', async () => {
    const cases: readonly [unknown, (r: ChainReader) => Promise<unknown>, string, readonly unknown[], unknown][] = [
      ['0x7a69', (r) => r.getChainId(), 'eth_chainId', [], 31337],
      ['0x0', (r) => r.getBlockNumber(), 'eth_blockNumber', [], 0n],
      ['0xABcd', (r) => r.getCode(PROXY), 'eth_getCode', [PROXY, 'latest'], '0xabcd'],
      ['0x', (r) => r.getCode(PROXY), 'eth_getCode', [PROXY, 'latest'], '0x'],
      [WORD, (r) => r.getStorageAt(PROXY, WORD), 'eth_getStorageAt', [PROXY, WORD, 'latest'], WORD],
      ['0x01', (r) => r.call({ to: PROXY, data: '0x12' }), 'eth_call', [{ to: PROXY, data: '0x12' }, 'latest'], '0x01'],
      ['0x', (r) => r.call({ to: PROXY, data: '0x12', from: SUBMITTER }), 'eth_call', [{ to: PROXY, data: '0x12', from: SUBMITTER }, 'latest'], '0x'],
      ['0x5208', (r) => r.estimateGas({ to: PROXY, data: '0x12', from: SUBMITTER }), 'eth_estimateGas', [{ to: PROXY, data: '0x12', from: SUBMITTER }], 21_000n],
      [null, (r) => r.getTransaction(HASH), 'eth_getTransactionByHash', [HASH], null],
      [null, (r) => r.getTransactionReceipt(HASH), 'eth_getTransactionReceipt', [HASH], null],
    ];
    for (const [answer, read, method, params, want] of cases) {
      const { reader, asked } = over(answer);
      expect(await read(reader)).toEqual(want);
      expect(asked).toEqual([[method, params]]);
    }
  });
  it('reads the captured receipts, transactions and logs like the test chain does', async () => {
    for (const s of [CAPTURE.shield, CAPTURE.transfer, CAPTURE.unshield]) {
      const hash = lower(s.receipt.transactionHash);
      expect(await over(rawReceipt(s.receipt)).reader.getTransactionReceipt(hash)).toEqual(receiptOf(s));
    }
    expect(await over(rawReceipt(CAPTURE.transfer.receipt, { status: '0x0', logs: [] })).reader.getTransactionReceipt(HASH)).toMatchObject({ status: 'reverted', logs: [] });
    expect(await over(rawTx()).reader.getTransaction(HASH)).toEqual(new Map(capturedTransactions()).get(HASH));
    expect(await over(rawTx({ to: null, blockNumber: null })).reader.getTransaction(HASH)).toMatchObject({ to: null });
    const { reader, asked } = over(rawLogs());
    expect(await reader.getLogs(range)).toMatchObject([{ address: PROXY, blockNumber: BigInt(BLOCK), transactionHash: HASH }]);
    expect(asked).toEqual([['eth_getLogs', [{ address: PROXY, fromBlock: hex(BLOCK), toBlock: hex(BLOCK), topics: [NULLIFIED_TOPIC] }]]]);
    const all = over([]);
    expect(await all.reader.getLogs({ address: PROXY, fromBlock: 0n, toBlock: 255n })).toEqual([]);
    expect(all.asked[0]?.[1]).toEqual([{ address: PROXY, fromBlock: '0x0', toBlock: '0xff' }]);
  });
  it('an error of the transport is RPC_UNAVAILABLE and its text does not get out', async () => {
    const { reader } = over(new Error('fetch https://node.example/secret-key failed'));
    const e: unknown = await reader.getChainId().catch((x: unknown) => x);
    expect(e).toMatchObject({ reason: 'RPC_UNAVAILABLE' });
    expect((e as Error).message).not.toContain('secret');
    expect((e as Error).cause).toBeUndefined();
  });
});

describe('RT-N01: malformed answers are refused', () => {
  it('the honest answers these cases change hold one log', () => {
    expect(rawLogs().length).toBe(1);
  });
  const quantities: readonly [string, unknown][] = [
    ['empty', '0x'], ['0x00', '0x00'], ['leading zero', '0x01'], ['0X', '0X1'], ['no prefix', '1'], ['no hex', '0x1g'], ['space', ' 0x1'], ['line break', '0x1\n'], ['sign', '-0x1'], ['upper case', '0xA'],
    ['number', 1], ['bigint', 1n], ['null', null], ['undefined', undefined], ['object', {}], ['list', ['0x1']], ['33 bytes', `0x1${'0'.repeat(64)}`],
  ];
  it.each(quantities)('RT-N01: bad quantity: %s', async (_name, q) => {
    const { reader } = over(q);
    expect(await reason(reader.getChainId())).toBe('RPC_UNAVAILABLE');
    expect(await reason(reader.getBlockNumber())).toBe('RPC_UNAVAILABLE');
    expect(await reason(reader.estimateGas({ to: PROXY, data: '0x', from: SUBMITTER }))).toBe('RPC_UNAVAILABLE');
    expect(await reason(over(rawReceipt(CAPTURE.transfer.receipt, { blockNumber: q })).reader.getTransactionReceipt(HASH))).toBe('RECEIPT_INVALID');
    expect(await reason(over(rawLogs({ blockNumber: q })).reader.getLogs(range))).toBe('RECEIPT_INVALID');
  });
  it('RT-N01: a chain id or a block above the safe integers', async () => {
    const { reader } = over('0x20000000000000');
    expect(await reason(reader.getChainId())).toBe('RPC_UNAVAILABLE');
    expect(await reason(reader.getBlockNumber())).toBe('RPC_UNAVAILABLE');
  });
  it('RT-N01: bad bytes and lengths', async () => {
    for (const v of ['0x1', '12', '0xzz', null, 5, {}, '']) {
      const { reader } = over(v);
      expect(await reason(reader.getCode(PROXY))).toBe('RPC_UNAVAILABLE');
      expect(await reason(reader.call({ to: PROXY, data: '0x' }))).toBe('RPC_UNAVAILABLE');
      expect(await reason(reader.getStorageAt(PROXY, WORD))).toBe('RPC_UNAVAILABLE');
    }
    for (const v of ['0x', '0x00', `${WORD}00`]) expect(await reason(over(v).reader.getStorageAt(PROXY, WORD))).toBe('RPC_UNAVAILABLE');
  });
  it('RT-N01: wrong hash echo', async () => {
    expect(await reason(over(rawReceipt(CAPTURE.shield.receipt)).reader.getTransactionReceipt(HASH))).toBe('RECEIPT_INVALID');
    expect(await reason(over(rawReceipt(CAPTURE.transfer.receipt, {}, { transactionHash: WORD })).reader.getTransactionReceipt(HASH))).toBe('RECEIPT_INVALID');
    expect(await reason(over(rawReceipt(CAPTURE.transfer.receipt, {}, { blockNumber: hex(BLOCK + 1) })).reader.getTransactionReceipt(HASH))).toBe('RECEIPT_INVALID');
    expect(await reason(over(rawTx({ hash: WORD })).reader.getTransaction(HASH))).toBe('RECEIPT_INVALID');
    expect(await reason(over(rawTx({ hash: undefined })).reader.getTransaction(HASH))).toBe('RECEIPT_INVALID');
  });
  it('RT-N01: a removed log', async () => {
    for (const removed of [true, 'false', 0, null]) {
      expect(await reason(over(rawLogs({ removed })).reader.getLogs(range))).toBe('RECEIPT_INVALID');
      expect(await reason(over(rawReceipt(CAPTURE.transfer.receipt, {}, { removed })).reader.getTransactionReceipt(HASH))).toBe('RECEIPT_INVALID');
    }
  });
  it('RT-N01: logs of another contract, topic or range', async () => {
    const topics = [WORD];
    for (const o of [{ address: TOKEN }, { topics }, { topics: [] }, { blockNumber: hex(BLOCK - 1) }, { blockNumber: hex(BLOCK + 1) }, { blockNumber: null }, { data: '0x1' }, { transactionHash: null }]) {
      expect(await reason(over(rawLogs(o)).reader.getLogs(range))).toBe('RECEIPT_INVALID');
    }
    for (const v of [null, {}, 'x', [null], [1]]) expect(await reason(over(v).reader.getLogs(range))).toBe('RECEIPT_INVALID');
  });
  it('RT-N01: receipts and transactions of another shape', async () => {
    for (const o of [{ status: '0x2' }, { status: 1 }, { status: undefined }, { status: '0x01' }, { logs: null }, { logs: [null] }, { to: undefined }, { to: '0x12' }]) {
      expect(await reason(over(rawReceipt(CAPTURE.transfer.receipt, o)).reader.getTransactionReceipt(HASH))).toBe('RECEIPT_INVALID');
    }
    for (const v of [undefined, 'x', 1, []]) {
      expect(await reason(over(v).reader.getTransactionReceipt(HASH))).toBe('RECEIPT_INVALID');
      expect(await reason(over(v).reader.getTransaction(HASH))).toBe('RECEIPT_INVALID');
    }
    for (const o of [{ input: '0x1' }, { input: undefined }, { from: null }, { to: undefined }]) expect(await reason(over(rawTx(o)).reader.getTransaction(HASH))).toBe('RECEIPT_INVALID');
  });
  it('RT-N01: oversize answers', async () => {
    const large = `0x${'00'.repeat((1 << 17) + 1)}`;
    expect(await reason(over(large).reader.getCode(PROXY))).toBe('RPC_UNAVAILABLE');
    expect(await reason(over(large).reader.call({ to: PROXY, data: '0x' }))).toBe('RPC_UNAVAILABLE');
    expect(await reason(over(rawTx({ input: large })).reader.getTransaction(HASH))).toBe('RECEIPT_INVALID');
    const many = Array.from({ length: MAX_LOGS_PER_QUERY + 1 }, () => rawLogs()[0]);
    expect(await reason(over(many).reader.getLogs(range))).toBe('RECEIPT_INVALID');
    expect((await over(many.slice(1)).reader.getLogs(range)).length).toBe(MAX_LOGS_PER_QUERY);
  });
  it('RT-N01: a refused log answer leaves the log search incomplete', async () => {
    const reader = createChainReader({ request: (_m, params) => {
      const { fromBlock, toBlock } = (params as [{ fromBlock: Hex; toBlock: Hex }])[0];
      const [a, b] = [Number(fromBlock), Number(toBlock)];
      return Promise.resolve(a <= BLOCK && BLOCK <= b ? rawLogs({ removed: true }) : []);
    } });
    expect(await readLogs(reader, PROXY, 0n, BigInt(BLOCK + 20), NULLIFIED_TOPIC)).toEqual({ logs: [], complete: false });
  });
});
