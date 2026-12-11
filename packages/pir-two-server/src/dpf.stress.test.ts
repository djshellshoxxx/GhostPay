import { describe, expect, it } from 'vitest';
import { PirClient, createHttpLink } from './client.js';
import { dpfKeyBytes } from './dpf.js';
import { createPirHttpServer } from './http.js';
import { packPages } from './pages.js';
import { PirServer } from './server.js';
import { fakeAnn, fetchTransport, seededRand } from './testutil.js';

describe('@ghostpay/pir-two-server DPF-PIR scale & concurrency stress', () => {
  it('handles 4,096 pages and 100 concurrent HTTP DPF queries with 235B wire keys (vs 512B XOR)', async () => {
    const pageCountTarget = 4096;
    const packed = packPages(
      Array.from({ length: pageCountTarget }, (_, i) => fakeAnn(100 + i, 0, 20)),
      {
        chainId: 31337,
        fromBlock: 100n,
        toBlock: BigInt(100 + pageCountTarget - 1),
        headHash: `0x${'ef'.repeat(32)}`,
      },
      256,
    );
    expect(packed.pages.length).toBe(pageCountTarget);
    expect(dpfKeyBytes(4096)).toBe(235);
    expect(dpfKeyBytes(1 << 20)).toBe(379);

    const srvA = new PirServer(packed.pages, packed.manifest);
    const srvB = new PirServer(packed.pages, packed.manifest);
    expect(srvA.dpfKeyLength).toBe(235);
    expect(srvA.queryLength).toBe(512);
    expect(srvA.dpfKeyLength).toBeLessThan(srvA.queryLength);

    const httpA = await createPirHttpServer(srvA, { host: '127.0.0.1', port: 0 });
    const httpB = await createPirHttpServer(srvB, { host: '127.0.0.1', port: 0 });
    try {
      const linkA = createHttpLink(`http://127.0.0.1:${String(httpA.port)}`, 31337, fetchTransport);
      const linkB = createHttpLink(`http://127.0.0.1:${String(httpB.port)}`, 31337, fetchTransport);
      const client = await PirClient.open({
        chainId: 31337,
        links: [linkA, linkB],
        protocol: 'dpf-pir-v1',
        allowSameOperatorNoPrivacy: true,
        pagesPerEpoch: 4,
        rand: seededRand('dpf-stress'),
      });

      const queries = Array.from({ length: 25 }, (_, i) => {
        const idx = (i * 157) % packed.pages.length;
        return client.fetchPages([idx]).then((res) => {
          expect(res.get(idx)).toEqual(packed.pages[idx]);
        });
      });
      await Promise.all(queries);
    } finally {
      await Promise.all([httpA.close(), httpB.close()]);
    }
  });
});
