// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, fetchTransport } from '@ghostpay/chain-adapters';
import { AppShell, CORE_ORDER } from './AppShell';
import { DEFAULT_SCAN_PRIVACY, SCAN_PRIVACY_KEY } from './lib/scanPrivacy';
import { DEFAULT_SCAN_LANES, SCAN_LANES_KEY } from './lib/scanSpam';
import { clearSession } from './lib/session';
import type { Services } from './lib/services';
import { DEFAULT_SETTINGS, SETTINGS_KEY, clearRpcSessionOnly, isRpcSessionOnly, setRpcSessionOnly, type Settings } from './lib/settings';
import { exportSettingsExchange } from './lib/settingsExchange';
import { useApp, type AppState } from './state';
import { mockRpc } from './test/mockRpc';
import { makeServices, renderWith, setHash } from './test/render';

const CHAIN = 84532;
const OLD = 'https://old.example/';
const NEW = 'https://new.example/';
const SECOND = 'https://second.example/';
const BEFORE: Settings = {
  ...DEFAULT_SETTINGS,
  rpcUrls: { [String(CHAIN)]: OLD },
  rpcUrlsSecondary: { [String(CHAIN)]: SECOND },
  relayerUrl: 'https://relayer.example',
  pinnedSigners: [`02${'11'.repeat(32)}`],
};
const AFTER: Settings = { ...BEFORE, rpcUrls: { [String(CHAIN)]: NEW }, rpcUrlsSecondary: {}, relayerUrl: '', pinnedSigners: [] };

let observed: AppState | undefined;
function Observe(): null {
  observed = useApp();
  return null;
}
const app = (): AppState => observed!;

/** What another tab of this origin does: write the shared key; the browser then tells every other tab. */
function otherTabSaves(next: Settings, delivered = true): void {
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  if (delivered) act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
}
const stored = (): Settings => JSON.parse(window.localStorage.getItem(SETTINGS_KEY)!) as Settings;

/** Let the real write land. Only its immediate readback fails, even if the next read would succeed. */
function denyReadback(save: () => void): void {
  const read = localStorage.getItem.bind(localStorage);
  const session = sessionStorage.getItem.bind(sessionStorage);
  const previous = localStorage.getItem(SETTINGS_KEY);
  let denied = false;
  const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
    if (this === sessionStorage) return session(key);
    const value = read(key);
    if (!denied && key === SETTINGS_KEY && value !== previous) {
      denied = true;
      throw new DOMException('Denied', 'SecurityError');
    }
    return value;
  });
  try { save(); } finally { spy.mockRestore(); }
  expect(denied).toBe(true);
}

function shell(open: Services['createRpc'] = (chain) => Promise.resolve(mockRpc(chain.chainId, () => '0x'))): () => string[] {
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(BEFORE));
  const createRpc = vi.fn(open);
  renderWith(<AppShell order={CORE_ORDER} profile="lean" mainPrelude={<Observe />} />, makeServices({ createRpc }));
  return () => createRpc.mock.calls.map((call) => call[1]);
}

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
  observed = undefined;
});

