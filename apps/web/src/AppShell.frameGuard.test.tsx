// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLean } from './AppLean';
import { AppShell, CORE_ORDER } from './AppShell';
import * as frameGuard from './lib/frameGuard';
import { MemoryKeyVaultStore, setKeyVaultStoreForTests } from './lib/keyVault';
import { clearSession } from './lib/session';
import { renderWith, setHash } from './test/render';

// The full App (and with it the BTC packages) is not needed for the lean shell under test.
vi.mock('./App', () => ({ App: () => null }));

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  setHash('');
  setKeyVaultStoreForTests(new MemoryKeyVaultStore());
});
afterEach(() => { vi.restoreAllMocks(); setKeyVaultStoreForTests(undefined); });

const REFUSAL = /Open GhostPay in its own tab/;

// SEC-18: a framed instance (simulated: window.top !== window.self) refuses seller/key/sweep views.
describe('AppShell frame guard (SEC-18)', () => {
  it('refuses seller, create, scan, sweep, registry and settings views when framed, with a new-tab link', async () => {
    vi.spyOn(frameGuard, 'isFramed').mockReturnValue(true);
    const user = userEvent.setup();
    renderWith(<AppLean />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    for (const label of ['Pay', 'Seller keys', 'Create invoice', 'Scan and receive', 'Sweep', 'Public registry', 'Settings']) {
      await user.click(within(nav).getByRole('button', { name: label }));
      const main = screen.getByRole('main');
      expect(within(main).getByText(REFUSAL), label).toBeTruthy();
      // No key material controls render behind the refusal.
      expect(within(main).queryByRole('button', { name: /Generate|Import|Sweep|Scan|Save/i }), label).toBeNull();
      const link = within(main).getByRole('link', { name: /Open in a new tab/ });
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')?.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
      expect(link.getAttribute('href')).toBe('./');
    }
  });

  it('keeps home and about usable when framed', async () => {
    vi.spyOn(frameGuard, 'isFramed').mockReturnValue(true);
    const user = userEvent.setup();
    renderWith(<AppLean />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    for (const label of ['Home', 'About and privacy']) {
      await user.click(within(nav).getByRole('button', { name: label }));
      expect(within(screen.getByRole('main')).queryByText(REFUSAL), label).toBeNull();
    }
  });

  it('renders every view normally in a top-level context', async () => {
    const user = userEvent.setup();
    renderWith(<AppLean />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    await user.click(within(nav).getByRole('button', { name: 'Seller keys' }));
    expect(within(screen.getByRole('main')).queryByText(REFUSAL)).toBeNull();
  });

  // Review follow-up: the full profile's main prelude (merchant profile and signer-pin controls) is refused too.
  it('does not render the main prelude while framed outside embed mode', () => {
    vi.spyOn(frameGuard, 'isFramed').mockReturnValue(true);
    renderWith(<AppShell profile="full" order={CORE_ORDER} mainPrelude={<button type="button">Forget signer pin</button>} />);
    expect(screen.queryByRole('button', { name: 'Forget signer pin' })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('renders the main prelude in a top-level context', () => {
    renderWith(<AppShell profile="full" order={CORE_ORDER} mainPrelude={<button type="button">Forget signer pin</button>} />);
    expect(screen.getByRole('button', { name: 'Forget signer pin' })).toBeTruthy();
  });
});
