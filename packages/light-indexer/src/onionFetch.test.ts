import { afterEach, expect, it, vi } from 'vitest';
import { JsonRpcChainReader, RpcError } from './rpc.js';

afterEach(() => { vi.unstubAllGlobals(); });

const ENDPOINT = 'https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

it('refuses a .onion RPC endpoint unless a fetch is injected: the local DNS must not see the name', () => {
  for (const url of [ENDPOINT, 'http://rpc.ONION./']) expect(() => new JsonRpcChainReader({ url }), url).toThrow(RpcError);
  expect(() => new JsonRpcChainReader({ url: ENDPOINT, fetchImpl: vi.fn() })).not.toThrow();
  expect(() => new JsonRpcChainReader({ url: 'https://onion.example' })).not.toThrow();
});

it('refuses a .onion RPC endpoint when fetchImpl is null without calling global fetch', () => {
  const spy = vi.fn(() => { throw new Error('global fetch must not be called'); });
  vi.stubGlobal('fetch', spy);
  for (const url of [ENDPOINT, 'http://rpc.ONION./']) {
    expect(() => new JsonRpcChainReader({ url, fetchImpl: null as unknown as typeof fetch }), url)
      .toThrow(new RpcError('onion rpc url needs an injected fetch'));
  }
  expect(spy).not.toHaveBeenCalled();
});
