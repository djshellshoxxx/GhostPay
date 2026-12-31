// Stands in for the 0xbow test ASP on the fork: it serves the same two public lists in the same shape, extended with
// what happened on the fork, so GhostPay's own `OxbowAsp` client parses and verifies them. Which deposits are approved
// is decided by the run; the root for an approved set is published on chain separately, by the postman.
import { json } from './transport.mjs';

/** The live list takes a 1-based `page` and answers with a 0-based one. */
export function pageOf(events, page, perPage) {
  return {
    page: page - 1,
    perPage,
    total: events.length,
    events: events.slice((page - 1) * perPage, page * perPage),
  };
}

/**
 * The live lists can be ahead of the pinned fork block, so they are cut back to the longest prefix whose tree root is
 * the one the fork holds.
 */
export function prefixWithRoot(leaves, root, rootOf) {
  for (let size = leaves.length; size > 0; size--) {
    const prefix = leaves.slice(0, size);
    if (rootOf(prefix) === root) return prefix;
  }
  throw new Error('no prefix of the listed leaves has the root held on chain');
}

const depositEvent = (d, reviewStatus) => ({
  type: 'deposit',
  createdAt: new Date(0).toISOString(),
  amount: String(d.value),
  address: d.depositor,
  txHash: d.txHash,
  timestamp: 0,
  precommitmentHash: String(d.precommitment),
  reviewStatus,
});

/**
 * @param options.pools Per scope: the state leaves and events of the live lists as of the fork block.
 * @param options.forkActivity `(scope) => { leaves, deposits }` made on the fork after that block, oldest first.
 */
export function createAspStandin({ baseUrl, chainId, aspLeaves, pools, forkActivity }) {
  const approved = [...aspLeaves];
  const reviews = new Map();
  const asked = [];
  const prefix = `${new URL(baseUrl).pathname.replace(/\/$/, '')}/${String(chainId)}/public/`;

  async function handle(url, init = {}) {
    const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
    asked.push(path);
    const scope = BigInt(new Headers(init.headers).get('x-pool-scope') ?? 0);
    const pool = pools.get(scope);
    if (pool === undefined || (path !== 'mt-leaves' && path !== 'events')) return json({}, 404);
    const fork = await forkActivity(scope);
    if (path === 'mt-leaves') {
      return json({
        aspLeaves: approved.map(String),
        stateTreeLeaves: [...pool.stateLeaves, ...fork.leaves].map(String),
      });
    }
    const newest = [...fork.deposits]
      .reverse()
      .map((d) => depositEvent(d, reviews.get(d.precommitment) ?? 'pending'));
    const page = Number(url.searchParams.get('page'));
    return json(pageOf([...newest, ...pool.events], page, Number(url.searchParams.get('perPage'))));
  }

  return {
    handle,
    review: (precommitment, status) => reviews.set(precommitment, status),
    include: (labels) => approved.push(...labels),
    leaves: () => [...approved],
    asked: () => [...asked],
  };
}
