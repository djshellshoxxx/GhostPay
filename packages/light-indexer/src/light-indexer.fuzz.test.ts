import { afterEach, describe, expect, it } from 'vitest';
import { decodeAnnouncementLog, type RawLog } from './abi.js';
import { ConfigError, parseConfig } from './config.js';
import { ANNOUNCER, FakeChain, encodeAnnouncementData, fakeAnn, hx } from './fake.testutil.js';
import { Indexer } from './ingest.js';
import { buildPage } from './page.js';
import { LogStore } from './store.js';
import {
  ANNOUNCEMENT_TOPIC,
  MAX_BLOCK_NUMBER,
  TESTNET_CHAIN_IDS,
  parseLogsQuery,
  type Hex,
  type QueryLimits,
} from './wire.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const randInt = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
const hexChars = '0123456789abcdefABCDEFxyz!';
const validHex = (r: () => number, byteLen: number): Hex => {
  let out = '0x';
  for (let i = 0; i < byteLen * 2; i++) out += '0123456789abcdefABCDEF'[randInt(r, 0, 21)];
  return out as Hex;
};
const wordHex = (n: bigint): string => n.toString(16).padStart(64, '0');

describe('light-indexer seeded fuzzing and property checks (10,000+ cases)', () => {
  it('fuzzes decodeAnnouncementLog across 3,000 structured and malformed ABI inputs without throwing', () => {
    const r = mulberry32(0x20261221);
    for (let i = 0; i < 3000; i++) {
      const mode = i % 5;
      if (mode === 0) {
        // Valid canonical roundtrip
        const pkBytes = randInt(r, 0, 48);
        const metaBytes = randInt(r, 0, 128);
        const pk = validHex(r, pkBytes);
        const meta = validHex(r, metaBytes);
        const schemeId = BigInt(randInt(r, 0, 1000)) * (1n << BigInt(randInt(r, 0, 128)));
        const stealth = validHex(r, 20);
        const caller = validHex(r, 20);
        const log: RawLog = {
          address: ANNOUNCER,
          topics: [
            ANNOUNCEMENT_TOPIC,
            `0x${wordHex(schemeId)}`,
            `0x${'0'.repeat(24)}${stealth.slice(2)}`,
            `0x${'0'.repeat(24)}${caller.slice(2)}`,
          ],
          data: encodeAnnouncementData(pk, meta),
          blockNumber: BigInt(i),
          blockHash: hx(1, 32),
          logIndex: 0,
          transactionHash: hx(2, 32),
          removed: false,
        };
        const d = decodeAnnouncementLog(log);
        expect(d).toEqual({
          schemeId,
          stealthAddress: stealth.toLowerCase(),
          caller: caller.toLowerCase(),
          ephemeralPublicKey: pk.toLowerCase(),
          metadata: meta.toLowerCase(),
        });
      } else {
        // Hostile / malformed mutations: wrong topics, dirty padding, aliasing offsets, non-hex
        const tLen = randInt(r, 0, 5);
        const topics: Hex[] = Array.from({ length: tLen }, (_, idx): Hex => {
          if (idx === 0 && r() < 0.7) return ANNOUNCEMENT_TOPIC;
          if (r() < 0.25) return `0x${Array.from({ length: 64 }, () => hexChars[randInt(r, 0, hexChars.length - 1)]).join('')}`;
          return `0x${Array.from({ length: randInt(r, 0, 70) }, () => '0123456789abcdef'[randInt(r, 0, 15)]).join('')}`;
        });
        let data: Hex;
        if (mode === 1) {
          // Alias offsets < 64
          const off0 = BigInt(randInt(r, 0, 2) * 16);
          const off1 = BigInt(randInt(r, 0, 3) * 16);
          data = `0x${wordHex(off0)}${wordHex(off1)}${'00'.repeat(64)}`;
        } else {
          data = `0x${Array.from({ length: randInt(r, 0, 280) }, () => hexChars[randInt(r, 0, hexChars.length - 1)]).join('')}`;
        }
        const raw: RawLog = {
          address: ANNOUNCER,
          topics,
          data,
          blockNumber: BigInt(i),
          blockHash: hx(1, 32),
          logIndex: 0,
          transactionHash: hx(2, 32),
          removed: false,
        };
        const out = decodeAnnouncementLog(raw);
        if (out !== undefined) {
          expect(out.ephemeralPublicKey).toMatch(/^0x(?:[0-9a-f]{2})*$/);
          expect(out.metadata).toMatch(/^0x(?:[0-9a-f]{2})*$/);
          expect(out.stealthAddress).toMatch(/^0x[0-9a-f]{40}$/);
        }
      }
    }
  });

  it('fuzzes parseLogsQuery across 3,000 random valid and hostile query strings', () => {
    const r = mulberry32(0x11223344);
    const limits: QueryLimits = {
      chainId: 31337,
      alignBlocks: 100,
      maxWindowBlocks: 500,
      maxPageSize: 100,
      defaultPageSize: 50,
      maxResponseBytes: 128 * 1024,
    };
    const badTokens = [
      'viewTag=ab',
      'stealthAddress=0x01',
      'caller=1',
      '__proto__=1',
      'constructor=2',
      '',
      'chainId=1',
      'pageSize=0',
      'pageSize=101',
      'from=-1',
      'from=00',
      'to=0x10',
      'from=%30',
      'cursor=0',
    ];
    for (let i = 0; i < 3000; i++) {
      if (i % 4 === 0) {
        const align = limits.alignBlocks;
        const fromBlock = BigInt(randInt(r, 0, 1000) * align);
        const spanWindows = randInt(r, 1, limits.maxWindowBlocks / align);
        const toBlock = fromBlock + BigInt(spanWindows * align) - 1n;
        const pageSize = randInt(r, 1, limits.maxPageSize);
        const hasCursor = r() < 0.5 && toBlock > fromBlock;
        const cursor = hasCursor ? fromBlock + BigInt(randInt(r, 1, Number(toBlock - fromBlock))) : undefined;
        const parts = [`chainId=31337`, `from=${fromBlock}`, `to=${toBlock}`, `pageSize=${pageSize}`];
        if (cursor !== undefined) parts.push(`cursor=${cursor}`);
        // Fisher-Yates shuffle with seeded PRNG
        for (let k = parts.length - 1; k > 0; k--) {
          const j = randInt(r, 0, k);
          [parts[k], parts[j]] = [parts[j]!, parts[k]!];
        }
        const parsed = parseLogsQuery(parts.join('&'), limits);
        expect(parsed).toEqual({
          ok: true,
          query: {
            chainId: 31337,
            from: fromBlock,
            to: toBlock,
            pageSize,
            ...(cursor !== undefined ? { cursor } : {}),
          },
        });
      } else {
        const from = randInt(r, 0, 1000);
        const to = randInt(r, 0, 1500);
        const parts = [
          `chainId=${r() < 0.8 ? 31337 : randInt(r, 0, 99999)}`,
          `from=${from}`,
          `to=${r() < 0.9 ? to : MAX_BLOCK_NUMBER + 1n}`,
          badTokens[randInt(r, 0, badTokens.length - 1)]!,
        ];
        const query = parts.slice(0, randInt(r, 1, 4)).join('&');
        const res = parseLogsQuery(query, limits);
        if (res.ok) {
          expect(res.query.chainId).toBe(limits.chainId);
          expect(res.query.to >= res.query.from).toBe(true);
          expect(res.query.to - res.query.from + 1n <= BigInt(limits.maxWindowBlocks)).toBe(true);
          expect(res.query.from % BigInt(limits.alignBlocks)).toBe(0n);
          expect((res.query.to + 1n) % BigInt(limits.alignBlocks)).toBe(0n);
          expect(res.query.pageSize).toBeGreaterThanOrEqual(1);
          expect(res.query.pageSize).toBeLessThanOrEqual(limits.maxPageSize);
        } else {
          expect(typeof res.code).toBe('string');
        }
      }
    }
  });

  it('fuzzes parseConfig across 2,000 arbitrary environments enforcing non-leaking errors and testnet invariant', () => {
    const r = mulberry32(0x55667788);
    const urls = [
      'https://rpc.example.org/secret-token-xyz',
      'https://alice:hunter2@rpc.example.org',
      'http://127.0.0.1:8545',
      'ws://127.0.0.1:8545',
      'file:///etc/passwd',
      'not-a-url',
      '',
    ];
    for (let i = 0; i < 2000; i++) {
      const chain = r() < 0.7 ? String(TESTNET_CHAIN_IDS[randInt(r, 0, TESTNET_CHAIN_IDS.length - 1)]) : String(randInt(r, -5, 100));
      const align = r() < 0.5 ? String(randInt(r, 1, 1_000_000)) : String(randInt(r, -10, 2_000_000));
      const env: Record<string, string | undefined> = {
        GHOSTPAY_INDEXER_RPC_URL: urls[randInt(r, 0, urls.length - 1)],
        GHOSTPAY_INDEXER_CHAIN_ID: chain,
        GHOSTPAY_INDEXER_ANNOUNCER: r() < 0.85 ? ANNOUNCER : '0xdead',
        GHOSTPAY_INDEXER_START_BLOCK: r() < 0.85 ? String(randInt(r, 0, 100_000)) : '-1',
        GHOSTPAY_INDEXER_ALIGN_BLOCKS: align,
        GHOSTPAY_INDEXER_CORS_ORIGINS: r() < 0.5 ? '' : r() < 0.5 ? 'https://app.example.org' : '*',
      };
      try {
        const cfg = parseConfig(env);
        expect(TESTNET_CHAIN_IDS).toContain(cfg.chainId);
        expect(cfg.maxWindowBlocks).toBeGreaterThanOrEqual(cfg.alignBlocks);
        expect(cfg.maxWindowBlocks).toBeLessThanOrEqual(1_000_000);
        const u = new URL(cfg.rpcUrl);
        expect(u.username).toBe('');
        expect(u.password).toBe('');
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        expect((e as Error).message).not.toMatch(/secret-token-xyz|hunter2|passwd/);
      }
    }
  });

  it('verifies pagination conservation, continuity, and reorg convergence over 2,000+ operations', async () => {
    const r = mulberry32(0x99887766);
    for (let trial = 0; trial < 40; trial++) {
      const chain = new FakeChain();
      const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
      cleanups.push(() => store.close());
      const ix = new Indexer({
        store,
        reader: chain,
        chainId: 31337,
        announcer: ANNOUNCER,
        batchBlocks: randInt(r, 5, 25),
        maxReorgDepth: 128,
      });

      // Interleave mining, reorgs, concurrent syncOnce calls, and paginated reads (~50 ops per trial = ~2,000 ops).
      for (let step = 0; step < 50; step++) {
        const op = randInt(r, 0, 4);
        if (op <= 2) {
          const mineN = randInt(r, 1, 8);
          chain.mine(
            mineN,
            (n) => {
              const cnt = r() < 0.35 ? randInt(r, 1, 4) : 0;
              return Array.from({ length: cnt }, (_, k) =>
                r() < 0.1
                  ? { stealth: hx(k, 20), data: '0x' } // undecodable -> omitted
                  : fakeAnn(Number(n) * 13 + k, randInt(r, 1, 200)),
              );
            },
            `m-${trial}-${step}`,
          );
        } else if (op === 3 && chain.blocks.length > 6) {
          const depth = randInt(r, 1, Math.min(5, chain.blocks.length - 1));
          const rep = randInt(r, 1, 6);
          chain.reorg(depth, rep, (n) => [fakeAnn(Number(n) + 77, randInt(r, 1, 100))], `f-${trial}-${step}`);
        }
        await Promise.all([ix.syncOnce(), ix.syncOnce()]);
      }
      while ((await ix.syncOnce()).kind === 'rolledBack' || (await ix.syncOnce()).kind === 'advanced') {
        // settle
      }
      while ((await ix.syncOnce()).kind !== 'idle') {
        // finish draining
      }

      const tip = store.tip()!;
      expect(tip.hash).toBe(chain.head.hash);

      // Paginate entire stored history [0, tip] under varying pageSize & response byte budgets and check conservation!
      const maxBytes = randInt(r, 64, 128) * 1024;
      const pageSize = randInt(r, 5, 40);
      let cursor: bigint | undefined;
      const collectedAnns: string[] = [];
      let collectedOmitted = 0;
      let prevHeaderHash: Hex | undefined;
      let nextExpectedBlock = 0n;

      for (;;) {
        const pageRes = buildPage(
          store,
          { chainId: 31337, from: 0n, to: tip.number, pageSize, ...(cursor !== undefined ? { cursor } : {}) },
          { announcer: ANNOUNCER, maxResponseBytes: maxBytes },
        );
        expect(pageRes.ok).toBe(true);
        if (!pageRes.ok) break;
        expect(Buffer.byteLength(pageRes.body, 'utf8')).toBeLessThanOrEqual(maxBytes);
        expect(pageRes.page.announcements.length).toBeLessThanOrEqual(pageSize);

        if (prevHeaderHash !== undefined) {
          expect(pageRes.page.headers[0]!.parentHash).toBe(prevHeaderHash);
        }
        for (const h of pageRes.page.headers) {
          expect(BigInt(h.number)).toBe(nextExpectedBlock);
          nextExpectedBlock++;
        }
        prevHeaderHash = pageRes.page.headers[pageRes.page.headers.length - 1]!.hash;
        collectedOmitted += pageRes.page.omitted;
        for (const a of pageRes.page.announcements) {
          collectedAnns.push(`${a.blockNumber}:${String(a.logIndex)}:${a.blockHash}`);
        }
        if (pageRes.page.next === null) break;
        cursor = BigInt(pageRes.page.next);
      }

      expect(nextExpectedBlock).toBe(tip.number + 1n);
      const wantAnns = store.announcements(0n, tip.number, 100_000).map((a) => `${a.blockNumber.toString()}:${String(a.logIndex)}:${a.blockHash}`);
      const wantOmitted = store.headers(0n, tip.number).reduce((s, h) => s + h.omitted, 0);
      expect(collectedAnns).toEqual(wantAnns);
      expect(collectedOmitted).toBe(wantOmitted);
    }
  });
});
