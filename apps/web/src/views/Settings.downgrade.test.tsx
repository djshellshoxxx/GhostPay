// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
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
    expect(within(dialog()).getByText('Idle lock: from 15 to 60 minutes. The app stays unlocked longer when you leave it.')).toBeTruthy();
    expect(storedText(SETTINGS_KEY)).toBe(before);
    expect(screen.queryByText('Settings saved.')).toBeNull();
    await user.click(within(dialog()).getByRole('button', { name: 'Save the weaker settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect((JSON.parse(storedText(SETTINGS_KEY) ?? '{}') as { lockTimeoutMin?: number }).lockTimeoutMin).toBe(60);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('Cancel keeps the saved value: nothing stored, the field shows it again and other edits stay', async () => {
    const user = await open();
    const before = storedText(SETTINGS_KEY);
    await user.selectOptions(screen.getByLabelText('Theme'), 'light');
    await raiseLock(user, '90');
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(storedText(SETTINGS_KEY)).toBe(before);
    expect(lockField().value).toBe('15');
    expect(screen.getByLabelText<HTMLSelectElement>('Theme').value).toBe('light');
    expect(screen.getByText('Nothing was saved. The lowered options show their saved values again.')).toBeTruthy();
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
    within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }).focus();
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
    expect(within(dialog()).getByText('The invoice would stay in the address bar after reading it, and can stay in browser history.')).toBeTruthy();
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
    expect(within(dialog()).getByText('The Base Sepolia endpoint would be saved to this browser instead of kept for this session only.')).toBeTruthy();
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
    expect(within(dialog()).getByText('Clipboard clearing: from 30 seconds to off. GhostPay would no longer try to clear copied invoice links and other sensitive copies.')).toBeTruthy();
    expect(storedText(SETTINGS_KEY)).toBe(before);
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(clipboard().value).toBe('30');
    expect(storedText(SETTINGS_KEY)).toBe(before);

    await user.selectOptions(clipboard(), '60');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(within(dialog()).getByText('Clipboard clearing: from 30 to 60 seconds. Copied invoice links and other sensitive copies can stay in the clipboard longer.')).toBeTruthy();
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
  const PRIVATE = { transport: 'local-proxy', requireProxy: true, windowBlocks: 1000, endpoints: { '84532': 'http://127.0.0.1:8545' } };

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
    expect(within(box).getByText('Scan transport: from Local proxy on this computer to Direct. Scan providers would see your IP address.')).toBeTruthy();
    expect(within(box).getByText('Require the private path: off. A scan could contact providers directly instead of being blocked.')).toBeTruthy();
    expect(storedText(SCAN_PRIVACY_KEY)).toBe(before);

    await user.click(within(box).getByRole('button', { name: 'Cancel and keep the current settings' }));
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
    expect(JSON.parse(storedText(SCAN_PRIVACY_KEY) ?? '{}')).toMatchObject({ transport: 'direct', requireProxy: false });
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
    expect(within(dialog()).getByText('Fixed scan window: from 1000 blocks to off. Providers learn the exact block ranges you scan.')).toBeTruthy();
    expect(within(dialog()).getByText(/Blur which payments matched: off/)).toBeTruthy();
    windowField.focus();
    await user.keyboard('{Enter}');
    expect(storedText(SCAN_PRIVACY_KEY)).toBe(privacy);
    expect(storedText(SCAN_LANES_KEY)).toBe(lanes);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeNull();
    within(dialog()).getByRole('button', { name: 'Cancel and keep the current settings' }).focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(windowField.value).toBe('1000');
    expect(screen.getByLabelText<HTMLInputElement>(/Blur which payments matched/).checked).toBe(true);
  });
});
