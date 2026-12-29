import { afterEach, describe, expect, it } from 'vitest';
import {
  checkRpcUrl, clearRpcSessionOnly, loadEffectiveSettings, loadSettings, pruneSessionOnlyAgainst,
  sanitizeSettings, saveSettings, setRpcSessionOnly,
} from './settings';
import { exportSettingsExchange, withheldFromExport } from './settingsExchange';

// The persisted token must stay recognizable after an unrelated save and a later reload.
const BLOCKED = 'rejected-websocket-second-rpc';
const PRIMARY = 'https://primary.example/';
const OTHER = 'https://other.example/';

function saved(raw: string) {
  let text = JSON.stringify({ rpcUrls: { 84532: PRIMARY }, secondaryRpcUrls: { 84532: raw, 11155111: OTHER } });
  return { getItem: () => text, setItem: (_key: string, value: string) => { text = value; } };
}

describe('stored WebSocket second RPCs', () => {
  afterEach(clearRpcSessionOnly);

  it.each([
    ['userinfo', 'wss://user:private@two.example/ws'],
    ['username only', 'ws://private@two.example/'],
    ['fragment', 'WSS://two.example/ws#private'],
    ['empty fragment', 'ws://two.example/private#'],
    ['malformed host', '  WsS://[bad/private  '],
    ['missing host', 'ws://?private'],
    ['path mistaken for a host', 'wss:///private'],
    ['tab in the authority', 'ws://\tprivate.example/'],
    ['tab in the scheme with a malformed host', 'w\tss://[bad/private'],
    ['control in the path', 'wss://two.example/\u0000private'],
    ['directional control in the path', 'ws://two.example/\u202eprivate'],
    ['trailing newline', 'wss://two.example/private\n'],
    ['long malformed URL', 'wss://[bad/private' + 'x'.repeat(4096)],
  ])('keeps a non-disclosing blocker for %s across unrelated saves and reloads', (_label, raw) => {
    const storage = saved(raw);
    const loaded = loadSettings(storage);
    expect(loaded.rpcUrlsSecondary).toEqual({ 84532: BLOCKED, 11155111: OTHER });
    expect(JSON.stringify(loaded)).not.toContain('private');
    expect(saveSettings({ ...loaded, theme: 'light' }, storage)).toBe(true);
    expect(storage.getItem()).not.toContain('private');
    expect(loadSettings(storage)).toEqual({ ...loaded, theme: 'light' });
  });

  it('prevents session fallback and withholds only the blocked choice until repair or removal', () => {
    setRpcSessionOnly('secondary', '84532', 'https://session.example/');
    const storage = saved('wss://[bad/private');
    const loaded = loadEffectiveSettings(storage);
    expect(loaded.rpcUrls).toEqual({ 84532: PRIMARY });
    expect(loaded.rpcUrlsSecondary['84532']).toBe(BLOCKED);
    expect(() => new URL(BLOCKED)).toThrow();
    expect(() => checkRpcUrl(BLOCKED)).toThrow(/RPC URL rejected/);
    expect(() => setRpcSessionOnly('secondary', '84532', BLOCKED)).toThrow(/RPC URL rejected/);
    const chains = [84532, 11155111];
    expect(withheldFromExport(loaded, 'rpcUrlsSecondary', chains)).toEqual(['84532']);
    const exported = exportSettingsExchange(loaded, ['rpcUrlsSecondary'], chains);
    expect(JSON.parse(exported)).toMatchObject({ settings: { rpcUrlsSecondary: { 11155111: OTHER } } });
    expect(exported).not.toContain(BLOCKED);
    expect(exported).not.toContain('private');

    pruneSessionOnlyAgainst(loaded);
    const repaired = { 84532: 'https://repaired.example/', 11155111: OTHER };
    expect(saveSettings({ ...loaded, rpcUrlsSecondary: repaired }, storage)).toBe(true);
    expect(loadEffectiveSettings(storage).rpcUrlsSecondary).toEqual(repaired);
    expect(saveSettings({ ...loaded, rpcUrlsSecondary: { 11155111: OTHER } }, storage)).toBe(true);
    expect(loadEffectiveSettings(storage).rpcUrlsSecondary).toEqual({ 11155111: OTHER });
  });

  it('keeps legitimate blocked spellings and long values trimmed, without adding primary or non-socket blockers', () => {
    const legacy = 'WSS://Two.Example:443/' + 'a'.repeat(4096);
    const map = { 84532: '  ' + legacy + ' ', 11155111: ' ws://localhost:8546 ', 1: 'bad input', 10: BLOCKED };
    const loaded = sanitizeSettings({ rpcUrls: map, rpcUrlsSecondary: map });
    expect(loaded.rpcUrls).toEqual({});
    expect(loaded.rpcUrlsSecondary).toEqual({ 84532: legacy, 11155111: 'ws://localhost:8546', 10: BLOCKED });
    expect(() => checkRpcUrl(legacy)).toThrow(/RPC URL rejected/);
  });
});
