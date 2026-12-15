/**
 * The settlement evidence key. It is a digest of public chain data, so it is equivalent to the transaction hash for
 * anyone who enumerates router transactions: treat it as private (sealed storage only, never logged or exported).
 */
import { digestOf, type Digest } from '../asset.js';

/** `sha256` over the canonical JSON of `{chainId, txHash}`; `txHash` must already be the lower-case 0x-hex form. */
export function evidenceKeyDigest(chainId: number, txHash: string): Digest {
  return digestOf({ chainId, txHash });
}
