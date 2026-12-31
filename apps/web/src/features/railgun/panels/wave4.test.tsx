// @vitest-environment jsdom
// RAILGUN view: findings of the fourth review. Each test carries the id of its finding.
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionResult, PaymentSnapshot, PublicWalletSnapshot, ViewSnapshot } from '../contract';
import { button, expectAccessible, mainHeading, mount, tx, type Mounted } from './panels.testutil';

vi.mock('../../../components/Common', async (original) => ({ ...(await original<typeof import('../../../components/Common')>()), downloadText: vi.fn() }));

const text = (m: Mounted): string => m.container.textContent ?? '';
const region = (key: string): HTMLElement => screen.getByRole('region', { name: tx(key) });
const type = (label: string, value: string, root: HTMLElement): void => { fireEvent.change(within(root).getByLabelText(label), { target: { value } }); };
const HASH = `0x${'a1'.repeat(32)}`;
const pay = (m: Mounted, over: Partial<PaymentSnapshot>): void => {
  const p = m.controller.getSnapshot().payment;
  if (p === null) throw new Error('fixture');
  m.patch({ payment: { ...p, ...over } });
};

describe('W4-PEOPLE-01: a restored wallet that can only be viewed', () => {
  /** What would send the reader to a step that this version does not have. */
  const ACCEPT = /accept(ing|ed)? (the|that|this) (loss|lost)|loss is not accepted|cannot be accepted|what accepting/i;

  it('the page after the restore says what is possible, and names no loss to accept', async () => {
    const m = await mount('loss-switched-off');
    expect(mainHeading(m.container).textContent).toBe(tx('h.viewOnly'));
    expect(text(m)).not.toContain(tx('h.loss'));
    expect(text(m)).not.toMatch(ACCEPT);
    expect(text(m)).toContain('Do not make a recent payment again before you have checked with the recipient.');
    expect(text(m)).toContain('Spending stays blocked; your balance stays visible.');
    expect(screen.queryByRole('button', { name: tx('restore.again') })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    await expectAccessible(m.container);
    await m.user.click(button(tx('recovery.viewOnly')));
    expect(m.actions.at(-1)).toMatchObject({ name: 'continueViewOnly', allowed: true });
  });

  it.each([['right after the restore', false], ['after a reload, when no report is left', true]])('the open wallet offers no other restore and no loss to accept: %s', async (_, reloaded) => {
    const m = await mount('ready-view-only');
    const { recovery } = m.controller.getSnapshot();
    if (recovery === null) throw new Error('fixture');
    if (reloaded) m.patch({ recovery: { ...recovery, report: null } });
    expect(text(m)).toContain(tx('block.journalLost'));
    expect(text(m)).not.toMatch(ACCEPT);
    expect(screen.queryByRole('button', { name: tx('restore.again') })).toBeNull();
    // V4-FIXAPP-1: the settled payment of the file is in the list, so the text below must not say that only the chain knows it.
    expect(within(region('h.payments')).getAllByRole('button', { name: new RegExp(tx('activity.open')) })).toHaveLength(1);
    expect(text(m)).not.toContain('can only be found on the chain');
    if (!reloaded) expect(text(m)).toContain(`in the list "${tx('h.payments')}" of the open wallet`);
    await expectAccessible(m.container);
  });

  it('where the loss can be accepted, both pages stay as they were', async () => {
    const m = await mount('loss-review');
    expect(mainHeading(m.container).textContent).toBe(tx('h.loss'));
    m.show('loss-waiting');
    expect(button(tx('restore.again'))).toBeTruthy();
    m.show('ready');
    expect(screen.getByRole('button', { name: tx('restore.again'), hidden: true })).toBeTruthy();
  });
});

describe('W4-PEOPLE-02: the end of a review', () => {
  it('names the time and no countdown, and says that the user asks for the fees again', async () => {
    const m = await mount('review');
    expect(text(m)).not.toMatch(/expires in/);
    expect(tx('review.ends', { time: 'X' })).toMatch(/ends X.*you have to ask for the fees again/);
  });
});

describe('W4-PEOPLE-03: a deposit that stopped after its approval was sent', () => {
  const sent = { op: 'deposit', txHashes: [HASH, null], txSteps: ['approval', 'settlement'] } as const;

  it.each(['not-sent', 'abandon-review', 'result-failed', 'result-abandoned'] as const)('%s says that the approval stays', async (shown) => {
    const m = await mount(shown);
    pay(m, sent);
    expect(text(m)).toContain(tx('activity.approvalLeft'));
    if (shown !== 'abandon-review') {
      const label = screen.getByText(tx('activity.approvalHash'));
      expect(label.nextElementSibling?.textContent).toBe(HASH);
      expect(screen.queryByText(tx('activity.hash'), { selector: 'dt' })).toBeNull();
    }
    await expectAccessible(m.container);
  });

  it('W6-RECENT-1: next to an approval that is too low, no text claims that exactly this amount stays', async () => {
    const m = await mount('not-sent');
    pay(m, sent);
    m.patch({ error: { code: 'CAPABILITY_BLOCKED', reason: null, detail: null, title: 'Token approval too low', summary: 'The token approval on the chain is for less than this deposit needs.', nextAction: 'Check the status.', tone: 'warning', retryable: true } });
    expect(text(m)).toContain('Token approval too low');
    expect(text(m)).toContain(tx('activity.approvalLeft'));
    // The wallet lets the user change the amount, so the app knows only what it asked for.
    expect(text(m)).not.toMatch(/stays in the token contract for exactly/);
    expect(text(m)).toContain('The app asked for exactly this amount. If you changed the amount in your wallet, your amount counts.');
    m.patch({ error: null }); // after "Check the chain now" only this text is left
    expect(text(m)).not.toMatch(/stays in the token contract for exactly/);
  });

  it('says it for a payment that was opened again too, where only the record knows the step', async () => {
    const m = await mount('submitted');
    pay(m, { ...sent, notSent: true });
    expect(text(m)).toContain(tx('activity.approvalLeft'));
    pay(m, { ...sent, notSent: false }); // after a reload
    expect(text(m)).toContain(tx('activity.approvalLeft'));
  });

  it('says nothing when the approval was refused, was not needed, was used, or for a spend', async () => {
    const m = await mount('not-sent');
    for (const over of [
      { ...sent, txHashes: [null, null] }, { ...sent, txHashes: [HASH], txSteps: ['settlement'] }, { op: 'withdrawal', txHashes: [HASH], txSteps: ['settlement'] }, { op: 'private-transfer', txHashes: [null], txSteps: ['settlement'] },
    ] as const) {
      pay(m, over);
      expect(text(m), JSON.stringify(over)).not.toContain(tx('activity.approvalLeft'));
      expect(text(m)).not.toContain(tx('activity.approvalHash'));
    }
    m.show('result'); // confirmed
    pay(m, { ...sent, txHashes: [HASH, `0x${'b2'.repeat(32)}`] });
    expect(text(m)).not.toContain(tx('activity.approvalLeft'));
    expect(screen.getByText(tx('activity.approvalHash'))).toBeTruthy();
    expect(screen.getByText(tx('activity.hash'), { selector: 'dt' })).toBeTruthy();
    m.show('submitted'); // both steps are out, so the deposit can still use it
    pay(m, { ...sent, txHashes: [HASH, `0x${'b2'.repeat(32)}`] });
    expect(text(m)).not.toContain(tx('activity.approvalLeft'));
  });
});

describe('W4-PEOPLE-04: the focus stays where the user pressed', () => {
  const settle = async (done: () => void): Promise<void> => { await act(async () => { done(); await Promise.resolve(); }); };
  /** Starts an action like the flow: busy until it is told to end. */
  function held(m: Mounted, name: 'refreshBalances' | 'exportBackup' | 'findWallets' | 'makeRequest' | 'openRequest' | 'checkSepolia'): () => Promise<void> {
    let end: (r: ActionResult<never>) => void = () => undefined;
    m.answer(name, (() => {
      m.patchLikeFlow({ busy: name });
      return new Promise((r) => { end = r; });
    }) as never);
    return () => settle(() => { m.patchLikeFlow({ busy: null }); end({ ok: false, why: 'cancelled' }); });
  }

  it.each([
    ['refreshBalances', 'wallet.refresh'], ['exportBackup', 'backup.button'], ['findWallets', 'public.find'], ['makeRequest', 'request.make'], ['openRequest', 'pay.open'], ['checkSepolia', 'sepolia.button'],
  ] as const)('%s: the button keeps the focus while it works, and takes no second press', async (name, key) => {
    const m = await mount('ready');
    if (name === 'findWallets') m.patch({ publicWallet: { status: 'none', choices: [], name: null, address: null } });
    if (name === 'exportBackup') for (const l of ['pass.new', 'pass.repeat']) type(tx(l), 'fake passphrase 01', region('h.backupFile'));
    const end = held(m, name);
    const b = button(tx(key));
    b.focus();
    await m.user.keyboard('{Enter}');
    expect(m.called()).toEqual([name]);
    expect(button(tx(key))).toBe(b);
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(b);
    await m.user.keyboard('{Enter}');
    await m.user.click(b);
    expect(m.called()).toEqual([name]);
    await end();
    expect(document.activeElement).toBe(b);
    expect(b.getAttribute('aria-disabled')).toBeNull();
  });

  it('the typed passphrase is still there when a second press was ignored', async () => {
    const m = await mount('ready');
    for (const l of ['pass.new', 'pass.repeat']) type(tx(l), 'fake passphrase 01', region('h.backupFile'));
    m.patch({ busy: 'refreshBalances' });
    within(region('h.backupFile')).getByLabelText(tx('pass.repeat')).focus();
    await m.user.keyboard('{Enter}');
    expect(m.called()).toEqual([]);
    expect(within(region('h.backupFile')).getByLabelText<HTMLInputElement>(tx('pass.new')).value).toBe('fake passphrase 01');
  });

  it('connect, stop and disconnect move the focus to the heading of the panel, because their button is gone', async () => {
    const m = await mount('ready');
    const connected = m.controller.getSnapshot().publicWallet;
    const none: PublicWalletSnapshot = { ...connected, status: 'none', name: null, address: null };
    const heading = (): Element | null => within(region('h.publicWallet')).getByRole('heading', { name: tx('h.publicWallet') });
    const atHeading = (): boolean => heading()?.contains(document.activeElement) === true;
    const show = (publicWallet: PublicWalletSnapshot, busy: ViewSnapshot['busy'] = null) => () => { m.patchLikeFlow({ publicWallet, busy }); return { ok: true, value: null } as const; };

    m.answer('disconnectWallet', show(none));
    button(tx('public.disconnect')).focus();
    await m.user.keyboard('{Enter}');
    expect(atHeading()).toBe(true);
    expect(mainHeading(m.container)).toBeTruthy(); // still the only one of the page

    let end: () => void = () => undefined;
    m.answer('connectWallet', () => { show({ ...none, status: 'connecting' }, 'connectWallet')(); return new Promise((r) => { end = () => { r(show(connected)()); }; }); });
    const connect = button(tx('public.connect', { name: 'Test wallet' }));
    connect.focus();
    await m.user.keyboard('{Enter}');
    expect(document.activeElement).toBe(connect);
    await settle(() => { end(); });
    expect(atHeading()).toBe(true);

    m.patch({ publicWallet: none });
    button(tx('public.connect', { name: 'Test wallet' })).focus();
    await m.user.keyboard('{Enter}');
    button(tx('public.stop')).focus();
    await m.user.keyboard('{Enter}');
    expect(atHeading()).toBe(true);
  });

  it('a wallet that goes away by itself moves nothing', async () => {
    const m = await mount('ready');
    const b = button(tx('wallet.refresh'));
    b.focus();
    m.patch({ publicWallet: { status: 'none', choices: [], name: null, address: null } });
    expect(document.activeElement).toBe(b);
  });

  it('the state of the refresh is said in one place that is always there', async () => {
    const m = await mount('ready');
    const w = m.controller.getSnapshot().wallet;
    if (w === null) throw new Error('fixture');
    const status = within(region('h.balances')).getByRole('status');
    expect(status.textContent).toBe(tx('wallet.asOf', { block: '200' }));
    m.patch({ wallet: { ...w, refreshing: true } });
    expect(within(region('h.balances')).getByRole('status')).toBe(status);
    expect(within(status).getByText(tx('wallet.refreshing'))).toBeTruthy();
    m.patch({ wallet: { ...w, asOfBlock: 201 } });
    expect(within(region('h.balances')).getByRole('status')).toBe(status);
    expect(status.textContent).toBe(tx('wallet.asOf', { block: '201' }));
  });
});

describe('W4-PEOPLE-06: tokens that go in while nobody can take them out', () => {
  it('the form to shield tokens warns while the words are not confirmed, and only then', async () => {
    const m = await mount('ready-backup-old');
    const old = m.controller.getSnapshot().recovery;
    expect(old?.backup.status).toBe('too-old');
    m.show('compose-deposit');
    expect(text(m)).not.toContain(tx('compose.wordsFirst'));
    m.patch({ recovery: old });
    expect(text(m)).toContain(tx('compose.wordsFirst'));
    expect(tx('compose.wordsFirst')).toMatch(/do not shield more tokens/);
    await expectAccessible(m.container);
    m.show('compose-withdrawal');
    m.patch({ recovery: old });
    expect(text(m)).not.toContain(tx('compose.wordsFirst'));
  });

  it('the question for the words says what stays blocked and what does not', () => {
    expect(tx('seed.lostRecheck')).toMatch(/transfers and unshielding.*stay blocked.*Shielding is still possible, but do not shield more tokens/);
  });
});

describe('W4-COMPLETE-01, W4-COMPLETE-02: an invoice that cannot be used here', () => {
  it.each([['invoice-wrong-chain', 'invoiceWrongChain'], ['invoice-wrong-token', 'invoiceWrongToken']] as const)('%s has its own text on both sides', async (code, key) => {
    const m = await mount('ready');
    m.answer('makeRequest', { ok: false, why: 'input', code });
    await m.user.click(button(tx('request.make')));
    expect((await within(region('h.request')).findByRole('alert')).textContent).toBe(tx(`input.${key}`));
    m.answer('openRequest', { ok: false, why: 'input', code });
    await m.user.click(button(tx('pay.open')));
    expect((await within(region('h.pay')).findByRole('alert')).textContent).toBe(tx(`input.${key}`));
    expect(text(m)).not.toContain(tx('input.fieldsInvalid'));
    expect(tx('input.invoiceWrongChain')).toMatch(/local test chain \(31337\)/);
  });

  it('the panel says before the first try which invoice works', async () => {
    await mount('ready');
    expect(region('h.request').textContent).toMatch(/Only an invoice for the local test chain \(31337\) works here/);
  });
});

describe('W5-INTEGRATION-2: a withdrawal to a token contract', () => {
  it('the form names the token contract as the reason, not the form of the address', async () => {
    const m = await mount('compose-withdrawal');
    const asset = m.controller.getSnapshot().assets[0]?.address ?? '';
    const to = screen.getByLabelText(tx('compose.to0x'));
    fireEvent.change(to, { target: { value: asset } });
    fireEvent.blur(to);
    expect(screen.getByRole('alert').textContent).toBe('The destination is a token contract. Funds sent there would be stuck.');
    fireEvent.change(to, { target: { value: '0x12' } });
    expect(screen.getByRole('alert').textContent).toBe(tx('recipient.not0x'));
  });
});

describe('W4-COMPLETE-03: the browser can delete the data by itself', () => {
  afterEach(() => { Reflect.deleteProperty(navigator, 'storage'); });
  const browser = (persisted: boolean, persist: () => Promise<boolean>): void => {
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { persisted: () => Promise.resolve(persisted), persist, estimate: () => Promise.resolve({ usage: 1, quota: 1000 }) } });
  };

  it('the recovery section shows what the browser says and can ask it; a refusal stops nothing', async () => {
    const persist = vi.fn(() => Promise.resolve(false));
    browser(false, persist);
    const m = await mount('ready');
    const box = region('h.backupFile');
    expect(box.textContent).toContain(tx('backup.browser'));
    const ask = await within(box).findByRole('button', { name: 'Ask this browser to keep storage for this site' });
    expect(within(box).getByText('Not persistent')).toBeTruthy();
    expect(persist).not.toHaveBeenCalled();
    await expectAccessible(m.container);
    await m.user.click(ask);
    expect(persist).toHaveBeenCalledTimes(1);
    expect((await within(box).findByTestId('backup-storage-answer')).textContent).toMatch(/did not agree/);
    expect(button(tx('h.deposit')).disabled).toBe(false);
    await m.user.click(button(tx('wallet.refresh')));
    expect(m.actions.at(-1)).toMatchObject({ name: 'refreshBalances', allowed: true });
  });
});
