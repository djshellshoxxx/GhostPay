import { railgunAbi } from '@ghostpay/external-pools-railgun';
import { decodeEventLog, decodeFunctionResult, encodeEventTopics, encodeFunctionData, type Abi } from 'viem';
import type { OnChainVerifyingKey } from './artifacts.js';
import { isRailgunError, rgFail, type RailgunErrorReason } from './errors.js';
import { checkLogs, checkReceipt, checkTransaction, type ChainLog, type ChainReader, type ChainReceipt, type ChainTransaction } from './port.js';
import { isObj, type Hex } from './util.js';

const u256 = { type: 'uint256' } as const;
const g1 = { type: 'tuple', components: [{ name: 'x', type: 'uint256' }, { name: 'y', type: 'uint256' }] } as const;
const g2 = { type: 'tuple', components: [{ name: 'x', type: 'uint256[2]' }, { name: 'y', type: 'uint256[2]' }] } as const;
const tokenData = { name: 'token', type: 'tuple', components: [{ name: 'tokenType', type: 'uint8' }, { name: 'tokenAddress', type: 'address' }, { name: 'tokenSubID', type: 'uint256' }] } as const;
const commitmentCiphertext = {
  type: 'tuple[]',
  components: [
    { name: 'ciphertext', type: 'bytes32[4]' }, { name: 'blindedSenderViewingKey', type: 'bytes32' }, { name: 'blindedReceiverViewingKey', type: 'bytes32' },
    { name: 'annotationData', type: 'bytes' }, { name: 'memo', type: 'bytes' },
  ],
} as const;

/**
 * View functions and events of `RailgunSmartWallet` used for chain checks, transcribed from Railgun-Privacy/contract
 * @36bcf5ed (`Commitments.sol` public mappings `rootHistory`, `nullifiers`, `treeNumber`; `Verifier.sol`
 * `getVerificationKey`; `RailgunLogic.sol` events). Selectors and topics are pinned in `chain.test.ts` against the
 * solc 0.8.17 build of that commit and the captured anvil receipts.
 */
