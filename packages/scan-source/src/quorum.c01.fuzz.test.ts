import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ScanSourceError,
  TESTNET_CHAIN_IDS,
  createQuorumSource,
  createRangeSource,
  normalizeSet,
  parseAnnouncement,
  setHash,
  type FetchResult,
  type Hex,
  type PublicLogSource,
  type RangeBackend,
  type ScanAnnouncement,
} from './index.js';

const RUNS = Math.max(100, Number(process.env['GHOSTPAY_C01_FUZZ_RUNS'] ?? 200) || 200);

const CHAIN_ID = TESTNET_CHAIN_IDS[0] ?? 31337;
const hexFill = (byte: number, len: number): Hex =>
  `0x${(byte & 0xff).toString(16).padStart(2, '0').repeat(len)}`;
const blockHashOf = (block: bigint, fork = 0): Hex =>
  `0x${(block * 131n + BigInt(fork) + 1n).toString(16).padStart(64, '0')}`;

function makeScanAnnouncement(opts: {
  readonly blockNumber: bigint;
  readonly logIndex: number;
  readonly seed: number;
  readonly fork?: number;
  readonly txHash?: Hex;
}): ScanAnnouncement {
  const bHash = blockHashOf(opts.blockNumber, opts.fork ?? 0);
  const s = opts.seed & 0xff;
  return {
    schemeId: 1n,
    stealthAddress: hexFill(s + 1, 20),
    caller: hexFill(s + 2, 20),
    ephemeralPublicKey: `0x02${((s + 3) & 0xff).toString(16).padStart(2, '0').repeat(32)}`,
    metadata: `0x${((s + 4) & 0xff).toString(16).padStart(2, '0')}aabb`,
    blockNumber: opts.blockNumber,
    blockHash: bHash,
    logIndex: opts.logIndex,
    ...(opts.txHash === undefined ? {} : { transactionHash: opts.txHash }),
    id: `${bHash}:${String(opts.logIndex)}`,
  };
}

function toRawRecord(a: ScanAnnouncement, upperCaseHex = false): Record<string, unknown> {
  const fmt = (h: string): string => (upperCaseHex ? `0x${h.slice(2).toUpperCase()}` : h);
  return {
    schemeId: a.schemeId.toString(),
    stealthAddress: fmt(a.stealthAddress),
    caller: fmt(a.caller),
    ephemeralPublicKey: fmt(a.ephemeralPublicKey),
    metadata: fmt(a.metadata),
    blockNumber: a.blockNumber.toString(),
    blockHash: fmt(a.blockHash),
    logIndex: a.logIndex,
    ...(a.transactionHash === undefined ? {} : { transactionHash: fmt(a.transactionHash) }),
  };
}

function permuteByWeights<T>(items: readonly T[], weights: readonly number[]): T[] {
  return items
    .map((item, idx) => ({ item, w: weights[idx] ?? idx }))
    .sort((a, b) => a.w - b.w)
    .map((x) => x.item);
}

const arbItemSpec = fc.record({
  blockOffset: fc.integer({ min: 0, max: 35 }),
  logIndex: fc.integer({ min: 0, max: 15 }),
  seed: fc.integer({ min: 0, max: 250 }),
  hasTx: fc.boolean(),
});

const arbConflictField = fc.constantFrom(
  'schemeId',
  'stealthAddress',
  'caller',
  'ephemeralPublicKey',
  'metadata',
  'blockNumber',
  'txDiff',
  'txDrop',
  'mixedCaseBlockHash',
);

const arbBadChainId = fc.oneof(
  fc.constantFrom(1, 10, 56, 137, 42161, 8453, 0, -1, 31337.5, Number.NaN, Number.POSITIVE_INFINITY),
  fc.integer({ min: 2, max: 10_000 }).filter((c) => !TESTNET_CHAIN_IDS.includes(c)),
);

const arbJsonLike: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: 'small' },
    fc.constant(null),
    fc.constant(undefined),
    fc.boolean(),
    fc.integer(),
    fc.double(),
    fc.string({ maxLength: 80 }),
    fc.array(tie('value'), { maxLength: 4 }),
    fc.dictionary(fc.string({ maxLength: 16 }), tie('value'), { maxKeys: 6 }),
  ),
})).value;

