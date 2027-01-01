/** D2: circuit files come from this build's own pp-artifacts/ folder and must match the manifest's SHA-256. */
import type { ArtifactProvider } from '@ghostpay/external-pools-privacypools/sdk-crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { UserFacingError } from '../../lib/errors';
import type { FetchFn } from '../../lib/relayerClient';

/** For one file, request and body together. Generous: the 17.8 MB proving key still arrives at about 30 kB/s. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** Hard upper bound on a single fetched circuit artifact (over 3x the 17.8 MB proving key). */
export const DEFAULT_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = response.headers?.get?.('content-length') ?? null;
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    // Do not wait indefinitely on a stalled server's cancel() handler.
    void response.body?.cancel().catch(() => undefined);
    throw new UserFacingError({ key: 'privacyPools.error.artifacts' });
  }
  if (response.body !== null && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const chunk = step.value;
        total += chunk.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => undefined);
          throw new UserFacingError({ key: 'privacyPools.error.artifacts' });
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* Stream cancellation may still be settling. */ }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new UserFacingError({ key: 'privacyPools.error.artifacts' });
  return bytes;
}

export function artifactProvider(
  fetchFn: FetchFn,
  pageUrl: string,
  pins: Readonly<Record<string, string>>,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_ARTIFACT_BYTES,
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
      bytes = await readBoundedBytes(response, maxBytes);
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
