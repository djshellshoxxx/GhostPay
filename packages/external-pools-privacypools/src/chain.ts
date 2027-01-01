import { assertChainAllowed, createViemChainReader, fail, type ChainReader, type LogLike, type ManifestEntry, type ViemLike } from '@ghostpay/external-pools';
import { decodeFunctionResult, encodeFunctionData, isAddress, type Abi, type Address, type Hex } from 'viem';
import type { PpChainReader } from './types.js';

/** EIP-1967 implementation slot, `keccak256('eip1967.proxy.implementation') - 1`. */
export const EIP1967_IMPLEMENTATION_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
/** `State.ROOT_HISTORY_SIZE`: a withdrawal proof may use any of this many most recent state roots. */
export const ROOT_HISTORY_SIZE = 64;

const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})+$/;
const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
const HEX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_WORD = /^0x0{24}[0-9a-fA-F]{40}$/;

/** One decoded `eth_call`; every malformed answer is `STATE_UNAVAILABLE`. */
export async function readContract(chain: ChainReader, chainId: number, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<unknown> {
  const data = encodeFunctionData({ abi, functionName, args });
  const out = await chain.call(chainId, to, data);
  if (typeof out !== 'string' || !HEX_BYTES.test(out)) return fail('STATE_UNAVAILABLE', `malformed RPC call output for ${functionName}`);
  try {
    return decodeFunctionResult({ abi, functionName, data: out });
  } catch {
    return fail('STATE_UNAVAILABLE', `undecodable RPC output for ${functionName}`);
  }
}

/**
 * D4: the Entrypoint is a UUPS proxy whose own code hash survives an upgrade, so the implementation slot must still
 * name the pinned implementation. Call before a deposit or a relayed exit, never before a ragequit (the pools are not
 * upgradeable, and an upgrade must not trap funds).
 *
 * @throws ExternalPoolError MANIFEST_MISMATCH when no implementation is pinned or the slot names another one;
 *   STATE_UNAVAILABLE when the slot cannot be read.
 */
export async function assertImplementation(chain: PpChainReader, entry: ManifestEntry): Promise<void> {
  assertChainAllowed(entry.chainId);
  const proxy = entry.contracts['entrypoint'];
  const pinned = entry.contracts['entrypointImpl'];
  if (proxy === undefined || pinned === undefined) return fail('MANIFEST_MISMATCH', 'manifest pins no Entrypoint implementation');
  if (typeof chain.getStorageAt !== 'function') return fail('STATE_UNAVAILABLE', 'the chain reader cannot read contract storage');
  const word = await chain.getStorageAt(entry.chainId, proxy, EIP1967_IMPLEMENTATION_SLOT);
  if (typeof word !== 'string' || !ADDRESS_WORD.test(word)) return fail('STATE_UNAVAILABLE', 'the Entrypoint implementation slot is unreadable');
  if (word.slice(-40).toLowerCase() !== pinned.slice(2).toLowerCase()) {
    return fail('MANIFEST_MISMATCH', 'the Entrypoint implementation differs from the manifest (upgraded)');
  }
}

/** The subset of a viem `PublicClient` used by {@link createViemPpChainReader}. */
export interface PpViemLike extends ViemLike {
  call(args: { account?: Address; to: Address; data: Hex }): Promise<{ data?: Hex | undefined }>;
  getStorageAt(args: { address: Address; slot: Hex }): Promise<Hex | undefined>;
  getTransactionReceipt(args: { hash: Hex }): Promise<{
    status: 'success' | 'reverted';
    logs: readonly { address: Address; topics: readonly Hex[]; data: Hex; logIndex: number; blockNumber: bigint; transactionHash: Hex }[];
  }>;
}

/**
 * Wraps per-chain viem public clients as a {@link PpChainReader}. Read-only; every call checks the chain allowlist.
 *
 * @param clientFor Returns the client for a chain id (the caller decides the RPC URL).
 */
export function createViemPpChainReader(clientFor: (chainId: number) => PpViemLike): PpChainReader {
  const base = createViemChainReader(clientFor);
  const c = (chainId: number): PpViemLike => {
    assertChainAllowed(chainId);
    return clientFor(chainId);
  };
  const addr = (a: Address): Address => (isAddress(a, { strict: false }) ? a : fail('INVALID_INPUT', 'invalid address'));
  return {
    ...base,
    async getStorageAt(chainId, address, slot) {
      const out = await c(chainId).getStorageAt({ address: addr(address), slot });
      return typeof out === 'string' && HEX_HASH.test(out) ? out : fail('STATE_UNAVAILABLE', 'invalid storage word from RPC');
    },
    async callFrom(chainId, from, to, data) {
      if (!HEX_DATA.test(data)) return fail('INVALID_INPUT', 'invalid call data');
      const res = await c(chainId).call({ account: addr(from), to: addr(to), data });
      return res.data ?? '0x';
    },
    async getTransactionLogs(chainId, txHash) {
      if (!HEX_HASH.test(txHash)) return fail('INVALID_INPUT', 'invalid transaction hash');
      // Many public RPCs prune old receipts, which recovery needs; say so instead of passing on a library error.
      const receipt = await c(chainId).getTransactionReceipt({ hash: txHash }).catch(() =>
        fail('STATE_UNAVAILABLE', 'the RPC returned no receipt for a listed transaction; use an RPC that keeps history'),
      );
      if (receipt === null || typeof receipt !== 'object' || (receipt.status !== 'success' && receipt.status !== 'reverted')) {
        return fail('STATE_UNAVAILABLE', 'malformed receipt from RPC');
      }
      if (receipt.status === 'reverted') return [];
      const isArray = (value: unknown): boolean => Array.isArray(value);
      const denseHexTopics = (topics: readonly string[]): boolean => {
        if (!isArray(topics)) return false;
        for (let i = 0; i < topics.length; i += 1) {
          const topic = topics[i];
          if (!Object.hasOwn(topics, i) || typeof topic !== 'string' || !HEX_HASH.test(topic)) return false;
        }
        return true;
      };
      if (!isArray(receipt.logs)) return fail('STATE_UNAVAILABLE', 'malformed receipt from RPC');
      return receipt.logs.map((l): LogLike => {
        if (
          typeof l !== 'object' || l === null ||
          !isAddress(l.address, { strict: false }) || typeof l.data !== 'string' || !HEX_DATA.test(l.data) || !denseHexTopics(l.topics) ||
          !Number.isSafeInteger(l.logIndex) || l.logIndex < 0 || typeof l.blockNumber !== 'bigint' || l.blockNumber < 0n ||
          typeof l.transactionHash !== 'string' || l.transactionHash.toLowerCase() !== txHash.toLowerCase()
        ) {
          return fail('STATE_UNAVAILABLE', 'malformed receipt log from RPC');
        }
        return { address: l.address, topics: l.topics, data: l.data, logIndex: l.logIndex, blockNumber: l.blockNumber, transactionHash: l.transactionHash };
      });
    },
  };
}

/**
 * Whether the pool still accepts `root`: its current root or one of the last {@link ROOT_HISTORY_SIZE}, as
 * `State._isKnownRoot` checks. Zero is never known.
 *
 * @param read Calls a view function of that pool.
 */
export async function isKnownStateRoot(read: (functionName: string, args?: readonly unknown[]) => Promise<unknown>, root: bigint): Promise<boolean> {
  if (root === 0n) return false;
  if ((await read('currentRoot')) === root) return true;
  const index = Number(await read('currentRootIndex'));
  for (let i = 0; i < ROOT_HISTORY_SIZE; i++) {
    const at = (index + ROOT_HISTORY_SIZE - i) % ROOT_HISTORY_SIZE;
    if ((await read('roots', [BigInt(at)])) === root) return true;
  }
  return false;
}
