/** D2: circuit files come from this build's own pp-artifacts/ folder and must match the manifest's SHA-256. */
import type { ArtifactProvider } from '@ghostpay/external-pools-privacypools/sdk-crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { UserFacingError } from '../../lib/errors';
import type { FetchFn } from '../../lib/relayerClient';

export function artifactProvider(fetchFn: FetchFn, pageUrl: string, pins: Readonly<Record<string, string>>): ArtifactProvider {
  return async (circuit, kind) => {
    const name = `${circuit}.${kind}`;
    const pin = pins[name];
    if (pin === undefined) throw new UserFacingError({ key: 'privacyPools.error.artifacts' });
    const response = await fetchFn(new URL(`pp-artifacts/${name}`, pageUrl).href, {});
    if (!response.ok) throw new UserFacingError({ key: 'privacyPools.error.artifacts' });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytesToHex(sha256(bytes)) !== pin) throw new UserFacingError({ key: 'privacyPools.error.artifactHash' });
    return bytes;
  };
}
