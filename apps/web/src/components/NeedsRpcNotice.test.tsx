// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession, generateSession } from '../lib/session';
import { DEFAULT_SETTINGS } from '../lib/settings';
import { ServicesContext, type Services } from '../lib/services';
import { AppContext, resetSweepAttemptsForTests, type AppState } from '../state';
import { backedManifest } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { makeParsed } from '../test/invoiceFixtures';
import { makeServices, renderApp, setHash } from '../test/render';
import type { ScanMatch } from '../lib/scanClient';
import { Sweep } from '../views/Sweep';
import { isNeedsRpcMessage, NeedsRpcNotice } from './NeedsRpcNotice';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  resetSweepAttemptsForTests();
});
afterEach(() => { cleanup(); });

const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const SETTINGS_BUTTON = { name: /open settings/i } as const;

const mainNav = (name: string): HTMLElement => within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name });

describe('isNeedsRpcMessage', () => {
  it('recognises exactly the messages that ask the user to configure an RPC', () => {
    expect(isNeedsRpcMessage({ key: 'rpcSetup.manifest.needsRpc' })).toBe(true);
    expect(isNeedsRpcMessage({ key: 'scan.error.noRpc' })).toBe(true);
    expect(isNeedsRpcMessage({ key: 'sweep.balanceRead.noRpc' })).toBe(true);
    expect(isNeedsRpcMessage({ key: 'registry.noRpc' })).toBe(true);
    expect(isNeedsRpcMessage({ error: { key: 'rpcSetup.manifest.needsRpc' } })).toBe(true);
  });

  it('does not offer the action for other refusals, plain strings or hostile lookalikes', () => {
    expect(isNeedsRpcMessage(undefined)).toBe(false);
    expect(isNeedsRpcMessage({ key: 'rpcSetup.manifest.chainMismatch' })).toBe(false);
    expect(isNeedsRpcMessage({ key: 'scan.error.manifestMismatch' })).toBe(false);
    expect(isNeedsRpcMessage('An RPC for this chain is needed to verify the contracts. Configure one in Settings.')).toBe(false);
    expect(isNeedsRpcMessage({ key: 'constructor' })).toBe(false);
    expect(isNeedsRpcMessage({ key: '__proto__' })).toBe(false);
    expect(isNeedsRpcMessage({ error: 'scan.error.noRpc' })).toBe(false);
  });
});

describe('NeedsRpcNotice', () => {
  function appWith(setView: AppState['setView']): AppState {
    return {
      view: 'pay', setView, settings: DEFAULT_SETTINGS, updateSettings: () => true, session: undefined, fragment: 'keep-me',
      setFragment: vi.fn(), matches: [], setMatches: () => undefined, sweepTarget: undefined, selectForSweep: () => undefined,
      getRpc: () => Promise.resolve(undefined), getSecondaryRpc: () => Promise.resolve(undefined), announce: () => undefined,
    };
  }

  it('shows its message with one named Open Settings button that only opens Settings', () => {
    const setView = vi.fn();
    const app = appWith(setView);
    render(<AppContext.Provider value={app}><NeedsRpcNotice kind="error">Configure an RPC first.</NeedsRpcNotice></AppContext.Provider>);
    const notice = screen.getByRole('alert');
    expect(notice.textContent).toContain('Configure an RPC first.');
    const button = within(notice).getByRole<HTMLButtonElement>('button', SETTINGS_BUTTON);
    expect(button.type).toBe('button');
    fireEvent.click(button);
    expect(setView).toHaveBeenCalledTimes(1);
    expect(setView).toHaveBeenCalledWith('settings');
    // Leaving for Settings must not drop the pending invoice link or touch any other app state.
    expect(app.setFragment).not.toHaveBeenCalled();
  });

  it('uses a warning notice by default and keeps extra children before the action', () => {
    render(<AppContext.Provider value={appWith(vi.fn())}><NeedsRpcNotice>Body <b>extra</b></NeedsRpcNotice></AppContext.Provider>);
    const notice = screen.getByRole('note');
    expect(notice.className).toContain('notice-warn');
    expect(notice.textContent).toMatch(/Body extra\s*Open Settings$/);
  });

  it('gives its button a 44 px touch target', () => {
    render(<AppContext.Provider value={appWith(vi.fn())}><NeedsRpcNotice>Body</NeedsRpcNotice></AppContext.Provider>);
    const button = screen.getByRole('button', SETTINGS_BUTTON);
    expect(button.classList.contains('btn')).toBe(true);
    const css = readFileSync(join(import.meta.dirname, '../styles/app.css'), 'utf8');
    expect(/\n\.btn \{[^}]*min-height: 44px;/.test(css)).toBe(true);
  });
});

