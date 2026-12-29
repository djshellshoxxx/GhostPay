// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_TRANSLATOR } from '../i18n/context';
import { runBrowserChecks, type BrowserCheck } from '../lib/browserChecks';
import { clearSession } from '../lib/session';
import { renderApp, setHash } from '../test/render';
import { BrowserChecks } from './BrowserChecks';
import { BrowserStorage } from './BrowserStorage';
import { ErrorBoundary } from './ErrorBoundary';
import { PaymentRequestDownload } from './PaymentRequestDownload';

vi.mock('../lib/browserChecks', () => ({
  browserCheckEnvironment: () => ({ secureContext: true, probeKey: 'test' }),
  runBrowserChecks: vi.fn(),
}));

const mockRunChecks = vi.mocked(runBrowserChecks);
const t = SOURCE_TRANSLATOR.t;

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  setHash('');
  mockRunChecks.mockReset();
  mockRunChecks.mockResolvedValue([
    { id: 'secure', status: 'pass' },
    { id: 'digest', status: 'pass' },
    { id: 'storage', status: 'pass' },
    { id: 'indexeddb', status: 'pass' },
    { id: 'locks', status: 'pass' },
  ]);
});

afterEach(() => {
  cleanup();
  delete (navigator as unknown as Record<string, unknown>).storage;
  vi.restoreAllMocks();
});

function Explode(): ReactNode {
  throw new Error('render failure');
}

describe('status, error, and control accessibility', () => {
  it('moves focus into ErrorPanel on render error', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <ErrorBoundary onBack={() => undefined}>
        <Explode />
      </ErrorBoundary>,
    );
    const panel = screen.getByRole('region', { name: t('errorBoundary.title') });
    expect(panel.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(panel);
  });

  it('renders BrowserStorage checking state with role="status", unique heading IDs, and aria-busy inside .actions when requesting', async () => {
    const resolvePersisted: ((value: boolean) => void)[] = [];
    let resolvePersist: ((value: boolean) => void) | undefined;
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        persisted: vi.fn()
          .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolvePersisted.push(resolve); }))
          .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolvePersisted.push(resolve); }))
          .mockResolvedValue(false),
        persist: vi.fn(() => new Promise<boolean>((resolve) => { resolvePersist = resolve; })),
        estimate: vi.fn(() => Promise.resolve({ usage: 10, quota: 1_000 })),
      },
    });

    const { container } = render(
      <>
        <BrowserStorage />
        <BrowserStorage nested />
      </>,
    );

    const sections = [...container.querySelectorAll('[data-testid="backup-storage"]')];
    expect(sections).toHaveLength(2);
    const labelledByIds = sections.map((section) => section.getAttribute('aria-labelledby'));
    expect(new Set(labelledByIds).size).toBe(2);
    for (const id of labelledByIds) {
      expect(id).toBeTruthy();
      expect(container.querySelectorAll(`[id="${id ?? ''}"]`)).toHaveLength(1);
    }

    const initialStatuses = within(sections[0] as HTMLElement).getAllByRole('status');
    expect(initialStatuses[0]?.textContent).toBe(t('backup.storage.checking'));

    await act(async () => {
      for (const resolve of resolvePersisted) resolve(false);
      await Promise.resolve();
    });

    const requestButton = await within(sections[0] as HTMLElement).findByRole('button', { name: t('backup.storage.request') });
    expect(requestButton.closest('.actions')).toBeTruthy();
    expect(requestButton.getAttribute('aria-busy')).toBe('false');
    expect(document.getElementById(requestButton.getAttribute('aria-describedby') ?? '')?.textContent).toBe(t('backup.storage.requestHint'));

    fireEvent.click(requestButton);
    expect(requestButton.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolvePersist?.(false);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(requestButton.getAttribute('aria-busy')).toBe('false');
    });
  });

  it('sets aria-busy and renders loading status inside BrowserChecks details while pending', async () => {
    let resolveChecks: ((checks: readonly BrowserCheck[]) => void) | undefined;
    mockRunChecks.mockImplementationOnce(
      () => new Promise<readonly BrowserCheck[]>((resolve) => { resolveChecks = resolve; }),
    );

    const { container } = render(<BrowserChecks />);
    const details = container.querySelector('details');
    expect(details?.getAttribute('aria-busy')).toBe('true');
    const pendingStatus = within(details as HTMLElement).getByRole('status');
    expect(pendingStatus.textContent).toBe(t('app.checks.running'));
    expect(pendingStatus.classList.contains('hint')).toBe(true);

    await act(async () => {
      resolveChecks?.([
        { id: 'secure', status: 'pass' },
        { id: 'digest', status: 'pass' },
        { id: 'storage', status: 'pass' },
        { id: 'indexeddb', status: 'pass' },
        { id: 'locks', status: 'pass' },
      ]);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(details?.getAttribute('aria-busy')).toBe('false');
    });
    expect(within(details as HTMLElement).queryByRole('status')).toBeNull();
    expect(details?.querySelectorAll('li')).toHaveLength(5);
  });

  it('renders SetupStatus restore control as a secondary .btn button', () => {
    renderApp();
    const setupRegion = screen.getByRole('region', { name: t('home.setup.title') });
    const restoreButton = within(setupRegion).getByRole('button', { name: t('home.setup.restore') });
    expect(restoreButton.classList.contains('btn')).toBe(true);
    expect(restoreButton.classList.contains('link-btn')).toBe(false);
    expect(restoreButton.classList.contains('btn-primary')).toBe(false);
  });

  it('wraps PaymentRequestDownload button in .actions and keeps hint linkage', () => {
    render(<PaymentRequestDownload fragment="#gpi=v1.e30" />);
    const button = screen.getByRole('button', { name: t('requestFile.download') });
    const wrapper = button.parentElement;
    expect(wrapper?.tagName).toBe('DIV');
    expect(wrapper?.classList.contains('actions')).toBe(true);
    const describedBy = button.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(describedBy)?.textContent).toBe(t('requestFile.downloadHint'));
  });
});
