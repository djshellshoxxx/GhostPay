import { MAX_LOGS_PER_QUERY, rpc as guarded } from '../chain.js';
import { rgFail } from '../errors.js';
import { checkLogs, checkReceipt, checkTransaction, type ChainReader } from '../port.js';
import { isObj, type Hex } from '../util.js';

/** Longest byte string taken from a node: 128 KiB, the limit of the port checks. */
const MAX_HEX_CHARS = 2 + 2 * (1 << 17);
type Refuse = (what: string) => never;
const badAnswer: Refuse = (what) => rgFail('RPC_UNAVAILABLE', `chain returned a malformed ${what}`);
const badEvidence: Refuse = (what) => rgFail('RECEIPT_INVALID', `${what} malformed`);

/** JSON-RPC quantity: lowercase hex without leading zeros, at most 32 bytes. */
const quantity = (v: unknown, what: string, refuse: Refuse): bigint => (typeof v === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(v) ? BigInt(v) : refuse(what));
/** A quantity that fits a JavaScript number. */
const small = (v: unknown, what: string, refuse: Refuse): bigint => {
  const n = quantity(v, what, refuse);
  return n <= BigInt(Number.MAX_SAFE_INTEGER) ? n : refuse(what);
};
const bytes = (v: unknown, what: string): Hex =>
  (typeof v === 'string' && v.length <= MAX_HEX_CHARS && /^0x(?:[0-9a-fA-F]{2})*$/.test(v) ? (v.toLowerCase() as Hex) : badAnswer(what));
const toQuantity = (n: bigint): Hex => `0x${n.toString(16)}`;

/** One raw log with its block parsed. A log that a reorganisation took back is refused. */
function rawLog(v: unknown): Record<string, unknown> {
  if (!isObj(v)) return badEvidence('log');
  const { removed, blockNumber, ...rest } = v;
  if (removed !== undefined && removed !== false) return badEvidence('log');
  return { ...rest, blockNumber: small(blockNumber, 'log block', badEvidence) };
}
const rawLogs = (v: unknown, max: number): ReturnType<typeof checkLogs> => {
  if (!Array.isArray(v) || v.length > max) return badEvidence('logs');
  return checkLogs(v.map(rawLog), max);
};

/**
 * {@link ChainReader} over JSON-RPC. `RpcClient` of `@ghostpay/chain-adapters` fits `rpc`. The node is not trusted to
 * send well-formed answers: every answer is checked for syntax, size, and that it belongs to the question. Whether the
 * node tells the truth is not checked here.
 *
 * Errors: RPC_UNAVAILABLE, and RECEIPT_INVALID for receipts, transactions and logs. The text of a transport error is
 * dropped, because it can hold the node address.
 */
export function createChainReader(rpc: { request(method: string, params: readonly unknown[]): Promise<unknown> }): ChainReader {
  const ask = (method: string, params: readonly unknown[]): Promise<unknown> => guarded(() => rpc.request(method, params));
  return Object.freeze<ChainReader>({
    getChainId: async () => Number(small(await ask('eth_chainId', []), 'chain id', badAnswer)),
    getBlockNumber: async () => small(await ask('eth_blockNumber', []), 'block number', badAnswer),
    getCode: async (address) => bytes(await ask('eth_getCode', [address, 'latest']), 'code'),
    getStorageAt: async (address, slot) => {
      const word = bytes(await ask('eth_getStorageAt', [address, slot, 'latest']), 'storage word');
      return word.length === 66 ? word : badAnswer('storage word');
    },
    call: async ({ to, data, from }) => bytes(await ask('eth_call', [{ to, data, ...(from === undefined ? {} : { from }) }, 'latest']), 'call result'),
    estimateGas: async ({ to, data, from }) => quantity(await ask('eth_estimateGas', [{ to, data, from }]), 'gas estimate', badAnswer),
    getTransaction: async (hash) => {
      const tx = checkTransaction(await ask('eth_getTransactionByHash', [hash]));
      return tx === null || tx.hash === hash.toLowerCase() ? tx : badEvidence('transaction hash');
    },
    getTransactionReceipt: async (hash) => {
      const raw = await ask('eth_getTransactionReceipt', [hash]);
      if (raw === null) return null;
      if (!isObj(raw)) return badEvidence('receipt');
      const { status, blockNumber: block, logs: list, transactionHash, to } = raw;
      const blockNumber = small(block, 'receipt block', badEvidence);
      const logs = rawLogs(list, MAX_LOGS_PER_QUERY);
      const r = checkReceipt({ transactionHash, to, blockNumber, logs, status: status === '0x1' ? 'success' : status === '0x0' ? 'reverted' : badEvidence('receipt status') });
      const own = hash.toLowerCase();
      if (r?.transactionHash !== own || logs.some((l) => l.transactionHash !== own || l.blockNumber !== blockNumber)) return badEvidence('receipt hash');
      return r;
    },
    getLogs: async ({ address, fromBlock, toBlock, topic0 }) => {
      const logs = rawLogs(
        await ask('eth_getLogs', [{ address, fromBlock: toQuantity(fromBlock), toBlock: toQuantity(toBlock), ...(topic0 === undefined ? {} : { topics: [topic0] }) }]), MAX_LOGS_PER_QUERY,
      );
      const outside = logs.some((l) => l.address !== address.toLowerCase() || l.blockNumber < fromBlock || l.blockNumber > toBlock || (topic0 !== undefined && l.topics[0] !== topic0.toLowerCase()));
      return outside ? badEvidence('log range') : logs;
    },
  });
}
