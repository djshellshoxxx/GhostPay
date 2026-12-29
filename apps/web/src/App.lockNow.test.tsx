// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearSession, generateSession, getSessionPublic, hasSession, importSession, isSessionSuspended, revealViewingKey } from './lib/session';
import { MemoryKeyVaultStore, setKeyVaultStoreForTests } from './lib/keyVault';
import { APP_LOCK_CHANNEL, APP_LOCK_SIGNAL_KEY, subscribeAppLock, type AppLockReason } from './lib/appLock';
import { makeServices, renderApp, setHash } from './test/render';

// #286 item 3: a deliberate lock takes the idle-lock path in this tab and in every other GhostPay tab.

const status = (): string | null | undefined => document.querySelector('[role="status"][aria-live]')?.textContent;
const header = (): HTMLElement => document.querySelector<HTMLElement>('.site-header')!;
const IMPORTED = { spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) };

let reasons: AppLockReason[] = [];
let stopReasons: () => void = () => undefined;
beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  setHash('');
  setKeyVaultStoreForTests(new MemoryKeyVaultStore());
  reasons = [];
  stopReasons = subscribeAppLock((reason) => { reasons.push(reason); });
});
afterEach(() => {
  stopReasons();
  setKeyVaultStoreForTests(undefined);
});

describe('Lock now', () => {
  it('is offered only while seller keys are loaded and unlocked', () => {
    renderApp(makeServices());
    expect(within(header()).queryByRole('button', { name: 'Lock now' })).toBeNull();
    act(() => { importSession(IMPORTED); });
    const button = within(header()).getByRole('button', { name: 'Lock now' });
    expect(button.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(button.getAttribute('aria-describedby')!)?.textContent).toMatch(/every tab of this browser/);
  });

  it('wipes recoverable keys, locks tags, says so and moves focus to the page', async () => {
    const user = userEvent.setup();
    const services = makeServices();
    importSession(IMPORTED);
    renderApp(services);
    await act(async () => { await services.vault.unlock(new Uint8Array(32).fill(3)); });
    await user.click(within(header()).getByRole('button', { name: 'Lock now' }));
    await waitFor(() => { expect(hasSession()).toBe(false); });
    expect(services.vault.unlocked).toBe(false);
    expect(reasons).toEqual(['manual']);
    expect(status()).toBe('GhostPay locked. Seller keys wiped from memory and local tags locked.');
    expect(screen.getByText(/Seller keys were wiped from memory when GhostPay was locked/)).toBeTruthy();
    expect(screen.queryByText(/without activity/)).toBeNull();
    expect(document.activeElement?.id).toBe('main');
    expect(within(header()).queryByRole('button', { name: 'Lock now' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/when GhostPay was locked/)).toBeNull();
  });

  it('never wipes keys that exist nowhere else: it suspends them and keeps the backup warning', async () => {
    const user = userEvent.setup();
    const services = makeServices();
    const pub = generateSession();
    renderApp(services);
    await act(async () => { await services.vault.unlock(revealViewingKey()); });
    await user.click(within(header()).getByRole('button', { name: 'Lock now' }));
    await waitFor(() => { expect(status()).toBe('GhostPay locked. Local tags locked. Seller keys stay loaded because no external backup has been verified. A saved browser vault is not an external backup and does not cause a wipe.'); });
    expect(hasSession()).toBe(true);
    expect(getSessionPublic()?.metaAddress).toBe(pub.metaAddress);
    expect(isSessionSuspended()).toBe(true);
    expect(services.vault.unlocked).toBe(false);
    expect(screen.getByText('Session locked')).toBeTruthy();
    expect(screen.queryByText('Session locked after inactivity')).toBeNull();
    expect(screen.getByText('These seller keys have no backup')).toBeTruthy();
    expect(within(header()).queryByRole('button', { name: 'Lock now' })).toBeNull();
  });

  it('asks the other tabs to lock, with a nonce and nothing else', async () => {
    const user = userEvent.setup();
    importSession(IMPORTED);
    renderApp(makeServices());
    const other = new BroadcastChannel(APP_LOCK_CHANNEL);
    const received: unknown[] = [];
    other.onmessage = (event: MessageEvent) => { received.push(event.data); };
    try {
      await user.click(within(header()).getByRole('button', { name: 'Lock now' }));
      await waitFor(() => { expect(received).toHaveLength(1); });
      const signal = window.localStorage.getItem(APP_LOCK_SIGNAL_KEY);
      expect(received[0]).toEqual({ type: 'ghostpay-app-lock', signal });
      expect(JSON.stringify(received[0])).not.toMatch(/0x|11{8}|22{8}|st:/);
    } finally {
      other.close();
    }
  });
});

describe('a lock from another tab', () => {
  it('locks this tab with its own custody check, also without keys loaded here', async () => {
    const services = makeServices();
    importSession(IMPORTED);
    renderApp(services);
    await act(async () => { await services.vault.unlock(new Uint8Array(32).fill(3)); });
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: APP_LOCK_SIGNAL_KEY, newValue: 'from-another-tab-01' })); });
    await waitFor(() => { expect(hasSession()).toBe(false); });
    expect(services.vault.unlocked).toBe(false);
    expect(reasons).toEqual(['manual']);
    expect(status()).toBe('GhostPay locked. Seller keys wiped from memory and local tags locked.');
    // Already locked and untouched since: a second request has nothing to lock.
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: APP_LOCK_SIGNAL_KEY, newValue: 'from-another-tab-02' })); });
    expect(reasons).toEqual(['manual']);
    // After new input here, the next request from another tab locks again.
    fireEvent.pointerDown(window);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: APP_LOCK_SIGNAL_KEY, newValue: 'from-another-tab-03' })); });
    expect(reasons).toEqual(['manual', 'manual']);
    expect(status()).toBe('GhostPay locked. Local tags locked.');
  });

  it('keeps a sole copy loaded in this tab and does not lock twice for one request', async () => {
    const services = makeServices();
    const pub = generateSession();
    renderApp(services);
    const other = new BroadcastChannel(APP_LOCK_CHANNEL);
    try {
      other.postMessage({ type: 'ghostpay-app-lock', signal: 'from-another-tab-04' });
      await waitFor(() => { expect(isSessionSuspended()).toBe(true); });
      act(() => { window.dispatchEvent(new StorageEvent('storage', { key: APP_LOCK_SIGNAL_KEY, newValue: 'from-another-tab-04' })); });
      await waitFor(() => { expect(status()).toMatch(/Seller keys stay loaded because no external backup has been verified/); });
      expect(reasons).toEqual(['manual']);
      expect(getSessionPublic()?.metaAddress).toBe(pub.metaAddress);
    } finally {
      other.close();
    }
  });
});
