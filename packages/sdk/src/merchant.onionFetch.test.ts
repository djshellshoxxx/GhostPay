import { afterEach, expect, it, vi } from 'vitest';
import { SdkConfigError } from './errors.js';
import { TypedEmitter } from './events.js';
import { createMerchantApi, type FetchLike } from './merchant.js';

const ONION = 'https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const api = (baseUrl: string, fetch?: FetchLike) =>
  createMerchantApi({ baseUrl, fetch, apiKey: 'sk_test_only', nowMs: () => 0, emitter: new TypedEmitter() });
const spy = () => vi.fn<FetchLike>(() => Promise.reject(new Error('called')));

afterEach(() => { vi.unstubAllGlobals(); });

it("never hands a .onion host to Node's own fetch, which would look it up in the local DNS", async () => {
  const node = spy();
  vi.stubGlobal('fetch', node);
  for (const baseUrl of [ONION, 'https://shop.ONION./api', `${ONION}:8443/api`]) {
    await expect(api(baseUrl).health(), baseUrl).rejects.toBeInstanceOf(SdkConfigError);
  }
  expect(node).not.toHaveBeenCalled();
  await expect(api('https://onion.example.test').health()).rejects.not.toBeInstanceOf(SdkConfigError);
  expect(node).toHaveBeenCalledTimes(1);
});

it('leaves an injected fetch and a browser alone: they route the request themselves', async () => {
  const injected = spy();
  await expect(api(ONION, injected).health()).rejects.not.toBeInstanceOf(SdkConfigError);
  expect(injected).toHaveBeenCalledTimes(1);
  const browser = spy();
  vi.stubGlobal('fetch', browser);
  vi.stubGlobal('window', {});
  await expect(api(ONION).health()).rejects.not.toBeInstanceOf(SdkConfigError);
  expect(browser).toHaveBeenCalledTimes(1);
});
