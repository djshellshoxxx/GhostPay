import { describe, expect, it } from 'vitest';
import {
  PirServer,
  createHttpLink,
  createPirHttpServer,
  leafHash,
  merkleRoot,
  parseManifest,
  validateServerPair,
} from './index.js';

describe('pir-two-server hardening regressions (2026-12-27)', () => {
  it('unwraps IPv4-mapped IPv6 addresses in validateServerPair', () => {
    expect(() => validateServerPair('http://[::ffff:127.0.0.1]', 'http://127.0.0.1')).toThrowError(
      expect.objectContaining({ code: 'SAME_OPERATOR' }),
    );
    expect(
      validateServerPair('http://[::ffff:127.0.0.1]', 'http://127.0.0.1', {
        allowSameOperatorNoPrivacy: true,
      }),
    ).toEqual({ noPrivacy: true });
    // Different IPv4s remain distinct.
    expect(validateServerPair('http://[::ffff:192.0.2.1]', 'http://198.51.100.2')).toEqual({
      noPrivacy: false,
    });
  });

  it('rejects control chars, tabs, spaces, and backslashes in createHttpLink', () => {
    const transport = {
      request: () => Promise.resolve({ status: 200, body: new Uint8Array() }),
    };
    for (const bad of [
      'https://a.example/path\r\nX-Injected:1',
      'https://a.example\t.evil.com/',
      'https://a.example/ ',
      'https://a.example\\@evil.com/',
    ]) {
      expect(() => createHttpLink(bad, 31337, transport)).toThrowError(
        expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
      );
    }
  });

  it('rejects sparse pages in PirServer and sparse/aliased leafHashes in parseManifest', () => {
    const page0 = new Uint8Array(256).fill(1);
    const page1 = new Uint8Array(256).fill(2);
    const h0 = leafHash(page0);
    const h1 = leafHash(page1);
    const root = `0x${Buffer.from(merkleRoot([h0, h1])).toString('hex')}`;
    const leafHashes = [
      `0x${Buffer.from(h0).toString('hex')}`,
      `0x${Buffer.from(h1).toString('hex')}`,
    ];
    const manifest = parseManifest({
      version: 1,
      chainId: 31337,
      pageBytes: 256,
      nPages: 2,
      root,
      leafHashes,
      headHash: null,
      fromBlock: '0',
      toBlock: '1',
      pageRanges: [null, null],
    });
    // Mutating caller array must not affect parsed manifest.
    leafHashes[0] = `0x${'00'.repeat(32)}`;
    expect(manifest.leafHashes[0]).toBe(`0x${Buffer.from(h0).toString('hex')}`);

    const sparsePages: Uint8Array[] = [page0];
    sparsePages.length = 2;
    expect(() => new PirServer(sparsePages, manifest)).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );

    const sparseLeaves: string[] = [manifest.leafHashes[0]!];
    sparseLeaves.length = 2;
    expect(() =>
      parseManifest({
        version: 1,
        chainId: 31337,
        pageBytes: 256,
        nPages: 2,
        root,
        leafHashes: sparseLeaves,
        headHash: null,
        fromBlock: '0',
        toBlock: '1',
        pageRanges: [null, null],
      }),
    ).toThrowError(expect.objectContaining({ code: 'MANIFEST_MISMATCH' }));
  });

  it('rejects duplicate chainId query parameters on /v1/manifest', async () => {
    const page0 = new Uint8Array(256);
    const h0 = leafHash(page0);
    const manifest = parseManifest({
      version: 1,
      chainId: 31337,
      pageBytes: 256,
      nPages: 1,
      root: `0x${Buffer.from(merkleRoot([h0])).toString('hex')}`,
      leafHashes: [`0x${Buffer.from(h0).toString('hex')}`],
      headHash: null,
      fromBlock: '0',
      toBlock: '0',
      pageRanges: [null],
    });
    const srv = await createPirHttpServer(new PirServer([page0], manifest));
    try {
      const res = await fetch(`http://127.0.0.1:${String(srv.port)}/v1/manifest?chainId=31337&chainId=1`);
      expect(res.status).toBe(404);
    } finally {
      await srv.close();
    }
  });
});
