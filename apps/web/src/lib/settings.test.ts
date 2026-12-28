import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SETTINGS_KEY, checkDelayRange, checkRelayerUrl, checkRpcUrl, loadSettings, sanitizeSettings, saveSettings } from './settings';

describe('settings validation', () => {
  it('accepts https RPC URLs and rejects the rest', () => {
    expect(checkRpcUrl(' https://rpc.example/key ')).toBe('https://rpc.example/key');
    for (const bad of ['wss://rpc.example/ws', 'http://rpc.example', 'https://user:pw@rpc.example', 'https://rpc.example/#x', 'ftp://x', 'nope', 'javascript:alert(1)']) {
      expect(() => checkRpcUrl(bad)).toThrow(/RPC URL rejected/);
    }
  });
  it('retains a long legacy second RPC so a scan cannot silently omit the cross-check', () => {
    const legacy = 'wss://two.example/' + 'a'.repeat(4096);
    expect(sanitizeSettings({ rpcUrlsSecondary: { '84532': legacy } }).rpcUrlsSecondary['84532']).toBe(legacy);
  });
  it('keeps a stored WebSocket second RPC as given so it blocks, and drops a WebSocket primary (bug hunt #3)', () => {
    const s = sanitizeSettings({
      rpcUrls: { '84532': 'wss://one.example/ws', '1': 'https://ok.example/' },
      rpcUrlsSecondary: { '84532': ' wss://two.example/ws ', '11155111': 'ws://localhost:8546', '1': 'ftp://x.example/', '10': 'javascript:alert(1)' },
    });
    expect(s.rpcUrls).toEqual({ '1': 'https://ok.example/' });
    // Unusable on purpose: opening it fails, so a scan blocks instead of silently using one provider.
    expect(s.rpcUrlsSecondary).toEqual({ '84532': 'wss://two.example/ws', '11155111': 'ws://localhost:8546' });
    expect(() => checkRpcUrl(s.rpcUrlsSecondary['84532'] as string)).toThrow(/RPC URL rejected/);
  });
  it('validates the relayer URL', () => {
    expect(checkRelayerUrl('')).toBe('');
    expect(checkRelayerUrl('https://relay.example/')).toBe('https://relay.example');
    expect(checkRelayerUrl('https://relay.example/api/')).toBe('https://relay.example/api');
    for (const bad of ['http://relay.example', 'https://u:p@relay.example', 'https://relay.example/?a=1', 'https://relay.example/#x']) {
      expect(() => checkRelayerUrl(bad)).toThrow(/must be https/);
    }
    expect(() => checkRelayerUrl('nope')).toThrow(/not a valid URL/);
  });
  it('validates delay ranges', () => {
    expect(() => checkDelayRange(0, 0)).not.toThrow();
    expect(() => checkDelayRange(5, 4)).toThrow(/Delay range/);
    expect(() => checkDelayRange(-1, 4)).toThrow();
    expect(() => checkDelayRange(0, 86_401)).toThrow();
    expect(() => checkDelayRange(1.5, 4)).toThrow();
  });
});

describe('sanitizeSettings', () => {
  it('falls back to defaults for junk', () => {
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings([])).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings('x')).toEqual(DEFAULT_SETTINGS);
  });
  it('enables invoice link cleanup only for an explicitly stored delay', () => {
    for (const value of [undefined, null, '30', true, -1, 15, 30.5, 600]) {
      expect(sanitizeSettings({ invoiceLinkClipboardDelaySec: value }).invoiceLinkClipboardDelaySec).toBe(0);
    }
    for (const seconds of [0, 30, 60]) {
      expect(sanitizeSettings({ invoiceLinkClipboardDelaySec: seconds }).invoiceLinkClipboardDelaySec).toBe(seconds);
    }
  });
  it('keeps valid fields and drops invalid ones individually', () => {
    const s = sanitizeSettings({
      rpcUrls: { '84532': 'https://rpc.example', 'x': 'https://y', '1': 'http://insecure', '2': 5 },
      relayerUrl: 'https://relay.example',
      delayMinSec: 10,
      delayMaxSec: 20,
      lockTimeoutMin: 5,
      theme: 'dark',
      autoClearFragment: false,
      pinnedSigners: [`02${'a'.repeat(64)}`, 'bad', 5],
    });
    expect(s.rpcUrls).toEqual({ '84532': 'https://rpc.example/' });
    expect(s.rpcUrlsSecondary).toEqual({});
    expect(sanitizeSettings({ rpcUrlsSecondary: { '84532': 'https://rpc2.example', '1': 'http://insecure' } }).rpcUrlsSecondary).toEqual({ '84532': 'https://rpc2.example/' });
    expect(s.relayerUrl).toBe('https://relay.example');
    expect(s.delayMinSec).toBe(10);
    expect(s.theme).toBe('dark');
    expect(s.autoClearFragment).toBe(false);
    expect(s.pinnedSigners).toEqual([`02${'a'.repeat(64)}`]);
    const t = sanitizeSettings({ relayerUrl: 'http://bad', delayMinSec: 9, delayMaxSec: 1, lockTimeoutMin: 0, theme: 'neon', rpcUrls: 5 });
    expect(t.relayerUrl).toBe('');
    expect(t.delayMinSec).toBe(DEFAULT_SETTINGS.delayMinSec);
    expect(t.lockTimeoutMin).toBe(DEFAULT_SETTINGS.lockTimeoutMin);
    expect(t.theme).toBe(DEFAULT_SETTINGS.theme);
    expect(sanitizeSettings({ relayerUrl: 5 }).relayerUrl).toBe('');
  });
});

