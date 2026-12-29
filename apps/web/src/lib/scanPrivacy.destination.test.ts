import { expect, it } from 'vitest';
import { onionHostFor } from '../test/torqaKit';
import { checkIndexerUrl } from './scanPrivacy';

it.each(['https://foo.i2p/', 'https://i2p./', 'https://foo.I2P..:443/api', 'https://foo%2ei2p/'])(
  'refuses an I2P indexer in direct and Tor modes (%s)', (url) => {
    for (const mode of ['direct', 'tor-browser'] as const) {
      expect(() => checkIndexerUrl(url, mode, { allowOnionHttp: true })).toThrow();
    }
  },
);

it('preserves canonical onion, loopback proxy and ordinary HTTPS destinations', () => {
  const onion = 'http://' + onionHostFor(new Uint8Array(32).fill(8));
  expect(checkIndexerUrl(onion, 'tor-browser', { allowOnionHttp: true })).toBe(onion);
  expect(() => checkIndexerUrl(onion, 'tor-browser', { allowOnionHttp: false })).toThrow();
  expect(checkIndexerUrl('http://127.0.0.1:8545/', 'local-proxy')).toBe('http://127.0.0.1:8545');
  expect(checkIndexerUrl('https://i2p.example.org/api/', 'direct')).toBe('https://i2p.example.org/api');
});
