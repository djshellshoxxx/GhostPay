import { MetadataHardeningError } from './errors.js';
import { isLoopbackHost } from './validate.js';

export { MetadataHardeningError, type MhErrorCode } from './errors.js';

/** @internal Throws an INVALID_INPUT error unless `ok`. */
export function requireInput(ok: boolean, message: string): asserts ok {
  if (!ok) throw new MetadataHardeningError('INVALID_INPUT', typeof message === 'string' ? message : 'invalid input');
}

/**
 * EVM chains this package works on: anvil, Ethereum Sepolia, Base Sepolia.
 * Frozen: a runtime `push` must not be able to enable another chain.
 */
export const TESTNET_CHAIN_IDS: readonly number[] = Object.freeze([31337, 11155111, 84532]);

/** Bitcoin networks this package works on (frozen). */
export const BTC_TESTNETS = Object.freeze(['testnet', 'signet', 'regtest'] as const);
/** A permitted Bitcoin network name. */
export type BtcNetwork = (typeof BTC_TESTNETS)[number];

/**
 * Testnet-only guard for EVM chain ids.
 *
 * @param chainId Candidate chain id.
 * @throws {MetadataHardeningError} `UNSUPPORTED_CHAIN` unless 31337, 11155111 or 84532.
 * @security Mainnet use is refused at every entry point that takes a chain.
 */
export function assertTestnetChain(chainId: number): void {
  if (!Number.isInteger(chainId) || !TESTNET_CHAIN_IDS.includes(chainId)) {
    throw new MetadataHardeningError('UNSUPPORTED_CHAIN', 'chain is not a supported testnet');
  }
}

/**
 * Testnet-only guard for Bitcoin networks.
 *
 * @param network Candidate network name.
 * @throws {MetadataHardeningError} `UNSUPPORTED_NETWORK` unless testnet, signet or regtest.
 */
export function assertBtcTestnet(network: string): asserts network is BtcNetwork {
  if (!(BTC_TESTNETS as readonly string[]).includes(network)) {
    throw new MetadataHardeningError('UNSUPPORTED_NETWORK', 'bitcoin network is not a supported testnet');
  }
}

/** Minimal random source: `crypto` or a deterministic test double. */
export type RandomSource = Pick<Crypto, 'getRandomValues'>;

/** A draw of at least this many bytes that comes back exactly as pre-filled is refused (2^-128 for a working CSPRNG). */
const UNFILLED_CHECK_BYTES = 16;

/**
 * @internal Resolves the injected or global CSPRNG, checking every draw against the Web Crypto
 * contract: `getRandomValues(buf)` must fill `buf` in place and return that same object, else
 * `INVALID_INPUT`. `getRandomValues` is read once and called on its source. `buf` is pre-filled
 * with 0xff, so a source that never writes is refused for a draw of 16 bytes or more and makes
 * {@link randomBelow}'s rejection sampling fail for any bound that is not a power of two; a shorter
 * draw for a power-of-two bound from such a source cannot be told from a real one.
 */
export function resolveRng(rng?: RandomSource): { getRandomValues(array: Uint8Array): Uint8Array } {
  const r = rng ?? (globalThis as { crypto?: RandomSource }).crypto;
  const fill: unknown = typeof r === 'object' && r !== null ? Reflect.get(r, 'getRandomValues') : undefined;
  if (typeof fill !== 'function') throw new MetadataHardeningError('INVALID_INPUT', 'no CSPRNG available');
  return {
    getRandomValues(array: Uint8Array): Uint8Array {
      array.fill(0xff);
      if (Reflect.apply(fill, r, [array]) !== array) {
        throw new MetadataHardeningError('INVALID_INPUT', 'random source must fill and return the given array');
      }
      if (array.length >= UNFILLED_CHECK_BYTES && array.every((b) => b === 0xff)) {
        throw new MetadataHardeningError('INVALID_INPUT', 'random source left the array unfilled');
      }
      return array;
    },
  };
}

