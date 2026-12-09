// @vitest-environment jsdom
/**
 * Private-path bypass reproductions (PRIVATE_PATH_ENFORCEMENT_20261203.md, findings PP-1 to PP-3).
 *
 * Each case saves "Require the private path" with a local proxy (or unreadable scan-privacy settings, which the app
 * must treat the same way: `privatePathForbidsDirect`) and asserts that no request reaches the Settings RPC or a
 * third-party server directly. The cases FAIL on the current source; that failure is the reproduction. They are not
 * part of `npm test` (see vitest.repro.config.ts).
 */
import type { ReactNode } from 'react';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession } from '../../lib/session';
import { SETTINGS_KEY } from '../../lib/settings';
import { SCAN_PRIVACY_KEY } from '../../lib/scanPrivacy';
import type { Services } from '../../lib/services';
import { makeParsed } from '../invoiceFixtures';
import { backedManifest, withManifestChain } from '../manifestChain';
import { mockRpc } from '../mockRpc';
import { makeServices, renderApp, renderWith, setHash } from '../render';
import { AppShell } from '../../AppShell';
import { useApp } from '../../state';

const SETTINGS_RPC = 'https://rpc.test';
const PROXY = 'http://127.0.0.1:8545';
const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

function requirePrivatePath(): void {
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': SETTINGS_RPC } }));
  window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({
    transport: 'local-proxy', requireProxy: true, endpoints: { '84532': PROXY }, windowBlocks: 1000, jitterMinMs: 0,
    jitterMaxMs: 0, source: 'rpc', indexerUrls: {}, openLaneBudget: 20_000,
  }));
}

/** Records every Settings-RPC client the app creates and every request sent through one. */
function recordingRpc(): { readonly services: Pick<Services, 'createRpc'>; readonly direct: string[] } {
  const direct: string[] = [];
  const createRpc = vi.fn<Services['createRpc']>((_chain, url) => {
    direct.push(`create ${url}`);
    const inner = withManifestChain(mockRpc(84532, () => '0x'));
    return Promise.resolve({ ...inner, request: (method: string, params: readonly unknown[]) => { direct.push(`${url} ${method}`); return inner.request(method, params); } });
  });
  return { services: { createRpc }, direct };
}

describe('PP-1: opening an invoice reads the Settings RPC directly although the private path is required', () => {
  it('local proxy required: the automatic payment review must not contact the Settings RPC', async () => {
    requirePrivatePath();
    const { fragment } = await makeParsed();
    const { services, direct } = recordingRpc();
    setHash(fragment);
    renderApp(makeServices({ loadManifest: loaded, ...services }));
    // Let the review run: the invoice summary renders whether or not the chain check succeeds.
    await screen.findByText('Seller receives (net)', {}, { timeout: 30_000 });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    expect(direct, 'automatic direct Settings-RPC traffic under a required private path').toEqual([]);
  });

  it('unreadable scan-privacy settings: treated as a required private path, so no automatic direct read', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': SETTINGS_RPC } }));
    window.localStorage.setItem(SCAN_PRIVACY_KEY, '{"transport":"local-proxy","requireProxy":tru');
    const { fragment } = await makeParsed();
    const { services, direct } = recordingRpc();
    setHash(fragment);
    renderApp(makeServices({ loadManifest: loaded, ...services }));
    await screen.findByText('Seller receives (net)', {}, { timeout: 30_000 });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    expect(direct).toEqual([]);
  });
});

describe('PP-2: the shared EVM client factory ignores a required private path', () => {
  // Pay (wallet attempt status), Sweep, Registry and Policy all obtain their EVM client from AppState.getRpc. Rendering a
  // probe view inside the real AppShell shows the root cause without each view's own consent gates: the factory hands
  // out a direct Settings-RPC client, and nothing refuses it or routes it through the configured private path.
  it('AppState.getRpc returns a client that sends directly to the Settings RPC under a required local proxy', async () => {
    requirePrivatePath();
    const { services, direct } = recordingRpc();
    function Probe(): ReactNode {
      const app = useApp();
      return <button type="button" onClick={() => { void app.getRpc(84532).then((rpc) => rpc?.request('eth_chainId', [])).catch(() => undefined); }}>probe getRpc</button>;
    }
    renderWith(<AppShell profile="full" order={['home', 'btc', 'settings']} extraViews={{ btc: <Probe /> }} />, makeServices({ loadManifest: loaded, ...services }));
    const user = userEvent.setup();
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Bitcoin (test)' }));
    await user.click(screen.getByRole('button', { name: 'probe getRpc' }));
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    // Required: refused (or routed through the private path). Today: created and used directly.
    expect(direct).toEqual([]);
  });
});
