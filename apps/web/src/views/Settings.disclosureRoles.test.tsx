// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLean } from '../AppLean';
import { SCAN_PRIVACY_KEY, type ScanPrivacySettings } from '../lib/scanPrivacy';
import { clearRpcSessionOnly, SETTINGS_KEY, setRpcSessionOnly } from '../lib/settings';
import { makeServices, renderWith } from '../test/render';

const blocked = 'rejected-websocket-second-rpc';
const indexed = { source: 'indexer' as const, indexerUrls: { 84532: 'https://indexer.example/' } };

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  clearRpcSessionOnly();
});
afterEach(clearRpcSessionOnly);

function disclosure(secondaries: Record<string, string>, privacy: Partial<ScanPrivacySettings> = {}) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrlsSecondary: secondaries }));
  localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(privacy));
  const services = makeServices();
  const create = vi.spyOn(services, 'createRpc');
  renderWith(<AppLean />, services);
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  const panel = within(screen.getByRole('group', { name: 'Scan privacy' }));
  expect(panel.getByText('Scan RPC:')).toBeTruthy();
  expect(create).not.toHaveBeenCalled();
  return panel;
}

describe('Settings preview of scan providers across chains', () => {
  it.each([
    { 10: 'wss://user:fixture@inactive.example' },
    { 10: 'https://inactive.example/' },
    { 84532: 'wss://previous.example/ws' },
    { 84532: 'https://blocked.i2p/' },
    { 84532: blocked },
  ])('does not present an inactive or blocked secondary as a recipient (%o)', (secondaries) => {
    expect(disclosure(secondaries).queryByText('Second RPC:')).toBeNull();
  });

  it('warns about repeated ranges only when the scan can use an indexer', () => {
    const panel = disclosure({}, indexed);
    const label = panel.getByText('Indexer operator:');
    expect(label.parentElement?.textContent).toMatch(/resume.*repeated requests.*saved payments/i);
  });

  it('omits an indexer when a retained blocker prevents reaching its only configured route', () => {
    const panel = disclosure({ 84532: blocked }, indexed);
    expect(panel.queryByText('Indexer operator:')).toBeNull();
    expect(panel.queryByText(/repeated requests/i)).toBeNull();
    expect(panel.queryByText('Second RPC:')).toBeNull();
  });

  it('keeps the warnings when another chain can use the providers, including a tab-only secondary', () => {
    setRpcSessionOnly('secondary', '11155111', 'https://second.example/');
    const panel = disclosure({ 84532: blocked }, { ...indexed, indexerUrls: { ...indexed.indexerUrls, 11155111: 'https://another.example/' } });
    expect(panel.getByText('Second RPC:')).toBeTruthy();
    expect(panel.getByText('Indexer operator:')).toBeTruthy();
  });

  it('retains the indexer warning while configuring the first URL', () => {
    const panel = disclosure({ 84532: blocked }, { source: 'indexer' });
    expect(panel.getByText('Indexer operator:')).toBeTruthy();
  });

  it('keeps a required local proxy and indexer visible when the secondary is bypassed', () => {
    const panel = disclosure({ 84532: blocked }, {
      ...indexed, transport: 'local-proxy', requireProxy: true, endpoints: { 84532: 'http://127.0.0.1:8545' },
      indexerUrls: { 84532: 'http://127.0.0.1:8555/' },
    });
    expect(panel.getByText('Your local proxy:')).toBeTruthy();
    expect(panel.getByText('Indexer operator:')).toBeTruthy();
    expect(panel.queryByText('Second RPC:')).toBeNull();
  });
});
