// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLean } from '../AppLean';
import { requestAppLock } from '../lib/appLock';
import { SCAN_PRIVACY_KEY } from '../lib/scanPrivacy';
import { clearSession, generateSession } from '../lib/session';
import { SETTINGS_KEY, clearRpcSessionOnly } from '../lib/settings';
import { renderWith } from '../test/render';

const RPC = 'https://draft.example/';
const LINK = '#gpi=v1.placeholder';

// jsdom has the element without its modal methods. Focus and Escape are covered in a real browser (settings-downgrade-confirm.spec.ts).
const native = (['showModal', 'close'] as const).map((name) => [name, Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)] as const);
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
});
afterAll(() => {
  for (const [name, original] of native) {
    if (original === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, name);
    else Object.defineProperty(HTMLDialogElement.prototype, name, original);
  }
});
beforeEach(() => {
  window.localStorage.clear();
  clearRpcSessionOnly();
  window.history.replaceState(null, '', '/app/');
});
afterEach(() => { vi.restoreAllMocks(); act(() => { clearSession(); }); });

const nav = (name: string): HTMLElement => within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name });
const selected = (): string | null => within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { current: 'page' }).textContent;
const question = (): HTMLElement | null => screen.queryByRole('dialog', { name: 'Leave Settings?' });
const answer = (name: 'Stay here' | 'Discard and leave' | 'Save and leave'): void => { fireEvent.click(within(question()!).getByRole('button', { name })); };
const rpcField = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>('Base Sepolia RPC URL');
const windowField = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>(/Fixed scan window/);
const type = (field: HTMLElement, value: string): void => { fireEvent.change(field, { target: { value } }); };
const entry = (): string => `${(window.history.state as { ghostPayView: string }).ghostPayView} ${window.location.pathname}${window.location.hash}`;
const closingAsks = (): boolean => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

/** Home, then Settings, with `edit` left unsaved. */
function openWith(edit: () => void = () => { type(rpcField(), RPC); }): void {
  renderWith(<AppLean />);
  fireEvent.click(nav('Settings'));
  edit();
}

