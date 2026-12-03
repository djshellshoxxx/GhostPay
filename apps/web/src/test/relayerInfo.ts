import type { FetchFn } from '../lib/relayerClient';

/**
 * Wraps a test's relayer fetch stub so the relayer's public-settings read (`GET /v1/info`, made before a relayed sweep is
 * signed) is answered with no published window and never reaches the stub. The stub then sees only the quote and the
 * order, as these tests assert.
 */
export function answerRelayerInfo(fetchFn: FetchFn): FetchFn {
  return (url, init) => (url.endsWith('/v1/info') ? Promise.resolve(new Response('{}')) : fetchFn(url, init));
}
