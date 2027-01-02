// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_KEY, clearRpcSessionOnly, isRpcSessionOnly } from '../lib/settings';
import { SCAN_PRIVACY_KEY } from '../lib/scanPrivacy';
import { SCAN_LANES_KEY } from '../lib/scanSpam';
import { makeServices, renderApp } from '../test/render';

// Shared core (AGENTS.md owner clarification): qualified privacy settings with no silent downgrades. A direct Settings
// save that lowers a protection names what changes and saves only after an explicit confirmation; Cancel keeps the
// saved value. The import path keeps its own confirmation (Settings.exchange.test.tsx).

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  clearRpcSessionOnly();
});

async function open(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp(makeServices());
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Settings' }));
  return user;
}

const storedText = (key: string): string | null => window.localStorage.getItem(key);
const dialog = (): HTMLElement => screen.getByRole('alertdialog', { name: 'Confirm weaker privacy settings' });
const lockField = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>(/Idle lock after minutes/);

async function raiseLock(user: ReturnType<typeof userEvent.setup>, minutes: string): Promise<void> {
  await user.clear(lockField());
  await user.type(lockField(), minutes);
  await user.click(screen.getByRole('button', { name: 'Save settings' }));
}

describe('Settings direct downgrade confirmation (main form)', () => {
  it('names a longer idle lock, saves nothing until confirmed, and saves on an explicit confirm', async () => {
    const user = await open();
    const before = storedText(SETTINGS_KEY);
    await raiseLock(user, '60');
    expect(within(dialog()).getByText('The idle lock changes from 15 to 60 minutes, so the app stays unlocked longer.')).toBeTruthy();
    expect(storedText(SETTINGS_KEY)).toBe(before);
    expect(screen.queryByText('Settings saved.')).toBeNull();
    await user.click(within(dialog()).getByRole('button', { name: 'Save the weaker settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save settings' }));
    expect((JSON.parse(storedText(SETTINGS_KEY) ?? '{}') as { lockTimeoutMin?: number }).lockTimeoutMin).toBe(60);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('Cancel keeps the saved value: nothing stored, the field shows it again and other edits stay', async () => {
    const user = await open();
    const before = storedText(SETTINGS_KEY);
    await user.selectOptions(screen.getByLabelText('Theme'), 'light');
    await raiseLock(user, '90');
    const save = screen.getByRole('button', { name: 'Save settings' });
    await user.click(save);
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(storedText(SETTINGS_KEY)).toBe(before);
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(document.activeElement).toBe(save);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(storedText(SETTINGS_KEY)).toBe(before);
    expect(lockField().value).toBe('15');
    expect(screen.getByLabelText<HTMLSelectElement>('Theme').value).toBe('light');
    expect(screen.getByText('Nothing was saved. Your previous protections are still in effect.')).toBeTruthy();
  });

  it('keyboard: focus starts on Cancel, Enter there cancels, Enter in a field never saves, Escape cancels', async () => {
    const user = await open();
    const before = storedText(SETTINGS_KEY);
    await raiseLock(user, '60');
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    // Submitting the form again from a field while the confirmation is open does not save.
    lockField().focus();
    await user.keyboard('{Enter}');
    expect(storedText(SETTINGS_KEY)).toBe(before);
    expect(dialog()).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(storedText(SETTINGS_KEY)).toBe(before);
    await raiseLock(user, '45');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(storedText(SETTINGS_KEY)).toBe(before);
    expect(lockField().value).toBe('15');
  });

  it('a confirmation covers only the changes it showed: a further downgrade is asked again, never saved', async () => {
    const user = await open();
    const before = storedText(SETTINGS_KEY);
    await raiseLock(user, '60');
    await user.click(screen.getByLabelText('Remove the invoice from the address bar after reading it'));
    await user.click(within(dialog()).getByRole('button', { name: 'Save the weaker settings' }));
    expect(storedText(SETTINGS_KEY)).toBe(before);
    expect(within(dialog()).getAllByRole('listitem')).toHaveLength(2);
    expect(within(dialog()).getByText('The invoice would remain in the address bar and could stay in browser history.')).toBeTruthy();
  });

  it('names a session-only endpoint that the save would store in this browser (TM4 untick)', async () => {
    const user = await open();
    const url = 'https://rpc.example/v1';
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), url);
    const tick = screen.getByLabelText<HTMLInputElement>(/Keep the Base Sepolia endpoint for this session only/);
    await user.click(tick);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(isRpcSessionOnly('primary', '84532', url)).toBe(true);
    const before = storedText(SETTINGS_KEY);
    expect(before ?? '').not.toContain('rpc.example');

    await user.click(tick);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(within(dialog()).getByText('This browser would keep the Base Sepolia endpoint after this session ends.')).toBeTruthy();
    expect(storedText(SETTINGS_KEY)).toBe(before);
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(tick.checked).toBe(true);
    expect(storedText(SETTINGS_KEY) ?? '').not.toContain('rpc.example');
    expect(isRpcSessionOnly('primary', '84532', url)).toBe(true);

    await user.click(tick);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Save the weaker settings' }));
    expect(storedText(SETTINGS_KEY) ?? '').toContain('rpc.example');
    expect(isRpcSessionOnly('primary', '84532', url)).toBe(false);
  });

  it('a re-shown confirmation moves focus back to Cancel: a repeated Enter on the confirm button never saves the new list', async () => {
    const user = await open();
    const before = storedText(SETTINGS_KEY);
    await raiseLock(user, '60');
    await user.click(screen.getByLabelText('Remove the invoice from the address bar after reading it'));
    within(dialog()).getByRole('button', { name: 'Save the weaker settings' }).focus();
    await user.keyboard('{Enter}');
    expect(within(dialog()).getAllByRole('listitem')).toHaveLength(2);
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(storedText(SETTINGS_KEY)).toBe(before);
  });

  it('reviews a new endpoint for the same chain again without echoing either URL in the dialog', async () => {
    const user = await open();
    const field = screen.getByLabelText('Base Sepolia RPC URL');
    const first = 'https://first.example/kept-in-memory';
    const second = 'https://second.example/new-endpoint';
    fireEvent.change(field, { target: { value: first } });
    const tick = screen.getByLabelText(/Keep the Base Sepolia endpoint for this session only/);
    const save = screen.getByRole('button', { name: 'Save settings' });
    await user.click(tick);
    await user.click(save);
    const before = storedText(SETTINGS_KEY);
    await user.click(tick);
    await user.click(save);
    expect(dialog().textContent).not.toContain('first.example');
    fireEvent.change(field, { target: { value: second } });
    await user.click(within(dialog()).getByRole('button', { name: 'Save the weaker settings' }));
    expect(storedText(SETTINGS_KEY)).toBe(before);
    expect(isRpcSessionOnly('primary', '84532', first)).toBe(true);
    expect(dialog().textContent).not.toMatch(/first\.example|second\.example/);
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    await user.keyboard('{Escape}');
    expect(document.activeElement).toBe(save);
    expect(storedText(SETTINGS_KEY)).toBe(before);
  });

  it('names copied-link clipboard clearing turned off or made slower; Cancel restores it, Confirm saves', async () => {
    const user = await open();
    const clipboard = (): HTMLSelectElement => screen.getByLabelText<HTMLSelectElement>('Clear copied invoice links and other sensitive data');
    await user.selectOptions(clipboard(), '30');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    const before = storedText(SETTINGS_KEY);

    await user.selectOptions(clipboard(), '0');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(within(dialog()).getByText('GhostPay would turn off its 30-second timer for clearing sensitive copies from the clipboard.')).toBeTruthy();
    expect(storedText(SETTINGS_KEY)).toBe(before);
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(clipboard().value).toBe('30');
    expect(storedText(SETTINGS_KEY)).toBe(before);

    await user.selectOptions(clipboard(), '60');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(within(dialog()).getByText('GhostPay would wait 60 seconds to try clearing sensitive copies from the clipboard, up from 30 seconds.')).toBeTruthy();
    await user.click(within(dialog()).getByRole('button', { name: 'Save the weaker settings' }));
    expect((JSON.parse(storedText(SETTINGS_KEY) ?? '{}') as { invoiceLinkClipboardDelaySec?: number }).invoiceLinkClipboardDelaySec).toBe(60);
  });

  it('saves a stronger or cosmetic change at once, without asking', async () => {
    const user = await open();
    await user.selectOptions(screen.getByLabelText('Theme'), 'light');
    await raiseLock(user, '5');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect((JSON.parse(storedText(SETTINGS_KEY) ?? '{}') as { lockTimeoutMin?: number }).lockTimeoutMin).toBe(5);
  });
});

