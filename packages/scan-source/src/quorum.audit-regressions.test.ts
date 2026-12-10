import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ScanSourceError } from './errors.js';
import { createQuorumSource } from './quorum.js';
import type { FetchResult, Hex, PublicLogSource, ScanAnnouncement } from './types.js';
import { setHash } from './validate.js';

const H_ZERO: Hex = `0x${'0'.repeat(64)}`;
const H_HEAD: Hex = `0x${'ab'.repeat(32)}`;
const H_HEAD_UPPER: Hex = `0x${'AB'.repeat(32)}`;
const H_DIFF: Hex = `0x${'cd'.repeat(32)}`;
const ADDR_A: Hex = `0x${'11'.repeat(20)}`;
const ADDR_B: Hex = `0x${'22'.repeat(20)}`;
const PUB_A: Hex = `0x02${'33'.repeat(32)}`;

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

describe('scan-source audit regressions (AUD-P1-09, AUD-P3-02)', () => {
  it('AUD-P1-09a: rejects mainnet chainId and invalid block bounds', async () => {
    const okResult: FetchResult = {
      announcements: [],
      head: { number: 25n, hash: H_HEAD },
      coverage: { fromBlock: 10n, toBlock: 20n },
      skipped: 0,
    };
    const q = createQuorumSource([fakeSource(okResult), fakeSource(okResult)], 2);
    await expect(q.fetch({ chainId: 1, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({ code: 'TESTNET_ONLY' });
    await expect(q.fetch({ chainId: 84532, fromBlock: -1n, toBlock: 20n })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(q.fetch({ chainId: 84532, fromBlock: 25n, toBlock: 20n })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('AUD-P1-09b: rejects source shrinking coverage narrower than requested window below its head', async () => {
    const ann = makeAnn(1, 15n);
    const full: FetchResult = {
      announcements: [ann],
      head: { number: 25n, hash: H_HEAD },
      coverage: { fromBlock: 10n, toBlock: 20n },
      skipped: 0,
    };
    const shrunk: FetchResult = {
      announcements: [],
      head: { number: 25n, hash: H_HEAD },
      coverage: { fromBlock: 10n, toBlock: 10n },
      skipped: 0,
    };
    const q = createQuorumSource([fakeSource(full), fakeSource(shrunk)], 2);
    await expect(q.fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n })).rejects.toThrow(ScanSourceError);
    await expect(q.fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({ code: 'SOURCE_DISAGREE' });

    const honestPadded: FetchResult = {
      announcements: [makeAnn(2, 1500n)],
      head: { number: 2999n, hash: H_HEAD },
      coverage: { fromBlock: 1000n, toBlock: 1999n },
      skipped: 0,
    };
    const lowHeadLying: FetchResult = {
      announcements: [],
      head: { number: 1000n, hash: H_DIFF },
      coverage: { fromBlock: 1000n, toBlock: 1000n },
      skipped: 0,
    };
    const qLowHead = createQuorumSource([fakeSource(honestPadded), fakeSource(lowHeadLying)], 2);
    await expect(qLowHead.fetch({ chainId: 84532, fromBlock: 1200n, toBlock: 1700n })).rejects.toMatchObject({ code: 'SOURCE_DISAGREE' });

    const negHead: FetchResult = { ...lowHeadLying, head: { number: -1n, hash: H_DIFF } };
    await expect(createQuorumSource([fakeSource(honestPadded), fakeSource(negHead)], 2).fetch({ chainId: 84532, fromBlock: 1200n, toBlock: 1700n })).rejects.toMatchObject({
      code: 'SOURCE_DISAGREE',
    });

    const allBehindA: FetchResult = { announcements: [], head: { number: 1000n, hash: H_HEAD }, coverage: { fromBlock: 1000n, toBlock: 1000n }, skipped: 0 };
    const allBehindB: FetchResult = { announcements: [], head: { number: 1100n, hash: H_HEAD }, coverage: { fromBlock: 1000n, toBlock: 1100n }, skipped: 0 };
    await expect(createQuorumSource([fakeSource(allBehindA), fakeSource(allBehindB)], 2).fetch({ chainId: 84532, fromBlock: 1200n, toBlock: 1700n })).rejects.toMatchObject({
      code: 'OUT_OF_RANGE',
    });
  });

  it('AUD-P1-09c: compares head hashes case-insensitively while rejecting distinct hashes', async () => {
    const a: FetchResult = {
      announcements: [],
      head: { number: 25n, hash: H_HEAD },
      coverage: { fromBlock: 10n, toBlock: 20n },
      skipped: 0,
    };
    const bSameUpper: FetchResult = {
      announcements: [],
      head: { number: 25n, hash: H_HEAD_UPPER },
      coverage: { fromBlock: 10n, toBlock: 20n },
      skipped: 0,
    };
    const bDiff: FetchResult = {
      announcements: [],
      head: { number: 25n, hash: H_DIFF },
      coverage: { fromBlock: 10n, toBlock: 20n },
      skipped: 0,
    };
    const res = await createQuorumSource([fakeSource(a), fakeSource(bSameUpper)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n });
    expect(res.head.number).toBe(25n);
    expect(res.head.hash.toLowerCase()).toBe(H_HEAD);
    await expect(createQuorumSource([fakeSource(a), fakeSource(bDiff)], 2).fetch({ chainId: 84532, fromBlock: 10n, toBlock: 20n })).rejects.toMatchObject({
      code: 'SOURCE_DISAGREE',
    });
  });

  it('AUD-P3-02: setHash handles >=140k announcements without call stack overflow and matches concatBytes', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 5000 }), { maxLength: 25 }), (indices) => {
        const anns = indices.map((n, i) => makeAnn(n + i * 10000, BigInt(100 + i)));
        expect(setHash(anns)).toBe(refSetHashSmall(anns));
      }),
      { seed: 0x534301, numRuns: 40 },
    );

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
