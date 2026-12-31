/**
 * GP-1230-SCANCACHE: the new range of a run shares grid windows with its replay pages, and must never be read from their
 * cached announcement answers, whether a replay page was accepted or given up. Real `runScan`, `createClient` and
 * `createWindowedScanClient` over a `SyntheticChain` that gives one wrong answer and is correct afterwards.
 */
import { createClient, type Hex } from '@ghostpay/chain-adapters';
import { unsafeRevealSecret } from '@ghostpay/core-crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { expect, it, vi } from 'vitest';
import { SyntheticChain, type Interceptor } from '../test/disclosureChain';
import { CHAIN, GRID, KEY_ID, MANIFEST, memoryCheckpoints, newSeller, sellerLog, strangerLog } from '../test/disclosureHarness';
import { InlineWorker } from '../test/inlineWorker';
import { handlerTransport } from '../test/rpcDisclosure';
import { runScan } from './scanClient';
import { createWindowedScanClient, guardScanClient } from './scanPrivacy';

// The saved block, the resume point and a later payment share grid window [0, GRID - 1], which is final at HEAD.
const SAVED = 100;
const RESUME = 500;
const LATER = 600;
const HEAD = GRID - 1 + CHAIN.finalityDepth + 400;
/** `SyntheticChain` adds 100 to every log index. */
const idAt = (chain: SyntheticChain, block: number): string => `${chain.hashOf(block)}:100`;

type Match = (method: string, params: readonly unknown[]) => boolean;
const isAnnouncementRead: Match = (method, params) =>
  method === 'eth_getLogs' && (params[0] as { address: string }).address.toLowerCase() === MANIFEST.announcer.toLowerCase();
const isChainIdRead: Match = (method) => method === 'eth_chainId';
const isSavedBlockRead: Match = (method, params) => method === 'eth_getBlockByNumber' && Number(params[0]) === SAVED;

/** Replaces the answer to the `nth` matching request only. An `answer` that throws leaves that request unanswered. */
function nthAnswer(match: Match, answer: () => unknown, nth = 1): Interceptor {
  let seen = 0;
  return (method, params) => (match(method, params) && ++seen === nth ? answer() : undefined);
}
const either = (a: Interceptor, b: Interceptor): Interceptor => (method, params) => {
  const first = a(method, params);
  return first === undefined ? b(method, params) : first;
};
const unanswered = (): never => { throw new Error('offline'); };
/** The saved payment is there, the later one is not: nothing on the replay page shows that the answer is short. */
const withoutLater = (chain: SyntheticChain) => (): unknown => chain.logs.filter((l) => Number(l.blockNumber) === SAVED);

function fixture() {
  const seller = newSeller();
  const saved = sellerLog(seller, { block: SAVED, index: 0 });
  const later = sellerLog(seller, { block: LATER, index: 0 });
  const stranger = strangerLog({ block: SAVED + 1, index: 0 });
  const provider = async (role: string) => {
    const chain = new SyntheticChain({ chainId: CHAIN.chainId, head: HEAD, logs: [saved.log, stranger.log, later.log] });
    const calls = vi.fn(chain.handler);
    const rpc = await createClient(CHAIN, `https://${role}.invalid/`, {
      transport: handlerTransport(calls, () => new Error('offline')), retries: 0, chainRecheckMs: 0,
    });
    const client = createWindowedScanClient(rpc, {
      chain: CHAIN, announcer: MANIFEST.announcer, router: MANIFEST.router,
      policy: { windowBlocks: GRID, jitterMs: [0, 0] }, sleep: () => Promise.resolve(),
    });
    /** Start block of every announcement request this provider received, in ascending order. */
    const windows = (): number[] => calls.mock.calls
      .filter(([method, params]) => isAnnouncementRead(method, params))
      .map(([, params]) => Number((params[0] as { fromBlock: string }).fromBlock))
      .sort((a, b) => a - b);
    return { chain, client, windows };
  };
  /** One resume: replays the saved block (and any `extra` ones), then scans from RESUME to the head. */
  const scan = async (primary: Awaited<ReturnType<typeof provider>>, secondary?: Awaited<ReturnType<typeof provider>>, extra: readonly number[] = []) => {
    const checkpoints = memoryCheckpoints();
    const result = await runScan({
      chain: CHAIN, manifest: MANIFEST, client: primary.client,
      ...(secondary === undefined ? {} : { secondaryClient: secondary.client }),
      cursor: { nextBlock: BigInt(RESUME), last: { number: BigInt(RESUME - 1), hash: primary.chain.hashOf(RESUME - 1) as Hex } },
      spendingPublicKeyHex: bytesToHex(seller.keys.spendingPublicKey), keyId: KEY_ID,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(), signal: new AbortController().signal, checkpoints,
      replayBlocks: [SAVED, ...extra].map(BigInt),
      replayExpected: [{ blockNumber: BigInt(SAVED), id: idAt(primary.chain, SAVED) }],
    });
    return {
      givenUp: result.unreplayedBlocks,
      found: result.matches.map((m) => m.announcement.blockNumber),
      savedPastLaterPayment: (checkpoints.saved.at(-1)?.nextBlock ?? 0n) > BigInt(LATER),
      disagreements: result.discrepancies.map((d) => d.ref),
      primaryWindows: primary.windows(),
      secondaryWindows: secondary?.windows(),
    };
  };
  return { provider, scan };
}