describe('Settings direct downgrade confirmation (scan privacy)', () => {
  const unverifiedSave = 'GhostPay could not confirm that all scan privacy settings were saved. Check them before scanning.';
  const PRIVATE = { transport: 'local-proxy', requireProxy: true, windowBlocks: 1000, endpoints: { '84532': 'http://127.0.0.1:8545' } };

  it.each([
    { key: SCAN_PRIVACY_KEY, field: 'requireProxy', label: /Require the private path/, before: false },
    { key: SCAN_LANES_KEY, field: 'matchCover', label: /Blur which payments matched/, before: false },
    { key: SCAN_LANES_KEY, field: 'privacySetTransfers', label: /Estimate same-token transfers/, before: true },
  ])('warns and keeps the requested $field for retry when storage silently ignores the write', async ({ key, field, label, before }) => {
    const prior = JSON.stringify({ [field]: before });
    localStorage.setItem(key, prior);
    const user = await open();
    const input = screen.getByLabelText<HTMLInputElement>(label);
    const save = screen.getByRole('button', { name: 'Save scan privacy' });
    await user.click(input);
    const local = localStorage.setItem.bind(localStorage);
    const session = sessionStorage.setItem.bind(sessionStorage);
    const ignored = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k, value) {
      if (this === sessionStorage) session(k, value);
      else if (k !== key) local(k, value);
    });
    try { await user.click(save); } finally { ignored.mockRestore(); }

    if (key === SCAN_PRIVACY_KEY) expect(storedText(SCAN_LANES_KEY)).toBeNull();
    expect(storedText(key)).toBe(prior);
    expect(screen.queryByText(/Scan privacy settings saved/)).toBeNull();
    expect(screen.getByText(unverifiedSave)).toBeTruthy();
    expect(input.checked).toBe(!before);
    if (field === 'requireProxy') expect(screen.queryByText(/^Scan blocked: "Require the private path"/)).toBeNull();
    await user.click(save);
    expect(screen.getByText(/Scan privacy settings saved/)).toBeTruthy();
    expect(JSON.parse(storedText(key) ?? '{}')).toMatchObject({ [field]: !before });
    if (field === 'requireProxy') expect(screen.getByText(/^Scan blocked: "Require the private path"/)).toBeTruthy();
  });

  it('reports an unverified save when the write succeeds but the first readback is denied', async () => {
    const user = await open();
    await user.click(screen.getByLabelText(/Require the private path/));
    const save = screen.getByRole('button', { name: 'Save scan privacy' });
    const read = localStorage.getItem.bind(localStorage);
    const session = sessionStorage.getItem.bind(sessionStorage);
    let denied = false;
    const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
      if (this === sessionStorage) return session(key);
      const value = read(key);
      if (!denied && key === SCAN_PRIVACY_KEY && value !== null) {
        denied = true;
        throw new DOMException('Readback denied', 'SecurityError');
      }
      return value;
    });
    try { await user.click(save); } finally { blocked.mockRestore(); }

    expect(denied).toBe(true);
    expect(JSON.parse(storedText(SCAN_PRIVACY_KEY) ?? '{}')).toMatchObject({ requireProxy: true });
    expect(screen.queryByText(/Scan privacy settings saved/)).toBeNull();
    expect(screen.queryByText(/This browser refused to store/)).toBeNull();
    expect(screen.getByText(unverifiedSave)).toBeTruthy();
    await user.click(save);
    expect(screen.getByText(/Scan privacy settings saved/)).toBeTruthy();
    expect(screen.getByText(/^Scan blocked: "Require the private path"/)).toBeTruthy();
  });

  it('refuses to confirm over a newer choice in another tab', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'tor-browser' }));
    const user = await open();
    const transport = screen.getByLabelText<HTMLSelectElement>('Scan transport');
    await user.selectOptions(transport, 'direct');
    await user.click(screen.getByRole('button', { name: 'Save scan privacy' }));
    const newer = JSON.stringify(PRIVATE);
    window.localStorage.setItem(SCAN_PRIVACY_KEY, newer);
    await user.click(within(dialog()).getByRole('button', { name: 'Save the weaker settings' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText(/Settings changed in another tab/)).toBeTruthy();
    expect(transport.value).toBe('local-proxy');
    expect(storedText(SCAN_PRIVACY_KEY)).toBe(newer);
  });

  it('names a private transport to Direct and the private-path requirement off; Cancel restores both, Confirm saves', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(PRIVATE));
    const user = await open();
    const before = storedText(SCAN_PRIVACY_KEY);
    const transport = screen.getByLabelText<HTMLSelectElement>('Scan transport');
    const require = screen.getByLabelText<HTMLInputElement>(/Require the private path/);
    await user.selectOptions(transport, 'direct');
    await user.click(require);
    // A loopback proxy endpoint is refused for Direct; a user switching to Direct clears it.
    await user.clear(screen.getByLabelText('Base Sepolia scan endpoint'));
    await user.click(screen.getByRole('button', { name: 'Save scan privacy' }));
    const box = dialog();
    expect(within(box).getByText('Switching from Local proxy on this computer to Direct can expose your connecting IP address to scan providers.')).toBeTruthy();
    expect(within(box).getByText('Turning off the private path requirement lets a scan contact providers directly.')).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Save scan privacy' });
    await user.click(save);
    expect(document.activeElement).toBe(within(box).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(storedText(SCAN_PRIVACY_KEY)).toBe(before);

    await user.click(within(box).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(document.activeElement).toBe(save);
    expect(transport.value).toBe('local-proxy');
    expect(require.checked).toBe(true);
    // Only the lowered options go back; the cleared endpoint stays an unsaved edit and the saved one is untouched.
    expect(storedText(SCAN_PRIVACY_KEY)).toBe(before);

    await user.selectOptions(transport, 'direct');
    await user.click(require);
    // A loopback proxy endpoint is refused for Direct; a user switching to Direct clears it.
    await user.clear(screen.getByLabelText('Base Sepolia scan endpoint'));
    await user.click(screen.getByRole('button', { name: 'Save scan privacy' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Save the weaker settings' }));
    expect(await screen.findByText('Scan privacy settings saved. They apply to the next scan.')).toBeTruthy();
    expect(document.activeElement).toBe(save);
    expect(JSON.parse(storedText(SCAN_PRIVACY_KEY) ?? '{}')).toMatchObject({ transport: 'direct', requireProxy: false });
  });

  it('compares effective windows, preserving the requested size when all chains cap it', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ windowBlocks: 5000 }));
    const user = await open();
    const field = screen.getByLabelText<HTMLInputElement>('Fixed scan window (blocks, 0 = off)');
    const save = screen.getByRole('button', { name: 'Save scan privacy' });
    expect(field.value).toBe('5000');
    expect(screen.getByRole('group', { name: 'Scan privacy' }).textContent).toContain('fixed 1000-block windows');

    fireEvent.change(field, { target: { value: '2000' } });
    await user.click(save);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(JSON.parse(storedText(SCAN_PRIVACY_KEY) ?? '{}')).toMatchObject({ windowBlocks: 2000 });

    fireEvent.change(field, { target: { value: '800' } });
    await user.click(save);
    expect(within(dialog()).getByText(/Reducing fixed scan windows from 1000 to 800 blocks/)).toBeTruthy();
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(field.value).toBe('2000');
    expect(JSON.parse(storedText(SCAN_PRIVACY_KEY) ?? '{}')).toMatchObject({ windowBlocks: 2000 });
  });

  it('names finer windows and cover lookups turned off; Enter in a field never saves while asking', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ windowBlocks: 1000 }));
    window.localStorage.setItem(SCAN_LANES_KEY, JSON.stringify({ matchCover: true }));
    const user = await open();
    const privacy = storedText(SCAN_PRIVACY_KEY);
    const lanes = storedText(SCAN_LANES_KEY);
    const windowField = screen.getByLabelText<HTMLInputElement>('Fixed scan window (blocks, 0 = off)');
    await user.clear(windowField);
    await user.type(windowField, '0');
    await user.click(screen.getByLabelText(/Blur which payments matched/));
    await user.click(screen.getByRole('button', { name: 'Save scan privacy' }));
    expect(within(dialog()).getByText('Turning off fixed 1000-block windows reveals the exact block ranges you scan.')).toBeTruthy();
    expect(within(dialog()).getByText(/Turning off match blurring/)).toBeTruthy();
    windowField.focus();
    await user.keyboard('{Enter}');
    expect(storedText(SCAN_PRIVACY_KEY)).toBe(privacy);
    expect(storedText(SCAN_LANES_KEY)).toBe(lanes);
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    // Escape outside the nonmodal warning still leaves it open.
    windowField.focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeNull();
    within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }).focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(windowField.value).toBe('1000');
    expect(screen.getByLabelText<HTMLInputElement>(/Blur which payments matched/).checked).toBe(true);
  });
});
