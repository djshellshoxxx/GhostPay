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
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  fireEvent.change(screen.getByLabelText('Clear copied invoice links and other sensitive data'), { target: { value: '30' } });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  expect(screen.getByText(/these settings apply to this tab only/)).toBeTruthy();
  await copy();
  await advance(30_000);
  expect(writeText.mock.calls).toEqual([[text], ['']]);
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