export const railgunViewAbi = [
  { type: 'function', name: 'rootHistory', stateMutability: 'view', inputs: [u256, { type: 'bytes32' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'nullifiers', stateMutability: 'view', inputs: [u256, { type: 'bytes32' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'treeNumber', stateMutability: 'view', inputs: [], outputs: [u256] },
  { type: 'function', name: 'shieldFee', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint120' }] },
  { type: 'function', name: 'unshieldFee', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint120' }] },
  {
    type: 'function', name: 'getVerificationKey', stateMutability: 'view', inputs: [u256, u256],
    outputs: [{
      type: 'tuple',
      components: [
        { name: 'artifactsIPFSHash', type: 'string' }, { name: 'alpha1', ...g1 }, { name: 'beta2', ...g2 }, { name: 'gamma2', ...g2 }, { name: 'delta2', ...g2 },
        { name: 'ic', type: 'tuple[]', components: g1.components },
      ],
    }],
  },
  { type: 'event', name: 'Nullified', anonymous: false, inputs: [{ name: 'treeNumber', type: 'uint16', indexed: false }, { name: 'nullifier', type: 'bytes32[]', indexed: false }] },
  {
    type: 'event', name: 'Transact', anonymous: false,
    inputs: [{ name: 'treeNumber', type: 'uint256', indexed: false }, { name: 'startPosition', type: 'uint256', indexed: false }, { name: 'hash', type: 'bytes32[]', indexed: false }, { name: 'ciphertext', indexed: false, ...commitmentCiphertext }],
  },
  {
    type: 'event', name: 'Unshield', anonymous: false,
    inputs: [{ name: 'to', type: 'address', indexed: false }, { ...tokenData, indexed: false }, { name: 'amount', type: 'uint256', indexed: false }, { name: 'fee', type: 'uint256', indexed: false }],
  },
] as const satisfies Abi;

export const erc20ViewAbi = [
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [u256] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const satisfies Abi;

/** EIP-1967 implementation slot (`bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)`). */
export const EIP1967_IMPLEMENTATION_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
/** `PausableUpgradableProxy` pause flag slot (upstream `contracts/proxy/Proxy.sol`). */
export const RAILGUN_PAUSED_SLOT: Hex = '0x8dea8703c3cf94703383ce38a9c894669dccd4ca8e65ddb43267aa0248711450';
/** Globals.sol `VERIFICATION_BYPASS`: eth_call from this origin skips proof verification. Never simulate from it. */
export const VERIFICATION_BYPASS: Hex = '0x000000000000000000000000000000000000dead';

/** Runs one reader call; transport failures become RPC_UNAVAILABLE, adapter errors pass through. */
export async function rpc<T>(f: () => Promise<T>, reason: RailgunErrorReason = 'RPC_UNAVAILABLE'): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (isRailgunError(e)) throw e;
    return rgFail(reason, 'chain read failed');
  }
}

type ViewName = 'rootHistory' | 'nullifiers' | 'treeNumber' | 'shieldFee' | 'unshieldFee' | 'getVerificationKey';

/** Untyped view of the same ABI for name-dispatched calls (results are type-checked by the callers below). */
const VIEW_ABI: Abi = railgunViewAbi;

async function view(reader: ChainReader, proxy: Hex, name: ViewName, args: readonly unknown[]): Promise<unknown> {
  const data = encodeFunctionData({ abi: VIEW_ABI, functionName: name, args });
  const raw = await rpc(() => reader.call({ to: proxy, data }));
  try {
    return decodeFunctionResult({ abi: VIEW_ABI, functionName: name, data: raw });
  } catch {
    return rgFail('RPC_UNAVAILABLE', 'chain returned an undecodable result');
  }
}

const bool = (v: unknown): boolean => (typeof v === 'boolean' ? v : rgFail('RPC_UNAVAILABLE', 'chain returned a non-boolean'));
const n = (v: unknown): bigint => (typeof v === 'bigint' ? v : rgFail('RPC_UNAVAILABLE', 'chain returned a non-integer'));

export const readRootKnown = async (r: ChainReader, proxy: Hex, tree: bigint, root: Hex): Promise<boolean> => bool(await view(r, proxy, 'rootHistory', [tree, root]));
export const readNullifierSpent = async (r: ChainReader, proxy: Hex, tree: bigint, nullifier: Hex): Promise<boolean> => bool(await view(r, proxy, 'nullifiers', [tree, nullifier]));
export const readTreeNumber = async (r: ChainReader, proxy: Hex): Promise<bigint> => n(await view(r, proxy, 'treeNumber', []));
export const readFeeBps = async (r: ChainReader, proxy: Hex, which: 'shieldFee' | 'unshieldFee'): Promise<bigint> => n(await view(r, proxy, which, []));

export async function readVerificationKey(r: ChainReader, proxy: Hex, nullifiers: number, commitments: number): Promise<OnChainVerifyingKey> {
  const v = await view(r, proxy, 'getVerificationKey', [BigInt(nullifiers), BigInt(commitments)]);
  if (!isObj(v)) return rgFail('RPC_UNAVAILABLE', 'verification key result malformed');
  return v as unknown as OnChainVerifyingKey;
}

export async function readAllowance(r: ChainReader, token: Hex, owner: Hex, spender: Hex): Promise<bigint> {
  const raw = await rpc(() => r.call({ to: token, data: encodeFunctionData({ abi: erc20ViewAbi, functionName: 'allowance', args: [owner, spender] }) }));
  try {
    return decodeFunctionResult({ abi: erc20ViewAbi, functionName: 'allowance', data: raw });
  } catch {
    return rgFail('RPC_UNAVAILABLE', 'chain returned an undecodable allowance');
  }
}

/** ERC-20 `decimals()` (R1, W1c INFO: the asset policy's decimals must match the token on chain). */
export async function readTokenDecimals(r: ChainReader, token: Hex): Promise<number> {
  const raw = await rpc(() => r.call({ to: token, data: encodeFunctionData({ abi: erc20ViewAbi, functionName: 'decimals' }) }));
  try {
    return decodeFunctionResult({ abi: erc20ViewAbi, functionName: 'decimals', data: raw });
  } catch {
    return rgFail('RPC_UNAVAILABLE', 'chain returned undecodable decimals');
  }
}

/** `eth_estimateGas` from `from` (never the verification-bypass origin). @returns null when the call would revert. */
export async function estimateGasFrom(r: ChainReader, to: Hex, data: Hex, from: Hex): Promise<bigint | null> {
  if (from.toLowerCase() === VERIFICATION_BYPASS) rgFail('CALLDATA_INVALID', 'estimation origin would bypass proof verification');
  let g: unknown;
  try {
    g = await r.estimateGas({ to, data, from });
  } catch {
    return null;
  }
  return typeof g === 'bigint' && g > 0n ? g : rgFail('RPC_UNAVAILABLE', 'gas estimate malformed');
}

/** Simulates a call with full verification (never from {@link VERIFICATION_BYPASS}). @returns false on revert. */
export async function simulate(r: ChainReader, to: Hex, data: Hex, from: Hex): Promise<boolean> {
  if (from.toLowerCase() === VERIFICATION_BYPASS) rgFail('CALLDATA_INVALID', 'simulation origin would bypass proof verification');
  try {
    await r.call({ to, data, from });
    return true;
  } catch {
    return false;
  }
}

export async function readReceipt(r: ChainReader, hash: Hex): Promise<ChainReceipt | null> {
  return checkReceipt(await rpc(() => r.getTransactionReceipt(hash)));
}

export async function readTransaction(r: ChainReader, hash: Hex): Promise<ChainTransaction | null> {
  return checkTransaction(await rpc(() => r.getTransaction(hash)));
}

/** Largest block span one {@link readLogs} call covers; longer ranges are read in chunks. */
export const LOG_CHUNK_BLOCKS = 5_000n;
/** Largest range one search covers (about 2 weeks at 12 s). */
export const MAX_LOG_RANGE_BLOCKS = 100_000n;
/** Most logs accepted from one query; a fuller answer is split (R2, REG-08b). */
export const MAX_LOGS_PER_QUERY = 10_000;
/** Most `eth_getLogs` queries of one {@link readLogs} call (R2, REG-08b). */
export const MAX_LOG_QUERIES = 256;

/**
 * Logs of `address` in `[fromBlock, toBlock]`, read in chunks. R2 (REG-08b): a chunk that fails or holds more than
 * {@link MAX_LOGS_PER_QUERY} logs is halved, down to one block; `keep` drops logs the caller does not need as they come.
 * @returns null when the logs could not all be read: range above {@link MAX_LOG_RANGE_BLOCKS}, one block above the log
 *   limit, or {@link MAX_LOG_QUERIES} used up. Null never means "no such log".
 * @throws RailgunSettlementError RPC_UNAVAILABLE when a one-block query fails, RECEIPT_INVALID for malformed logs.
 */
export async function readLogs(
  r: ChainReader, address: Hex, fromBlock: bigint, toBlock: bigint, topic0?: Hex, keep: (l: ChainLog) => boolean = () => true,
): Promise<readonly ChainLog[] | null> {
  if (toBlock < fromBlock) return [];
  if (toBlock - fromBlock + 1n > MAX_LOG_RANGE_BLOCKS) return null;
  const out: ChainLog[] = [];
  let queries = 0;
  /** Depth first, in block order. @returns false when the search has to stop. */
  const read = async (a: bigint, b: bigint): Promise<boolean> => {
    if (++queries > MAX_LOG_QUERIES) return false;
    const whole = a === b;
    let raw: unknown;
    try {
      raw = await rpc(() => r.getLogs({ address, fromBlock: a, toBlock: b, ...(topic0 === undefined ? {} : { topic0 }) }));
    } catch (e) {
      if (whole) throw e;
      raw = null;
    }
    if (raw === null || (Array.isArray(raw) && raw.length > MAX_LOGS_PER_QUERY)) {
      if (whole) return false;
      const mid = (a + b) / 2n;
      return (await read(a, mid)) && read(mid + 1n, b);
    }
    const logs = checkLogs(raw, MAX_LOGS_PER_QUERY);
    if (logs.some((l) => l.address !== address.toLowerCase() || l.blockNumber < a || l.blockNumber > b)) rgFail('RECEIPT_INVALID', 'log outside the requested address or range');
    for (const l of logs) if (keep(l)) out.push(l);
    return true;
  };
  for (let a = fromBlock; a <= toBlock; a += LOG_CHUNK_BLOCKS) {
    const b = a + LOG_CHUNK_BLOCKS - 1n;
    if (!(await read(a, b < toBlock ? b : toBlock))) return null;
  }
  return out;
}

/** `Nullified` event topic (`RailgunLogic.sol` @36bcf5ed L513: one event per transaction, with all of its nullifiers). */
export const NULLIFIED_TOPIC: Hex = encodeEventTopics({ abi: railgunViewAbi, eventName: 'Nullified' })[0];

type RawLog = { readonly topics: readonly Hex[]; readonly data: Hex };

/** Decodes a `Nullified` log of the proxy; null for any other log. */
export function decodeNullifiedLog(l: RawLog): { readonly tree: number; readonly nullifiers: readonly Hex[] } | null {
  try {
    const ev = decodeEventLog({ abi: railgunViewAbi, eventName: 'Nullified', data: l.data, topics: l.topics as [Hex] });
    const { treeNumber, nullifier } = ev.args as { readonly treeNumber: number; readonly nullifier: readonly Hex[] };
    return { tree: treeNumber, nullifiers: nullifier.map((x) => x.toLowerCase() as Hex) };
  } catch {
    return null;
  }
}

/** Note commitments inserted by a `Transact` log of the proxy (`RailgunSmartWallet.sol` @36bcf5ed); null for any other log. */
export function decodeTransactLog(l: RawLog): readonly Hex[] | null {
  try {
    const ev = decodeEventLog({ abi: railgunViewAbi, eventName: 'Transact', data: l.data, topics: l.topics as [Hex] });
    return (ev.args as { readonly hash: readonly Hex[] }).hash.map((x) => x.toLowerCase() as Hex);
  } catch {
    return null;
  }
}

/** `Shield` event topic (RailgunLogic.sol @36bcf5ed L72-78). */
export const SHIELD_TOPIC: Hex = encodeEventTopics({ abi: railgunAbi, eventName: 'Shield' })[0];

/** One shielded commitment of a `Shield` log: note public key, token, net value (after the fee) and fee. */
export interface ShieldedNote {
  readonly npk: Hex;
  readonly token: Hex;
  readonly value: bigint;
  readonly fee: bigint;
}

/** Decodes a `Shield` log of the proxy; null for any other log. */
export function decodeShieldLog(l: { readonly address: Hex; readonly topics: readonly Hex[]; readonly data: Hex }): readonly ShieldedNote[] | null {
  try {
    const ev = decodeEventLog({ abi: railgunAbi, eventName: 'Shield', data: l.data, topics: l.topics as [Hex] });
    const a = ev.args as { readonly commitments: readonly { readonly npk: Hex; readonly token: { readonly tokenAddress: Hex }; readonly value: bigint }[]; readonly fees: readonly bigint[] };
    const { commitments, fees } = a;
    if (commitments.length !== fees.length) return null;
    return commitments.map((c, i) => ({ npk: c.npk.toLowerCase() as Hex, token: c.token.tokenAddress.toLowerCase() as Hex, value: c.value, fee: fees[i] as bigint }));
  } catch {
    return null;
  }
}

/** Decodes an `Unshield` log (RailgunLogic.sol L337: emitted with the net amount and the fee); null for any other log. */
export function decodeUnshieldLog(l: { readonly topics: readonly Hex[]; readonly data: Hex }): { readonly to: Hex; readonly token: Hex; readonly amount: bigint; readonly fee: bigint } | null {
  try {
    const ev = decodeEventLog({ abi: railgunViewAbi, eventName: 'Unshield', data: l.data, topics: l.topics as [Hex] });
    const { to, token, amount, fee } = ev.args as { readonly to: Hex; readonly token: { readonly tokenAddress: Hex }; readonly amount: bigint; readonly fee: bigint };
    return { to: to.toLowerCase() as Hex, token: token.tokenAddress.toLowerCase() as Hex, amount, fee };
  } catch {
    return null;
  }
}

export { railgunAbi };
