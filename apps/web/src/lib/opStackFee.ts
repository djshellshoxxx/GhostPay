import { ChainAdapterError, findChain, type Address, type Hex, type RpcClient } from '@ghostpay/chain-adapters';
import { encodeFunctionData, serializeTransaction } from 'viem/utils';
import { UserFacingError } from './errors';

/**
 * Fees a direct sweep pays outside `gas * gasPrice`, shared by the sweep (sweep.ts `directSweep`) and the payer-funded gas
 * buffer quote (pay.ts `quoteBuffer`, `assertBufferStillSufficient`), so both size it with one formula (R04-2).
 */

type Rpc = Pick<RpcClient, 'request'>;

/** OP Stack GasPriceOracle predeploy: prices a transaction's L1 data fee and operator fee. */
export const OP_STACK_GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F' as Address;

/**
 * A direct sweep on an OP Stack chain keeps back this multiple of the fees the oracle quotes now, because the L1 base fee
 * and blob fee can rise before inclusion. The unused part stays at the one-time address.
 */
export const OP_STACK_FEE_RESERVE_MULTIPLIER = 2n;
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_ORACLE_SUM = MAX_UINT256 / OP_STACK_FEE_RESERVE_MULTIPLIER;

const gasPriceOracleAbi = [
  { type: 'function', name: 'getL1Fee', stateMutability: 'view', inputs: [{ name: '_data', type: 'bytes' }], outputs: [{ name: '', type: 'uint256' }] },
  { type: 'function', name: 'getOperatorFee', stateMutability: 'view', inputs: [{ name: '_gasUsed', type: 'uint256' }], outputs: [{ name: '', type: 'uint256' }] },
] as const;

const isUint256 = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n && v <= MAX_UINT256;
const oracleReadError = (): UserFacingError => new UserFacingError({ key: 'error.sweep.couldNotReadTheL1DataFeeFromThisChain' });

async function readFeeOracle(rpc: Rpc, data: Hex): Promise<bigint> {
  const raw = await rpc.request('eth_call', [{ to: OP_STACK_GAS_PRICE_ORACLE, data }, 'latest']);
  if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new Error('invalid fee oracle answer');
  return BigInt(raw);
}

/**
 * The operator fee for `gas`. An OP Stack chain before the Isthmus upgrade has no `getOperatorFee`, so the call
 * reverts there; such a chain charges no operator fee. Any other failure is no answer and propagates.
 */
async function readOperatorFee(rpc: Rpc, gas: bigint): Promise<bigint> {
  try {
    return await readFeeOracle(rpc, encodeFunctionData({ abi: gasPriceOracleAbi, functionName: 'getOperatorFee', args: [gas] }));
  } catch (e) {
    if (e instanceof ChainAdapterError && e.executionReverted) return 0n;
    throw e;
  }
}

/**
 * Lowest priority fee a chain's nodes accept, in wei. A sweep below it is refused after signing and leaves a lock that
 * cannot resolve. Chains absent here have no minimum this app relies on.
 * - Polygon PoS and Amoy: Bor refuses a tip under 25 gwei whatever the node's config (PIP-35,
 *   github.com/0xPolygon/bor v2.13.2 `params.BorDefaultTxPoolPriceLimit`).
 * - BNB Smart Chain and testnet: the official node config sets the pool and validator minimum to 0.05 and 0.1 gwei
 *   (github.com/bnb-chain/bsc v1.8.3 release, mainnet.zip and testnet.zip `config.toml`).
 */
const MIN_PRIORITY_FEE_WEI: Readonly<Record<number, bigint>> = Object.freeze({
  56: 50_000_000n,
  97: 100_000_000n,
  137: 25_000_000_000n,
  80002: 25_000_000_000n,
});

/** BNB Smart Chain's base fee is always zero (bsc `CalcBaseFee`), so `eth_gasPrice` is the whole priority fee there. */
const ZERO_BASE_FEE_CHAINS: ReadonlySet<number> = new Set([56, 97]);

