import { afterEach, describe, expect, it } from 'vitest';
import { startHttpEcho, startSocks5Server, type Running } from '@ghostpay/net-harness';
import {
  NetTransportError,
  createResilientTorTransport,
  createTorTransportFactory,
  isTorRetryableError,
  parseTorConfig,
} from './index.js';
import { socks5Connect } from './socks5.js';
import { parseProxyUrl } from './proxyUrl.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';

/**
 * Tor SOCKS5 extended replies, https://spec.torproject.org/socks-extensions (0xF0..0xF7).
 * Transient: the next circuit or a later HSDir/intro/rendezvous attempt can succeed.
 * Permanent: a retry (with any circuit) cannot change the outcome without operator action.
 */
const TRANSIENT = [0x01, 0x03, 0x04, 0x05, 0x06, 0xf0, 0xf2, 0xf3, 0xf7] as const;
const PERMANENT = [0x02, 0x07, 0x08, 0xf1, 0xf4, 0xf5, 0xf6] as const;
/** Not in RFC 1928 and not in the Tor extension table: treated as permanent (fail closed, no retry storm). */
const UNKNOWN = [0x09, 0x42, 0xef, 0xf8, 0xff] as const;

const toClose: Running[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Running>(r: T): T {
  toClose.push(r);
  return r;
}

async function errOf(p: Promise<unknown>): Promise<NetTransportError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof NetTransportError) return e;
    throw e;
  }
  throw new Error('expected rejection');
}

/** The generic words "onion service" are fixed text; the address, host, proxy and credentials must never appear. */
function assertRedacted(e: Error, extra: readonly string[] = []): void {
  const text = `${e.name} ${e.message} ${String(e.stack ?? '').split('\n')[0] ?? ''}`;
  for (const forbidden of [DDG, DDG.split('.')[0] as string, '.onion', '127.0.0.1', 'gp1-', 'scan-bulk', ...extra]) {
    expect(text).not.toContain(forbidden);
  }
}

describe('SOCKS reply classification (typed reply code on SOCKS_REPLY errors)', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('RFC 1928 reply %i keeps its original message and exposes socksReply', async (c) => {
    const proxy = track(await startSocks5Server({ auth: 'none', forceReply: c }));
    const e = await errOf(
      socks5Connect({ proxy: parseProxyUrl(`socks5h://127.0.0.1:${String(proxy.port)}`), host: DDG, port: 80, timeoutMs: 2_000 }),
    );
    expect(e.code).toBe('SOCKS_REPLY');
    expect(e.socksReply).toBe(c);
    expect(e.message).toBe(`proxy refused the connection (reply ${String(c)})`);
  });

  it.each([
    [0xf0, 'onion service descriptor not found'],
    [0xf1, 'onion service descriptor invalid'],
    [0xf2, 'onion service introduction failed'],
    [0xf3, 'onion service rendezvous failed'],
    [0xf4, 'onion service missing client authorization'],
    [0xf5, 'onion service wrong client authorization'],
    [0xf6, 'onion service invalid address'],
    [0xf7, 'onion service introduction timed out'],
  ] as const)('Tor extended reply 0x%s gets a fixed descriptive message', async (c, text) => {
    const proxy = track(await startSocks5Server({ auth: 'none', forceReply: c }));
    const e = await errOf(
      socks5Connect({ proxy: parseProxyUrl(`socks5h://127.0.0.1:${String(proxy.port)}`), host: DDG, port: 80, timeoutMs: 2_000 }),
    );
    expect(e.code).toBe('SOCKS_REPLY');
    expect(e.socksReply).toBe(c);
    expect(e.message).toBe(`proxy refused the connection (${text})`);
    assertRedacted(e, [String(proxy.port)]);
  });

  it.each(UNKNOWN)('unlisted reply 0x%s stays "unknown reply" but still carries socksReply', async (c) => {
    const proxy = track(await startSocks5Server({ auth: 'none', forceReply: c }));
    const e = await errOf(
      socks5Connect({ proxy: parseProxyUrl(`socks5h://127.0.0.1:${String(proxy.port)}`), host: DDG, port: 80, timeoutMs: 2_000 }),
    );
    expect(e.code).toBe('SOCKS_REPLY');
    expect(e.socksReply).toBe(c);
    expect(e.message).toBe('proxy refused the connection (unknown reply)');
  });

  it('handshake violations carry no socksReply; other codes never set it', async () => {
    const bad = track(await startSocks5Server({ auth: 'none', misbehave: 'bad-reply-version' }));
    const e1 = await errOf(
      socks5Connect({ proxy: parseProxyUrl(`socks5h://127.0.0.1:${String(bad.port)}`), host: DDG, port: 80, timeoutMs: 2_000 }),
    );
    expect(e1.code).toBe('SOCKS_REPLY');
    expect(e1.socksReply).toBeUndefined();
    expect(new NetTransportError('PROXY_CONNECT', 'x').socksReply).toBeUndefined();
    expect(new NetTransportError('PROXY_AUTH', 'x').socksReply).toBeUndefined();
  });
});