describe('settings saved by another tab', () => {
  it('keeps a silently refused save tab-only and checks the previous route until a storage event arrives', async () => {
    const opened = shell();
    const requested: Settings = { ...AFTER, invoiceLinkClipboardDelaySec: 30 };
    const ignored = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => undefined);
    try {
      act(() => { expect(app().updateSettings(requested, () => undefined)).toBe(false); });
    } finally { ignored.mockRestore(); }
    expect(stored()).toEqual(BEFORE);
    expect(app().settings).toEqual(requested);
    expect(app().savedClipboardDelaySec).toBe(BEFORE.invoiceLinkClipboardDelaySec);
    expect(app().unsavedRpcBaseline?.rpcUrls).toEqual(BEFORE.rpcUrls);
    await expect(app().getRpc(CHAIN)).resolves.toBeDefined();
    otherTabSaves({ ...BEFORE, rpcUrls: {} }, false);
    await expect(app().getRpc(CHAIN)).rejects.toThrow(/changed in another tab/);
    expect(opened()).toEqual([NEW]);
  });

  it('binds a successful save to the verified record even if another tab replaces it immediately', async () => {
    const opened = shell();
    const local = window.localStorage.getItem.bind(window.localStorage);
    const session = window.sessionStorage.getItem.bind(window.sessionStorage);
    const race = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (this === window.sessionStorage) return session(key);
      const value = local(key);
      if (key === SETTINGS_KEY && value === JSON.stringify(AFTER)) otherTabSaves(BEFORE, false);
      return value;
    });
    try {
      act(() => { expect(app().updateSettings(AFTER, () => undefined)).toBe(true); });
    } finally { race.mockRestore(); }
    expect(stored()).toEqual(BEFORE);
    await expect(app().getRpc(CHAIN)).rejects.toThrow(/changed in another tab/);
    expect(opened()).toEqual([]);
  });

  it('refuses a partial replacement during readback and declines a stale retry before applying its choices', async () => {
    const opened = shell();
    const partial = { ...AFTER, rpcUrlsSecondary: BEFORE.rpcUrlsSecondary };
    const write = window.localStorage.setItem.bind(window.localStorage);
    const replaced = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce((key) => {
      write(key, JSON.stringify(partial));
    });
    try {
      act(() => { expect(app().updateSettings(AFTER, () => undefined)).toBe(false); });
    } finally { replaced.mockRestore(); }
    expect(stored()).toEqual(partial);
    expect(app().settings).toEqual(AFTER);
    expect(app().unsavedRpcBaseline?.rpcUrlsSecondary).toEqual(BEFORE.rpcUrlsSecondary);
    await expect(app().getRpc(CHAIN)).rejects.toThrow(/changed in another tab/);
    const commit = vi.fn();
    act(() => { expect(() => app().updateSettings(AFTER, commit)).toThrow(/changed in another tab/); });
    expect(commit).not.toHaveBeenCalled();
    expect(app().settings).toEqual(partial);
    expect(app().unsavedRpcBaseline).toBeUndefined();
    expect(stored()).toEqual(partial);
    expect(opened()).toEqual([]);
  });

  it('does not confirm a new clipboard delay when the write lands but readback fails', () => {
    shell();
    const requested: Settings = { ...AFTER, invoiceLinkClipboardDelaySec: 60 };
    const read = window.localStorage.getItem.bind(window.localStorage);
    const session = window.sessionStorage.getItem.bind(window.sessionStorage);
    const denied = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (this === window.sessionStorage) return session(key);
      const text = read(key);
      if (key === SETTINGS_KEY && text === JSON.stringify(requested)) throw new Error('readback denied');
      return text;
    });
    try {
      act(() => { expect(app().updateSettings(requested, () => undefined)).toBe(false); });
    } finally { denied.mockRestore(); }
    expect(stored()).toEqual(requested);
    expect(app().settings).toEqual(requested);
    expect(app().savedClipboardDelaySec).toBe(BEFORE.invoiceLinkClipboardDelaySec);
    expect(app().unsavedRpcBaseline?.rpcUrls).toEqual(BEFORE.rpcUrls);
  });

  it('blocks old and new RPC callbacks after an indeterminate write even when the prior record silently returns', async () => {
    const opened = shell();
    const held = app();
    await held.getRpc(CHAIN);
    const next = { ...AFTER, rpcUrlsSecondary: { [CHAIN]: 'https://next-secondary.example/' } };
    await act(async () => {
      denyReadback(() => { expect(held.updateSettings(next, () => undefined)).toBe(false); });
      expect(stored()).toEqual(next);
      otherTabSaves(BEFORE, false);
      // No render or storage notice has intervened. Even a cached client must be refused.
      await expect(held.getRpc(CHAIN)).rejects.toThrow();
    });
    const pending = app();
    await expect(pending.getRpc(CHAIN)).rejects.toThrow(/could not confirm/);
    await expect(pending.getSecondaryRpc(CHAIN)).rejects.toThrow(/could not confirm/);
    expect(opened()).toEqual([OLD]);

    otherTabSaves(BEFORE);
    expect(app().settings).toEqual(BEFORE);
    expect(app().unsavedRpcBaseline).toBeUndefined();
    const commit = vi.fn();
    expect(() => pending.updateSettings(next, commit)).toThrow(/changed in another tab/);
    expect(commit).not.toHaveBeenCalled();
    expect(stored()).toEqual(BEFORE);
    await expect(pending.getRpc(CHAIN)).rejects.toThrow();
    await expect(pending.getSecondaryRpc(CHAIN)).rejects.toThrow();
    await expect(app().getRpc(CHAIN)).resolves.toBeDefined();
    await expect(app().getSecondaryRpc(CHAIN)).resolves.toBeDefined();
    expect(opened()).toEqual([OLD, OLD, SECOND]);
  });

  it('rejects a pending open even if an indeterminate save and its reconciliation finish before it resolves', async () => {
    const opened = shell();
    const opening = app().getRpc(CHAIN);
    act(() => {
      denyReadback(() => { expect(app().updateSettings(AFTER, () => undefined)).toBe(false); });
      otherTabSaves(BEFORE);
    });
    await expect(opening).rejects.toThrow(/changed in another tab/);
    await expect(app().getRpc(CHAIN)).resolves.toBeDefined();
    expect(opened()).toEqual([OLD, OLD]);
  });

  // Keep both URLs unchanged so ordinary endpoint invalidation cannot hide a lost readback.
  function saveAndSilentlyRestore(): void {
    const next = { ...BEFORE, theme: 'light' as const };
    act(() => {
      denyReadback(() => { expect(app().updateSettings(next, () => undefined)).toBe(false); });
      expect(stored()).toEqual(next);
      otherTabSaves(BEFORE, false);
    });
  }

  const roles = [['getRpc', OLD], ['getSecondaryRpc', SECOND]] as const;
  it.each(roles)('revokes retained %s reads but keeps an in-flight broadcast after silent restoration', async (role, url) => {
    const hash = '0x' + 'ab'.repeat(32);
    const send = vi.spyOn(fetchTransport, 'send').mockImplementation((_url, body) => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      const result = method === 'eth_chainId' ? '0x14a34' : method === 'eth_blockNumber' ? '0x3' : hash;
      return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    try {
      const opened = shell(createClient);
      const previous = app();
      const client = (await previous[role](CHAIN))!;
      const cached = previous[role](CHAIN);
      const read = client.blockNumber();
      const broadcast = client.request('eth_sendRawTransaction', ['0x01']);
      expect(send).toHaveBeenCalledTimes(3);
      saveAndSilentlyRestore();
      await Promise.all([
        expect(broadcast).resolves.toBe(hash),
        expect(read).rejects.toThrow(),
        expect(cached).rejects.toThrow(/changed in another tab/),
      ]);
      await expect(client.blockNumber()).rejects.toThrow();
      await expect(app()[role](CHAIN)).rejects.toThrow(/could not confirm/);

      otherTabSaves(BEFORE);
      await expect(previous[role](CHAIN)).rejects.toThrow(/changed in another tab/);
      await expect(client.request('eth_sendRawTransaction', ['0x02'])).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(3);
      const fresh = (await app()[role](CHAIN))!;
      await expect(fresh.blockNumber()).resolves.toBe(3n);
      expect(opened()).toEqual([url, url]);
    } finally { send.mockRestore(); }
  });

  it.each(roles)('revokes a pending %s open across silent restoration and reconciliation', async (role, url) => {
    const opened = shell();
    const pending = app()[role](CHAIN);
    saveAndSilentlyRestore();
    otherTabSaves(BEFORE);
    await expect(pending).rejects.toThrow(/changed in another tab/);
    await expect(app()[role](CHAIN)).resolves.toBeDefined();
    expect(opened()).toEqual([url, url]);
  });

  it('holds Scan when an indeterminate save changed the RPCs until a readable notice reconciles them', () => {
    const opened = shell();
    act(() => {
      denyReadback(() => { expect(app().updateSettings(AFTER, () => undefined)).toBe(false); });
      otherTabSaves(BEFORE, false);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Scan and receive' }));
    expect(screen.getByText(/could not confirm whether these settings were saved/i)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Scan and receive' })).toBeNull();
    otherTabSaves(BEFORE);
    expect(screen.getByRole('heading', { name: 'Scan and receive' })).toBeTruthy();
    expect(opened()).toEqual([]);
  });

  it('keeps an indeterminate write blocked across an unreadable notice until an authoritative save', async () => {
    const opened = shell();
    denyReadback(() => { act(() => { expect(app().updateSettings(AFTER, () => undefined)).toBe(false); }); });
    const read = localStorage.getItem.bind(localStorage);
    const session = sessionStorage.getItem.bind(sessionStorage);
    const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (this === localStorage && key === SETTINGS_KEY) throw new DOMException('Denied', 'SecurityError');
      return this === sessionStorage ? session(key) : read(key);
    });
    try {
      act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
      const commit = vi.fn();
      expect(() => app().updateSettings(AFTER, commit)).toThrow(/could not confirm/);
      expect(commit).not.toHaveBeenCalled();
      await expect(app().getRpc(CHAIN)).rejects.toThrow();
    } finally { blocked.mockRestore(); }
    otherTabSaves(BEFORE, false);
    await expect(app().getRpc(CHAIN)).rejects.toThrow();
    expect(opened()).toEqual([]);
    act(() => { expect(app().updateSettings(AFTER, () => undefined)).toBe(true); });
    await expect(app().getRpc(CHAIN)).resolves.toBeDefined();
    expect(opened()).toEqual([NEW]);
  });

  it.each(['form', 'import'])('warns that an indeterminate %s save may have reached storage', (flow) => {
    shell();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    if (flow === 'form') {
      fireEvent.change(screen.getByLabelText('Theme'), { target: { value: 'light' } });
    } else {
      const value = exportSettingsExchange({ ...BEFORE, theme: 'light' }, ['preferences']);
      fireEvent.change(screen.getByLabelText('Or paste QR text'), { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: 'Use pasted text' }));
    }
    const save = screen.getByRole('button', { name: flow === 'form' ? 'Save settings' : 'Apply selected settings' });
    denyReadback(() => { fireEvent.click(save); });
    expect(stored().theme).toBe('light');
    expect(screen.queryByText('Settings saved.')).toBeNull();
    expect(screen.queryByText(/apply to this tab only/)).toBeNull();
    expect(screen.getByText(/could not confirm whether these settings were saved/i)).toBeTruthy();
  });

  it('replace the RPC, second RPC, relayer and signer pins used here', async () => {
    const opened = shell();
    await act(async () => { await app().getRpc(CHAIN); await app().getSecondaryRpc(CHAIN); });
    expect(opened()).toEqual([OLD, SECOND]);

    otherTabSaves(AFTER);

    expect(app().settings.relayerUrl).toBe('');
    expect(app().settings.pinnedSigners).toEqual([]);
    await act(async () => { await app().getRpc(CHAIN); });
    await expect(app().getSecondaryRpc(CHAIN)).resolves.toBeUndefined();
    expect(opened()).toEqual([OLD, SECOND, NEW]);
  });

  it('drop cached RPC clients, so an address that returns is opened afresh', async () => {
    const opened = shell();
    await act(async () => { await app().getRpc(CHAIN); });
    otherTabSaves(AFTER);
    otherTabSaves(BEFORE);
    await act(async () => { await app().getRpc(CHAIN); });
    expect(opened()).toEqual([OLD, OLD]);
  });

  it('keep unchanged endpoints and pins identical, so an unrelated change invalidates nothing bound to them', () => {
    shell();
    const { settings, getRpc, getSecondaryRpc } = app();
    otherTabSaves({ ...BEFORE, theme: 'light' });
    expect(app().settings.theme).toBe('light');
    expect(app().settings.rpcUrls).toBe(settings.rpcUrls);
    expect(app().settings.pinnedSigners).toBe(settings.pinnedSigners);
    expect(app().getRpc).toBe(getRpc);
    expect(app().getSecondaryRpc).toBe(getSecondaryRpc);

    const same = app().settings;
    otherTabSaves({ ...BEFORE, theme: 'light' });
    expect(app().settings).toBe(same);
  });

  it('are dropped here too when the other tab clears storage', async () => {
    shell();
    window.localStorage.clear();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })); });
    await expect(app().getRpc(CHAIN)).resolves.toBeUndefined();
    expect(app().settings).toEqual(DEFAULT_SETTINGS);
  });

  it('are not overwritten by a save made before this tab heard of them', () => {
    shell();
    const held = app().settings;
    otherTabSaves(AFTER, false);

    let refusal: unknown;
    act(() => {
      try { app().updateSettings({ ...held, theme: 'light' }, () => undefined); } catch (error) { refusal = error; }
    });

    expect(String(refusal)).toMatch(/changed in another tab/);
    expect(stored().rpcUrls).toEqual(AFTER.rpcUrls);
    expect(app().settings.rpcUrls).toEqual(AFTER.rpcUrls);
    // A save made from the adopted values goes through.
    let saved: boolean | undefined;
    act(() => { saved = app().updateSettings({ ...app().settings, theme: 'light' }, () => undefined); });
    expect(saved).toBe(true);
    expect(stored()).toMatchObject({ theme: 'light', rpcUrls: AFTER.rpcUrls, relayerUrl: '' });
  });

  it('show in an open Settings form, which keeps unrelated drafts and cannot save the old values back', () => {
    shell();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const relayer = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>('Relayer URL (optional)');
    const rpc = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>('Base Sepolia RPC URL');
    fireEvent.change(relayer(), { target: { value: 'https://draft.example' } });

    otherTabSaves({ ...BEFORE, rpcUrls: { [String(CHAIN)]: NEW }, pinnedSigners: [] });

    expect(rpc().value).toBe(NEW);
    expect(relayer().value).toBe('https://draft.example');
    expect(screen.getByText(/Settings changed in another tab/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(screen.getByText('Settings saved.')).toBeTruthy();
    expect(screen.queryByText(/Settings changed in another tab/)).toBeNull();
    expect(stored()).toMatchObject({ rpcUrls: { [String(CHAIN)]: NEW }, pinnedSigners: [], relayerUrl: 'https://draft.example' });
  });

  it('are not overwritten by the scan privacy form, which would undo a private path or cover lookups', () => {
    shell();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const save = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Save scan privacy' })); };
    const lanes = { ...DEFAULT_SCAN_LANES, matchCover: true };
    const privacy = { ...DEFAULT_SCAN_PRIVACY, transport: 'tor-browser', requireProxy: true };
    // Another tab turns both on while this form still shows them off.
    window.localStorage.setItem(SCAN_LANES_KEY, JSON.stringify(lanes));
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(privacy));

    save();

    expect(screen.getByText(/Settings changed in another tab/)).toBeTruthy();
    expect(JSON.parse(window.localStorage.getItem(SCAN_LANES_KEY)!)).toEqual(lanes);
    expect(JSON.parse(window.localStorage.getItem(SCAN_PRIVACY_KEY)!)).toEqual(privacy);
    expect(screen.getByLabelText<HTMLSelectElement>('Scan transport').value).toBe('tor-browser');
    // The form now shows what is saved, so saving it again goes through and keeps it.
    save();
    expect(screen.queryByText(/Settings changed in another tab/)).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(SCAN_LANES_KEY)!)).toMatchObject({ matchCover: true });
    expect(JSON.parse(window.localStorage.getItem(SCAN_PRIVACY_KEY)!)).toMatchObject({ requireProxy: true });
  });

  it('refuse the Settings form save that races the notification', () => {
    shell();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    otherTabSaves(AFTER, false);
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(screen.queryByText('Settings saved.')).toBeNull();
    expect(screen.getByText(/Settings changed in another tab/)).toBeTruthy();
    expect(stored().rpcUrls).toEqual(AFTER.rpcUrls);
    expect(screen.getByLabelText<HTMLInputElement>('Base Sepolia RPC URL').value).toBe(NEW);
  });
});

