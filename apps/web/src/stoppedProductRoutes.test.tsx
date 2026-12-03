// @vitest-environment jsdom
// Owner stop-work containment (AGENTS.md 2026-11-25): neither the lean nor the full application shell exposes a route,
// navigation entry or control of a stopped product unless its activation flag is set, and the lean shell never does.
import { screen, within } from '@testing-library/react';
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
