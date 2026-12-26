// @vitest-environment jsdom
import axe from 'axe-core';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PrivacyProvider, resetPrivacyModeForTests } from '../lib/privacyMode';
import type { AssetResolver } from '../lib/activity';
import { ACCOUNT, DIGEST, SELLER, SEPOLIA, TX, validAttempt, validRecord } from '../lib/activity/testkit.testutil';
import { ActivityHistory } from './ActivityHistory';

const TX_2 = `0x${'aa'.repeat(32)}`;
const ATTEMPT_1_ID = '123e4567-e89b-12d3-a456-426614174000';
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const HOSTILE_SYMBOL = 'US\u202eDC';
const ARABIC_MULTILINE_MEMO = 'شكراً لكم على الدفع - 100\nInvoice #12 (final).';
const CONTROL_MEMO = 'pay \u202eevil\u202c memo';

function holders(root: Node, needle: string): Element[] {
  const found: Element[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if ((node.nodeValue ?? '').includes(needle) && node.parentElement !== null) found.push(node.parentElement);
  }
  return found;
}

function assertLiveRegionsRedacted(root: HTMLElement, forbidden: readonly string[]): void {
  const regions = root.querySelectorAll('[role="status"], [role="alert"], [aria-live]');
  for (const region of regions) {
    const text = region.textContent ?? '';
    for (const secret of forbidden) {
      expect(text, `live region leaked "${secret}"`).not.toContain(secret);
    }
    // No hex hash or Ethereum address may ever appear inside any live region
    expect(text).not.toMatch(/0x[0-9a-f]{16,}/i);
  }
}

beforeEach(() => {
  resetPrivacyModeForTests();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  resetPrivacyModeForTests();
});

