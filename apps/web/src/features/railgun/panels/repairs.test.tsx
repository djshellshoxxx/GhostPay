// @vitest-environment jsdom
// Regression tests for the independent review of the panels. The finding id is in each name.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { abandonReviewView, reconcileView, transactionStatusView, type ReconcileViewInput } from '@ghostpay/settlement-railgun';
import { I18nProvider } from '../../../i18n/context';
import { notifyAppLock } from '../../../lib/appLock';
import type { ActionName, ComposeOperation, RecoverySnapshot, ViewSnapshot } from '../contract';
import { FAKE_WORDS, OTHER_PAYMENT, fakePayment } from '../controller.testutil';
import { button, expectAccessible, mainHeading, mount, tx, type Mounted } from './panels.testutil';

const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../components/Common', async (original) => ({ ...(await original<typeof import('../../../components/Common')>()), downloadText: saved }));

beforeEach(() => { saved.mockReset(); });
afterEach(() => { Reflect.deleteProperty(Element.prototype, 'scrollIntoView'); });

const WORDS = FAKE_WORDS.join(' ');
const PASS = 'fake passphrase 01';
const type = (label: string, value: string, root: HTMLElement = document.body): void => { fireEvent.change(within(root).getByLabelText(label), { target: { value } }); };
const region = (key: string): HTMLElement => screen.getByRole('region', { name: tx(key) });
const names = (m: Mounted): string[] => m.actions.map((a) => a.name);
const stops = (): (string | null)[] => screen.queryAllByRole('button', { name: /^Stop waiting/ }).map((b) => b.textContent);
const alerts = (root: HTMLElement = document.body): (string | null)[] => within(root).queryAllByRole('alert').map((a) => a.textContent);
const recovery = (m: Mounted, over: Partial<RecoverySnapshot>): void => { const r = m.controller.getSnapshot().recovery; if (r !== null) m.patch({ recovery: { ...r, ...over } }); };
const settle = async (run: () => void): Promise<void> => { await act(async () => { run(); await Promise.resolve(); await Promise.resolve(); }); };
const deferred = <T,>(): { readonly promise: Promise<T>; readonly done: (v: T) => void } => { let done: (v: T) => void = () => undefined; const promise = new Promise<T>((r) => { done = r; }); return { promise, done }; };

describe('V3-PANELS-1 a payment that is not over can always be closed', () => {
  it.each(['authorized', 'proving', 'proved'] as const)('V3-PANELS-1 before it was sent (%s): the way to close it stays after a check of the chain', async (state) => {
    const m = await mount('result');
    const s = m.controller.getSnapshot();
    const before = fakePayment(OTHER_PAYMENT, state, null, { txHashes: [] });
    m.show({ ...s, phase: { k: 'result', status: 'not-submitted' }, payment: before });
    expect(stops()).toEqual([tx('activity.stop')]);
    m.answer('reconcile', () => {
      const reconcile = reconcileView({ status: 'not-submitted', state, evidence: 'none', abandonable: false, feeCheck: 'not-applicable', everSubmitted: false });
      act(() => { m.show({ ...s, phase: { k: 'result', status: 'not-submitted' }, payment: { ...before, reconcile } }); });
      return { ok: true, value: null };
    });
    await m.user.click(button(tx('activity.check')));
    expect(m.controller.getSnapshot().payment?.reconcile?.status).toBe('not-submitted');
    expect(stops()).toEqual([tx('activity.stop')]);
    await m.user.click(button(tx('activity.stop')));
    expect(m.actions.at(-1)).toMatchObject({ name: 'openAbandon', allowed: true });
  });

  // The results that the provider can give for each state. Whatever the review allows has exactly one button that leads to it.
  const HASH = `0x${'ef'.repeat(32)}`;
  const base = { state: 'submitted', evidence: 'no-receipt', abandonable: false, feeCheck: 'not-applicable', everSubmitted: true } as const;
  const RESULTS: readonly (readonly [string, ComposeOperation, ReconcileViewInput])[] = [
    ['authorized', 'deposit', { ...base, status: 'not-submitted', state: 'authorized', evidence: 'none', everSubmitted: false }],
    ['proved', 'withdrawal', { ...base, status: 'not-submitted', state: 'proved', evidence: 'none', everSubmitted: false }],
    ['nothing found, too early', 'private-transfer', { ...base, status: 'pending' }],
    ['nothing found at the depth', 'private-transfer', { ...base, status: 'pending', abandonable: true }],
    ['failed, can be sent again', 'private-transfer', { ...base, status: 'pending', evidence: 'reverted-replayable', abandonable: true }],
    ['search not finished', 'deposit', { ...base, status: 'pending', evidence: 'log-range-too-large' }],
    ['matching deposit', 'deposit', { ...base, status: 'needs-scan', evidence: 'receipt-not-bound', matchingDeposit: true }],
    ['maybe paid', 'withdrawal', { ...base, status: 'needs-scan', evidence: 'nullifier-spent', possiblyPaidIn: HASH }],
    ['needs a scan', 'withdrawal', { ...base, status: 'needs-scan', evidence: 'nullifier-spent' }],
    ['given up, maybe paid', 'private-transfer', { ...base, status: 'needs-scan', state: 'abandoned', evidence: 'nullifier-spent', possiblyPaidIn: HASH }],
    ['included', 'deposit', { ...base, status: 'included', state: 'included', evidence: 'receipt' }],
    ['confirmed', 'deposit', { ...base, status: 'confirmed', state: 'confirmed', evidence: 'receipt', feeCheck: 'match' }],
    ['failed', 'deposit', { ...base, status: 'failed', state: 'failed', evidence: 'receipt' }],
  ];
  it.each(RESULTS)('V3-PANELS-1 variant, %s: one button exactly when the review allows it or the payment is still open', async (_name, op, result) => {
    const m = await mount('result');
    const everSubmitted = result.everSubmitted === true;
    const payment = fakePayment(OTHER_PAYMENT, result.state, null, { op, status: transactionStatusView({ state: result.state, everSubmitted }), reconcile: reconcileView(result) });
    m.patch({ payment });
    const review = abandonReviewView({ payment: { intentDigest: OTHER_PAYMENT, chainId: 31337, amount: null }, operation: op, state: result.state, everSubmitted, reconcile: result });
    expect(payment.reconcile?.status).toBe(result.status);
    expect(stops()).toHaveLength(review.allowed || !payment.status.terminal ? 1 : 0);
  });
});