describe('persistence', () => {
  const storageFor = (store: Map<string, string>) => ({
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  });

  it.each(['ignored', 'missing', 'rewritten', 'unreadable'])('refuses to confirm a write when the record is %s', (failure) => {
    let text: string | null = JSON.stringify(DEFAULT_SETTINGS);
    const storage = {
      setItem: (_key: string, value: string) => {
        if (failure === 'ignored') return;
        text = failure === 'missing' ? null : failure === 'rewritten' ? value + ' ' : value;
      },
      getItem: () => {
        if (failure === 'unreadable') throw new Error('blocked');
        return text;
      },
    };
    const next = { ...DEFAULT_SETTINGS, theme: 'light' as const };
    expect(saveSettings(next, storage)).toBe(false);
    if (failure === 'rewritten') expect(loadSettings(storage)).toEqual(next);
  });

  it('round-trips and survives storage failures', () => {
    const store = new Map<string, string>();
    const storage = storageFor(store);
    const s = { ...DEFAULT_SETTINGS, theme: 'light' as const };
    expect(saveSettings(s, storage)).toBe(true);
    expect(store.has(SETTINGS_KEY)).toBe(true);
    expect(loadSettings(storage).theme).toBe('light');
    expect(loadSettings({ getItem: () => 'not json' })).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings({ getItem: () => { throw new Error('blocked'); } })).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings({ getItem: () => null })).toEqual(DEFAULT_SETTINGS);
    expect(saveSettings(s, { ...storage, setItem: () => { throw new Error('full'); } })).toBe(false);
  });
  it('refuses to persist a signer list that would be truncated on reload', () => {
    const pinnedSigners = Array.from({ length: 51 }, (_, i) => `02${i.toString(16).padStart(64, '0')}`);
    const store = new Map([[SETTINGS_KEY, 'previous']]);
    expect(saveSettings({ ...DEFAULT_SETTINGS, pinnedSigners }, storageFor(store))).toBe(false);
    expect(store.get(SETTINGS_KEY)).toBe('previous');
  });
  it('never stores key material fields', () => {
    expect(Object.keys(DEFAULT_SETTINGS).sort()).toEqual(['autoClearFragment', 'delayMaxSec', 'delayMinSec', 'invoiceLinkClipboardDelaySec', 'lockTimeoutMin', 'pinnedSigners', 'relayerUrl', 'rpcUrls', 'rpcUrlsSecondary', 'theme']);
    const store = new Map<string, string>();
    const settingsWithExtraFields = { ...DEFAULT_SETTINGS, theme: 'dark' as const, spendingKey: 'secret-spend', viewingKey: 'secret-view', passphrase: 'secret-password' };
    expect(saveSettings(settingsWithExtraFields, storageFor(store))).toBe(true);
    const saved = store.get(SETTINGS_KEY)!;
    expect(saved).not.toMatch(/spendingKey|viewingKey|passphrase|secret-/);
    expect(JSON.parse(saved)).toEqual({ ...DEFAULT_SETTINGS, theme: 'dark' });
  });
  it('does not execute a supplied serialization hook when persisting preferences', () => {
    const store = new Map<string, string>();
    const settingsWithHook = { ...DEFAULT_SETTINGS, toJSON: () => ({ privateKey: 'accidental-secret' }) };
    expect(saveSettings(settingsWithHook, storageFor(store))).toBe(true);
    expect(JSON.parse(store.get(SETTINGS_KEY)!)).toEqual(DEFAULT_SETTINGS);
  });
});
