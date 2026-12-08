import fc from 'fast-check';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { numberToBytesBE } from '@noble/curves/utils.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { encodeAbiParameters, getAddress } from 'viem/utils';
import { describe, expect, it } from 'vitest';
import { CURVE_ORDER, parseCompressedPoint } from '@ghostpay/core-crypto';
import {
  ANNOUNCEMENT_TOPIC,
  ChainAdapterError,
  claimPairKey,
  dedupeClaims,
  validateAnnouncementLog,
  type Address,
  type ClaimedPayment,
  type Hex,
  type RpcLog,
  type ScannedAnnouncement,
} from './index.js';

const RUNS = Math.max(100, Number(process.env['GHOSTPAY_C01_FUZZ_RUNS'] ?? 200) || 200);
const TEST_TIMEOUT_MS = RUNS > 500 ? 600_000 : 60_000;

const ANNOUNCER = getAddress('0x55649E01B5Df198D18D95b5cc5051630cfD45564');
const SCHEME_TOPIC = `0x${1n.toString(16).padStart(64, '0')}`;
const arbScalar = fc.bigInt({ min: 1n, max: CURVE_ORDER - 1n });
const arbBytes = (len: number): fc.Arbitrary<Uint8Array> => fc.uint8Array({ minLength: len, maxLength: len });

