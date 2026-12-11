import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PirClient, createHttpLink, type PirServerLink } from './client.js';
import {
  DPF_MAX_DEPTH,
  DPF_MAX_PAGES,
  DPF_VERSION,
  dpfAnswer,
  dpfCombine,
  dpfDepth,
  dpfEvalFull,
  dpfGen,
  dpfKeyBytes,
} from './dpf.js';
import * as pirBrowser from './browser.js';
import { PirError } from './errors.js';
import { createPirHttpServer } from './http.js';
import { packPages } from './pages.js';
import { PirServer } from './server.js';
import { fakeAnn, fetchTransport, localLink, seededRand } from './testutil.js';

const CHAIN = 31337;
const HEAD = `0x${'ab'.repeat(32)}`;
const OP_A = 'https://pir-dpf-a.example.org';
const OP_B = 'https://pir-dpf-b.example.net';

function errCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PirError);
    return (e as PirError).code;
  }
  throw new Error('expected throw');
}

async function errCodeAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PirError);
    return (e as PirError).code;
  }
  throw new Error('expected async throw');
}

describe('BGI-16 DPF-PIR core correctness, sizing, and uniformity', () => {
  it('matches exact wire byte budgets including 379 bytes at MAX_PAGES = 2^20', () => {
    expect(DPF_VERSION).toBe(1);
    expect(DPF_MAX_DEPTH).toBe(20);
    expect(DPF_MAX_PAGES).toBe(1 << 20);
    expect(dpfDepth(1)).toBe(1);
    expect(dpfDepth(2)).toBe(1);
    expect(dpfDepth(3)).toBe(2);
    expect(dpfDepth(1 << 20)).toBe(20);
    expect(dpfKeyBytes(1)).toBe(37);
    expect(dpfKeyBytes(1 << 20)).toBe(379);
  });

  it('reconstructs every page for every index across representative pageCounts', () => {
    const counts = [1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 32, 64, 127, 128, 256];
    const rand = seededRand('dpf-exhaustive');
    for (const n of counts) {
      const pageRand = seededRand(`pages-${String(n)}`);
      const pages = Array.from({ length: n }, () => new Uint8Array(pageRand(32)));
      const indicesToTest = n <= 32 ? Array.from({ length: n }, (_, i) => i) : [0, 1, 7, 15, Math.floor(n / 2), n - 2, n - 1];
      for (const idx of indicesToTest) {
        const { kA, kB } = dpfGen(n, idx, rand);
        expect(kA.length).toBe(dpfKeyBytes(n));
        expect(kB.length).toBe(dpfKeyBytes(n));
        const bitsA = dpfEvalFull(kA, n);
        const bitsB = dpfEvalFull(kB, n);
        for (let i = 0; i < n; i++) {
          const bA = ((bitsA[i >> 3] ?? 0) >> (i & 7)) & 1;
          const bB = ((bitsB[i >> 3] ?? 0) >> (i & 7)) & 1;
          expect(bA ^ bB).toBe(i === idx ? 1 : 0);
        }
        const aA = dpfAnswer(pages, kA);
        const aB = dpfAnswer(pages, kB);
        expect(dpfCombine(aA, aB)).toEqual(pages[idx]);
      }
    }
  });

  it('exhibits balanced ~50% single-server evaluation weights across random trials', () => {
    const rand = seededRand('dpf-uniform');
    const n = 256;
    let onesA = 0;
    let onesB = 0;
    const trials = 16;
    for (let t = 0; t < trials; t++) {
      const { kA, kB } = dpfGen(n, (t * 17) % n, rand);
      const bitsA = dpfEvalFull(kA, n);
      const bitsB = dpfEvalFull(kB, n);
      for (let i = 0; i < n; i++) {
        onesA += ((bitsA[i >> 3] ?? 0) >> (i & 7)) & 1;
        onesB += ((bitsB[i >> 3] ?? 0) >> (i & 7)) & 1;
      }
    }
    const ratioA = onesA / (trials * n);
    const ratioB = onesB / (trials * n);
    expect(ratioA).toBeGreaterThan(0.4);
    expect(ratioA).toBeLessThan(0.6);
    expect(ratioB).toBeGreaterThan(0.4);
    expect(ratioB).toBeLessThan(0.6);
  });

  it('rejects malformed keys, bad indices, version/party/depth mismatches, and bad page arrays', () => {
    const pages = [Uint8Array.of(1, 2), Uint8Array.of(3, 4), Uint8Array.of(5, 6)];
    const { kA, kB } = dpfGen(3, 1, seededRand('dpf-bad'));

    expect(errCode(() => dpfDepth(0))).toBe('INVALID_ARGUMENT');
    expect(errCode(() => dpfDepth(DPF_MAX_PAGES + 1))).toBe('INVALID_ARGUMENT');
    expect(errCode(() => dpfGen(3, -1))).toBe('INVALID_ARGUMENT');
    expect(errCode(() => dpfGen(3, 3))).toBe('INVALID_ARGUMENT');

    const badVer = Uint8Array.from(kA);
    badVer[0] = 2;
    expect(errCode(() => dpfAnswer(pages, badVer))).toBe('INVALID_ARGUMENT');

    const badParty = Uint8Array.from(kA);
    badParty[1] = 2;
    expect(errCode(() => dpfAnswer(pages, badParty))).toBe('INVALID_ARGUMENT');

    const badDepth = Uint8Array.from(kA);
    badDepth[2] = 5;
    expect(errCode(() => dpfAnswer(pages, badDepth))).toBe('INVALID_ARGUMENT');

    expect(errCode(() => dpfAnswer(pages, kA.subarray(0, kA.length - 1)))).toBe('INVALID_ARGUMENT');
    expect(errCode(() => dpfAnswer([], kA))).toBe('INVALID_ARGUMENT');
    expect(errCode(() => dpfAnswer([Uint8Array.of(1), Uint8Array.of(1, 2)], dpfGen(2, 0).kA))).toBe('INVALID_ARGUMENT');
    expect(errCode(() => dpfCombine(Uint8Array.of(1), Uint8Array.of(1, 2)))).toBe('INVALID_ARGUMENT');
    expect(errCode(() => dpfEvalFull(kB.subarray(0, 10), 3))).toBe('INVALID_ARGUMENT');
  });
});

