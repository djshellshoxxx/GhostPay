import { deriveStealthPayment, buildErc20Metadata, buildNativeMetadata, type RandomSource } from '@ghostpay/core-crypto';
import { bytesToHex, decodeAbiParameters, encodeAbiParameters, getAddress, hexToBytes, zeroAddress, type Address, type Hex } from 'viem';
import { fail } from './errors.js';

/** FSL-4/5: a malformed address is `INVALID_INPUT`, not a viem error. */
function addr(x: unknown, name: string): Address {
  try {
    return getAddress(x as string);
  } catch {
    return fail('INVALID_INPUT', `invalid ${name}`);
  }
}
import { assertValue, os2ip } from './field.js';

const ERC20_MARKER = '0xa9059cbb' as const;
const NATIVE_MARKER = '0xeeeeeeee' as const;
const NATIVE_SENTINEL: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

/** Decoded fields from an SP-PAY announcement payload. */
export interface ParsedSpPayAnnounce {
  readonly ephemeralPublicKey: Hex;
  readonly metadata: Hex;
  readonly marker: Hex;
  readonly asset: Address;
  readonly amount: bigint;
}

/**
 * Validates SP-PAY `announce` ABI encoding and metadata layout against contract rules (`_decodeAnnounce`).
 *
 * @throws PoolSdkError `INVALID_INPUT` if malformed, non-canonical, wrong key/metadata length, wrong marker/asset, or amount != expectedNetValue.
 */
export function validateSpPayAnnounce(announce: Hex, expectedNetValue: bigint, expectedAsset?: Address): ParsedSpPayAnnounce {
  assertValue(expectedNetValue, 'netValue');
  const expected = expectedAsset === undefined ? undefined : addr(expectedAsset, 'expected asset');
  if (typeof announce !== 'string' || !announce.startsWith('0x') || announce.length <= 2) {
    fail('INVALID_INPUT', 'invalid SP-PAY announcement');
  }
  let ephemeralPublicKey: Hex;
  let metadata: Hex;
  try {
    const decoded = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], announce);
    ephemeralPublicKey = decoded[0];
    metadata = decoded[1];
  } catch {
    fail('INVALID_INPUT', 'malformed SP-PAY announcement encoding');
  }
  if (encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [ephemeralPublicKey, metadata]).toLowerCase() !== announce.toLowerCase()) {
    fail('INVALID_INPUT', 'non-canonical SP-PAY announcement encoding');
  }
  const keyBytes = hexToBytes(ephemeralPublicKey);
  if (keyBytes.length !== 33 || (keyBytes[0] !== 0x02 && keyBytes[0] !== 0x03)) {
    fail('INVALID_INPUT', 'invalid announcement ephemeral key');
  }
  const metaBytes = hexToBytes(metadata);
  if (metaBytes.length !== 57) fail('INVALID_INPUT', 'invalid announcement metadata length');
  const marker = bytesToHex(metaBytes.slice(1, 5));
  const asset = getAddress(bytesToHex(metaBytes.slice(5, 25)));
  const amount = os2ip(metaBytes.slice(25, 57));
  if (marker === NATIVE_MARKER) {
    if (asset !== NATIVE_SENTINEL) fail('INVALID_INPUT', 'native announcement asset mismatch');
    if (expected !== undefined && expected !== zeroAddress) fail('INVALID_INPUT', 'announcement asset mismatch');
  } else if (marker === ERC20_MARKER) {
    if (asset === zeroAddress || asset === NATIVE_SENTINEL) fail('INVALID_INPUT', 'invalid ERC-20 announcement asset');
    if (expected !== undefined && asset !== expected) fail('INVALID_INPUT', 'announcement asset mismatch');
  } else {
    fail('INVALID_INPUT', 'invalid announcement metadata marker');
  }
  if (amount !== expectedNetValue) fail('INVALID_INPUT', 'announcement amount does not match net withdrawal value');
  return { ephemeralPublicKey, metadata, marker, asset, amount };
}

/**
 * Builds the SP-PAY recipient and `announce` bytes for the seller's stealth meta-address.
 *
 * The pool contract validates the metadata as the router does and emits the ERC-5564 announcement with
 * the pool as `caller`, so the payer address never appears.
 *
 * @param sellerMeta Scheme-1 `st:eth:0x...` meta-address.
 * @param rng Test-only RNG override.
 * @param token ERC-20 address, or the zero address for a native pool.
 * @param netValue Net value delivered to the stealth address (`withdrawnValue - relayerFee`).
 * @throws PoolSdkError `INVALID_INPUT`; core-crypto errors for a bad meta-address.
 * @security The announcement is public: it reveals token, net value and the seller's one-time address.
 */
export function buildSpPayAnnounce(
  sellerMeta: string,
  rng: RandomSource | undefined,
  token: Address,
  netValue: bigint,
): { recipient: Address; announce: Hex } {
  assertValue(netValue, 'netValue');
  const tok = addr(token, 'token');
  const d = deriveStealthPayment(sellerMeta, rng);
  const native = tok === zeroAddress;
  const metadata = native ? buildNativeMetadata(d.viewTag, netValue) : buildErc20Metadata(d.viewTag, tok, netValue);
  /* c8 ignore next */
  if (metadata.length !== 57) fail('INVALID_INPUT', 'metadata length');
  const announce = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [bytesToHex(d.ephemeralPublicKey), bytesToHex(metadata)]);
  return { recipient: d.stealthAddress, announce };
}
