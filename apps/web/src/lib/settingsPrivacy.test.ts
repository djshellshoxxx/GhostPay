// Salvaged from PR #249 (221cfa0d) and PR #222 (72c4b533): TM4 endpoint confidentiality.
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, clearRpcSessionOnly, isRpcSessionOnly, loadEffectiveSettings, loadSettings, pruneSessionOnlyAgainst, retainSessionOnlyFor, rpcUrlLooksSecret, saveSettings, setRpcSessionOnly, withSessionOnlyRpc } from './settings';
import { buildSettingsExport, exportSectionAvailable, exportSettingsExchange, parseSettingsExchange, withheldFromExport } from './settingsExchange';

afterEach(clearRpcSessionOnly);

describe('TM4 endpoint confidentiality at persistence and exchange boundaries', () => {
  it('normalizes session-only endpoints before comparison with the saved URL', () => {
    const entered = ' HTTPS://RPC.EXAMPLE:443/?apikey=fixture-value ';
    setRpcSessionOnly('primary', '84532', entered);
    expect(isRpcSessionOnly('primary', '84532', 'https://rpc.example/?apikey=fixture-value')).toBe(true);
    let saved = '';
    const storage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
    expect(saveSettings({ ...DEFAULT_SETTINGS, rpcUrls: { '84532': entered } }, storage)).toBe(true);
    expect(saved).not.toContain('fixture-value');
    expect(loadSettings({ getItem: () => saved }).rpcUrls).toEqual({});
  });

  it('detects explicit credential path labels even when encoded or followed by short alphabetic values', () => {
    for (const endpoint of ['https://rpc.example/api-key/fixture', 'https://rpc.example/%74oken/fixture', 'https://rpc.example/auth/fixture']) {
      expect(rpcUrlLooksSecret(endpoint), endpoint).toBe(true);
    }
  });

  it('omits session-only and credential-looking URLs from primary and secondary exports without altering the source', () => {
    const source = {
      ...DEFAULT_SETTINGS,
      rpcUrls: { '84532': 'https://primary.example/?api_key=fixture-value', '11155111': 'https://public.example/' },
      rpcUrlsSecondary: { '84532': 'https://secondary.example/private-endpoint', '11155111': 'https://secondary.example/?token=fixture-value' },
    };
    const before = JSON.stringify(source);
    setRpcSessionOnly('secondary', '84532', source.rpcUrlsSecondary['84532']);
    const chains = [84532, 11155111];
    const sections = ['preferences', 'rpcUrls', 'rpcUrlsSecondary'] as const;
    expect(buildSettingsExport(source, sections, chains)).toMatchObject({ rpcUrls: { '11155111': 'https://public.example/' } });
    expect(buildSettingsExport(source, sections, chains)).not.toHaveProperty('rpcUrlsSecondary');
    const exported = exportSettingsExchange(source, sections, chains);
    expect(exported).not.toMatch(/fixture-value|private-endpoint|primary\.example|secondary\.example/);
    expect(parseSettingsExchange(exported, chains).rpcUrls).toEqual({ '11155111': 'https://public.example/' });
    expect(exportSectionAvailable(source, 'rpcUrlsSecondary', chains)).toBe(false);
    expect(JSON.stringify(source)).toBe(before);
  });

  it('keeps slot and chain consent separate without treating a heuristic miss as safe', () => {
    const endpoint = 'https://rpc.example/undetectable-provider-credential';
    expect(rpcUrlLooksSecret(endpoint)).toBe(false);
    setRpcSessionOnly('primary', '84532', endpoint);
    const source = { ...DEFAULT_SETTINGS, rpcUrls: { '84532': endpoint, '11155111': endpoint }, rpcUrlsSecondary: { '84532': endpoint } };
    const exported = buildSettingsExport(source, ['rpcUrls', 'rpcUrlsSecondary'], [84532, 11155111]);
    expect(exported.rpcUrls).toEqual({ '11155111': endpoint });
    expect(exported.rpcUrlsSecondary).toEqual({ '84532': endpoint });
    expect(isRpcSessionOnly('primary', '84532', 'not a URL')).toBe(false);
  });

  it('omits a credential-looking relayer path without exporting it as an instruction to clear the destination setting', () => {
    const source = { ...DEFAULT_SETTINGS, relayerUrl: 'https://relay.example/api-key/fixture-value' };
    expect(exportSectionAvailable(source, 'relayerUrl', [])).toBe(false);
    expect(buildSettingsExport(source, ['preferences', 'relayerUrl'], [])).not.toHaveProperty('relayerUrl');
    expect(exportSettingsExchange(source, ['preferences', 'relayerUrl'])).not.toContain('fixture-value');
    expect(source.relayerUrl).toBe('https://relay.example/api-key/fixture-value');
    // The user's explicit empty relayer setting still has its existing clear-on-import meaning.
    expect(buildSettingsExport(DEFAULT_SETTINGS, ['relayerUrl'], [])).toEqual({ relayerUrl: '' });
  });
});

