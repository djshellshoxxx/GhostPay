import { POOL_CHAIN_IDS } from '@ghostpay/pool-sdk';
import { getAddress, type Address } from 'viem';

/** One pool the relayer serves. */
export interface PoolEntry {
  readonly chainId: number;
  readonly pool: Address;
  /** Fee conversion: fee-asset units per 1 wei of gas cost, as `num/den`. Native pools: 1/1. */
  readonly rate: { readonly num: bigint; readonly den: bigint };
  /**
   * Operator-set L1 data fee allowance per withdraw, wei (default 0). Required (> 0) on OP-stack chains
   * ({@link OP_STACK_CHAIN_IDS}), where the sender also pays an L1 data fee that `gasUsed * gasPrice` leaves out.
   * Added to the quote and to the loss reservation; the receipt's real L1 fee is what the loss budget settles.
   */
  readonly l1FeeWei?: bigint;
}

/** Allowlisted chains that charge an L1 data fee on top of L2 gas (OP stack: Base Sepolia). */
export const OP_STACK_CHAIN_IDS: readonly number[] = Object.freeze([84532]);

/** Relayer configuration (no secrets: the signing key is held by the {@link ChainPort}). */
export interface RelayerConfig {
  readonly pools: readonly PoolEntry[];
  readonly feeTo: Address;
  /** Cap on the fee the relayer accepts, bps of the withdrawn value (pool max is 1000). */
  readonly maxFeeBps: number;
  /** Margin over gas cost in the quote, bps. */
  readonly marginBps: number;
  /** A relayed fee may be this many bps below the current quote (price drift between quote and relay). */
  readonly slackBps: number;
  /** Gas used for the withdraw, for quoting. */
  readonly gasEstimate: bigint;
  /** Largest send gas limit (simulated estimate plus margin) the relayer accepts, bps of `gasEstimate`. Bounds what a recipient can make the relayer pay beyond the fee. */
  readonly gasCapBps: number;
  /** Refuse to quote or send above this gas price (wei). */
  readonly maxGasPrice: bigint;
  readonly quoteTtlSeconds: number;
  /** A request whose deadline is closer than this is refused. */
  readonly minDeadlineSeconds: number;
  readonly allowedOrigins: readonly string[];
  readonly host: string;
  readonly port: number;
  readonly trustedProxies: readonly string[];
  readonly version: string;
  /**
   * Loss budget (unreimbursed gas), wei per one-hour window: limit per source (client network bucket, its abuse group,
   * note nullifier, recipient). Also bounds the gas price the relayer quotes at: one worst-case send
   * (`gasEstimate * gasCapBps` gas plus `l1FeeWei`) must fit in it.
   */
  readonly lossPerKeyWei: bigint;
  /** Loss budget across all sources, wei per window; a quarter of it is kept for sources with no loss yet. */
  readonly lossGlobalWei: bigint;
}

/** Defaults. */
export const DEFAULTS = Object.freeze({
  maxFeeBps: 500,
  marginBps: 2000,
  slackBps: 1000,
  gasEstimate: 600_000n,
  gasCapBps: 15_000,
  maxGasPrice: 200_000_000_000n,
  quoteTtlSeconds: 600,
  minDeadlineSeconds: 60,
  host: '127.0.0.1',
  port: 8788,
  version: '0.1.0',
  lossPerKeyWei: 10n ** 16n,
  lossGlobalWei: 10n ** 17n,
});

/**
 * Validates and normalises a config.
 *
 * @throws Error on any invalid field, any chain outside {31337, 11155111, 84532}, an OP-stack pool without an
 *   `l1FeeWei` allowance, or a per-key loss limit that cannot cover one worst-case withdraw.
 */
export function buildConfig(c: Partial<RelayerConfig> & Pick<RelayerConfig, 'pools' | 'feeTo'>): RelayerConfig {
  const cfg: RelayerConfig = {
    ...DEFAULTS,
    allowedOrigins: [],
    trustedProxies: [],
    ...c,
    feeTo: getAddress(c.feeTo),
    pools: c.pools.map((p) => ({ ...p, pool: getAddress(p.pool) })),
  };
  if (cfg.pools.length === 0) throw new Error('config: no pools');
  const seen = new Set<string>();
  for (const p of cfg.pools) {
    if (!POOL_CHAIN_IDS.includes(p.chainId)) throw new Error(`config: chain ${String(p.chainId)} is not a supported testnet`);
    if (p.rate.num <= 0n || p.rate.den <= 0n) throw new Error('config: rate must be positive');
    if (p.l1FeeWei !== undefined && p.l1FeeWei < 0n) throw new Error('config: l1FeeWei must be >= 0');
    // Fail closed: without an L1 data fee allowance an OP-stack relay is under-quoted and under-reserved (relayer-4).
    if (OP_STACK_CHAIN_IDS.includes(p.chainId) && (p.l1FeeWei ?? 0n) <= 0n) {
      throw new Error(`config: chain ${String(p.chainId)} is OP-stack and needs l1FeeWei > 0 (L1 data fee allowance per withdraw, wei)`);
    }
    const k = `${String(p.chainId)}:${p.pool}`;
    if (seen.has(k)) throw new Error('config: duplicate pool');
    seen.add(k);
  }
  if (!Number.isInteger(cfg.maxFeeBps) || cfg.maxFeeBps < 0 || cfg.maxFeeBps > 1000) throw new Error('config: maxFeeBps must be 0..1000');
  if (!Number.isInteger(cfg.marginBps) || cfg.marginBps < 0 || cfg.marginBps > 10_000) throw new Error('config: marginBps must be 0..10000');
  if (!Number.isInteger(cfg.slackBps) || cfg.slackBps < 0 || cfg.slackBps > 5000) throw new Error('config: slackBps must be 0..5000');
  if (cfg.gasEstimate <= 0n || cfg.maxGasPrice <= 0n) throw new Error('config: gas values must be positive');
  if (!Number.isInteger(cfg.gasCapBps) || cfg.gasCapBps < 10_000 || cfg.gasCapBps > 100_000) throw new Error('config: gasCapBps must be 10000..100000');
  if (cfg.lossPerKeyWei <= 0n) throw new Error('config: lossPerKeyWei must be positive');
  if (cfg.lossGlobalWei < cfg.lossPerKeyWei) throw new Error('config: lossGlobalWei must be >= lossPerKeyWei');
  // A clean client must be able to reserve one worst-case send at some gas price, or nothing is relayable (relayer-2).
  const maxSendGas = (cfg.gasEstimate * BigInt(cfg.gasCapBps)) / 10_000n;
  for (const p of cfg.pools) {
    if (maxSendGas + (p.l1FeeWei ?? 0n) > cfg.lossPerKeyWei) throw new Error('config: lossPerKeyWei cannot cover one worst-case withdraw');
  }
  if (!Number.isInteger(cfg.quoteTtlSeconds) || cfg.quoteTtlSeconds < 1) throw new Error('config: quoteTtlSeconds must be >= 1');
  if (!Number.isInteger(cfg.minDeadlineSeconds) || cfg.minDeadlineSeconds < 0 || cfg.minDeadlineSeconds > cfg.quoteTtlSeconds) throw new Error('config: minDeadlineSeconds must be 0..quoteTtlSeconds');
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new Error('config: port out of range');
  return Object.freeze(cfg);
}