describe('leaving Settings', () => {
  it('asks nothing without unsaved edits, also after an edit was undone', () => {
    openWith(() => undefined);
    expect(closingAsks()).toBe(false);
    type(rpcField(), RPC);
    type(windowField(), '213');
    expect(closingAsks()).toBe(true);
    type(rpcField(), '');
    expect(closingAsks()).toBe(true);
    type(windowField(), '1000');
    expect(closingAsks()).toBe(false);
    fireEvent.click(nav('Pay'));
    expect(question()).toBeNull();
    expect(selected()).toBe('Pay');
  });

  it('stays with the edits, or discards them, and names no value', () => {
    openWith();
    fireEvent.click(nav('Pay'));
    expect(question()!.textContent).toBe('Leave Settings?You have unsaved settings on this page. Save them before leaving?Stay hereDiscard and leaveSave and leave');
    expect(selected()).toBe('Settings');
    answer('Stay here');
    expect(question()).toBeNull();
    expect(rpcField().value).toBe(RPC);
    expect(entry()).toBe('settings /app/');

    fireEvent.click(nav('Pay'));
    // The browser closes a modal dialog on Escape and then reports it.
    fireEvent(question()!, new Event('close'));
    expect(question()).toBeNull();
    expect(rpcField().value).toBe(RPC);

    fireEvent.click(nav('Pay'));
    answer('Discard and leave');
    expect(selected()).toBe('Pay');
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();
    expect(closingAsks()).toBe(false);
    fireEvent.click(nav('Settings'));
    expect(rpcField().value).toBe('');
  });

  it('asks about Back when the browser still has to report that Escape closed the previous question', async () => {
    openWith();
    fireEvent.click(nav('Pay'));
    const previous = question()! as HTMLDialogElement;
    // On Escape the browser fires cancel, closes the dialog, and queues its close event: Back can come in between.
    fireEvent(previous, new Event('cancel', { cancelable: true }));
    previous.open = false;
    act(() => { window.history.back(); });
    await waitFor(() => { expect(entry()).toBe('home /app/'); });
    fireEvent(previous, new Event('close'));
    expect(question()).not.toBeNull();
    answer('Discard and leave');
    expect(selected()).toBe('Home');
    expect(entry()).toBe('home /app/');
  });

  it('withdraws the question when Back goes on to an earlier entry of Settings', async () => {
    openWith(() => undefined);
    fireEvent.click(nav('Pay'));
    fireEvent.click(nav('Settings'));
    type(rpcField(), RPC);
    act(() => { window.history.back(); });
    await waitFor(() => { expect(question()).not.toBeNull(); });
    act(() => { window.history.back(); });
    await waitFor(() => { expect(question()).toBeNull(); });
    expect(selected()).toBe('Settings');
    expect(entry()).toBe('settings /app/');
    expect(rpcField().value).toBe(RPC);

    // The shown view and the browser's entry still agree, so Forward asks about Pay and leaves to it.
    act(() => { window.history.forward(); });
    await waitFor(() => { expect(question()).not.toBeNull(); });
    answer('Discard and leave');
    expect(selected()).toBe('Pay');
    expect(entry()).toBe('pay /app/');
  });

  it('saves both forms and leaves', () => {
    openWith(() => { type(rpcField(), RPC); type(windowField(), '2000'); });
    fireEvent.click(nav('Pay'));
    answer('Save and leave');
    expect(selected()).toBe('Pay');
    expect(window.localStorage.getItem(SETTINGS_KEY)).toContain(RPC);
    expect(window.localStorage.getItem(SCAN_PRIVACY_KEY)).toContain('2000');
  });

  it('stays at a rejected field, and at a save that was not stored', () => {
    openWith(() => { type(rpcField(), 'http://bad.example'); });
    fireEvent.click(nav('Pay'));
    answer('Save and leave');
    expect(selected()).toBe('Settings');
    expect(document.activeElement).toBe(rpcField());
    expect(rpcField().getAttribute('aria-invalid')).toBe('true');

    type(rpcField(), RPC);
    fireEvent.click(nav('Pay'));
    const denied = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
    answer('Save and leave');
    expect(selected()).toBe('Settings');
    expect(screen.getByText(/these settings apply to this tab only/)).toBeTruthy();

    // Scan options are not applied to the tab: they stay unsaved, and the next attempt asks again.
    type(windowField(), '2000');
    fireEvent.click(nav('Pay'));
    answer('Save and leave');
    denied.mockRestore();
    expect(selected()).toBe('Settings');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save scan privacy' }));
    fireEvent.click(nav('Pay'));
    expect(question()).not.toBeNull();
  });

  it('stays when another tab saved first, before or while the question is open', () => {
    openWith();
    fireEvent.click(nav('Pay'));
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'light' }));
    answer('Save and leave');
    expect(selected()).toBe('Settings');
    expect(screen.getByText(/Settings changed in another tab/)).toBeTruthy();
    expect(window.localStorage.getItem(SETTINGS_KEY)).not.toContain('draft.example');

    fireEvent.click(nav('Pay'));
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'dark' }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    expect(question()).toBeNull();
    expect(selected()).toBe('Settings');

    type(windowField(), '2000');
    const elsewhere = JSON.stringify({ windowBlocks: 320 });
    window.localStorage.setItem(SCAN_PRIVACY_KEY, elsewhere);
    fireEvent.click(nav('Pay'));
    answer('Save and leave');
    expect(selected()).toBe('Settings');
    expect(window.localStorage.getItem(SCAN_PRIVACY_KEY)).toBe(elsewhere);
  });

  it('never skips the confirmation of a weaker setting, in either form', () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'tor-browser', requireProxy: true }));
    const scan = window.localStorage.getItem(SCAN_PRIVACY_KEY);
    openWith(() => { type(screen.getByLabelText('Idle lock after minutes without activity'), '60'); });
    const weaker = (): HTMLElement => screen.getByRole('alertdialog', { name: 'Confirm weaker privacy settings' });
    for (let attempt = 0; attempt < 2; attempt++) {
      fireEvent.click(nav('Pay'));
      answer('Save and leave');
      expect(selected()).toBe('Settings');
      expect(document.activeElement).toBe(within(weaker()).getByRole('button', { name: 'Cancel and keep the current settings' }));
      expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();
    }
    fireEvent.click(within(weaker()).getByRole('button', { name: 'Cancel and keep the current settings' }));
    expect(closingAsks()).toBe(false);

    type(screen.getByLabelText('Scan transport'), 'direct');
    fireEvent.click(nav('Pay'));
    answer('Save and leave');
    expect(selected()).toBe('Settings');
    expect(weaker()).toBeTruthy();
    expect(window.localStorage.getItem(SCAN_PRIVACY_KEY)).toBe(scan);
  });

  it('keeps address, entry and view in step when Back or Forward is refused, and then accepts it', async () => {
    renderWith(<AppLean />);
    fireEvent.click(nav('Create invoice'));
    fireEvent.click(nav('Settings'));
    fireEvent.click(nav('Pay'));
    act(() => { window.history.back(); });
    await waitFor(() => { expect(selected()).toBe('Settings'); });
    type(rpcField(), RPC);

    const length = window.history.length;
    for (const move of [() => { window.history.back(); }, () => { window.history.forward(); }, () => { window.history.go(-2); }]) {
      act(move);
      await waitFor(() => { expect(question()).not.toBeNull(); });
      expect(selected()).toBe('Settings');
      answer('Stay here');
      await waitFor(() => { expect(entry()).toBe('settings /app/'); });
      expect(rpcField().value).toBe(RPC);
    }
    // Back, then Forward again without an answer: nothing is left to ask.
    act(() => { window.history.back(); });
    await waitFor(() => { expect(question()).not.toBeNull(); });
    act(() => { window.history.forward(); });
    await waitFor(() => { expect(question()).toBeNull(); });
    expect(entry()).toBe('settings /app/');

    act(() => { window.history.back(); });
    await waitFor(() => { expect(question()).not.toBeNull(); });
    answer('Discard and leave');
    expect(selected()).toBe('Create invoice');
    expect(entry()).toBe('create /app/');
    act(() => { window.history.go(2); });
    await waitFor(() => { expect(selected()).toBe('Pay'); });
    expect(window.history.length).toBe(length);
  });

  it('asks before an incoming invoice link replaces Settings, and keeps a refused link nowhere', async () => {
    openWith();
    act(() => { window.location.hash = LINK; });
    await waitFor(() => { expect(question()).not.toBeNull(); });
    expect(window.location.hash).toBe('');
    answer('Stay here');
    await waitFor(() => { expect(window.history.state).toEqual({ ghostPayView: 'settings', ghostPayStep: 1 }); });
    act(() => { window.history.forward(); });
    await waitFor(() => { expect(window.history.state).toEqual({ ghostPayView: 'settings', ghostPayStep: 2 }); });
    expect(question()).toBeNull();
    expect(rpcField().value).toBe(RPC);

    act(() => { window.location.hash = LINK; });
    await waitFor(() => { expect(question()).not.toBeNull(); });
    answer('Discard and leave');
    expect(selected()).toBe('Pay');
    expect(entry()).toBe('pay /app/');
  });

  it.each(['keys loaded', 'no keys'])('closes on an app lock without saving or waiting (%s)', async (keys) => {
    openWith();
    if (keys === 'keys loaded') act(() => { generateSession(); });
    act(() => { window.history.back(); });
    await waitFor(() => { expect(question()).not.toBeNull(); });
    const save = within(question()!).getByRole('button', { name: 'Save and leave' });
    act(() => {
      requestAppLock();
      // A click that was already on its way finds nothing to answer.
      fireEvent.click(save);
    });
    expect(question()).toBeNull();
    expect(selected()).toBe(keys === 'keys loaded' ? 'Seller keys' : 'Settings');
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();
    await waitFor(() => { expect(entry()).toBe('settings /app/'); });
    // Without keys nothing hides Settings: the edits are still there.
    if (keys === 'no keys') expect(rpcField().value).toBe(RPC);
  });

  it('closes on a key wipe without saving', () => {
    openWith();
    act(() => { generateSession(); });
    fireEvent.click(nav('Pay'));
    act(() => { clearSession(); });
    expect(question()).toBeNull();
    expect(selected()).toBe('Settings');
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();
  });
});
