import { describe, expect, it } from 'vitest';
import { ChainAdapterError } from './errors.js';
import { validateRpcUrl, type UrlOptions } from './rpc.js';

const I2P_URLS: readonly string[] = [
  'https://example.i2p/rpc',
  'http://example.i2p/rpc',
  'https://EXAMPLE.I2P/rpc',
  'http://EXAMPLE.I2P/rpc',
  'https://Example.I2p/rpc',
  'https://example.i2p./rpc',
  'http://example.i2p./rpc',
  'https://example.i2p.../rpc',
  'https://secret-node.b32.i2p/rpc',
  'http://secret-node.b32.i2p/rpc',
  'https://secret-node.b32.i2p:8443/rpc',
  'https://secret-node.b32.i2p./rpc',
  'https://i2p/rpc',
  'http://i2p/rpc',
  'https://i2p./rpc',
  'http://i2p./rpc',
  'https://example.%692p/rpc',
  'https://example.i2p%2e/rpc',
  'https://example\u3002i2p/rpc',
  'https://example.\uff49\uff12\uff50/rpc',
  'ws://example.i2p/ws',
  'wss://example.i2p/ws',
];

const OPTION_CASES: readonly (readonly [string, UrlOptions])[] = [
  ['default options', {}],
  ['allowOnionHttp', { allowOnionHttp: true }],
  ['allowInsecureLocalhost', { allowInsecureLocalhost: true }],
  ['allowOnionHttp + allowInsecureLocalhost', { allowOnionHttp: true, allowInsecureLocalhost: true }],
];

describe('validateRpcUrl rejects i2p destinations', () => {
  for (const [label, opts] of OPTION_CASES) {
    it.each(I2P_URLS)(`rejects %s (${label}) without echoing the URL`, (url) => {
      let caught: unknown;
      try {
        validateRpcUrl(url, opts);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ChainAdapterError);
      const err = caught as ChainAdapterError;
      expect(err.code).toBe('RPC_URL_REJECTED');
      expect(err.message).toBe('RPC_URL_REJECTED: i2p destinations are not supported');
      expect(err.message).not.toContain(url);
      expect(err.message).not.toMatch(/example|secret-node|b32|\.i2p|8443|\/rpc|\/ws|%69|%2e|\u3002|\uff49/i);
    });
  }

  it('continues to accept non-TLD i2p hostnames over https', () => {
    for (const url of [
      'https://i2p.example.test/',
      'https://noti2p.example.test/rpc',
      'https://rpc.example.test/i2p',
    ]) {
      expect(validateRpcUrl(url)).toBe(url);
    }
  });

  it('still enforces credentials/fragment/onion checks before i2p rejection', () => {
    expect(() => validateRpcUrl('https://alice:secret@example.i2p/rpc')).toThrow(/^RPC_URL_REJECTED: credentials in URL are not allowed$/);
    expect(() => validateRpcUrl('https://example.i2p/rpc#frag')).toThrow(/^RPC_URL_REJECTED: fragment not allowed$/);
    expect(() => validateRpcUrl('https://example.i2p.onion/rpc')).toThrow(/^RPC_URL_REJECTED: invalid v3 onion host$/);
  });
});
