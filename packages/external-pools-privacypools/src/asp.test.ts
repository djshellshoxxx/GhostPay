import { fakeChainReader, type ExitTransport } from '@ghostpay/external-pools';
import { encodeFunctionData, encodeFunctionResult, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { entrypointAbi } from './abi.js';
import { DEFAULT_ASP_BASE_URL, OxbowAsp, type OxbowAspOptions } from './asp.js';
import { ENTRYPOINT } from './fakes.testutil.js';
import { manifestFor } from './harness.testutil.js';
import { leanImtRoot, poseidon2 } from './merkle.js';
import { SNARK_SCALAR_FIELD } from './validate.js';

const ASP_LEAVES = [poseidon2(1n, 1n), poseidon2(2n, 2n), 5n];
const STATE_LEAVES = [7n, 8n];
const HASH: Hex = `0x${'ab'.repeat(32)}`;

const chainWithRoot = (root: bigint): ReturnType<typeof fakeChainReader> =>
  fakeChainReader({
    calls: {
      [`${ENTRYPOINT.toLowerCase()}|${encodeFunctionData({ abi: entrypointAbi, functionName: 'latestRoot' })}`]:
        encodeFunctionResult({ abi: entrypointAbi, functionName: 'latestRoot', result: root }),
    },
  });

const deposit = (pre: bigint, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'deposit', createdAt: '2026-12-01T00:00:00.000Z', amount: '990000', address: ENTRYPOINT, txHash: HASH, timestamp: 1, precommitmentHash: pre.toString(), reviewStatus: 'approved', ...over,
});
const withdrawal = { type: 'withdrawal', createdAt: 'x', amount: '1', address: null, txHash: HASH, timestamp: 1, aspRoot: '1' };

interface Seen { url: URL; init: RequestInit }
function server(handler: (url: URL) => unknown): { transport: ExitTransport; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch = ((input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    seen.push({ url, init: init ?? {} });
    try {
      const body = handler(url);
      return Promise.resolve(body instanceof Response ? body : new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 }));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }) as typeof globalThis.fetch;
  return { transport: { fetch, now: () => 0 }, seen };
}
const leavesBody = { aspLeaves: ASP_LEAVES.map(String), stateTreeLeaves: STATE_LEAVES.map(String) };
/** Serves `events` in pages; `perPage` models a server that caps the page size. */
const eventsServer = (events: unknown[], perPage = 2) => (url: URL): unknown => {
  if (url.pathname.endsWith('/mt-leaves')) return leavesBody;
  const page = Number(url.searchParams.get('page'));
  return { page: page - 1, perPage, total: events.length, events: events.slice((page - 1) * perPage, page * perPage) };
};
function asp(handler: (url: URL) => unknown, over: Partial<OxbowAspOptions> = {}): { a: OxbowAsp; seen: Seen[] } {
  const s = server(handler);
  return { a: new OxbowAsp({ manifest: manifestFor(), chain: chainWithRoot(leanImtRoot(ASP_LEAVES)), transport: s.transport, ...over }), seen: s.seen };
}
const bad = (p: Promise<unknown>): Promise<void> => expect(p).rejects.toMatchObject({ code: 'ASP_UNAVAILABLE' });

