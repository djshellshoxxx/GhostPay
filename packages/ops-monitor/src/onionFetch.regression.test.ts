import dns from 'node:dns';
import net from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultDeps } from './cli.js';
import { defaultFetch } from './fetcher.js';

const ONION = 'https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

afterEach(() => { vi.restoreAllMocks(); });

it('refuses .onion mirrors, metrics and webhooks before the local resolver sees the name', async () => {
  const poisoned = (...args: unknown[]): void => {
    const done = args.at(-1) as (e: Error) => void;
    done(Object.assign(new Error('poisoned'), { code: 'ENOTFOUND' }));
  };
  const lookup = vi.spyOn(dns, 'lookup').mockImplementation(poisoned);
  const connect = vi.spyOn(net.Socket.prototype, 'connect');
  const refused = { code: 'FETCH_FAILED', message: expect.stringContaining('onion') as unknown };
  await expect(defaultFetch(`${ONION}/release.json`)).rejects.toMatchObject(refused);
  await expect(defaultDeps.fetchMetrics?.(`${ONION}/metrics`, 'token')).rejects.toMatchObject(refused);
  await expect(defaultDeps.postJson(`${ONION}/hook`, '{}')).rejects.toMatchObject(refused);
  expect(lookup).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});
