import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  checkAnnouncement,
  deriveStealthPayment,
  deriveStealthSecret,
  parseCompressedPoint,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
  type CompressedPoint,
  type RandomSource,
  type SecretScalar,
  type StealthKeySet,
} from '@ghostpay/core-crypto';
import { evmToTronAddress, tronAddressFromPublicKey, tronToEvmAddress, type TronAddress } from './address.js';
import { fail } from './errors.js';
import { buildTronAnnouncementMemo, toSchemeOneMetaAddress } from './meta.js';

/** Sender-side result; all fields are public data. */
export interface TronStealthPayment {
  /** One-time Tron address (base58check). */
  readonly stealthAddress: TronAddress;
  /** 33-byte compressed ephemeral public key R. */
  readonly ephemeralPublicKey: CompressedPoint;
  /** One-byte scheme-1 view tag. */
  readonly viewTag: Uint8Array;
  /** Bytes that must begin announcement metadata. */
  readonly metadataPrefix: Uint8Array;
  /** 38-byte `raw_data.data` memo `"GPT1" || R || viewTag`, the announcement the web scanner reads. */
  readonly memo: Uint8Array;
}

/** Announcement fields; address is a Tron address (base58check or `41…` hex). */
export interface TronAnnouncement {
  readonly schemeId?: bigint;
  readonly stealthAddress: string;
  /** 33-byte compressed key, 0x-hex. */
  readonly ephemeralPublicKey: string;
  /** 0x-hex metadata; byte 0 is the view tag. */
  readonly metadata: string;
}

/** Result of {@link checkTronAnnouncement}. */
export type TronAnnouncementCheck =
  { readonly matches: false } | { readonly matches: true; readonly stealthAddress: TronAddress };

/**
 * Derives a one-time Tron address from an `st:trx:0x` meta-address (ADR-0019, as `@ghostpay/tron-adapter`).
 *
 * @remarks Thin wrapper over core-crypto `deriveStealthPayment`: the stealth
 * public key and its keccak256 address payload are identical for EVM and Tron,
 * only the 0x41 prefix and base58check presentation differ. The result equals
 * `@ghostpay/tron-adapter` `deriveTronStealth` for the same randomness, memo included.
 *
 * @param metaAddress `st:trx:0x` meta-address (`st:eth:0x` is refused with `LEGACY_META_ADDRESS`).
 * @param rng Test-only randomness injection.
 * @returns Public derivation result.
 * @throws {TronError} `INVALID_META_ADDRESS`, `LEGACY_META_ADDRESS`.
 * @throws {GhostPayCryptoError} From core-crypto (RNG, zero hash).
 * @security Ephemeral scalar handling is core-crypto's; nothing secret is returned.
 * @security WARNING: do not combine the returned address with `buildTrc20TransferRequest` to send funds. That
 * composes a transfer with no announcement memo bound to the same transaction, which the recipient cannot
 * discover; the adapter blocks exactly this with `MEMO_NOT_BOUND` (ADR-0019). Testnet proof of concept only.
 */
export function deriveTronStealthPayment(metaAddress: string, rng?: RandomSource): TronStealthPayment {
  const p = deriveStealthPayment(toSchemeOneMetaAddress(metaAddress), rng);
  return {
    stealthAddress: evmToTronAddress(p.stealthAddress),
    ephemeralPublicKey: p.ephemeralPublicKey,
    viewTag: p.viewTag,
    metadataPrefix: p.metadataPrefix,
    memo: buildTronAnnouncementMemo(p.ephemeralPublicKey, p.viewTag[0] as number),
  };
}

/**
 * Checks whether an announcement pays the viewing key holder.
 *
 * @remarks Malformed announcements (including an invalid Tron address) yield
 * `{ matches: false }` and never throw, matching core-crypto semantics.
 *
 * @param announcement Announcement with a Tron stealth address.
 * @param viewingSecret Viewing scalar.
 * @param spendingPublicKey Spending public key.
 * @returns Match result with the canonical Tron address.
 * @throws {GhostPayCryptoError} For invalid key arguments.
 * @security The view tag leaks one byte of the shared-secret hash by design.
 */
export function checkTronAnnouncement(
  announcement: TronAnnouncement,
  viewingSecret: SecretScalar,
  spendingPublicKey: CompressedPoint,
): TronAnnouncementCheck {
  const safeSpend = parseCompressedPoint(spendingPublicKey);
  const revealed = unsafeRevealSecret(viewingSecret);
  let safeViewing: SecretScalar;
  try {
    safeViewing = secretScalarFromBytes(revealed);
  } finally {
    zeroize(revealed);
  }
  try {
    if (typeof announcement !== 'object' || announcement === null) return { matches: false };
    const schemeId = announcement.schemeId;
    const stealthAddress = announcement.stealthAddress;
    const ephemeralPublicKey = announcement.ephemeralPublicKey;
    const metadata = announcement.metadata;
    let evm: string;
    try {
      evm = tronToEvmAddress(stealthAddress);
    } catch {
      return { matches: false };
    }
    const res = checkAnnouncement(
      {
        ...(schemeId === undefined ? {} : { schemeId }),
        stealthAddress: evm,
        ephemeralPublicKey,
        metadata,
      },
      safeViewing,
      safeSpend,
    );
    if (!res.matches) return { matches: false };
    return { matches: true, stealthAddress: evmToTronAddress(res.stealthAddress) };
  } finally {
    zeroize(safeViewing);
  }
}

/**
 * Derives the one-time private key for a matched Tron announcement.
 *
 * @param announcement Announcement (Tron address form).
 * @param keys Viewing and spending secrets.
 * @returns Redacting secret scalar, verified against the announced address.
 * @throws {TronError} `INVALID_*` if the announced address is not a valid Tron address.
 * @throws {GhostPayCryptoError} From core-crypto (tag/address mismatch, etc.).
 * @security Output is a spendable private key: never log or transmit; zeroize after use.
 */
export function deriveTronStealthSecret(
  announcement: TronAnnouncement,
  keys: Pick<StealthKeySet, 'viewingSecret' | 'spendingSecret'>,
): SecretScalar {
  if (typeof announcement !== 'object' || announcement === null || typeof keys !== 'object' || keys === null) {
    return fail('INVALID_INPUT');
  }
  const schemeId = announcement.schemeId;
  const stealthAddress = announcement.stealthAddress;
  const ephemeralPublicKey = announcement.ephemeralPublicKey;
  const metadata = announcement.metadata;
  return deriveStealthSecret(
    {
      ...(schemeId === undefined ? {} : { schemeId }),
      stealthAddress: tronToEvmAddress(stealthAddress),
      ephemeralPublicKey,
      metadata,
    },
    keys,
  );
}

/**
 * Returns the Tron address controlled by a secret scalar.
 *
 * @param secret Private key.
 * @returns Base58check address.
 * @security Reveals a temporary plain copy of the secret internally and zeroizes it.
 */
export function tronAddressOfSecret(secret: SecretScalar): TronAddress {
  const bytes = unsafeRevealSecret(secret);
  try {
    return tronAddressFromPublicKey(secp256k1.getPublicKey(bytes, false));
  } finally {
    zeroize(bytes);
  }
}