/**
 * Uniform integer in [0, n) by rejection sampling (no modular bias).
 *
 * @param n Exclusive upper bound, 1 <= n <= 2^256 (EVM uint256-sized noise range).
 * @param rng Optional source; production callers omit it.
 * @security Uses `crypto.getRandomValues` only. Math.random is never used.
 */
export function randomBelow(n: bigint, rng?: RandomSource): bigint {
  requireInput(typeof n === 'bigint' && n >= 1n && n <= 1n << 256n, 'bound out of range');
  if (n === 1n) return 0n;
  const source = resolveRng(rng);
  const bits = (n - 1n).toString(2).length;
  const bytes = Math.ceil(bits / 8);
  const mask = (1n << BigInt(bits)) - 1n;
  const buf = new Uint8Array(bytes);
  for (let attempt = 0; attempt < 256; attempt++) {
    source.getRandomValues(buf);
    let v = 0n;
    for (const b of buf) v = (v << 8n) | BigInt(b);
    v &= mask;
    if (v < n) return v;
  }
  throw new MetadataHardeningError('INVALID_INPUT', 'random source failed rejection sampling');
}

/** Uniform integer in [0, n) as a number. `n` must be a safe integer, 1 <= n <= Number.MAX_SAFE_INTEGER (2^53 - 1). */
export function randomInt(n: number, rng?: RandomSource): number {
  requireInput(Number.isSafeInteger(n) && n >= 1, 'bound out of range');
  return Number(randomBelow(BigInt(n), rng));
}

/**
 * Unbiased Fisher-Yates shuffle; returns a new array.
 *
 * @param items Input items (not mutated).
 * @param rng Optional random source.
 */
export function shuffle<T>(items: readonly T[], rng?: RandomSource): T[] {
  const list: readonly T[] = items; // `Array.isArray` below would narrow `items` to `any[]`
  requireInput(Array.isArray(items), 'items must be an array');
  const out: T[] = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1, rng);
    const a = out[i] as T;
    out[i] = out[j] as T;
    out[j] = a;
  }
  return out;
}

/** Longest endpoint URL accepted (RPC URLs with a path-embedded key are far shorter). */
const MAX_ENDPOINT_LENGTH = 2048;

/**
 * Validates an endpoint URL: https, or http only for loopback (anvil); no credentials, no
 * fragment, no query.
 *
 * @param url Candidate URL (must be a string of at most 2048 characters).
 * @returns Normalised origin plus path without trailing slashes.
 * @throws {MetadataHardeningError} `INVALID_INPUT`; the message never contains the URL.
 * @security The path may embed a provider key: treat the return value as a secret and never log it.
 */
export function parseEndpoint(url: string): string {
  if (typeof url !== 'string' || url.length > MAX_ENDPOINT_LENGTH) {
    throw new MetadataHardeningError('INVALID_INPUT', 'endpoint is not a valid URL');
  }
  // Even an empty "?" or "#" is a query/fragment marker the normaliser would silently drop.
  if (url.includes('?') || url.includes('#')) {
    throw new MetadataHardeningError('INVALID_INPUT', 'endpoint must be https, without credentials, query or fragment');
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new MetadataHardeningError('INVALID_INPUT', 'endpoint is not a valid URL');
  }
  const loop = isLoopbackHost(u.hostname);
  const schemeOk = u.protocol === 'https:' || (u.protocol === 'http:' && loop);
  if (!schemeOk || u.username !== '' || u.password !== '' || u.hash !== '' || u.search !== '') {
    throw new MetadataHardeningError('INVALID_INPUT', 'endpoint must be https, without credentials, query or fragment');
  }
  // Index loop, not a regex: `/\/+$/` is quadratic on a long slash run followed by another character.
  let end = u.pathname.length;
  while (end > 0 && u.pathname.charCodeAt(end - 1) === 0x2f) end--;
  return u.origin + u.pathname.slice(0, end);
}
