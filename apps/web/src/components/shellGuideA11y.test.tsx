// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivacyProvider, resetPrivacyModeForTests } from '../lib/privacyMode';
import { useInvoicePreviewRetention } from '../lib/useInvoicePreviewRetention';
import { renderWith } from '../test/render';
import { FeeSummary } from './FeeSummary';
import { DownloadInvoiceLink } from './InvoiceSharing';
import { MetadataRetentionControls } from './MetadataRetentionControls';
import { PrivacyControls } from './PrivacyControls';
import { QrView } from './QrView';

const readText = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

function RetentionFixture() {
  const [preview, setPreview] = useState<object | undefined>({});
  useInvoicePreviewRetention(preview, () => { setPreview(undefined); });
  return <MetadataRetentionControls />;
}

beforeEach(() => {
  localStorage.clear();
  resetPrivacyModeForTests();
});

afterEach(() => {
  cleanup();
  resetPrivacyModeForTests();
  vi.restoreAllMocks();
});

describe('shell and guide accessibility / CSS token regressions', () => {
  it('FeeSummary exposes table-wrap as a keyboard-focusable region', () => {
    const { container } = renderWith(<FeeSummary />);
    const wrap = container.querySelector('.table-wrap');
    expect(wrap).not.toBeNull();
    expect(wrap?.getAttribute('role')).toBe('region');
    expect(wrap?.getAttribute('tabindex')).toBe('0');
    expect(wrap?.getAttribute('aria-label')).toBe('Checkout by network');
    expect(screen.getByRole('region', { name: 'Checkout by network' })).toBe(wrap);
  });

  it('MetadataRetentionControls places confirm and cancel buttons inside .actions', () => {
    render(<RetentionFixture />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview screen-data cleanup' }));
    const confirmBtn = screen.getByRole('button', { name: 'Clear previewed screen data' });
    const cancelBtn = screen.getByRole('button', { name: 'Cancel cleanup' });
    const actions = confirmBtn.closest('.actions');
    expect(actions).not.toBeNull();
    expect(cancelBtn.closest('.actions')).toBe(actions);
  });

  it('PrivacyControls places Reveal/Hide button inside .actions', () => {
    render(
      <PrivacyProvider enabled scope="a11y-test">
        <PrivacyControls />
      </PrivacyProvider>,
    );
    const revealBtn = screen.getByRole('button', { name: 'Reveal details for 30 seconds' });
    expect(revealBtn.closest('.actions')).not.toBeNull();
    fireEvent.click(revealBtn);
    const hideBtn = screen.getByRole('button', { name: /Hide sensitive details/ });
    expect(hideBtn.closest('.actions')).not.toBeNull();
  });

  it('DownloadInvoiceLink clears a prior download error when link changes', () => {
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('synthetic download failure');
    });
    const view = render(<DownloadInvoiceLink link="https://app.test/#first" />);
    fireEvent.click(screen.getByRole('button', { name: 'Download invoice link (.txt)' }));
    expect(screen.getByRole('alert')).toBeTruthy();
    view.rerender(<DownloadInvoiceLink link="https://app.test/#second" />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('QrView wraps the non-bare Download SVG button inside .actions', () => {
    render(<QrView text="https://example.test/invoice" caption="Invoice QR" />);
    const downloadBtn = screen.getByRole('button', { name: 'Download QR (SVG)' });
    expect(downloadBtn.closest('.actions')).not.toBeNull();
  });

  it('help.css uses --focus for focus-visible outlines and 44px touch targets for .skip and .site-nav a', () => {
    const css = readText('../../public/help.css');
    expect(css).toMatch(/a:focus-visible,\s*\[tabindex\]:focus-visible\s*\{[^}]*var\(--focus\)/);
    expect(css).toMatch(/\.skip\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.skip:focus-visible\s*\{[^}]*var\(--focus\)/);
    expect(css).toMatch(/\.site-nav a\s*\{[^}]*min-width:\s*44px/);
    expect(css).toMatch(/summary:focus-visible\s*\{[^}]*var\(--focus\)/);
    expect(css).toMatch(/\.table-wrap:focus-visible\s*\{[^}]*var\(--focus\)/);
  });

  it('walletDisclosure.css uses design tokens instead of literal px sizes or light-dark()', () => {
    const css = readText('../styles/walletDisclosure.css');
    expect(css).toContain('var(--space-4)');
    expect(css).toContain('var(--space-6)');
    expect(css).toContain('var(--border-width)');
    expect(css).toContain('var(--radius-control)');
    expect(css).toContain('var(--space-3)');
    expect(css).toContain('var(--space-5)');
    expect(css).toContain('var(--target-min)');
    expect(css).not.toMatch(/\dpx\b/);
    expect(css).not.toMatch(/light-dark\(/);
  });
});
