// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CHAINS } from '@ghostpay/chain-adapters';
import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { App } from '../App';
import { MemoryKeyVaultStore, setKeyVaultStoreForTests } from '../lib/keyVault';
import { captureSessionGuard, clearSession, generateSession, importSession, markKeystoreDownloaded, waiveSessionBackup, type SessionBackup, type SessionPublic } from '../lib/session';
import { setupState } from '../components/SetupStatus';
import { checkoutStatusKey } from '../components/FeeSummary';
import { isTestnetOnly } from '../AppShell';
import { fakeManifest } from '../test/fakeManifest';
import { makeServices, renderApp, renderWith, setHash } from '../test/render';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  setHash('');
});

const main = (): HTMLElement => screen.getByRole('main');
const keysPanel = (): HTMLElement => screen.getByRole('region', { name: 'Your payment keys' });
const badge = (): string => keysPanel().querySelector('.status-badge')?.textContent ?? '';

describe('setupState (only states the session can evidence)', () => {
  const session = {} as SessionPublic;
  const backup = (over: Partial<SessionBackup>): SessionBackup => ({ backedUp: false, verified: false, signerOnly: false, waived: false, vaultStepUp: false, ...over });
  it.each<[string, SessionPublic | undefined, SessionBackup | undefined, ReturnType<typeof setupState>]>([
    ['no keys', undefined, undefined, { kind: 'none' }],
    ['no keys even if a stale backup summary exists', undefined, backup({ verified: true, backedUp: true }), { kind: 'none' }],
    ['keys without a custody summary claim nothing', session, undefined, { kind: 'loaded' }],
    ['no copy', session, backup({}), { kind: 'required', waived: false }],
    ['no copy, waiver typed', session, backup({ waived: true }), { kind: 'required', waived: true }],
    ['only the signer lacks a copy', session, backup({ signerOnly: true }), { kind: 'signer-only' }],
    ['downloaded, not reopened', session, backup({ backedUp: true }), { kind: 'unverified' }],
    ['verified copy', session, backup({ backedUp: true, verified: true }), { kind: 'verified' }],
  ])('%s', (_name, s, b, expected) => {
    expect(setupState(s, b)).toEqual(expected);
  });

  it('never reports verified without the verified flag', () => {
    for (const backedUp of [false, true]) for (const signerOnly of [false, true]) for (const waived of [false, true]) {
      expect(setupState(session, backup({ backedUp, signerOnly, waived })).kind).not.toBe('verified');
    }
  });
});

