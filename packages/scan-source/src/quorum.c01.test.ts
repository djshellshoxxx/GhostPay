import { PirServer, packPages } from '@ghostpay/pir-two-server';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { ScanSourceError } from './errors.js';
import { createIndexerSource } from './indexer.js';
import { createLightSource } from './light.js';
import { createPir2Source } from './pir2.js';
import { createQuorumSource } from './quorum.js';
import { createRangeSource } from './range.js';
import { blockHash, buildShard, fakeIndexer, fakeSecond, headOf, pirTransport, rawAnn } from './testutil.js';
import type { FetchResult, Hex, LightClient, PublicLogSource, RangeBackend, ScanAnnouncement } from './types.js';
import { normalizeSet, parseAnnouncement, setHash } from './validate.js';

const H_ZERO: Hex = `0x${'00'.repeat(32)}`;
const H_HEAD: Hex = `0x${'ab'.repeat(32)}`;
const H_HEAD_UPPER: Hex = `0x${'AB'.repeat(32)}`;
const H_DIFF: Hex = `0x${'cd'.repeat(32)}`;
const TX_A: Hex = `0x${'ef'.repeat(32)}`;
const TX_B: Hex = `0x${'fe'.repeat(32)}`;
const ADDR_A: Hex = `0x${'11'.repeat(20)}`;
const ADDR_B: Hex = `0x${'22'.repeat(20)}`;
const ADDR_C: Hex = `0x${'33'.repeat(20)}`;
const PUB_A: Hex = `0x02${'44'.repeat(32)}`;
const PUB_B: Hex = `0x03${'55'.repeat(32)}`;

function makeAnn(index: number, blockNumber = 15n): ScanAnnouncement {
  const bHash: Hex = `0x${index.toString(16).padStart(64, '0')}`;
  return {
    schemeId: 1n,
    stealthAddress: ADDR_A,
    caller: ADDR_B,
    ephemeralPublicKey: PUB_A,
    metadata: '0xaa',
    blockNumber,
    blockHash: bHash,
    logIndex: index,
    id: `${bHash}:${String(index)}`,
  };
}

function fakeSource(result: FetchResult): PublicLogSource {
  return {
    kind: 'range',
    integrity: 'unverified',
    fetch: () => Promise.resolve(result),
  };
}

function refSetHashSmall(anns: readonly ScanAnnouncement[]): string {
  const sorted = [...anns].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const parts = sorted.map((a) =>
    sha256(
      utf8ToBytes(
        [a.schemeId.toString(), a.stealthAddress, a.caller, a.ephemeralPublicKey, a.metadata, a.blockNumber.toString(), a.blockHash, String(a.logIndex)].join('|'),
      ),
    ),
  );
  return bytesToHex(sha256(concatBytes(...parts)));
}

