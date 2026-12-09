/** Real local XOR/PIR, page codec and Merkle checks. Links simulate providers; these tests do not certify operators. */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  packPages,
  parseManifest,
  PirClient,
  PirServer,
  pirQuery,
  pirReconstruct,
  queryBytes,
  unpackPage,
  verifyPage,
  manifestLeaves,
  type PirServerLink,
} from './index.js';
import { fakeAnn, localLink, seededRand } from './testutil.js';

const CHAIN = 31337;
const HEAD = `0x${'af'.repeat(32)}`;
const A = 'https://operator-a.example';
const B = 'https://operator-b.test';

function database(count = 24, pageBytes = 256) {
  const packed = packPages(Array.from({ length: count }, (_, i) => fakeAnn(i, 0, 1 + i % 16)), {
    chainId: CHAIN, fromBlock: 0n, toBlock: 255n, headHash: HEAD,
  }, pageBytes);
  return { ...packed, server: new PirServer(packed.pages, packed.manifest) };
}

const digest = (...parts: readonly Uint8Array[]): Uint8Array => {
  const h = createHash('sha256');
  for (const part of parts) h.update(part);
  return h.digest();
};

/** Independent node:crypto oracle for the documented RFC-6962-style root over page SHA-256 hashes. */
function independentRoot(pages: readonly Uint8Array[]): Uint8Array {
  if (pages.length === 1) return digest(Uint8Array.of(0), digest(pages[0]!));
  const split = 2 ** Math.floor(Math.log2(pages.length - 1));
  return digest(Uint8Array.of(1), independentRoot(pages.slice(0, split)), independentRoot(pages.slice(split)));
}

