// @vitest-environment jsdom
// W4 / B4.4: the explanation shown when the page finds no injected wallet (Tor Browser provides none).
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import ar from '../../locales/ar.json';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import ja from '../../locales/ja.json';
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
    // It no longer says "open it in a browser that provides your wallet": that sends the invoice link (which holds a key)
    // to a browser that may not use Tor, with nothing about how that browser reaches the network.
    expect(text).not.toMatch(/open it in a browser that provides your wallet/);
    expect(text).toMatch(/To pay from another browser or wallet/);
  });

  it('is honest about what GhostPay does not control and offers nothing the app does not ship', () => {
    render(<NoWalletNotice />);
    const text = screen.getByRole('note').textContent ?? '';
    expect(text).toMatch(/cannot control how that browser or wallet connects to the network/);
    // No install advice, no protection changes, no alternative payment path that does not exist for this invoice.
    expect(text).not.toMatch(/\binstall\b|extension|add-on|disable|turn off|settings|WalletConnect|QR|payment link|URI/i);
    // No claim about privacy or safety that the page cannot back.
    // ("private channel" is the one use of the word: it names how to send the link, it is not a claim about the payment.)
    expect(text).not.toMatch(/anonym|\bprivate\b(?! channel)|secure|safe|untraceable/i);
    expect(text).not.toMatch(/\bprivacy\b|hidden|hides/i);
  });

  it('tells the user the other browser or wallet should also use Tor or a network path they trust', () => {
    render(<NoWalletNotice />);
    const text = screen.getByRole('note').textContent ?? '';
    expect(text).toMatch(/also connects through Tor or another network path you trust/);
    expect(text).toMatch(/shows your network address to every site and RPC provider it contacts/);
  });

  it('says the invoice link holds a key and may only go to the other browser over a private channel', () => {
    render(<NoWalletNotice />);
    const text = screen.getByRole('note').textContent ?? '';
    expect(text).toMatch(/invoice link contains a key/);
    expect(text).toMatch(/only over a private channel/);
  });

  it('names no third-party product and does not say Tor makes the payment anonymous', () => {
    render(<NoWalletNotice />);
    const text = screen.getByRole('note').textContent ?? '';
    expect(text).not.toMatch(/MetaMask|Rabby|Brave|Firefox|Chrome|Chromium|Safari|Edge|Frame|Trust Wallet|Coinbase|Ledger|Trezor/i);
    expect(text).not.toMatch(/Tor (makes|keeps|hides|protects)|(makes|keeps|hides) (you|it|the payment|payments?) /i);
  });

  it('does not use an alert role: a missing wallet is information, not an emergency', () => {
    render(<NoWalletNotice />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

// The notice is a security-classified key, so ja, es and ar render the English text until a native review. The catalog
// text still ships, so each locale is checked here, in its own words, for the two caveats the English text carries.
// The draft patterns below are drafts like the strings they match; a native reviewer changes both together.
describe('NoWalletNotice copy in every shipped locale', () => {
  const locales = { en, es, ja, ar } as const;
  type Loc = keyof typeof locales;
  const body = (l: Loc): string => (locales[l].messages as Record<string, string>)['torNetwork.noWallet.body'] ?? '';
  const networkPath: Record<Loc, RegExp> = {
    en: /also connects through Tor or another network path you trust/,
    es: /también se conecte a través de Tor o de otra ruta de red en la que confíes/,
    ja: /Tor または信頼できる別のネットワーク経路で接続/,
    ar: /عبر Tor أو عبر مسار شبكة آخر تثق به/,
  };
  const privateChannel: Record<Loc, RegExp> = {
    en: /only over a private channel/,
    es: /solo por un canal privado/,
    ja: /非公開のチャネルでのみ/,
    ar: /عبر قناة خاصة فقط/,
  };
  const noControl: Record<Loc, RegExp> = {
    en: /GhostPay cannot control how that browser or wallet connects to the network/,
    es: /GhostPay no puede controlar cómo ese navegador o esa billetera se conecta a la red/,
    ja: /GhostPay では制御できません/,
    ar: /لا يستطيع GhostPay التحكم في كيفية اتصال ذلك المتصفح أو المحفظة بالشبكة/,
  };
  // The sentence this change removed, per locale: send the link to a browser that has your wallet, nothing more.
  const removed: Record<Loc, RegExp> = {
    en: /open it in a browser that provides your wallet to pay/,
    es: /abrirla en un navegador que ofrezca tu billetera para pagar/,
    ja: /ウォレットが利用できるブラウザーで請求書を開いてください/,
    ar: /وفتحها في متصفح يوفّر محفظتك للدفع/,
  };
  const names = Object.keys(locales) as Loc[];

  it.each(names)('%s: says the other browser or wallet should also use Tor or a network path the user trusts', (l) => {
    expect(body(l)).toMatch(networkPath[l]);
  });

  it.each(names)('%s: says the link contains a key and must only travel over a private channel', (l) => {
    expect(body(l)).toMatch(privateChannel[l]);
  });

  it.each(names)('%s: keeps the statement that GhostPay cannot control how that browser or wallet connects', (l) => {
    expect(body(l)).toMatch(noControl[l]);
  });

  it.each(names)('%s: no longer tells the user to open the link in any browser that has their wallet', (l) => {
    expect(body(l)).not.toMatch(removed[l]);
  });

  it.each(names)('%s: has no placeholder, URL or key-shaped token that could carry the invoice link', (l) => {
    const text = body(l);
    expect(text).not.toMatch(/[{}<>]|https?:\/\/|0x[0-9a-fA-F]{8,}|#/);
  });
});
