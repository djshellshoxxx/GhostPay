// Inputs of the ASP stand-in: the live test ASP's public lists, read once with GET (whole lists only, never a query
// that names a deposit), and the deposits and state leaves made on the fork since.
import { DEFAULT_ASP_BASE_URL, leanImtRoot, poolAbi } from '@ghostpay/external-pools-privacypools';
import { parseEventLogs } from 'viem';

import { prefixWithRoot } from './asp-standin.mjs';

const PER_PAGE = 500;

async function get(chainId, scope, path) {
  const res = await fetch(`${DEFAULT_ASP_BASE_URL}/${String(chainId)}/public/${path}`, {
    headers: { accept: 'application/json', 'x-pool-scope': String(scope) },
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`the live ASP answered HTTP ${String(res.status)} for ${path}`);
  return res.json();
}

async function liveEvents(chainId, scope) {
  const all = [];
  for (let page = 1; ; page++) {
    const body = await get(chainId, scope, `events?page=${String(page)}&perPage=${String(PER_PAGE)}`);
    all.push(...body.events);
    if (body.events.length === 0 || page * body.perPage >= body.total) return all;
  }
}

/** The live lists as of the fork block: each tree is cut back until its root is the one the fork holds. */
export async function liveAsOfFork(chainId, scope, { latestRoot, stateRoot }) {
  const trees = await get(chainId, scope, 'mt-leaves');
  const asp = trees.aspLeaves.map(BigInt);
  const state = trees.stateTreeLeaves.map(BigInt);
  return {
    aspLeaves: prefixWithRoot(asp, latestRoot, leanImtRoot),
    stateLeaves: prefixWithRoot(state, stateRoot, leanImtRoot),
    events: await liveEvents(chainId, scope),
    listed: { aspLeaves: asp.length, stateLeaves: state.length },
  };
}

/** `(scope) => { leaves, deposits }` made on the fork after `forkBlock`, oldest first. */
export function forkActivity(pub, pools, forkBlock) {
  return async (scope) => {
    const head = await pub.getBlockNumber({ cacheTime: 0 });
    if (head <= forkBlock) return { leaves: [], deposits: [] };
    const logs = await pub.getLogs({ address: pools.get(scope), fromBlock: forkBlock + 1n, toBlock: head });
    const events = parseEventLogs({ abi: poolAbi, logs, eventName: ['LeafInserted', 'Deposited'] });
    return {
      leaves: events.filter((e) => e.eventName === 'LeafInserted').map((e) => e.args._leaf),
      deposits: events
        .filter((e) => e.eventName === 'Deposited')
        .map((e) => ({
          precommitment: e.args._precommitmentHash,
          label: e.args._label,
          value: e.args._value,
          depositor: e.args._depositor,
          txHash: e.transactionHash,
        })),
    };
  };
}
