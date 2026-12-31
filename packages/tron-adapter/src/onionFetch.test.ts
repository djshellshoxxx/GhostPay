import { afterEach, expect, it, vi } from 'vitest';
import { createHttpRpc } from './rpc.js';

afterEach(() => { vi.unstubAllGlobals(); });

const ENDPOINT = 'https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

it('refuses a .onion endpoint in Node unless a fetch is injected: the local DNS must not see the name', () => {
  vi.stubGlobal('fetch', vi.fn());
  for (const baseUrl of [ENDPOINT, 'https://rpc.ONION./']) {
    expect(() => createHttpRpc({ baseUrl }), baseUrl).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  }
  expect(() => createHttpRpc({ baseUrl: ENDPOINT, fetch: vi.fn() })).not.toThrow();
  expect(() => createHttpRpc({ baseUrl: 'https://onion.example' })).not.toThrow();
  vi.stubGlobal('window', {});
  expect(() => createHttpRpc({ baseUrl: ENDPOINT })).not.toThrow();
});
