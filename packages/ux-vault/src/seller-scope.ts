import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/**
 * Identifies the seller keys a checkpoint belongs to: `sha256(spendingPub|viewingPub)` as hex. A checkpoint is only valid for
 * the keys (and chain) it was written for, so a key rotation or a second profile never inherits another profile's position.
 */
export function checkpointKeyId(spendingPublicKeyHex: string, viewingPublicKeyHex: string): string {
  if (
    typeof spendingPublicKeyHex !== 'string' ||
    spendingPublicKeyHex.length === 0 ||
    spendingPublicKeyHex.includes('|') ||
    typeof viewingPublicKeyHex !== 'string' ||
    viewingPublicKeyHex.length === 0 ||
    viewingPublicKeyHex.includes('|')
  ) {
    throw new TypeError('invalid seller public key');
  }
  return bytesToHex(sha256(utf8ToBytes(`${spendingPublicKeyHex.toLowerCase()}|${viewingPublicKeyHex.toLowerCase()}`)));
}
