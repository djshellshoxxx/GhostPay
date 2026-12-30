import type { FakeChain } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';
import type { JsonRpc } from '../contract';

const hex = (n: bigint | number): string => `0x${n.toString(16)}`;
type Tx = { readonly to: `0x${string}`; readonly data: `0x${string}`; readonly from?: `0x${string}` };

/** The JSON-RPC server of the local chain, on top of the chain fake. */
export function rpcOf(chain: FakeChain): JsonRpc {
  const block = (n: bigint): string => `0x${(0xb10c0000n + n).toString(16).padStart(64, '0')}`;
  const log = (r: { readonly transactionHash: string; readonly blockNumber: bigint }) => (l: object): object => ({ ...l, transactionHash: r.transactionHash, blockNumber: hex(r.blockNumber), removed: false });
  const answer = async (method: string, p: readonly unknown[]): Promise<unknown> => {
    const address = p[0] as `0x${string}`;
    switch (method) {
      case 'eth_chainId': return hex(await chain.getChainId());
      case 'eth_blockNumber': return hex(await chain.getBlockNumber());
      case 'eth_getCode': return chain.getCode(address);
      case 'eth_getStorageAt': return chain.getStorageAt(address, p[1] as `0x${string}`);
      case 'eth_call': return chain.call(p[0] as Tx);
      case 'eth_estimateGas': return hex(await chain.estimateGas(p[0] as Required<Tx>));
      case 'eth_getTransactionByHash': return chain.getTransaction(address);
      case 'eth_getBlockByNumber': return { number: p[0], hash: block(BigInt(p[0] as string)) };
      case 'eth_getTransactionReceipt': {
        const r = await chain.getTransactionReceipt(address);
        const from = (await chain.getTransaction(address))?.from;
        return r === null ? null : { ...r, status: r.status === 'success' ? '0x1' : '0x0', blockNumber: hex(r.blockNumber), blockHash: block(r.blockNumber), logs: r.logs.map(log(r)), ...(from === undefined ? {} : { from }) };
      }
      case 'eth_getLogs': {
        const q = p[0] as { readonly address: `0x${string}`; readonly fromBlock: string; readonly toBlock: string; readonly topics?: readonly `0x${string}`[] };
        const logs = await chain.getLogs({ address: q.address, fromBlock: BigInt(q.fromBlock), toBlock: BigInt(q.toBlock), ...(q.topics?.[0] === undefined ? {} : { topic0: q.topics[0] }) });
        return logs.map((l) => log(l)(l));
      }
      default: throw new Error(`unexpected ${method}`);
    }
  };
  return { request: (method, params) => answer(method, params) };
}
