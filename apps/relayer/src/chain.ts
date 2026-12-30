import {
  AbiDecodingDataSizeTooSmallError,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  RpcError,
  RpcRequestError,
  TransactionReceiptNotFoundError,
  UnknownRpcError,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseAbi,
  serializeTransaction,
} from 'viem';
import { erc2612PermitAbi, findChain, ghostPaySweepRelayerAbi } from '@ghostpay/chain-adapters';
import { SendOutcomeUnknown, SendRefused, SimulationRevert } from './errors.js';
import type { PermitFields, SweepFields } from './validate.js';

/** One sweep submission. */
export interface SweepCall {
  readonly sweepRelayer: Address;
  readonly sweep: SweepFields;
  readonly sweepSig: Hex;
  readonly permit: PermitFields | undefined;
}

/** Transaction parameters chosen by the relayer. */
export interface SendOptions {
  readonly nonce: number;
  readonly gas: bigint;
  readonly gasPrice: bigint;
  /**
   * Called synchronously with the signed transaction's hash after signing and before broadcast. If it throws, nothing
   * is broadcast and `sendSweep` throws {@link SendRefused}.
   */
  readonly onSigned?: (txHash: Hex) => void;
}

/** Token-side permit state read for a failed permit-path simulation (spec 04); each field is null when its call reverts. */
export interface PermitTokenState {
  readonly nonce: bigint | null;
  readonly domainSeparator: Hex | null;
}

/** Cheap on-chain prerequisites, checked before paying for a simulation or transaction. */
export interface OrderState {
  readonly ownerBalance: bigint;
  readonly allowance: bigint;
  readonly nonceUsed: boolean;
}

/** Simulation output used both for transaction gas and the fee-covers-gas check. */
export interface SimulationResult {
  readonly gasLimit: bigint;
  readonly gasEstimate: bigint;
}

/**
 * Fees a mined transaction paid on top of `gasUsed * gasPrice`: the OP Stack L1 data fee plus operator fee.
 * `undefined` on a chain that has none, a number when the receipt carried it, and `null` when the chain has one but
 * the receipt does not say (fail closed: the caller keeps the whole reservation).
 */
export type ExtraFeeWei = bigint | null | undefined;

/** Final state of a sent transaction. */
export interface ReceiptSummary {
  readonly status: 'success' | 'reverted' | 'timeout';
  readonly gasUsed: bigint;
  readonly extraFeeWei?: ExtraFeeWei;
}

/** Receipt of a mined transaction. */
export interface MinedReceipt {
  readonly status: 'success' | 'reverted';
  readonly gasUsed: bigint;
  readonly extraFeeWei?: ExtraFeeWei;
}

/**
 * Everything the relayer needs from a chain for ONE chain id and ONE hot key. Injected so tests run
 * with a fake; {@link createViemChainClient} is the production implementation.
 *
 * @remarks Implementations throw {@link SimulationRevert} when the simulation reverts; any other
 * thrown error is treated as an RPC/operational failure.
 */
