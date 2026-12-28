// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { App } from '../App';
import { AppLean } from '../AppLean';
import { I18nProvider, useI18n } from '../i18n/context';
import * as languages from '../i18n/languages';
import { createTranslator } from '../i18n/translator';
import { makeServices, renderWith, setHash } from '../test/render';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { MockWallet } from '../test/mockWallet';
import { mockRpc } from '../test/mockRpc';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import ar from '../../locales/ar.json';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import ja from '../../locales/ja.json';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

// Suites written before the wallet disclosure gate approve each real dialog as a user would.
useAutoApprovedWalletDisclosures();

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(() => { vi.restoreAllMocks(); clearSession(); });

function LocaleControl(): ReactNode {
  const { setPreference } = useI18n();
  return <button type="button" onClick={() => { setPreference('es'); }}>Switch test locale</button>;
}

describe('Pay localization', () => {
  it('translates neutral Pay labels in a draft locale while critical privacy warnings stay in English', async () => {
    const user = userEvent.setup();
    renderWith(
      <I18nProvider initialPreference="es" target={document.documentElement}>
        <App />
      </I18nProvider>,
    );
    await waitFor(() => { expect(document.documentElement.getAttribute('lang')).toBe('es'); });
    await user.click(within(screen.getByRole('navigation', { name: es.messages['app.shell.main'] })).getByRole('button', { name: es.messages['app.nav.pay'] }));

    // Neutral label: the drafted es text is allowed.
    expect(await screen.findByRole('heading', { name: 'Pagar una factura' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Pay an invoice' })).toBeNull();
    expect(screen.getByLabelText('Pegar un enlace de factura')).toBeTruthy();
    // Critical privacy warning: no reviewed translation yet, so the English source text is shown.
    expect(screen.getByText(/Pasting is safer than clicking: a browser may keep a clicked invoice URL/)).toBeTruthy();
    expect(screen.getByText('The link is read in this page only. It is never sent to a server.')).toBeTruthy();
  });

  it('rejects inherited JavaScript tag names in the lean Pay status without breaking rendering', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    setHash(fragment);
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const wallet = new MockWallet();
    const services = makeServices({
      loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532) }),
      createRpc: () => Promise.resolve(withManifestChain(mockRpc(84532, () => '0x'))),
      discoverWallets: () => Promise.resolve([{ id: 'test', name: 'Locale Wallet', kind: 'injected', provider: wallet }]),
    });
    vi.spyOn(languages, 'isReviewed').mockImplementation((locale) => locale === 'es');
    // Only the compiled catalog is varied; the injected wallet never signs or broadcasts.
    const catalog = { ...es, messages: { ...es.messages, 'pay.connected': 'Conectada: {#__proto__}cuenta{/__proto__}.' } };
    renderWith(
      <I18nProvider initialPreference="es" loader={(locale) => Promise.resolve(locale === 'es' ? catalog : en)} onIssue={() => undefined}>
        <AppLean />
      </I18nProvider>,
      services,
    );
    const user = userEvent.setup();
    await screen.findByRole('heading', { name: 'Pagar una factura' });
    await user.click(await screen.findByRole('button', { name: es.messages['pay.continue'] }));
    await user.click(await screen.findByRole('button', { name: es.messages['pay.connect'].replace('{name}', 'Locale Wallet') }));
    expect(await screen.findByText('Conectada: cuenta.')).toBeTruthy();
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(0);
  });

  it('changes a pending wallet-status locale without repeating the wallet request or altering submitted bytes', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    setHash(fragment);
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    let release: (() => void) | undefined;
    class WaitingWallet extends MockWallet {
      public override async request(args: Parameters<MockWallet['request']>[0]): Promise<unknown> {
        const result = await super.request(args);
        if (args.method === 'eth_sendTransaction') await new Promise<void>((resolve) => { release = resolve; });
        return result;
      }
    }
    const wallet = new WaitingWallet();
    const services = makeServices({
      loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532) }),
      createRpc: () => Promise.resolve(withManifestChain(mockRpc(84532, (method) =>
        method === 'eth_chainId' ? '0x14a34' :
        method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt' ? null : '0x'))),
      discoverWallets: () => Promise.resolve([{ id: 'test', name: 'Locale Wallet', kind: 'injected', provider: wallet }]),
    });
    vi.spyOn(languages, 'isReviewed').mockImplementation((locale) => locale === 'es');
    renderWith(<I18nProvider initialPreference="en" loader={(locale) => Promise.resolve(locale === 'es'
      ? { ...es, messages: { ...es.messages, 'transaction.phase.authorization': 'Esperando confirmación de cartera…' } }
      : en)} onIssue={() => undefined}><LocaleControl /><App /></I18nProvider>, services);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Locale Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await user.click(await screen.findByRole('button', { name: 'Send payment in my wallet' }));
    await screen.findByText(/Waiting for wallet confirmation/);
    await waitFor(() => { expect(release).toBeDefined(); });
    const submittedBytes = JSON.stringify(wallet.sent);
    const location = window.location.hash;
    await user.click(screen.getByRole('button', { name: 'Switch test locale' }));
    await screen.findByText(/Esperando confirmación de cartera/);
    expect(JSON.stringify(wallet.sent)).toBe(submittedBytes);
    expect(window.location.hash).toBe(location);
    expect(wallet.calls.filter((entry) => entry.method === 'eth_sendTransaction')).toHaveLength(1);
    await act(async () => { release?.(); await Promise.resolve(); });
    expect(wallet.calls.filter((entry) => entry.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it.each([
    ['es', es.messages, '«', '»'],
    ['ja', ja.messages, '「', '」'],
    ['ar', ar.messages, '«', '»'],
  ] as const)('localizes neutral request file labels and quotes the exact Pay control in the multipart note in %s', (locale, messages, left, right) => {
    const { t } = createTranslator(locale, [{ locale, messages }, { locale: 'en', messages: en.messages }]);
    for (const key of [
      'requestFile.download', 'requestFile.summary', 'requestFile.label', 'requestFile.reading',
      'requestFile.reviewAria', 'requestFile.reviewHeading', 'requestFile.open', 'requestFile.clear',
    ] as const) {
      expect(t(key), key).toBe(messages[key]);
      expect(t(key), key).not.toBe(en.messages[key]);
    }
    expect(t('requestFile.open')).not.toBe(t('requestFile.clear'));
    expect(t('create.qr.multipartNote', { total: 2 })).toContain(left + t('requestFile.summary') + right);
  });

  it('uses reviewed copy for the replacement-invoice warning even when neutral file labels are translated', () => {
    const key = 'pay.duplicate.newInvoice';
    vi.spyOn(languages, 'isReviewed').mockReturnValue(false);
    const { t } = createTranslator('ar', [
      { locale: 'ar', messages: { ...ar.messages, [key]: 'unreviewed instructions' } },
      { locale: 'en', messages: en.messages },
    ]);
    expect(t(key)).toBe(en.messages[key]);
    expect(t('requestFile.open')).toBe(ar.messages['requestFile.open']);
  });

  it('marks the duplicate payment instruction as English LTR in an Arabic checkout without asking the wallet again', async ({ onTestFinished }) => {
    const root = document.documentElement;
    for (const name of ['lang', 'dir']) {
      const previous = root.getAttribute(name);
      onTestFinished(() => {
        if (previous === null) root.removeAttribute(name);
        else root.setAttribute(name, previous);
      });
    }
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    setHash(fragment);
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const wallet = new MockWallet({ rejectSend: true });
    const services = makeServices({
      loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532) }),
      createRpc: () => Promise.resolve(withManifestChain(mockRpc(84532, (method) => method === 'eth_chainId' ? '0x14a34' : '0x'))),
      discoverWallets: () => Promise.resolve([{ id: 'test', name: 'Locale Wallet', kind: 'injected', provider: wallet }]),
    });
    vi.spyOn(languages, 'isReviewed').mockReturnValue(false);
    renderWith(<I18nProvider initialPreference="ar" target={root} onIssue={() => undefined}><AppLean /></I18nProvider>, services);
    const user = userEvent.setup();
    await waitFor(() => { expect(root.lang).toBe('ar'); });
    await user.click(await screen.findByRole('button', { name: en.messages['pay.continue'] }));
    await user.click(await screen.findByRole('button', { name: ar.messages['pay.connect'].replace('{name}', 'Locale Wallet') }));
    await user.click(await screen.findByRole('button', { name: en.messages['pay.prepare'] }));
    const send = await screen.findByRole('button', { name: en.messages['pay.final.send'] });
    await user.click(send);
    const first = await screen.findByRole('alert');
    expect(first.textContent).toMatch(/rejected the request/i);
    const instruction = en.messages['pay.duplicate.newInvoice'];
    expect(first.textContent).not.toContain(instruction);
    expect(wallet.calls.filter(({ method }) => method === 'eth_sendTransaction')).toHaveLength(1);
    const calls = wallet.calls.length;

    await user.click(send);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('unknown outcome and may already have been submitted');
    expect(alert.textContent).toContain('Check your wallet and the chain');
    expect(alert.textContent).toContain('A previous wallet attempt for this action already exists');
    const hint = within(alert).getByText(instruction);
    expect(root.lang).toBe('ar');
    expect(root.dir).toBe('rtl');
    expect(hint.getAttribute('lang')).toBe('en');
    expect(hint.getAttribute('dir')).toBe('ltr');
    expect(wallet.calls).toHaveLength(calls);
  });

  // The scanner disclosure and its Clear button are both neutral keys, so draft locales render them. Two different
  // actions in one control group must never share a label (Arabic "مسح" means both "scan" and "erase").
  it.each([
    ['en', en.messages],
    ['es', es.messages],
    ['ja', ja.messages],
    ['ar', ar.messages],
  ] as const)('keeps the invoice-QR scan and clear actions distinguishable in %s', (_locale, messages) => {
    const m = messages as Record<string, string>;
    expect(m['requestFile.summary']).toBeTruthy();
    expect(m['requestFile.clear']).toBeTruthy();
    expect(m['requestFile.summary']).not.toBe(m['requestFile.clear']);
    // Retired split-label keys must not linger in any catalog.
    expect(m['pay.scan.summary']).toBeUndefined();
    expect(m['pay.scan.clear']).toBeUndefined();
    expect(m['requestFile.summarySuffix']).toBeUndefined();
  });
});
