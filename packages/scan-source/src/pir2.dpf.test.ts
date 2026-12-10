import { PirServer, createPirHttpServer, dpfKeyBytes } from '@ghostpay/pir-two-server';
import { describe, expect, it } from 'vitest';
import { ScanSourceError } from './errors.js';
import { createPir2Source } from './pir2.js';
import { createRangeSource } from './range.js';
import type { HttpTransport } from './types.js';
import { setHash } from './validate.js';
import { CHAIN_HEAD, blockHash, buildShard, fakeBackend, pirTransport } from './testutil.js';

const shard = buildShard();
const third = (n: bigint): Promise<string> => Promise.resolve(blockHash(n));
const REQ = { chainId: 31337, fromBlock: 1500n, toBlock: 1510n } as const;

describe('createPir2Source with dpf-pir-v1 protocol', () => {
  it('scans the same announcement set as range over POST /v1/pir-dpf with fixed DPF key size', async () => {
    const srvA = new PirServer(shard.pages, shard.manifest);
    const srvB = new PirServer(shard.pages, shard.manifest);
    const log: { url: string; bodyLen: number }[] = [];
    const transport = pirTransport({ 'pir-dpf-a.example.org': srvA, 'pir-dpf-b.example.net': srvB }, log);

    const src = createPir2Source({
      chainId: 31337,
      servers: ['https://pir-dpf-a.example.org', 'https://pir-dpf-b.example.net'],
      transport: [transport, transport],
      thirdSourceBlockHash: third,
      epoch: { pagesPerEpoch: 12 },
      protocol: 'dpf-pir-v1',
    });

    const dpfRes = await src.fetch(REQ);
    const rangeRes = await createRangeSource({ chainId: 31337, backend: fakeBackend() }).fetch(REQ);
    expect(dpfRes.coverage).toEqual(rangeRes.coverage);
    expect(setHash(dpfRes.announcements)).toBe(setHash(rangeRes.announcements));
    expect(dpfRes.head).toEqual({ number: CHAIN_HEAD, hash: blockHash(CHAIN_HEAD) });

    const dpfPosts = log.filter((l) => l.url.endsWith('/v1/pir-dpf'));
    const xorPosts = log.filter((l) => l.url.endsWith('/v1/pir'));
    expect(dpfPosts).toHaveLength(2 * 12);
    expect(xorPosts).toHaveLength(0);
    expect(new Set(dpfPosts.map((p) => p.bodyLen))).toEqual(new Set([dpfKeyBytes(shard.manifest.nPages)]));
  });

  it('works over real loopback HTTP PIR servers and fails closed if /v1/pir-dpf is missing', async () => {
    const srvA = new PirServer(shard.pages, shard.manifest);
    const srvB = new PirServer(shard.pages, shard.manifest);
    const httpA = await createPirHttpServer(srvA, { host: '127.0.0.1', port: 0 });
    const httpB = await createPirHttpServer(srvB, { host: '127.0.0.1', port: 0 });
    const liveHttp: HttpTransport = {
      async request(r) {
        const res = await fetch(r.url, {
          method: r.method,
          ...(r.body !== undefined ? { body: Buffer.from(r.body) } : {}),
          ...(r.signal !== undefined ? { signal: r.signal } : {}),
        });
        return { status: res.status, body: new Uint8Array(await res.arrayBuffer()) };
      },
    };
    const rejectDpfTransport: HttpTransport = {
      async request(r) {
        if (r.url.endsWith('/v1/pir-dpf')) return { status: 404, body: new Uint8Array(1) };
        return liveHttp.request(r);
      },
    };
    try {
      const okSrc = createPir2Source({
        chainId: 31337,
        servers: [`http://127.0.0.1:${String(httpA.port)}`, `http://127.0.0.1:${String(httpB.port)}`],
        transport: [liveHttp, liveHttp],
        thirdSourceBlockHash: third,
        epoch: { pagesPerEpoch: 12 },
        allowSameOperatorNoPrivacy: true,
        protocol: 'dpf-pir-v1',
      });
      const got = await okSrc.fetch(REQ);
      const expected = await createRangeSource({ chainId: 31337, backend: fakeBackend() }).fetch(REQ);
      expect(setHash(got.announcements)).toBe(setHash(expected.announcements));

      // Missing /v1/pir-dpf must fail closed with PIR_FAILED, never silently falling back to /v1/pir
      const failSrc = createPir2Source({
        chainId: 31337,
        servers: [`http://127.0.0.1:${String(httpA.port)}`, `http://127.0.0.1:${String(httpB.port)}`],
        transport: [liveHttp, rejectDpfTransport],
        thirdSourceBlockHash: third,
        epoch: { pagesPerEpoch: 12 },
        allowSameOperatorNoPrivacy: true,
        protocol: 'dpf-pir-v1',
      });
      await expect(failSrc.fetch(REQ)).rejects.toMatchObject({
        name: 'ScanSourceError',
        code: 'PIR_FAILED',
      } satisfies Partial<ScanSourceError>);
    } finally {
      await Promise.all([httpA.close(), httpB.close()]);
    }
  });
});