describe('TM4 credential heuristic and session-only storage (salvaged from PR #222)', () => {
  it('flags key-like paths and query parameters', () => {
    for (const u of [
      'https://eth-mainnet.g.alchemy.com/v2/AbCdEf0123456789AbCdEf0123456789',
      'https://rpc.example/?apikey=abc', 'https://rpc.example/?key=1', 'https://rpc.example/?token=x',
      'https://rpc.example/' + 'a1'.repeat(20), 'https://rpc.example/v3/abc123def456',
      'https://rpc.example/?x=' + 'Zz9'.repeat(8), 'wss://rpc.example/ws/v2/abc123def456',
    ]) expect(rpcUrlLooksSecret(u), u).toBe(true);
  });
  it('does not flag ordinary endpoints', () => {
    for (const u of ['https://rpc.example', 'https://rpc.example/', 'https://sepolia.example.org/rpc', 'https://rpc.example/ethereum-sepolia', 'https://rpc.example/?chain=sepolia', 'nope', ''])
      expect(rpcUrlLooksSecret(u), u).toBe(false);
  });
  it('keeps session-only endpoints out of storage but not other endpoints or other slots', () => {
    const secret = 'https://rpc.example/v2/AbCdEf0123456789AbCdEf0123456789';
    const other = 'https://rpc.example/ok';
    let written = '';
    const storage = { getItem: () => written, setItem: (_k: string, v: string): void => { written = v; } };
    const s = { ...DEFAULT_SETTINGS, rpcUrls: { '1': secret, '10': other }, rpcUrlsSecondary: { '1': secret } };
    setRpcSessionOnly('primary', '1', secret);
    expect(saveSettings(s, storage)).toBe(true);
    const back = JSON.parse(written) as { rpcUrls: Record<string, string>; rpcUrlsSecondary: Record<string, string> };
    expect(back.rpcUrls).toEqual({ '10': other });
    expect(back.rpcUrlsSecondary).toEqual({ '1': secret }); // secondary slot not marked
    // A different URL on the same slot is not covered by the earlier consent.
    expect(isRpcSessionOnly('primary', '1', other)).toBe(false);
    setRpcSessionOnly('primary', '1', undefined);
    saveSettings(s, storage);
    expect((JSON.parse(written) as { rpcUrls: Record<string, string> }).rpcUrls['1']).toBe(secret);
  });
  it('flags but never drops a persisted secret-looking URL on load (no silent change)', () => {
    const secret = 'https://rpc.example/?apikey=abc';
    const loaded = loadSettings({ getItem: () => JSON.stringify({ rpcUrls: { '1': secret } }) });
    expect(loaded.rpcUrls['1']).toBe(secret);
    expect(rpcUrlLooksSecret(loaded.rpcUrls['1']!)).toBe(true);
  });
  it('rejects an invalid URL as session-only and never matches one (seeded light fuzz)', () => {
    expect(() => { setRpcSessionOnly('primary', '1', 'http://remote.example/'); }).toThrow();
    let seed = 0x5eed;
    const next = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    const alphabet = 'abcXYZ019/?=&%:._-~#@ ';
    for (let i = 0; i < 2000; i++) {
      let tail = '';
      const n = next() % 40;
      for (let j = 0; j < n; j++) tail += alphabet[next() % alphabet.length];
      const u = (next() % 2 === 0 ? 'https://rpc.example/' : '') + tail;
      // Never throws, always a boolean, whatever the input.
      expect(typeof rpcUrlLooksSecret(u)).toBe('boolean');
      expect(isRpcSessionOnly('primary', '1', u)).toBe(false);
    }
  });
});

