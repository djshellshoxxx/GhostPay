// @vitest-environment jsdom
// W4 / B4.4: the explanation shown when the page finds no injected wallet (Tor Browser provides none).
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { NoWalletNotice } from './NoWalletNotice';

afterEach(cleanup);

describe('NoWalletNotice', () => {
  it('is a labelled note with a title and a plain-language body', () => {
    render(<NoWalletNotice />);
    const note = screen.getByRole('note');
    expect(note.textContent).toMatch(/No browser wallet found/);
    expect(note.textContent).toMatch(/Some browsers, including Tor Browser, do not include one/);
    expect(note.textContent).toMatch(/cannot send a payment yet/);
  });

  it('keeps the locked-wallet advice and says what can still be done here', () => {
    render(<NoWalletNotice />);
    const text = screen.getByRole('note').textContent ?? '';
    expect(text).toMatch(/installed but locked, unlock it and reload this page/);
    expect(text).toMatch(/keep reviewing this invoice here/);
    expect(text).toMatch(/open it in a browser that provides your wallet/);
  });

  it('is honest about what GhostPay does not control and offers nothing the app does not ship', () => {
    render(<NoWalletNotice />);
    const text = screen.getByRole('note').textContent ?? '';
    expect(text).toMatch(/cannot control how that browser or wallet connects to the network/);
    // No install advice, no protection changes, no alternative payment path that does not exist for this invoice.
    expect(text).not.toMatch(/\binstall\b|extension|add-on|disable|turn off|settings|WalletConnect|QR|payment link|URI/i);
    // No claim about privacy or safety that the page cannot back.
    expect(text).not.toMatch(/anonym|private|secure|safe|untraceable/i);
  });

  it('does not use an alert role: a missing wallet is information, not an emergency', () => {
    render(<NoWalletNotice />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
