// @vitest-environment jsdom
// Rules that hold in every phase of the RAILGUN view (design section 10 and the RT-U rows of section 12).
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ar from '../../../../locales/ar.json';
import { I18nProvider } from '../../../i18n/context';
import { notifyAppLock } from '../../../lib/appLock';
import { PHASE_KEYS, type PhaseKey } from '../contract';
import { FAKE_0ZK, FAKE_ACCOUNT, FAKE_WORDS, loadFakeSnapshots } from '../controller.testutil';
import { EVERY_SNAPSHOT, VARIANT_KEYS, button, expectAccessible, mainHeading, mount, tx } from './panels.testutil';

beforeEach(() => { vi.stubGlobal('fetch', vi.fn(() => { throw new Error('the panels must not use the network'); })); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const badges = (root: ParentNode): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('.rg-badge')];

describe('every phase', () => {
  it('the list of snapshots in the tests is complete', async () => {
    const s = await loadFakeSnapshots();
    expect(Object.keys(s.variants).sort()).toEqual([...VARIANT_KEYS].sort());
  });

  it.each(EVERY_SNAPSHOT)('RT-U01 %s has no axe finding, one h2 and one main heading', async (name) => {
    const { container } = await mount(name);
    expect(container.querySelectorAll('h2')).toHaveLength(1);
    expect(mainHeading(container).textContent).not.toBe('');
    // Below the h2 of the view no heading level is skipped.
    const levels = [...container.querySelectorAll('h2, h3, h4, h5')].map((h) => Number(h.tagName[1]));
    levels.reduce((before, now) => { expect(now - before).toBeLessThanOrEqual(1); return now; });
    await expectAccessible(container);
    expect(container.innerHTML).not.toMatch(/ style=/);
    expect(container.querySelector('iframe')).toBeNull();
  });

  it.each(EVERY_SNAPSHOT)('RT-U05 %s shows no state by colour only', async (name) => {
    const { container } = await mount(name);
    for (const b of badges(container)) expect(b.textContent?.trim()).toMatch(/[a-z]{3}/i);
    for (const n of container.querySelectorAll('.notice-title')) expect(n.textContent?.replace(/[^a-z]/gi, '').length).toBeGreaterThan(2);
    // Steps of a progress list and of the wallet hand-off say their state in words.
    for (const li of container.querySelectorAll('.rg-steps li')) expect(li.textContent).toMatch(/done|now|in progress|not started|failed/);
  });

  it('a wrong field is marked for assistive technology and in words, not by colour only (RT-U05)', async () => {
    await mount('compose-invalid');
    const amount = screen.getByLabelText(tx('compose.amount'));
    expect(amount.getAttribute('aria-invalid')).toBe('true');
    const said = (amount.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    expect(said).toMatch(/number|amount|decimal/i);
  });
});

describe('focus', () => {
  it('RT-U03 moves the focus to the new main heading on each change of phase', async () => {
    const m = await mount('checking');
    expect(document.activeElement).toBe(document.body); // the first phase takes nothing
    for (const k of PHASE_KEYS.filter((x) => x !== 'checking')) {
      m.show(k);
      expect(document.activeElement, k).toBe(mainHeading(m.container));
    }
  });

  it('RT-U03 moves the focus for the next wallet step and for another operation', async () => {
    const m = await mount('wallet-approval-confirming');
    button(tx('lock')).focus();
    const p = m.controller.getSnapshot();
    m.show({ ...p, phase: { k: 'wallet', index: 1, total: 2, step: 'settlement', stage: 'ask' } });
    expect(document.activeElement).toBe(mainHeading(m.container));
  });

  it('RT-U03 leaves the focus alone on a progress tick, a new balance and a change outside', async () => {
    const m = await mount('authorizing');
    const stop = button(tx('progress.stop'));
    stop.focus();
    const p = m.controller.getSnapshot();
    m.show({ ...p, phase: { k: 'authorizing', step: 'prove', fraction: 0.8 } });
    expect(document.activeElement).toBe(stop);

    m.show('ready');
    const send = button(tx('wallet.refresh'));
    send.focus();
    const ready = m.controller.getSnapshot();
    m.patch({ wallet: ready.wallet === null ? null : { ...ready.wallet, asOfBlock: 999 } });
    expect(document.activeElement).toBe(send);
  });

  it('RT-U03 does not take the focus from a control outside the view', async () => {
    const outside = document.createElement('button');
    document.body.append(outside);
    try {
      const m = await mount('authorizing');
      outside.focus();
      m.show('wallet');
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });
});

describe('keyboard', () => {
  it('RT-U02 goes from unlock to an authorized review with the keyboard only', async () => {
    const m = await mount('locked');
    const { user } = m;
    const tabTo = async (el: () => HTMLElement): Promise<void> => {
      for (let i = 0; i < 80; i++) {
        if (document.activeElement === el()) return;
        await user.tab();
      }
      throw new Error('not reachable with Tab');
    };
    const go = (k: PhaseKey) => () => { act(() => { m.show(k); }); return { ok: true, value: null } as const; };
    m.answer('unlock', go('ready'));
    m.answer('startCompose', go('compose'));
    m.answer('quote', () => {
      const s = m.snapshots.phases.review;
      act(() => { m.show({ ...s, review: s.review === null ? null : { ...s.review, eligibility: null } }); });
      return { ok: true, value: null };
    });
    await tabTo(() => screen.getByLabelText(tx('pass.label')));
    await user.keyboard('fake passphrase 01{Enter}');
    expect(m.actions.at(-1)).toMatchObject({ name: 'unlock', args: ['fake passphrase 01'], allowed: true });

    expect(document.activeElement).toBe(mainHeading(m.container));
    await tabTo(() => button(new RegExp(`^${tx('h.transfer')}`)));
    await user.keyboard('{Enter}');
    expect(m.actions.at(-1)).toMatchObject({ name: 'startCompose', args: ['private-transfer'] });

    await tabTo(() => screen.getByLabelText(tx('compose.amount')));
    await user.keyboard('1.5');
    await tabTo(() => screen.getByLabelText(tx('compose.to0zk')));
    await user.keyboard(`${FAKE_0ZK}{Enter}`);
    expect(m.actions.at(-1)).toMatchObject({ name: 'quote', args: [{ amountText: '1.5', recipient: FAKE_0ZK }] });

    const boxes = screen.getAllByRole('checkbox');
    expect(boxes.length).toBeGreaterThan(3);
    for (const b of boxes) {
      await tabTo(() => b);
      await user.keyboard(' ');
    }
    await tabTo(() => button('Continue'));
    await user.keyboard('{Enter}');
    const review = m.snapshots.phases.review.review;
    expect(m.actions.at(-1)).toMatchObject({ name: 'authorize', args: [{ intentDigest: review?.intentDigest, consent: review?.authorization.consent }], allowed: true });
  });
});

describe('languages', () => {
  /** The Arabic catalog is a file that is loaded and checked first. On a busy machine that takes longer than the default of one second (V4-FIXAPP-6). */
  const CATALOG = { timeout: 20_000 };
  const inArabic = (ui: React.ReactNode): React.ReactNode => <I18nProvider initialPreference="ar" onIssue={() => undefined} target={document.documentElement}>{ui}</I18nProvider>;
  /** Nearest direction and language of a node. */
  const near = (n: Node, a: 'dir' | 'lang'): string | null => (n instanceof Element ? n : n.parentElement)?.closest(`[${a}]`)?.getAttribute(a) ?? null;
  const texts = (root: Element): Text[] => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const out: Text[] = [];
    while (w.nextNode() !== null) if ((w.currentNode.textContent ?? '').trim() !== '') out.push(w.currentNode as Text);
    return out;
  };

  it('V3-ASM-F7: says in the chosen language that the safety texts are in English, and says nothing of it in English', async () => {
    const m = await mount('no-vault', inArabic);
    const note = await screen.findByText(ar.messages['railgun.englishOnly'], {}, CATALOG);
    // The provider sets the direction of the page in an effect, which can run after the text is there (V5-FIX-4).
    await waitFor(() => { expect([note.textContent, near(note, 'dir')]).toEqual([expect.stringMatching(/[\u0600-\u06ff]/), 'rtl']); });
    m.unmount();
    const en = await mount('no-vault');
    expect(en.container.textContent).not.toContain(tx('englishOnly'));
  });

  it.each(EVERY_SNAPSHOT)('RT-U06 Arabic, %s: translated text runs right to left, English text and addresses left to right', async (name) => {
    const m = await mount(name, inArabic);
    await screen.findAllByText(ar.messages['railgun.nav'], {}, CATALOG);
    await waitFor(() => { expect(document.documentElement.dir).toBe('rtl'); });
    for (const n of texts(m.container)) {
      const text = n.textContent ?? '';
      const arabic = /[\u0600-\u06ff]/.test(text);
      const latin = text.replace(/RAILGUN|Sepolia/g, '').match(/[a-z]{2,}/i) !== null;
      // Address, hash or number: the direction must be set, whatever the language is.
      if (/0x[0-9a-f]{6}|0zk1|sha256:/.test(text)) expect(near(n, 'dir'), text).toBe('ltr');
      if (latin && !arabic) expect([near(n, 'dir'), text], text).toEqual(['ltr', text]);
      if (arabic) expect(near(n, 'dir'), text).toBe('rtl');
      if (latin && !arabic && / [a-z]+ [a-z]+ /.test(text)) expect(near(n, 'lang'), text).toBe('en');
    }
    // Two English texts side by side in one right-to-left block change places where a line wraps, so the words come out mixed.
    const side = [...m.container.querySelectorAll('span[lang="en"][dir="ltr"] + span[lang="en"][dir="ltr"]')].filter((n) => near(n.parentElement as Element, 'dir') === 'rtl');
    expect(side.map((n) => n.parentElement?.textContent)).toEqual([]);
    document.documentElement.removeAttribute('dir');
    document.documentElement.removeAttribute('lang');
  });
});

describe('T19 the payer is public', () => {
  it('RT-U04 says it in the wallet panel and in the review, with the address and what the payee can learn', async () => {
    const m = await mount('ready');
    const wallet = screen.getByRole('region', { name: tx('h.publicWallet') });
    expect(wallet.textContent).toContain(tx('public.why'));
    expect(wallet.textContent).toContain(FAKE_ACCOUNT);
    expect(wallet.textContent).toMatch(/public/);

    for (const k of ['review', 'review-deposit', 'review-withdrawal', 'review-request'] as const) {
      m.show(k);
      const gas = m.controller.getSnapshot().review?.authorization.gasPayer;
      expect(gas?.address).toBe(FAKE_ACCOUNT);
      expect(m.container.textContent, k).toContain(gas?.text);
      expect(m.container.textContent, k).toContain(gas?.linkWarning);
      if (gas?.payeeText !== null) expect(m.container.textContent, k).toContain(gas?.payeeText);
    }
    // A transfer is the case in which the payee can find the payer.
    m.show('review');
    expect(m.container.textContent).toMatch(/payee can likely learn 0x7e57/);
  });
});

describe('T4 the recovery words and the lock', () => {
  const inDom = (root: Element): string[] => FAKE_WORDS.filter((w) => root.innerHTML.includes(w) || [...root.querySelectorAll<HTMLInputElement>('input, textarea')].some((f) => f.value.includes(w)));

  it.each([
    ['the lock button', async (m: Awaited<ReturnType<typeof mount>>) => { await m.user.click(button(tx('lock'))); }],
    ['the lock of the app', async () => { act(() => { notifyAppLock('manual'); }); return Promise.resolve(); }],
  ])('RT-U07 no word is in the DOM after %s', async (_name, lockIt) => {
    const m = await mount('seed-show');
    expect(inDom(document.body)).toEqual([]);
    await m.user.click(button(tx('seed.show')));
    expect(inDom(document.body)).toEqual([...FAKE_WORDS]);
    await lockIt(m);
    expect(m.controller.getSnapshot().phase.k).toBe('locked');
    expect(m.called().filter((n) => n === 'lock')).toHaveLength(1);
    expect(inDom(document.body)).toEqual([]);
  });

  it.each(['no-vault', 'locked', 'wipe-failed'] as const)('RT-U07 the lock of the app also empties what was typed in %s, where the phase stays', async (k) => {
    const m = await mount(k);
    for (const f of m.container.querySelectorAll<HTMLInputElement>('input[type="password"], textarea')) fireEvent.change(f, { target: { value: FAKE_WORDS.join(' ') } });
    act(() => { notifyAppLock('manual'); });
    expect(inDom(document.body)).toEqual([]);
  });

  it('leaves the lock subscription when the view closes', async () => {
    const m = await mount('ready');
    m.unmount();
    m.actions.length = 0;
    act(() => { notifyAppLock('manual'); });
    expect(m.actions).toEqual([]);
    expect(m.listeners()).toBe(0);
  });
});

describe('frame of the view', () => {
  it('says in every phase that it is experimental and only for test tokens, and names the provider', async () => {
    const m = await mount('checking');
    for (const k of PHASE_KEYS) {
      m.show(k);
      expect(m.container.textContent, k).toContain(tx('intro'));
    }
    expect(within(m.container).getAllByText('RAILGUN').length).toBeGreaterThan(0);
  });

  it('offers the lock only where a wallet is open', async () => {
    const m = await mount('checking');
    for (const k of PHASE_KEYS) {
      m.show(k);
      const open = !['checking', 'unsupported', 'unavailable', 'elsewhere', 'no-vault', 'locked', 'failed', 'wiping', 'wipe-failed'].includes(k);
      expect(screen.queryByRole('button', { name: tx('lock') }) !== null, k).toBe(open);
    }
  });

  it('shows the problem of the last action once, at the top of the panel', async () => {
    const m = await mount('compose-error');
    const e = m.controller.getSnapshot().error;
    const alerts = screen.getAllByRole('alert').filter((a) => a.textContent?.includes(e?.title ?? '-'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.textContent).toContain(e?.nextAction);
    expect(mainHeading(m.container).compareDocumentPosition(alerts[0] as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
