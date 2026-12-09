import { isAddress, type Address, type Hex } from 'viem';
import { fail } from './errors.js';
import { assertChainAllowed } from './guard.js';
import type { ChainReader, LogLike } from './types.js';

const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
const HEX_QTY = /^0x[0-9a-fA-F]+$/;

function checkHexQty(v: unknown, what: string): bigint {
  if (typeof v !== 'string' || !HEX_QTY.test(v)) fail('STATE_UNAVAILABLE', `invalid ${what} from RPC`);
  return BigInt(v);
}

/** The subset of a viem `PublicClient` used by {@link createViemChainReader}. */
export interface ViemLike {
  getCode(args: { address: Address }): Promise<Hex | undefined>;
  call(args: { to: Address; data: Hex }): Promise<{ data?: Hex | undefined }>;
  getBlockNumber(): Promise<bigint>;
  request(args: { method: 'eth_getLogs'; params: [{ address: Address; topics?: (Hex | null)[]; fromBlock: Hex; toBlock: Hex }] }): Promise<
    readonly { address: Address; topics: readonly Hex[]; data: Hex; logIndex: Hex; blockNumber: Hex; transactionHash: Hex }[]
  >;
}

/**
 * Wraps per-chain viem public clients as a {@link ChainReader}. Read-only; every call checks the chain allowlist
 * first (EP-GEN-1).
 *
 * @param clientFor Returns the client for a chain id (the caller decides the RPC URL; none is baked in here).
 */
export function createViemChainReader(clientFor: (chainId: number) => ViemLike): ChainReader {
  const c = (chainId: number): ViemLike => {
    assertChainAllowed(chainId);
    return clientFor(chainId);
  };
  return {
    async getCode(chainId, address) {
      const client = c(chainId);
      if (typeof address !== 'string' || !isAddress(address, { strict: false })) fail('INVALID_INPUT', 'invalid address');
      const code = await client.getCode({ address });
      if (code === undefined) return '0x';
      if (typeof code !== 'string' || !HEX_DATA.test(code)) fail('STATE_UNAVAILABLE', 'invalid bytecode from RPC');
      return code;
    },
    async call(chainId, to, data) {
      const client = c(chainId);
      if (typeof to !== 'string' || !isAddress(to, { strict: false })) fail('INVALID_INPUT', 'invalid call target');
      if (typeof data !== 'string' || !HEX_DATA.test(data)) fail('INVALID_INPUT', 'invalid call data');
      const res = await client.call({ to, data });
      const out = res?.data;
      if (out === undefined) return '0x';
      if (typeof out !== 'string' || !HEX_DATA.test(out)) fail('STATE_UNAVAILABLE', 'invalid call result from RPC');
      return out;
    },
    async getBlockNumber(chainId) {
      const bn = await c(chainId).getBlockNumber();
      if (typeof bn !== 'bigint' || bn < 0n) fail('STATE_UNAVAILABLE', 'invalid block number from RPC');
      return bn;
    },
    async getLogs(chainId, f) {
      const client = c(chainId);
      if (typeof f !== 'object' || f === null || typeof f.address !== 'string' || !isAddress(f.address, { strict: false })) {
        fail('INVALID_INPUT', 'invalid getLogs filter address');
      }
      if (typeof f.fromBlock !== 'bigint' || f.fromBlock < 0n || typeof f.toBlock !== 'bigint' || f.toBlock < f.fromBlock) {
        fail('INVALID_INPUT', 'invalid getLogs block range');
      }
      let normalizedTopics: (Hex | null)[] | undefined;
      if (f.topics !== undefined) {
        const topicsUnknown: unknown = f.topics;
        let isTopicsArr: boolean;
        let topicsLen = 0;
        try {
          isTopicsArr = Array.isArray(topicsUnknown);
          if (isTopicsArr) topicsLen = (topicsUnknown as unknown[]).length;
        } catch {
          isTopicsArr = false;
        }
        if (!isTopicsArr) fail('INVALID_INPUT', 'getLogs topics must be an array');
        normalizedTopics = [];
        for (let t = 0; t < topicsLen; t++) {
          if (!Object.hasOwn(topicsUnknown as unknown[], t)) fail('INVALID_INPUT', 'getLogs topics must be dense');
          const topic: unknown = (topicsUnknown as unknown[])[t];
          if (topic === null) {
            normalizedTopics.push(null);
          } else {
            if (typeof topic !== 'string' || !HEX_QTY.test(topic)) {
              fail('INVALID_INPUT', 'getLogs topic must be hex or null');
            }
            normalizedTopics.push(topic as Hex);
          }
        }
      }
      const raw = await client.request({
        method: 'eth_getLogs',
        params: [{ address: f.address, ...(normalizedTopics === undefined ? {} : { topics: normalizedTopics }), fromBlock: `0x${f.fromBlock.toString(16)}`, toBlock: `0x${f.toBlock.toString(16)}` }],
      });
      const rawArr: unknown = raw;
      if (!Array.isArray(rawArr)) fail('STATE_UNAVAILABLE', 'invalid getLogs response from RPC');
      const out: LogLike[] = [];
      for (let i = 0; i < raw.length; i++) {
        if (!Object.hasOwn(raw, i)) fail('STATE_UNAVAILABLE', 'sparse getLogs response from RPC');
        const l = raw[i];
        if (typeof l !== 'object' || l === null) fail('STATE_UNAVAILABLE', 'malformed log entry from RPC');
        const topicsUnknown: unknown = l.topics;
        if (
          typeof l.address !== 'string' ||
          !isAddress(l.address, { strict: false }) ||
          !Array.isArray(topicsUnknown) ||
          typeof l.data !== 'string' ||
          !HEX_DATA.test(l.data) ||
          typeof l.transactionHash !== 'string' ||
          !HEX_QTY.test(l.transactionHash)
        ) {
          fail('STATE_UNAVAILABLE', 'malformed log entry from RPC');
        }
        for (let t = 0; t < l.topics.length; t++) {
          const topic: unknown = l.topics[t];
          if (!Object.hasOwn(l.topics, t) || typeof topic !== 'string' || !HEX_QTY.test(topic)) {
            fail('STATE_UNAVAILABLE', 'malformed log topic from RPC');
          }
        }
        const logIdx = checkHexQty(l.logIndex, 'logIndex');
        if (logIdx > BigInt(Number.MAX_SAFE_INTEGER)) fail('STATE_UNAVAILABLE', 'logIndex exceeds safe integer');
        const blockNumber = checkHexQty(l.blockNumber, 'blockNumber');
        out.push({
          address: l.address,
          topics: l.topics,
          data: l.data,
          logIndex: Number(logIdx),
          blockNumber,
          transactionHash: l.transactionHash,
        });
      }
      return out;
    },
  };
}
