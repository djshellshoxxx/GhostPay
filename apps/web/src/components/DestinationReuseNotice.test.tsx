// @vitest-environment jsdom
// Shared-core retention (AGENTS.md owner clarification: "address reuse warnings"): every destination advisory the
// Pay and Sweep forms can raise renders its own warning text in a polite live region, and none renders without one.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SOURCE_CATALOG, type MessageKey } from '../i18n/catalog';
import { DestinationReuseNotice, type DestinationAdvice } from './DestinationReuseNotice';

afterEach(cleanup);

const EXPECTED: Readonly<Record<DestinationAdvice, { key: MessageKey; kind: 'warn' | 'info' }>> = {
  'same-invoice': { key: 'reuse.sameInvoice', kind: 'warn' },
  'different-invoice': { key: 'reuse.differentInvoice', kind: 'warn' },
  'repeat-sweep': { key: 'reuse.sweep', kind: 'warn' },
  'other-profile-sweep': { key: 'reuse.sweepOtherProfile', kind: 'warn' },
  'own-payment': { key: 'reuse.ownPayment', kind: 'warn' },
  unavailable: { key: 'reuse.unavailable', kind: 'warn' },
  'wallet-changed': { key: 'reuse.walletChanged', kind: 'info' },
};

describe('DestinationReuseNotice', () => {
  it('renders the specific address-reuse warning for every advisory in a polite live region', () => {
    for (const [notice, { key }] of Object.entries(EXPECTED) as [DestinationAdvice, (typeof EXPECTED)[DestinationAdvice]][]) {
      const { container, unmount } = render(<DestinationReuseNotice notice={notice} />);
      const text = SOURCE_CATALOG.messages[key] ?? '';
      expect(text.length, key).toBeGreaterThan(20);
      expect(screen.getByText(text), notice).toBeTruthy();
      expect(container.firstElementChild?.getAttribute('aria-live'), notice).toBe('polite');
      unmount();
    }
  });

  it('keeps the live region mounted but empty when there is no advisory', () => {
    const { container } = render(<DestinationReuseNotice notice={undefined} />);
    expect(container.firstElementChild?.getAttribute('aria-live')).toBe('polite');
    expect(container.textContent).toBe('');
  });

  it('marks linkability warnings as warnings and only the wallet-change notice as information', () => {
    for (const [notice, { kind }] of Object.entries(EXPECTED) as [DestinationAdvice, (typeof EXPECTED)[DestinationAdvice]][]) {
      const { container, unmount } = render(<DestinationReuseNotice notice={notice} />);
      const html = container.innerHTML;
      expect(html, notice).toContain(`notice-${kind}`);
      expect(html, notice).not.toContain(`notice-${kind === 'warn' ? 'info' : 'warn'}`);
      unmount();
    }
  });
});
