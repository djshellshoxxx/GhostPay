import type { CompressedPoint, RandomSource, SecretScalar } from '@ghostpay/core-crypto';
import { decodeTronAddress } from './address.js';
import { fail } from './errors.js';
import { decodeTronMetaAddress, deriveTronStealth, encodeTronMetaAddress } from './meta.js';
import type { TronRpc } from './rpc.js';
import { scanTron, type DetectedTronPayment } from './scan.js';
import {
  buildTrc20Transfer,
  buildTrxTransfer,
  type RefBlock,
  type UnsignedTronTx,
} from './tx.js';

/** Networks. Mainnet exists only to be refused. */
export type TronNetwork = 'nile' | 'shasta' | 'local' | 'mainnet';

/** Static network table (docs/chains/tron.md). Endpoints are documentation hints, not defaults. */
export const TRON_NETWORKS: Readonly<Record<TronNetwork, { chainId: string; enabled: boolean; endpointHint: string }>> = {
  nile: { chainId: 'tron-nile', enabled: true, endpointHint: 'https://nile.trongrid.io' },
  shasta: { chainId: 'tron-shasta', enabled: true, endpointHint: 'https://api.shasta.trongrid.io' },
  local: { chainId: 'tron-local', enabled: true, endpointHint: 'http://127.0.0.1:9090' },
  mainnet: { chainId: 'tron-mainnet', enabled: false, endpointHint: '' },
};

/** Chain families (copy of chain-adapters' union plus `tron`; see adapter-types test). */
export type ChainFamily = 'evm' | 'bitcoin' | 'solana' | 'tron';
export type FeeStatus = 'enforced' | 'not_enforceable' | 'not_deployed';

export interface RecipientAddress {
  readonly family: ChainFamily;
  readonly canonical: string;
  readonly spendingPublicKey: CompressedPoint;
  readonly viewingPublicKey: CompressedPoint;
}
export interface ViewCapability {
  readonly viewingSecret: SecretScalar;
  readonly spendingPublicKey: CompressedPoint;
}
export interface ScanRange {
  readonly fromBlock: bigint;
  readonly toBlock?: bigint;
  /** EVM-only deep scan option; ignored by the Tron adapter. */
  readonly deep?: boolean;
}
export interface FeeCapability {
  readonly checkout: FeeStatus;
  readonly checkoutBps?: number;
  readonly gasSponsorship: FeeStatus;
  readonly flatSecurity: FeeStatus;
}
export interface RequestOptions {
  readonly quotedTokenAmount?: bigint;
}

/** Asset on TRON. */
export type TronAsset = { readonly kind: 'native' } | { readonly kind: 'trc20'; readonly contract: string };

/** Invoice accepted by the adapter. */
export interface TronInvoice {
  readonly chainId: string;
  /** `st:trx:0x...` meta-address. */
  readonly recipient: string;
  readonly asset: TronAsset;
  /** sun for TRX, token base units for TRC-20. */
  readonly amount?: bigint;
}

/** Per-payment inputs. */
export interface TronBuildOptions {
  readonly payer: string;
  readonly refBlock: RefBlock;
  readonly timestampMs: bigint;
  readonly expirationMs?: bigint;
  /** Required for TRC-20 (max sun burnable for energy). */
  readonly feeLimitSun?: bigint;
  readonly rng?: RandomSource;
}

/** Everything a wallet needs to review and sign, plus the announcement data. */
export interface BuiltTronPayment {
  readonly tx: UnsignedTronTx;
  readonly stealthAddress: string;
  readonly ephemeralPublicKey: CompressedPoint;
  readonly viewTag: number;
  readonly preview: {
    readonly from: string;
    readonly to: string;
    readonly asset: string;
    readonly amount: bigint;
    readonly feeLimitSun: bigint;
  };
}

export interface TronPaymentRequest {
  readonly family: 'tron';
  readonly chainId: string;
  readonly asset: string;
  readonly grossAmount: bigint;
  readonly netAmount: bigint;
  readonly feeAmount: bigint;
  build(opts: TronBuildOptions): BuiltTronPayment;
}

/** Same members as chain-adapters' `ChainAdapter` (pinned by adapter-types.test.ts). */
export interface TronChainAdapter {
  readonly family: 'tron';
  readonly chainId: string;
  parseRecipient(input: string): RecipientAddress;
  buildPaymentRequest(inv: TronInvoice, opts?: RequestOptions): TronPaymentRequest;
  scan(range: ScanRange, keys: ViewCapability, signal: AbortSignal): AsyncIterable<DetectedTronPayment>;
  readonly fees: FeeCapability;
}

/** No fee contract exists on TRON in this PoC, so no fee line is enforceable. */
export const TRON_FEES: FeeCapability = Object.freeze({
  checkout: 'not_deployed',
  gasSponsorship: 'not_deployed',
  flatSecurity: 'not_deployed',
});

/** Adapter dependencies. */
export interface TronAdapterDeps {
  readonly network: TronNetwork;
  /** Without it `scan` fails with `UNSUPPORTED`. */
  readonly rpc?: TronRpc;
  /** Base58 TRC-20 contracts treated as real value when scanning. */
  readonly trustedTokens?: readonly string[];
}

const I64_MAX = (1n << 63n) - 1n;
const U256_MAX = (1n << 256n) - 1n;

