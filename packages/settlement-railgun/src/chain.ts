import { railgunAbi } from '@ghostpay/external-pools-railgun';
import { decodeFunctionResult, encodeFunctionData, type Abi } from 'viem';
import type { OnChainVerifyingKey } from './artifacts.js';
import { isRailgunError, rgFail, type RailgunErrorReason } from './errors.js';
import { checkReceipt, type ChainReader, type ChainReceipt } from './port.js';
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

export { railgunAbi };
