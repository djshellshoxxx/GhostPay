import { afterEach, expect, it, vi } from 'vitest';
import { createHttpRpc } from './rpc.js';

afterEach(() => { vi.unstubAllGlobals(); });

const ENDPOINT = 'https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

it('refuses a .onion endpoint in Node unless a fetch is injected: the local DNS must not see the name', () => {
  vi.stubGlobal('fetch', vi.fn());
  for (const url of [ENDPOINT, 'https://rpc.ONION./']) {
    expect(() => createHttpRpc({ url }), url).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  }
  expect(() => createHttpRpc({ url: ENDPOINT, fetch: vi.fn() })).not.toThrow();
  expect(() => createHttpRpc({ url: 'https://onion.example' })).not.toThrow();
  vi.stubGlobal('window', {});
  expect(() => createHttpRpc({ url: ENDPOINT })).not.toThrow();
});

it('refuses a .onion endpoint in Node when fetch is null without calling global fetch', () => {
  const spy = vi.fn(() => { throw new Error('global fetch must not be called'); });
  vi.stubGlobal('fetch', spy);
  for (const url of [ENDPOINT, 'https://rpc.ONION./']) {
    expect(() => createHttpRpc({ url, fetch: null as unknown as typeof fetch }), url)
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  }
  expect(spy).not.toHaveBeenCalled();
});