describe('ActivityHistory accessibility, keyboard flow, bidi isolation, and live-region redaction', () => {
  it('passes axe-core checks in both unmasked and masked states', async () => {
    const rec = validRecord({
      transactionHash: TX,
      invoiceDigest: DIGEST,
      asset: 'native',
      amountMinorUnits: '1000000123456789012',
    });
    const att = validAttempt({ id: ATTEMPT_1_ID, hash: TX_2 });

    const { container, rerender } = render(
      <PrivacyProvider enabled={false} scope="a11y-1">
        <ActivityHistory
          scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
          incomingRecords={[rec]}
          outgoingAttempts={[att]}
          memos={new Map([[rec.id, ARABIC_MULTILINE_MEMO]])}
        />
      </PrivacyProvider>,
    );

    const unmaskedResults = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(unmaskedResults.violations).toEqual([]);

    rerender(
      <PrivacyProvider enabled scope="a11y-2">
        <ActivityHistory
          scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
          incomingRecords={[rec]}
          outgoingAttempts={[att]}
          memos={new Map([[rec.id, ARABIC_MULTILINE_MEMO]])}
        />
      </PrivacyProvider>,
    );

    const maskedResults = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(maskedResults.violations).toEqual([]);
  });

  it('supports keyboard navigation across filter controls and toggles Exact amount via keyboard with unique per-row accessible names', async () => {
    const user = userEvent.setup();
    const rec1 = validRecord({
      transactionHash: TX,
      blockTimestamp: '1700000200',
      asset: 'native',
      amountMinorUnits: '1000000123456789012',
    });
    const rec2 = validRecord({
      transactionHash: TX_2,
      blockTimestamp: '1700000100',
      logIndex: 4,
      asset: 'native',
      amountMinorUnits: '2000000987654321098',
    });

    render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, chainId: SEPOLIA }}
        incomingRecords={[rec1, rec2]}
      />,
    );

    // Every lossy row's Exact amount button MUST have a unique accessible name
    const exactButtons = screen.getAllByRole('button', { name: /^Exact amount/i });
    expect(exactButtons).toHaveLength(2);
    const computedNames = exactButtons.map((btn) => {
      const ids = (btn.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
      return ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    });
    expect(new Set(computedNames).size).toBe(2);

    // Keyboard tab order reaches Direction, Status, Sort, Search, and Exact amount button
    const direction = screen.getByLabelText(/^Direction$/i);
    direction.focus();
    expect(document.activeElement).toBe(direction);

    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText(/^Status$/i));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText(/^Sort order$/i));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText(/Search by transaction hash or invoice digest/i));

    // Focus Exact amount button and activate via Enter key
    exactButtons[0]?.focus();
    expect(document.activeElement).toBe(exactButtons[0]);
    await user.keyboard('{Enter}');
    expect(exactButtons[0]?.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('1.000000123456789012')).toBeTruthy();
  });

  it('isolates untrusted token symbols and multi-line/bidi-control memos in <bdi dir="auto"> with visible indicators outside isolates', () => {
    const hostileAssets: AssetResolver = () => ({ symbol: HOSTILE_SYMBOL, decimals: 6 });
    const rec1 = validRecord({
      transactionHash: TX,
      blockTimestamp: '1700000200',
      amountMinorUnits: '2500000',
    });
    const rec2 = validRecord({
      transactionHash: TX_2,
      blockTimestamp: '1700000100',
      logIndex: 4,
      amountMinorUnits: '3500000',
    });

    const { container } = render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, chainId: SEPOLIA }}
        incomingRecords={[rec1, rec2]}
        assets={hostileAssets}
        memos={new Map([
          [rec1.id, ARABIC_MULTILINE_MEMO],
          [rec2.id, CONTROL_MEMO],
        ])}
      />,
    );

    // Zero raw bidi control characters anywhere in rendered DOM
    expect(container.textContent ?? '').not.toMatch(BIDI_CONTROLS);

    // Untrusted symbol is sanitized with visible code point inside <bdi dir="auto">
    const symbolHolders = holders(container, 'U+202E');
    expect(symbolHolders.length).toBeGreaterThanOrEqual(2);
    for (const el of symbolHolders) {
      expect(el.tagName).toBe('BDI');
      expect(el.getAttribute('dir')).toBe('auto');
      expect(el.children.length).toBe(0);
    }

    // Visible untrusted-symbol indicator sits OUTSIDE <bdi>
    const symbolBadges = screen.getAllByText(/Untrusted symbol/i);
    expect(symbolBadges.length).toBeGreaterThanOrEqual(2);
    for (const badge of symbolBadges) {
      expect(badge.closest('bdi')).toBeNull();
    }

    // Multi-line Arabic + English memo renders each line in its own <bdi dir="auto">
    const arabicHolders = holders(container, 'شكراً');
    const englishHolders = holders(container, 'Invoice #12');
    expect(arabicHolders.map((h) => h.tagName)).toEqual(['BDI']);
    expect(englishHolders.map((h) => h.tagName)).toEqual(['BDI']);
    expect(arabicHolders[0]).not.toBe(englishHolders[0]);
    expect(arabicHolders[0]?.getAttribute('dir')).toBe('auto');
    expect(englishHolders[0]?.getAttribute('dir')).toBe('auto');

    // Control-character memo warning stays outside the <bdi> isolate
    const controlMemoHolders = holders(container, 'evil');
    expect(controlMemoHolders.map((h) => h.tagName)).toEqual(['BDI']);
    const memoWarning = screen.getByText(/Special or mixed-script characters made visible/i);
    expect(memoWarning.closest('bdi')).toBeNull();
  });

  it('never leaks amounts, hashes, addresses, or memos into role="status", role="alert", or aria-live regions', () => {
    const rec = validRecord({
      transactionHash: TX,
      invoiceDigest: DIGEST,
      amountMinorUnits: '42990000', // 42.99 USDC
    });
    const att = validAttempt({ id: ATTEMPT_1_ID, hash: TX_2 });
    const forbidden = [TX, TX_2, DIGEST, ACCOUNT, SELLER, '42.99', '42990000', 'USDC', ARABIC_MULTILINE_MEMO];

    const { container } = render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
        incomingRecords={[rec]}
        outgoingAttempts={[att]}
        memos={new Map([[rec.id, ARABIC_MULTILINE_MEMO]])}
      />,
    );

    assertLiveRegionsRedacted(container, forbidden);

    // Trigger text-too-long error containing a tx hash + address -> alert MUST NOT echo it
    const search = screen.getByLabelText(/Search by transaction hash or invoice digest/i);
    fireEvent.change(search, { target: { value: `${TX}${ACCOUNT}${'a'.repeat(40)}` } });
    expect(screen.getByRole('alert')).toBeTruthy();
    assertLiveRegionsRedacted(container, forbidden);

    // Trigger no-matches status -> status live region MUST stay redacted
    fireEvent.change(search, { target: { value: 'deadbeefdeadbeef' } });
    assertLiveRegionsRedacted(container, [...forbidden, 'deadbeefdeadbeef']);
  });
});