describe('Home release check', () => {
  it('revalidates the entry script instead of downloading it again on every visit', async () => {
    const entry = document.createElement('script');
    entry.type = 'module';
    entry.setAttribute('src', '/assets/index-test.js');
    document.head.append(entry);
    try {
      const services = makeServices();
      const fetchFn = vi.fn<typeof services.fetchFn>((url, init) => (url.endsWith('/assets/index-test.js') ? Promise.resolve(new Response('abc')) : services.fetchFn(url, init)));
      renderApp({ ...services, fetchFn });
      // SHA-256 of 'abc' (FIPS 180-2 example).
      expect(await screen.findByText('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')).toBeTruthy();
      const reads = fetchFn.mock.calls.filter(([url]) => url.endsWith('/assets/index-test.js'));
      expect(reads).toHaveLength(1);
      expect(reads[0]?.[1]).toMatchObject({ cache: 'no-cache', mode: 'same-origin', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
    } finally {
      entry.remove();
    }
  });
});

describe('Home task hub', () => {
  it('leads with the two everyday tasks and sends a first-time receiver to key setup', async () => {
    const user = userEvent.setup();
    renderApp();
    expect(screen.getByRole('heading', { level: 2, name: 'What do you want to do?' })).toBeTruthy();
    const receive = screen.getByRole('article', { name: 'Get paid' });
    const pay = screen.getByRole('article', { name: 'Pay' });
    expect(within(pay).getByRole('button', { name: 'Pay an invoice' })).toBeTruthy();
    expect(badge()).toContain('Not set up in this tab');
    // Without keys, finding or sweeping payments is not offered: it would only lead to a dead end.
    expect(within(keysPanel()).queryByRole('button', { name: 'Find payments' })).toBeNull();
    expect(within(keysPanel()).queryByRole('button', { name: 'Sweep funds' })).toBeNull();
    await user.click(within(receive).getByRole('button', { name: 'Set up payment keys' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Seller keys' })).toBeTruthy();
  });

  it('offers restore to a returning user who lost browser storage', async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(within(keysPanel()).getByRole('button', { name: 'Restore keys from a backup file' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Seller keys' })).toBeTruthy();
    const file = screen.getByLabelText('Keystore file');
    await waitFor(() => { expect(document.activeElement).toBe(file); });
    expect(file.closest('details')?.open).toBe(true);
    // Only the import section the button names: the hex-key form stays closed.
    expect(screen.getByText('Import existing keys (hex)').closest('details')?.open).toBe(false);
  });

  // The saved-vault panel is inserted above the import section once the vault check answers. Focus given before that is
  // scrolled into view and then pushed below the fold, so it waits for the answer. jsdom has no layout to measure.
  const slowSavedVault = (): (() => Promise<void>) => {
    let answer!: () => void;
    const saved = new Promise<string>((resolve) => { answer = () => { resolve('synthetic saved vault'); }; });
    const store = new MemoryKeyVaultStore();
    vi.spyOn(store, 'get').mockReturnValue(saved);
    setKeyVaultStoreForTests(store);
    onTestFinished(() => { setKeyVaultStoreForTests(undefined); });
    return async () => { await act(async () => { answer(); await saved; }); };
  };
  const settle = (): Promise<void> => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 10); }));

  it('focuses the file input only once the saved-vault panel above it is in place', async () => {
    const answerVaultCheck = slowSavedVault();
    const user = userEvent.setup();
    renderApp();
    await user.click(within(keysPanel()).getByRole('button', { name: 'Restore keys from a backup file' }));
    const file = screen.getByLabelText('Keystore file');
    await settle();
    expect(document.activeElement).not.toBe(file);
    await answerVaultCheck();
    await waitFor(() => { expect(document.activeElement).toBe(file); });
    expect(screen.getByRole('heading', { name: 'Encrypted seller vault saved in this browser' })).toBeTruthy();
    expect(file.closest('details')?.open).toBe(true);
  });

  it('opens the section but leaves focus alone when the user has moved on while the vault check was still running', async () => {
    const answerVaultCheck = slowSavedVault();
    const user = userEvent.setup();
    renderApp();
    await user.click(within(keysPanel()).getByRole('button', { name: 'Restore keys from a backup file' }));
    await settle();
    const elsewhere = screen.getByText('Import existing keys (hex)');
    elsewhere.focus();
    await answerVaultCheck();
    await settle();
    expect(screen.getByLabelText('Keystore file').closest('details')?.open).toBe(true);
    expect(document.activeElement).toBe(elsewhere);
  });

  it('does the same in StrictMode, as the shipped entry point renders it', async () => {
    const user = userEvent.setup();
    renderWith(<StrictMode><App /></StrictMode>);
    await user.click(within(keysPanel()).getByRole('button', { name: 'Restore keys from a backup file' }));
    const file = screen.getByLabelText('Keystore file');
    await waitFor(() => { expect(document.activeElement).toBe(file); });
    expect(file.closest('details')?.open).toBe(true);
  });

  it('asks only once: a later visit to Seller keys by another route leaves the import section closed', async () => {
    const user = userEvent.setup();
    renderApp();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    await user.click(within(keysPanel()).getByRole('button', { name: 'Restore keys from a backup file' }));
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByLabelText('Keystore file')); });
    await user.click(within(nav).getByRole('button', { name: 'Home' }));
    await user.click(within(nav).getByRole('button', { name: 'Seller keys' }));
    // The shell's own page focus has run by now, so a late request would already show.
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(screen.getByLabelText('Keystore file').closest('details')?.open).toBe(false);
    expect(document.activeElement).not.toBe(screen.getByLabelText('Keystore file'));
  });

  it('pay task opens the invoice review view', async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(within(main()).getByRole('button', { name: 'Pay an invoice' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Pay an invoice' })).toBeTruthy();
  });

  it('shows backup required for fresh keys while the shell warning stays in place', async () => {
    const user = userEvent.setup();
    generateSession();
    renderApp();
    expect(badge()).toContain('Backup required');
    // The shell's detailed warning is not replaced by the shorter Home status.
    expect(within(main()).getAllByRole('note').some((n) => n.textContent?.includes('These seller keys have no backup') === true)).toBe(true);
    const receive = screen.getByRole('article', { name: 'Get paid' });
    await user.click(within(receive).getByRole('button', { name: 'Create an invoice' }));
    // The create route stays behind the existing backup gate (L1-01).
    expect(screen.getByRole('heading', { level: 2, name: 'Create invoice' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Link' })).toBeNull();
  });

  it('records a typed waiver without calling the keys backed up', () => {
    generateSession();
    waiveSessionBackup();
    renderApp();
    expect(badge()).toContain('Backup required');
    expect(keysPanel().textContent).toContain('You chose to continue without a backup');
  });

  it('distinguishes a downloaded file from a verified backup', () => {
    generateSession();
    markKeystoreDownloaded(captureSessionGuard());
    renderApp();
    expect(badge()).toContain('Backup saved, not verified');
    expect(badge()).not.toContain('Backup verified');
    expect(within(main()).getAllByRole('note').some((n) => n.textContent?.includes('This backup is not verified yet') === true)).toBe(true);
  });

  it('reports verified only for imported keys and offers the next seller steps', async () => {
    const user = userEvent.setup();
    importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) });
    renderApp();
    expect(badge()).toContain('Backup verified');
    // The verified text fits a hex import (no file, no passphrase) and keeps the cross-device caveat.
    expect(keysPanel().textContent).toContain('imported from a copy outside this browser');
    expect(keysPanel().textContent).toContain('Recovery on another device or browser is untested.');
    await user.click(within(keysPanel()).getByRole('button', { name: 'Find payments' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Scan and receive' })).toBeTruthy();
  });

  it('reports the signer-only gap for hex imports without a signing key', () => {
    importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32) });
    renderApp();
    expect(badge()).toContain('Signing key not backed up');
  });

  it('keeps fees, limits and the release check visible and the per-chain addresses one step away', async () => {
    renderApp(makeServices({ loadManifest: (chainId) => Promise.resolve(chainId === 84532 ? { status: 'loaded', manifest: fakeManifest(84532), trust: 'signed' } : { status: 'absent' }) }));
    expect(main().textContent).toContain('GhostPay charges 0.25 % on payments made through its checkout contract.');
    expect(screen.getByRole('heading', { level: 3, name: 'Privacy limits in short' })).toBeTruthy();
    const table = screen.getByRole('table', { name: 'Checkout by network' });
    await waitFor(() => { expect(within(table).getByRole('row', { name: /Base Sepolia/ }).textContent).toContain('Available (signed deployment)'); });
    expect(within(table).getByRole('row', { name: /Ethereum Sepolia/ }).textContent).toContain('Disabled: no verified deployment');
    const details = within(main()).getByText('Fee recipient and contract addresses by network').closest('details');
    expect(details?.textContent).toContain('payments disabled on this chain');
    // The release hash is a verification aid other specs read on Home: it stays outside any disclosure.
    const release = screen.getByRole('heading', { level: 3, name: 'Release check' });
    expect(release.closest('details')).toBeNull();
  });
});

describe('Home primary action (one, chosen by state)', () => {
  const primaries = (): string[] => [...main().querySelectorAll('.btn-primary')].map((b) => b.textContent ?? '');
  it('no keys: set up payment keys', () => {
    renderApp();
    expect(primaries()).toEqual(['Set up payment keys']);
  });
  it('keys without a verified backup: fix the backup first', () => {
    generateSession();
    renderApp();
    expect(primaries()).toEqual(['Manage keys and backup']);
  });
  it('downloaded but not verified: still the backup', () => {
    generateSession();
    markKeystoreDownloaded(captureSessionGuard());
    renderApp();
    expect(primaries()).toEqual(['Manage keys and backup']);
  });
  it('verified: create an invoice', () => {
    importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) });
    renderApp();
    expect(primaries()).toEqual(['Create an invoice']);
  });
});