describe('OxbowAsp association set (D6)', () => {
  it('returns leaves whose root equals Entrypoint.latestRoot, sending only the pool scope', async () => {
    const { a, seen } = asp(() => leavesBody);
    expect(await a.getAssociationSet(31337, 111n)).toEqual({ leaves: ASP_LEAVES });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url.href).toBe(`${DEFAULT_ASP_BASE_URL}/31337/public/mt-leaves`);
    expect(seen[0]!.init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(new Headers(seen[0]!.init.headers).get('x-pool-scope')).toBe('111');
    expect(DEFAULT_ASP_BASE_URL).toBe('https://dw.0xbow.io');
  });

  it('refuses a set whose root is not the on-chain root', async () => {
    await bad(asp(() => leavesBody, { chain: chainWithRoot(1n) }).a.getAssociationSet(31337, 111n));
  });

  it.each([
    ['unknown field', { ...leavesBody, extra: 1 }],
    ['missing tree', { aspLeaves: leavesBody.aspLeaves }],
    ['numbers instead of strings', { ...leavesBody, aspLeaves: [1] }],
    ['leading zero', { ...leavesBody, aspLeaves: ['01'] }],
    ['outside the field', { ...leavesBody, aspLeaves: [SNARK_SCALAR_FIELD.toString()] }],
    ['not an object', [1]],
    ['not JSON', '<html>'],
    ['duplicate key', '{"aspLeaves":[],"aspLeaves":[],"stateTreeLeaves":[]}'],
    ['HTTP error', new Response('Pool scope is required', { status: 400 })],
    ['oversized', 'x'.repeat(16 * 1024 * 1024 + 1)],
  ])('refuses %s', async (_n, body) => {
    await bad(asp(() => body).a.getAssociationSet(31337, 111n));
  });

  it('turns transport failures into ASP_UNAVAILABLE', async () => {
    await bad(asp(() => { throw new TypeError('fetch failed'); }).a.getStateLeaves(31337, 111n));
  });

  it('returns the state leaves unverified, for the adapter to check against the pool', async () => {
    expect(await asp(() => leavesBody).a.getStateLeaves(31337, 111n)).toEqual(STATE_LEAVES);
  });

  it('sends nothing for a disallowed chain, a bad scope or an unverified manifest', async () => {
    const x = asp(() => leavesBody);
    await expect(x.a.getStateLeaves(1, 111n)).rejects.toMatchObject({ code: 'CHAIN_NOT_ALLOWED' });
    await expect(x.a.getStateLeaves(31337, SNARK_SCALAR_FIELD)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const y = asp(() => leavesBody, { manifest: manifestFor({ status: 'unverified' }) });
    await bad(y.a.getAssociationSet(31337, 111n));
    expect([...x.seen, ...y.seen]).toHaveLength(0);
  });

  it('only accepts https (or localhost) base URLs', () => {
    expect(() => asp(() => ({}), { baseUrl: 'http://asp.example' })).toThrow(/https/);
    expect(() => asp(() => ({}), { baseUrl: 'https://u:p@asp.example' })).toThrow(/credentials/);
    expect(() => asp(() => ({}), { baseUrl: 'http://127.0.0.1:1/' })).not.toThrow();
  });
});

describe('OxbowAsp deposit list', () => {
  const events = [deposit(1n), withdrawal, deposit(2n, { reviewStatus: 'pending' }), deposit(3n, { reviewStatus: 'declined' }), deposit(4n, { reviewStatus: 'poi_required' }), deposit(5n, { reviewStatus: 'quarantined' }), { type: 'ragequit', anything: true }];

  it('always reads every page, so the ASP cannot tell which deposit was looked for', async () => {
    const { a, seen } = asp(eventsServer(events));
    const got = await a.getDeposits(31337, 111n);
    expect(got).toEqual([
      { precommitment: 1n, value: 990000n, txHash: HASH, reviewStatus: 'approved' },
      { precommitment: 2n, value: 990000n, txHash: HASH, reviewStatus: 'pending' },
      { precommitment: 3n, value: 990000n, txHash: HASH, reviewStatus: 'declined' },
      { precommitment: 4n, value: 990000n, txHash: HASH, reviewStatus: 'poi_required' },
      { precommitment: 5n, value: 990000n, txHash: HASH, reviewStatus: 'unrecognised' },
    ]);
    expect(seen.map((s) => `${s.url.pathname}${s.url.search}`)).toEqual([1, 2, 3, 4].map((p) => `/31337/public/events?page=${String(p)}&perPage=500`));
    expect(seen.every((s) => !s.url.href.includes('deposits-by-label'))).toBe(true);
  });

  it('reads the committed amount when the list has one: recovery checks it against the tree', async () => {
    const without = deposit(1n);
    delete without['amount'];
    const got = await asp(() => ({ page: 0, perPage: 1, total: 1, events: [without] })).a.getDeposits(31337, 111n);
    expect(got).toEqual([{ precommitment: 1n, txHash: HASH, reviewStatus: 'approved' }]);
  });

  it('keeps one entry when a new event shifts a deposit onto the next page', async () => {
    const shifted = (url: URL): unknown => {
      const page = Number(url.searchParams.get('page'));
      return { page: page - 1, perPage: 1, total: 2, events: [deposit(1n)] };
    };
    expect(await asp(shifted).a.getDeposits(31337, 111n)).toHaveLength(1);
  });

  it('stops at an empty page even if the total claims more', async () => {
    const short = (url: URL): unknown => ({ page: 0, perPage: 500, total: 9999, events: url.searchParams.get('page') === '1' ? [deposit(1n)] : [] });
    const x = asp(short);
    expect(await x.a.getDeposits(31337, 111n)).toHaveLength(1);
    expect(x.seen).toHaveLength(2);
  });

  it.each([
    ['unknown envelope field', { page: 0, perPage: 1, total: 0, events: [], next: 1 }],
    ['bad total', { page: 0, perPage: 1, total: -1, events: [] }],
    ['zero page size', { page: 0, perPage: 0, total: 5, events: [deposit(1n)] }],
    ['events not an array', { page: 0, perPage: 1, total: 0, events: {} }],
    ['untyped event', { page: 0, perPage: 1, total: 1, events: [{}] }],
    ['unknown deposit field', { page: 0, perPage: 1, total: 1, events: [deposit(1n, { secret: 1 })] }],
    ['bad precommitment', { page: 0, perPage: 1, total: 1, events: [deposit(1n, { precommitmentHash: '0x1' })] }],
    ['bad hash', { page: 0, perPage: 1, total: 1, events: [deposit(1n, { txHash: '0x12' })] }],
    ['a fractional amount', { page: 0, perPage: 1, total: 1, events: [deposit(1n, { amount: '1.5' })] }],
    ['a numeric amount', { page: 0, perPage: 1, total: 1, events: [deposit(1n, { amount: 1 })] }],
    ['non-string status', { page: 0, perPage: 1, total: 1, events: [deposit(1n, { reviewStatus: 1 })] }],
    ['absurd total', { page: 0, perPage: 500, total: 10_000_000, events: [deposit(1n)] }],
  ])('refuses %s', async (_n, body) => {
    await bad(asp(() => body).a.getDeposits(31337, 111n));
  });

  it('refuses a non-empty page whose returned index does not match the requested page', async () => {
    const repeated = (url: URL): unknown => {
      const requested = Number(url.searchParams.get('page'));
      return { page: 0, perPage: 1, total: 2, events: [deposit(BigInt(requested))] };
    };
    await bad(asp(repeated).a.getDeposits(31337, 111n));
  });

  it('gives up on a server that never finishes', async () => {
    const x = asp(() => ({ page: 0, perPage: 1, total: 100_000, events: [deposit(1n)] }));
    await bad(x.a.getDeposits(31337, 111n));
    expect(x.seen.length).toBeLessThanOrEqual(2_000);
  });
});