describe('M02a scan-source hardening (quorum, validate, light)', () => {
  describe('quorum bounds & testnet validation', () => {
    it('rejects non-testnet chainIds and invalid block ranges without querying sources', async () => {
      const fetchSpy = vi.fn(() =>
        Promise.resolve<FetchResult>({
          announcements: [],
          head: { number: 25n, hash: H_HEAD },
          coverage: { fromBlock: 10n, toBlock: 20n },
          skipped: 0,
        }),
      );
      const q = createQuorumSource(
        [
          { kind: 'range', integrity: 'unverified', fetch: fetchSpy },
          { kind: 'range', integrity: 'unverified', fetch: fetchSpy },
        ],
        2,
      );

      await expect(q.fetch({ chainId: 1, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({ code: 'TESTNET_ONLY' });
      await expect(q.fetch({ chainId: 31337.5, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({ code: 'TESTNET_ONLY' });
      await expect(q.fetch({ chainId: 84532, fromBlock: -1n, toBlock: 20n })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(q.fetch({ chainId: 84532, fromBlock: 25n, toBlock: 20n })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(q.fetch({ chainId: 84532, fromBlock: 0n, toBlock: -1n })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(fetchSpy).not.toHaveBeenCalled();

      const ok = await q.fetch({ chainId: 11155111, fromBlock: 10n, toBlock: 20n });
      expect(ok.head.number).toBe(25n);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('quorum disjoint windows, OUT_OF_RANGE, coverage shrinkage & head hash case', () => {
    it('preserves disjoint-window SOURCE_DISAGREE even if all heads are behind fromBlock', async () => {
      const a: FetchResult = { announcements: [], head: { number: 10n, hash: H_HEAD }, coverage: { fromBlock: 0n, toBlock: 5n }, skipped: 0 };
      const b: FetchResult = { announcements: [], head: { number: 15n, hash: H_HEAD }, coverage: { fromBlock: 10n, toBlock: 15n }, skipped: 0 };
      await expect(createQuorumSource([fakeSource(a), fakeSource(b)], 2).fetch({ chainId: 84532, fromBlock: 100n, toBlock: 200n })).rejects.toMatchObject({
        code: 'SOURCE_DISAGREE',
      });
    });

    it('fails with OUT_OF_RANGE when all fulfilled sources have head < fromBlock and overlapping coverage', async () => {
      const a: FetchResult = { announcements: [], head: { number: 1000n, hash: H_HEAD }, coverage: { fromBlock: 1000n, toBlock: 1000n }, skipped: 0 };
      const b: FetchResult = { announcements: [], head: { number: 1100n, hash: H_HEAD }, coverage: { fromBlock: 1000n, toBlock: 1100n }, skipped: 0 };
      await expect(createQuorumSource([fakeSource(a), fakeSource(b)], 2).fetch({ chainId: 84532, fromBlock: 1200n, toBlock: 1700n })).rejects.toMatchObject({
        code: 'OUT_OF_RANGE',
      });
    });

    it('fails with SOURCE_DISAGREE when a single source lags behind fromBlock or shrinks coverage', async () => {
      const full: FetchResult = {
        announcements: [makeAnn(1, 15n)],
        head: { number: 25n, hash: H_HEAD },
        coverage: { fromBlock: 10n, toBlock: 20n },
        skipped: 0,
      };
      const shrunkTo: FetchResult = { ...full, announcements: [], coverage: { fromBlock: 10n, toBlock: 18n } };
      const shrunkFrom: FetchResult = { ...full, announcements: [], coverage: { fromBlock: 11n, toBlock: 20n } };
      const lowHead: FetchResult = { ...full, announcements: [], head: { number: 5n, hash: H_DIFF }, coverage: { fromBlock: 0n, toBlock: 15n } };
      const negHead: FetchResult = { ...full, announcements: [], head: { number: -1n, hash: H_DIFF }, coverage: { fromBlock: 0n, toBlock: 15n } };

      await expect(createQuorumSource([fakeSource(full), fakeSource(shrunkTo)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({
        code: 'SOURCE_DISAGREE',
      });
      await expect(createQuorumSource([fakeSource(full), fakeSource(shrunkFrom)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({
        code: 'SOURCE_DISAGREE',
      });
      await expect(createQuorumSource([fakeSource(full), fakeSource(lowHead)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({
        code: 'SOURCE_DISAGREE',
      });
      await expect(createQuorumSource([fakeSource(full), fakeSource(negHead)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({
        code: 'SOURCE_DISAGREE',
      });

      const clampedA: FetchResult = { announcements: [], head: { number: 15n, hash: H_HEAD }, coverage: { fromBlock: 10n, toBlock: 14n }, skipped: 0 };
      const clampedB: FetchResult = { announcements: [], head: { number: 25n, hash: H_HEAD }, coverage: { fromBlock: 10n, toBlock: 20n }, skipped: 0 };
      await expect(createQuorumSource([fakeSource(clampedA), fakeSource(clampedB)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({
        code: 'SOURCE_DISAGREE',
      });
    });

    it('compares head hashes case-insensitively and preserves best head selection', async () => {
      const lower: FetchResult = {
        announcements: [makeAnn(1, 15n)],
        head: { number: 25n, hash: H_HEAD },
        coverage: { fromBlock: 10n, toBlock: 20n },
        skipped: 0,
      };
      const upper: FetchResult = {
        announcements: [makeAnn(1, 15n)],
        head: { number: 25n, hash: H_HEAD_UPPER },
        coverage: { fromBlock: 10n, toBlock: 20n },
        skipped: 0,
      };
      const higher: FetchResult = {
        announcements: [makeAnn(1, 15n)],
        head: { number: 30n, hash: H_DIFF },
        coverage: { fromBlock: 10n, toBlock: 20n },
        skipped: 0,
      };

      const resSame = await createQuorumSource([fakeSource(lower), fakeSource(upper)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n });
      expect(resSame.head.number).toBe(25n);
      expect(resSame.head.hash.toLowerCase()).toBe(H_HEAD);

      const resBest = await createQuorumSource([fakeSource(lower), fakeSource(upper), fakeSource(higher)], 3).fetch({
        chainId: 84532,
        fromBlock: 10n,
        toBlock: 20n,
      });
      expect(resBest.head).toEqual({ number: 30n, hash: H_DIFF });

      const diffSameHeight: FetchResult = { ...lower, head: { number: 25n, hash: H_DIFF } };
      await expect(createQuorumSource([fakeSource(lower), fakeSource(diffSameHeight)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({
        code: 'SOURCE_DISAGREE',
      });
    });
  });

  describe('quorum skipped & rejected counts', () => {
    it('does not multiply skipped across k agreeing sources', async () => {
      const a: FetchResult = { announcements: [makeAnn(1, 15n)], head: { number: 25n, hash: H_HEAD }, coverage: { fromBlock: 10n, toBlock: 20n }, skipped: 5 };
      const b: FetchResult = { announcements: [makeAnn(1, 15n)], head: { number: 25n, hash: H_HEAD }, coverage: { fromBlock: 10n, toBlock: 20n }, skipped: 5 };
      const c: FetchResult = { announcements: [makeAnn(1, 15n)], head: { number: 25n, hash: H_HEAD }, coverage: { fromBlock: 10n, toBlock: 20n }, skipped: 5 };

      const resEqual = await createQuorumSource([fakeSource(a), fakeSource(b), fakeSource(c)], 3).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n });
      expect(resEqual.skipped).toBe(5);
      expect(resEqual.rejected).toBeUndefined();

      const lowSkip: FetchResult = { ...a, skipped: 2 };
      const resMax = await createQuorumSource([fakeSource(a), fakeSource(lowSkip)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n });
      expect(resMax.skipped).toBe(5);
    });

    it('propagates non-zero rejected counts from child sources without hiding or multiplying', async () => {
      const idx1: FetchResult = {
        announcements: [makeAnn(1, 15n)],
        head: { number: 25n, hash: H_HEAD },
        coverage: { fromBlock: 10n, toBlock: 20n },
        skipped: 3,
        rejected: 2,
      };
      const idx2: FetchResult = { ...idx1 };
      const idxLower: FetchResult = { ...idx1, rejected: 1 };
      const rangeNoRejected: FetchResult = {
        announcements: [makeAnn(1, 15n)],
        head: { number: 25n, hash: H_HEAD },
        coverage: { fromBlock: 10n, toBlock: 20n },
        skipped: 1,
      };
      const zeroRejected: FetchResult = { ...rangeNoRejected, rejected: 0 };

      const resSame = await createQuorumSource([fakeSource(idx1), fakeSource(idx2)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n });
      expect(resSame.rejected).toBe(2);

      const resMixed = await createQuorumSource([fakeSource(idx1), fakeSource(rangeNoRejected), fakeSource(idxLower)], 3).fetch({
        chainId: 84532,
        fromBlock: 10n,
        toBlock: 20n,
      });
      expect(resMixed.rejected).toBe(2);

      const resZero = await createQuorumSource([fakeSource(rangeNoRejected), fakeSource(zeroRejected)], 2).fetch({
        chainId: 84532,
        fromBlock: 10n,
        toBlock: 20n,
      });
      expect(resZero.rejected).toBeUndefined();
    });

    it('indexer handles conflicting duplicate outside requested range without inflating rejected', async () => {
      const outside = rawAnn(1100, 0);
      const outsideConflict = { ...outside, metadata: '0xcdcd' };
      const src = createIndexerSource({
        chainId: 31337,
        baseUrl: 'https://i.example.org',
        transport: fakeIndexer({ extraRaw: [outside, outsideConflict] }),
        secondSource: fakeSecond(),
      });
      const res = await src.fetch({ chainId: 31337, fromBlock: 1200n, toBlock: 1700n });
      expect(res.rejected).toBeUndefined();
      expect(res.skipped).toBe(1);
    });
  });

  describe('quorum AbortSignal propagation', () => {
    it('propagates pre-aborted signal cleanly without querying sources or returning QUORUM_UNAVAILABLE', async () => {
      const ctl = new AbortController();
      ctl.abort();
      const fetchSpy = vi.fn(() => Promise.reject(new Error('should not run')));
      const s: PublicLogSource = { kind: 'range', integrity: 'unverified', fetch: fetchSpy };
      const q = createQuorumSource([s, s], 2);

      await expect(q.fetch({ chainId: 31337, fromBlock: 10n, toBlock: 20n }, ctl.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('propagates in-flight abort cleanly even when sources wrap abort as TRANSPORT or hang', async () => {
      const ctl = new AbortController();
      const abortingIndexerLike: PublicLogSource = {
        kind: 'indexer',
        integrity: 'unverified',
        fetch: (_req, sig) =>
          new Promise((_resolve, reject) => {
            sig?.addEventListener(
              'abort',
              () => {
                reject(new ScanSourceError('TRANSPORT', 'indexer request failed'));
              },
              { once: true },
            );
          }),
      };
      const hangingSource: PublicLogSource = {
        kind: 'range',
        integrity: 'unverified',
        fetch: () => new Promise(() => undefined),
      };

      const q = createQuorumSource([abortingIndexerLike, hangingSource], 2);
      const pending = q.fetch({ chainId: 31337, fromBlock: 10n, toBlock: 20n }, ctl.signal);
      ctl.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('propagates custom abort reason and cleans up listener when non-aborted fetch completes', async () => {
      const customReason = new Error('custom-cancel');
      const ctl1 = new AbortController();
      const rejectingSource: PublicLogSource = {
        kind: 'range',
        integrity: 'unverified',
        fetch: (_req, sig) =>
          new Promise((_resolve, reject) => {
            sig?.addEventListener('abort', () => reject(new DOMException('inner', 'AbortError')), { once: true });
          }),
      };
      const p1 = createQuorumSource([rejectingSource, rejectingSource], 2).fetch({ chainId: 31337, fromBlock: 10n, toBlock: 20n }, ctl1.signal);
      ctl1.abort(customReason);
      await expect(p1).rejects.toBe(customReason);

      const ctl2 = new AbortController();
      const removeSpy = vi.spyOn(ctl2.signal, 'removeEventListener');
      const ok: FetchResult = { announcements: [], head: { number: 25n, hash: H_HEAD }, coverage: { fromBlock: 10n, toBlock: 20n }, skipped: 0 };
      const res = await createQuorumSource([fakeSource(ok), fakeSource(ok)], 2).fetch({ chainId: 31337, fromBlock: 10n, toBlock: 20n }, ctl2.signal);
      expect(res.head.number).toBe(25n);
      expect(removeSpy).toHaveBeenCalledTimes(1);

      const ctl3 = new AbortController();
      const p3 = createQuorumSource([rejectingSource, rejectingSource], 2).fetch({ chainId: 31337, fromBlock: 10n, toBlock: 20n }, ctl3.signal);
      ctl3.abort('string-cancel');
      await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
    });
  });

  describe('light source case-insensitive blockHash comparison', () => {
    it('accepts uppercase head.hash matching lowercase announcement blockHash in the same block', async () => {
      const headNum = 1500n;
      const lowerHash = blockHash(headNum);
      const upperHash: Hex = `0x${lowerHash.slice(2).toUpperCase()}`;
      const ann = parseAnnouncement(rawAnn(1500, 1));
      if (!ann) throw new Error('fixture');

      const inner: PublicLogSource = {
        kind: 'range',
        integrity: 'unverified',
        fetch: () =>
          Promise.resolve({
            announcements: [ann],
            head: { number: headNum, hash: upperHash },
            coverage: { fromBlock: 1000n, toBlock: 1500n },
            skipped: 0,
          }),
      };
      const lc: LightClient = {
        head: () => Promise.resolve({ number: headNum, hash: upperHash }),
        blockHash: (n) => Promise.resolve(n === headNum ? upperHash : blockHash(n)),
        getBalance: () => Promise.resolve(0n),
        getTransactionCount: () => Promise.resolve(0n),
        getCode: () => Promise.resolve('0x'),
        getStorageAt: () => Promise.resolve('0x00'),
        verifiesLogs: false,
      };

      const res = await createLightSource({ chainId: 31337, lc, inner }).fetch({ chainId: 31337, fromBlock: 1200n, toBlock: 1500n });
      expect(res.announcements).toEqual([ann]);

      const conflictingInner: PublicLogSource = {
        kind: 'range',
        integrity: 'unverified',
        fetch: () =>
          Promise.resolve({
            announcements: [ann],
            head: { number: headNum, hash: H_DIFF },
            coverage: { fromBlock: 1000n, toBlock: 1500n },
            skipped: 0,
          }),
      };
      await expect(createLightSource({ chainId: 31337, lc, inner: conflictingInner }).fetch({ chainId: 31337, fromBlock: 1200n, toBlock: 1500n })).rejects.toMatchObject({
        code: 'HEAD_MISMATCH',
      });
    });

    it('accepts range source returning uppercase head.hash at an announcement block', async () => {
      const headNum = 1500n;
      const upperHeadHash: Hex = `0x${blockHash(headNum).slice(2).toUpperCase()}`;
      const be = {
        getHead: () => Promise.resolve({ number: headNum, hash: upperHeadHash }),
        getAnnouncements: () => Promise.resolve([rawAnn(1500, 1), rawAnn(1500, 2)]),
      };
      const inner = createRangeSource({ chainId: 31337, backend: be });
      const lc: LightClient = {
        head: () => Promise.resolve({ number: headNum, hash: upperHeadHash }),
        blockHash: (n) => Promise.resolve(blockHash(n)),
        getBalance: () => Promise.resolve(0n),
        getTransactionCount: () => Promise.resolve(0n),
        getCode: () => Promise.resolve('0x'),
        getStorageAt: () => Promise.resolve('0x00'),
        verifiesLogs: false,
      };

      const res = await createLightSource({ chainId: 31337, lc, inner }).fetch({ chainId: 31337, fromBlock: 1200n, toBlock: 1500n });
      expect(res.announcements).toHaveLength(2);
    });
  });

  describe('validate.normalizeSet conflicting duplicates & setHash large sets', () => {
    const baseNoTx: ScanAnnouncement = {
      schemeId: 1n,
      stealthAddress: ADDR_A,
      caller: ADDR_B,
      ephemeralPublicKey: PUB_A,
      metadata: '0xaa',
      blockNumber: 15n,
      blockHash: H_HEAD,
      logIndex: 3,
      id: `${H_HEAD}:3`,
    };
    const base: ScanAnnouncement = {
      ...baseNoTx,
      transactionHash: TX_A,
    };

    it('deduplicates identical announcements (including matching transactionHash or both undefined)', () => {
      expect(normalizeSet([base, { ...base }], 10n, 20n)).toEqual({ announcements: [base], dropped: 1 });
      expect(normalizeSet([baseNoTx, { ...baseNoTx }], 10n, 20n)).toEqual({ announcements: [baseNoTx], dropped: 1 });
    });

    it.each<[string, ScanAnnouncement]>([
      ['schemeId', { ...base, schemeId: 2n }],
      ['stealthAddress', { ...base, stealthAddress: ADDR_C }],
      ['caller', { ...base, caller: ADDR_C }],
      ['ephemeralPublicKey', { ...base, ephemeralPublicKey: PUB_B }],
      ['metadata', { ...base, metadata: '0xbb' }],
      ['blockNumber inside window', { ...base, blockNumber: 16n }],
      ['blockNumber outside window', { ...base, blockNumber: 25n }],
      ['transactionHash differs', { ...base, transactionHash: TX_B }],
      ['transactionHash missing on duplicate', baseNoTx],
      ['mixed-case blockHash key conflict', { ...base, blockHash: H_HEAD_UPPER, metadata: '0xcc' }],
    ])('fails closed with INVALID_LOG when duplicate at blockHash:logIndex differs in %s', (_field, conflict) => {
      expect(() => normalizeSet([base, conflict], 10n, 20n)).toThrow(ScanSourceError);
      try {
        normalizeSet([base, conflict], 10n, 20n);
      } catch (e) {
        expect(e).toBeInstanceOf(ScanSourceError);
        expect((e as ScanSourceError).code).toBe('INVALID_LOG');
      }
      try {
        normalizeSet([conflict, base], 10n, 20n);
      } catch (e) {
        expect((e as ScanSourceError).code).toBe('INVALID_LOG');
      }
    });

    it('createRangeSource fails closed with INVALID_LOG on conflicting duplicate logs from backend', async () => {
      const rawA = rawAnn(1500, 1);
      const rawConflict = { ...rawA, stealthAddress: ADDR_C };
      const be: RangeBackend = {
        getHead: () => Promise.resolve(headOf()),
        getAnnouncements: () => Promise.resolve([rawA, rawConflict]),
      };
      await expect(createRangeSource({ chainId: 31337, backend: be }).fetch({ chainId: 31337, fromBlock: 1200n, toBlock: 1700n })).rejects.toMatchObject({
        code: 'INVALID_LOG',
      });
    });

    it('createPir2Source passes on valid shard and fails closed with INVALID_LOG on conflicting blockHash:logIndex', async () => {
      const s = buildShard();
      const t = pirTransport({ 'a.example.org': s.pir, 'b.example.net': s.pir });
      const pir = createPir2Source({
        chainId: 31337,
        servers: ['https://a.example.org', 'https://b.example.net'],
        transport: [t, t],
        thirdSourceBlockHash: (n) => Promise.resolve(blockHash(n)),
        epoch: { pagesPerEpoch: 40 },
        allowSameOperatorNoPrivacy: true,
      });
      const res = await pir.fetch({ chainId: 31337, fromBlock: 1500n, toBlock: 1510n });
      expect(res.announcements.length).toBeGreaterThan(0);

      const a1 = {
        schemeId: 1n,
        stealthAddress: ADDR_A,
        caller: ADDR_B,
        ephemeralPublicKey: PUB_A,
        metadata: '0xaa',
        blockNumber: 1500n,
        blockHash: H_HEAD,
        logIndex: 0,
      };
      const a2 = { ...a1, blockNumber: 1501n, stealthAddress: ADDR_C };
      const bad = packPages([a1, a2], { chainId: 31337, fromBlock: 1000n, toBlock: 1999n, headHash: blockHash(1999n) }, 512);
      const tBad = pirTransport({
        'a.example.org': new PirServer(bad.pages, bad.manifest),
        'b.example.net': new PirServer(bad.pages, bad.manifest),
      });
      const pirBad = createPir2Source({
        chainId: 31337,
        servers: ['https://a.example.org', 'https://b.example.net'],
        transport: [tBad, tBad],
        thirdSourceBlockHash: (n) => Promise.resolve(blockHash(n)),
        epoch: { pagesPerEpoch: 40 },
      });
      await expect(pirBad.fetch({ chainId: 31337, fromBlock: 1500n, toBlock: 1510n })).rejects.toMatchObject({
        code: 'INVALID_LOG',
      });
    });

    it('setHash matches concatBytes reference on small sets (including equal ids) and handles 140k announcements without stack overflow', () => {
      fc.assert(
        fc.property(fc.array(fc.integer({ min: 0, max: 5000 }), { maxLength: 25 }), (indices) => {
          const anns = indices.map((n, i) => makeAnn(n + i * 10000, BigInt(100 + i)));
          expect(setHash(anns)).toBe(refSetHashSmall(anns));
        }),
        { seed: 0x534301, numRuns: 40 },
      );

      const dup = makeAnn(1, 15n);
      expect(setHash([dup, { ...dup }])).toBe(refSetHashSmall([dup, { ...dup }]));

      const large: ScanAnnouncement[] = new Array<ScanAnnouncement>(140_000);
      for (let i = 0; i < large.length; i += 1) {
        large[i] = {
          schemeId: 1n,
          stealthAddress: ADDR_A,
          caller: ADDR_B,
          ephemeralPublicKey: PUB_A,
          metadata: '0xaa',
          blockNumber: BigInt(i),
          blockHash: H_ZERO,
          logIndex: i,
          id: `${H_ZERO}:${String(i).padStart(6, '0')}`,
        };
      }
      const digest = setHash(large);
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    });
  });
});
