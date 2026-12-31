// The only network the adapter gets during a fork run. Third parties are answered by local stand-ins; any other host is
// refused here, so a run cannot reach the live relayer or ASP by mistake.

/**
 * @param {{ routes: Record<string, (url: URL, init: RequestInit) => Promise<Response>>, now?: () => number }} options
 *   `routes` maps an origin to its stand-in.
 * @returns `transport` in the shape of `ExitTransport`, and the origins that were refused.
 */
export function closedTransport({ routes, now = () => Date.now() }) {
  const refused = [];
  const handlers = new Map(Object.entries(routes));
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const handler = handlers.get(url.origin);
    if (handler === undefined) {
      refused.push(url.origin);
      throw new TypeError(`harness: network access refused: ${url.origin}`);
    }
    return handler(url, init);
  };
  return { transport: { fetch: fetchImpl, now }, refused };
}

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
