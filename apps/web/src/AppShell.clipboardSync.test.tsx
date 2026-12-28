// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppShell, CORE_ORDER } from './AppShell';
import { CopyButton } from './components/Common';
import { cancelClipboardCleanup } from './lib/clipboardPrivacy';
import { DEFAULT_SETTINGS, SETTINGS_KEY, type Settings } from './lib/settings';
import { renderWith } from './test/render';

const text = 'synthetic private link';
const initial = { ...DEFAULT_SETTINGS, invoiceLinkClipboardDelaySec: 30 } as const;
const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function otherTabSaves(seconds: Settings['invoiceLinkClipboardDelaySec'], notify = true): StorageEvent {
  const oldValue = localStorage.getItem(SETTINGS_KEY);
  const theme = document.documentElement.dataset['theme'] === 'light' ? 'dark' : 'light';
  const newValue = JSON.stringify({ ...initial, theme, invoiceLinkClipboardDelaySec: seconds });
  localStorage.setItem(SETTINGS_KEY, newValue);
  const event = new StorageEvent('storage', { key: SETTINGS_KEY, oldValue, newValue });
  if (notify) act(() => { window.dispatchEvent(event); });
  return event;
}

function shell() {
  const readText = vi.fn(() => Promise.resolve(text));
  const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText, writeText } });
  renderWith(<AppShell profile="lean" order={CORE_ORDER} mainPrelude={<CopyButton label="Copy sample" text={text} />} />);
  const button = screen.getByRole('button', { name: 'Copy sample' });
  const copy = async (): Promise<void> => { await act(async () => { fireEvent.click(button); await Promise.resolve(); }); };
  return { readText, writeText, copy };
}

function useTabOnlyDelay(seconds: 0 | 30): HTMLSelectElement {
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  const select = screen.getByLabelText<HTMLSelectElement>('Clear copied invoice links and other sensitive data');
  fireEvent.change(select, { target: { value: String(seconds) } });
  const denied = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  if (seconds === 0) fireEvent.click(screen.getByRole('button', { name: 'Save the weaker settings' }));
  denied.mockRestore();
  expect(screen.getByText(/these settings apply to this tab only/)).toBeTruthy();
  return select;
}

const advance = async (ms: number): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(initial));
});
afterEach(() => {
  cancelClipboardCleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  if (original === undefined) Reflect.deleteProperty(navigator, 'clipboard');
  else Object.defineProperty(navigator, 'clipboard', original);
});

it('retires the old cleanup even if the other tab restores the same delay before notifications arrive', async () => {
  const { copy, readText, writeText } = shell();
  await copy();
  const off = otherTabSaves(0, false);
  const restored = otherTabSaves(30, false);
  act(() => { window.dispatchEvent(off); window.dispatchEvent(restored); });
  await advance(30_000);
  expect(readText).not.toHaveBeenCalled();
  expect(writeText.mock.calls).toEqual([[text]]);
});

it('honours a changed delay only for later copies and keeps their cleanup across unrelated saves', async () => {
  const { copy, readText, writeText } = shell();
  await copy();
  otherTabSaves(60);
  await advance(60_000);
  expect(readText).not.toHaveBeenCalled();
  await copy();
  otherTabSaves(60);
  await advance(59_999);
  expect(readText).not.toHaveBeenCalled();
  await advance(1);
  expect(writeText.mock.calls).toEqual([[text], [text], ['']]);
});

it('checks for revoked consent while the other tab’s storage event is still queued', async () => {
  const { copy, readText, writeText } = shell();
  await copy();
  otherTabSaves(0, false);
  await advance(30_000);
  expect(readText).not.toHaveBeenCalled();
  expect(writeText.mock.calls).toEqual([[text]]);
});

it('cancels a copy made with the old delay between the other tab’s save and the notification', async () => {
  const { copy, readText, writeText } = shell();
  const off = otherTabSaves(0, false);
  await copy();
  act(() => { window.dispatchEvent(off); });
  await advance(30_000);
  expect(readText).not.toHaveBeenCalled();
  expect(writeText.mock.calls).toEqual([[text]]);
});

it('does not finish a pending comparison after another tab clears settings', async () => {
  const { copy, readText, writeText } = shell();
  let finish!: (value: string) => void;
  readText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
  await copy();
  await advance(30_000);
  expect(readText).toHaveBeenCalledOnce();
  localStorage.clear();
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })); });
  finish(text);
  await advance(0);
  expect(readText).toHaveBeenCalledOnce();
  expect(writeText.mock.calls).toEqual([[text]]);
});

it('drops an activation retry after another tab turns cleanup off', async () => {
  const { copy, readText, writeText } = shell();
  readText.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
  await copy();
  await advance(30_000);
  otherTabSaves(0);
  fireEvent.keyDown(document, { key: 'Tab' });
  await advance(0);
  expect(readText).toHaveBeenCalledOnce();
  expect(writeText.mock.calls).toEqual([[text]]);
});

