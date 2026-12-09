import type { Address, ChainConfig, RpcClient, ScannedAnnouncement } from '@ghostpay/chain-adapters';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMatchCover, type CoverItem } from './matchCover';
import type { ScanMatch } from './scanClient';
import {
  checkpointSlot,
  checkpointSlotNamer,
  isLegacyCheckpointSlot,
  legacyCheckpointSlot,
  type ViewingKeyLender,
} from './scanCursorSlot';
import { placeScanMatch, sharedRouterAddresses } from './scanMatches';
import { anonymitySet, DEFAULT_SCAN_LANES, estimateSimilarTransfers, loadScanLanes, SCAN_LANES_KEY, splitLanes } from './scanSpam';

const KEY_A = new Uint8Array(32).fill(7);
const KEY_ID = '0'.repeat(64);
const S_A = '0x00000000000000000000000000000000000000aa' as Address;
const EPH_A = `0x02${'11'.repeat(32)}`;
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;

const BASE_SEPOLIA: ChainConfig = {
  chainId: 84532,
  name: 'Base Sepolia',
  nativeSymbol: 'ETH',
  blockTimeMs: 2000,
  getLogsMaxRange: 500,
  finalityDepth: 10,
} as unknown as ChainConfig;

function mkMatch(id: string, viaRouter: boolean): ScanMatch {
  const announcement = { id, ephemeralPublicKey: EPH_A, blockNumber: 1n, logIndex: 0 } as unknown as ScannedAnnouncement;
  return {
    chainId: 84532,
    announcement,
    stealthAddress: S_A,
    metadata: undefined,
    viaRouter,
    tagMatches: true,
    receipt: viaRouter ? 'verified' : 'claimed',
  };
}