describe('TM4 effective route view (review follow-up)', () => {
  const session = 'https://rpc.example/v2/AbCdEf0123456789AbCdEf0123456789';
  it('route checks see the session-only endpoint that storage never holds', () => {
    let text = '';
    setRpcSessionOnly('primary', '84532', session);
    const storage = { getItem: () => text, setItem: (_k: string, v: string) => { text = v; } };
    expect(saveSettings({ ...DEFAULT_SETTINGS, rpcUrls: { '84532': session, '1': 'https://one.example/' } }, storage)).toBe(true);
    expect(loadSettings(storage).rpcUrls).toEqual({ '1': 'https://one.example/' });
    // Before the fix Scan/Sweep compared storage (no endpoint) with the endpoint in use and refused or missed changes.
    expect(loadEffectiveSettings(storage).rpcUrls).toEqual({ '1': 'https://one.example/', '84532': session });
    expect(loadEffectiveSettings(storage).rpcUrlsSecondary).toEqual({});
    // Unmarking it is a visible route change.
    setRpcSessionOnly('primary', '84532', undefined);
    expect(loadEffectiveSettings(storage).rpcUrls).toEqual({ '1': 'https://one.example/' });
  });
  it("another tab's stored endpoint for the same chain wins over this tab's session-only one", () => {
    setRpcSessionOnly('secondary', '84532', session);
    const stored = { ...DEFAULT_SETTINGS, rpcUrlsSecondary: { '84532': 'https://other.example/' } };
    expect(withSessionOnlyRpc(stored).rpcUrlsSecondary).toEqual({ '84532': 'https://other.example/' });
    expect(withSessionOnlyRpc(DEFAULT_SETTINGS).rpcUrlsSecondary).toEqual({ '84532': session });
    expect(withSessionOnlyRpc(DEFAULT_SETTINGS).rpcUrls).toEqual({});
  });
  it("drops this tab's entry when another tab saved a different endpoint for that chain, so it cannot resurrect", () => {
    setRpcSessionOnly('primary', '84532', session);
    pruneSessionOnlyAgainst({ ...DEFAULT_SETTINGS, rpcUrls: { '84532': session } });
    expect(isRpcSessionOnly('primary', '84532', session)).toBe(true);
    pruneSessionOnlyAgainst(DEFAULT_SETTINGS);
    expect(isRpcSessionOnly('primary', '84532', session)).toBe(true);
    pruneSessionOnlyAgainst({ ...DEFAULT_SETTINGS, rpcUrls: { '84532': 'https://other.example/' } });
    expect(isRpcSessionOnly('primary', '84532', session)).toBe(false);
    // The other tab later removes its endpoint: nothing comes back.
    expect(withSessionOnlyRpc(DEFAULT_SETTINGS).rpcUrls).toEqual({});
  });
  it('names what an export withholds, fully or partly', () => {
    setRpcSessionOnly('primary', '84532', 'https://session.example/');
    const s = { ...DEFAULT_SETTINGS, rpcUrls: { '84532': 'https://session.example/', '11155111': 'https://public.example/', '97': session }, relayerUrl: 'https://relay.example/?apikey=x' };
    expect(withheldFromExport(s, 'rpcUrls', [84532, 11155111, 97])).toEqual(['97', '84532']);
    expect(exportSectionAvailable(s, 'rpcUrls', [84532, 11155111, 97])).toBe(true);
    expect(withheldFromExport(s, 'rpcUrls', [84532])).toEqual(['84532']);
    expect(exportSectionAvailable(s, 'rpcUrls', [84532])).toBe(false);
    expect(withheldFromExport(s, 'relayerUrl', [])).toEqual(['relayer']);
    expect(withheldFromExport(DEFAULT_SETTINGS, 'relayerUrl', [])).toEqual([]);
    expect(withheldFromExport(s, 'preferences', [])).toEqual([]);
  });
});

describe("TM4 this tab's own save is authoritative for session-only marks (lead delta review)", () => {
  it('drops a mark whose slot and chain now hold another endpoint or none, keeps matching ones', () => {
    const session = 'https://rpc.example/v2/AbCdEf0123456789AbCdEf0123456789';
    setRpcSessionOnly('primary', '84532', session);
    setRpcSessionOnly('secondary', '84532', session);
    setRpcSessionOnly('primary', '1', 'https://one.example/');
    retainSessionOnlyFor({ ...DEFAULT_SETTINGS, rpcUrls: { '84532': 'https://imported.example/', '1': ' https://one.example ' }, rpcUrlsSecondary: {} });
    expect(isRpcSessionOnly('primary', '84532', session)).toBe(false);
    expect(isRpcSessionOnly('secondary', '84532', session)).toBe(false);
    expect(isRpcSessionOnly('primary', '1', 'https://one.example/')).toBe(true);
    // Nothing left to resurface over another tab's save without that chain.
    expect(withSessionOnlyRpc(DEFAULT_SETTINGS).rpcUrls).toEqual({ '1': 'https://one.example/' });
  });
});
