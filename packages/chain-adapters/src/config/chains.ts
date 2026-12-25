import { fail } from '../errors.js';

/** Static, non-secret description of an EVM chain GhostPay can target. */
export interface ChainConfig {
  /** EIP-155 chain id. */
  readonly chainId: number;
  /** Human-readable name. */
  readonly name: string;
  /** Native currency symbol (the "gas token"). */
  readonly nativeSymbol: string;
  /** Native currency decimals (18 on every listed chain). */
  readonly nativeDecimals: 18;
  readonly testnet: boolean;
  /**
   * Whether the chain may be used. Mainnets stay `false` until a verified
   * deployment manifest exists (FEE_SCHEDULE principle 4, ADR-0007).
   */
  readonly enabled: boolean;
  /**
   * Blocks of depth after which a payment counts as final (`head - block + 1 >= finalityDepth`); also the scanner's
   * replay tail. Rollups count to L1 finality, not to the sequencer's soft confirmation.
   */
  readonly finalityDepth: number;
  /** Maximum block span (inclusive range length) of one `eth_getLogs` request issued by the scanner. */
  readonly getLogsMaxRange: number;
  /** Nominal block time in milliseconds: polling cadence, wait estimates and day-to-block conversions, never a check. */
  readonly blockTimeMs: number;
  /**
   * OP Stack rollup (Base, OP). Every transaction there also pays an L1 data fee (and, since the Isthmus upgrade, an
   * operator fee) on top of `gas * gasPrice`, and the node refuses one whose total cost exceeds the sender's balance.
   * A sender that spends its whole native balance (a direct native sweep) reads these fees from the GasPriceOracle
   * predeploy and keeps them back. Absent on every other chain, including Arbitrum (its gas estimate covers L1 costs).
   */
  readonly opStack?: boolean;
}

const base = { nativeDecimals: 18 } as const;

/**
 * Chain table.
 *
 * Enabled testnets: `finalityDepth` covers the network's documented finality at its current block time (Amoy and Fuji
 * keep older, deeper values), and `getLogsMaxRange` is a span that at least two public operators served. Source, date and
 * derivation per chain: config/evidence-sources.json and config/matrix.json. `blockTimeMs` is the block time measured or
 * documented on 2026-12-24; a network upgrade that shortens it also shortens the time `finalityDepth` stands for, so
 * change both together.
 *
 * Mainnets are disabled and their numbers are NOT checked: do not enable one without the same evidence.
 */
export const CHAINS: readonly ChainConfig[] = Object.freeze([
  { ...base, chainId: 11155111, name: 'Ethereum Sepolia', nativeSymbol: 'ETH', testnet: true, enabled: true, finalityDepth: 128, getLogsMaxRange: 1000, blockTimeMs: 12000 },
  { ...base, chainId: 84532, name: 'Base Sepolia', nativeSymbol: 'ETH', testnet: true, enabled: true, finalityDepth: 10000, getLogsMaxRange: 1000, blockTimeMs: 200, opStack: true },
  { ...base, chainId: 11155420, name: 'OP Sepolia', nativeSymbol: 'ETH', testnet: true, enabled: true, finalityDepth: 1200, getLogsMaxRange: 1000, blockTimeMs: 2000, opStack: true },
  { ...base, chainId: 421614, name: 'Arbitrum Sepolia', nativeSymbol: 'ETH', testnet: true, enabled: true, finalityDepth: 14400, getLogsMaxRange: 1000, blockTimeMs: 250 },
  { ...base, chainId: 80002, name: 'Polygon Amoy', nativeSymbol: 'POL', testnet: true, enabled: true, finalityDepth: 128, getLogsMaxRange: 1000, blockTimeMs: 1000 },
  { ...base, chainId: 97, name: 'BNB Smart Chain Testnet', nativeSymbol: 'tBNB', testnet: true, enabled: true, finalityDepth: 240, getLogsMaxRange: 1000, blockTimeMs: 450 },
  { ...base, chainId: 43113, name: 'Avalanche Fuji', nativeSymbol: 'AVAX', testnet: true, enabled: true, finalityDepth: 12, getLogsMaxRange: 1000, blockTimeMs: 1400 },
  { ...base, chainId: 1, name: 'Ethereum', nativeSymbol: 'ETH', testnet: false, enabled: false, finalityDepth: 64, getLogsMaxRange: 1000, blockTimeMs: 12000 },
  { ...base, chainId: 8453, name: 'Base', nativeSymbol: 'ETH', testnet: false, enabled: false, finalityDepth: 100, getLogsMaxRange: 1000, blockTimeMs: 2000, opStack: true },
  { ...base, chainId: 10, name: 'OP Mainnet', nativeSymbol: 'ETH', testnet: false, enabled: false, finalityDepth: 100, getLogsMaxRange: 1000, blockTimeMs: 2000, opStack: true },
  { ...base, chainId: 42161, name: 'Arbitrum One', nativeSymbol: 'ETH', testnet: false, enabled: false, finalityDepth: 250, getLogsMaxRange: 1000, blockTimeMs: 250 },
  { ...base, chainId: 137, name: 'Polygon PoS', nativeSymbol: 'POL', testnet: false, enabled: false, finalityDepth: 128, getLogsMaxRange: 1000, blockTimeMs: 2000 },
  { ...base, chainId: 56, name: 'BNB Smart Chain', nativeSymbol: 'BNB', testnet: false, enabled: false, finalityDepth: 40, getLogsMaxRange: 1000, blockTimeMs: 750 },
  { ...base, chainId: 43114, name: 'Avalanche C-Chain', nativeSymbol: 'AVAX', testnet: false, enabled: false, finalityDepth: 12, getLogsMaxRange: 1000, blockTimeMs: 2000 },
]);

/**
 * Looks up a chain by id.
 *
 * @param chainId EIP-155 id.
 * @returns The config, or `undefined` for an unknown chain.
 */
export function findChain(chainId: number): ChainConfig | undefined {
  return CHAINS.find((c) => c.chainId === chainId);
}

/**
 * Returns the config of a known AND enabled chain.
 *
 * @param chainId EIP-155 id.
 * @returns The chain config.
 * @throws {ChainAdapterError} `CHAIN_DISABLED` for unknown or disabled chains (fail closed).
 */
export function requireEnabledChain(chainId: number): ChainConfig {
  const c = findChain(chainId);
  if (c === undefined || !c.enabled) return fail('CHAIN_DISABLED', `chain ${String(chainId)} is unknown or disabled`);
  return c;
}
