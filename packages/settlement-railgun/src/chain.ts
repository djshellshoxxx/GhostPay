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
 * `getVerificationKey`; `TokenBlocklist.sol` public mapping `tokenBlocklist`; `RailgunLogic.sol` events). Selectors and topics are pinned in `chain.test.ts` against the
 * solc 0.8.17 build of that commit and the captured anvil receipts.
 */
export const railgunViewAbi = [
  { type: 'function', name: 'rootHistory', stateMutability: 'view', inputs: [u256, { type: 'bytes32' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'nullifiers', stateMutability: 'view', inputs: [u256, { type: 'bytes32' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'treeNumber', stateMutability: 'view', inputs: [], outputs: [u256] },
  { type: 'function', name: 'tokenBlocklist', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] },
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
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [u256] },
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

type ViewName = 'rootHistory' | 'nullifiers' | 'treeNumber' | 'tokenBlocklist' | 'shieldFee' | 'unshieldFee' | 'getVerificationKey';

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
/** W5-LEADS-2: whether the contract refuses new shields of `token` (`RailgunSmartWallet.sol` @36bcf5ed L61). */
export const readTokenBlocked = async (r: ChainReader, proxy: Hex, token: Hex): Promise<boolean> => bool(await view(r, proxy, 'tokenBlocklist', [token]));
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

/** ERC-20 `balanceOf(owner)`: the tokens of a public wallet (W4-FUNDS-3). */
export async function readTokenBalance(r: ChainReader, token: Hex, owner: Hex): Promise<bigint> {
  const raw = await rpc(() => r.call({ to: token, data: encodeFunctionData({ abi: erc20ViewAbi, functionName: 'balanceOf', args: [owner] }) }));
  try {
    return decodeFunctionResult({ abi: erc20ViewAbi, functionName: 'balanceOf', data: raw });
  } catch {
    return rgFail('RPC_UNAVAILABLE', 'chain returned an undecodable balance');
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
/** One-block queries that may fail in a row before one {@link readLogs} call stops. */
const MAX_FAILED_BLOCKS = 3;

/** AB2-NEW-02: what one log search read. With `complete: false`, a log that is not listed may still be on chain. */
export interface LogRead {
  readonly logs: readonly ChainLog[];
  readonly complete: boolean;
}

/** Block spans tried by {@link readLogs}, widest first. They include the usual `eth_getLogs` limits of RPC providers. */
const LOG_SPANS: readonly bigint[] = [LOG_CHUNK_BLOCKS, 2_000n, 1_000n, 500n, 200n, 100n, 50n, 20n, 10n, 5n, 2n, 1n];
/** Answers at one span before a wider one is tried again. Doubled each time that the wider one is refused. */
const WIDEN_AFTER = 8;
/** Times a range is asked in a row when its span was answered before, or when it is one block (R3SR-V2-02). */
const MAX_ASKS = 3;

/**
 * Logs of `address` in `[fromBlock, toBlock]`, read in chunks. R2 (REG-08b): a chunk that fails or holds more than
 * {@link MAX_LOGS_PER_QUERY} logs is read in smaller ones, down to one block; `keep` drops logs the caller does not need
 * as they come. AB2-NEW-02: the logs that were read are always returned. `complete` is false when the range is above
 * {@link MAX_LOG_RANGE_BLOCKS} (nothing is read), a block failed or is above the log limit (it is left out), or
 * {@link MAX_LOG_QUERIES} is used up. AB2-R3-06: the span that was answered is kept for the next chunks, and
 * `newestFirst` reads from `toBlock` backwards, so a search that runs out of queries has covered the newest blocks.
 * R3SR-V2-02: a refusal at a span that was answered before may come from a busy provider, so the range is asked again. When
 * it stays refused, only that range is halved, and the next chunk has the old span again. A span that no answer has shown to
 * work is above the provider's limit: the next smaller one is used from then on.
 * @throws RailgunSettlementError RPC_UNAVAILABLE when no query was answered, RECEIPT_INVALID for malformed logs.
 */
export async function readLogs(
  r: ChainReader, address: Hex, fromBlock: bigint, toBlock: bigint, topic0?: Hex, keep: (l: ChainLog) => boolean = () => true, newestFirst = false,
): Promise<LogRead> {
  if (toBlock < fromBlock) return { logs: [], complete: true };
  const total = toBlock - fromBlock + 1n;
  if (total > MAX_LOG_RANGE_BLOCKS) return { logs: [], complete: false };
  const logs: ChainLog[] = [];
  /** Halves of a range that stayed refused, the next one last. `at` counts from the end where the search starts. */
  const halves: { readonly at: bigint; readonly n: bigint }[] = [];
  let next = 0n; // where the next chunk starts, counted like `at`
  let queries = 0;
  let asks = 0; // of the same range, in a row
  let failedInRow = 0;
  let answered = false;
  let complete = true;
  let level = 0; // index in LOG_SPANS
  let answers = 0; // at this level
  let widenAfter = WIDEN_AFTER;
  let widening = false; // the last answer was good enough to try the next wider span at once
  let proven = 0n; // widest span answered, counted anew when a chunk of that span stays refused
  while (halves.length > 0 || next < total) {
    if (queries++ === MAX_LOG_QUERIES) {
      complete = false;
      break;
    }
    const half = halves.at(-1);
    const span = LOG_SPANS[level] as bigint;
    const { at, n } = half ?? { at: next, n: total - next < span ? total - next : span };
    const a = newestFirst ? toBlock - at - n + 1n : fromBlock + at;
    const b = a + n - 1n;
    let raw: unknown = null;
    try {
      raw = await rpc(() => r.getLogs({ address, fromBlock: a, toBlock: b, ...(topic0 === undefined ? {} : { topic0 }) }));
      answered = true;
      failedInRow = 0;
    } catch {
      if (answered && (n === 1n || (half === undefined && n <= proven)) && ++asks < MAX_ASKS) continue;
    }
    asks = 0;
    const unread = raw === null || (Array.isArray(raw) && raw.length > MAX_LOGS_PER_QUERY);
    if (unread && n > 1n && half === undefined && n > proven) {
      if (widening) widenAfter *= 2;
      widening = false;
      answers = 0;
      level = LOG_SPANS.findIndex((x) => x < n);
      continue;
    }
    if (half === undefined) next += n;
    else halves.pop();
    if (unread && n > 1n) {
      if (half === undefined) proven = 0n;
      halves.push({ at: at + n / 2n, n: n - n / 2n }, { at, n: n / 2n });
    } else if (unread) {
      complete = false; // this block is left out; it was the cause, not the span
      widening = true;
      if (raw === null && ++failedInRow === MAX_FAILED_BLOCKS) break;
    } else {
      const got = checkLogs(raw, MAX_LOGS_PER_QUERY);
      if (got.some((l) => l.address !== address.toLowerCase() || l.blockNumber < a || l.blockNumber > b)) rgFail('RECEIPT_INVALID', 'log outside the requested address or range');
      for (const l of got) if (keep(l)) logs.push(l);
      if (n > proven) proven = n;
      if (half !== undefined) continue;
      widening = (widening || ++answers >= widenAfter) && level > 0;
      if (widening) {
        level--;
        answers = 0;
      }
    }
  }
  if (!answered) rgFail('RPC_UNAVAILABLE', 'chain read failed');
  return { logs, complete };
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