describe('Pay review without an RPC', () => {
  it('offers Open Settings, moves focus to main, and keeps the invoice so the user can come back', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    setHash(fragment);
    renderApp(makeServices({ loadManifest: loaded }));
    const user = userEvent.setup();
    expect(await screen.findByText(/RPC for this chain is needed to verify/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);

    await user.click(screen.getByRole('button', SETTINGS_BUTTON));

    expect(await screen.findByRole('heading', { level: 2, name: 'Settings' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Review payment' })).toBeNull();
    expect(document.activeElement).toBe(document.getElementById('main'));

    await user.click(mainNav('Pay'));
    expect(await screen.findByRole('heading', { level: 2, name: 'Review payment' })).toBeTruthy();
    expect(await screen.findByText(/RPC for this chain is needed to verify/)).toBeTruthy();
    expect(screen.getByRole('button', SETTINGS_BUTTON)).toBeTruthy();
  });

  it('shows no Settings action for a refusal that more Settings cannot fix', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    setHash(fragment);
    renderApp(makeServices({ loadManifest: () => Promise.resolve({ status: 'invalid', reason: { key: 'rpcSetup.manifest.failedValidation' } }) }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Review payment' })).toBeTruthy();
    expect(screen.queryByRole('button', SETTINGS_BUTTON)).toBeNull();
  });
});

describe('Scan without an RPC', () => {
  it('offers Open Settings on the configure-an-RPC message', async () => {
    generateSession();
    renderApp(makeServices({ loadManifest: loaded }));
    const user = userEvent.setup();
    await user.click(mainNav('Scan and receive'));
    await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Configure an RPC/);

    await user.click(within(alert).getByRole('button', SETTINGS_BUTTON));
    expect(await screen.findByRole('heading', { level: 2, name: 'Settings' })).toBeTruthy();
    expect(document.activeElement).toBe(document.getElementById('main'));
  });
});

describe('Registry without an RPC', () => {
  it('offers Open Settings on the configure-an-RPC message', async () => {
    renderApp(makeServices());
    const user = userEvent.setup();
    await user.click(mainNav('Public registry'));
    await user.type(screen.getByLabelText(/Wallet address/), `0x${'11'.repeat(20)}`);
    await user.click(screen.getByRole('button', { name: 'Look up' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Set an RPC endpoint/);

    await user.click(within(alert).getByRole('button', SETTINGS_BUTTON));
    expect(await screen.findByRole('heading', { level: 2, name: 'Settings' })).toBeTruthy();
  });
});

describe('Sweep without an RPC', () => {
  const CHAIN = 84532;
  const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  interface MountOptions { readonly setView: AppState['setView']; readonly getRpc?: AppState['getRpc']; readonly erc20?: boolean }
  function mountSweep(options: MountOptions) {
    const match = {
      chainId: CHAIN, stealthAddress: '0x1111111111111111111111111111111111111111', viaRouter: false, tagMatches: true, receipt: 'claimed',
      metadata: options.erc20 === true ? { kind: 'erc20', token: USDC } : { kind: 'native' }, announcement: {},
    } as unknown as ScanMatch;
    const app: AppState = {
      view: 'sweep', setView: options.setView, settings: { ...DEFAULT_SETTINGS, rpcUrls: {}, ...(options.erc20 === true ? { relayerUrl: 'https://relayer.test' } : {}) },
      updateSettings: () => true, session: generateSession(),
      fragment: undefined, setFragment: () => undefined, matches: [match], setMatches: () => undefined,
      sweepTarget: { match, chainId: CHAIN }, selectForSweep: () => undefined,
      getRpc: options.getRpc ?? (() => Promise.resolve(undefined)), getSecondaryRpc: () => Promise.resolve(undefined), announce: () => undefined,
    };
    return render(
      <ServicesContext.Provider value={makeServices({ loadManifest: loaded })}><AppContext.Provider value={app}><Sweep /></AppContext.Provider></ServicesContext.Provider>,
    );
  }

  it('offers Open Settings on the balance-read message', async () => {
    const setView = vi.fn();
    mountSweep({ setView });
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    const notice = (await screen.findByText(/No RPC is configured for this chain in Settings/)).closest('.notice');
    expect(notice).not.toBeNull();
    fireEvent.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
    expect(setView).toHaveBeenCalledWith('settings');
  });

  it('offers a single Open Settings action while the balance message is shown', async () => {
    mountSweep({ setView: vi.fn() });
    expect(screen.queryByRole('button', SETTINGS_BUTTON)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await waitFor(() => { expect(screen.getAllByRole('button', SETTINGS_BUTTON)).toHaveLength(1); });
  });

  it('offers Open Settings when the RPC is gone by the time the contracts are checked for a quote', async () => {
    const chain = mockRpc(CHAIN, (method) => {
      if (method === 'eth_call') return `0x${(5_000_000n).toString(16).padStart(64, '0')}`;
      throw new Error(`unexpected ${method}`);
    });
    let available = true;
    const setView = vi.fn();
    mountSweep({ setView, erc20: true, getRpc: () => Promise.resolve(available ? chain : undefined) });
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Get relayer quote' }).disabled).toBe(false); });
    available = false;
    fireEvent.click(screen.getByRole('button', { name: 'Get relayer quote' }));
    const notice = (await screen.findByText(/RPC for this chain is needed to verify the contracts/)).closest('.notice');
    expect(notice).not.toBeNull();
    fireEvent.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
    expect(setView).toHaveBeenCalledWith('settings');
  });
});
