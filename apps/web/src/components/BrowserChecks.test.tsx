// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserChecks } from './BrowserChecks';
import { runBrowserChecks } from '../lib/browserChecks';
import type { BrowserCheck } from '../lib/browserChecks';

vi.mock('../lib/browserChecks', () => ({
  browserCheckEnvironment: () => ({ secureContext: true, probeKey: 'test' }),
  runBrowserChecks: vi.fn(),
}));

const passing: readonly BrowserCheck[] = [
  { id: 'secure', status: 'pass' },
  { id: 'digest', status: 'pass' },
  { id: 'storage', status: 'pass' },
  { id: 'indexeddb', status: 'pass' },
  { id: 'locks', status: 'pass' },
];
const failing: readonly BrowserCheck[] = [
  { id: 'secure', status: 'pass' },
  { id: 'digest', status: 'fail' },
  { id: 'storage', status: 'unavailable' },
  { id: 'indexeddb', status: 'pass' },
  { id: 'locks', status: 'pass' },
];
const check = vi.mocked(runBrowserChecks);

beforeEach(() => { check.mockReset(); check.mockResolvedValue(passing); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('shared mobile-friendly self-check footer', () => {
  it('reports local capabilities in an expandable region with explicit integrity limitations', async () => {
    render(<BrowserChecks />);
    const region = screen.getByRole('region', { name: 'Browser self-checks' });
    await waitFor(() => { expect(region.textContent).toContain('All browser capability checks passed'); });
    fireEvent.click(screen.getByText(/Browser self-checks:/));
    expect(region.textContent).toContain('WebCrypto SHA-256 known-answer test');
    expect(region.textContent).toContain('not an independent verification');
    expect(region.textContent).toContain('Temporary browser database (IndexedDB) round trip');
    expect(region.textContent).toContain('Browser tab coordination (Web Locks)');
    expect(region.querySelectorAll('li')).toHaveLength(5);
    // Passing checks carry no unsupported-capability explanation.
    expect(region.querySelectorAll('.browser-checks-explain')).toHaveLength(0);
  });

  it('labels failed and unavailable results in text and explains each unsupported capability', async () => {
    check.mockResolvedValue([
      { id: 'secure', status: 'fail' },
      { id: 'digest', status: 'unavailable' },
      { id: 'storage', status: 'fail' },
      { id: 'indexeddb', status: 'fail' },
      { id: 'locks', status: 'pass' },
    ]);
    render(<BrowserChecks />);
    const region = screen.getByRole('region', { name: 'Browser self-checks' });
    await waitFor(() => { expect(region.querySelectorAll('li')).toHaveLength(5); });
    const [secure, digest, storage, indexedDb] = [...region.querySelectorAll('li')];
    expect(secure?.querySelector('strong')?.textContent).toBe('Failed');
    expect(secure?.querySelector('strong')?.getAttribute('data-result')).toBe('fail');
    expect(secure?.textContent).toContain('not in a secure context');
    expect(digest?.querySelector('strong')?.textContent).toBe('Unavailable');
    expect(digest?.querySelector('strong')?.getAttribute('data-result')).toBe('unavailable');
    expect(digest?.textContent).toContain('WebCrypto is not available');
    expect(storage?.textContent).toContain('did not return or remove the test value');
    expect(indexedDb?.querySelector('strong')?.textContent).toBe('Failed');
    expect(indexedDb?.textContent).toContain('did not store, return or delete the test record correctly');
    expect(region.querySelectorAll('.browser-checks-explain')).toHaveLength(4);
    // Each explanation is attached to its result for assistive technology.
    for (const item of [secure, digest, storage, indexedDb]) {
      const describedBy = item?.querySelector('strong')?.getAttribute('aria-describedby') ?? '';
      expect(describedBy).not.toBe('');
      expect(document.getElementById(describedBy)?.textContent).not.toBe('');
    }
  });

  it('explains unavailable secure-context reporting and refused storage distinctly from failures', async () => {
    check.mockResolvedValue([
      { id: 'secure', status: 'unavailable' },
      { id: 'digest', status: 'fail' },
      { id: 'storage', status: 'unavailable' },
      { id: 'indexeddb', status: 'unavailable' },
      { id: 'locks', status: 'pass' },
    ]);
    render(<BrowserChecks />);
    const region = screen.getByRole('region', { name: 'Browser self-checks' });
    await waitFor(() => { expect(region.querySelectorAll('li')).toHaveLength(5); });
    const [secure, digest, storage, indexedDb] = [...region.querySelectorAll('li')];
    expect(secure?.textContent).toContain('does not report whether this page is in a secure context');
    expect(digest?.textContent).toContain('returned a wrong result or an error');
    expect(storage?.textContent).toContain('is not keeping site storage between visits');
    expect(storage?.textContent).toContain('Export your backup before you close the tab');
    expect(storage?.textContent).not.toContain('Allow site storage');
    expect(indexedDb?.querySelector('strong')?.textContent).toBe('Unavailable');
    expect(indexedDb?.textContent).toContain('is not keeping its site database (IndexedDB) between visits');
    expect(indexedDb?.textContent).toContain('Export your backup before you close the tab');
    expect(region.textContent).toContain('Check browser capabilities');
  });

  it.each([
    { status: 'unavailable', result: 'Unavailable', explanation: 'Web Locks are unavailable' },
    { status: 'fail', result: 'Failed', explanation: 'did not acquire and release the temporary Web Lock correctly' },
  ] as const)('shows attention and an accessible explanation when only Web Locks are $status', async ({ status, result, explanation }) => {
    check.mockResolvedValue(passing.map((item) => item.id === 'locks' ? { ...item, status } : item));
    render(<BrowserChecks />);
    const region = screen.getByRole('region', { name: 'Browser self-checks' });
    await waitFor(() => { expect(region.textContent).toContain('Check browser capabilities'); });
    expect(region.textContent).not.toContain('All browser capability checks passed');
    expect(region.querySelectorAll('li')).toHaveLength(5);
    expect(region.querySelectorAll('strong[data-result="pass"]')).toHaveLength(4);
    const locks = screen.getByText('Browser tab coordination (Web Locks)').closest('li');
    const outcome = locks?.querySelector('strong');
    expect(outcome?.textContent).toBe(result);
    expect(outcome?.getAttribute('data-result')).toBe(status);
    expect(locks?.textContent).toContain(explanation);
    expect(locks?.textContent).toContain('wallet transaction requests');
    expect(locks?.textContent).toContain('backups and any pending transaction hashes');
    const describedBy = outcome?.getAttribute('aria-describedby') ?? '';
    expect(describedBy).not.toBe('');
    expect(document.getElementById(describedBy)?.textContent).toContain(explanation);
    expect(region.querySelectorAll('.browser-checks-explain')).toHaveLength(1);
  });

  it('shows attention when one check fails without exposing diagnostic exceptions', async () => {
    check.mockResolvedValue(failing);
    render(<BrowserChecks />);
    await waitFor(() => { expect(screen.getByRole('region', { name: 'Browser self-checks' }).textContent).toContain('Check browser capabilities'); });
  });

  it('discards results of an older check finishing after the foreground refresh', async () => {
    let finishOld: ((value: readonly BrowserCheck[]) => void) | undefined;
    check.mockImplementationOnce(() => new Promise<readonly BrowserCheck[]>((resolve) => { finishOld = resolve; }));
    check.mockResolvedValueOnce(failing);
    render(<BrowserChecks />);
    await act(async () => { fireEvent.focus(window); await Promise.resolve(); });
    await waitFor(() => { expect(screen.getByRole('region', { name: 'Browser self-checks' }).textContent).toContain('Check browser capabilities'); });
    await act(async () => { finishOld?.(passing); await Promise.resolve(); });
    expect(screen.getByRole('region', { name: 'Browser self-checks' }).textContent).toContain('Check browser capabilities');
  });
});
