// @vitest-environment jsdom
// Owner stop-work containment (AGENTS.md 2026-11-25): neither the lean nor the full application shell exposes a route,
// navigation entry or control of a stopped product unless its activation flag is set, and the lean shell never does.
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { AppLean } from './AppLean';
import { CORE_ORDER } from './AppShell';
import { VIEW_LABELS } from './state';
import { MemoryKeyVaultStore, setKeyVaultStoreForTests } from './lib/keyVault';
import { clearSession } from './lib/session';
import { renderWith, setHash } from './test/render';
// The same product table the lean build guard and the emitted-artifact verifier use.
import { STOPPED_ACTIVATION_FLAGS } from '../scripts/stoppedProducts.mjs';

/** Route and view ids a stopped product would use (F01, F02, F04, F08, F09, F11, F12, F13, F14, P07). */
const STOPPED_VIEW = /tip|store|catalog|dashboard|analytic|ghostid|identity|pos|terminal|team|bridge|offramp|fiat|sync|routing|multichain|crosschain/i;
const STOPPED_LABEL = /GhostTips|Tip jar|GhostStore|Storefront|dashboard|GhostID|GhostPOS|Point of sale|GhostTeams|GhostBridge|off-?ramp|Fiat conversion|device sync|multi-chain routing/i;
const OFFLINE_REVIEW = 'Review a merchant profile offline';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  setHash('');
  setKeyVaultStoreForTests(new MemoryKeyVaultStore());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setKeyVaultStoreForTests(undefined);
});

function navLabels(): string[] {
  return within(screen.getByRole('navigation', { name: 'Main' })).getAllByRole('button').map((b) => b.textContent ?? '');
}

describe('stopped-product routes', () => {
  it('declares no stopped-product view id anywhere in the shared view table', () => {
    for (const id of Object.keys(VIEW_LABELS)) expect(id, id).not.toMatch(STOPPED_VIEW);
    for (const id of CORE_ORDER) expect(id, id).not.toMatch(STOPPED_VIEW);
  });

  it('lean exposes only core routes and no stopped-product control, even with every activation flag set', () => {
    for (const { flag } of STOPPED_ACTIVATION_FLAGS) vi.stubEnv(flag, '1');
    renderWith(<AppLean />);
    const labels = navLabels();
    expect(labels).toHaveLength(CORE_ORDER.length);
    for (const label of labels) expect(label).not.toMatch(STOPPED_LABEL);
    expect(screen.queryByText(OFFLINE_REVIEW)).toBeNull();
    expect(document.body.textContent ?? '').not.toMatch(STOPPED_LABEL);
  });

  it('lean redirects a stopped-product hash or view request to Home instead of a hidden route', () => {
    // One or more per stopped product: F01, F02, F04, F08, F09, F11, F12, F13, F14, P07.
    for (const hash of ['#/tips', '#/store', '#/dashboard', '#/ghostid', '#view=pos', '#/teams', '#/bridge', '#/offramp',
      '#/fiat', '#/routing', '#/sync', '#view=device-sync']) {
      setHash(hash);
      const { unmount } = renderWith(<AppLean />);
      expect(screen.getByRole('heading', { name: /^What do you want to do\?$/ })).toBeTruthy();
      expect(screen.queryByText(OFFLINE_REVIEW)).toBeNull();
      unmount();
    }
  });

  it('full profile without flags shows no stopped-product navigation or GhostID offline reviewer', () => {
    renderWith(<App />);
    for (const label of navLabels()) expect(label).not.toMatch(STOPPED_LABEL);
    expect(screen.queryByText(OFFLINE_REVIEW)).toBeNull();
  });

  it('full profile shows the GhostID offline reviewer only behind its activation flag (positive control)', () => {
    vi.stubEnv('VITE_GHOSTID_OFFLINE_REVIEW', '1');
    renderWith(<App />);
    expect(screen.getByText(OFFLINE_REVIEW)).toBeTruthy();
    for (const label of navLabels()) expect(label).not.toMatch(STOPPED_LABEL);
  });
});

describe('experimental RAILGUN route', () => {
  const RAILGUN = 'RAILGUN (experimental)';

  it('is in neither profile by default, and a hash or view request leads to Home', () => {
    for (const shell of [<App key="full" />, <AppLean key="lean" />]) {
      for (const hash of ['', '#/railgun', '#view=railgun']) {
        setHash(hash);
        const { unmount } = renderWith(shell);
        expect(navLabels()).not.toContain(RAILGUN);
        expect(screen.getByRole('heading', { name: /^What do you want to do\?$/ })).toBeTruthy();
        expect(document.body.textContent).not.toMatch(/RAILGUN/);
        unmount();
      }
    }
  });

  it('needs exactly the value 1', () => {
    for (const value of ['', '0', 'true', '1 ']) {
      vi.stubEnv('VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN', value);
      const { unmount } = renderWith(<App />);
      expect(navLabels(), value).not.toContain(RAILGUN);
      unmount();
    }
  });

  it('is never in the lean profile', () => {
    vi.stubEnv('VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN', '1');
    renderWith(<AppLean />);
    expect(navLabels()).not.toContain(RAILGUN);
  });

  it('the full profile shows it before Settings with the flag, and loads the view with the real flow only when it is opened', async () => {
    vi.stubEnv('VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN', '1');
    vi.stubGlobal('Worker', class {});
    renderWith(<App />);
    const labels = navLabels();
    expect(labels.indexOf(RAILGUN)).toBe(labels.indexOf('Settings') - 1);
    expect(screen.queryByText('Loading…')).toBeNull();
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: RAILGUN }));
    // The real flow runs behind the panels. jsdom has no workers, so the start checks would end one step earlier. This build has no
    // runtime pin, so they end here, without a request and without a frame. The first import of the view takes a while.
    expect(await screen.findByText(/^The RAILGUN runtime was not found\./, undefined, { timeout: 20_000 })).toBeTruthy();
    expect(document.querySelector('iframe')).toBeNull();
    // The name of the view is not a claim about safety.
    expect(RAILGUN).toMatch(/experimental/);
  });
});
