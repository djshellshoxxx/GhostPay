// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/" }
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SCAN_PRIVACY_KEY, loadScanPrivacy } from '../lib/scanPrivacy';
import { SETTINGS_KEY, isOnionPageOrigin } from '../lib/settings';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp } from '../test/render';

const V3_ONION = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const V2_ONION = 'propub3r6espa33w.onion';
const BAD_CHECKSUM_ONION = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('data-theme');
});

async function open(services = makeServices()): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Settings' }));
  return user;
}

const storedSettings = (): Record<string, unknown> => JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? '{}') as Record<string, unknown>;
const storedScanPrivacy = (): Record<string, unknown> => JSON.parse(window.localStorage.getItem(SCAN_PRIVACY_KEY) ?? '{}') as Record<string, unknown>;

describe('Settings UI on a canonical Tor v3 .onion origin (M10)', () => {
  it('recognizes the canonical v3 .onion page origin, validates/saves/tests v3 .onion RPC and relayer URLs without clearnet fetches', async () => {
    expect(window.location.origin).toBe(`http://${V3_ONION}`);
    expect(isOnionPageOrigin()).toBe(true);

    const fetchSpy = vi.fn(() => Promise.reject(new Error('unexpected fetch during settings save/test')));
    const createRpcSpy = vi.fn(() => Promise.resolve(mockRpc(84532, () => '0x')));
    const user = await open(makeServices({ fetchFn: fetchSpy, createRpc: createRpcSpy }));

    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), `http://${V3_ONION}:8545/rpc`);
    await user.type(screen.getByLabelText('Base Sepolia second RPC URL (optional)'), `http://${V3_ONION}:8546/rpc`);
    await user.type(screen.getByLabelText('Relayer URL (optional)'), `http://${V3_ONION}/relay/`);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(storedSettings()).toMatchObject({
      rpcUrls: { '84532': `http://${V3_ONION}:8545/rpc` },
      rpcUrlsSecondary: { '84532': `http://${V3_ONION}:8546/rpc` },
      relayerUrl: `http://${V3_ONION}/relay`,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Test Base Sepolia' }));
    expect(await screen.findByText(/Connected\. The endpoint reports the expected chain id/)).toBeTruthy();
    expect(createRpcSpy).toHaveBeenCalledTimes(1);
    expect(createRpcSpy).toHaveBeenCalledWith(expect.objectContaining({ chainId: 84532 }), `http://${V3_ONION}:8545/rpc`);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['Base Sepolia RPC URL', 'http://rpc.example/v1', /RPC URL rejected/],
    ['Base Sepolia RPC URL', `http://${V2_ONION}/rpc`, /RPC URL rejected/],
    ['Base Sepolia RPC URL', `https://${V2_ONION}/rpc`, /RPC URL rejected/],
    ['Base Sepolia RPC URL', `http://${BAD_CHECKSUM_ONION}/rpc`, /RPC URL rejected/],
    ['Base Sepolia RPC URL', `https://${BAD_CHECKSUM_ONION}/rpc`, /RPC URL rejected/],
    ['Base Sepolia RPC URL', `http://${V3_ONION}./rpc`, /RPC URL rejected/],
    ['Base Sepolia RPC URL', `http://user:pass@${V3_ONION}/rpc`, /RPC URL rejected/],
    ['Relayer URL (optional)', 'http://relay.example', /must be https/],
    ['Relayer URL (optional)', `http://${V2_ONION}`, /must be https/],
    ['Relayer URL (optional)', `https://${BAD_CHECKSUM_ONION}`, /must be https/],
    ['Relayer URL (optional)', `http://${V3_ONION}./relay`, /must be https/],
  ])('still rejects invalid %s (%s) on a v3 .onion origin with zero network calls', async (label, value, re) => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error('unexpected fetch')));
    const createRpcSpy = vi.fn(() => Promise.reject(new Error('unexpected createRpc')));
    const user = await open(makeServices({ fetchFn: fetchSpy, createRpc: createRpcSpy }));

    await user.type(screen.getByLabelText(label), value);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(re);
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();

    if (label === 'Base Sepolia RPC URL') {
      await user.click(screen.getByRole('button', { name: 'Test Base Sepolia' }));
      await waitFor(() => { expect(screen.getAllByText(/RPC URL rejected/).length).toBeGreaterThanOrEqual(2); });
    }
    expect(createRpcSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('saves Tor Browser scan privacy with canonical v3 .onion scan endpoint and indexer URL, and rejects malformed .onion indexers', async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error('unexpected fetch')));
    const user = await open(makeServices({ fetchFn: fetchSpy }));
    const section = screen.getByRole('group', { name: 'Scan privacy' });

    await user.selectOptions(within(section).getByLabelText('Scan transport'), 'tor-browser');
    await user.type(within(section).getByLabelText('Base Sepolia scan endpoint'), `http://${V3_ONION}/scan-rpc`);
    await user.selectOptions(within(section).getByLabelText('Announcement source'), 'indexer');
    await user.type(within(section).getByLabelText('Base Sepolia indexer URL'), `http://${V3_ONION}/idx/`);
    await user.click(within(section).getByRole('button', { name: 'Save scan privacy' }));

    expect(await within(section).findByText(/Scan privacy settings saved/)).toBeTruthy();
    expect(storedScanPrivacy()).toMatchObject({
      transport: 'tor-browser',
      source: 'indexer',
      endpoints: { '84532': `http://${V3_ONION}/scan-rpc` },
      indexerUrls: { '84532': `http://${V3_ONION}/idx` },
    });
    // Reloading on the same onion origin keeps the saved settings intact (not unreadable).
    const reloaded = loadScanPrivacy(window.localStorage);
    expect(reloaded.unreadable).toBeUndefined();
    expect(reloaded.indexerUrls['84532']).toBe(`http://${V3_ONION}/idx`);
    // Truthful non-anonymity wording is preserved.
    expect(section.textContent).not.toMatch(/anonym|unlinkab|untraceab/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Malformed .onion and clearnet plain-HTTP indexer URLs must be rejected without overwriting storage.
    for (const badIndexer of [`http://${V2_ONION}/idx`, `http://${BAD_CHECKSUM_ONION}/idx`, 'http://indexer.example/idx']) {
      await user.clear(within(section).getByLabelText('Base Sepolia indexer URL'));
      await user.type(within(section).getByLabelText('Base Sepolia indexer URL'), badIndexer);
      await user.click(within(section).getByRole('button', { name: 'Save scan privacy' }));
      expect(await within(section).findByRole('alert')).toBeTruthy();
      expect(storedScanPrivacy()).toMatchObject({ indexerUrls: { '84532': `http://${V3_ONION}/idx` } });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