describe('DPF-PIR HTTP endpoint, PirClient fail-closed & ./browser subpath', () => {
  it('serves POST /v1/pir-dpf over loopback HTTP and verifies pages end-to-end with PirClient', async () => {
    const packed = packPages([fakeAnn(10, 0, 1), fakeAnn(11, 0, 2), fakeAnn(12, 0, 3)], {
      chainId: CHAIN,
      fromBlock: 10n,
      toBlock: 12n,
      headHash: HEAD,
    }, 256);
    const srvA = new PirServer(packed.pages, packed.manifest);
    const srvB = new PirServer(packed.pages, packed.manifest);
    const httpA = await createPirHttpServer(srvA, { host: '127.0.0.1', port: 0 });
    const httpB = await createPirHttpServer(srvB, { host: '127.0.0.1', port: 0 });
    try {
      const linkA = createHttpLink(`http://127.0.0.1:${String(httpA.port)}`, CHAIN, fetchTransport);
      const linkB = createHttpLink(`http://127.0.0.1:${String(httpB.port)}`, CHAIN, fetchTransport);
      const client = await PirClient.open({
        chainId: CHAIN,
        links: [linkA, linkB],
        protocol: 'dpf-pir-v1',
        allowSameOperatorNoPrivacy: true,
        pagesPerEpoch: 4,
        rand: seededRand('dpf-http'),
      });
      expect(client.protocol).toBe('dpf-pir-v1');
      const got = await client.fetchPages([0, 2]);
      expect(got.get(0)).toEqual(packed.pages[0]);
      expect(got.get(2)).toEqual(packed.pages[2]);

      // Server validates /v1/pir-dpf wrong body length with 400
      const badRes = await fetch(`http://127.0.0.1:${String(httpA.port)}/v1/pir-dpf`, {
        method: 'POST',
        body: new Uint8Array(5),
      });
      expect(badRes.status).toBe(400);
    } finally {
      await Promise.all([httpA.close(), httpB.close()]);
    }
  });

  it('fails closed (no silent xor downgrade) if dpf-pir-v1 is requested and either link lacks answerDpf', async () => {
    const packed = packPages([fakeAnn(1, 0, 1)], { chainId: CHAIN, fromBlock: 0n, toBlock: 5n, headHash: HEAD }, 256);
    const srv = new PirServer(packed.pages, packed.manifest);
    const fullLinkA = localLink(srv, OP_A);
    const fullLinkB = localLink(srv, OP_B);
    const xorOnlyLink: PirServerLink = {
      origin: fullLinkB.origin,
      getManifest: () => fullLinkB.getManifest(),
      answer: (q) => fullLinkB.answer(q),
    };
    expect(
      await errCodeAsync(() =>
        PirClient.open({
          chainId: CHAIN,
          links: [fullLinkA, xorOnlyLink],
          protocol: 'dpf-pir-v1',
          rand: seededRand('fail-closed'),
        }),
      ),
    ).toBe('INVALID_ARGUMENT');
  });

  it('exposes zero-node browser entry at ./browser', () => {
    expect(typeof pirBrowser.dpfGen).toBe('function');
    expect(typeof pirBrowser.PirClient).toBe('function');
    expect(typeof pirBrowser.PirServer).toBe('function');
    const browserSrc = fs.readFileSync(path.resolve(import.meta.dirname, 'browser.ts'), 'utf8');
    const dpfSrc = fs.readFileSync(path.resolve(import.meta.dirname, 'dpf.ts'), 'utf8');
    expect(browserSrc).not.toMatch(/['"]node:/);
    expect(dpfSrc).not.toMatch(/['"]node:/);
  });
});

describe('DPF edge validation & integrity boundaries', () => {
  it('rejects bad RNG outputs, bad control bits, non-Uint8Array keys, invalid protocols, corrupt HTTP DPF keys, and bad answer sizes', async () => {
    const pages = [Uint8Array.of(1, 2), Uint8Array.of(3, 4)];
    const { kA } = dpfGen(2, 1, seededRand('edge'));

    expect(errCode(() => dpfGen(2, 0, () => new Uint8Array(4)))).toBe('RNG_FAILURE');
    const badCw = Uint8Array.from(kA);
    badCw[19 + 16] = 2;
    expect(errCode(() => dpfAnswer(pages, badCw))).toBe('INVALID_ARGUMENT');
    const badCwR = Uint8Array.from(kA);
    badCwR[19 + 17] = 2;
    expect(errCode(() => dpfAnswer(pages, badCwR))).toBe('INVALID_ARGUMENT');
    expect(errCode(() => dpfAnswer(pages, 'not-bytes' as unknown as Uint8Array))).toBe('INVALID_ARGUMENT');

    const packed = packPages([fakeAnn(1, 0, 1)], { chainId: CHAIN, fromBlock: 0n, toBlock: 5n, headHash: HEAD }, 256);
    const srv = new PirServer(packed.pages, packed.manifest);
    const httpSrv = await createPirHttpServer(srv, { host: '127.0.0.1', port: 0 });
    try {
      const badKeySameLen = new Uint8Array(srv.dpfKeyLength);
      badKeySameLen[0] = 99;
      const badHttp = await fetch(`http://127.0.0.1:${String(httpSrv.port)}/v1/pir-dpf`, {
        method: 'POST',
        body: badKeySameLen,
      });
      expect(badHttp.status).toBe(400);
    } finally {
      await httpSrv.close();
    }

    const goodA = localLink(srv, OP_A);
    const shortAnswerB: PirServerLink = {
      origin: OP_B,
      getManifest: () => goodA.getManifest(),
      answer: (q) => goodA.answer(q),
      answerDpf: () => Promise.resolve(new Uint8Array(7)),
    };
    const cShort = await PirClient.open({
      chainId: CHAIN,
      links: [goodA, shortAnswerB],
      protocol: 'dpf-pir-v1',
      rand: seededRand('short-dpf'),
    });
    expect(await errCodeAsync(() => cShort.fetchPages([0]))).toBe('PIR_INTEGRITY');

    expect(
      await errCodeAsync(() =>
        PirClient.open({
          chainId: CHAIN,
          links: [goodA, localLink(srv, OP_B)],
          protocol: 'bogus-pir' as 'dpf-pir-v1',
        }),
      ),
    ).toBe('INVALID_ARGUMENT');
  });
});
