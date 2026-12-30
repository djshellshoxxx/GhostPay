// @vitest-environment jsdom
import { useState, type ReactNode } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrivacyControls } from './PrivacyControls';
import { SensitiveContent } from './SensitiveContent';
import { WalletDisclosureProvider, useWalletDisclosure } from './WalletDisclosure';
import { PrivacyProvider, resetPrivacyModeForTests, revokePrivacyReveal } from '../lib/privacyMode';
import { clearSession } from '../lib/session';
import { connectWallet, sendViaWallet, type WalletInfo, type WalletSession } from '../lib/wallet';
import { MockWallet } from '../test/mockWallet';

const TARGET = '0x1111111111111111111111111111111111111111';
const REVEAL = 'Reveal details for 30 seconds';
const info = (provider: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock', kind: 'injected', provider });

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('tabindex');
  clearSession();
  revokePrivacyReveal();
  resetPrivacyModeForTests();
  vi.restoreAllMocks();
});

function SendClient(props: { readonly provider: MockWallet; readonly hideSendAfterConnect?: boolean }): ReactNode {
  const disclosure = useWalletDisclosure();
  const [session, setSession] = useState<WalletSession>();
  const [submitted, setSubmitted] = useState(false);
  const [status, setStatus] = useState('Ready');
  return (
    <>
      <button
        type="button"
        onClick={() => {
          void connectWallet(info(props.provider), 84532, undefined, undefined, { disclosure }).then(
            (next) => { setSession(next); setStatus('Connected'); },
            () => { setStatus('Cancelled'); },
          );
        }}
      >
        Connect
      </button>
      {!(submitted || (props.hideSendAfterConnect === true && session !== undefined)) && (
        <button
          type="button"
          disabled={session === undefined}
          onClick={() => {
            if (session === undefined) return;
            void sendViaWallet(session, { to: TARGET, data: '0x1234', value: 10n }).then(
              () => { setSubmitted(true); setStatus('Submitted'); },
              () => { setStatus('Cancelled'); },
            );
          }}
        >
          Send
        </button>
      )}
      <p>{status}</p>
    </>
  );
}

