import { ChainAdapterError, RpcHttpError, createClient, findChain, type ClientOptions } from '@ghostpay/chain-adapters';
import { GhostPayCryptoError } from '@ghostpay/core-crypto';
import {
  FragmentFormatError, FragmentTooLargeError, SchemaError, DecryptionError,
  ForbiddenCharacterError, MissingSignatureError, NewerVersionError, VerificationUnavailableError,
} from '@ghostpay/invoice-schema';
import { createFetchTransport } from '@ghostpay/net-transport/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ar from '../../locales/ar.json';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import ja from '../../locales/ja.json';
import { UserFacingError, userMessage } from './errors';

describe('userMessage', () => {
  it('passes user-facing messages through', () => {
    expect(userMessage(new UserFacingError('Hello'))).toBe('Hello');
  });
  it('maps invoice errors to fixed text', () => {
    expect(userMessage(new FragmentFormatError())).toMatch(/not a GhostPay v1/);
    expect(userMessage(new FragmentTooLargeError())).toMatch(/16 KiB/);
    expect(userMessage(new DecryptionError())).toMatch(/changed or damaged/);
    expect(userMessage(new SchemaError('fiat.minorUnits'))).toBe('The invoice is not valid and was rejected.');
  });
  it('says why an unsigned, newer, forbidden-character or locally unreadable invoice was not opened', () => {
    expect(userMessage(new MissingSignatureError())).toMatch(/no signature/);
    expect(userMessage(new NewerVersionError())).toMatch(/newer version/);
    const forbidden = userMessage(new ForbiddenCharacterError('lineItems[0].description'));
    expect(forbidden).toMatch(/hidden or unsupported character/);
    expect(forbidden).not.toContain('lineItems');
    const unavailable = userMessage(new VerificationUnavailableError());
    expect(unavailable).toMatch(/interrupted/);
    expect(unavailable).not.toMatch(/damaged|changed|passphrase/);
  });
  it('does not echo chain or crypto details beyond the code', () => {
    expect(userMessage(new ChainAdapterError('PREVIEW_MISMATCH', 'secret detail'))).toBe('Blocked by a safety check (PREVIEW_MISMATCH).');
    expect(userMessage(new GhostPayCryptoError('INVALID_POINT'))).toBe('A cryptographic check failed (INVALID_POINT).');
  });
  it('hides unknown errors', () => {
    expect(userMessage(new Error('private key 0xabc'))).toBe('Something went wrong. Nothing was sent.');
    expect(userMessage('x')).toBe('Something went wrong. Nothing was sent.');
  });
});

it('keeps untrusted invoice property names out of schema errors', () => {
  for (const field of ['invoice-winter-sample', '76219.843', `0x${'ab'.repeat(20)}`, `0x${'cd'.repeat(32)}`]) {
    expect(userMessage(new SchemaError(field))).not.toContain(field);
  }
});

describe('transport failures', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const url = 'https://rpc.example/key-12345';
  const failed = (opts: ClientOptions): Promise<unknown> =>
    createClient(findChain(84532)!, url, { retries: 0, ...opts }).then(() => undefined, (e: unknown) => e);
  const throws = (error: Error): ClientOptions => ({ transport: { send: () => Promise.reject(error) } });

  it('says what happened, without the URL, node text or retry advice', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError(`connect failed ${url}`)));
    const unreachable = await failed({});
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); });
    }));
    const timedOut = await failed({ timeoutMs: 1 });
    const cases: [unknown, RegExp][] = [
      [unreachable, /could not be reached/],
      [timedOut, /did not answer in time/],
      [await failed(throws(new RpcHttpError(429, 30_000))), /limiting requests/],
      [await failed(throws(new RpcHttpError(503))), /HTTP 503/],
      [await failed({ transport: { send: () => Promise.resolve('<html>node text</html>') } }), /not with a usable RPC response/],
    ];
    for (const [error, expected] of cases) {
      const text = userMessage(error);
      expect(text).toMatch(expected);
      expect(text).not.toMatch(/safety check|key-12345|rpc\.example|node text|try|again|\bpay|send|Nothing was sent/i);
    }
  });

  it('says the same for the transport of the private scan', async () => {
    const unreachable = await failed({ transport: createFetchTransport({ fetchImpl: () => Promise.reject(new TypeError(`connect failed ${url}`)) }) });
    const timedOut = await failed({ timeoutMs: 1, transport: createFetchTransport({ fetchImpl: () => new Promise(() => undefined) }) });
    expect(userMessage(unreachable)).toMatch(/could not be reached/);
    expect(userMessage(timedOut)).toBe('The RPC endpoint did not answer in time.');
  });

  it('keeps every other RPC_FAILURE as a safety block', async () => {
    const nodeError = await failed({ transport: { send: (_url, body) => {
      const { id } = JSON.parse(body) as { id: number };
      return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'node text' } }));
    } } });
    expect(userMessage(nodeError)).toBe('Blocked by a safety check (RPC_FAILURE).');
    expect(userMessage(new ChainAdapterError('RESPONSE_TOO_LARGE', 'response exceeds cap'))).toBe('Blocked by a safety check (RESPONSE_TOO_LARGE).');
  });

  it('carries no retry advice in any reviewed locale', () => {
    const retry = /try|again|intenta|de nuevo|otra vez|もう一度|再試行|やり直|حاول|مجدد|مرة أخرى/i;
    for (const { messages } of [en, es, ja, ar]) {
      const texts = Object.entries(messages as Record<string, string>).filter(([key]) => key.startsWith('error.rpc.'));
      expect(texts).toHaveLength(5);
      for (const [key, text] of texts) expect(text, key).not.toMatch(retry);
    }
  });
});
