import { fail, type SettlementErrorCode } from './errors.js';
import { denseArray } from './input.js';

/** Local anvil/hardhat chain: the only chain where `synthetic` assets may be used. */
export const LOCAL_CHAIN_ID = 31337;

/** Testnets any policy may allow in this mission: local anvil, Ethereum Sepolia, Base Sepolia. */
export const TESTNET_CHAIN_IDS: readonly number[] = Object.freeze([31337, 11155111, 84532]);

/**
 * Well-known EVM mainnet ids, refused with `MAINNET_REFUSED` even if a caller lists them. The allowlist alone already
 * refuses every other id; this list only gives the stronger, explicit error. Not exhaustive by design.
 */
export const MAINNET_CHAIN_IDS: readonly number[] = Object.freeze([
  1, 10, 25, 56, 100, 130, 137, 146, 250, 324, 1101, 5000, 8453, 34443, 42161, 42170, 42220, 43114, 59144, 81457, 534352, 7777777,
]);

export const UINT120_MAX = (1n << 120n) - 1n;
export const UINT256_MAX = (1n << 256n) - 1n;

export type AssetStatus = 'synthetic' | 'testnet-candidate' | 'owner-approved';
const ASSET_STATUSES: readonly AssetStatus[] = ['synthetic', 'testnet-candidate', 'owner-approved'];

/** One asset a policy allows. `address` is a lowercase 0x address or `'native'`. */
export interface AssetEntry {
  readonly chainId: number;
  readonly address: string;
  readonly decimals: number;
  readonly symbol: string;
  readonly status: AssetStatus;
}

/** Frozen chain + asset allowlist. Build it with {@link createNetworkPolicy} only. */
export interface NetworkPolicy {
  readonly chainIds: readonly number[];
  readonly assets: readonly AssetEntry[];
}

/**
 * Caller-supplied EIP-55 checksum check (e.g. viem `isAddress(a, { strict: true })`). This package hashes nothing
 * itself; without a validator only all-lowercase addresses are accepted.
 */
export type ChecksumValidator = (address: string) => boolean;

/** @returns Whether `chainId` is a listed mainnet. */
export function isMainnet(chainId: unknown): boolean {
  return typeof chainId === 'number' && MAINNET_CHAIN_IDS.includes(chainId);
}

/**
 * @param chainId Candidate chain id.
 * @param allowlist Allowed ids (default {@link TESTNET_CHAIN_IDS}).
 * @throws SettlementError MAINNET_REFUSED for listed mainnets, CHAIN_NOT_ALLOWED for anything else not allowlisted.
 */
export function assertChainAllowed(chainId: unknown, allowlist: readonly number[] = TESTNET_CHAIN_IDS): number {
  if (isMainnet(chainId)) fail('MAINNET_REFUSED', `chain ${String(chainId)} is a mainnet; refused in this mission`);
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0 || !TESTNET_CHAIN_IDS.includes(chainId) || !allowlist.includes(chainId)) {
    fail('CHAIN_NOT_ALLOWED', 'chain is not an allowlisted testnet');
  }
  return chainId;
}

function canon(address: unknown, checksum: ChecksumValidator | undefined, code: SettlementErrorCode, what: string): string {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) return fail(code, `${what} is not 0x + 40 hex`);
  const lower = address.toLowerCase();
  if (lower === '0x' + '0'.repeat(40)) fail(code, `zero address is not a usable ${what}`);
  if (address !== lower) {
    let ok: boolean;
    try {
      ok = checksum !== undefined && checksum(address) === true;
    } catch {
      ok = false;
    }
    if (!ok) fail(code, `mixed-case ${what} without a valid checksum`);
  }
  return lower;
}

/**
 * Format check only: `0x` + 40 hex. Lowercase is canonical. Any other casing needs `checksum` to return `true`.
 * @returns Lowercase address, or `'native'`.
 * @throws SettlementError ASSET_INVALID.
 */
export function canonicalAddress(address: unknown, checksum?: ChecksumValidator): string {
  if (address === 'native') return 'native';
  return canon(address, checksum, 'ASSET_INVALID', 'asset address');
}

/**
 * Recipient form of {@link canonicalAddress} (R1, W3-D10): the same format and checksum rules, but `'native'`, the zero
 * address and malformed input are refused with RECIPIENT_INVALID, not an asset code.
 * @returns Lowercase 0x address.
 * @throws SettlementError RECIPIENT_INVALID.
 */
export function canonicalRecipientAddress(address: unknown, checksum?: ChecksumValidator): string {
  return canon(address, checksum, 'RECIPIENT_INVALID', 'recipient address');
}

function assetEntry(raw: unknown, checksum?: ChecksumValidator): AssetEntry {
  if (typeof raw !== 'object' || raw === null) return fail('ASSET_INVALID', 'asset must be an object');
  const a = raw as Record<string, unknown>;
  const { chainId, decimals, symbol, status } = a;
  if (typeof chainId !== 'number') return fail('ASSET_INVALID', 'asset chainId must be a number');
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) fail('ASSET_INVALID', 'decimals must be an integer 0..36');
  if (typeof symbol !== 'string' || !/^[A-Za-z0-9.-]{1,16}$/.test(symbol)) fail('ASSET_INVALID', 'symbol must be 1..16 of [A-Za-z0-9.-]');
  if (!ASSET_STATUSES.includes(status as AssetStatus)) fail('ASSET_INVALID', 'unknown asset status');
  return Object.freeze({ chainId, address: canonicalAddress(a['address'], checksum), decimals, symbol, status: status as AssetStatus });
}

