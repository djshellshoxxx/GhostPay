/** A real seller session and a stealth payment to it, so signing runs on real keys. */
import { buildNativeMetadata, deriveStealthPayment } from '@ghostpay/core-crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { getAddress } from 'viem';
import { generateWaivedSession } from '../../test/keys';
import { getSessionPublic } from '../../lib/session';

export function receivedPayment(amount = 10n ** 17n) {
  generateWaivedSession();
  return anotherPayment(amount);
}

/** A further payment to the keys that are loaded. */
export function anotherPayment(amount = 10n ** 17n) {
  const meta = getSessionPublic()!.metaAddress;
  const p = deriveStealthPayment(meta);
  const announcement = {
    schemeId: 1n,
    stealthAddress: getAddress(p.stealthAddress),
    ephemeralPublicKey: `0x${bytesToHex(p.ephemeralPublicKey)}`,
    metadata: `0x${bytesToHex(buildNativeMetadata(p.viewTag, amount))}`,
  };
  return { announcement, owner: announcement.stealthAddress };
}