/**
 * Creates the TRON ChainAdapter (PROOF OF CONCEPT, NOT AUDITED). Never signs or broadcasts.
 * @throws {TronAdapterError} `CHAIN_DISABLED` for mainnet (unconditionally).
 */
export function createTronAdapter(deps: TronAdapterDeps): TronChainAdapter {
  if (typeof deps !== 'object' || deps === null) return fail('CHAIN_DISABLED');
  const network = deps.network;
  if (typeof network !== 'string' || !Object.hasOwn(TRON_NETWORKS, network)) {
    return fail('CHAIN_DISABLED');
  }
  const net = TRON_NETWORKS[network];
  if (!net.enabled) return fail('CHAIN_DISABLED');
  const chainId = net.chainId;
  const rpc = deps.rpc;
  const rawTrusted = deps.trustedTokens;
  let trustedTokens: readonly string[] | undefined;
  if (rawTrusted !== undefined) {
    if (typeof rawTrusted !== 'object' || rawTrusted === null || !(Symbol.iterator in rawTrusted)) {
      return fail('INVALID_INPUT');
    }
    const copy: string[] = [];
    for (const tok of rawTrusted) {
      if (typeof tok !== 'string') return fail('INVALID_INPUT');
      copy.push(tok);
    }
    trustedTokens = copy;
  }
  return {
    family: 'tron',
    chainId,
    fees: TRON_FEES,
    parseRecipient(input) {
      const k = decodeTronMetaAddress(input);
      return { family: 'tron', canonical: encodeTronMetaAddress(k), spendingPublicKey: k.spendingPublicKey, viewingPublicKey: k.viewingPublicKey };
    },
    buildPaymentRequest(inv, opts = {}) {
      if (typeof inv !== 'object' || inv === null || inv.chainId !== chainId) return fail('CHAIN_MISMATCH');
      if (typeof opts !== 'object' || opts === null) return fail('INVALID_INPUT');
      const recipientStr = inv.recipient;
      decodeTronMetaAddress(recipientStr);
      const rawInvAmount = inv.amount;
      const amount = rawInvAmount !== undefined ? rawInvAmount : opts.quotedTokenAmount;
      const rawAsset = inv.asset;
      if (typeof rawAsset !== 'object' || rawAsset === null) return fail('INVALID_INPUT');
      const assetKind = rawAsset.kind;
      let isNative: boolean;
      let contract: string | undefined;
      if (assetKind === 'native') {
        isNative = true;
      } else if (assetKind === 'trc20') {
        isNative = false;
        contract = rawAsset.contract;
        decodeTronAddress(contract);
      } else {
        return fail('INVALID_INPUT');
      }
      if (typeof amount !== 'bigint' || amount <= 0n || amount > (isNative ? I64_MAX : U256_MAX)) {
        return fail('INVALID_AMOUNT');
      }
      return {
        family: 'tron',
        chainId,
        asset: contract ?? 'native',
        grossAmount: amount,
        netAmount: amount,
        feeAmount: 0n,
        build(b) {
          if (typeof b !== 'object' || b === null) return fail('INVALID_INPUT');
          const payer = b.payer;
          decodeTronAddress(payer);
          const s = deriveTronStealth(recipientStr, b.rng);
          if (s.stealthAddress === payer) return fail('INVALID_INPUT');
          const expirationMs = b.expirationMs;
          const common = {
            owner: payer,
            refBlock: b.refBlock,
            timestampMs: b.timestampMs,
            ...(expirationMs === undefined ? {} : { expirationMs }),
            memo: s.memo,
          };
          let tx: UnsignedTronTx;
          let fee = 0n;
          if (contract === undefined) {
            tx = buildTrxTransfer({ ...common, to: s.stealthAddress, amountSun: amount });
          } else {
            const feeLimit = b.feeLimitSun;
            if (typeof feeLimit !== 'bigint') return fail('INVALID_INPUT');
            fee = feeLimit;
            tx = buildTrc20Transfer({ ...common, contract, to: s.stealthAddress, amount, feeLimitSun: fee });
          }
          return {
            tx,
            stealthAddress: s.stealthAddress,
            ephemeralPublicKey: s.ephemeralPublicKey,
            viewTag: s.viewTag,
            preview: { from: payer, to: s.stealthAddress, asset: contract ?? 'native', amount, feeLimitSun: fee },
          };
        },
      };
    },
    scan(range, keys, signal) {
      if (rpc === undefined) return fail('UNSUPPORTED');
      if (
        typeof range !== 'object' ||
        range === null ||
        typeof keys !== 'object' ||
        keys === null ||
        typeof signal !== 'object' ||
        signal === null ||
        typeof signal.aborted !== 'boolean'
      ) {
        return fail('INVALID_INPUT');
      }
      const fromBlock = range.fromBlock;
      const toBlock = range.toBlock;
      const viewingSecret = keys.viewingSecret;
      const spendingPublicKey = keys.spendingPublicKey;
      return scanTron(rpc, {
        fromBlock,
        ...(toBlock === undefined ? {} : { toBlock }),
        viewingSecret,
        spendingPublicKey,
        ...(trustedTokens === undefined ? {} : { trustedTokens }),
        signal,
      });
    },
  };
}

