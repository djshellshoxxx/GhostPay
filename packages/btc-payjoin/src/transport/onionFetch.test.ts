import { afterEach, expect, it, vi } from 'vitest';
import { V1HttpTransport } from './v1-http.js';
import type { PayjoinUri } from '../uri.js';
import { DEFAULT_PARAMS } from '../params.js';

afterEach(() => { vi.unstubAllGlobals(); });

const uri = (pj: string): PayjoinUri => ({ address: 'bcrt1-unused', pj, outputSubstitution: true, network: 'regtest' });
const HOST = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

it('never hands a payee-chosen .onion name to the fetch of Node, which would look it up in the local DNS', () => {
  const spy = vi.fn();
  vi.stubGlobal('fetch', spy);
  for (const pj of [`http://${HOST}/pj`, `https://${HOST}/pj`, 'https://pay.ONION./pj']) {
    expect(() => new V1HttpTransport().sendOriginal(uri(pj), 'psbt', DEFAULT_PARAMS), pj).toThrow(expect.objectContaining({ code: 'transport_failed' }));
  }
  expect(spy).not.toHaveBeenCalled();
});

it('still sends to .onion through an injected fetch, and through the fetch of a browser', async () => {
  const answer = (): Promise<Response> => Promise.resolve(new Response('proposal', { status: 200 }));
  const injected = vi.fn(answer);
  const own = await new V1HttpTransport({ fetch: injected as unknown as typeof fetch }).sendOriginal(uri(`http://${HOST}/pj`), 'psbt', DEFAULT_PARAMS);
  await expect(own.poll()).resolves.toEqual({ proposalPsbt: 'proposal' });
  const browser = vi.fn(answer);
  vi.stubGlobal('fetch', browser);
  vi.stubGlobal('window', {});
  const page = await new V1HttpTransport().sendOriginal(uri(`http://${HOST}/pj`), 'psbt', DEFAULT_PARAMS);
  await expect(page.poll()).resolves.toEqual({ proposalPsbt: 'proposal' });
  expect(injected).toHaveBeenCalledOnce();
  expect(browser).toHaveBeenCalledOnce();
});

it('refuses a .onion endpoint when fetch is null without calling global fetch', () => {
  const spy = vi.fn(() => { throw new Error('global fetch must not be called'); });
  vi.stubGlobal('fetch', spy);
  for (const pj of [`http://${HOST}/pj`, `https://${HOST}/pj`, 'https://pay.ONION./pj']) {
    expect(() => new V1HttpTransport({ fetch: null as unknown as typeof fetch }).sendOriginal(uri(pj), 'psbt', DEFAULT_PARAMS), pj)
      .toThrow(expect.objectContaining({ code: 'transport_failed' }));
  }
  expect(spy).not.toHaveBeenCalled();
});
