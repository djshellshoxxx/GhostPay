// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { captureSessionGuard, clearSession, exportKeystore, generateSession, getSessionPublic, hasSession, importKeystore, importSession, isSessionSuspended, markKeystoreDownloaded, revealViewingKey, withSessionSecrets } from './lib/session';
import { MemoryKeyVaultStore, saveEncryptedVault, setKeyVaultStoreForTests, unlockEncryptedVault } from './lib/keyVault';
import { SETTINGS_KEY } from './lib/settings';
import { subscribeAppLock } from './lib/appLock';
import * as disclosure from './components/Disclosure';
import { makeServices, renderApp, setHash } from './test/render';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  setHash('');
  document.documentElement.removeAttribute('data-theme');
});

describe('App shell', () => {
  it('renders navigation with the current page marked, and every view heading', async () => {
    const user = userEvent.setup();
    renderApp();
    expect(screen.getByRole('heading', { level: 1, name: 'GhostPay' })).toBeTruthy();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('button', { name: 'Home' }).getAttribute('aria-current')).toBe('page');
    const views: [string, RegExp][] = [
      ['Seller keys', /^Seller keys$/],
      ['Create invoice', /^Create invoice$/],
      ['Pay', /^Pay an invoice$/],
      ['Scan and receive', /^Scan and receive$/],
      ['Sweep', /^Sweep$/],
      ['Settings', /^Settings$/],
      ['About and privacy', /^About and privacy$/],
      ['Home', /^What do you want to do\?$/],
    ];
    for (const [label, heading] of views) {
      await user.click(within(nav).getByRole('button', { name: label }));
      expect(within(nav).getByRole('button', { name: label }).getAttribute('aria-current')).toBe('page');
      expect(screen.getByRole('heading', { level: 2, name: heading })).toBeTruthy();
    }
  });

  it('keeps the skip link first and merchant controls inside the main landmark', async () => {
    const user = userEvent.setup();
    renderApp();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Skip to content' }));
    await user.keyboard('{Enter}');
    const main = screen.getByRole('main');
    expect(document.activeElement).toBe(main);
    expect(within(main).getByText('Merchant profile')).toBeTruthy();
  });

  it('moves focus to the main region on navigation and has a skip link', async () => {
    const user = userEvent.setup();
    renderApp();
    expect(screen.getByRole('link', { name: 'Skip to content' }).getAttribute('href')).toBe('#main');
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(document.activeElement?.id).toBe('main');
  });

  it('home buttons navigate', async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(within(screen.getByRole('main')).getByRole('button', { name: 'Set up payment keys' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Seller keys' })).toBeTruthy();
  });

  it('applies the saved theme to the document', () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'dark' }));
    renderApp(makeServices());
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('locks local tags after the idle timeout', async () => {
    const services = makeServices();
    await services.vault.unlock(new Uint8Array(32).fill(3));
    expect(services.vault.unlocked).toBe(true);
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lockTimeoutMin: 1 }));
    vi.useFakeTimers();
    try {
      renderApp(services);
      vi.advanceTimersByTime(61_000);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => { expect(services.vault.unlocked).toBe(false); });
  });

  it('L1-04: locks local tags whenever the seller keys are wiped or replaced', async () => {
    const services = makeServices();
    renderApp(services);
    act(() => { generateSession(); });
    await services.vault.unlock(revealViewingKey());
    const lock = vi.spyOn(services.vault, 'lock');
    act(() => { clearSession(); });
    expect(lock).toHaveBeenCalledTimes(1);
    act(() => { generateSession(); });
    expect(lock).toHaveBeenCalledTimes(2);
  });

  it('clears backed-up seller keys at idle lock, says so visibly and preserves the encrypted vault', async () => {
    const services = makeServices();
    const store = new MemoryKeyVaultStore();
    await store.putIfEmpty('{"ciphertext":"encrypted-only"}');
    setKeyVaultStoreForTests(store);
    importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) });
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lockTimeoutMin: 1 }));
    vi.useFakeTimers();
    try {
      renderApp(services);
      expect(hasSession()).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(hasSession()).toBe(false);
      expect(services.vault.unlocked).toBe(false);
      expect(await store.get()).toBe('{"ciphertext":"encrypted-only"}');
      // These keys came with their signing key: nothing was lost, so the notice names no lost signing key (C-R10).
      expect(screen.getByText(/Seller keys were wiped from memory after 1 minute without activity/).textContent).not.toMatch(/signing key/);
    } finally {
      vi.useRealTimers();
      setKeyVaultStoreForTests(undefined);
    }
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/Seller keys were wiped from memory/)).toBeNull();
  });

  it('L1-01: the idle lock never wipes keys that exist nowhere else and keeps a visible backup banner', async () => {
    const services = makeServices();
    setKeyVaultStoreForTests(new MemoryKeyVaultStore());
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lockTimeoutMin: 15 }));
    vi.useFakeTimers();
    try {
      renderApp(services);
      await act(async () => { await services.vault.unlock(revealViewingKey()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(15 * 60_000 + 1000); });
      expect(hasSession()).toBe(true);
      expect(getSessionPublic()?.metaAddress).toBe(pub.metaAddress);
      expect(services.vault.unlocked).toBe(false);
      const banner = screen.getByText('These seller keys have no backup').closest('.notice');
      expect(banner?.closest('.sr-only')).toBeNull();
      expect(document.querySelector('[role="status"][aria-live]')?.textContent).toBe('Local tags locked after inactivity. Seller keys stay loaded because no external backup has been verified. A saved browser vault is not an external backup and does not cause a wipe.');
    } finally {
      vi.useRealTimers();
      setKeyVaultStoreForTests(undefined);
    }
  });

  it('retains an unbacked invoice signer for encrypted recovery only after idle', async () => {
    const services = makeServices();
    const seller = importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32) });
    setKeyVaultStoreForTests(new MemoryKeyVaultStore());
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lockTimeoutMin: 1 }));
    await services.vault.unlock(revealViewingKey());
    vi.useFakeTimers();
    try {
      const { unmount } = renderApp(services);
      const banner = screen.getByText('The invoice-signing key has no backup').closest('.notice');
      expect(banner?.textContent).toMatch(/Payments to your meta-address stay sweepable with the spending and viewing keys you imported\./);
      expect(banner?.textContent).not.toMatch(/every payment/);
      expect(screen.queryByText('These seller keys have no backup')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(services.vault.unlocked).toBe(false);
      expect(isSessionSuspended()).toBe(true);
      expect(getSessionPublic()).toEqual(seller);
      const signer = vi.fn<() => void>();
      expect(() => withSessionSecrets(signer)).toThrow(/session is locked/i);
      expect(signer).not.toHaveBeenCalled();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create invoice' }).disabled).toBe(true);
      unmount();
      vi.useRealTimers();
      const pass = 'violet comet maple lantern';
      const file = await exportKeystore(pass, { N: 1 << 14 });
      expect(() => withSessionSecrets(signer)).toThrow(/session is locked/i);
      clearSession();
      expect(await importKeystore(file, pass)).toEqual(seller);
      expect(isSessionSuspended()).toBe(false);
    } finally {
      vi.useRealTimers();
      setKeyVaultStoreForTests(undefined);
    }
  });

  it('C-R10: keeps Create invoice behind the backup gate while the generated signing key has no backup, saying why', async () => {
    importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32) });
    const user = userEvent.setup();
    renderApp(makeServices());
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Create invoice' }));
    const gate = screen.getByText('Back up these seller keys first').closest('.notice');
    expect(gate?.textContent).toMatch(/Payments stay sweepable with the spending and viewing keys you imported, but the invoice-signing key has no external backup\./);
    expect(gate?.textContent).not.toMatch(/lost for good/);
    expect(screen.queryByRole('button', { name: 'Create invoice link' })).toBeNull();
    await user.type(screen.getByLabelText(/To continue without a backup/), 'continue without backup');
    await user.click(screen.getByRole('button', { name: 'Continue without a backup' }));
    expect(screen.getByRole('button', { name: 'Create invoice link' })).toBeTruthy();
    expect(screen.getByText('The invoice-signing key has no backup')).toBeTruthy();
  });

  it('keeps vault-only keys suspended and the backup gate closed before and after local storage is cleared', async () => {
    const store = new MemoryKeyVaultStore();
    setKeyVaultStoreForTests(store);
    generateSession();
    await saveEncryptedVault('violet comet maple lantern', { N: 1 << 14 });
    const record = (await store.get())!;
    clearSession();
    await unlockEncryptedVault('violet comet maple lantern');
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lockTimeoutMin: 1 }));
    vi.useFakeTimers();
    try {
      renderApp(makeServices());
      fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Create invoice' }));
      expect(screen.getByText('Back up these seller keys first')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Create invoice link' })).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(hasSession()).toBe(true);
      expect(isSessionSuspended()).toBe(true);
      const leaving = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(leaving);
      expect(leaving.defaultPrevented).toBe(true);
      expect(document.querySelector('[role="status"][aria-live]')?.textContent).toBe('Local tags locked after inactivity. Seller keys stay loaded because no external backup has been verified. A saved browser vault is not an external backup and does not cause a wipe.');
      vi.useRealTimers();
      await act(async () => { await unlockEncryptedVault('violet comet maple lantern'); });
      await store.delete(record);                     // removed from another tab: the keys in memory are the only copy
      vi.useFakeTimers();
      fireEvent.pointerDown(window);                  // activity re-arms the idle timer
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(document.querySelector('[role="status"][aria-live]')?.textContent).toBe('Local tags locked after inactivity. Seller keys stay loaded because no external backup has been verified. A saved browser vault is not an external backup and does not cause a wipe.');
      expect(hasSession()).toBe(true);
      expect(screen.getByText('These seller keys have no backup')).toBeTruthy();
    } finally {
      vi.useRealTimers();
      setKeyVaultStoreForTests(undefined);
    }
  });
});

