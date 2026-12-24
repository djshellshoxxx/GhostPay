import { bytesToNumberBE } from '@noble/curves/utils.js';
import { bip32Derive, HARDENED_OFFSET } from './bip32.js';
import { compress, mulG } from './ecc.js';
import { fail } from './errors.js';
import { snapshotBytes, snapshotScalar } from './guards.js';
import { defineChainParams, type ChainParams } from './params.js';
import { randomScalar, resolveRng, type RandomSource } from './rng.js';
import { wrapSecret, zeroize, type CompressedPoint, type SecretScalar } from './secret.js';

/** Scan and spend key pairs of a silent payment receiver. */
export interface SilentPaymentKeys {
  /** `b_scan`: may be given to a scanning service only by explicit, labelled user choice. */
  readonly scanSecret: SecretScalar;
  /** `b_spend`: never leaves the signing device. */
  readonly spendSecret: SecretScalar;
  /** `B_scan`. */
  readonly scanPublicKey: CompressedPoint;
  /** `B_spend`. */
  readonly spendPublicKey: CompressedPoint;
}

/** @internal Public key of a validated secret. */
export function publicKeyOf(secret: SecretScalar): CompressedPoint {
  const copy = snapshotScalar(secret, 'INVALID_SCALAR');
  try {
    return compress(mulG(bytesToNumberBE(copy)));
  } finally {
    zeroize(copy);
  }
}

/** Builds {@link SilentPaymentKeys} from two existing secrets (they must differ). */
export function keysFromSecrets(scanSecret: SecretScalar, spendSecret: SecretScalar): SilentPaymentKeys {
  const scanCopy = snapshotScalar(scanSecret, 'INVALID_SCALAR');
  let spendCopy: Uint8Array | undefined;
  try {
    spendCopy = snapshotScalar(spendSecret, 'INVALID_SCALAR');
    const scanVal = bytesToNumberBE(scanCopy);
    const spendVal = bytesToNumberBE(spendCopy);
    if (scanVal === spendVal) return fail('INVALID_SCALAR');
    return {
      scanSecret: wrapSecret(scanCopy),
      spendSecret: wrapSecret(spendCopy),
      scanPublicKey: compress(mulG(scanVal)),
      spendPublicKey: compress(mulG(spendVal)),
    };
  } finally {
    if (spendCopy !== undefined) zeroize(spendCopy);
    zeroize(scanCopy);
  }
}

/**
 * Generates fresh scan and spend keys from the CSPRNG.
 *
 * @remarks Both scalars come from rejection sampling in [1, n-1] (no modular bias). The two
 * keys are independent and never equal. Keys are chain-agnostic; the chain only matters when
 * an address is encoded.
 *
 * @param rng Optional injected randomness (tests only).
 * @returns New keys.
 * @throws {BtcFamilyError} `RNG_UNAVAILABLE`, `RNG_FAILURE`.
 * @security The result holds secrets; persist them only encrypted. No constant-time guarantee.
 */
export function generateKeys(rng?: RandomSource): SilentPaymentKeys {
  const source = resolveRng(rng);
  const scan = randomScalar(source);
  try {
    const scanVal = bytesToNumberBE(scan);
    for (let i = 0; i < 4; i++) {
      const spend = randomScalar(source);
      try {
        if (bytesToNumberBE(spend) !== scanVal) return keysFromSecrets(scan, spend);
      } finally {
        zeroize(spend);
      }
    }
    return fail('RNG_FAILURE');
  } finally {
    zeroize(scan);
  }
}

/**
 * Derives keys by BIP-32 from a seed using the BIP-352 paths
 * `m/352'/coinType'/account'/1'/0` (scan) and `m/352'/coinType'/account'/0'/0` (spend), where
 * `coinType` is `params.coinType`.
 *
 * @remarks Only the final `/0` step is non-hardened, exactly as BIP-352 specifies. For chains
 * other than Bitcoin the path is this package's extrapolation (BIP-352 fixes it for Bitcoin only).
 *
 * @param params Chain parameters (coin type).
 * @param seed 16 to 64 byte BIP-32 seed.
 * @param account Hardened account index, 0 to 2^31-1. Default 0.
 * @returns Keys.
 * @throws {BtcFamilyError} `INVALID_SEED`, `INVALID_INPUT`, `INVALID_PARAMS`, `DERIVATION_FAILED`.
 * @security The seed is the root secret; zeroize it after use. No constant-time guarantee.
 */
export function keysFromSeed(params: ChainParams, seed: Uint8Array, account = 0): SilentPaymentKeys {
  const chain = defineChainParams(params);
  if (typeof account !== 'number' || !Number.isInteger(account) || account < 0 || account >= HARDENED_OFFSET) {
    return fail('INVALID_INPUT');
  }
  const seedCopy = snapshotBytes(seed, 16, 64, 'INVALID_SEED');
  let scan: ReturnType<typeof bip32Derive> | undefined;
  let spend: ReturnType<typeof bip32Derive> | undefined;
  try {
    const base = [352 + HARDENED_OFFSET, chain.coinType + HARDENED_OFFSET, account + HARDENED_OFFSET];
    scan = bip32Derive(seedCopy, [...base, 1 + HARDENED_OFFSET, 0]);
    spend = bip32Derive(seedCopy, [...base, HARDENED_OFFSET, 0]);
    return keysFromSecrets(scan.privateKey, spend.privateKey);
  } finally {
    if (spend !== undefined) zeroize(spend.privateKey, spend.chainCode);
    if (scan !== undefined) zeroize(scan.privateKey, scan.chainCode);
    zeroize(seedCopy);
  }
}