/** The first window is asked for again after the replay page was given up, so the later payment is found. */
const RECOVERED = {
  givenUp: [BigInt(SAVED)],
  found: [BigInt(LATER)],
  savedPastLaterPayment: true,
  disagreements: [],
  primaryWindows: [0, 0, GRID],
};

it('finds a later payment in the same window after a replay page missing a saved payment', async () => {
  const { provider, scan } = fixture();
  const primary = await provider('primary');
  primary.chain.intercept = nthAnswer(isAnnouncementRead, () => []);
  expect(await scan(primary)).toEqual(RECOVERED);
});

// `openScanClients` hands the app the windowed client inside the route guard, which has to pass the cache clearer on.
it('finds a later payment through the route guard the app puts around the windowed client', async () => {
  const { provider, scan } = fixture();
  const primary = await provider('primary');
  primary.chain.intercept = nthAnswer(isAnnouncementRead, () => []);
  expect(await scan({ ...primary, client: guardScanClient(primary.client, () => undefined) })).toEqual(RECOVERED);
});

it('finds a later payment in the same window after a replay page whose chain id request went unanswered', async () => {
  const { provider, scan } = fixture();
  const primary = await provider('primary');
  primary.chain.intercept = either(nthAnswer(isAnnouncementRead, withoutLater(primary.chain)), nthAnswer(isChainIdRead, unanswered));
  expect(await scan(primary)).toEqual(RECOVERED);
});

it('finds a later payment in the same window after a replay page whose read failed once the logs had answered', async () => {
  const { provider, scan } = fixture();
  const primary = await provider('primary');
  // The second read of the saved block is the window-end check that follows the logs.
  primary.chain.intercept = either(nthAnswer(isAnnouncementRead, () => []), nthAnswer(isSavedBlockRead, () => null, 2));
  expect(await scan(primary)).toEqual(RECOVERED);
});

it('does not withhold a later payment because of the second RPC answer on a replay page given up for disagreeing', async () => {
  const { provider, scan } = fixture();
  const primary = await provider('primary');
  const secondary = await provider('secondary');
  secondary.chain.intercept = nthAnswer(isAnnouncementRead, () => []);
  // Only the replay page's disagreement is reported; the new range is compared with a fresh second answer.
  expect(await scan(primary, secondary)).toMatchObject({
    givenUp: [BigInt(SAVED)],
    found: [BigInt(LATER)],
    savedPastLaterPayment: true,
    disagreements: [idAt(secondary.chain, SAVED)],
    secondaryWindows: [0, 0, GRID],
  });
});

it('finds a later payment that both providers left out of a replay page given up for an unanswered chain id', async () => {
  const { provider, scan } = fixture();
  const primary = await provider('primary');
  const secondary = await provider('secondary');
  // The primary's first chain id request follows the comparison, so both providers have answered for the window.
  primary.chain.intercept = either(nthAnswer(isAnnouncementRead, withoutLater(primary.chain)), nthAnswer(isChainIdRead, unanswered));
  secondary.chain.intercept = nthAnswer(isAnnouncementRead, withoutLater(secondary.chain));
  expect(await scan(primary, secondary)).toEqual({ ...RECOVERED, secondaryWindows: [0, 0, GRID] });
});

it('finds a later payment that the answer of an accepted replay page left out', async () => {
  const { provider, scan } = fixture();
  const primary = await provider('primary');
  primary.chain.intercept = nthAnswer(isAnnouncementRead, withoutLater(primary.chain));
  expect(await scan(primary)).toEqual({ ...RECOVERED, givenUp: undefined, found: [BigInt(SAVED), BigInt(LATER)] });
});

// The provider must not learn from the next requests whether the record it dropped was one of the seller's saved ones.
it('asks for the same windows whether the replay answer dropped a saved payment or a stranger\'s', async () => {
  const asked = async (dropped: number): Promise<number[]> => {
    const { provider, scan } = fixture();
    const primary = await provider('primary');
    primary.chain.intercept = nthAnswer(isAnnouncementRead, () => primary.chain.logs.filter((l) => Number(l.blockNumber) !== dropped));
    return (await scan(primary)).primaryWindows;
  };
  expect(await asked(SAVED)).toEqual(await asked(SAVED + 1));
});

it('lets replay pages of the same window share one answer', async () => {
  const { provider, scan } = fixture();
  const primary = await provider('primary');
  expect((await scan(primary, undefined, [SAVED + 1])).primaryWindows).toEqual([0, 0, GRID]);
});

it.each([false, true])('asks once for replay and once for new pages when nothing is wrong (second RPC: %s)', async (two) => {
  const { provider, scan } = fixture();
  const primary = await provider('primary');
  const secondary = two ? await provider('secondary') : undefined;
  expect(await scan(primary, secondary)).toEqual({
    givenUp: undefined,
    found: [BigInt(SAVED), BigInt(LATER)],
    savedPastLaterPayment: true,
    disagreements: [],
    primaryWindows: [0, 0, GRID],
    secondaryWindows: two ? [0, 0, GRID] : undefined,
  });
});
