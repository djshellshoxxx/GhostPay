import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, REJECTED_SECOND_RPC, SETTINGS_KEY, checkDelayRange, checkRelayerUrl, checkRpcUrl, loadSettings, sanitizeSettings, saveSettings } from './settings';

describe('settings validation', () => {
  it('accepts https RPC URLs and rejects the rest', () => {
    expect(checkRpcUrl(' https://rpc.example/key ')).toBe('https://rpc.example/key');
    for (const bad of ['wss://rpc.example/ws', 'http://rpc.example', 'https://user:pw@rpc.example', 'https://rpc.example/#x', 'ftp://x', 'nope', 'javascript:alert(1)']) {
      expect(() => checkRpcUrl(bad)).toThrow(/RPC URL rejected/);
    }
  });
  it('keeps a stored WebSocket second RPC (normalized) so it blocks, and drops a WebSocket primary (bug hunt #3)', () => {
    const s = sanitizeSettings({
      rpcUrls: { '84532': 'wss://one.example/ws', '1': 'https://ok.example/' },
      rpcUrlsSecondary: { '84532': ' wss://two.example/ws ', '11155111': 'ws://\tlocalhost:8546/a', '1': 'ftp://x.example/', '10': 'javascript:alert(1)' },
    });
    expect(s.rpcUrls).toEqual({ '1': 'https://ok.example/' });
    // Unusable on purpose: opening it fails, so a scan blocks instead of silently using one provider.
    expect(s.rpcUrlsSecondary).toEqual({ '84532': 'wss://two.example/ws', '11155111': 'ws://localhost:8546/a' });
    expect(() => checkRpcUrl(s.rpcUrlsSecondary['84532'] as string)).toThrow(/RPC URL rejected/);
  });
  it.each([
    ['credentials', 'wss://user:secret@two.example/ws'],
    ['a fragment', 'wss://two.example/ws#secret'],
    ['an unparsable host', 'wss://[bad/secret'],
  ])('never keeps a stored WebSocket second RPC with %s as given; an inert marker still blocks', (_what, raw) => {
    const s = sanitizeSettings({ rpcUrlsSecondary: { '84532': raw } });
    expect(s.rpcUrlsSecondary).toEqual({ '84532': REJECTED_SECOND_RPC });
    expect(JSON.stringify(s)).not.toContain('secret');
    expect(() => checkRpcUrl(REJECTED_SECOND_RPC)).toThrow(/RPC URL rejected/);
    // The marker survives a reload, so the block does too.
    expect(sanitizeSettings(JSON.parse(JSON.stringify(s))).rpcUrlsSecondary).toEqual({ '84532': REJECTED_SECOND_RPC });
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
  it('round-trips and survives storage failures', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const s = { ...DEFAULT_SETTINGS, theme: 'light' as const };
    expect(saveSettings(s, storage)).toBe(true);
    expect(store.has(SETTINGS_KEY)).toBe(true);
    expect(loadSettings(storage).theme).toBe('light');
    expect(loadSettings({ getItem: () => 'not json' })).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings({ getItem: () => { throw new Error('blocked'); } })).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings({ getItem: () => null })).toEqual(DEFAULT_SETTINGS);
    expect(saveSettings(s, { setItem: () => { throw new Error('full'); } })).toBe(false);
  });
  it('never stores key material fields', () => {
    expect(Object.keys(DEFAULT_SETTINGS).sort()).toEqual(['autoClearFragment', 'delayMaxSec', 'delayMinSec', 'invoiceLinkClipboardDelaySec', 'lockTimeoutMin', 'pinnedSigners', 'relayerUrl', 'rpcUrls', 'rpcUrlsSecondary', 'theme']);
    const store = new Map<string, string>();
    const settingsWithExtraFields = { ...DEFAULT_SETTINGS, theme: 'dark' as const, spendingKey: 'secret-spend', viewingKey: 'secret-view', passphrase: 'secret-password' };
    expect(saveSettings(settingsWithExtraFields, { setItem: (key, value) => { store.set(key, value); } })).toBe(true);
    const saved = store.get(SETTINGS_KEY)!;
    expect(saved).not.toMatch(/spendingKey|viewingKey|passphrase|secret-/);
    expect(JSON.parse(saved)).toEqual({ ...DEFAULT_SETTINGS, theme: 'dark' });
  });
  it('does not execute a supplied serialization hook when persisting preferences', () => {
    const store = new Map<string, string>();
    const settingsWithHook = { ...DEFAULT_SETTINGS, toJSON: () => ({ privateKey: 'accidental-secret' }) };
    expect(saveSettings(settingsWithHook, { setItem: (key, value) => { store.set(key, value); } })).toBe(true);
    expect(JSON.parse(store.get(SETTINGS_KEY)!)).toEqual(DEFAULT_SETTINGS);
  });
});