describe('WalletDisclosure focusPageHeading priority (C6 P1)', () => {
  it('focuses main h2 over an earlier top-level header h1 and scrolls it with block: nearest', async () => {
    const provider = new MockWallet();
    render(
      <WalletDisclosureProvider scope={{}}>
        <header>
          <h1>GhostPay</h1>
        </header>
        <main>
          <h2>Review invoice</h2>
          <SendClient provider={provider} />
        </main>
      </WalletDisclosureProvider>,
    );

    const headerH1 = screen.getByRole('heading', { level: 1, name: 'GhostPay' });
    const mainH2 = screen.getByRole('heading', { level: 2, name: 'Review invoice' });
    const headerScroll = vi.fn();
    const mainScroll = vi.fn();
    Object.defineProperty(headerH1, 'scrollIntoView', { configurable: true, value: headerScroll });
    Object.defineProperty(mainH2, 'scrollIntoView', { configurable: true, value: mainScroll });

    const user = userEvent.setup();
    const connect = screen.getByRole('button', { name: 'Connect' });
    await user.click(connect);
    const dialog = await screen.findByRole('dialog', { name: 'Review wallet disclosure' });
    connect.remove();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel wallet request' }));

    await screen.findByText('Cancelled');
    await waitFor(() => { expect(document.activeElement).toBe(mainH2); });
    expect(mainH2.getAttribute('tabindex')).toBe('-1');
    expect(headerH1.hasAttribute('tabindex')).toBe(false);
    expect(mainScroll).toHaveBeenCalledWith({ block: 'nearest' });
    expect(headerScroll).not.toHaveBeenCalled();
  });

  it('works cleanly when scrollIntoView is absent in jsdom', async () => {
    const provider = new MockWallet();
    render(
      <WalletDisclosureProvider scope={{}}>
        <header>
          <h1>GhostPay</h1>
        </header>
        <main>
          <h2>Review invoice</h2>
          <SendClient provider={provider} />
        </main>
      </WalletDisclosureProvider>,
    );

    const mainH2 = screen.getByRole('heading', { level: 2, name: 'Review invoice' });
    Object.defineProperty(mainH2, 'scrollIntoView', { configurable: true, value: undefined });

    const user = userEvent.setup();
    const connect = screen.getByRole('button', { name: 'Connect' });
    await user.click(connect);
    const dialog = await screen.findByRole('dialog');
    connect.remove();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel wallet request' }));

    await screen.findByText('Cancelled');
    await waitFor(() => { expect(document.activeElement).toBe(mainH2); });
  });

  it('focuses main h1 over an earlier top-level header h1 when no main h2 exists', async () => {
    const provider = new MockWallet();
    render(
      <WalletDisclosureProvider scope={{}}>
        <header>
          <h1>GhostPay</h1>
        </header>
        <main>
          <h1>Pay view heading</h1>
          <SendClient provider={provider} />
        </main>
      </WalletDisclosureProvider>,
    );

    const headerH1 = screen.getByRole('heading', { level: 1, name: 'GhostPay' });
    const mainH1 = screen.getByRole('heading', { level: 1, name: 'Pay view heading' });
    const headerScroll = vi.fn();
    const mainScroll = vi.fn();
    Object.defineProperty(headerH1, 'scrollIntoView', { configurable: true, value: headerScroll });
    Object.defineProperty(mainH1, 'scrollIntoView', { configurable: true, value: mainScroll });

    const user = userEvent.setup();
    const connect = screen.getByRole('button', { name: 'Connect' });
    await user.click(connect);
    const dialog = await screen.findByRole('dialog');
    connect.remove();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel wallet request' }));

    await screen.findByText('Cancelled');
    await waitFor(() => { expect(document.activeElement).toBe(mainH1); });
    expect(mainScroll).toHaveBeenCalledWith({ block: 'nearest' });
    expect(headerScroll).not.toHaveBeenCalled();
  });

  it('falls back to h2 before an earlier h1 when no main landmark exists, and to h1 when no h2 exists', async () => {
    const providerA = new MockWallet();
    const viewA = render(
      <WalletDisclosureProvider scope={{}}>
        <header>
          <h1>GhostPay</h1>
        </header>
        <section>
          <h2>Fallback section heading</h2>
          <SendClient provider={providerA} />
        </section>
      </WalletDisclosureProvider>,
    );

    const h2 = screen.getByRole('heading', { level: 2, name: 'Fallback section heading' });
    const user = userEvent.setup();
    const connectA = screen.getByRole('button', { name: 'Connect' });
    await user.click(connectA);
    const dialogA = await screen.findByRole('dialog');
    connectA.remove();
    await user.click(within(dialogA).getByRole('button', { name: 'Cancel wallet request' }));
    await screen.findByText('Cancelled');
    await waitFor(() => { expect(document.activeElement).toBe(h2); });
    viewA.unmount();

    const providerB = new MockWallet();
    render(
      <WalletDisclosureProvider scope={{}}>
        <header>
          <h1>Only heading</h1>
        </header>
        <SendClient provider={providerB} />
      </WalletDisclosureProvider>,
    );

    const h1 = screen.getByRole('heading', { level: 1, name: 'Only heading' });
    const connectB = screen.getByRole('button', { name: 'Connect' });
    await user.click(connectB);
    const dialogB = await screen.findByRole('dialog');
    connectB.remove();
    await user.click(within(dialogB).getByRole('button', { name: 'Cancel wallet request' }));
    await screen.findByText('Cancelled');
    await waitFor(() => { expect(document.activeElement).toBe(h1); });
  });

  it('restores focus to the opener when it remains connected and enabled, without jumping to main h2', async () => {
    const provider = new MockWallet();
    render(
      <WalletDisclosureProvider scope={{}}>
        <header>
          <h1>GhostPay</h1>
        </header>
        <main>
          <h2>Review invoice</h2>
          <SendClient provider={provider} />
        </main>
      </WalletDisclosureProvider>,
    );

    const mainH2 = screen.getByRole('heading', { level: 2, name: 'Review invoice' });
    const mainScroll = vi.fn();
    Object.defineProperty(mainH2, 'scrollIntoView', { configurable: true, value: mainScroll });

    const user = userEvent.setup();
    const connect = screen.getByRole('button', { name: 'Connect' });
    await user.click(connect);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Continue to wallet' }));

    await screen.findByText('Connected');
    await waitFor(() => { expect(document.activeElement).toBe(connect); });
    expect(mainScroll).not.toHaveBeenCalled();
  });

  it('preserves #355/#286 masked privacy-control focus fallback even when header h1 and main h2 exist', async () => {
    const provider = new MockWallet();
    const scope = {};
    render(
      <PrivacyProvider enabled scope={scope}>
        <WalletDisclosureProvider scope={scope}>
          <header>
            <h1>GhostPay</h1>
            <PrivacyControls />
          </header>
          <main>
            <h2>Review invoice</h2>
            <SensitiveContent>
              <SendClient provider={provider} />
            </SensitiveContent>
          </main>
        </WalletDisclosureProvider>
      </PrivacyProvider>,
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: REVEAL }));
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    await screen.findByRole('dialog', { name: 'Review wallet disclosure' });

    await user.keyboard('{Alt>}{Shift>}H{/Shift}{/Alt}');
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(provider.calls).toEqual([]);
    expect(document.activeElement).toBe(screen.getByRole('switch', { name: 'Privacy mode' }));
  });
});
