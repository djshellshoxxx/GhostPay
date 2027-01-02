import {
  ExternalPoolError, assertChainAllowed, fail, findEntry, type ChainReader, type ExitTransport, type PoolManifest,
} from '@ghostpay/external-pools';
import type { Hex } from 'viem';
import { entrypointAbi } from './abi.js';
import { readContract } from './chain.js';
import { normaliseBaseUrl, readBoundedText } from './http.js';
import { leanImtRoot } from './merkle.js';
import type { AspDeposit, AspSet, AspSource, PpDepositHistory, PpStateSource } from './types.js';
import {
  SNARK_SCALAR_FIELD, assertDenseArray, assertFieldElement, assertSafePlainObject, parseCanonicalUint, parseSafeJson,
} from './validate.js';

/** Base URL of the 0xbow ASP that serves the Sepolia V1 deployment. A third party; see the class notes. */
export const DEFAULT_ASP_BASE_URL = 'https://dw.0xbow.io';

const TIMEOUT_MS = 30_000;
const MAX_LEAVES_BYTES = 16 * 1024 * 1024;
const MAX_LEAVES = 1 << 20;
const MAX_EVENTS_BYTES = 2 * 1024 * 1024;
const PAGE_SIZE = 500;
const MAX_PAGES = 2_000;
const MAX_EVENTS = 200_000;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const DEPOSIT_KEYS = ['type', 'createdAt', 'amount', 'address', 'txHash', 'timestamp', 'precommitmentHash', 'reviewStatus'];
const REVIEWS = ['approved', 'pending', 'declined', 'poi_required'] as const;

/** Options for {@link OxbowAsp}. */
export interface OxbowAspOptions {
  readonly manifest: PoolManifest;
  /** Used to read `Entrypoint.latestRoot()`. */
  readonly chain: ChainReader;
  readonly transport: ExitTransport;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
}

const bad = (what: string): never => fail('ASP_UNAVAILABLE', `ASP ${what}`);
const tooLargeOrNotJson = (why: string): never => bad(`response ${why}`);

function object(v: unknown, what: string, keys?: readonly string[]): Record<string, unknown> {
  const o = assertSafePlainObject(v, `ASP ${what}`, 'ASP_UNAVAILABLE');
  if (keys !== undefined && Object.keys(o).some((k) => !keys.includes(k))) return bad(`${what} has an unknown field`);
  return o;
}

const list = (v: unknown, what: string, max: number): readonly unknown[] => {
  const a = assertDenseArray<unknown>(v, `ASP ${what}`, 'ASP_UNAVAILABLE');
  return a.length > max ? bad(`${what} is too long`) : a;
};

const count = (v: unknown, what: string, min: number): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : bad(`${what} is not a valid count`);

const fieldString = (v: unknown, what: string): bigint =>
  typeof v === 'string' ? parseCanonicalUint(v, `ASP ${what}`, 'ASP_UNAVAILABLE', SNARK_SCALAR_FIELD - 1n) : bad(`${what} is not a decimal string`);

/**
 * Reads the 0xbow ASP's public API: `mt-leaves` (association set and state tree) and `events` (deposit reviews).
 *
 * @security A third party that sees the caller's network address and which pool is asked about. It is only ever asked
 *   for whole lists (never `deposits-by-label`, which would name the user's deposits), and its association set is used
 *   only when it reproduces the on-chain root. State leaves are returned unverified: the adapter checks them against
 *   the pool.
 */
export class OxbowAsp implements AspSource, PpStateSource, PpDepositHistory {
  private readonly base: string;

  /** @throws ExternalPoolError ASP_UNAVAILABLE when the base URL is not https (http for localhost only). */
  public constructor(private readonly o: OxbowAspOptions) {
    this.base = normaliseBaseUrl(o.baseUrl ?? DEFAULT_ASP_BASE_URL, 'ASP', 'ASP_UNAVAILABLE');
  }

