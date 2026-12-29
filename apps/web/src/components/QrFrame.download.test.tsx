// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import * as qr from '../lib/qr';
import * as common from './Common';
import { PART_INTERVAL_MS, QrFrame } from './QrFrame';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const blocked = 'The browser did not start the download. Try again and confirm that the file was saved.';
const saveButton = () => screen.getByRole('button', { name: 'Download SVG' });
function fail(): never { throw new Error('private browser diagnostics'); }

it('keeps the QR and keyboard focus after a blocked save and retries the exact SVG', async () => {
  const user = userEvent.setup();
  const download = vi.spyOn(common, 'downloadText').mockImplementationOnce(fail).mockImplementation(() => undefined);
  const text = 'private-bearer-payload';
  render(<QrFrame kind="bearer" text={text} caption="Invoice" />);
  const image = screen.getByRole('img', { name: 'Invoice' });
  const button = saveButton();
  button.focus();
  await user.keyboard('{Enter}');
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toContain(blocked);
  expect(screen.getByRole('button', { name: 'Download SVG', description: blocked })).toBe(button);
  expect(alert.outerHTML).not.toContain(text);
  expect(document.body.textContent).not.toContain('private browser diagnostics');
  expect(screen.getByRole('img', { name: 'Invoice' })).toBe(image);
  expect(document.activeElement).toBe(button);
  await user.keyboard('{Enter}');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(button.hasAttribute('aria-describedby')).toBe(false);
  const args = ['ghostpay-bearer-qr.svg', qr.qrSvgText(qr.makeQr(text)), 'image/svg+xml'];
  expect(download.mock.calls).toEqual([args, args]);
});

it('distinguishes SVG generation failure from a blocked download and clears either on retry', () => {
  const download = vi.spyOn(common, 'downloadText').mockImplementationOnce(fail).mockImplementation(() => undefined);
  vi.spyOn(qr, 'qrSvgText').mockImplementationOnce(fail);
  render(<QrFrame kind="proof" text="private-proof-data" caption="Receipt" />);
  fireEvent.click(saveButton());
  expect(download).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('QR code unavailable.');
  expect(screen.queryByText(blocked)).toBeNull();
  expect(document.body.textContent).not.toMatch(/private-proof-data|private browser diagnostics/);
  expect(screen.getByRole('img', { name: 'Receipt' })).toBeTruthy();
  fireEvent.click(saveButton());
  expect(screen.getByRole('alert').textContent).toContain(blocked);
  expect(screen.queryByText('QR code unavailable.')).toBeNull();
  fireEvent.click(saveButton());
  expect(download).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps an oversized QR explanation separate from browser download errors', () => {
  const download = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  render(<QrFrame kind="proof" text={'x'.repeat(5000)} caption="Receipt" />);
  fireEvent.click(saveButton());
  expect(screen.getByText(/too long for a QR/)).toBeTruthy();
  expect(download).not.toHaveBeenCalled();
  expect(screen.queryByText(blocked)).toBeNull();
});

it('holds the failed part for retry and drops feedback when the part, payload or export permission changes', () => {
  vi.useFakeTimers();
  const download = vi.spyOn(common, 'downloadText').mockImplementation(fail);
  const { rerender } = render(<QrFrame kind="proof" text="both" chunks={['first', 'second']} caption="Receipt" />);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(saveButton());
  act(() => { vi.advanceTimersByTime(PART_INTERVAL_MS); });
  expect(screen.getByText('Part 1 of 2')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain(blocked);
  fireEvent.click(screen.getByRole('button', { name: 'Next part' }));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(saveButton());
  expect(download).toHaveBeenLastCalledWith('ghostpay-proof-qr.svg', qr.qrSvgText(qr.makeQr('second')), 'image/svg+xml');
  expect(screen.getByRole('alert')).toBeTruthy();
  rerender(<QrFrame kind="proof" text="replacement" caption="Receipt" />);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(saveButton());
  expect(screen.getByRole('alert')).toBeTruthy();
  rerender(<QrFrame kind="proof" text="replacement" caption="Receipt" allowExport={false} />);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Download SVG' })).toBeNull();
  rerender(<QrFrame kind="proof" text="replacement" caption="Receipt" />);
  expect(screen.queryByRole('alert')).toBeNull();
});