it('does not rearm a pending copy when the old delay is saved again before the write settles', async () => {
  const { copy, readText, writeText } = shell();
  let finish!: () => void;
  writeText.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  await copy();
  otherTabSaves(0);
  otherTabSaves(30);
  finish();
  await advance(30_000);
  expect(readText).not.toHaveBeenCalled();
  expect(writeText.mock.calls).toEqual([[text]]);
});

it('keeps a deliberate tab-only delay when the browser refuses to save it', async () => {
  localStorage.removeItem(SETTINGS_KEY);
  const { copy, writeText } = shell();
  useTabOnlyDelay(30);
  await copy();
  await advance(30_000);
  expect(writeText.mock.calls).toEqual([[text], ['']]);
});

it('keeps tab-only Off across a theme save, then adopts an actual delay change', async () => {
  const { copy, readText, writeText } = shell();
  const delay = useTabOnlyDelay(0);
  otherTabSaves(30);
  expect(screen.getByLabelText<HTMLSelectElement>('Theme').value).toBe('light');
  expect(delay.value).toBe('0');
  await copy();
  await advance(60_000);
  expect(readText).not.toHaveBeenCalled();
  otherTabSaves(60);
  expect(delay.value).toBe('60');
  await copy();
  await advance(60_000);
  expect(writeText.mock.calls).toEqual([[text], [text], ['']]);
});

it('keeps tab-only cleanup for pending and later copies while other tabs save unrelated changes', async () => {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(DEFAULT_SETTINGS));
  const { copy, writeText } = shell();
  const delay = useTabOnlyDelay(30);
  await copy();
  otherTabSaves(0);
  expect(delay.value).toBe('30');
  await advance(30_000);
  otherTabSaves(0);
  await copy();
  await advance(30_000);
  expect(writeText.mock.calls).toEqual([[text], [''], [text], ['']]);
});

it.each(['before', 'after'] as const)('blocks tab-only cleanup if the saved Off record disappears %s copying without notification', async (when) => {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(DEFAULT_SETTINGS));
  const { copy, readText } = shell();
  useTabOnlyDelay(30);
  if (when === 'before') localStorage.removeItem(SETTINGS_KEY);
  await copy();
  if (when === 'after') localStorage.removeItem(SETTINGS_KEY);
  await advance(30_000);
  expect(readText).not.toHaveBeenCalled();
});

it('blocks a stale tab-only delay when a peer first stores another delay without notification', async () => {
  localStorage.removeItem(SETTINGS_KEY);
  const { copy, readText } = shell();
  useTabOnlyDelay(30);
  otherTabSaves(60, false);
  await copy();
  await advance(60_000);
  expect(readText).not.toHaveBeenCalled();
});

it('keeps cleanup on the first theme save with Off and detects subsequent record removal before a click', async () => {
  localStorage.removeItem(SETTINGS_KEY);
  const { copy, writeText } = shell();
  const delay = useTabOnlyDelay(30);
  otherTabSaves(0);
  expect(delay.value).toBe('30');
  await copy();
  await advance(30_000);
  localStorage.removeItem(SETTINGS_KEY);
  await copy();
  await advance(30_000);
  expect(writeText.mock.calls).toEqual([[text], [''], [text]]);
});

it.each(['remove', 'clear', 'change and restore'] as const)('retires tab-only cleanup and its timer on %s', async (action) => {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(DEFAULT_SETTINGS));
  const { copy, readText, writeText } = shell();
  const delay = useTabOnlyDelay(30);
  await copy();
  if (action === 'change and restore') {
    const change = otherTabSaves(60, false);
    const restore = otherTabSaves(0, false);
    act(() => { window.dispatchEvent(change); window.dispatchEvent(restore); });
  } else {
    const key = action === 'remove' ? SETTINGS_KEY : null;
    const oldValue = key === null ? null : localStorage.getItem(key);
    if (key === null) localStorage.clear();
    else localStorage.removeItem(key);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: null })); });
  }
  expect(delay.value).toBe('0');
  await advance(30_000);
  await copy();
  await advance(30_000);
  expect(readText).not.toHaveBeenCalled();
  expect(writeText.mock.calls).toEqual([[text], [text]]);
});

it.each([0, 60] as const)('copies without using a stale delay after another tab saved %i seconds without notifying this tab', async (seconds) => {
  const { copy, readText, writeText } = shell();
  otherTabSaves(seconds, false);
  await copy();
  await advance(60_000);
  fireEvent.keyDown(document, { key: 'Tab' });
  await advance(0);
  expect(writeText.mock.calls).toEqual([[text]]);
  expect(readText).not.toHaveBeenCalled();
});
