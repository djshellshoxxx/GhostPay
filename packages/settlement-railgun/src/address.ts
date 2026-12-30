import { bech32m } from '@scure/base';
import { rgFail } from './errors.js';
import { SNARK_SCALAR_FIELD, type Hex } from './util.js';

/**
 * RAILGUN 0zk address layout (engine 9.9.1 `key-derivation/bech32.js`): bech32m, prefix `0zk`, length limit 127,
 * 73 data bytes = version (1, must be 1) | masterPublicKey (32) | networkID XOR "railgun" (8) | viewingPublicKey (32).
 * networkID `ffffffffffffffff` means "all chains"; otherwise byte 0 is the chain type and bytes 1..7 the chain id.
 * Decoded with the same `@scure/base` version the engine uses (1.2.6). No hashing or curve arithmetic happens here.
 */
export const RAILGUN_ADDRESS_LIMIT = 127;
const RAILGUN_XOR = new TextEncoder().encode('railgun');

export interface RailgunAddressData {
  readonly version: 1;
  /** Field element the receiver's note public keys are derived from. */
  readonly masterPublicKey: bigint;
  readonly viewingPublicKey: Hex;
  /** `'all'` or an EVM chain (type 0). */
  readonly chain: 'all' | { readonly type: number; readonly id: number };
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** @throws RailgunSettlementError ADDRESS_INVALID (never echoes the address). */
export function decodeRailgunAddress(address: unknown): RailgunAddressData {
  if (typeof address !== 'string' || address.length > RAILGUN_ADDRESS_LIMIT || !/^0zk1[02-9ac-hj-np-z]+$/.test(address)) {
    return rgFail('ADDRESS_INVALID', 'not a lowercase 0zk bech32m address');
  }
  let data: Uint8Array;
  try {
    const decoded = bech32m.decode(address as `0zk1${string}`, RAILGUN_ADDRESS_LIMIT);
    if (decoded.prefix !== '0zk') return rgFail('ADDRESS_INVALID', 'wrong address prefix');
    data = bech32m.fromWords(decoded.words);
  } catch {
    return rgFail('ADDRESS_INVALID', 'address checksum or encoding is invalid');
  }
  if (data.length !== 73 || data[0] !== 1) rgFail('ADDRESS_INVALID', 'unsupported address version or length');
  const masterPublicKey = BigInt(`0x${hex(data.slice(1, 33))}`);
  if (masterPublicKey === 0n || masterPublicKey >= SNARK_SCALAR_FIELD) rgFail('ADDRESS_INVALID', 'master public key is not a field element');
  const network = data.slice(33, 41).map((b, i) => (i < RAILGUN_XOR.length ? b ^ (RAILGUN_XOR[i] as number) : b));
  const viewingPublicKey: Hex = `0x${hex(data.slice(41, 73))}`;
  if (network.every((b) => b === 0xff)) return Object.freeze({ version: 1, masterPublicKey, viewingPublicKey, chain: 'all' });
  const id = Number(BigInt(`0x${hex(network.slice(1))}`));
  return Object.freeze({ version: 1, masterPublicKey, viewingPublicKey, chain: Object.freeze({ type: network[0] as number, id }) });
}

/**
 * Decodes and binds the address to an EVM chain: an all-chains address or one encoded for exactly `chainId`.
 * @throws RailgunSettlementError ADDRESS_INVALID.
 */
export function decodeRailgunAddressFor(address: unknown, chainId: number): RailgunAddressData {
  const a = decodeRailgunAddress(address);
  if (a.chain !== 'all' && (a.chain.type !== 0 || a.chain.id !== chainId)) rgFail('ADDRESS_INVALID', 'address is encoded for another network');
  return a;
}

/** @returns Whether `v` is syntactically a 0zk address (no checksum check). */
export const looksLikeRailgunAddress = (v: unknown): v is string => typeof v === 'string' && v.startsWith('0zk1');
