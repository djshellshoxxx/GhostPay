import dns from 'node:dns';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchTransport, isUnroutableOnionFetch } from '@ghostpay/chain-adapters';
import { TEST_TLS_HOSTNAMES, installPoisonedResolver, startHttpEcho, startSocks5Server } from '@ghostpay/net-harness';
import {
  NetTransportError,
  createDirectProfile,
  createFetchTransport,
  createTorTransportFactory,
  fetchRelayPost,
  parseTorConfig,
  parseTorEnv,
} from './index.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const RPC_HOST = TEST_TLS_HOSTNAMES[0] ?? 'rpc.example.test';
const READ = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';
const ANSWER = '{"jsonrpc":"2.0","id":1,"result":"0x14a34"}';
const LIMITS = { timeoutMs: 3_000, maxBytes: 4096 };

const toClose: { close: () => Promise<void> }[] = [];
function track<T extends { close: () => Promise<void> }>(r: T): T {
  toClose.push(r);
  return r;
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (toClose.length > 0) await toClose.pop()?.close();
});

describe('Tor egress guards', () => {
  it('never lets NODE_TLS_REJECT_UNAUTHORIZED=0 disable certificate checks behind a Tor exit', async () => {
    const mitm = track(await startHttpEcho({ tls: true, responseBody: ANSWER }));
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [RPC_HOST]: '127.0.0.1' } }));
    // The fixture certificate is self-signed and no test CA is passed: this is what an intercepting exit looks like.
    const tor = createTorTransportFactory(parseTorConfig({ enabled: true, proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}` }));
    const url = `https://${RPC_HOST}:${String(mitm.port)}/`;
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    await expect(tor.rpcTransport('read-address').send(url, READ, LIMITS)).rejects.toThrow(/RPC_FAILURE/);
    await expect(tor.fetch('read-address', LIMITS)(url, { method: 'POST', body: READ })).rejects.toThrow();
    expect(proxy.records).toHaveLength(2); // both reached the certificate check, not an earlier refusal
    expect(mitm.records).toHaveLength(0);
  });

  it('never resolves a .onion name locally: Node fetch paths refuse it before any lookup or connection', async () => {
    const lookup = installPoisonedResolver();
    const promisesLookup = vi.spyOn(dns.promises, 'lookup');
    const connect = vi.spyOn(net.Socket.prototype, 'connect');
    try {
      const direct = createDirectProfile({ id: 'direct', network: { kind: 'evm', chainId: 84532 } });
      await expect(direct.transport('read-address').send(`https://${DDG}/rpc`, READ, LIMITS)).rejects.toMatchObject({ code: 'ONION_URL' });
      await expect(createFetchTransport({ allowOnionHttp: true }).send(`http://${DDG}/rpc`, READ, LIMITS)).rejects.toMatchObject({ code: 'ONION_URL' });
      await expect(fetchTransport.send(`https://${DDG}/rpc`, READ, LIMITS)).rejects.toMatchObject({ code: 'RPC_URL_REJECTED' });
      await expect(fetchTransport.send('https://anything.ONION./rpc', READ, LIMITS)).rejects.toMatchObject({ code: 'RPC_URL_REJECTED' });
      const signal = new AbortController().signal;
      await expect(fetchRelayPost(`https://${DDG}/relay`, new Uint8Array([1]), { signal, maxBytes: 4096 })).rejects.toMatchObject({ code: 'ONION_URL' });
      expect(lookup.calls).toEqual([]);
      expect(promisesLookup).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      lookup.restore();
    }
  });

  it('leaves .onion requests alone where the fetch can route them: an injected fetch, or a browser', async () => {
    const seen: string[] = [];
    const t = createFetchTransport({
      allowOnionHttp: true,
      fetchImpl: (url) => {
        seen.push(url);
        return Promise.resolve(new Response(ANSWER, { status: 200 }));
      },
    });
    await expect(t.send(`http://${DDG}/rpc`, READ, LIMITS)).resolves.toBe(ANSWER);
    expect(seen).toEqual([`http://${DDG}/rpc`]);

    expect(isUnroutableOnionFetch(`http://${DDG}/`)).toBe(true);
    expect(isUnroutableOnionFetch('https://onion.example/')).toBe(false);
    expect(isUnroutableOnionFetch('not a url')).toBe(false);
    vi.stubGlobal('window', {});
    try {
      expect(isUnroutableOnionFetch(`http://${DDG}/`)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses GHOSTPAY_TOR names it does not know, without echoing their value', () => {
    // Someone who sets one of these believes Tor is on; carrying on in clearnet would be a silent downgrade.
    for (const name of ['GHOSTPAY_TOR', 'GHOSTPAY_TOR_ENABLE', 'GHOSTPAY_TOR_PROXY_URL', 'GHOSTPAY_TOR_SOCKS']) {
      let caught: unknown;
      try {
        parseTorEnv({ [name]: 'socks5h://SECRETVALUE@127.0.0.1:9050' });
      } catch (e) {
        caught = e;
      }
      expect(caught, name).toBeInstanceOf(NetTransportError);
      expect(caught, name).toMatchObject({ code: 'INVALID_CONFIG' });
      expect((caught as Error).message).not.toContain('SECRETVALUE');
    }
    // Empty values, other prefixes and the image names used by deploy/docker-compose.yml are not transport settings.
    const env = { GHOSTPAY_TOR_FOO: ' ', GHOSTPAY_TORRENT: '1', GHOSTPAY_TOR_IMAGE: 'ghostpay-tor:local', GHOSTPAY_TOR_BASE_IMAGE: 'debian:bookworm-slim' };
    expect(parseTorEnv(env).enabled).toBe(false);
  });
});