// Salvage PR #836 review M2/L4: this tab's session-only endpoints are never stored, so another tab's save must not drop
// them, but another tab's different endpoint for the same chain wins and the session entry is gone for good.
describe('settings saved by another tab and this tab\'s session-only endpoints (TM4)', () => {
  const SESSION = 'https://session.example/v2/AbCdEf0123456789AbCdEf0123456789';
  it('confirms the stripped record while retaining both tab-only slots and the saved clipboard delay', async () => {
    const opened = shell();
    const next: Settings = { ...BEFORE, rpcUrls: { [CHAIN]: SESSION }, invoiceLinkClipboardDelaySec: 30 };
    try {
      act(() => {
        const saved = app().updateSettings(next, () => {
          setRpcSessionOnly('primary', String(CHAIN), SESSION);
          setRpcSessionOnly('secondary', String(CHAIN), SECOND);
        });
        expect(saved).toBe(true);
      });
      expect(stored()).toEqual({ ...next, rpcUrls: {}, rpcUrlsSecondary: {} });
      expect(app().settings).toEqual(next);
      expect(app().savedClipboardDelaySec).toBe(30);
      expect(app().unsavedRpcBaseline).toBeUndefined();
      await expect(app().getRpc(CHAIN)).resolves.toBeDefined();
      await expect(app().getSecondaryRpc(CHAIN)).resolves.toBeDefined();
      expect(opened()).toEqual([SESSION, SECOND]);
    } finally { clearRpcSessionOnly(); }
  });

  it('keeps the session-only endpoint in use, then yields to a different endpoint saved elsewhere', async () => {
    const opened = shell();
    act(() => {
      setRpcSessionOnly('primary', String(CHAIN), SESSION);
      app().updateSettings({ ...BEFORE, rpcUrls: { [String(CHAIN)]: SESSION } }, () => undefined);
    });
    expect(stored().rpcUrls).toEqual({});
    otherTabSaves({ ...stored(), relayerUrl: '' });
    expect(app().settings.rpcUrls).toEqual({ [String(CHAIN)]: SESSION });
    await act(async () => { await app().getRpc(CHAIN); });
    expect(opened()).toEqual([SESSION]);
    otherTabSaves({ ...stored(), rpcUrls: { [String(CHAIN)]: NEW } });
    expect(app().settings.rpcUrls).toEqual({ [String(CHAIN)]: NEW });
    expect(isRpcSessionOnly('primary', String(CHAIN), SESSION)).toBe(false);
    // The other tab removes its endpoint later: the session-only one does not come back.
    otherTabSaves({ ...stored(), rpcUrls: {} });
    expect(app().settings.rpcUrls).toEqual({});
    clearRpcSessionOnly();
  });
});