const hex0x = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
const topicAddr = (addr: Address): Hex => `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;

function toCase(h: string, upper: boolean): string {
  return upper ? `0x${h.slice(2).toUpperCase()}` : h.toLowerCase();
}

function permuteByWeights<T>(items: readonly T[], weights: readonly number[]): T[] {
  return items
    .map((item, idx) => ({ item, w: weights[idx] ?? idx }))
    .sort((a, b) => a.w - b.w)
    .map((x) => x.item);
}

function makeScanned(opts: {
  readonly stealth: Address;
  readonly eph: Hex;
  readonly caller: Address;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly logIndex: number;
  readonly txHash?: Hex;
}): ScannedAnnouncement {
  return {
    schemeId: 1n,
    stealthAddress: opts.stealth,
    caller: opts.caller,
    ephemeralPublicKey: opts.eph,
    metadata: '0xaa',
    blockNumber: opts.blockNumber,
    blockHash: opts.blockHash,
    logIndex: opts.logIndex,
    ...(opts.txHash === undefined ? {} : { transactionHash: opts.txHash }),
    id: `${opts.blockHash}:${String(opts.logIndex)}`,
  };
}

describe('scanner.c01 property fuzz tests', () => {
  it('(P6a) validateAnnouncementLog accepts well-formed logs and normalizes EIP-55 addresses & optional txHash', () => {
    fc.assert(
      fc.property(
        arbScalar,
        arbBytes(20),
        arbBytes(20),
        fc.uint8Array({ minLength: 1, maxLength: 96 }),
        arbBytes(32),
        fc.bigInt({ min: 100n, max: 500n }),
        fc.integer({ min: 0, max: 0xffffff }),
        fc.option(arbBytes(32), { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        (ephScalar, stealthBytes, callerBytes, metaBytes, blockHashBytes, blockNum, logIdx, txBytes, upperLog, badTx) => {
          const eph = hex0x(secp256k1.getPublicKey(numberToBytesBE(ephScalar, 32), true));
          const stealth = getAddress(hex0x(stealthBytes));
          const caller = getAddress(hex0x(callerBytes));
          const metadata = hex0x(metaBytes);
          const blockHash = hex0x(blockHashBytes);
          const data = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [eph, metadata]);
          const txRaw =
            txBytes === undefined
              ? undefined
              : badTx
                ? `${hex0x(txBytes.subarray(0, 16))}`
                : toCase(hex0x(txBytes), upperLog);

          const log: RpcLog = {
            address: toCase(ANNOUNCER, upperLog),
            topics: [
              toCase(ANNOUNCEMENT_TOPIC, upperLog),
              toCase(SCHEME_TOPIC, upperLog),
              toCase(topicAddr(stealth), upperLog),
              toCase(topicAddr(caller), upperLog),
            ],
            data: toCase(data, upperLog),
            blockNumber: `0x${blockNum.toString(16)}`,
            blockHash,
            logIndex: `0x${logIdx.toString(16)}`,
            ...(txRaw === undefined ? {} : { transactionHash: txRaw }),
          };

          const parsed = validateAnnouncementLog(log, ANNOUNCER, 1n, 100n, 500n);
          expect(parsed).toBeDefined();
          expect(parsed?.schemeId).toBe(1n);
          expect(parsed?.stealthAddress).toBe(stealth);
          expect(parsed?.caller).toBe(caller);
          expect(parsed?.ephemeralPublicKey.toLowerCase()).toBe(eph.toLowerCase());
          expect(parsed?.metadata.toLowerCase()).toBe(metadata.toLowerCase());
          expect(parsed?.blockNumber).toBe(blockNum);
          expect(parsed?.blockHash).toBe(blockHash);
          expect(parsed?.logIndex).toBe(logIdx);
          expect(parsed?.id).toBe(`${blockHash}:${String(logIdx)}`);
          if (txBytes === undefined || badTx) {
            expect(parsed?.transactionHash).toBeUndefined();
          } else {
            expect(parsed?.transactionHash).toBe(hex0x(txBytes));
          }
        },
      ),
      { numRuns: RUNS, seed: 0xc010007 },
    );
  }, TEST_TIMEOUT_MS);

  it('(P6b) validateAnnouncementLog skips adversarial content cleanly and throws INVALID_LOG on provider faults', () => {
    const validEph = hex0x(secp256k1.getPublicKey(numberToBytesBE(42n, 32), true));
    const validStealth = getAddress(`0x${'11'.repeat(20)}`);
    const validCaller = getAddress(`0x${'22'.repeat(20)}`);
    const validBlockHash = `0x${'aa'.repeat(32)}`;
    const validData = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [validEph, '0xab01']);

    const baseLog: RpcLog = {
      address: ANNOUNCER,
      topics: [ANNOUNCEMENT_TOPIC, SCHEME_TOPIC, topicAddr(validStealth), topicAddr(validCaller)],
      data: validData,
      blockNumber: '0x64', // 100
      blockHash: validBlockHash,
      logIndex: '0x0',
    };

    const arbContentFault = fc.oneof(
      // Wrong topic count
      fc.constantFrom(
        [ANNOUNCEMENT_TOPIC, SCHEME_TOPIC],
        [ANNOUNCEMENT_TOPIC, SCHEME_TOPIC, topicAddr(validStealth)],
        [ANNOUNCEMENT_TOPIC, SCHEME_TOPIC, topicAddr(validStealth), topicAddr(validCaller), SCHEME_TOPIC],
      ).map((topics) => ({ ...baseLog, topics })),
      // Dirty upper 12 bytes in indexed address topics
      fc.integer({ min: 1, max: 255 }).map((nz) => ({
        ...baseLog,
        topics: [
          ANNOUNCEMENT_TOPIC,
          SCHEME_TOPIC,
          `0x${nz.toString(16).padStart(2, '0')}${'0'.repeat(22)}${validStealth.slice(2).toLowerCase()}`,
          topicAddr(validCaller),
        ],
      })),
      // Truncated or non-hex data
      fc.integer({ min: 0, max: validData.length - 1 }).map((cut) => ({
        ...baseLog,
        data: validData.slice(0, cut),
      })),
      fc.string({ maxLength: 40 }).map((s) => ({ ...baseLog, data: s })),
      // Non-canonical ABI encoding (appended trailing zero word)
      fc.constant({ ...baseLog, data: `${validData}${'00'.repeat(32)}` }),
      // Arbitrary random ABI-encoded bytes pair (may hit invalid point or empty metadata)
      fc.tuple(fc.uint8Array({ minLength: 0, maxLength: 66 }), fc.uint8Array({ minLength: 0, maxLength: 32 })).map(
        ([ephBytes, metaBytes]) => ({
          ...baseLog,
          data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [hex0x(ephBytes), hex0x(metaBytes)]),
        }),
      ),
      // Valid ABI encoding with empty metadata
      fc.constant({
        ...baseLog,
        data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [validEph, '0x']),
      }),
      // Uncompressed 65-byte key in data
      fc.constant({
        ...baseLog,
        data: encodeAbiParameters(
          [{ type: 'bytes' }, { type: 'bytes' }],
          [hex0x(secp256k1.getPublicKey(numberToBytesBE(42n, 32), false)), '0xab'],
        ),
      }),
    );

    const arbProviderFault = fc.constantFrom<RpcLog>(
      null as unknown as RpcLog,
      { ...baseLog, address: `0x${'99'.repeat(20)}` },
      { ...baseLog, removed: true },
      { ...baseLog, topics: ['0x00'.padEnd(66, '0'), SCHEME_TOPIC, topicAddr(validStealth), topicAddr(validCaller)] },
      { ...baseLog, topics: [ANNOUNCEMENT_TOPIC, `0x${2n.toString(16).padStart(64, '0')}`, topicAddr(validStealth), topicAddr(validCaller)] },
      { ...baseLog, topics: [ANNOUNCEMENT_TOPIC, 123 as unknown as string] },
      { ...baseLog, blockNumber: '0x63' }, // 99 < from(100)
      { ...baseLog, blockNumber: '0x1f5' }, // 501 > to(500)
      { ...baseLog, blockNumber: 'not-hex' },
      { ...baseLog, logIndex: '0x1000000' }, // > 0xffffff
      { ...baseLog, blockHash: `0x${'AA'.repeat(32)}` }, // uppercase blockHash rejected by HASH regex
      { ...baseLog, blockHash: '0x1234' },
    );

    fc.assert(
      fc.property(arbContentFault, arbProviderFault, (contentBad, providerBad) => {
        const res = validateAnnouncementLog(contentBad, ANNOUNCER, 1n, 100n, 500n);
        if (res !== undefined) {
          // If random bytes happened to form a canonical ABI encoding of a valid curve point + >=1 byte metadata,
          // the returned announcement must still parse cleanly as a compressed point with non-empty metadata.
          expect(res.metadata.length).toBeGreaterThanOrEqual(4);
          expect(() => parseCompressedPoint(hexToBytes(res.ephemeralPublicKey.slice(2)))).not.toThrow();
        }

        let caught: unknown;
        try {
          validateAnnouncementLog(providerBad, ANNOUNCER, 1n, 100n, 500n);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ChainAdapterError);
        expect((caught as ChainAdapterError).code).toBe('INVALID_LOG');
      }),
      { numRuns: RUNS, seed: 0xc010008 },
    );
  }, TEST_TIMEOUT_MS);

  it('(P7) dedupeClaims and claimPairKey enforce deterministic preference and router outranking over permutations', () => {
    const ROUTER = getAddress(`0x${'aa'.repeat(20)}`);
    const DIRECT = getAddress(`0x${'bb'.repeat(20)}`);

    const arbClaimSpec = fc.record({
      pairIdx: fc.integer({ min: 0, max: 4 }),
      viaRouter: fc.boolean(),
      blockOffset: fc.integer({ min: 0, max: 20 }),
      logIndex: fc.integer({ min: 0, max: 15 }),
      hashTag: fc.integer({ min: 1, max: 12 }),
      upperStealth: fc.boolean(),
      upperEph: fc.boolean(),
      upperHash: fc.boolean(),
    });

    fc.assert(
      fc.property(
        fc.array(arbClaimSpec, { minLength: 0, maxLength: 24 }),
        fc.array(fc.integer(), { minLength: 32, maxLength: 32 }),
        (specs, weights) => {
          const basePairs = Array.from({ length: 5 }, (_, i) => ({
            stealth: getAddress(`0x${(i + 1).toString(16).padStart(2, '0').repeat(20)}`),
            eph: `0x02${(i + 0x10).toString(16).padStart(2, '0').repeat(32)}` as Hex,
          }));

          // Guarantee distinct (blockNumber, logIndex) per non-router claim so earliest tie-breaking is strict.
          const built: ClaimedPayment[] = specs.map((sp, idx) => {
            const pair = basePairs[sp.pairIdx]!;
            const bHashRaw: Hex = `0x${sp.hashTag.toString(16).padStart(64, '0')}`;
            const stealthRaw: Address = sp.upperStealth
              ? `0x${pair.stealth.slice(2).toUpperCase()}`
              : (pair.stealth.toLowerCase() as Address);
            const ephRaw: Hex = sp.upperEph ? `0x${pair.eph.slice(2).toUpperCase()}` : pair.eph;
            const bHash: Hex = sp.upperHash ? `0x${bHashRaw.slice(2).toUpperCase()}` : bHashRaw;
            const blockNum = sp.viaRouter ? BigInt(100 + sp.blockOffset) : BigInt(100 + sp.blockOffset * 100 + idx);
            const logIndex = sp.viaRouter ? sp.logIndex : idx;
            const ann = makeScanned({
              stealth: stealthRaw,
              eph: ephRaw,
              caller: sp.viaRouter ? ROUTER : DIRECT,
              blockNumber: blockNum,
              blockHash: bHash,
              logIndex,
            });
            return {
              stealthAddress: stealthRaw,
              announcement: ann,
              metadata: undefined,
              viaRouter: sp.viaRouter,
            };
          });

          // Verify claimPairKey is case-insensitive.
          for (const claim of built) {
            const upperClaim: ClaimedPayment = {
              ...claim,
              stealthAddress: `0x${claim.stealthAddress.slice(2).toUpperCase()}`,
              announcement: {
                ...claim.announcement,
                ephemeralPublicKey: `0x${claim.announcement.ephemeralPublicKey.slice(2).toUpperCase()}`,
              },
            };
            expect(claimPairKey(claim)).toBe(claimPairKey(upperClaim));
          }

          const perm1 = permuteByWeights(built, weights);
          const perm2 = permuteByWeights(built, [...weights].reverse());

          const res1 = dedupeClaims(perm1);
          const res2 = dedupeClaims(perm2);

          expect(res1.duplicates).toBe(perm1.length - res1.items.length);
          expect(res2.duplicates).toBe(perm2.length - res2.items.length);
          expect(res1.items.length).toBe(res2.items.length);

          // Group inputs by claimPairKey to verify exact invariants across permutations.
          const inputByPair = new Map<string, ClaimedPayment[]>();
          for (const item of perm1) {
            const k = claimPairKey(item);
            const list = inputByPair.get(k) ?? [];
            list.push(item);
            inputByPair.set(k, list);
          }

          const outByPair1 = new Map<string, ClaimedPayment[]>();
          for (const item of res1.items) {
            const k = claimPairKey(item);
            const list = outByPair1.get(k) ?? [];
            list.push(item);
            outByPair1.set(k, list);
          }

          const outByPair2 = new Map<string, ClaimedPayment[]>();
          for (const item of res2.items) {
            const k = claimPairKey(item);
            const list = outByPair2.get(k) ?? [];
            list.push(item);
            outByPair2.set(k, list);
          }

          expect(new Set(outByPair1.keys())).toEqual(new Set(inputByPair.keys()));
          expect(new Set(outByPair2.keys())).toEqual(new Set(inputByPair.keys()));

          for (const [pair, group] of inputByPair.entries()) {
            const routers = group.filter((g) => g.viaRouter);
            const out1 = outByPair1.get(pair) ?? [];
            const out2 = outByPair2.get(pair) ?? [];
            if (routers.length > 0) {
              // Router strictly outranks all non-router claims; every distinct router log survives.
              expect(out1.every((x) => x.viaRouter)).toBe(true);
              expect(out2.every((x) => x.viaRouter)).toBe(true);
              const expectedRouterKeys = new Set(
                routers.map((r) => `${r.announcement.blockHash.toLowerCase()}:${String(r.announcement.logIndex)}`),
              );
              const keys1 = out1.map((r) => `${r.announcement.blockHash.toLowerCase()}:${String(r.announcement.logIndex)}`);
              const keys2 = out2.map((r) => `${r.announcement.blockHash.toLowerCase()}:${String(r.announcement.logIndex)}`);
              expect(new Set(keys1)).toEqual(expectedRouterKeys);
              expect(new Set(keys2)).toEqual(expectedRouterKeys);
              expect(keys1.length).toBe(expectedRouterKeys.size);
              expect(keys2.length).toBe(expectedRouterKeys.size);
            } else {
              // Earliest (blockNumber, logIndex) non-router claim wins regardless of input order.
              expect(out1).toHaveLength(1);
              expect(out2).toHaveLength(1);
              const minItem = group.reduce((best, cur) =>
                cur.announcement.blockNumber !== best.announcement.blockNumber
                  ? cur.announcement.blockNumber < best.announcement.blockNumber
                    ? cur
                    : best
                  : cur.announcement.logIndex < best.announcement.logIndex
                    ? cur
                    : best,
              );
              expect(out1[0]?.announcement.blockNumber).toBe(minItem.announcement.blockNumber);
              expect(out1[0]?.announcement.logIndex).toBe(minItem.announcement.logIndex);
              expect(out2[0]?.announcement.blockNumber).toBe(minItem.announcement.blockNumber);
              expect(out2[0]?.announcement.logIndex).toBe(minItem.announcement.logIndex);
            }
          }

          // Idempotence: deduplicating already-deduped items drops zero items.
          const idem = dedupeClaims(res1.items);
          expect(idem.duplicates).toBe(0);
          expect(idem.items).toEqual(res1.items);
        },
      ),
      { numRuns: RUNS, seed: 0xc010009 },
    );
  }, TEST_TIMEOUT_MS);
});