/**
 * Fee fields a direct sweep signs for an `eth_gasPrice` reading: twice the price as the cap and a tenth as the tip (the
 * whole price on a zero-base-fee chain), never a tip below the chain's minimum. The cap is raised to `gasPrice + tip`
 * when the minimum is above the price; it is the fee the review shows and the native sweep keeps back.
 */
export function sweepFeeFields(gasPrice: bigint, chainId: number): { readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint } {
  if (typeof gasPrice !== 'bigint' || gasPrice < 0n || gasPrice > MAX_UINT256 / 2n) {
    throw new RangeError('Invalid gas price.');
  }
  const wanted = ZERO_BASE_FEE_CHAINS.has(chainId) ? gasPrice : gasPrice / 10n;
  const floor = MIN_PRIORITY_FEE_WEI[chainId] ?? 0n;
  const tip = wanted > floor ? wanted : floor;
  const doubled = gasPrice * 2n;
  const covering = gasPrice + tip;
  return { maxFeePerGas: doubled > covering ? doubled : covering, maxPriorityFeePerGas: tip };
}

/** The unsigned EIP-1559 transaction a direct sweep signs. */
export interface SweepTxFields {
  readonly chainId: number;
  readonly nonce: number;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly gas: bigint;
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
}

/**
 * Native coin a direct sweep needs beyond `gas * maxFeePerGas`. On an OP Stack chain: the L1 data fee of the unsigned
 * serialized transaction (the oracle adds the signature's size) and the operator fee for its gas limit (none where the
 * oracle has no `getOperatorFee`), read from the GasPriceOracle, times {@link OP_STACK_FEE_RESERVE_MULTIPLIER}. On any
 * other chain `0n`, without an RPC call.
 * @throws {UserFacingError} when the transaction cannot be serialized or the oracle cannot be read: the fee, and for a native sweep the amount to send, is then
 *   unknown, so nothing is signed (or quoted).
 */
export async function sweepFeeReserve(rpc: Rpc, tx: SweepTxFields): Promise<bigint> {
  try {
    if (typeof tx !== 'object' || tx === null || Array.isArray(tx)) throw new Error('invalid tx');
    const chainId: unknown = tx.chainId;
    if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('invalid chainId');
    if (findChain(chainId)?.opStack !== true) return 0n;
    if (typeof rpc !== 'object' || rpc === null || typeof rpc.request !== 'function') throw new Error('invalid rpc');
    const nonce: unknown = tx.nonce;
    const maxFeePerGas: unknown = tx.maxFeePerGas;
    const maxPriorityFeePerGas: unknown = tx.maxPriorityFeePerGas;
    const gas: unknown = tx.gas;
    const to: unknown = tx.to;
    const value: unknown = tx.value;
    const data: unknown = tx.data;
    if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0) throw new Error('invalid nonce');
    if (!isUint256(gas) || gas === 0n) throw new Error('invalid gas');
    if (!isUint256(maxFeePerGas) || !isUint256(maxPriorityFeePerGas) || maxPriorityFeePerGas > maxFeePerGas) {
      throw new Error('invalid fees');
    }
    if (!isUint256(value)) throw new Error('invalid value');
    if (typeof to !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error('invalid recipient');
    if (typeof data !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(data)) throw new Error('invalid data');
    const unsignedTx = serializeTransaction({
      type: 'eip1559',
      chainId,
      nonce,
      maxFeePerGas,
      maxPriorityFeePerGas,
      gas,
      to: to as Address,
      value,
      data: data as Hex,
    });
    const l1 = await readFeeOracle(rpc, encodeFunctionData({ abi: gasPriceOracleAbi, functionName: 'getL1Fee', args: [unsignedTx] }));
    const operator = await readOperatorFee(rpc, gas);
    if (l1 > MAX_ORACLE_SUM || operator > MAX_ORACLE_SUM - l1) throw new Error('oracle overflow');
    return (l1 + operator) * OP_STACK_FEE_RESERVE_MULTIPLIER;
  } catch {
    throw oracleReadError();
  }
}

// i18n-use: error.sweep.couldNotReadTheL1DataFeeFromThisChain
