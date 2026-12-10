import { readArtifactResponse } from './artifactResponse.js';
import { ProverError, type ArtifactLoader } from './prover.js';

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * Browser-only artifact loader. Relative paths resolve against the supplied worker URL.
 * Keeps artifact requests on that origin, without cookies, referrers or redirects.
 * loadArtifacts still checks the exact downloaded bytes against the caller's hashes.
 */
export function createBrowserArtifactLoader(baseUrl: string, fetchFn: typeof fetch = fetch): ArtifactLoader {
  return async (url) => {
    try {
      const base = new URL(baseUrl);
      const target = new URL(url, base);
      if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && LOOPBACK.test(base.hostname))) ||
          target.protocol !== base.protocol || target.origin !== base.origin || target.username !== '' || target.password !== '' || target.hash !== '') {
        throw new Error('source');
      }
      const response = await fetchFn(target, {
        credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
      });
      if (!response.ok || response.redirected) throw new Error('response');
      return await readArtifactResponse(response);
    } catch {
      throw new ProverError('ARTIFACT_LOAD', 'could not load browser circuit artifact');
    }
  };
}