describe('GP-PAGES-02 and GP-PAGES-04: unverified downloads and sleep-aware idle lock', () => {
  it('keeps keys whose only copy is an unverified download at idle lock, and says so', async () => {
    setKeyVaultStoreForTests(new MemoryKeyVaultStore());
    generateSession();
    markKeystoreDownloaded(captureSessionGuard());
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lockTimeoutMin: 1 }));
    vi.useFakeTimers();
    try {
      renderApp(makeServices());
      expect(screen.getByText('This backup is not verified yet')).toBeTruthy();
      expect(screen.queryByText('These seller keys have no backup')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(hasSession()).toBe(true);
      expect(document.querySelector('[role="status"][aria-live]')?.textContent).toBe('Local tags locked after inactivity. Seller keys stay loaded because their downloaded backup is not verified yet.');
    } finally {
      vi.useRealTimers();
      setKeyVaultStoreForTests(undefined);
    }
  });

  /** Recoverable keys and a one-minute lock; returns the idle-lock count seen by the views. */
  function armed(): { reasons: string[] } {
    setKeyVaultStoreForTests(new MemoryKeyVaultStore());
    importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) });
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lockTimeoutMin: 1 }));
    const reasons: string[] = [];
    subscribeAppLock((reason) => { reasons.push(reason); });
    return { reasons };
  }

  it('locks at once when the page becomes visible after a sleep that passed the deadline, once per idle period', async () => {
    vi.useFakeTimers();
    try {
      const { reasons } = armed();
      renderApp(makeServices());
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(hasSession()).toBe(true);
      // The device sleeps: the wall clock moves on, no timer fires.
      vi.setSystemTime(Date.now() + 31_000);
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0); });
      expect(hasSession()).toBe(false);
      expect(reasons).toEqual(['idle']);
      // Focus, pageshow and the interval do not lock the same idle period again.
      await act(async () => { window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('pageshow')); await vi.advanceTimersByTimeAsync(61_000); });
      expect(reasons).toEqual(['idle']);
    } finally {
      vi.useRealTimers();
      setKeyVaultStoreForTests(undefined);
    }
  });

  it('the first activity after such a sleep locks before it re-arms, and the interval catches a paused timer', async () => {
    vi.useFakeTimers();
    try {
      const { reasons } = armed();
      renderApp(makeServices());
      vi.setSystemTime(Date.now() + 61_000);
      await act(async () => { fireEvent.pointerDown(window); await vi.advanceTimersByTimeAsync(0); });
      expect(hasSession()).toBe(false);
      expect(reasons).toEqual(['idle']);
      // That pointerdown started a new idle period; the interval check sees the next overdue deadline without any event.
      importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) });
      fireEvent.keyDown(window);
      vi.setSystemTime(Date.now() + 61_000);
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(hasSession()).toBe(false);
      expect(reasons).toEqual(['idle', 'idle']);
    } finally {
      vi.useRealTimers();
      setKeyVaultStoreForTests(undefined);
    }
  });
});

