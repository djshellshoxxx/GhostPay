import { expect, it, vi } from 'vitest';
import { JsonRpcChainReader, RpcError } from './rpc.js';

const ENDPOINT = 'https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

it('refuses a .onion RPC endpoint unless a fetch is injected: the local DNS must not see the name', () => {
  for (const url of [ENDPOINT, 'http://rpc.ONION./']) expect(() => new JsonRpcChainReader({ url }), url).toThrow(RpcError);
  expect(() => new JsonRpcChainReader({ url: ENDPOINT, fetchImpl: vi.fn() })).not.toThrow();
  expect(() => new JsonRpcChainReader({ url: 'https://onion.example' })).not.toThrow();
});
