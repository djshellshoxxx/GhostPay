// @vitest-environment jsdom
// RAILGUN view: wallet, forms, requests, review, progress, wallet hand-off, payments, recovery and backup.
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECOVERY_REASONS, type ActionResult, type ComposeOperation, type MadeRequest, type Phase, type ShieldedWalletSnapshot, type ViewSnapshot } from '../contract';
import { FAKE_0ZK, FAKE_ACCOUNT, FAKE_NOW, FAKE_PAYEE_0ZK, FAKE_WORDS, OTHER_PAYMENT, allBlocked } from '../controller.testutil';
import { RAILGUN_BACKUP_FILE_NAME } from '../storage';
import { SOURCE_TRANSLATOR } from '../../../i18n/context';
import { button, mainHeading, mount, tx, type Mounted } from './panels.testutil';

const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../components/Common', async (original) => ({ ...(await original<typeof import('../../../components/Common')>()), downloadText: saved }));

beforeEach(() => { saved.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

const WORDS = FAKE_WORDS.join(' ');
const type = (label: string, value: string, root: HTMLElement = document.body): void => { fireEvent.change(within(root).getByLabelText(label), { target: { value } }); };
const valueOf = (label: string, root: HTMLElement = document.body): string => within(root).getByLabelText<HTMLInputElement>(label).value;
const region = (key: string): HTMLElement => screen.getByRole('region', { name: tx(key) });
const phase = (m: Mounted, p: Phase, over: Partial<ViewSnapshot> = {}): void => { m.show({ ...m.controller.getSnapshot(), ...over, phase: p }); };
const wallet = (m: Mounted, over: Partial<ShieldedWalletSnapshot>): void => { const w = m.controller.getSnapshot().wallet; if (w !== null) m.patch({ wallet: { ...w, ...over } }); };
const last = (m: Mounted): unknown => m.actions.at(-1);
const tickAll = async (m: Mounted, root: HTMLElement = document.body): Promise<void> => { for (const b of within(root).getAllByRole('checkbox')) await m.user.click(b); };
const text = (m: Mounted): string => m.container.textContent ?? '';
const TIME = (s: number): string => new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(s * 1000));

describe('WalletPanel', () => {
  it('lists each balance that is not spendable with its reason, and leaves out the empty ones', async () => {
    const m = await mount('ready');
    const balances = (): string => region('h.balances').textContent ?? '';
    expect(balances()).toContain('12.25 tUSD');
    expect(balances()).toContain(tx('bucket.shieldPending'));
    expect(balances()).not.toContain(tx('bucket.proofSubmitted')); // 0 tUSD
    expect(balances()).toContain(tx('wallet.asOf', { block: '200' }));
    const asset = m.controller.getSnapshot().assets[0];
    if (asset === undefined) throw new Error('fixture');
    const rest = [['ShieldBlocked', 'shieldBlocked'], ['ProofSubmitted', 'proofSubmitted'], ['MissingInternalPOI', 'missingInternal'], ['MissingExternalPOI', 'missingExternal'], ['Spent', 'spent']] as const;
    wallet(m, { asOfBlock: null, refreshing: true, balances: [{ asset, lines: [{ bucket: 'Spendable', amountText: '0 tUSD' }, ...rest.map(([bucket]) => ({ bucket, amountText: '0.5 tUSD' }))] }] });
    expect(balances()).toContain('0 tUSD');
    for (const [, key] of rest) expect(balances()).toContain(tx(`bucket.${key}`));
    expect(balances()).toContain(tx('wallet.noScan'));
    expect(balances()).toContain(tx('wallet.refreshing'));
    await m.user.click(button(tx('wallet.refresh')));
    expect(last(m)).toMatchObject({ name: 'refreshBalances', allowed: true });
  });

  it('T12 shows why an operation is blocked, once, and offers no way around it', async () => {
    const m = await mount('ready');
    const ops = (): HTMLButtonElement[] => ['h.deposit', 'h.transfer', 'h.withdrawal'].map((k) => within(region('h.move')).getByRole<HTMLButtonElement>('button', { name: tx(k) }));
    expect(ops().map((b) => b.disabled)).toEqual([false, false, false]);
    for (const [why, key] of [['journal-lost', 'journalLost'], ['payment-open', 'paymentOpen'], ['records-unreadable', 'recordsUnreadable'], ['storage-read-only', 'storageReadOnly'], ['restore-unfinished', 'restoreUnfinished'], ['runtime-not-ready', 'runtimeNotReady'], ['not-approved', 'notApproved']] as const) {
      wallet(m, { blocks: allBlocked(why) });
      expect(ops().map((b) => b.disabled)).toEqual([true, true, true]);
      expect(region('h.move').textContent?.split(tx(`block.${key}`))).toHaveLength(2);
    }
    wallet(m, { blocks: { deposit: null, 'private-transfer': 'backup-not-current', withdrawal: 'backup-not-current' } });
    expect(ops().map((b) => b.disabled)).toEqual([false, true, true]);
    const said = (ops()[1]?.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent).join(' ');
    expect(said).toContain(tx('block.backupNotCurrent'));
    await m.user.click(ops()[0] as HTMLButtonElement);
    expect(last(m)).toMatchObject({ name: 'startCompose', args: ['deposit'], allowed: true });
  });

  it('shows the 0zk address with what others can do with it, and that a full storage stops payments', async () => {
    const m = await mount('ready-storage-full');
    expect(text(m)).toContain(FAKE_0ZK);
    expect(text(m)).toContain(tx('wallet.addressHint'));
    expect(text(m)).toContain(tx('block.storageReadOnly'));
  });

  it('finds, connects and disconnects the public wallet, and warns about a second wallet with the same id', async () => {
    const m = await mount('ready');
    await m.user.click(button(tx('public.disconnect')));
    expect(last(m)).toMatchObject({ name: 'disconnectPayer', allowed: true });
    const none = { status: 'none', choices: [], name: null, address: null } as const;
    m.patch({ publicWallet: none });
    expect(text(m)).not.toContain(tx('public.none'));
    await m.user.click(button(tx('public.find')));
    expect(last(m)).toMatchObject({ name: 'findWallets', allowed: true });
    expect(await screen.findByText(tx('public.none'))).toBeTruthy();
    m.patch({ publicWallet: { ...none, choices: [{ id: 'a', name: 'One', icon: null, conflict: false }, { id: 'b', name: 'Two', icon: null, conflict: true }] } });
    expect(text(m)).toContain('announced twice');
    m.answer('connectPayer', { ok: false, why: 'input', code: 'wallet-wrong-chain' });
    await m.user.click(button(tx('public.connect', { name: 'Two' })));
    expect(last(m)).toMatchObject({ name: 'connectPayer', args: ['b'] });
    expect((await within(region('h.publicWallet')).findByRole('alert')).textContent).toBe(tx('input.walletWrongChain'));
    m.patch({ publicWallet: { ...none, status: 'connecting' } });
    expect(text(m)).toContain(tx('public.connecting'));
    m.patch({ busy: 'connectPayer' });
    await m.user.click(button(tx('public.stop')));
    expect(last(m)).toMatchObject({ name: 'disconnectPayer', allowed: true }); // ASMV-F5
    m.patch({ busy: null });
  });
});

describe('ComposePanel', () => {
  it.each([['compose-deposit', 'deposit', null], ['compose', 'private-transfer', 'compose.to0zk'], ['compose-withdrawal', 'withdrawal', 'compose.to0x']] as const)('%s has the fields of its operation', async (name, op, field) => {
    const m = await mount(name);
    for (const k of ['compose.to0zk', 'compose.to0x']) expect(screen.queryByLabelText(tx(k)) !== null, k).toBe(k === field);
    type(tx('compose.amount'), ' 1,5');
    const recipient = op === 'deposit' ? null : op === 'withdrawal' ? FAKE_ACCOUNT : FAKE_PAYEE_0ZK;
    if (field !== null) type(tx(field), recipient ?? '');
    await m.user.click(button(tx('compose.next')));
    // Exactly as typed: the panel does not repair an amount.
    expect(last(m)).toMatchObject({ name: 'quote', args: [{ asset: m.controller.getSnapshot().assets[0]?.address, amountText: ' 1,5', recipient }], allowed: true });
  });

  it('shows a problem of a field only after the user left it', async () => {
    const m = await mount('compose');
    const amount = screen.getByLabelText(tx('compose.amount'));
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(amount, { target: { value: 'abc' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(amount);
    expect(screen.getByRole('alert').textContent).toMatch(/digits/);
    fireEvent.change(amount, { target: { value: '1' } });
    expect(screen.queryByRole('alert')).toBeNull();
    const to = screen.getByLabelText(tx('compose.to0zk'));
    fireEvent.change(to, { target: { value: '0x12' } });
    fireEvent.blur(to);
    expect(screen.getByRole('alert').textContent).toBe(tx('recipient.not0zk'));
    await m.user.click(button(tx('back')));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
  });

  it('keeps the values of the last quote, marks the wrong ones, and can stop a quote', async () => {
    const m = await mount('compose-invalid');
    const input = m.controller.getSnapshot().compose?.input;
    expect(valueOf(tx('compose.amount'))).toBe(input?.amountText);
    expect(screen.getByLabelText(tx('compose.to0zk')).getAttribute('aria-invalid')).toBe('true');
    m.answer('quote', { ok: false, why: 'input', code: 'fields-invalid' });
    await m.user.click(button(tx('compose.next')));
    expect((await screen.findAllByRole('alert')).map((a) => a.textContent)).toContain(tx('input.fieldsInvalid'));
    m.show('quoting');
    expect(text(m)).toContain(tx('compose.quoting'));
    await m.user.click(button(tx('progress.stop')));
    expect(last(m)).toMatchObject({ name: 'cancelWork', allowed: true });
  });

  it('checks a changed value against the form, not against the last quote', async () => {
    await mount('compose-invalid');
    type(tx('compose.amount'), '1');
    expect(screen.getByLabelText(tx('compose.amount')).getAttribute('aria-invalid')).toBeNull();
  });
});

describe('RequestPanel', () => {
  const panel = (): HTMLElement => region('h.request');

  it('makes a request for the open invoice and shows what it gives away before the text can be copied or saved', async () => {
    const m = await mount('ready');
    expect(panel().textContent).toContain(tx('request.limits'));
    await m.user.click(button(tx('request.make')));
    expect(last(m)).toMatchObject({ name: 'makeRequest', args: [{ text: null, passphrase: null }], allowed: true });
    const box = await within(panel()).findByLabelText<HTMLTextAreaElement>(tx('request.label'), { selector: 'textarea' });
    expect([box.value, box.readOnly, box.getAttribute('spellcheck')]).toEqual(['{"synthetic":"request"}', true, 'false']);
    const said = within(panel()).getByText(/not encrypted/);
    for (const after of [box, within(panel()).getByRole('button', { name: /^Copy/ }), button(tx('request.save'))]) expect(said.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Each line of the disclosure is open to read, not behind a toggle.
    for (const li of within(panel()).getAllByText(/0zk address|digest of the invoice|passphrase on the invoice link|Send it only/)) expect(li.closest('details')).toBeNull();
    expect(panel().textContent).toContain(tx('request.expires', { amount: '1.5 tUSD', time: TIME(FAKE_NOW + 3600) }));
    await m.user.click(button(tx('request.save')));
    expect(saved).toHaveBeenCalledWith('ghostpay-railgun-request.json', '{"synthetic":"request"}', 'application/json');
  });

  it('asks for the invoice passphrase only when it is needed, and empties it before the answer', async () => {
    const m = await mount('ready');
    m.answer('makeRequest', { ok: false, why: 'input', code: 'invoice-passphrase-needed' });
    type(tx('invoice.label'), ' https://example.invalid/#x ', panel());
    expect(within(panel()).queryByLabelText(tx('invoice.pass'))).toBeNull();
    await m.user.click(button(tx('request.make')));
    const pass = await within(panel()).findByLabelText<HTMLInputElement>(tx('invoice.pass'));
    expect(pass.type).toBe('password');
    let answer: ((r: ActionResult<MadeRequest>) => void) | undefined;
    m.answer('makeRequest', () => new Promise((r) => { answer = r; }));
    fireEvent.change(pass, { target: { value: 'invoice pass' } });
    fireEvent.click(button(tx('request.make')));
    expect(last(m)).toMatchObject({ args: [{ text: ' https://example.invalid/#x ', passphrase: 'invoice pass' }] });
    expect(pass.value).toBe('');
    await act(async () => { answer?.({ ok: false, why: 'input', code: 'invoice-passphrase-wrong' }); await Promise.resolve(); });
    expect(within(panel()).getByRole('alert').textContent).toBe(tx('input.invoicePassphraseWrong'));
    expect(valueOf(tx('invoice.label'), panel())).toBe(' https://example.invalid/#x ');
    // MRG-1: the browser could not finish. The user can try the same link again, and the note goes away with the link.
    m.answer('makeRequest', { ok: false, why: 'input', code: 'invoice-unavailable' });
    fireEvent.change(pass, { target: { value: 'invoice pass' } });
    await m.user.click(button(tx('request.make')));
    expect((await within(panel()).findByRole('alert')).textContent).toBe(SOURCE_TRANSLATOR.t('error.invoice.verificationUnavailable'));
    expect(within(panel()).getByLabelText(tx('invoice.pass'))).toBeTruthy();
    type(tx('invoice.label'), 'https://example.invalid/#y', panel());
    expect(within(panel()).queryByRole('alert')).toBeNull();
  });

  it('explains missing keys, a failed download, and a wallet that cannot make requests', async () => {
    const m = await mount('ready');
    saved.mockImplementation(() => { throw new Error('blocked'); });
    await m.user.click(button(tx('request.make')));
    await m.user.click(await screen.findByRole('button', { name: tx('request.save') }));
    expect(within(panel()).getByRole('alert').textContent).toBe(tx('downloadFailed'));
    m.answer('makeRequest', { ok: false, why: 'input', code: 'session-missing' });
    await m.user.click(button(tx('request.make')));
    expect((await within(panel()).findByRole('alert')).textContent).toBe(tx('input.sessionMissing'));
    expect(within(panel()).queryByLabelText(tx('request.label'))).toBeNull(); // the old text is not offered for a refused request
    wallet(m, { canRequest: false });
    expect(button(tx('request.make')).disabled).toBe(true);
    expect(panel().textContent).toContain(tx('request.off'));
  });
});

describe('PayRequestPanel', () => {
  const panel = (): HTMLElement => region('h.pay');

  it('ASM-2 says at the button why a request cannot be opened now, and keeps the button closed', async () => {
    const m = await mount('ready-storage-full');
    const open = button(tx('pay.open'));
    expect(open.disabled).toBe(true);
    expect(panel().textContent).toContain(tx('block.storageReadOnly'));
    expect(document.getElementById(open.getAttribute('aria-describedby') ?? '')?.textContent).toBe(tx('block.storageReadOnly'));
    m.show('ready');
    expect(button(tx('pay.open')).disabled).toBe(false);
    expect(panel().textContent).not.toContain(tx('block.storageReadOnly'));
  });

  it('opens a request with the invoice, and says before the review what it does not change', async () => {
    const m = await mount('ready');
    expect(panel().textContent).toContain(tx('pay.limits'));
    type(tx('request.label'), '{"synthetic":"request"}', panel());
    type(tx('invoice.label'), 'link', panel());
    await m.user.click(button(tx('pay.open')));
    expect(last(m)).toMatchObject({ name: 'openRequest', args: [{ requestText: '{"synthetic":"request"}', invoice: { text: 'link', passphrase: null } }], allowed: true });
    m.answer('openRequest', { ok: false, why: 'input', code: 'invoice-already-used' });
    await m.user.click(button(tx('pay.open')));
    expect((await within(panel()).findByRole('alert')).textContent).toBe(tx('input.invoiceAlreadyUsed'));
  });

  it('shows the fixed values read only, with an honest text about the signer', async () => {
    const m = await mount('compose-request');
    const r = m.controller.getSnapshot().payRequest;
    if (r === null) throw new Error('fixture');
    expect(m.container.querySelectorAll('input, textarea, select')).toHaveLength(0);
    for (const x of [r.recipient, r.amountText, r.signer, r.invoiceDigest, r.requestDigest, TIME(r.expiresAt), tx('pay.notPinned'), tx('pay.limits')]) expect(text(m)).toContain(x);
    m.patch({ payRequest: { ...r, trust: 'pinned' } });
    expect(text(m)).toContain(tx('pay.pinned'));
    expect(text(m)).not.toMatch(/verified seller/i);
    await m.user.click(button(tx('compose.next')));
    expect(last(m)).toMatchObject({ name: 'quote', args: [null], allowed: true });
    await m.user.click(button(tx('back')));
    expect(last(m)).toMatchObject({ name: 'back' });
  });
});

describe('ReviewPanel', () => {
  const eligible = (m: Mounted, over: Partial<NonNullable<ViewSnapshot['review']>> = {}): void => {
    const r = m.controller.getSnapshot().review;
    if (r !== null) m.patch({ review: { ...r, eligibility: null, ...over } });
  };

  it('shows every fee line and every acknowledgement, and hands over exactly the shown payment', async () => {
    const m = await mount('review');
    eligible(m);
    const r = m.controller.getSnapshot().review;
    if (r === null) throw new Error('fixture');
    const table = m.container.querySelector('.rg-fee-table')?.textContent ?? '';
    for (const l of r.fees.lines) for (const x of [l.label, l.amountText, l.howText, l.payerText, l.sourceText]) expect(table).toContain(x);
    for (const a of r.authorization.acknowledgements) expect(screen.getByRole('checkbox', { name: a.text })).toBeTruthy();
    expect(text(m)).toContain(tx('review.gas'));
    expect(text(m)).toContain(tx('review.ends', { time: TIME(r.expiresAt) }));
    expect(button('Continue').disabled).toBe(true);
    await tickAll(m);
    await m.user.click(button('Continue'));
    expect(last(m)).toMatchObject({ name: 'authorize', args: [{ intentDigest: r.intentDigest, consent: r.authorization.consent }], allowed: true });
  });

  it.each(['backup-not-current', 'journal-lost', 'payment-open', 'runtime-not-ready', 'wallet-not-connected', 'fees-blocked', 'not-eligible', null] as const)('T12 keeps Continue disabled with every item ticked when the payment is blocked: %s', async (blocked) => {
    const m = await mount('review');
    eligible(m, { canContinue: false, blocked });
    await tickAll(m);
    expect(button('Continue').disabled).toBe(true);
    const why = { 'backup-not-current': 'block.backupNotCurrent', 'journal-lost': 'block.journalLost', 'payment-open': 'block.paymentOpen', 'runtime-not-ready': 'block.runtimeNotReady', 'wallet-not-connected': 'input.walletNotConnected', 'fees-blocked': 'block.feesBlocked', 'not-eligible': 'block.notEligible', none: 'refusal.notAllowed' }[blocked ?? 'none'];
    const said = document.getElementById(button('Continue').getAttribute('aria-describedby') ?? '')?.textContent;
    expect(said).toBe(tx(why));
    expect(screen.queryByRole('button', { name: /anyway|override|ignore/i })).toBeNull();
    fireEvent.click(button('Continue'));
    expect(m.called()).not.toContain('authorize');
  });

  it('T12 a view that says the tokens cannot be spent keeps Continue disabled, whatever canContinue says', async () => {
    const m = await mount('review');
    expect(m.controller.getSnapshot().review).toMatchObject({ canContinue: true, eligibility: { canSpend: false } });
    await tickAll(m);
    expect(button('Continue').disabled).toBe(true);
    expect(text(m)).toContain(tx('block.notEligible'));
  });

  it('clears the ticks for another payment, and goes back without a decision', async () => {
    const m = await mount('review');
    eligible(m);
    await tickAll(m);
    expect(button('Continue').disabled).toBe(false);
    const r = m.controller.getSnapshot().review;
    if (r !== null) m.patch({ review: { ...r, intentDigest: OTHER_PAYMENT, authorization: { ...r.authorization, intentDigest: OTHER_PAYMENT } } });
    expect(button('Continue').disabled).toBe(true);
    expect(screen.getAllByRole<HTMLInputElement>('checkbox').some((b) => b.checked)).toBe(false);
    await m.user.click(button('Cancel'));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
  });

  it('offers to connect a wallet in the review, and shows a refused hand-over', async () => {
    const m = await mount('review-no-wallet');
    await m.user.click(button(tx('public.find')));
    expect(last(m)).toMatchObject({ name: 'findWallets', allowed: true });
    m.show('review');
    eligible(m);
    m.answer('authorize', { ok: false, why: 'stale' });
    await tickAll(m);
    await m.user.click(button('Continue'));
    expect((await screen.findByRole('alert')).textContent).toBe(tx('refusal.stale'));
    m.patch({ busy: 'authorize' });
    expect(button('Continue').disabled).toBe(true);
  });
});

describe('ProgressPanel', () => {
  it('shows the proof as a labelled progress bar and can stop it', async () => {
    const m = await mount('authorizing');
    const bar = screen.getByRole('progressbar', { name: tx('h.authorizing') });
    expect(bar.getAttribute('aria-valuetext')).toBe(m.controller.getSnapshot().progress?.valueText);
    expect(text(m)).toContain(tx('progress.keep'));
    await m.user.click(button(tx('progress.stop')));
    expect(last(m)).toMatchObject({ name: 'cancelWork', allowed: true });
    m.show('authorizing-prepare');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(text(m)).toContain(tx('progress.prepare'));
    expect(button(tx('progress.stop')).disabled).toBe(false); // allowed next to the running action
  });

  it('has one polite live region, which speaks for a new stage and stays silent on a percent tick', async () => {
    const m = await mount('authorizing');
    const p = m.controller.getSnapshot().progress;
    if (p === null) throw new Error('fixture');
    const live = [...m.container.querySelectorAll('[aria-live], [role="status"]')];
    expect(live).toHaveLength(1);
    const before = live[0]?.textContent;
    const spoken = vi.fn();
    const watch = new MutationObserver(spoken);
    watch.observe(live[0] as Node, { childList: true, characterData: true, subtree: true });
    for (let s = 1; s <= 12; s++) m.patch({ progress: { ...p, percent: s, valueText: `Working, ${String(s)} percent` } });
    await Promise.resolve();
    expect(live[0]?.textContent).toBe(before);
    expect(spoken).not.toHaveBeenCalled();
    m.patch({ progress: { ...p, label: 'Next stage' } });
    expect(live[0]?.textContent).toContain('Next stage');
    watch.disconnect();
  });

  it('names each step of the hand-off, its state, and what a lock does not stop', async () => {
    const m = await mount('wallet-approval-confirming');
    const steps = [...m.container.querySelectorAll('.rg-steps li')].map((li) => li.textContent);
    expect(steps).toEqual([tx('handOff.step', { n: 1, total: 2, step: 'approval', state: 'now' }), tx('handOff.step', { n: 2, total: 2, step: 'settlement', state: 'next' })]);
    expect(steps[1]).toMatch(/not started$/);
    expect(text(m)).toContain(tx('handOff.confirming'));
    expect(text(m)).toContain(tx('handOff.lock'));
    expect(screen.queryByRole('button', { name: tx('progress.stop') })).toBeNull();
    phase(m, { k: 'wallet', index: 1, total: 2, step: 'settlement', stage: 'ask' });
    expect(m.container.querySelector('.rg-steps li')?.textContent).toBe(tx('handOff.step', { n: 1, total: 2, step: 'approval', state: 'done' }));
    expect(text(m)).toContain(tx('handOff.ask'));
  });
});

describe('ActivityPanel', () => {
  it('lists the payments with state in words, and opens one', async () => {
    const m = await mount('ready');
    const list = region('h.payments');
    expect(list.textContent).toContain('Confirmed on chain');
    expect(list.textContent).toContain('1.5 tUSD');
    await m.user.click(within(list).getByRole('button', { name: new RegExp(`^${tx('activity.open')}`) }));
    expect(last(m)).toMatchObject({ name: 'openPayment', args: [OTHER_PAYMENT], allowed: true });
    m.patch({ activity: [] });
    expect(region('h.payments').textContent).toContain(tx('activity.none'));
  });

  it('says that the record was lost, and not that there were no payments, in a wallet that can only be viewed', async () => {
    const m = await mount('ready-view-only');
    m.patch({ activity: [] });
    expect(region('h.payments').textContent).toContain(tx('activity.noneKnown'));
    expect(region('h.payments').textContent).not.toContain(tx('activity.none'));
  });

  it('asks the wallet again only after a tick about the first request', async () => {
    const m = await mount('not-sent');
    expect(text(m)).toContain(tx('activity.notSent', { n: 1, total: 1 }));
    const retry = button(tx('activity.retry'));
    expect(retry.disabled).toBe(true);
    await m.user.click(screen.getByRole('checkbox', { name: tx('activity.maybeOpen') }));
    await m.user.click(retry);
    expect(last(m)).toMatchObject({ name: 'retrySend', args: [{ understood: true }], allowed: true });
    const p = m.controller.getSnapshot().payment;
    if (p !== null) m.patch({ payment: { ...p, canRetrySend: false } });
    expect(screen.queryByRole('button', { name: tx('activity.retry') })).toBeNull();
    expect(text(m)).toContain(tx('activity.noRetry'));
    await m.user.click(button(tx('activity.stop')));
    expect(last(m)).toMatchObject({ name: 'openAbandon', allowed: true });
  });

  it('offers the same request again also for a watched payment, but only while the transaction is in memory', async () => {
    const m = await mount('submitted');
    expect(screen.queryByRole('button', { name: tx('activity.retry') })).toBeNull();
    const p = m.controller.getSnapshot().payment;
    if (p !== null) m.patch({ payment: { ...p, canRetrySend: true } });
    expect(button(tx('activity.retry')).disabled).toBe(true);
  });

  it('checks the chain now, shows the hash, and offers to stop waiting through the review', async () => {
    const m = await mount('submitted');
    expect(text(m)).toContain(tx('activity.auto'));
    expect(text(m)).toContain(m.controller.getSnapshot().payment?.txHashes[0]);
    await m.user.click(button(tx('activity.check')));
    expect(last(m)).toMatchObject({ name: 'reconcile', allowed: true });
    m.show('reconciling');
    expect(text(m)).toContain(tx('activity.reconciling'));
    m.show('submitted-pending');
    expect(screen.getAllByRole('button', { name: /^Stop waiting/ })).toHaveLength(1);
    await m.user.click(button(/^Stop waiting/));
    expect(last(m)).toMatchObject({ name: 'openAbandon', allowed: true });
    await m.user.click(button(tx('activity.toWallet')));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
  });

  it.each(['result', 'result-failed', 'result-abandoned'] as const)('%s shows the text of the ui model once per component and leads back', async (name) => {
    const m = await mount(name);
    const p = m.controller.getSnapshot().payment;
    expect(text(m)).toContain(p?.status.label);
    expect(text(m)).toContain(p?.reconcile?.label);
    await m.user.click(button(tx('activity.toWallet')));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
  });

  it('a payment that never left this device can be closed through the review', async () => {
    const m = await mount('result');
    const p = m.controller.getSnapshot().payment;
    if (p === null) throw new Error('fixture');
    phase(m, { k: 'result', status: 'not-submitted' }, { payment: { ...p, reconcile: null, status: { ...p.status, terminal: false } } });
    await m.user.click(button(tx('activity.stop')));
    expect(last(m)).toMatchObject({ name: 'openAbandon', allowed: true });
  });

  it('stops waiting only after every item, for the shown payment, and says why it cannot', async () => {
    const m = await mount('abandon-review');
    const a = m.controller.getSnapshot().abandon;
    if (a === null) throw new Error('fixture');
    const go = button(a.confirmText ?? '-');
    expect(go.disabled).toBe(true);
    await tickAll(m);
    await m.user.click(go);
    expect(last(m)).toMatchObject({ name: 'confirmAbandon', args: [{ intentDigest: a.payment?.intentDigest, consent: a.consent }], allowed: true });
    await m.user.click(button('Keep waiting'));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
    m.show('abandon-blocked');
    expect(text(m)).toContain(m.controller.getSnapshot().abandon?.blockedReason);
    expect(screen.queryByRole('checkbox')).toBeNull();
    await m.user.click(button(tx('back')));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
  });
});

describe('RecoveryPanel', () => {
  const camel = (s: string): string => s.replace(/-(.)/g, (_, c: string) => c.toUpperCase());

  it('names each reason, and offers the restore for each one that has a wallet', async () => {
    const m = await mount('needs-recovery');
    for (const why of RECOVERY_REASONS) {
      phase(m, { k: 'needs-recovery', why });
      expect(text(m), why).toContain(tx(`recovery.${camel(why)}`));
      expect(screen.queryByRole('button', { name: tx('restore.again') }) !== null, why).toBe(why !== 'wallet-unseen' && why !== 'import-unfinished');
      expect(screen.queryByRole('button', { name: tx('recovery.startOver') }) !== null, why).toBe(why === 'import-unfinished');
      expect(screen.queryByRole('button', { name: tx('recovery.viewOnly') }) !== null, why).toBe(why === 'unresolved');
      expect(screen.queryByRole('button', { name: tx('danger.button') })).not.toBeNull();
    }
    phase(m, { k: 'needs-recovery', why: 'engine-empty' });
    m.answer('restore', () => new Promise(() => undefined));
    type(tx('words.label'), WORDS);
    fireEvent.click(button(tx('restore.again')));
    expect(last(m)).toMatchObject({ name: 'restore', args: [{ kind: 'again', words: WORDS }], allowed: true });
    expect(valueOf(tx('words.label'))).toBe('');
  });

  it('V3-ASM-F2: an unfinished import says that the wallet on the chain is untouched, and one button leads back to the restore', async () => {
    const m = await mount('recovery-import-unfinished');
    expect(text(m)).not.toContain(tx('recovery.walletUnseen'));
    expect(tx('recovery.importUnfinished')).toMatch(/did not finish.*not changed.*12 words/);
    expect(tx('recovery.importUnfinished')).not.toMatch(/nobody|never shown/);
    await m.user.click(button(tx('recovery.startOver')));
    expect(last(m)).toMatchObject({ name: 'wipeAll', args: [{ understood: true }], allowed: true });
  });

  it('shows the restore as progress with its block and can stop it', async () => {
    const m = await mount('restoring');
    expect(screen.getByRole('progressbar', { name: tx('h.restoring') })).toBeTruthy();
    phase(m, { k: 'restoring', pass: 2, phase: 'scanning' as never, block: 1234 }, { progress: null });
    expect(text(m)).toContain(tx('recovery.atBlock', { block: '1234' }));
    await m.user.click(button(tx('recovery.stop')));
    expect(last(m)).toMatchObject({ name: 'cancelWork', allowed: true });
  });

  it('accepts a loss only with every item ticked and the words typed again', async () => {
    const m = await mount('loss-review');
    const review = m.controller.getSnapshot().recovery?.loss?.review;
    const accept = button(review?.confirmText ?? '-');
    expect(accept.disabled).toBe(true);
    await tickAll(m);
    await m.user.click(accept);
    expect(m.called()).not.toContain('acceptLoss');
    expect(screen.getByRole('alert').textContent).toBe(tx('input.wordsMalformed'));
    m.answer('acceptLoss', () => new Promise(() => undefined));
    type(tx('words.label'), WORDS);
    await m.user.click(accept);
    expect(last(m)).toMatchObject({ name: 'acceptLoss', args: [{ words: WORDS, consent: review?.consent }], allowed: true });
    expect(valueOf(tx('words.label'))).toBe('');
  });

  it('a loss that cannot be accepted offers only to look at the balance', async () => {
    const m = await mount('loss-switched-off');
    expect(text(m)).toContain(m.controller.getSnapshot().recovery?.loss?.review.blockedReason);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(text(m)).toContain(tx('recovery.viewOnlyHint'));
    await m.user.click(button(tx('recovery.viewOnly')));
    expect(last(m)).toMatchObject({ name: 'continueViewOnly', allowed: true });
    m.show('loss-waiting');
    // After more blocks the same restore is done again.
    type(tx('words.label'), WORDS);
    await m.user.click(button(tx('restore.again')));
    expect(last(m)).toMatchObject({ name: 'restore', args: [{ kind: 'again', words: WORDS }], allowed: true });
  });

  it('gives up a payment that may be paid: from the report, with the words only when they are needed', async () => {
    const m = await mount('loss-review');
    const found = m.snapshots.phases['possibly-paid-review'].recovery?.report;
    const r = m.controller.getSnapshot().recovery;
    if (found == null || r === null) throw new Error('fixture');
    m.patch({ recovery: { ...r, report: found } });
    await m.user.click(button('Give up this payment…'));
    expect(last(m)).toMatchObject({ name: 'openPossiblyPaid', args: [OTHER_PAYMENT], allowed: true });

    m.show('possibly-paid-review');
    expect(screen.queryByLabelText(tx('words.label'))).toBeNull();
    const consent = m.controller.getSnapshot().recovery?.possiblyPaid?.consent;
    await tickAll(m);
    await m.user.click(button('Give up this payment'));
    expect(last(m)).toMatchObject({ name: 'confirmPossiblyPaid', args: [{ words: null, consent }], allowed: true });

    m.show('possibly-paid-loss-accepted');
    await tickAll(m);
    m.actions.length = 0;
    await m.user.click(button('Give up this payment'));
    expect(m.actions).toEqual([]);
    expect(screen.getByRole('alert').textContent).toBe(tx('input.wordsMalformed'));
    type(tx('words.label'), WORDS);
    await m.user.click(button('Give up this payment'));
    expect(last(m)).toMatchObject({ name: 'confirmPossiblyPaid', args: [{ words: WORDS, consent }], allowed: true });
    await m.user.click(button('Keep waiting'));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
  });

  it('a payment that cannot be given up shows why and leads back', async () => {
    const m = await mount('possibly-paid-review');
    const r = m.controller.getSnapshot().recovery;
    if (r?.possiblyPaid == null) throw new Error('fixture');
    m.patch({ recovery: { ...r, possiblyPaid: { ...r.possiblyPaid, allowed: false, consent: null, confirmText: null, blockedReason: 'synthetic reason' } } });
    expect(text(m)).toContain('synthetic reason');
    await m.user.click(button(tx('back')));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
  });

  it('saves a backup file: says what it does not hold, empties the passphrase first, and names old files', async () => {
    const m = await mount('ready-backup-old');
    const form = region('h.backupFile');
    for (const k of ['backup.text', 'backup.rollback']) expect(form.textContent).toContain(tx(k));
    expect(form.textContent).toContain(tx('backup.behind', { exported: 3, current: 4 }));
    type(tx('pass.new'), 'file passphrase', form);
    type(tx('pass.repeat'), 'file passphrase', form);
    fireEvent.click(button(tx('backup.button')));
    expect(last(m)).toMatchObject({ name: 'exportBackup', args: ['file passphrase'], allowed: true });
    expect([valueOf(tx('pass.new'), form), valueOf(tx('pass.repeat'), form)]).toEqual(['', '']);
    expect(await within(form).findByText(tx('backup.saved'))).toBeTruthy();
    expect(saved).toHaveBeenCalledWith('ghostpay-railgun-backup.json', '{"synthetic":"backup"}', 'application/json');
    expect(m.container.innerHTML).not.toContain('"synthetic":"backup"');

    const r = m.controller.getSnapshot().recovery;
    if (r === null) throw new Error('fixture');
    m.patch({ recovery: { ...r, file: { currentSequence: 4, exportedSequence: null, behind: true } } });
    expect(region('h.backupFile').textContent).toContain(tx('backup.never'));
    m.patch({ recovery: { ...r, file: { currentSequence: 4, exportedSequence: 4, behind: false } } });
    expect(region('h.backupFile').textContent).toContain(tx('backup.current', { current: 4 }));
  });

  it('gives the backup file its fixed name, whatever name comes with the text', async () => {
    const m = await mount('ready');
    m.answer('exportBackup', { ok: true, value: { fileName: 'backup-0x7e57.json', text: '{}', sequence: 4 } });
    const form = region('h.backupFile');
    for (const k of ['pass.new', 'pass.repeat']) type(tx(k), 'file passphrase', form);
    await m.user.click(button(tx('backup.button')));
    expect(saved).toHaveBeenCalledWith(RAILGUN_BACKUP_FILE_NAME, '{}', 'application/json');
  });

  it('says when the browser refused the backup download', async () => {
    const m = await mount('ready');
    saved.mockImplementation(() => { throw new Error('blocked'); });
    const form = region('h.backupFile');
    type(tx('pass.new'), 'file passphrase', form);
    type(tx('pass.repeat'), 'file passphrase', form);
    await m.user.click(button(tx('backup.button')));
    expect((await within(form).findByRole('alert')).textContent).toBe(tx('downloadFailed'));
    expect(within(form).queryByText(tx('backup.saved'))).toBeNull();
  });

  it('starts the check of the words, and repairs or cancels a record that cannot be read', async () => {
    const m = await mount('ready-backup-old');
    await m.user.click(button('Confirm backup…'));
    expect(last(m)).toMatchObject({ name: 'recheckBackup', allowed: true });
    m.show('ready-unreadable');
    await m.user.click(button('Repair this record'));
    expect(last(m)).toMatchObject({ name: 'repairRecord', args: [OTHER_PAYMENT], allowed: true });
    const r = m.controller.getSnapshot().recovery;
    const one = r?.unreadable?.records[0];
    if (r?.unreadable == null || one === undefined) throw new Error('fixture');
    m.patch({ recovery: { ...r, unreadable: { ...r.unreadable, records: [{ ...one, action: 'cancel' }] } } });
    m.answer('cancelRecord', { ok: false, why: 'busy' });
    await m.user.click(button('Cancel this attempt…'));
    // It only opens the review. The repair above is still the last action (V3-PANELS-5).
    expect(last(m)).toMatchObject({ name: 'repairRecord' });
    await m.user.click(screen.getByRole('checkbox', { name: 'I want to cancel this attempt.' }));
    await m.user.click(button('Cancel attempt'));
    expect(last(m)).toMatchObject({ name: 'cancelRecord', args: [OTHER_PAYMENT] });
    expect((await screen.findAllByRole('alert')).map((a) => a.textContent)).toContain(tx('refusal.busy'));
  });
});

describe('refusals', () => {
  it('shows each fixed reason next to the control, nothing for a closed view, and nothing twice for an error view', async () => {
    const m = await mount('ready');
    const move = (): HTMLElement => region('h.move');
    const start = async (r: ActionResult): Promise<void> => { m.answer('startCompose', r); await m.user.click(within(move()).getByRole('button', { name: tx('h.deposit') })); };
    for (const [why, key] of [['not-allowed', 'notAllowed'], ['busy', 'busy'], ['stale', 'stale'], ['cancelled', 'cancelled'], ['locked', 'locked']] as const) {
      await start({ ok: false, why });
      expect((await within(move()).findByRole('alert')).textContent).toBe(tx(`refusal.${key}`));
    }
    await start({ ok: false, why: 'disposed' });
    expect(within(move()).queryByRole('alert')).toBeNull();
    const view = m.snapshots.variants['compose-error'].error;
    if (view === null) throw new Error('fixture');
    await start({ ok: false, why: 'error', view });
    expect(within(move()).queryByRole('alert')).toBeNull();
    await start({ ok: false, why: 'input', code: 'operation-blocked' });
    expect((await within(move()).findByRole('alert')).textContent).toBe(tx('input.operationBlocked'));
  });

  // The phase changes while such an action runs, so the form that started it is gone when the answer comes.
  it.each([
    ['no-vault', 'unlocking', 'restore', 'input.wordsWrong', { ok: false, why: 'input', code: 'words-wrong' }],
    ['needs-recovery', 'restoring', 'restore', 'input.wordsWrong', { ok: false, why: 'input', code: 'words-wrong' }],
    ['needs-recovery', 'restoring', 'restore', 'vault.quota', { ok: false, why: 'vault', code: 'quota' }],
    ['needs-recovery', 'restoring', 'restore', null, { ok: false, why: 'cancelled' }],
  ] as const)('%s: an answer after %s is shown under the main heading until the next action', async (from, between, action, key, refusal) => {
    const m = await mount(from);
    let answer: ((r: ActionResult) => void) | undefined;
    m.answer(action, () => { m.show(between); return new Promise<ActionResult>((r) => { answer = r; }); });
    if (from === 'no-vault') {
      await m.user.click(screen.getByRole('radio', { name: tx('restore.fromWords') }));
      const form = region('h.restore');
      for (const k of ['words.label', 'pass.new', 'pass.repeat']) type(tx(k), WORDS, form);
    } else {
      type(tx('words.label'), WORDS);
    }
    await m.user.click(button(from === 'no-vault' ? tx('restore.button') : tx('restore.again')));
    m.show(from);
    await act(async () => { answer?.(refusal); await Promise.resolve(); });
    const alerts = (): (string | null)[] => screen.queryAllByRole('alert').map((a) => a.textContent);
    expect(alerts()).toEqual(key === null ? [] : [tx(key)]);
    if (key !== null) expect(mainHeading(m.container).nextElementSibling?.textContent).toBe(tx(key));
    // Another phase, or the next action, clears it.
    m.show('locked');
    m.show(from);
    expect(alerts()).toEqual([]);
  });

  it('does not repeat a storage problem that the phase already says', async () => {
    const m = await mount('locked');
    m.answer('unlock', () => { m.show('unlocking'); m.show('locked-wrong-passphrase'); return { ok: false, why: 'vault', code: 'wrong-passphrase' }; });
    type(tx('pass.label'), 'x');
    await m.user.click(button(tx('unlock.button')));
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([tx('vault.wrongPassphrase')]);
  });

  it('a refusal of one phase is not shown in the next one of the same panel', async () => {
    const m = await mount('submitted');
    m.answer('reconcile', { ok: false, why: 'busy' });
    await m.user.click(button(tx('activity.check')));
    expect((await screen.findByRole('alert')).textContent).toBe(tx('refusal.busy'));
    m.show('result');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('disables the actions while one is running', async () => {
    const m = await mount('ready');
    m.patch({ busy: 'refreshBalances' });
    const names: ComposeOperation[] = ['deposit', 'private-transfer', 'withdrawal'];
    expect(names).toHaveLength(3);
    for (const b of [tx('h.deposit'), tx('danger.button')]) expect(button(b).disabled, b).toBe(true);
    // W4-PEOPLE-04: these keep the focus, so they are marked as disabled and ignore the press.
    const before = m.called();
    for (const b of [tx('wallet.refresh'), tx('request.make'), tx('pay.open'), tx('backup.button'), tx('sepolia.button')]) {
      expect(button(b).getAttribute('aria-disabled'), b).toBe('true');
      await m.user.click(button(b));
    }
    expect(m.called()).toEqual(before);
    expect(button(tx('lock')).disabled).toBe(false);
    expect(mainHeading(m.container)).toBeTruthy();
  });
});