describe('checkoutStatusKey', () => {
  it('maps manifest states without inventing availability', () => {
    expect(checkoutStatusKey(undefined)).toBe('home.fees.checking');
    expect(checkoutStatusKey({ status: 'absent' })).toBe('home.fees.disabled');
    expect(checkoutStatusKey({ status: 'invalid', reason: { key: 'app.pagesOriginMismatch' } })).toBe('home.fees.disabled');
    expect(checkoutStatusKey({ status: 'loaded', manifest: fakeManifest(84532), trust: 'signed' })).toBe('home.fees.enabled');
    expect(checkoutStatusKey({ status: 'loaded', manifest: fakeManifest(84532), trust: 'unsigned-dev' })).toBe('home.fees.unsigned');
    expect(checkoutStatusKey({ status: 'loaded', manifest: fakeManifest(84532) })).toBe('home.fees.unsigned');
  });
});

describe('testnet badge', () => {
  it('is derived from the enabled chains', () => {
    expect(isTestnetOnly([])).toBe(false);
    expect(isTestnetOnly([{ testnet: true }, { testnet: true }])).toBe(true);
    expect(isTestnetOnly([{ testnet: true }, { testnet: false }])).toBe(false);
  });

  it('shows for the shipped chain list and disappears if a mainnet is enabled', () => {
    const view = renderApp();
    const header = (): HTMLElement => screen.getByRole('banner');
    expect(within(header()).getByText('Testnet only')).toBeTruthy();
    view.unmount();
    const mainnet = CHAINS.find((c) => !c.testnet);
    if (mainnet === undefined) throw new Error('fixture needs a mainnet chain');
    renderApp(makeServices({ chains: [...CHAINS.filter((c) => c.enabled), { ...mainnet, enabled: true }] }));
    expect(within(header()).queryByText('Testnet only')).toBeNull();
  });
});