describe('isTorRetryableError over SOCKS reply codes', () => {
  it.each(TRANSIENT)('transient reply 0x%s is retryable', (c) => {
    expect(isTorRetryableError(new NetTransportError('SOCKS_REPLY', 'proxy refused', c))).toBe(true);
  });
  it.each(PERMANENT)('permanent reply 0x%s is NOT retryable', (c) => {
    expect(isTorRetryableError(new NetTransportError('SOCKS_REPLY', 'proxy refused', c))).toBe(false);
  });
  it.each(UNKNOWN)('unlisted reply 0x%s is NOT retryable (behavior change: used to be retried)', (c) => {
    expect(isTorRetryableError(new NetTransportError('SOCKS_REPLY', 'proxy refused', c))).toBe(false);
  });
  it('SOCKS_REPLY without a code (handshake violation) keeps its retryable behavior; PROXY_CONNECT unchanged', () => {
    expect(isTorRetryableError(new NetTransportError('SOCKS_REPLY', 'proxy is not speaking SOCKS5'))).toBe(true);
    expect(isTorRetryableError(new NetTransportError('PROXY_CONNECT', 'unreachable'))).toBe(true);
    expect(isTorRetryableError(new NetTransportError('PROXY_AUTH', 'auth rejected'))).toBe(false);
  });
});

describe('resilient Tor transport retry counts per SOCKS reply (counted at the fake proxy)', () => {
  const MAX_RETRIES = 2;

  async function run(
    code: number,
  ): Promise<{ error: NetTransportError; usernames: (string | undefined)[]; passwords: (string | undefined)[]; connects: number; sleeps: number; port: number }> {
    const echo = track(await startHttpEcho({ responseBody: '{"jsonrpc":"2.0","id":1,"result":"0x1"}' }));
    const proxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [DDG]: '127.0.0.1' },
        checkCredentials: () => true,
        forceReply: () => code,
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
    let sleeps = 0;
    const resilient = createResilientTorTransport(tor, 'scan-bulk', {
      maxRetries: MAX_RETRIES,
      baseDelayMs: 10,
      sleep: () => {
        sleeps++;
        return Promise.resolve();
      },
      jitter: () => 0,
    });
    const error = await errOf(resilient.send(`http://${DDG}:${String(echo.port)}/rpc`, BODY, { timeoutMs: 5_000, maxBytes: 16_384 }));
    expect(echo.records).toHaveLength(0);
    return {
      error,
      usernames: proxy.records.map((r) => r.username),
      passwords: proxy.records.map((r) => r.password),
      connects: proxy.records.length,
      sleeps,
      port: echo.port,
    };
  }

  it.each(PERMANENT)('permanent reply 0x%s: exactly 1 CONNECT, no backoff', async (c) => {
    const r = await run(c);
    expect(r.connects).toBe(1);
    expect(r.sleeps).toBe(0);
    expect(r.error.socksReply).toBe(c);
    assertRedacted(r.error, [String(r.port), ...r.usernames.filter((u): u is string => u !== undefined), ...r.passwords.filter((p): p is string => p !== undefined)]);
  });

  it.each(UNKNOWN)('unlisted reply 0x%s: exactly 1 CONNECT', async (c) => {
    const r = await run(c);
    expect(r.connects).toBe(1);
    expect(r.error.socksReply).toBe(c);
  });

  it.each(TRANSIENT)('transient reply 0x%s: 1 + maxRetries CONNECTs, fresh scan-bulk username on every retry', async (c) => {
    const r = await run(c);
    expect(r.connects).toBe(1 + MAX_RETRIES);
    expect(r.sleeps).toBe(MAX_RETRIES);
    expect(r.usernames.every((u) => typeof u === 'string' && u.startsWith('gp1-scan-bulk-'))).toBe(true);
    expect(new Set(r.usernames).size).toBe(1 + MAX_RETRIES);
    expect(r.error.socksReply).toBe(c);
    assertRedacted(r.error, [String(r.port), ...r.usernames.filter((u): u is string => u !== undefined), ...r.passwords.filter((p): p is string => p !== undefined)]);
  });
});