describe('V3-PANELS-2 a problem is said next to the control that was used', () => {
  /** Answers like the flow: the problem goes into the snapshot, and the action returns the same view. */
  const failing = (m: Mounted, name: ActionName): string => {
    const view = m.snapshots.variants['compose-error'].error;
    if (view === null) throw new Error('fixture');
    m.answer(name, () => { act(() => { m.patch({ error: view }); }); return { ok: false, why: 'error', view }; });
    return view.title;
  };
  const passphrases = (key: string): void => { for (const k of ['pass.new', 'pass.repeat']) type(tx(k), PASS, region(key)); };
  const tickAll = async (m: Mounted): Promise<void> => { for (const b of screen.getAllByRole('checkbox')) await m.user.click(b); };
  const CASES: readonly (readonly [string, Parameters<typeof mount>[0], ActionName, (m: Mounted) => Promise<HTMLElement> | HTMLElement])[] = [
    ['unlock', 'locked', 'unlock', () => { type(tx('pass.label'), PASS); return button(tx('unlock.button')); }],
    ['open a request', 'ready', 'openRequest', () => { type(tx('request.label'), 'x', region('h.pay')); return button(tx('pay.open')); }],
    ['make a request', 'ready', 'makeRequest', () => button(tx('request.make'))],
    ['save the backup file', 'ready', 'exportBackup', () => { passphrases('h.backupFile'); return button(tx('backup.button')); }],
    ['refresh the balances', 'ready', 'refreshBalances', () => button(tx('wallet.refresh'))],
    ['start a payment', 'ready', 'startCompose', () => button(tx('h.deposit'))],
    ['find a wallet', 'review-no-wallet', 'findWallets', () => button(tx('public.find'))],
    ['repair a record', 'ready-unreadable', 'repairRecord', () => button('Repair this record')],
    ['check the chain', 'submitted', 'reconcile', () => button(tx('activity.check'))],
    ['stop waiting', 'abandon-review', 'confirmAbandon', async (m) => { await tickAll(m); return button(m.controller.getSnapshot().abandon?.confirmText ?? '-'); }],
    ['give up a payment', 'possibly-paid-review', 'confirmPossiblyPaid', async (m) => { await tickAll(m); return button('Give up this payment'); }],
    ['look without payments', 'loss-switched-off', 'continueViewOnly', () => button(tx('recovery.viewOnly'))],
    ['read Sepolia', 'ready', 'checkSepolia', () => button(tx('sepolia.button'))],
  ];

  it.each(CASES)('V3-PANELS-2 %s: the error is there, once, and not at the top of the page', async (_name, start, action, find) => {
    const m = await mount(start);
    const title = failing(m, action);
    const control = await find(m);
    await m.user.click(control);
    expect(m.actions.at(-1)).toMatchObject({ name: action, allowed: true });
    await waitFor(() => { expect(alerts()).toEqual([expect.stringContaining(title)]); });
    const alert = screen.getByRole('alert');
    // The innermost region or list entry around the control also holds the message, and nothing else to press stands in between.
    expect(control.closest('section')?.contains(alert) === true || alert.closest('section')?.contains(control) === true).toBe(true);
    expect(mainHeading(m.container).nextElementSibling).not.toBe(alert.closest('[lang]'));
    expect(alert.closest('[lang]')?.getAttribute('lang')).toBe('en');
    // The next action clears it, as the snapshot says.
    m.patch({ error: null });
    expect(alerts()).toEqual([]);
  });

  it('V3-PANELS-2 variant: the error is announced once, although its answer comes after the snapshot', async () => {
    const m = await mount('ready');
    const view = m.snapshots.variants['compose-error'].error;
    if (view === null) throw new Error('fixture');
    m.answer('openRequest', async () => {
      await new Promise((r) => { setTimeout(r, 5); });
      m.patchLikeFlow({ error: view });
      await Promise.resolve();
      return { ok: false, why: 'error', view };
    });
    let added = 0;
    const watch = new MutationObserver((all) => { for (const x of all) for (const n of x.addedNodes) if (n instanceof Element && (n.matches('[role=alert]') || n.querySelector('[role=alert]') !== null)) added += 1; });
    watch.observe(m.container, { childList: true, subtree: true });
    fireEvent.click(button(tx('pay.open')));
    await waitFor(() => { expect(alerts(region('h.pay'))).toHaveLength(1); });
    watch.disconnect();
    expect([added, alerts().length]).toEqual([1, 1]);
  });

  it('V3-PANELS-2 variant: after the form is gone, the error stands under the main heading again', async () => {
    const m = await mount('ready');
    const title = failing(m, 'openRequest');
    await m.user.click(button(tx('pay.open')));
    await waitFor(() => { expect(alerts(region('h.pay'))).toHaveLength(1); });
    const { error } = m.controller.getSnapshot();
    m.show({ ...m.snapshots.phases.compose, error });
    expect(alerts()).toEqual([expect.stringContaining(title)]);
    expect(mainHeading(m.container).nextElementSibling?.textContent).toContain(title);
  });

  it('V3-PANELS-2 variant: a second problem elsewhere moves the message, and a problem without an action is at the top', async () => {
    const m = await mount('ready');
    failing(m, 'makeRequest');
    await m.user.click(button(tx('request.make')));
    await waitFor(() => { expect(alerts(region('h.request'))).toHaveLength(1); });
    const other = { ...(m.snapshots.variants['sepolia-failed'].sepolia.error as NonNullable<ViewSnapshot['sepolia']['error']>) };
    m.answer('refreshBalances', () => { act(() => { m.patch({ error: other }); }); return { ok: false, why: 'error', view: other }; });
    await m.user.click(button(tx('wallet.refresh')));
    await waitFor(() => { expect(alerts(region('h.balances'))).toEqual([expect.stringContaining(other.title)]); });
    expect(alerts()).toHaveLength(1);
    // A check in the background.
    m.patch({ error: { ...other } });
    expect(alerts()).toHaveLength(1);
    expect(alerts(region('h.wallet'))).toEqual([expect.stringContaining(other.title)]);
  });

  it('V3-PANELS-2 variant: a failed look at Sepolia is said once in its panel, also after the next action', async () => {
    const m = await mount('ready');
    const s = m.snapshots.variants['sepolia-failed'].sepolia;
    const view = { ...(s.error as NonNullable<typeof s.error>) };
    m.answer('checkSepolia', () => { act(() => { m.patch({ error: view, sepolia: s }); }); return { ok: false, why: 'error', view }; });
    await m.user.click(button(tx('sepolia.button')));
    await waitFor(() => { expect(alerts(region('h.sepolia'))).toHaveLength(1); });
    expect(alerts()).toHaveLength(1);
    m.patch({ error: null });
    expect(alerts(region('h.sepolia'))).toEqual([expect.stringContaining(view.title)]);
  });

  it('V3-PANELS-2 variant: a refused Continue is said between the ticks and the button', async () => {
    const m = await mount('review');
    const r = m.controller.getSnapshot().review;
    if (r !== null) m.patch({ review: { ...r, eligibility: null } });
    m.answer('authorize', { ok: false, why: 'stale' });
    await tickAll(m);
    await m.user.click(button('Continue'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(tx('refusal.stale'));
    const boxes = screen.getAllByRole('checkbox');
    expect((boxes.at(-1) as HTMLElement).compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(alert.compareDocumentPosition(button('Continue')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('V3-PANELS-2 variant: the answer inside an English review has the language and direction of the app', async () => {
    const m = await mount('review', (ui) => <I18nProvider initialPreference="ar" onIssue={() => undefined} target={document.documentElement}>{ui}</I18nProvider>);
    await waitFor(() => { expect(document.documentElement.dir).toBe('rtl'); });
    const r = m.controller.getSnapshot().review;
    if (r !== null) m.patch({ review: { ...r, eligibility: null } });
    m.answer('authorize', { ok: false, why: 'stale' });
    await tickAll(m);
    await m.user.click(button('Continue'));
    const box = (await screen.findByRole('alert')).closest('.rg-answer')?.parentElement;
    expect([box?.lang, box?.dir]).toEqual(['ar', 'rtl']);
    for (const a of ['dir', 'lang']) document.documentElement.removeAttribute(a);
  });

  it('V3-PANELS-2 brings the message into the visible area, but not while the user is somewhere else', async () => {
    const seen: (string | null)[] = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value(this: Element, o: unknown) { expect(o).toEqual({ block: 'nearest' }); seen.push(this.textContent); } });
    const m = await mount('ready');
    m.answer('repairRecord', { ok: false, why: 'busy' });
    m.answer('refreshBalances', { ok: false, why: 'busy' });
    await m.user.click(button(tx('wallet.refresh')));
    expect(seen).toEqual([tx('refusal.busy')]);
    const late = deferred<{ readonly ok: false; readonly why: 'busy' }>();
    m.answer('refreshBalances', () => late.promise);
    await m.user.click(button(tx('wallet.refresh')));
    within(region('h.pay')).getByLabelText(tx('request.label')).focus();
    await settle(() => { late.done({ ok: false, why: 'busy' }); });
    expect(alerts(region('h.balances'))).toEqual([tx('refusal.busy')]);
    expect(seen).toHaveLength(1);
  });
});

describe('V3-PANELS-3 restore from a file', () => {
  const slow = (): { readonly file: File; readonly done: (text: string) => void } => {
    const { promise, done } = deferred<string>();
    const file = new File(['{}'], 'x.json', { type: 'application/json' });
    file.text = () => promise;
    return { file, done };
  };
  const fill = (form: HTMLElement): void => {
    type(tx('words.label'), WORDS, form);
    for (const k of ['pass.new', 'pass.repeat']) type(tx(k), PASS, form);
    type(tx('restore.filePass'), 'file passphrase', form);
  };

  it('V3-PANELS-3 a lock while the file is read ends the restore: nothing is opened afterwards', async () => {
    const m = await mount('no-vault');
    const form = region('h.restore');
    const { file, done } = slow();
    fill(form);
    await m.user.upload(within(form).getByLabelText(tx('restore.file')), file);
    await m.user.click(button(tx('restore.button')));
    act(() => { notifyAppLock('manual'); });
    await settle(() => { done('{"b":1}'); });
    expect(names(m)).toEqual(['lock']);
    expect(document.body.innerHTML).not.toContain(FAKE_WORDS[0]);
    expect(within(region('h.restore')).getByLabelText<HTMLTextAreaElement>(tx('words.label')).value).toBe('');
    // The file has to be chosen again, too.
    fill(region('h.restore'));
    await m.user.click(button(tx('restore.button')));
    expect(alerts()).toEqual([tx('restore.needFile')]);
  });

  it('V3-PANELS-3 while the file is read the restore cannot be sent, not even twice, and nothing typed is lost', async () => {
    const m = await mount('no-vault');
    const form = region('h.restore');
    const { file, done } = slow();
    fill(form);
    await m.user.upload(within(form).getByLabelText(tx('restore.file')), file);
    expect(button(tx('restore.button')).disabled).toBe(true);
    expect(form.textContent).toContain(tx('unlocking.import'));
    await m.user.dblClick(button(tx('restore.button')));
    fireEvent.submit(form.querySelector('form') as HTMLFormElement);
    expect([alerts(), names(m)]).toEqual([[], []]);
    await settle(() => { done('{"b":1}'); });
    expect(form.textContent).not.toContain(tx('unlocking.import'));
    // The words leave the page in the same step in which the restore gets them.
    m.answer('restore', () => new Promise(() => undefined));
    fireEvent.click(button(tx('restore.button')));
    expect(m.actions.at(-1)).toMatchObject({ name: 'restore', args: [{ kind: 'file', words: WORDS, passphrase: PASS, file: { text: '{"b":1}', passphrase: 'file passphrase' } }] });
    expect(within(form).getByLabelText<HTMLTextAreaElement>(tx('words.label')).value).toBe('');
  });

  it('V3-PANELS-3 variant: the answer of an earlier file does not replace the file that was chosen last', async () => {
    const m = await mount('no-vault');
    const form = region('h.restore');
    const [first, second] = [slow(), slow()];
    fill(form);
    await m.user.upload(within(form).getByLabelText(tx('restore.file')), first.file);
    await m.user.upload(within(form).getByLabelText(tx('restore.file')), second.file);
    await settle(() => { second.done('second'); });
    await settle(() => { first.done('first'); });
    await m.user.click(button(tx('restore.button')));
    expect(m.actions.at(-1)).toMatchObject({ name: 'restore', args: [{ file: { text: 'second' } }] });
  });

  it('V3-PANELS-3 variant: a slow file does not keep back a restore from the words alone', async () => {
    const m = await mount('no-vault');
    const form = region('h.restore');
    const { file } = slow();
    fill(form);
    await m.user.upload(within(form).getByLabelText(tx('restore.file')), file);
    await m.user.click(within(form).getByRole('radio', { name: tx('restore.fromWords') }));
    await m.user.click(button(tx('restore.button')));
    expect(m.actions.at(-1)).toMatchObject({ name: 'restore', args: [{ kind: 'words', words: WORDS, passphrase: PASS }], allowed: true });
  });
});

describe('V3-PANELS-4 what the app knows about the backup file', () => {
  /** Like the flow: the number of the file is noted before the browser gets it. */
  const noted = (m: Mounted): void => {
    m.answer('exportBackup', () => { act(() => { recovery(m, { file: { currentSequence: 4, exportedSequence: 4, behind: false } }); }); return { ok: true, value: { fileName: 'x', text: '{}', sequence: 4 } }; });
  };
  const save = async (m: Mounted): Promise<HTMLElement> => {
    const form = region('h.backupFile');
    for (const k of ['pass.new', 'pass.repeat']) type(tx(k), 'file passphrase', form);
    await m.user.click(button(tx('backup.button')));
    return form;
  };

  it('V3-PANELS-4 a refused download leaves no word about a current file', async () => {
    const m = await mount('ready');
    noted(m);
    saved.mockImplementationOnce(() => { throw new Error('blocked'); });
    const form = await save(m);
    expect(alerts(form)).toEqual([tx('downloadFailed')]);
    expect(form.textContent).not.toContain(tx('backup.current', { current: 4 }));
    // The next try works.
    await save(m);
    expect(alerts(form)).toEqual([]);
    expect(form.textContent).toContain(tx('backup.current', { current: 4 }));
  });

  it('V3-PANELS-4 variant: later the text says only what was asked for, never that the user has the file', async () => {
    const m = await mount('ready');
    noted(m);
    saved.mockImplementationOnce(() => { throw new Error('blocked'); });
    await save(m);
    // The panel is gone and comes back: it does not know any more that the browser refused.
    m.show('compose');
    m.show('ready');
    recovery(m, { file: { currentSequence: 4, exportedSequence: 4, behind: false } });
    const said = region('h.backupFile').textContent ?? '';
    expect(said).toContain(tx('backup.current', { current: 4 }));
    // The number is of a file that the app made for the browser, or that a restore read. Neither says that the user has it.
    for (const text of [tx('backup.current', { current: 4 }), tx('backup.behind', { exported: 3, current: 4 })]) {
      expect(text).toMatch(/^The last backup file that the app made or read has number/);
      expect(text).not.toMatch(/your last file|holds the current/i);
    }
    expect(tx('backup.current', { current: 4 })).toMatch(/cannot see whether you still have that file/);
  });
});

describe('V3-PANELS-5 cancelling an attempt whose record does not open', () => {
  const never = async (start: 'ready-unreadable' | 'needs-recovery' = 'ready-unreadable'): Promise<Mounted> => {
    const m = await mount(start);
    const unreadable = m.snapshots.variants['ready-unreadable'].recovery?.unreadable;
    const one = unreadable?.records[0];
    if (unreadable == null || one === undefined) throw new Error('fixture');
    m.patch({ activity: [fakePayment(OTHER_PAYMENT, 'authorized', null, { txHashes: [] })] });
    recovery(m, { unreadable: { ...unreadable, records: [{ ...one, action: 'cancel' }] } });
    return m;
  };

  it.each(['ready-unreadable', 'needs-recovery'] as const)('V3-PANELS-5 asks first, with the review of this payment, and cancels only after the tick (%s)', async (start) => {
    const m = await never(start);
    await m.user.click(button('Cancel this attempt…'));
    expect(names(m)).toEqual([]);
    const asset = m.controller.getSnapshot().activity[0]?.asset;
    if (asset == null) throw new Error('fixture');
    const review = abandonReviewView({ payment: { intentDigest: OTHER_PAYMENT, chainId: 31337, amount: { value: 1_500_000n, asset: { id: asset.address, symbol: asset.symbol, decimals: asset.decimals } } }, operation: 'private-transfer', state: 'authorized', everSubmitted: false });
    expect([asset.decimals, review.payment?.text]).toEqual([6, 'Shielded transfer of 1.5 tUSD on Local test chain (31337)']);
    const box = screen.getByRole('region', { name: review.title });
    expect(document.activeElement).toBe(within(box).getByRole('heading', { name: review.title }));
    for (const x of [review.summary, review.payment?.text ?? '-', OTHER_PAYMENT]) expect(box.textContent).toContain(x);
    await expectAccessible(m.container);
    const go = within(box).getByRole<HTMLButtonElement>('button', { name: review.confirmText ?? '-' });
    expect(go.disabled).toBe(true);
    fireEvent.click(go);
    expect(names(m)).toEqual([]);
    await m.user.click(within(box).getByRole('checkbox', { name: review.acknowledgements[0]?.text ?? '-' }));
    await m.user.click(go);
    expect(m.actions).toEqual([{ name: 'cancelRecord', args: [OTHER_PAYMENT], allowed: true }]);
    await waitFor(() => { expect(screen.queryByRole('region', { name: review.title })).toBeNull(); });
    expect(document.activeElement?.tagName).toBe('H3');
  });

  it('V3-PANELS-5 variant: "Keep this attempt" cancels nothing, gives the focus back, and forgets the tick', async () => {
    const m = await never();
    await m.user.click(button('Cancel this attempt…'));
    await m.user.click(screen.getByRole('checkbox', { name: 'I want to cancel this attempt.' }));
    await m.user.click(button('Keep this attempt'));
    expect(names(m)).toEqual([]);
    expect(document.activeElement).toBe(button('Cancel this attempt…'));
    await m.user.click(button('Cancel this attempt…'));
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'I want to cancel this attempt.' }).checked).toBe(false);
  });

  it('V3-PANELS-5 variant: a browser that does not focus a pressed button, and a record that is gone, leave the focus at a heading', async () => {
    const m = await never();
    const home = document.getElementById('railgun-recovery');
    fireEvent.click(button('Cancel this attempt…'));
    fireEvent.click(button('Keep this attempt'));
    expect(document.activeElement).toBe(home);
    m.answer('cancelRecord', () => { recovery(m, { unreadable: null }); return { ok: true, value: null }; });
    await m.user.click(button('Cancel this attempt…'));
    await m.user.click(screen.getByRole('checkbox', { name: 'I want to cancel this attempt.' }));
    await m.user.click(button('Cancel attempt'));
    expect(screen.queryByText('Payment records')).toBeNull();
    expect(document.activeElement).toBe(home);
  });

  it('V3-PANELS-5 variant: a lock closes the review', async () => {
    const m = await never();
    await m.user.click(button('Cancel this attempt…'));
    await m.user.click(screen.getByRole('checkbox', { name: 'I want to cancel this attempt.' }));
    act(() => { notifyAppLock('manual'); });
    expect(screen.queryByRole('button', { name: 'Cancel attempt' })).toBeNull();
    expect(names(m)).toEqual(['lock']);
  });

  it('V3-PANELS-5 variant: a refusal is said in the review, and the review closes when the record can no longer be cancelled', async () => {
    const m = await never();
    m.answer('cancelRecord', { ok: false, why: 'stale' });
    await m.user.click(button('Cancel this attempt…'));
    await m.user.click(screen.getByRole('checkbox', { name: 'I want to cancel this attempt.' }));
    await m.user.click(button('Cancel attempt'));
    expect(alerts(await screen.findByRole('region', { name: 'Cancel this attempt?' }))).toEqual([tx('refusal.stale')]);
    const r = m.controller.getSnapshot().recovery?.unreadable;
    if (r != null) recovery(m, { unreadable: { ...r, records: r.records.map((x) => ({ ...x, action: 'repair' })) } });
    expect(screen.queryByRole('region', { name: 'Cancel this attempt?' })).toBeNull();
    expect(button('Repair this record')).toBeTruthy();
    // It does not open by itself when the record can be cancelled again.
    if (r != null) recovery(m, { unreadable: r });
    expect(button('Cancel this attempt…')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Cancel this attempt?' })).toBeNull();
  });

  it.each([['not known', null], ['not readable', 'all tUSD']] as const)('V3-PANELS-5 variant: an amount that is %s is not made up', async (_name, amountText) => {
    const m = await never();
    m.patch({ activity: [fakePayment(OTHER_PAYMENT, 'authorized', null, { amountText })] });
    await m.user.click(button('Cancel this attempt…'));
    expect(screen.getByRole('region', { name: 'Cancel this attempt?' }).textContent).toContain('Shielded transfer on Local test chain (31337), amount not known');
  });

  it('V3-PANELS-5 variant: the end of a slow cancel does not take the focus out of another panel', async () => {
    const m = await never();
    const late = deferred<{ readonly ok: true; readonly value: null }>();
    m.answer('cancelRecord', () => late.promise);
    await m.user.click(button('Cancel this attempt…'));
    await m.user.click(screen.getByRole('checkbox', { name: 'I want to cancel this attempt.' }));
    await m.user.click(button('Cancel attempt'));
    const field = within(region('h.pay')).getByLabelText(tx('request.label'));
    field.focus();
    await settle(() => { late.done({ ok: true, value: null }); });
    expect(screen.queryByRole('button', { name: 'Cancel attempt' })).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it('V3-PANELS-5 variant: a payment that is not in the list cannot be confirmed blindly', async () => {
    const m = await never();
    m.patch({ activity: [] });
    await m.user.click(button('Cancel this attempt…'));
    expect(screen.queryByRole('checkbox', { name: 'I want to cancel this attempt.' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel attempt' })).toBeNull();
    await m.user.click(button(tx('back')));
    expect(names(m)).toEqual([]);
    expect(document.activeElement).toBe(button('Cancel this attempt…'));
  });
});

describe('V3-PANELS-6 a step that was not sent', () => {
  it('V3-PANELS-6 blames nobody, because the phase does not say why', async () => {
    const m = await mount('not-sent');
    const s = m.controller.getSnapshot();
    for (const canRetrySend of [true, false]) {
      m.show({ ...s, phase: { k: 'not-sent', index: 1, total: 2, step: 'settlement' }, payment: s.payment === null ? null : { ...s.payment, canRetrySend } });
      const said = m.container.querySelector('.rg-view')?.textContent ?? '';
      expect(said).toContain(tx('activity.notSent', { n: 2, total: 2 }));
      expect(said).not.toMatch(/by the wallet/i);
      expect(said.includes(tx('activity.noRetry'))).toBe(!canRetrySend);
    }
  });

  it('V3-PANELS-6 the texts name both causes that the flow has', () => {
    expect(tx('activity.notSent', { n: 1, total: 1 })).toMatch(/The wallet refused it, or the app stopped before it asked the wallet\./);
    expect(tx('activity.noRetry')).toMatch(/no longer in memory, or its reviewed fees have expired\./);
  });

  it('V3-PANELS-6 variant: the reason that the app knows stands on the same page', async () => {
    const m = await mount('not-sent');
    const error = m.snapshots.variants['compose-error'].error;
    m.patch({ error });
    expect(alerts()).toEqual([expect.stringContaining(error?.summary ?? '-')]);
  });
});

describe('V3-PANELS-7 the passphrase belongs to one link', () => {
  const ask = async (m: Mounted, link: string): Promise<HTMLElement> => {
    const panel = region('h.request');
    m.answer('makeRequest', { ok: false, why: 'input', code: 'invoice-passphrase-needed' });
    type(tx('invoice.label'), link, panel);
    await m.user.click(button(tx('request.make')));
    await within(panel).findByLabelText(tx('invoice.pass'));
    return panel;
  };

  it('V3-PANELS-7 another link takes the passphrase field, its content and the message away', async () => {
    const m = await mount('ready');
    const panel = await ask(m, 'link A');
    expect(alerts(panel)).toEqual([tx('input.invoicePassphraseNeeded')]);
    type(tx('invoice.pass'), 'secret of A', panel);
    type(tx('invoice.label'), 'link B', panel);
    expect(within(panel).queryByLabelText(tx('invoice.pass'))).toBeNull();
    expect(alerts(panel)).toEqual([]);
    m.answer('makeRequest', { ok: false, why: 'input', code: 'invoice-invalid' });
    await m.user.click(button(tx('request.make')));
    expect(m.actions.at(-1)?.args).toEqual([{ text: 'link B', passphrase: null }]);
    expect(alerts(panel)).toEqual([tx('input.invoiceInvalid')]);
    expect(within(panel).queryByLabelText(tx('invoice.pass'))).toBeNull();
    // Back to the first link: it still needs its passphrase, and the old one is gone.
    type(tx('invoice.label'), 'link A', panel);
    expect(within(panel).getByLabelText<HTMLInputElement>(tx('invoice.pass')).value).toBe('');
    expect(alerts(panel)).toEqual([]);
  });

  it('V3-PANELS-7 variant: an answer about the old link, which comes after the change, asks for nothing', async () => {
    const m = await mount('ready');
    const panel = region('h.pay');
    const late = deferred<{ readonly ok: false; readonly why: 'input'; readonly code: 'invoice-passphrase-needed' }>();
    m.answer('openRequest', () => late.promise);
    type(tx('invoice.label'), 'link A', panel);
    await m.user.click(button(tx('pay.open')));
    type(tx('invoice.label'), 'link B', panel);
    await settle(() => { late.done({ ok: false, why: 'input', code: 'invoice-passphrase-needed' }); });
    expect(within(panel).queryByLabelText(tx('invoice.pass'))).toBeNull();
    expect(alerts(panel)).toEqual([]);
  });

  it('V3-PANELS-7 variant: a problem that is not about the link stays when the link changes', async () => {
    const m = await mount('ready');
    const panel = region('h.request');
    m.answer('makeRequest', { ok: false, why: 'input', code: 'session-missing' });
    await m.user.click(button(tx('request.make')));
    expect(await within(panel).findByRole('alert')).toBeTruthy();
    type(tx('invoice.label'), 'link B', panel);
    expect(alerts(panel)).toEqual([tx('input.sessionMissing')]);
  });
});

describe('V3-PANELS-9 what the deletion leaves', () => {
  it('V3-PANELS-9 names the list of wallet requests, before and in the question', async () => {
    const m = await mount('locked');
    const left = /list of wallet requests stays/;
    expect(region('h.danger').textContent).toMatch(left);
    await m.user.click(button(tx('danger.button')));
    const said = screen.getByRole('alertdialog');
    expect(document.getElementById(said.getAttribute('aria-describedby') ?? '')?.textContent).toMatch(left);
    expect(tx('danger.text')).toMatch(/public address.*transaction hash/);
  });
});

describe('ASM-3: a payment that did not leave this device is not shown as running or sent', () => {
  it('after a lock during the proof the page does not say that a proof is made, and says how to go on', async () => {
    const m = await mount('result');
    const s = m.controller.getSnapshot();
    const { payment } = s;
    if (payment === null) throw new Error('fixture');
    const running = { ...payment, reconcile: null, status: { ...payment.status, terminal: false, label: 'Generating proof', explanation: { summary: 'The proof is being generated on this device.', details: [] }, nextAction: 'Keep this page open.' } };
    m.show({ ...s, phase: { k: 'result', status: 'not-submitted' }, payment: running });
    expect(m.container.textContent).toContain(tx('activity.stopped'));
    expect(m.container.textContent).not.toMatch(/being generated|Keep this page open/);
    expect(button(tx('activity.stop')).disabled).toBe(false);
    m.show({ ...s, phase: { k: 'submitted' }, payment: running });
    expect(m.container.textContent).toMatch(/Keep this page open/); // every other phase shows the state of the provider
    expect(m.container.textContent).not.toContain(tx('activity.stopped'));
  });

  it('a step that was not sent does not stand next to "was sent" and "do not send it again"', async () => {
    const m = await mount('not-sent');
    expect(m.container.textContent).toContain(tx('activity.notSent', { n: 1, total: 1 }));
    expect(m.container.textContent).not.toMatch(/transaction was sent|Do not send it again/);
    expect(button(tx('activity.retry'))).toBeTruthy();
  });
});