  private async get(chainId: number, scope: bigint, path: string, maxBytes: number): Promise<unknown> {
    assertChainAllowed(chainId);
    assertFieldElement(scope, 'scope', 'INVALID_INPUT', true);
    try {
      const res = await this.o.transport.fetch(`${this.base}/${String(chainId)}/public/${path}`, {
        method: 'GET',
        headers: { accept: 'application/json', 'x-pool-scope': scope.toString() },
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(this.o.timeoutMs ?? TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return bad(`answered HTTP ${String(res.status)}`);
      }
      return parseSafeJson(await readBoundedText(res, maxBytes, tooLargeOrNotJson), 'ASP_UNAVAILABLE', 'ASP response is not JSON');
    } catch (e) {
      if (e instanceof ExternalPoolError) throw e;
      return bad('could not be reached');
    }
  }

  private async trees(chainId: number, scope: bigint): Promise<{ aspLeaves: bigint[]; stateLeaves: bigint[] }> {
    const o = object(await this.get(chainId, scope, 'mt-leaves', MAX_LEAVES_BYTES), 'mt-leaves', ['aspLeaves', 'stateTreeLeaves']);
    const leaves = (v: unknown, what: string): bigint[] => list(v, what, MAX_LEAVES).map((x) => fieldString(x, what));
    return { aspLeaves: leaves(o['aspLeaves'], 'aspLeaves'), stateLeaves: leaves(o['stateTreeLeaves'], 'stateTreeLeaves') };
  }

  /** @throws ExternalPoolError ASP_UNAVAILABLE, also when the set's root is not `Entrypoint.latestRoot()`. */
  public async getAssociationSet(chainId: number, scope: bigint): Promise<AspSet> {
    assertChainAllowed(chainId);
    const entry = findEntry(this.o.manifest, 'privacy-pools', chainId);
    const entrypoint = entry?.status === 'verified' ? entry.contracts['entrypoint'] : undefined;
    if (entrypoint === undefined) return bad('cannot be checked: no verified Entrypoint for this chain');
    const { aspLeaves } = await this.trees(chainId, scope);
    const onChain = await readContract(this.o.chain, chainId, entrypoint, entrypointAbi, 'latestRoot');
    if (aspLeaves.length === 0 || leanImtRoot(aspLeaves) !== onChain) return bad('association set does not match Entrypoint.latestRoot; retry later');
    return { leaves: aspLeaves };
  }

  public async getStateLeaves(chainId: number, scope: bigint): Promise<readonly bigint[]> {
    return (await this.trees(chainId, scope)).stateLeaves;
  }

  /** Every deposit of the pool. All pages are read even after a match could have been found. */
  public async getDeposits(chainId: number, scope: bigint): Promise<readonly AspDeposit[]> {
    // Keyed by precommitment: paging by offset repeats entries when a new event arrives in between.
    const found = new Map<bigint, AspDeposit>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const env = object(await this.get(chainId, scope, `events?page=${String(page)}&perPage=${String(PAGE_SIZE)}`, MAX_EVENTS_BYTES), 'events page', ['page', 'perPage', 'total', 'events']);
      const returnedPage = count(env['page'], 'page', 0);
      const total = count(env['total'], 'total', 0);
      const perPage = Math.min(count(env['perPage'], 'perPage', 1), PAGE_SIZE);
      if (total > MAX_EVENTS) return bad('event list is too long');
      const events = list(env['events'], 'events', PAGE_SIZE);
      if (events.length > 0 && returnedPage !== page - 1) return bad('events page mismatch');
      for (const raw of events) {
        const type = object(raw, 'event')['type'];
        if (typeof type !== 'string') return bad('event has no type');
        if (type !== 'deposit') continue;
        const e = object(raw, 'deposit', DEPOSIT_KEYS);
        const { txHash, reviewStatus } = e;
        if (typeof txHash !== 'string' || !TX_HASH.test(txHash)) return bad('deposit has no transaction hash');
        if (typeof reviewStatus !== 'string') return bad('deposit has no review status');
        const precommitment = fieldString(e['precommitmentHash'], 'precommitmentHash');
        const amount = e['amount'] === undefined ? {} : { value: fieldString(e['amount'], 'amount') };
        found.set(precommitment, { precommitment, ...amount, txHash: txHash as Hex, reviewStatus: REVIEWS.find((r) => r === reviewStatus) ?? 'unrecognised' });
      }
      if (events.length === 0 || page * perPage >= total) return [...found.values()];
    }
    return bad('event list never ended');
  }
}