export interface ChainClient {
  readonly chainId: number;
  /** Address of the hot key sending the transactions. */
  readonly relayerAddress: Address;
  /** `eth_gasPrice` in wei. */
  getGasPrice(): Promise<bigint>;
  /** Native balance of the hot key in wei. */
  getBalance(): Promise<bigint>;
  /** Pending transaction count of the hot key. */
  getPendingNonce(): Promise<number>;
  /** Reads token balance, allowance and the sweep nonce without spending gas. */
  readOrderState(call: SweepCall): Promise<OrderState>;
  /**
   * Spec 04 diagnostics after a failed permit-path simulation: `token.nonces(owner)` and `token.DOMAIN_SEPARATOR()`;
   * each null when that call reverts. Transport failures reject.
   */
  readPermitState(token: Address, owner: Address): Promise<PermitTokenState>;
  /** Simulates the sweep (`simulateContract`) and returns a gas limit to use. */
  simulateSweep(call: SweepCall): Promise<SimulationResult>;
  /**
   * Native fee beyond `gas * gasPrice` a typical sweep of `gasUnits` pays, for quoting (OP Stack: the L1 data fee upper
   * bound plus the operator fee, with a reserve multiplier). `0n` on chains without one. Rejects when the fee cannot be
   * read: the caller must refuse, never assume zero.
   */
  quoteExtraFee(gasUnits: bigint): Promise<bigint>;
  /**
   * The same for this exact transaction at gas limit `gas` and gas price `gasPrice`: the oracle prices the unsigned
   * serialized transaction. `0n` on chains without one; rejects when unreadable.
   */
  estimateExtraFee(call: SweepCall, gas: bigint, gasPrice: bigint): Promise<bigint>;
  /**
   * Signs with the hot key and broadcasts once.
   *
   * @throws {SendRefused} only when the transaction certainly entered no mempool (safe to release and reuse the
   * nonce). Every other error, {@link SendOutcomeUnknown} included, means it may have been broadcast.
   */
  sendSweep(call: SweepCall, opts: SendOptions): Promise<Hex>;
  /** Waits for inclusion (never throws; failures map to `timeout`). */
  waitForReceipt(hash: Hex, timeoutMs: number): Promise<ReceiptSummary>;
  /** Looks a receipt up once without waiting: `null` while the node knows no receipt for `hash`. */
  getReceipt(hash: Hex): Promise<MinedReceipt | null>;
}

/** Dependencies of {@link createViemChainClient}. */
export interface ViemChainDeps {
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient<Transport, Chain, Account>;
  readonly account: Account;
  readonly chain: Chain;
  readonly receiptPollMs?: number;
}

/** Gas limit headroom over the node's estimate, in percent. */
const GAS_HEADROOM_PERCENT = 20n;

/** OP Stack GasPriceOracle predeploy: prices the L1 data fee and the operator fee. */
const OP_GAS_PRICE_ORACLE: Address = '0x420000000000000000000000000000000000000F';
const gasPriceOracleAbi = parseAbi([
  'function getL1Fee(bytes _data) view returns (uint256)',
  'function getL1FeeUpperBound(uint256 _unsignedTxSize) view returns (uint256)',
  'function getOperatorFee(uint256 _gasUsed) view returns (uint256)',
]);
/** The L1 base fee and blob fee can rise before inclusion: keep back this multiple of today's oracle answer. */
export const OP_STACK_FEE_RESERVE_MULTIPLIER = 2n;
/** Conservative unsigned size of a signed sweep transaction (calldata of `sweepWithPermit` is about 600 bytes). */
const QUOTE_UNSIGNED_TX_BYTES = 1024n;
/**
 * Placeholder hot-key nonce when pricing before one is assigned. It is RLP-encoded like the real one (a few bytes at most),
 * so the priced size is close to the signed size; the 2x reserve absorbs the small remainder.
 */
const PRICING_NONCE = 0xffffff;

function hexQuantity(v: unknown): bigint | undefined {
  if (typeof v === 'bigint') return v >= 0n ? v : undefined;
  if (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v)) return BigInt(v);
  return undefined;
}

/**
 * What an OP Stack receipt says the transaction paid beyond execution gas: `l1Fee` plus the operator fee. `null` when
 * `l1Fee` is missing.
 *
 * The operator fee follows the OP Stack Jovian execution-engine specification:
 * `operatorFee = gasUsed * operatorFeeScalar * 100 + operatorFeeConstant`. Jovian has been active on Base Sepolia and
 * OP Sepolia since 2025-11-19 (Unix 1763568001). For any scalar >= 0 this is at least the Isthmus value
 * (`gasUsed * scalar / 1e6 + constant`), so it fails closed if a pre-Jovian chain is ever marked `opStack: true`. The
 * receipt fields are present only when non-zero (Isthmus specification), so absent means 0. It is not re-read with
 * `getOperatorFee` at the receipt's block: most RPCs prune that historical state.
 */
function receiptExtraFee(r: unknown, gasUsed: bigint): bigint | null {
  const o = r as { l1Fee?: unknown; operatorFeeScalar?: unknown; operatorFeeConstant?: unknown };
  const l1 = hexQuantity(o.l1Fee);
  if (l1 === undefined) return null;
  const scalar = o.operatorFeeScalar === undefined || o.operatorFeeScalar === null ? 0n : hexQuantity(o.operatorFeeScalar);
  const constant = o.operatorFeeConstant === undefined || o.operatorFeeConstant === null ? 0n : hexQuantity(o.operatorFeeConstant);
  if (scalar === undefined || constant === undefined) return null;
  return l1 + gasUsed * scalar * 100n + constant;
}

