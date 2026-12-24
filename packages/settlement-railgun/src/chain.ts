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
/** Largest range the adapter scans for one intent (about 2 weeks at 12 s); beyond it the caller must rescan. */
export const MAX_LOG_RANGE_BLOCKS = 100_000n;
/** Most logs accepted from one `eth_getLogs` answer; a denser range is split (R2, REG-08b). */
export const MAX_LOGS_PER_CALL = 10_000;
/** Most `eth_getLogs` calls one {@link readLogs} makes, chunks and splits included (R2, REG-08b). */
export const MAX_LOG_CALLS = 64;

/**
 * Logs of `address` in `[fromBlock, toBlock]`, read in chunks of {@link LOG_CHUNK_BLOCKS}. R2 (REG-08b): a chunk whose
 * answer holds more than {@link MAX_LOGS_PER_CALL} logs, or whose request fails (providers refuse dense ranges), is split
 * in halves; a single block that still fails rethrows (RPC_UNAVAILABLE), a single block above the cap or more than
 * {@link MAX_LOG_CALLS} requests stops the search. Logs outside the address or range are refused (RECEIPT_INVALID).
 * @returns The logs in block order, or null when the search cannot finish: the range exceeds
 *   {@link MAX_LOG_RANGE_BLOCKS}, a single block is too dense, or the request budget ran out (evidence unavailable).
 */
export async function readLogs(r: ChainReader, address: Hex, fromBlock: bigint, toBlock: bigint, topic0?: Hex): Promise<readonly ChainLog[] | null> {
  if (toBlock < fromBlock) return [];
  if (toBlock - fromBlock + 1n > MAX_LOG_RANGE_BLOCKS) return null;
  const out: ChainLog[] = [];
  let calls = 0;
  const read = async (a: bigint, b: bigint): Promise<boolean> => {
    if (++calls > MAX_LOG_CALLS) return false;
    let raw: unknown;
    try {
      raw = await rpc(() => r.getLogs({ address, fromBlock: a, toBlock: b, ...(topic0 === undefined ? {} : { topic0 }) }));
    } catch (e) {
      if (a === b) throw e;
      raw = null;
    }
    if (raw === null || (Array.isArray(raw) && raw.length > MAX_LOGS_PER_CALL)) {
      if (a === b) return false;
      const mid = a + (b - a) / 2n;
      return (await read(a, mid)) && read(mid + 1n, b);
    }
    const logs = checkLogs(raw, MAX_LOGS_PER_CALL);
    if (logs.some((l) => l.address !== address.toLowerCase() || l.blockNumber < a || l.blockNumber > b)) rgFail('RECEIPT_INVALID', 'log outside the requested address or range');
    out.push(...logs);
    return true;
  };
  for (let a = fromBlock; a <= toBlock; a += LOG_CHUNK_BLOCKS) {
    const b = a + LOG_CHUNK_BLOCKS - 1n < toBlock ? a + LOG_CHUNK_BLOCKS - 1n : toBlock;
    if (!(await read(a, b))) return null;
  }
  return out;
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

/** `Nullified` event topic (RailgunLogic.sol @36bcf5ed; pinned in chain.test.ts with the other topics). */
export const NULLIFIED_TOPIC: Hex = encodeEventTopics({ abi: railgunViewAbi, eventName: 'Nullified' })[0];

/** What a receipt's proxy logs did to the RAILGUN state (R2, REG-03): nullifiers spent per tree and commitments added. */
export interface TransactEffects {
  /** `tree:nullifier` (lowercase) of every `Nullified` log. */
  readonly nullified: ReadonlySet<string>;
  /** Commitment hashes (lowercase) of every `Transact` log. */
  readonly commitments: ReadonlySet<string>;
  /** Recipients (lowercase) of every `Unshield` log. */
  readonly unshieldTo: ReadonlySet<string>;
}

/** Decodes the `Nullified`, `Transact` and `Unshield` logs of `proxy` in `logs`; other logs are ignored. */
export function transactEffects(logs: readonly { readonly address: Hex; readonly topics: readonly Hex[]; readonly data: Hex }[], proxy: Hex): TransactEffects {
  const nullified = new Set<string>();
  const commitments = new Set<string>();
  const unshieldTo = new Set<string>();
  for (const l of logs) {
    if (l.address !== proxy) continue;
    try {
      const ev = decodeEventLog({ abi: railgunViewAbi, data: l.data, topics: l.topics as [Hex] });
      if (ev.eventName === 'Nullified') {
        const a = ev.args as { readonly treeNumber: number | bigint; readonly nullifier: readonly Hex[] };
        for (const n of a.nullifier) nullified.add(`${String(BigInt(a.treeNumber))}:${n.toLowerCase()}`);
      } else if (ev.eventName === 'Transact') {
        for (const h of (ev.args as { readonly hash: readonly Hex[] }).hash) commitments.add(h.toLowerCase());
      } else {
        unshieldTo.add((ev.args as { readonly to: Hex }).to.toLowerCase());
      }
    } catch {
      /* other events */
    }
  }
  return { nullified, commitments, unshieldTo };
}

export { railgunAbi };
