import { describe, expect, it } from 'vitest';
import { findChain } from '@ghostpay/chain-adapters';
import { DEFAULT_SCAN_PRIVACY, planScan, type ScanPrivacySettings } from './scanPrivacy';
import { scanContacts } from './scanContacts';

const chain = findChain(84532);
if (chain === undefined) throw new Error('Base Sepolia missing from the chain registry');
const DIRECT: ScanPrivacySettings = { ...DEFAULT_SCAN_PRIVACY, transport: 'direct', requireProxy: false, source: 'rpc', endpoints: {}, indexerUrls: {} };
const urls = (primary?: string, secondary?: string) => ({
  rpcUrls: primary === undefined ? {} : { '84532': primary },
  rpcUrlsSecondary: secondary === undefined ? {} : { '84532': secondary },
});
const parties = (s: ScanPrivacySettings, u: ReturnType<typeof urls>) => scanContacts(planScan(s, chain), u, 84532).map((c) => `${c.party.key} ${c.origin}`);

describe('scanContacts (P14: name each provider Start scan contacts)', () => {
  it('names the Settings RPC and the second RPC by origin only, never their path or query (a provider key stays hidden)', () => {
    expect(parties(DIRECT, urls('https://rpc.example/v2/abc123SECRETkey?apikey=zz9', 'https://rpc2.example:8443/x'))).toEqual([
      'scanPrivacy.disclosure.rpcParty https://rpc.example',
      'scanPrivacy.disclosure.secondParty https://rpc2.example:8443',
    ]);
  });

  it('names the private scan endpoint instead of the Settings RPC and drops the second RPC behind a required local proxy', () => {
    const proxy: ScanPrivacySettings = { ...DIRECT, transport: 'local-proxy', requireProxy: true, endpoints: { '84532': 'http://127.0.0.1:8545/rpc' } };
    expect(parties(proxy, urls('https://rpc.example', 'https://rpc2.example'))).toEqual(['scanPrivacy.disclosure.proxyParty http://127.0.0.1:8545']);
  });

  it('adds the indexer origin and keeps the RPC that witnesses its blocks', () => {
    const indexer: ScanPrivacySettings = { ...DIRECT, source: 'indexer', indexerUrls: { '84532': 'https://indexer.example/base' } };
    expect(parties(indexer, urls('https://rpc.example'))).toEqual([
      'scanPrivacy.disclosure.rpcParty https://rpc.example',
      'scanPrivacy.disclosure.indexerParty https://indexer.example',
    ]);
  });

  it('names nothing when Start scan would contact nothing: blocked plan or no RPC set', () => {
    expect(parties({ ...DIRECT, requireProxy: true }, urls('https://rpc.example', 'https://rpc2.example'))).toEqual([]);
    expect(parties(DIRECT, urls())).toEqual([]);
    expect(parties(DIRECT, urls(undefined, 'https://rpc2.example'))).toEqual([]);
  });

  it('never shows an entry it cannot reduce to an origin', () => {
    expect(parties(DIRECT, urls('not a url', 'https://rpc2.example'))).toEqual(['scanPrivacy.disclosure.secondParty https://rpc2.example']);
  });
});