function indexFromBothQueries(a: Uint8Array, b: Uint8Array, count: number): number {
  const selected: number[] = [];
  for (let i = 0; i < count; i++) {
    if (((a[i >> 3]! ^ b[i >> 3]!) & (1 << (i & 7))) !== 0) selected.push(i);
  }
  expect(selected).toHaveLength(1);
  return selected[0]!;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('PIR seeded math and fixed-budget concurrency stress', () => {
  it('round-trips every packed page and independently recomputes its Merkle root across 40 seeded databases', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 32 }),
      fc.constantFrom(256, 512, 1024),
      fc.integer({ min: 0, max: 0x7fffffff }),
      (count, pageBytes, seed) => {
        const { pages, manifest, server } = database(count, pageBytes);
        const root = `0x${Buffer.from(independentRoot(pages)).toString('hex')}`;
        expect(manifest.root).toBe(root);
        expect(parseManifest(structuredClone(manifest))).toEqual(manifest);
        const leaves = manifestLeaves(manifest);
        const rand = seededRand(`pir-math-${String(seed)}`);
        const blocks: bigint[] = [];
        for (let i = 0; i < pages.length; i++) {
          const { qA, qB } = pirQuery(pages.length, i, rand);
          expect(qA.length).toBe(queryBytes(pages.length));
          expect(qB.length).toBe(qA.length);
          expect(indexFromBothQueries(qA, qB, pages.length)).toBe(i);
          const restored = pirReconstruct(server.answer(qA), server.answer(qB));
          expect(restored).toEqual(pages[i]);
          expect(verifyPage(restored, i, leaves)).toBe(true);
          blocks.push(...unpackPage(restored, pageBytes).map((a) => a.blockNumber));
          const damaged = Uint8Array.from(restored);
          damaged[(seed + i) % damaged.length]! ^= 1 << (i % 8);
          expect(verifyPage(damaged, i, leaves)).toBe(false);
        }
        expect(blocks).toEqual(Array.from({ length: count }, (_, i) => BigInt(i)));
      },
    ), { seed: 0x9120001, numRuns: 40, endOnFailure: true });
  });

  it('keeps all 8 concurrent epochs at exactly 8 requests per operator under 20 seeded schedules', async () => {
    const { manifest, pages, server } = database();
    await fc.assert(fc.asyncProperty(
      fc.shuffledSubarray(Array.from({ length: 8 }, (_, i) => i), { minLength: 8, maxLength: 8 }),
      fc.integer({ min: 0, max: 0x7fffffff }),
      async (order, seed) => {
        const a = localLink(server, A);
        const b = localLink(server, B);
        const client = await PirClient.open({
          chainId: CHAIN, links: [a, b], pagesPerEpoch: 8,
          rand: seededRand(`pir-concurrency-${String(seed)}`),
          thirdSourceBlockHash: () => Promise.resolve(HEAD),
        });
        const results = await Promise.all(order.map((i) => client.fetchPages([i, i])));
        for (const [position, result] of results.entries()) {
          expect([...result.keys()]).toEqual([order[position]]);
          expect(result.get(order[position]!)).toEqual(pages[order[position]!]);
        }
        expect(a.log).toHaveLength(64);
        expect(b.log).toHaveLength(64);
        for (const [i, qa] of a.log.entries()) {
          expect(qa.length).toBe(queryBytes(manifest.nPages));
          expect(b.log[i]!.length).toBe(qa.length);
          expect(indexFromBothQueries(qa, b.log[i]!, manifest.nPages)).toBeLessThan(manifest.nPages);
        }
        expect(client.noPrivacy).toBe(false);
      },
    ), { seed: 0x9120002, numRuns: 20, endOnFailure: true });
  });

  it('rejects corruption on a dummy page before returning real pages under 24 seeded padded schedules', async () => {
    const { manifest, server } = database();
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 0x7fffffff }), async (seed) => {
      const a = localLink(server, A);
      const b = localLink(server, B);
      const originalAnswer = b.answer.bind(b);
      let corruptedDummy = false;
      let selectedDummy: number | undefined;
      b.answer = async (query) => {
        // Only this adversarial test combines both operators' queries. A single honest operator cannot do so.
        const index = indexFromBothQueries(a.log.at(-1)!, query, manifest.nPages);
        const answer = await originalAnswer(query);
        if (!corruptedDummy && index !== 0) {
          corruptedDummy = true;
          selectedDummy = index;
          answer[answer.length - 1]! ^= 1;
        }
        return answer;
      };
      const client = await PirClient.open({
        chainId: CHAIN, links: [a, b], pagesPerEpoch: 8,
        rand: seededRand(`pir-dummy-corruption-${String(seed)}`),
        thirdSourceBlockHash: () => Promise.resolve(HEAD),
      });
      await expect(client.fetchPages([0])).rejects.toMatchObject({ code: 'PIR_INTEGRITY' });
      expect(corruptedDummy).toBe(true);
      expect(selectedDummy).not.toBe(0);
      expect(a.log.length).toBe(b.log.length);
      expect(a.log.length).toBeLessThanOrEqual(8);
    }), { seed: 0x9120003, numRuns: 24, endOnFailure: true });
  });

  it('rejects page-demand overflow before sending query bytes to either operator under 32 seeded epochs', async () => {
    const { server } = database(32);
    await fc.assert(fc.asyncProperty(fc.integer({ min: 4, max: 16 }), async (budget) => {
      const a = localLink(server, A);
      const b = localLink(server, B);
      const client = await PirClient.open({ chainId: CHAIN, links: [a, b], pagesPerEpoch: budget, rand: seededRand(`budget-${String(budget)}`) });
      await expect(client.fetchPages(Array.from({ length: budget }, (_, i) => i))).rejects.toMatchObject({ code: 'TOO_MANY_PAGES' });
      expect(a.log).toEqual([]);
      expect(b.log).toEqual([]);
    }), { seed: 0x9120004, numRuns: 32, endOnFailure: true });
  });
});

describe('PIR provider selection stays bound to the operator pair that was validated', () => {
  it.each(['while manifests are pending', 'after open', 'through a replaced callback'] as const)(
    'keeps using the validated pair when caller configuration changes %s', async (when) => {
      const { manifest, server } = database();
      const a = localLink(server, A);
      const b = localLink(server, B);
      const replacement = localLink(server, `${A}/same-operator`);
      const firstManifest = deferred<unknown>();
      const secondManifest = deferred<unknown>();
      a.getManifest = () => firstManifest.promise;
      b.getManifest = () => secondManifest.promise;
      const links: [PirServerLink, PirServerLink] = [a, b];
      const opening = PirClient.open({
        chainId: CHAIN, links, pagesPerEpoch: 8, rand: seededRand(`pair-${when}`),
        thirdSourceBlockHash: () => Promise.resolve(HEAD),
      });
      if (when === 'while manifests are pending') links[1] = replacement;
      firstManifest.resolve(structuredClone(manifest));
      secondManifest.resolve(structuredClone(manifest));
      const client = await opening;
      if (when === 'after open') links[1] = replacement;
      if (when === 'through a replaced callback') b.answer = (query) => replacement.answer(query);
      const result = await client.fetchPages([0]);
      expect(result.has(0)).toBe(true);
      expect({
        aQueries: a.log.length, bQueries: b.log.length,
        redirectedQueries: replacement.log.length, noPrivacy: client.noPrivacy,
      }).toEqual({ aQueries: 8, bQueries: 8, redirectedQueries: 0, noPrivacy: false });
    },
  );
});
