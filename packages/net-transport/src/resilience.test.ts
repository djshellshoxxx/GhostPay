import { afterEach, describe, expect, it } from 'vitest';
import { startHttpEcho, startSocks5Server, type Running } from '@ghostpay/net-harness';
import { ChainAdapterError, RpcHttpError } from '@ghostpay/chain-adapters';
import {
  NetTransportError,
  createResilientTorFetch,
  createResilientTorTransport,
  createTorTransportFactory,
  isIdempotentJsonRpcBody,
  isTorRetryableError,
  parseTorConfig,
} from './index.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

const toClose: Running[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Running>(r: T): T {
  toClose.push(r);
  return r;
}

describe('Tor resilience and idempotency guards (M3a)', () => {
  it('classifies idempotent read-only JSON-RPC bodies vs mutating/broadcast/malformed bodies', () => {
    expect(isIdempotentJsonRpcBody('{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}')).toBe(true);
    expect(isIdempotentJsonRpcBody('{"jsonrpc":"2.0","id":2,"method":"eth_getLogs","params":[{}]}')).toBe(true);
    expect(isIdempotentJsonRpcBody('[{"jsonrpc":"2.0","id":1,"method":"eth_chainId"},{"jsonrpc":"2.0","id":2,"method":"eth_call"}]')).toBe(true);
    expect(isIdempotentJsonRpcBody(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionReceipt"}'))).toBe(true);

    // Mutating / broadcast / unknown / batch with mutating / malformed -> NEVER idempotent
    expect(isIdempotentJsonRpcBody('{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","params":["0x01"]}')).toBe(false);
    expect(isIdempotentJsonRpcBody('{"jsonrpc":"2.0","id":1,"method":"eth_sendTransaction","params":[{}]}')).toBe(false);
    expect(isIdempotentJsonRpcBody('[{"jsonrpc":"2.0","id":1,"method":"eth_chainId"},{"jsonrpc":"2.0","id":2,"method":"eth_sendRawTransaction"}]')).toBe(false);
    expect(isIdempotentJsonRpcBody('[]')).toBe(false);
    expect(isIdempotentJsonRpcBody('{"event":"breaker_open"}')).toBe(false);
    expect(isIdempotentJsonRpcBody('{not json')).toBe(false);
    expect(isIdempotentJsonRpcBody(undefined)).toBe(false);
  });

  it('classifies transient Tor errors as retryable and config/policy/client errors as non-retryable', () => {
    expect(isTorRetryableError(new NetTransportError('PROXY_CONNECT', 'unreachable'))).toBe(true);
    expect(isTorRetryableError(new NetTransportError('SOCKS_REPLY', 'general failure'))).toBe(true);
    expect(isTorRetryableError(new ChainAdapterError('RPC_FAILURE', 'transport timeout'))).toBe(true);
    expect(isTorRetryableError(new RpcHttpError(503))).toBe(true);
    expect(isTorRetryableError(new RpcHttpError(429))).toBe(true);

    expect(isTorRetryableError(new NetTransportError('PROXY_LOCAL_DNS', 'local dns'))).toBe(false);
    expect(isTorRetryableError(new NetTransportError('PROXY_AUTH', 'auth rejected'))).toBe(false);
    expect(isTorRetryableError(new NetTransportError('ONION_URL', 'bad onion'))).toBe(false);
    expect(isTorRetryableError(new NetTransportError('URL_REJECTED', 'redirect'))).toBe(false);
    expect(isTorRetryableError(new NetTransportError('PROFILE_SELFTEST', 'blocked'))).toBe(false);
    expect(isTorRetryableError(new NetTransportError('INVALID_CONFIG', 'bad'))).toBe(false);
    expect(isTorRetryableError(new ChainAdapterError('RESPONSE_TOO_LARGE', 'too big'))).toBe(false);
    expect(isTorRetryableError(new RpcHttpError(400))).toBe(false);
    expect(isTorRetryableError(new RpcHttpError(302))).toBe(false);
    expect(isTorRetryableError(new DOMException('aborted', 'AbortError'))).toBe(false);
  });

  it('retries idempotent reads with fresh Tor circuit credentials on transient failure, but NEVER retries eth_sendRawTransaction', async () => {
    const echo = track(await startHttpEcho({ responseBody: '{"jsonrpc":"2.0","id":1,"result":"0xaa36a7"}' }));
    let attempts = 0;
    const proxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [DDG]: '127.0.0.1' },
        // Fail the first attempt with SOCKS reply 0x04 (host unreachable), succeed on retry!
        forceReply: () => {
          attempts++;
          return attempts === 1 ? 0x04 : 0x00;
        },
      }),
    );
    const tor = createTorTransportFactory(
      parseTorConfig({
        enabled: true,
        strict: true,
        proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
        isolate: 'per-purpose',
        connectTimeoutMs: 3_000,
        requestTimeoutMs: 5_000,
      }),
    );
    const sleeps: number[] = [];
    const resilient = createResilientTorTransport(tor, 'scan-bulk', {
      maxRetries: 2,
      baseDelayMs: 50,
      maxDelayMs: 500,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      jitter: () => 0.5,
    });

    // 1) Idempotent read fails attempt 1, rotates Tor circuit credentials, succeeds on attempt 2
    const out = await resilient.send(
      `http://${DDG}:${String(echo.port)}/rpc`,
      '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
      { timeoutMs: 5_000, maxBytes: 16_384 },
    );
    expect(out).toContain('0xaa36a7');
    expect(attempts).toBe(2);
    expect(sleeps).toHaveLength(1);
    expect(proxy.records).toHaveLength(2);
    // Retried attempt MUST use fresh circuit credentials even under per-purpose isolation!
    expect(proxy.records[0]?.username).toBeDefined();
    expect(proxy.records[1]?.username).toBeDefined();
    expect(proxy.records[0]?.username).not.toBe(proxy.records[1]?.username);

    // 2) Mutating eth_sendRawTransaction on a failing proxy MUST NOT retry (exactly 1 attempt)
    let sendAttempts = 0;
    const failingProxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [DDG]: '127.0.0.1' },
        forceReply: () => {
          sendAttempts++;
          return 0x04;
        },
      }),
    );
    const torFail = createTorTransportFactory(
      parseTorConfig({
        enabled: true,
        strict: true,
        proxyUrl: `socks5h://127.0.0.1:${String(failingProxy.port)}`,
        connectTimeoutMs: 3_000,
        requestTimeoutMs: 5_000,
      }),
    );
    const submitTransport = createResilientTorTransport(torFail, 'submit', {
      maxRetries: 3,
      baseDelayMs: 10,
      sleep: () => Promise.resolve(),
    });
    await expect(
      submitTransport.send(
        `http://${DDG}:${String(echo.port)}/rpc`,
        '{"jsonrpc":"2.0","id":9,"method":"eth_sendRawTransaction","params":["0xdeadbeef"]}',
        { timeoutMs: 5_000, maxBytes: 16_384 },
      ),
    ).rejects.toThrow(NetTransportError);
    expect(sendAttempts).toBe(1);
  });

  it('forwards the caller AbortSignal through the resilient Tor RPC transport and never retries after abort', async () => {
    const hang = track(await startHttpEcho({ hang: true }));
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
    const tor = createTorTransportFactory(
      parseTorConfig({
        enabled: true,
        strict: true,
        proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
        connectTimeoutMs: 3_000,
        requestTimeoutMs: 5_000,
      }),
    );
    const resilient = createResilientTorTransport(tor, 'scan-bulk', { maxRetries: 3, baseDelayMs: 10, sleep: () => Promise.resolve() });
    const body = '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}';
    const url = `http://${DDG}:${String(hang.port)}/rpc`;

    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 50);
    const started = Date.now();
    await expect(resilient.send(url, body, { timeoutMs: 5_000, maxBytes: 4096, signal: ctl.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(proxy.records).toHaveLength(1);

    // Already-aborted signal: no proxy connection at all.
    await expect(resilient.send(url, body, { timeoutMs: 5_000, maxBytes: 4096, signal: ctl.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(proxy.records).toHaveLength(1);
  });

  it('createResilientTorFetch retries GET and idempotent JSON-RPC POST on transient 503/circuit drop, never retries non-idempotent POST or 3xx', async () => {
    const okEcho = track(await startHttpEcho({ responseBody: '{"jsonrpc":"2.0","id":1,"result":"0x1"}' }));
    const err503 = track(await startHttpEcho({ status: 503, responseBody: 'busy' }));
    const redir = track(await startHttpEcho({ status: 302, responseBody: '' }));
    let proxyHits = 0;
    const proxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [DDG]: '127.0.0.1' },
        forceReply: () => {
          proxyHits++;
          return proxyHits === 1 ? 0x06 : 0x00;
        },
      }),
    );
    const tor = createTorTransportFactory(
      parseTorConfig({
        enabled: true,
        strict: true,
        proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
        isolate: 'per-purpose',
        connectTimeoutMs: 3_000,
        requestTimeoutMs: 5_000,
      }),
    );
    const torFetch = createResilientTorFetch(tor, 'health', {
      maxRetries: 2,
      baseDelayMs: 10,
      sleep: () => Promise.resolve(),
      jitter: () => 0,
    });

    // GET succeeds on attempt 2 with rotated credentials
    const r = await torFetch(`http://${DDG}:${String(okEcho.port)}/healthz`, { method: 'GET' });
    expect(r.status).toBe(200);
    expect(proxyHits).toBe(2);
    expect(proxy.records[0]?.username).not.toBe(proxy.records[1]?.username);

    // 503 on GET retries up to maxRetries+1 and returns the final 503 Response
    const before503 = proxyHits;
    const r503 = await torFetch(`http://${DDG}:${String(err503.port)}/healthz`, { method: 'GET' });
    expect(r503.status).toBe(503);
    expect(proxyHits - before503).toBe(3);

    // 503 on eth_sendRawTransaction POST does NOT retry (exactly 1 attempt)
    const beforeSend = proxyHits;
    const rSend = await torFetch(`http://${DDG}:${String(err503.port)}/rpc`, {
      method: 'POST',
      body: '{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","params":["0x01"]}',
    });
    expect(rSend.status).toBe(503);
    expect(proxyHits - beforeSend).toBe(1);

    // 302 redirect fails closed immediately without retry
    const beforeRedir = proxyHits;
    await expect(torFetch(`http://${DDG}:${String(redir.port)}/r`, { method: 'GET' })).rejects.toMatchObject({
      name: 'NetTransportError',
      code: 'URL_REJECTED',
    });
    expect(proxyHits - beforeRedir).toBe(1);

    // Default sleep & jitter + abort during retry sleep + binary body edge cases + invalid options
    expect(isIdempotentJsonRpcBody(new TextEncoder().encode('{"method":"eth_chainId"}').buffer)).toBe(true);
    expect(isIdempotentJsonRpcBody(new DataView(new TextEncoder().encode('{"method":"eth_chainId"}').buffer))).toBe(true);
    expect(isIdempotentJsonRpcBody(new FormData())).toBe(false);
    expect(isTorRetryableError('not-an-error')).toBe(false);
    expect(() => createResilientTorTransport(tor, 'health', { maxRetries: 9 })).toThrow(NetTransportError);

    const defaultFetch = createResilientTorFetch(tor, 'health', { maxRetries: 1, baseDelayMs: 500, timeoutMs: 3_000 });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 40);
    await expect(defaultFetch(`http://${DDG}:${String(err503.port)}/healthz`, { method: 'GET', signal: ctl.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });

    // Tight timeout budget stops retrying when minimum jittered delay would exceed remaining time
    const tightFetch = createResilientTorFetch(tor, 'health', { maxRetries: 3, baseDelayMs: 4_000, maxDelayMs: 5_000, timeoutMs: 1_500 });
    const beforeTight = proxyHits;
    const rTight = await tightFetch(`http://${DDG}:${String(err503.port)}/healthz`, { method: 'GET' });
    expect(rTight.status).toBe(503);
    expect(proxyHits - beforeTight).toBe(1);
  });
});