/**
 * Validates and freezes a chain + asset allowlist.
 * @throws SettlementError INVALID_INPUT, MAINNET_REFUSED, CHAIN_NOT_ALLOWED, ASSET_INVALID, ASSET_CHAIN_MISMATCH.
 */
export function createNetworkPolicy(input: { readonly chainIds: readonly number[]; readonly assets: readonly AssetEntry[] }, checksum?: ChecksumValidator): NetworkPolicy {
  if (typeof input !== 'object' || input === null) return fail('INVALID_INPUT', 'policy needs chainIds and assets arrays');
  const rawChains = denseArray(input.chainIds, 'chainIds');
  const rawAssets = denseArray(input.assets, 'assets');
  if (rawChains.length === 0 || new Set(rawChains).size !== rawChains.length) fail('INVALID_INPUT', 'chainIds must be non-empty and unique');
  const chainIds = Object.freeze(rawChains.map((c) => assertChainAllowed(c)));
  const seen = new Set<string>();
  const assets = rawAssets.map((raw) => {
    const a = assetEntry(raw, checksum);
    if (!chainIds.includes(a.chainId)) fail('ASSET_CHAIN_MISMATCH', 'asset chain is not in the policy');
    const key = `${String(a.chainId)}:${a.address}`;
    if (seen.has(key)) fail('ASSET_INVALID', 'duplicate asset entry');
    seen.add(key);
    return a;
  });
  return Object.freeze({ chainIds, assets: Object.freeze(assets) });
}

/**
 * Resolves `address` on `chainId` and refuses network/asset/provider confusion.
 * @throws SettlementError MAINNET_REFUSED, CHAIN_NOT_ALLOWED, PROVIDER_CHAIN_UNSUPPORTED, ASSET_INVALID, ASSET_UNKNOWN,
 *   ASSET_CHAIN_MISMATCH, ASSET_NOT_APPROVED (non-local chain and status other than `owner-approved`).
 */
export function resolveAsset(
  policy: NetworkPolicy,
  provider: { readonly chainIds: readonly number[] },
  chainId: number,
  address: string,
  checksum?: ChecksumValidator,
): AssetEntry {
  assertChainAllowed(chainId, policy.chainIds);
  if (!provider.chainIds.includes(chainId)) fail('PROVIDER_CHAIN_UNSUPPORTED', `provider does not support chain ${String(chainId)}`);
  const canon = canonicalAddress(address, checksum);
  const entry = policy.assets.find((a) => a.chainId === chainId && a.address === canon);
  if (entry === undefined) {
    if (policy.assets.some((a) => a.address === canon)) fail('ASSET_CHAIN_MISMATCH', 'asset belongs to another chain');
    return fail('ASSET_UNKNOWN', 'asset is not in the policy');
  }
  if (chainId !== LOCAL_CHAIN_ID && entry.status !== 'owner-approved') fail('ASSET_NOT_APPROVED', 'asset needs owner approval on this chain');
  return entry;
}

const MAX_AMOUNT_TEXT = 100;

function assertDecimals(decimals: number): void {
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) fail('INVALID_INPUT', 'decimals must be an integer 0..36');
}

/**
 * Exact decimal text to base units. Grammar: `(0|[1-9][0-9]*)(\.[0-9]+)?`, ASCII only, at most `decimals` fraction
 * digits (never rounds), at most 100 characters.
 * @throws SettlementError AMOUNT_INVALID, INVALID_INPUT (bad decimals).
 */
export function parseAmount(text: string, decimals: number): bigint {
  assertDecimals(decimals);
  if (typeof text !== 'string' || text.length > MAX_AMOUNT_TEXT) return fail('AMOUNT_INVALID', 'amount is malformed');
  const m = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(text);
  if (m === null) return fail('AMOUNT_INVALID', 'amount is malformed');
  const frac = m[2] ?? '';
  if (frac.length > decimals) fail('AMOUNT_INVALID', 'amount has more fraction digits than the asset');
  return BigInt((m[1] ?? '0') + frac.padEnd(decimals, '0'));
}

/**
 * Base units to canonical decimal text (no trailing zeros, no trailing dot).
 * @throws SettlementError AMOUNT_INVALID (not a non-negative bigint), INVALID_INPUT (bad decimals).
 */
export function formatAmount(units: bigint, decimals: number): string {
  assertDecimals(decimals);
  if (typeof units !== 'bigint' || units < 0n) return fail('AMOUNT_INVALID', 'amount must be a non-negative bigint');
  const s = units.toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  // Linear trailing-zero trim (no backtracking regex; CodeQL js/polynomial-redos).
  const rawFrac = s.slice(s.length - decimals);
  let end = rawFrac.length;
  while (end > 0 && rawFrac.charCodeAt(end - 1) === 48) end--;
  const frac = rawFrac.slice(0, end);
  return frac === '' ? int : `${int}.${frac}`;
}

/**
 * @param max Provider bound, 1..2^256-1 (RAILGUN notes: {@link UINT120_MAX}).
 * @throws SettlementError AMOUNT_INVALID, AMOUNT_OUT_OF_BOUNDS (zero, negative, above `max`), INVALID_INPUT (bad `max`).
 */
export function assertAmountInBounds(units: bigint, max: bigint): bigint {
  if (typeof max !== 'bigint' || max <= 0n || max > UINT256_MAX) fail('INVALID_INPUT', 'amount bound must be 1..2^256-1');
  if (typeof units !== 'bigint') return fail('AMOUNT_INVALID', 'amount must be a bigint');
  if (units <= 0n || units > max) fail('AMOUNT_OUT_OF_BOUNDS', 'amount must be positive and within the provider bound');
  return units;
}