/** An operational RPC failure. The provider's error is not kept: its text can name the RPC URL. */
function rpcFailure(): Error {
  return new Error('rpc_failure');
}

/** True only when the node itself answered with a revert (see `operatorFee`), judged on the raw JSON-RPC error. */
function isNodeRevert(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  // The first error in the chain that carries a numeric JSON-RPC code is the node's own answer (or viem's typed copy of it).
  const raw = e.walk((x) => !(x instanceof UnknownRpcError) && typeof (x as { code?: unknown } | null)?.code === 'number') as { code?: unknown; details?: unknown; message?: unknown } | null;
  if (raw === null || typeof raw !== 'object') return false;
  if (raw.code === 3) return true;
  // `details` carries the node's own message; `message` is viem's wrapper text.
  const text = (typeof raw.details === 'string' && raw.details !== '' ? raw.details : typeof raw.message === 'string' ? raw.message : '').trim();
  return raw.code === -32000 && /^execution reverted\b/i.test(text);
}

function toRevert(e: unknown): Error {
  if (e instanceof BaseError) {
    const hit = e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ExecutionRevertedError);
    if (hit instanceof ContractFunctionRevertedError) return new SimulationRevert(hit.data?.errorName);
    if (hit instanceof ExecutionRevertedError) return new SimulationRevert();
  }
  return rpcFailure();
}

/** True when a read failed because the callee answered with a revert, nothing, or undecodable data (not a transport failure). */
function isCalleeAnswer(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  const hit = e.walk(
    (x) =>
      x instanceof ContractFunctionRevertedError ||
      x instanceof ExecutionRevertedError ||
      x instanceof ContractFunctionZeroDataError ||
      x instanceof AbiDecodingDataSizeTooSmallError,
  );
  return hit !== null;
}

/** Case-insensitive 32-byte hash equality; false for anything that is not a string. */
function sameHash(a: unknown, b: Hex): boolean {
  return typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
}

/**
 * Node answers to `eth_sendRawTransaction` that refuse THIS transaction, so it is in no mempool afterwards. A fixed
 * list matched on the JSON-RPC error message: anything else is outcome-unknown (fail closed).
 *
 * "nonce too low" is deliberately absent: only this send was signed with its nonce, so a used nonce can mean this very
 * transaction already landed (an RPC gateway that forwards the request twice answers the second copy this way).
 * Reconciliation then sees the pending count above the nonce and settles it as broadcast instead of releasing it.
 */
const NODE_REFUSAL =
  /nonce too high|nonce has max value|insufficient funds|exceeds transaction sender account balance|intrinsic gas too (?:low|high)|exceeds block gas limit|transaction underpriced|fee cap less than block base fee|max fee per gas less than block base fee|transaction type not (?:valid|supported)|execution reverted/;
/**
 * Answers that mean the node already holds the same transaction. Never a refusal, although viem maps some of them to
 * `NonceTooLowError`.
 */
const NODE_HOLDS_TX = /already known|already imported|known transaction|already exists|already in (?:the )?(?:mem)?pool|replacement transaction underpriced/;

/**
 * True only for a JSON-RPC error answer (not a transport, HTTP or timeout failure) whose message is a refusal of the
 * transaction. viem sends `eth_sendRawTransaction` with `retryCount: 0`, so the answer is to this one attempt.
 */
function nodeRefused(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  const answer = e.walk((x) => x instanceof RpcRequestError || (x instanceof RpcError && !(x instanceof UnknownRpcError)));
  if (!(answer instanceof BaseError)) return false;
  const message = answer.details.toLowerCase();
  return !NODE_HOLDS_TX.test(message) && NODE_REFUSAL.test(message);
}