function mkCover(id: string, block = 5n, logIndex = 0, tag = 't'): CoverItem {
  return {
    announcement: {
      id,
      blockNumber: block,
      logIndex,
      transactionHash: `0x${tag}`,
      ephemeralPublicKey: `eph-${tag}`,
      stealthAddress: S_A,
      metadata: `meta-${tag}`,
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('C08 web discovery, lane settings, match dedupe & cover hardening', () => {
  it('enforces viewing key byte length, valid chainId, valid keyId, and TOCTOU-free caching in scanCursorSlot', () => {
    expect(() => checkpointSlot(new Uint8Array(16), 84532, KEY_ID)).toThrow();
    expect(() => checkpointSlot('not-bytes' as unknown as Uint8Array, 84532, KEY_ID)).toThrow();
    expect(() => checkpointSlot(KEY_A, 0, KEY_ID)).toThrow();
    expect(() => checkpointSlot(KEY_A, -1, KEY_ID)).toThrow();
    expect(() => checkpointSlot(KEY_A, 1.5, KEY_ID)).toThrow();
    expect(() => checkpointSlot(KEY_A, 84532, '')).toThrow();
    expect(() => checkpointSlot(KEY_A, 84532, 'a|b')).toThrow();
    expect(() => legacyCheckpointSlot(0, KEY_ID)).toThrow();
    expect(() => legacyCheckpointSlot(84532, 'bad|id')).toThrow();
    expect(isLegacyCheckpointSlot(null as unknown as string)).toBe(false);
    expect(isLegacyCheckpointSlot(123 as unknown as string)).toBe(false);
    expect(() => checkpointSlotNamer('bad' as unknown as ViewingKeyLender)).toThrow();

    // TOCTOU: if loaded() changes during derive(), namer must return undefined and never cache the slot under old token
    const tokA = {};
    let currentToken: object | undefined = tokA;
    let lends = 0;
    const racyLender: ViewingKeyLender = Object.assign(
      <T>(_id: string, use: (vk: Uint8Array) => T): T | undefined => {
        lends++;
        if (lends === 1) currentToken = undefined;
        return use(KEY_A);
      },
      { loaded: () => currentToken },
    );
    const name = checkpointSlotNamer(racyLender);
    expect(name(84532, 'a|b')).toBeUndefined();
    expect(name(0, KEY_ID)).toBeUndefined();
    expect(name(84532, KEY_ID)).toBeUndefined();
    expect(lends).toBe(1);
    currentToken = tokA;
    // If previous TOCTOU run had wrongly poisoned the cache under tokA, the lender would not be called a 2nd time:
    const slot = name(84532, KEY_ID);
    expect(slot).toMatch(/^ghostpay\.scan\.checkpoint\.v4\.[0-9a-f]{64}$/);
    expect(lends).toBe(2);
  });

  it('deduplicates mixed-case announcement IDs in placeScanMatch and sharedRouterAddresses', () => {
    const lower = mkMatch('0xabcd:0', true);
    const upper = mkMatch('0xABCD:0', true);
    expect(placeScanMatch([lower], upper)).toBe(0);
    expect(sharedRouterAddresses([lower, upper]).size).toBe(0);

    expect(placeScanMatch(null as unknown as ScanMatch[], lower)).toBe('skip');
    expect(sharedRouterAddresses(null as unknown as ScanMatch[]).size).toBe(0);
  });

  it('marks duplicate-key JSON and oversized settings unreadable in loadScanLanes', () => {
    const m = new Map<string, string>();
    const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };

    // Duplicate key attempting to turn off matchCover silently
    m.set(SCAN_LANES_KEY, '{"floodPerBlock":32,"spamScoring":true,"privacySetTransfers":false,"matchCover":true,"matchCover":false}');
    expect(loadScanLanes(storage)).toEqual({ ...DEFAULT_SCAN_LANES, unreadable: true });

    // Oversized JSON payload (>16 KiB)
    m.set(SCAN_LANES_KEY, JSON.stringify({ floodPerBlock: 32, pad: 'a'.repeat(20_000) }));
    expect(loadScanLanes(storage)).toEqual({ ...DEFAULT_SCAN_LANES, unreadable: true });
  });

  it('fails closed without throwing in splitLanes, anonymitySet, and estimateSimilarTransfers on hostile inputs or reorged block hashes', async () => {
    expect(splitLanes(null as unknown as ScannedAnnouncement[], S_A)).toEqual({ trusted: [], open: [], suspected: 0 });
    expect(splitLanes([], null as unknown as string)).toEqual({ trusted: [], open: [], suspected: 0 });

    const setRes = anonymitySet({ chain: { ...BASE_SEPOLIA, blockTimeMs: Number.NaN }, routerBlocks: [10n], head: 100n, scannedFrom: 0n });
    expect(setRes.level).toBe('low');

    // Malformed chain.getLogsMaxRange
    const noopClient = { chainId: 84532, getLogs: () => Promise.resolve([]) } as unknown as RpcClient;
    expect(
      await estimateSimilarTransfers({ client: noopClient, chain: { ...BASE_SEPOLIA, getLogsMaxRange: 0 }, token: TOKEN, amount: 100n, head: 50n }),
    ).toEqual({ status: 'unknown', reason: 'error' });

    // Conflicting blockHash within same blockNumber (mid-window reorg) must fail closed to unknown
    const reorgClient = {
      chainId: 84532,
      getLogs: () =>
        Promise.resolve([
          { address: TOKEN, topics: [], data: '0x', blockNumber: '0x10', logIndex: '0x0', blockHash: `0x${'aa'.repeat(32)}` },
          { address: TOKEN, topics: [], data: '0x', blockNumber: '0x10', logIndex: '0x1', blockHash: `0x${'bb'.repeat(32)}` },
        ]),
    } as unknown as RpcClient;
    expect(await estimateSimilarTransfers({ client: reorgClient, chain: BASE_SEPOLIA, token: TOKEN, amount: 100n, head: 50n })).toEqual({
      status: 'unknown',
      reason: 'error',
    });

    // Malformed logIndex ('0xzz') must return unknown, never throw unhandled SyntaxError
    const badLogClient = {
      chainId: 84532,
      getLogs: () => Promise.resolve([{ address: TOKEN, topics: [], data: '0x', blockNumber: '0x10', logIndex: '0xzz' }]),
    } as unknown as RpcClient;
    expect(await estimateSimilarTransfers({ client: badLogClient, chain: BASE_SEPOLIA, token: TOKEN, amount: 100n, head: 50n })).toEqual({
      status: 'unknown',
      reason: 'error',
    });
  });

  it('requires exact 32-byte key and deduplicates mixed-case IDs in matchCover', () => {
    expect(() => createMatchCover(true, new Uint8Array(16))).toThrow();
    expect(() => createMatchCover(true, 'key' as unknown as Uint8Array)).toThrow();
    const cover = createMatchCover(true, KEY_A)!;
    const real = mkCover('0xAbCd:0', 5n, 0, 'real');
    const sameLower = mkCover('0xabcd:0', 5n, 0, 'dup');
    const plan = cover.plan([real], [sameLower]);
    expect(plan).toHaveLength(1);
    expect(plan[0]?.decoy).toBe(false);
    expect(() => cover.plan(null as unknown as CoverItem[], [])).toThrow();
  });
});
