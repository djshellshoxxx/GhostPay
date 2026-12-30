import { afterEach, describe, expect, it } from 'vitest';
import {
  checkRpcUrl, clearRpcSessionOnly, DEFAULT_SETTINGS, loadEffectiveSettings, loadSettings,
  pruneSessionOnlyAgainst, sanitizeSettings, saveSettings, setRpcSessionOnly,
} from './settings';
import { buildSettingsExport, withheldFromExport } from './settingsExchange';

const primary = 'https://primary.example/';
const secondary = 'https://second.example/';
const blocked = 'https://second.i2p/';

describe('stored RPC choices after I2P isolation', () => {
  afterEach(clearRpcSessionOnly);

  it.each(['https://i2p/', 'https://two.I2P.:443/path', blocked])('keeps %s unusable across reload and unrelated saves', (url) => {
    let text = JSON.stringify({ rpcUrls: { 84532: primary }, secondaryRpcUrls: { 84532: url } });
    const storage = { getItem: () => text, setItem: (_key: string, value: string) => { text = value; } };
    const loaded = loadEffectiveSettings(storage);
    expect(loaded.rpcUrls['84532']).toBe(primary);
    expect(loaded.rpcUrlsSecondary['84532']).toBe(url);
    expect(() => checkRpcUrl(url)).toThrow(/RPC URL rejected/);
    expect(() => setRpcSessionOnly('secondary', '84532', url)).toThrow(/RPC URL rejected/);
    expect(saveSettings({ ...loaded, theme: 'light' }, storage)).toBe(true);
    expect(loadSettings(storage).rpcUrlsSecondary['84532']).toBe(url);
    expect(saveSettings({ ...loaded, rpcUrlsSecondary: { 84532: secondary } }, storage)).toBe(true);
    expect(loadSettings(storage).rpcUrlsSecondary['84532']).toBe(secondary);
    expect(saveSettings({ ...loaded, rpcUrlsSecondary: {} }, storage)).toBe(true);
    expect(loadSettings(storage).rpcUrlsSecondary).toEqual({});
  });

  it('does not substitute a session-only provider for a blocked saved choice in either slot', () => {
    setRpcSessionOnly('primary', '84532', primary);
    setRpcSessionOnly('secondary', '84532', secondary);
    const map = { 84532: blocked };
    const storage = { getItem: () => JSON.stringify({ rpcUrls: map, rpcUrlsSecondary: map }) };
    const loaded = loadEffectiveSettings(storage);
    expect(loaded.rpcUrls).toEqual(map);
    expect(loaded.rpcUrlsSecondary).toEqual(map);
    pruneSessionOnlyAgainst(loadSettings(storage));
    expect(loadEffectiveSettings({ getItem: () => null })).toEqual(DEFAULT_SETTINGS);
  });

  it('withholds rejected choices from exchange while keeping supported providers available', () => {
    const map = { 84532: blocked, 11155111: 'https://i2p.example/' };
    const settings = { ...DEFAULT_SETTINGS, rpcUrls: map, rpcUrlsSecondary: map };
    for (const section of ['rpcUrls', 'rpcUrlsSecondary'] as const) {
      expect(withheldFromExport(settings, section, [84532, 11155111])).toEqual(['84532']);
      expect(buildSettingsExport(settings, [section], [84532, 11155111])[section]).toEqual({ 11155111: map[11155111] });
    }
  });

  it('does not retain the text of entries that were never valid HTTPS choices, and blocks an unsafe or unreadable second one', () => {
    const marker = { 84532: 'rejected-websocket-second-rpc' };
    for (const [url, second] of [
      ['http://two.i2p/', {}], ['https://two.i2p/#fragment', marker], ['https://user@two.i2p/', marker], ['bad input', marker],
    ] as const) {
      const map = { 84532: url };
      const settings = sanitizeSettings({ rpcUrls: map, rpcUrlsSecondary: map });
      expect(settings.rpcUrls).toEqual({});
      expect(settings.rpcUrlsSecondary).toEqual(second);
    }
  });
});
