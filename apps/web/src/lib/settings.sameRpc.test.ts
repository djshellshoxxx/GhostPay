import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  areIndependentRpcUrls,
  hasDuplicateSecondaryRpc,
  sameRpcUrl,
  type Settings,
} from './settings';

const V3_ONION = 'a'.repeat(56) + '.onion';
const V3_ONION_2 = 'b'.repeat(56) + '.onion';

describe('sameRpcUrl & C5-NET-1 RPC independence guard', () => {
  it('recognizes trailing slash, default port (:443 / :80), and hostname case variations as the same endpoint', () => {
    expect(sameRpcUrl('https://rpc.test', 'https://rpc.test/')).toBe(true);
    expect(sameRpcUrl('https://rpc.test:443', 'https://rpc.test')).toBe(true);
    expect(sameRpcUrl('https://rpc.test:443/', 'https://RPC.TEST')).toBe(true);
    expect(sameRpcUrl('https://RPC.Example.COM/v1', 'https://rpc.example.com:443/v1')).toBe(true);
    expect(sameRpcUrl('  https://rpc.test  ', 'https://rpc.test/')).toBe(true);
    expect(sameRpcUrl('http://localhost:80', 'http://localhost/')).toBe(true);
    expect(sameRpcUrl('http://LOCALHOST:80/rpc', 'http://localhost/rpc')).toBe(true);
  });

  it('normalizes .onion hosts across case, default port, and trailing slash', () => {
    expect(sameRpcUrl(`http://${V3_ONION}`, `http://${V3_ONION}/`)).toBe(true);
    expect(sameRpcUrl(`http://${V3_ONION}:80`, `http://${V3_ONION.toUpperCase()}/`)).toBe(true);
    expect(sameRpcUrl(`https://${V3_ONION}:443`, `https://${V3_ONION}/`)).toBe(true);
    expect(sameRpcUrl(`http://${V3_ONION}`, `https://${V3_ONION}`)).toBe(false);
    expect(sameRpcUrl(`http://${V3_ONION}`, `http://${V3_ONION_2}`)).toBe(false);
  });

  it('treats distinct paths, query strings, non-default ports, schemes, and hosts as distinct endpoints', () => {
    expect(sameRpcUrl('https://rpc.test/v1', 'https://rpc.test/v2')).toBe(false);
    expect(sameRpcUrl('https://rpc.test/v1', 'https://rpc.test/v1/')).toBe(false);
    expect(sameRpcUrl('https://rpc.test/?a=1', 'https://rpc.test/?a=2')).toBe(false);
    expect(sameRpcUrl('https://rpc.test', 'https://rpc.test/?a=1')).toBe(false);
    expect(sameRpcUrl('https://rpc.test#a', 'https://rpc.test#b')).toBe(true);
    expect(sameRpcUrl('https://rpc.test/', 'https://rpc.test#frag')).toBe(true);
    expect(sameRpcUrl('https://rpc.test:8443', 'https://rpc.test:443')).toBe(false);
    expect(sameRpcUrl('https://rpc-a.test', 'https://rpc-b.test')).toBe(false);
    expect(sameRpcUrl('http://rpc.test', 'https://rpc.test')).toBe(false);
  });

  it('returns false for undefined, empty, or whitespace-only inputs and falls back safely on unparseable strings', () => {
    expect(sameRpcUrl(undefined, undefined)).toBe(false);
    expect(sameRpcUrl(undefined, 'https://rpc.test')).toBe(false);
    expect(sameRpcUrl('https://rpc.test', undefined)).toBe(false);
    expect(sameRpcUrl('', '')).toBe(false);
    expect(sameRpcUrl('   ', '   ')).toBe(false);
    expect(sameRpcUrl('not a url', 'not a url')).toBe(true);
    expect(sameRpcUrl('  not a url  ', 'not a url')).toBe(true);
    expect(sameRpcUrl('not a url', 'other invalid')).toBe(false);
  });

  it('reports independence via areIndependentRpcUrls and duplicate detection via hasDuplicateSecondaryRpc', () => {
    expect(areIndependentRpcUrls('https://rpc-a.test', 'https://rpc-b.test')).toBe(true);
    expect(areIndependentRpcUrls('https://rpc.test', 'https://RPC.TEST:443/')).toBe(false);
    expect(areIndependentRpcUrls('https://rpc.test', undefined)).toBe(false);
    expect(areIndependentRpcUrls(undefined, 'https://rpc-b.test')).toBe(false);
    expect(areIndependentRpcUrls('', 'https://rpc-b.test')).toBe(false);

    const dup: Settings = {
      ...DEFAULT_SETTINGS,
      rpcUrls: { '84532': 'https://rpc.test' },
      rpcUrlsSecondary: { '84532': 'https://RPC.TEST:443/' },
    };
    const indep: Settings = {
      ...DEFAULT_SETTINGS,
      rpcUrls: { '84532': 'https://rpc-a.test' },
      rpcUrlsSecondary: { '84532': 'https://rpc-b.test' },
    };
    expect(hasDuplicateSecondaryRpc(dup, '84532')).toBe(true);
    expect(hasDuplicateSecondaryRpc(dup, '11155111')).toBe(false);
    expect(hasDuplicateSecondaryRpc(indep, '84532')).toBe(false);
  });
});