function sweepTuple(s: SweepFields): {
  token: Address; owner: Address; destination: Address; feeTo: Address;
  amount: bigint; fee: bigint; deadline: bigint; nonce: bigint;
} {
  return {
    token: s.token, owner: s.owner, destination: s.destination, feeTo: s.feeTo,
    amount: s.amount, fee: s.fee, deadline: s.deadline, nonce: s.nonce,
  };
}

/**
 * Production {@link ChainClient} on top of viem.
 *
 * @remarks Simulation is `publicClient.simulateContract` (an `eth_call` from the hot key) followed by
 * `estimateContractGas`; the gas limit is the estimate plus 20 %. Transactions are legacy (`gasPrice`)
 * so the configured cap is a hard bound on the price paid on every chain type.
 *
 * @param d Clients and account.
 * @returns The chain client.
 */
export function createViemChainClient(d: ViemChainDeps): ChainClient {
  const { publicClient: pub, walletClient: wallet, account, chain } = d;
  const abi = ghostPaySweepRelayerAbi;
  const opStack = findChain(chain.id)?.opStack === true;

  /**
   * `getOperatorFee` is absent before Isthmus: the call reverts, which means no operator fee. Only the node's own
   * revert answer reads as zero: JSON-RPC code 3, or code -32000 with a message that starts "execution reverted". Every
   * other failure is no answer and the caller refuses: any -32603 (internal error, upstream timeout), "gas required
   * exceeds allowance", an empty or undecodable answer, and any transport error. The class viem maps an error to is not
   * trusted for this: a node can return -32603 and viem still builds a contract-revert error around it.
   */
  const operatorFee = async (gas: bigint): Promise<bigint> => {
    try {
      return await pub.readContract({ address: OP_GAS_PRICE_ORACLE, abi: gasPriceOracleAbi, functionName: 'getOperatorFee', args: [gas] });
    } catch (e) {
      if (isNodeRevert(e)) return 0n;
      throw rpcFailure();
    }
  };

  return {
    chainId: chain.id,
    relayerAddress: account.address,
    getGasPrice: () => pub.getGasPrice(),
    getBalance: () => pub.getBalance({ address: account.address }),
    getPendingNonce: () => pub.getTransactionCount({ address: account.address, blockTag: 'pending' }),

    async readOrderState(call) {
      const { owner, token, nonce } = call.sweep;
      const [ownerBalance, allowance, nonceUsed] = await Promise.all([
        pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
        pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, call.sweepRelayer] }),
        pub.readContract({ address: call.sweepRelayer, abi, functionName: 'nonceUsed', args: [owner, nonce] }),
      ]);
      return { ownerBalance, allowance, nonceUsed };
    },

    async readPermitState(token, owner) {
      const read = async <T>(fn: () => Promise<T>): Promise<T | null> => {
        try {
          return await fn();
        } catch (e) {
          if (isCalleeAnswer(e)) return null;
          throw rpcFailure();
        }
      };
      const [nonce, domainSeparator] = await Promise.all([
        read(() => pub.readContract({ address: token, abi: erc2612PermitAbi, functionName: 'nonces', args: [owner] })),
        read(() => pub.readContract({ address: token, abi: erc2612PermitAbi, functionName: 'DOMAIN_SEPARATOR' })),
      ]);
      return { nonce, domainSeparator };
    },

    async simulateSweep(call) {
      const s = sweepTuple(call.sweep);
      try {
        if (call.permit === undefined) {
          const args = { account, address: call.sweepRelayer, abi, functionName: 'sweep', args: [s, call.sweepSig] } as const;
          await pub.simulateContract(args);
          const gas = await pub.estimateContractGas(args);
          return { gasLimit: gas + (gas * GAS_HEADROOM_PERCENT) / 100n, gasEstimate: gas };
        }
        const p = call.permit;
        const args = {
          account, address: call.sweepRelayer, abi, functionName: 'sweepWithPermit',
          args: [s, call.sweepSig, { value: p.value, deadline: p.deadline, v: p.v, r: p.r, s: p.s }],
        } as const;
        await pub.simulateContract(args);
        const gas = await pub.estimateContractGas(args);
        return { gasLimit: gas + (gas * GAS_HEADROOM_PERCENT) / 100n, gasEstimate: gas };
      } catch (e) {
        throw toRevert(e);
      }
    },

    async quoteExtraFee(gasUnits) {
      if (!opStack) return 0n;
      try {
        const l1 = await pub.readContract({
          address: OP_GAS_PRICE_ORACLE, abi: gasPriceOracleAbi, functionName: 'getL1FeeUpperBound', args: [QUOTE_UNSIGNED_TX_BYTES],
        });
        return (l1 + (await operatorFee(gasUnits))) * OP_STACK_FEE_RESERVE_MULTIPLIER;
      } catch {
        throw rpcFailure();
      }
    },

    async estimateExtraFee(call, gas, gasPrice) {
      if (!opStack) return 0n;
      try {
        const s = sweepTuple(call.sweep);
        const p = call.permit;
        const data =
          p === undefined
            ? encodeFunctionData({ abi, functionName: 'sweep', args: [s, call.sweepSig] })
            : encodeFunctionData({
                abi,
                functionName: 'sweepWithPermit',
                args: [s, call.sweepSig, { value: p.value, deadline: p.deadline, v: p.v, r: p.r, s: p.s }],
              });
        const unsigned = serializeTransaction({ type: 'legacy', chainId: chain.id, to: call.sweepRelayer, data, nonce: PRICING_NONCE, gas, gasPrice });
        const l1 = await pub.readContract({ address: OP_GAS_PRICE_ORACLE, abi: gasPriceOracleAbi, functionName: 'getL1Fee', args: [unsigned] });
        return (l1 + (await operatorFee(gas))) * OP_STACK_FEE_RESERVE_MULTIPLIER;
      } catch {
        throw rpcFailure();
      }
    },

    async sendSweep(call, opts) {
      // Signed here and sent raw so the hash is known before anything leaves the process: an unknown outcome can then
      // be settled later by a receipt lookup (EVM-3).
      let raw: Hex;
      try {
        const s = sweepTuple(call.sweep);
        const p = call.permit;
        const data =
          p === undefined
            ? encodeFunctionData({ abi, functionName: 'sweep', args: [s, call.sweepSig] })
            : encodeFunctionData({
                abi,
                functionName: 'sweepWithPermit',
                args: [s, call.sweepSig, { value: p.value, deadline: p.deadline, v: p.v, r: p.r, s: p.s }],
              });
        raw = await wallet.signTransaction({
          account, chain, to: call.sweepRelayer, data, nonce: opts.nonce, gas: opts.gas, gasPrice: opts.gasPrice, type: 'legacy',
        });
      } catch {
        throw new SendRefused(); // nothing was handed to the RPC
      }
      const txHash = keccak256(raw);
      try {
        opts.onSigned?.(txHash);
      } catch {
        throw new SendRefused(); // the caller could not record the hash, so nothing is broadcast
      }
      let answered: unknown;
      try {
        answered = await wallet.sendRawTransaction({ serializedTransaction: raw });
      } catch (e) {
        if (nodeRefused(e)) throw new SendRefused();
        throw new SendOutcomeUnknown(txHash);
      }
      // The hash is fixed by the signed bytes; an RPC that names another one is not trusted (it may still have broadcast).
      if (!sameHash(answered, txHash)) throw new SendOutcomeUnknown(txHash);
      return txHash;
    },

    async waitForReceipt(hash, timeoutMs) {
      try {
        const r = await pub.waitForTransactionReceipt({ hash, timeout: timeoutMs, pollingInterval: d.receiptPollMs ?? 1000 });
        if (!sameHash(r.transactionHash, hash)) return { status: 'timeout', gasUsed: 0n };
        return opStack ? { status: r.status, gasUsed: r.gasUsed, extraFeeWei: receiptExtraFee(r, r.gasUsed) } : { status: r.status, gasUsed: r.gasUsed };
      } catch {
        return { status: 'timeout', gasUsed: 0n };
      }
    },

    async getReceipt(hash) {
      try {
        const r = await pub.getTransactionReceipt({ hash });
        if (!sameHash(r.transactionHash, hash)) return null;
        return opStack ? { status: r.status, gasUsed: r.gasUsed, extraFeeWei: receiptExtraFee(r, r.gasUsed) } : { status: r.status, gasUsed: r.gasUsed };
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw rpcFailure();
      }
    },
  };
}
