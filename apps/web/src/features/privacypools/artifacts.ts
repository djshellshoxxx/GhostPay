/** D2: circuit files come from this build's own pp-artifacts/ folder and must match the manifest's SHA-256. */
import type { ArtifactProvider } from '@ghostpay/external-pools-privacypools/sdk-crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { UserFacingError } from '../../lib/errors';
import type { FetchFn } from '../../lib/relayerClient';

/** For one file, request and body together. Generous: the 17.8 MB proving key still arrives at about 30 kB/s. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export function artifactProvider(
  fetchFn: FetchFn,
  pageUrl: string,
  pins: Readonly<Record<string, string>>,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
): ArtifactProvider {
  return async (circuit, kind) => {
    const name = `${circuit}.${kind}`;
    const pin = pins[name];
    if (pin === undefined) throw new UserFacingError({ key: 'privacyPools.error.artifacts' });
    // The signal also aborts a body that stalls after the headers.
    const stop = new AbortController();
    const timer = setTimeout(() => { stop.abort(); }, timeoutMs);
    let bytes: Uint8Array;
    try {
      const response = await fetchFn(new URL(`pp-artifacts/${name}`, pageUrl).href, { signal: stop.signal });
      if (!response.ok) throw new UserFacingError({ key: 'privacyPools.error.artifacts' });
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (e) {
      if (stop.signal.aborted) throw new UserFacingError({ key: 'privacyPools.error.artifactTimeout' });
      throw e;
    } finally {
      clearTimeout(timer);
    }
    if (bytesToHex(sha256(bytes)) !== pin) throw new UserFacingError({ key: 'privacyPools.error.artifactHash' });
    return bytes;
  };
}