describe('quorum.c01 property fuzz tests', () => {
  it('(P4a) quorum intersection reconciles permutations, duplicates, and unequal coverages, and rejects provider disagreement', async () => {
    const reqFrom = 100n;
    const reqTo = 120n;
    const headNum = 130n;

    await fc.assert(
      fc.asyncProperty(
        fc.array(arbItemSpec, { minLength: 0, maxLength: 12 }),
        fc.array(fc.integer(), { minLength: 24, maxLength: 24 }),
        fc.integer({ min: 0, max: 15 }),
        fc.integer({ min: 0, max: 15 }),
        fc.constantFrom<'stealth' | 'metadata' | 'drop' | 'extra' | 'head'>(
          'stealth',
          'metadata',
          'drop',
          'extra',
          'head',
        ),
        fc.boolean(),
        async (specs, weights, padA, padB, tamperKind, failThirdSource) => {
          // Deduplicate coordinates (blockOffset, logIndex) so specs represent distinct logs.
          const uniqueMap = new Map<string, ScanAnnouncement>();
          for (const sp of specs) {
            const block = 90n + BigInt(sp.blockOffset); // spans [90..125], straddling reqFrom/reqTo
            const key = `${block.toString()}:${String(sp.logIndex)}`;
            if (!uniqueMap.has(key)) {
              uniqueMap.set(
                key,
                makeScanAnnouncement({
                  blockNumber: block,
                  logIndex: sp.logIndex,
                  seed: sp.seed,
                  ...(sp.hasTx ? { txHash: hexFill(sp.seed + 0x50, 32) } : {}),
                }),
              );
            }
          }
          const baseAll = [...uniqueMap.values()];
          const covA = { fromBlock: reqFrom - BigInt(padA), toBlock: reqTo + BigInt(padA % 6) };
          const covB = { fromBlock: reqFrom - BigInt(padB), toBlock: reqTo + BigInt(padB % 6) };
          const interFrom = covA.fromBlock > covB.fromBlock ? covA.fromBlock : covB.fromBlock;
          const interTo = covA.toBlock < covB.toBlock ? covA.toBlock : covB.toBlock;

          const inCovA = baseAll.filter((a) => a.blockNumber >= covA.fromBlock && a.blockNumber <= covA.toBlock);
          const inCovB = baseAll.filter((a) => a.blockNumber >= covB.fromBlock && a.blockNumber <= covB.toBlock);
          // Inject distinct noise strictly outside intersection into each source's wider padding window.
          const extraOutsideA =
            covA.fromBlock < interFrom
              ? [makeScanAnnouncement({ blockNumber: covA.fromBlock, logIndex: 99, seed: 211 })]
              : [];
          const extraOutsideB =
            covB.fromBlock < interFrom
              ? [makeScanAnnouncement({ blockNumber: covB.fromBlock, logIndex: 98, seed: 212 })]
              : [];

          const permA = permuteByWeights([...inCovA, ...extraOutsideA], weights);
          const permB = permuteByWeights([...inCovB, ...extraOutsideB], [...weights].reverse());

          const headHash = blockHashOf(headNum);
          const headHashUpper: Hex = `0x${headHash.slice(2).toUpperCase()}`;
          const srcA: PublicLogSource = {
            kind: 'range',
            integrity: 'unverified',
            fetch: () =>
              Promise.resolve<FetchResult>({
                announcements: permA,
                head: { number: headNum, hash: headHash },
                coverage: covA,
                skipped: 1,
              }),
          };
          const srcB: PublicLogSource = {
            kind: 'range',
            integrity: 'unverified',
            fetch: () =>
              Promise.resolve<FetchResult>({
                announcements: permB,
                head: { number: headNum, hash: headHashUpper },
                coverage: covB,
                skipped: 2,
              }),
          };
          const srcFailing: PublicLogSource = {
            kind: 'range',
            integrity: 'unverified',
            fetch: () => Promise.reject(new ScanSourceError('TRANSPORT', 'minority offline')),
          };

          const quorum = failThirdSource
            ? createQuorumSource([srcA, srcB, srcFailing], 2)
            : createQuorumSource([srcA, srcB], 2);

          const res = await quorum.fetch({ chainId: CHAIN_ID, fromBlock: reqFrom, toBlock: reqTo });
          const expectedIds = baseAll
            .filter((a) => a.blockNumber >= interFrom && a.blockNumber <= interTo)
            .map((a) => a.id)
            .sort();
          expect(res.coverage).toEqual({ fromBlock: interFrom, toBlock: interTo });
          expect(res.announcements.map((a) => a.id).sort()).toEqual(expectedIds);
          expect(res.head.number).toBe(headNum);

          // Range-backed quorum with permuted & duplicated raw records + out-of-window noise reconciles cleanly.
          const rawInReq = baseAll.filter((a) => a.blockNumber >= reqFrom && a.blockNumber <= reqTo);
          const rawWithDupsA = permuteByWeights(
            [...rawInReq.map((a) => toRawRecord(a, false)), ...rawInReq.slice(0, 3).map((a) => toRawRecord(a, true))],
            weights,
          );
          const rawWithDupsB = permuteByWeights(
            [...rawInReq.map((a) => toRawRecord(a, true)), ...rawInReq.slice(0, 2).map((a) => toRawRecord(a, false))],
            [...weights].reverse(),
          );
          const mkRange = (raw: readonly Record<string, unknown>[]): PublicLogSource => {
            const backend: RangeBackend = {
              getHead: () => Promise.resolve({ number: headNum, hash: headHash }),
              getAnnouncements: () => Promise.resolve(raw),
            };
            return createRangeSource({ chainId: CHAIN_ID, backend, windowBlocks: 100, align: 1, minSpan: 1 });
          };
          const rangeQuorum = createQuorumSource([mkRange(rawWithDupsA), mkRange(rawWithDupsB)], 2);
          const rangeRes = await rangeQuorum.fetch({ chainId: CHAIN_ID, fromBlock: reqFrom, toBlock: reqTo });
          expect(rangeRes.announcements).toEqual(normalizeSet(rawInReq, reqFrom, reqTo).announcements);

          // Any provider disagreement inside the intersection or head hash fails closed with SOURCE_DISAGREE.
          const inInter = baseAll.filter((a) => a.blockNumber >= interFrom && a.blockNumber <= interTo);
          const tamperedB: FetchResult = (() => {
            const baseResult: FetchResult = {
              announcements: permB,
              head: { number: headNum, hash: headHash },
              coverage: covB,
              skipped: 0,
            };
            if (tamperKind === 'head') {
              return { ...baseResult, head: { number: headNum, hash: blockHashOf(headNum, 9) } };
            }
            if (tamperKind === 'extra' || inInter.length === 0) {
              const injected = makeScanAnnouncement({ blockNumber: reqFrom, logIndex: 250, seed: 249 });
              return { ...baseResult, announcements: [...inCovB, injected] };
            }
            const target = inInter[0]!;
            if (tamperKind === 'drop') {
              return { ...baseResult, announcements: inCovB.filter((a) => a.id !== target.id) };
            }
            const mutatedTarget: ScanAnnouncement =
              tamperKind === 'stealth'
                ? { ...target, stealthAddress: hexFill(target.stealthAddress.startsWith('0xee') ? 0xef : 0xee, 20) }
                : { ...target, metadata: `${target.metadata}ff` as Hex };
            return {
              ...baseResult,
              announcements: inCovB.map((a) => (a.id === target.id ? mutatedTarget : a)),
            };
          })();

          await expect(
            createQuorumSource([srcA, { kind: 'range', integrity: 'unverified', fetch: () => Promise.resolve(tamperedB) }], 2).fetch({
              chainId: CHAIN_ID,
              fromBlock: reqFrom,
              toBlock: reqTo,
            }),
          ).rejects.toMatchObject({ code: 'SOURCE_DISAGREE' });
        },
      ),
      { numRuns: RUNS, seed: 0xc010004 },
    );
  }, RUNS > 500 ? 600_000 : 60_000);

  it('(P4b) normalizeSet and setHash are permutation/duplicate invariant and fail closed on conflicting (blockHash, logIndex)', () => {
    fc.assert(
      fc.property(
        fc.array(arbItemSpec, { minLength: 1, maxLength: 16 }),
        fc.array(fc.integer(), { minLength: 32, maxLength: 32 }),
        arbConflictField,
        (specs, weights, conflictField) => {
          const from = 100n;
          const to = 120n;
          const uniqueMap = new Map<string, ScanAnnouncement>();
          for (const sp of specs) {
            const block = 90n + BigInt(sp.blockOffset);
            const key = `${block.toString()}:${String(sp.logIndex)}`;
            if (!uniqueMap.has(key)) {
              uniqueMap.set(
                key,
                makeScanAnnouncement({
                  blockNumber: block,
                  logIndex: sp.logIndex,
                  seed: sp.seed,
                  ...(sp.hasTx ? { txHash: hexFill(sp.seed + 0x40, 32) } : {}),
                }),
              );
            }
          }
          const unique = [...uniqueMap.values()];
          const duplicated = [...unique, ...unique.slice(0, Math.min(4, unique.length)).map((a) => ({ ...a }))];
          const permuted = permuteByWeights(duplicated, weights);

          const normA = normalizeSet(unique, from, to);
          const normB = normalizeSet(permuted, from, to);
          expect(normB.announcements).toEqual(normA.announcements);
          expect(normB.dropped).toBe(duplicated.length - normA.announcements.length);
          expect(setHash(normB.announcements)).toBe(setHash([...normA.announcements].reverse()));

          // Verify strictly ascending (blockNumber, logIndex) ordering.
          for (let i = 1; i < normB.announcements.length; i += 1) {
            const prev = normB.announcements[i - 1]!;
            const curr = normB.announcements[i]!;
            expect(
              prev.blockNumber < curr.blockNumber ||
                (prev.blockNumber === curr.blockNumber && prev.logIndex < curr.logIndex),
            ).toBe(true);
          }

          // Conflicting content sharing (blockHash, logIndex) fails closed with INVALID_LOG in both orders.
          const base = unique[0]!;
          const conflict: ScanAnnouncement = (() => {
            switch (conflictField) {
              case 'schemeId':
                return { ...base, schemeId: 2n };
              case 'stealthAddress':
                return { ...base, stealthAddress: hexFill(0xfe, 20) };
              case 'caller':
                return { ...base, caller: hexFill(0xfd, 20) };
              case 'ephemeralPublicKey':
                return { ...base, ephemeralPublicKey: `0x03${'99'.repeat(32)}` };
              case 'metadata':
                return { ...base, metadata: `${base.metadata}00` as Hex };
              case 'blockNumber':
                return { ...base, blockNumber: base.blockNumber + 1n };
              case 'txDiff':
                return { ...base, transactionHash: hexFill(base.transactionHash === hexFill(0xaa, 32) ? 0xbb : 0xaa, 32) };
              case 'txDrop': {
                if (base.transactionHash !== undefined) {
                  const rest: ScanAnnouncement = {
                    schemeId: base.schemeId,
                    stealthAddress: base.stealthAddress,
                    caller: base.caller,
                    ephemeralPublicKey: base.ephemeralPublicKey,
                    metadata: base.metadata,
                    blockNumber: base.blockNumber,
                    blockHash: base.blockHash,
                    logIndex: base.logIndex,
                    id: base.id,
                  };
                  return rest;
                }
                return { ...base, transactionHash: hexFill(0xcc, 32) };
              }
              case 'mixedCaseBlockHash':
                return {
                  ...base,
                  blockHash: `0x${base.blockHash.slice(2).toUpperCase()}`,
                  metadata: `${base.metadata}11` as Hex,
                };
            }
          })();

          for (const pair of [
            [base, conflict],
            [conflict, base],
          ]) {
            let caught: unknown;
            try {
              normalizeSet(pair, 0n, 1000n);
            } catch (err) {
              caught = err;
            }
            expect(caught).toBeInstanceOf(ScanSourceError);
            expect((caught as ScanSourceError).code).toBe('INVALID_LOG');
          }
        },
      ),
      { numRuns: RUNS, seed: 0xc010005 },
    );
  }, RUNS > 500 ? 600_000 : 60_000);

  it('(P5) malformed logs, bad bounds, and chainId mismatches fail closed without throwing uncaught crashes', async () => {
    const validRaw = toRawRecord(makeScanAnnouncement({ blockNumber: 15n, logIndex: 1, seed: 7 }), true);

    await fc.assert(
      fc.asyncProperty(
        arbJsonLike,
        arbBadChainId,
        fc.bigInt({ min: -50n, max: 100n }),
        fc.bigInt({ min: -50n, max: 100n }),
        fc.integer({ min: -5, max: 5 }),
        async (junk, badChainId, b1, b2, badK) => {
          // 1. parseAnnouncement never throws on hostile/malformed records or throwing Proxy getters.
          const proxyRecord = new Proxy(
            {},
            {
              get(): unknown {
                throw new Error('hostile proxy getter');
              },
            },
          );
          for (const candidate of [junk, proxyRecord]) {
            const parsed = parseAnnouncement(candidate);
            if (parsed !== undefined) {
              expect(parsed.schemeId).toBe(1n);
              expect(parsed.stealthAddress).toBe(parsed.stealthAddress.toLowerCase());
              expect(parsed.caller).toBe(parsed.caller.toLowerCase());
              expect(parsed.ephemeralPublicKey).toBe(parsed.ephemeralPublicKey.toLowerCase());
              expect(parsed.metadata).toBe(parsed.metadata.toLowerCase());
              expect(parsed.blockHash).toBe(parsed.blockHash.toLowerCase());
              expect(parsed.id).toBe(`${parsed.blockHash}:${String(parsed.logIndex)}`);
            }
          }

          // Mutating single fields of a valid record fails cleanly to undefined (or drops bad txHash).
          const mutatedField = parseAnnouncement({ ...validRaw, schemeId: 2n });
          expect(mutatedField).toBeUndefined();
          const badTxIgnored = parseAnnouncement({ ...validRaw, transactionHash: '0x1234' });
          expect(badTxIgnored).toBeDefined();
          expect(badTxIgnored?.transactionHash).toBeUndefined();

          // 2. createRangeSource & createQuorumSource reject invalid chainIds, bad k, and invalid block ranges cleanly.
          const okResult: FetchResult = {
            announcements: [],
            head: { number: 20n, hash: blockHashOf(20n) },
            coverage: { fromBlock: 10n, toBlock: 20n },
            skipped: 0,
          };
          const okSource: PublicLogSource = {
            kind: 'range',
            integrity: 'unverified',
            fetch: () => Promise.resolve(okResult),
          };
          const quorum = createQuorumSource([okSource, okSource], 2);

          await expect(quorum.fetch({ chainId: badChainId, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({
            name: 'ScanSourceError',
            code: 'TESTNET_ONLY',
          });

          if (badK < 2 || badK > 2) {
            expect(() => createQuorumSource([okSource, okSource], badK)).toThrow(ScanSourceError);
          }

          if (b1 < 0n || b2 < b1) {
            await expect(quorum.fetch({ chainId: CHAIN_ID, fromBlock: b1, toBlock: b2 })).rejects.toMatchObject({
              name: 'ScanSourceError',
              code: 'INVALID_ARGUMENT',
            });
          }

          // 3. Hostile raw records inside RangeBackend behind Quorum either skip cleanly or fail with ScanSourceError.
          const hostileBackend: RangeBackend = {
            getHead: () => Promise.resolve({ number: 20n, hash: blockHashOf(20n) }),
            getAnnouncements: () => Promise.resolve([validRaw, junk, proxyRecord]),
          };
          const rangeA = createRangeSource({
            chainId: CHAIN_ID,
            backend: hostileBackend,
            windowBlocks: 100,
            align: 1,
            minSpan: 1,
          });
          const rangeB = createRangeSource({
            chainId: CHAIN_ID,
            backend: hostileBackend,
            windowBlocks: 100,
            align: 1,
            minSpan: 1,
          });
          try {
            const res = await createQuorumSource([rangeA, rangeB], 2).fetch({
              chainId: CHAIN_ID,
              fromBlock: 10n,
              toBlock: 20n,
            });
            expect(res.announcements.length).toBeLessThanOrEqual(3);
            expect(res.skipped).toBeGreaterThanOrEqual(1);
          } catch (err) {
            expect(err).toBeInstanceOf(ScanSourceError);
          }
        },
      ),
      { numRuns: RUNS, seed: 0xc010006 },
    );
  }, RUNS > 500 ? 600_000 : 60_000);
});
