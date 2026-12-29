import { describe, expect, it } from 'vitest';
import { findChain } from '@ghostpay/chain-adapters';
import { onionHostFor } from '../test/torqaKit';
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

  it.each(['not a url', 'wss://old.example/ws', 'https://alias.i2p', 'https://alice:secret@rpc.example/private', 'https://rpc.example/#secret'])('names nothing if the effective primary is unusable (%s)', (primary) => {
    expect(parties({ ...DIRECT, source: 'indexer', indexerUrls: { '84532': 'https://indexer.example/base' } }, urls(primary, 'https://rpc2.example'))).toEqual([]);
  });

  it('shows only the primary handshake if a retained secondary fails validation before the indexer can run', () => {
    const indexer: ScanPrivacySettings = { ...DIRECT, source: 'indexer', indexerUrls: { '84532': 'https://indexer.example/base' } };
    expect(parties(indexer, urls('https://rpc.example', 'wss://old.example/ws'))).toEqual(['scanPrivacy.disclosure.rpcParty https://rpc.example']);
  });

  it('keeps both reachable roles even when the effective origins coincide', () => {
    const override: ScanPrivacySettings = { ...DIRECT, transport: 'tor-browser', endpoints: { '84532': 'https://scan.example' } };
    const roles = ['scanPrivacy.disclosure.rpcParty https://scan.example', 'scanPrivacy.disclosure.secondParty https://scan.example'];
    expect(parties(DIRECT, urls('https://scan.example', 'https://SCAN.example:443/'))).toEqual(roles);
    expect(parties(override, urls('https://unused.example', 'https://SCAN.example:443/'))).toEqual(roles);
    expect(parties(override, urls(undefined, 'https://scan.example/other?secret=hidden'))).toEqual(roles);
  });

  it('compares only the saved slots the plan uses and never discloses a replacement before the tab adopts it', () => {
    const baseline = urls('https://old.example', 'https://same.example');
    const current = urls('https://new.example', 'https://same.example');
    const selected = urls('https://session.example', 'https://same.example');
    const custom = planScan({ ...DIRECT, endpoints: { '84532': 'https://scan.example' } }, chain);
    expect(scanContacts(planScan(DIRECT, chain), selected, 84532, { baseline, current })).toEqual([]);
    expect(scanContacts(custom, selected, 84532, { baseline, current }).map((c) => c.origin)).toEqual(['https://scan.example', 'https://same.example']);
    expect(scanContacts(custom, selected, 84532, { baseline, current: urls() })).toEqual([]);
    const proxy = planScan({ ...DIRECT, transport: 'local-proxy', requireProxy: true, endpoints: { '84532': 'http://localhost:8545' } }, chain);
    expect(scanContacts(proxy, selected, 84532, { baseline, current: urls() }).map((c) => c.origin)).toEqual(['http://localhost:8545']);
  });

  it('names an HTTP onion RPC only when the page and plan permit that transport', () => {
    const onion = 'http://' + onionHostFor(new Uint8Array(32).fill(8));
    const tor: ScanPrivacySettings = { ...DIRECT, transport: 'tor-browser' };
    const configured = urls(`${onion}/v2/private?token=hidden`, 'https://second.example');
    expect(scanContacts(planScan(tor, chain, { allowOnionHttp: false }), configured, 84532)).toEqual([]);
    expect(scanContacts(planScan(tor, chain, { allowOnionHttp: true }), configured, 84532).map((c) => c.origin))
      .toEqual([onion, 'https://second.example']);
  });

  it('names only the proxy and loopback indexer on a required local path without a Settings RPC', () => {
    const proxy: ScanPrivacySettings = {
      ...DIRECT, transport: 'local-proxy', requireProxy: true, endpoints: { '84532': 'http://[::1]:8545/private' },
      source: 'indexer', indexerUrls: { '84532': 'http://localhost:9000/index' },
    };
    expect(parties(proxy, urls(undefined, 'https://unused.example'))).toEqual([
      'scanPrivacy.disclosure.proxyParty http://[::1]:8545',
      'scanPrivacy.disclosure.indexerParty http://localhost:9000',
    ]);
  });
});