describe('App wiring of the audit 24 fixes', () => {
  it('G2-02: the idle lock signals the views that hold their own keys', () => {
    const reasons: string[] = [];
    const off = subscribeAppLock((reason) => { reasons.push(reason); });
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lockTimeoutMin: 1 }));
    vi.useFakeTimers();
    try {
      renderApp();
      vi.advanceTimersByTime(59_000);
      expect(reasons).toEqual([]);
      vi.advanceTimersByTime(2_000);
    } finally {
      vi.useRealTimers();
      off();
    }
    expect(reasons).toEqual(['idle']);
  });

  it('G1-01: a view that fails to render shows the error panel inside the app, and Back to Home leaves it', async () => {
    const user = userEvent.setup();
    const failing = vi.spyOn(disclosure, 'ChainFeeList').mockImplementation(() => { throw new Error('render failed'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      renderApp();
      const nav = screen.getByRole('navigation', { name: 'Main' });
      await user.click(within(nav).getByRole('button', { name: 'About and privacy' }));
      expect(await screen.findByText('This page stopped after an unexpected error')).toBeTruthy();
      expect(screen.getByRole('heading', { level: 1, name: 'GhostPay' })).toBeTruthy();
      failing.mockRestore();
      await user.click(screen.getByRole('button', { name: 'Back to Home' }));
      expect(within(nav).getByRole('button', { name: 'Home' }).getAttribute('aria-current')).toBe('page');
      expect(screen.queryByText('This page stopped after an unexpected error')).toBeNull();
    } finally {
      failing.mockRestore();
      quiet.mockRestore();
    }
  });
});
