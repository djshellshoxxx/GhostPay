// @vitest-environment jsdom
// The view on the real flow: state machine, provider, vault and journal are the real ones. Only the chain, the engine and the wallet are fakes.
import { act, render, screen, waitFor, type RenderResult } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import { DEPOSITOR, EXIT, PAYEE_0ZK, SUBMITTER, TOKEN, spendReceipt, transferProved } from '../../../../../packages/settlement-railgun/src/testkit.testutil';
import { NEVER, type FakeRuntimeOptions } from '../../../../../packages/settlement-railgun/src/runtime/fake-runtime.testutil';
import { notifyAppLock } from '../../lib/appLock';
import { PHASE_KEYS, type ComposeInput, type ComposeOperation, type PhaseKey, type RailgunController, type RailgunControllerDeps } from './contract';
import { FILE_PASS, OK, PASS, SHIELD_HASH, TRANSFER_HASH, WORDS, at, idle, rejects, rig, setUp, tearDown, until, type Rig, type RigOptions } from './flow/flow.testutil';
import { createRailgunController } from './flow/session';
import { button, expectAccessible, mainHeading, tx } from './panels/panels.testutil';
import { RailgunView } from './RailgunView';

// jsdom brings its own Uint8Array and ArrayBuffer. The vault, the codecs and the message ports of the real flow check for the ones that
// Node makes. A browser has one realm, and so has this file, before any module is loaded.
vi.hoisted(() => {
  const bytes = Object.getPrototypeOf(Buffer) as Uint8ArrayConstructor;
  Object.assign(globalThis, { Uint8Array: bytes, ArrayBuffer: new bytes(0).buffer.constructor });
});
// Vite turns the file URL of the chain capture into one of its dev server when the test runs in jsdom. This turns it back.
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  const readFileSync = ((f: Parameters<typeof real.readFileSync>[0], o: 'utf8') => real.readFileSync(f instanceof URL && f.pathname.startsWith('/@fs/') ? f.pathname.slice(4) : f, o)) as typeof real.readFileSync;
  return { ...real, default: { ...real, readFileSync }, readFileSync };
});

beforeEach(() => { setUp(); vi.stubGlobal('fetch', vi.fn(() => { throw new Error('nothing here may use the network'); })); });
afterEach(tearDown);

/** The amounts of the capture: only these have a proof. */
const INPUT: Readonly<Record<ComposeOperation, ComposeInput>> = {
  deposit: { asset: TOKEN, amountText: '0.000000000001', recipient: null },
  'private-transfer': { asset: TOKEN, amountText: '0.00000000000025', recipient: PAYEE_0ZK },
  withdrawal: { asset: TOKEN, amountText: '0.0000000000001', recipient: EXIT },
};
/** Holds a step until it is opened. */
function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const wait = new Promise<void>((r) => { open = r; });
  return { wait, open };
}
const VISITED = new Set<PhaseKey>();

interface Shown extends RenderResult { readonly c: RailgunController; readonly user: ReturnType<typeof userEvent.setup> }
/** The real view on this controller. */
function show(c: RailgunController): Shown {
  const user = userEvent.setup();
  return { c, user, ...render(<RailgunView useController={() => c} />) };
}
/** The phase is on screen: it owns the focus (RT-U03) and has no axe finding (RT-U01). */
async function visit({ c, container }: Shown, k: PhaseKey, first = false): Promise<void> {
  await at(c, k);
  // The view renders after the flow. The heading of the phase is the only element that can own the focus.
  if (first) await waitFor(() => { mainHeading(container); });
  else await waitFor(() => { expect(document.activeElement, `the focus in ${k}`).toBe(mainHeading(container)); });
  expect(container.querySelectorAll('h2')).toHaveLength(1);
  await expectAccessible(container);
  expect(c.getSnapshot().phase.k, 'the phase during the check').toBe(k);
  VISITED.add(k);
}
/** A wallet that is ready, on screen. `account` sends the transactions. */
async function readyView(o: RigOptions = {}, over: (r: Rig) => Partial<RailgunControllerDeps> = () => ({})): Promise<Shown & { readonly r: Rig }> {
  const r = await rig(o);
  r.provider.account = SUBMITTER;
  const v = show(await r.open(over(r)));
  expect(await v.c.createWallet(PASS)).toEqual(OK);
  v.c.seedWritten();
  expect(await v.c.confirmSeed(WORDS)).toEqual(OK);
  await idle(v.c);
  return { ...v, r };
}
async function connect(c: RailgunController): Promise<void> {
  await c.findWallets();
  expect(await c.connectWallet('fake-wallet')).toEqual(OK);
}
const authorize = (c: RailgunController): Promise<unknown> => {
  const x = c.getSnapshot().review;
  return c.authorize({ intentDigest: x?.intentDigest ?? '', consent: x?.authorization.consent ?? {} });
};

describe('RT-U01 and RT-U03: every phase of the real flow', () => {
  it('the start checks: checking, unsupported, unavailable, elsewhere, no-vault', async () => {
    const r = await rig();
    const probe = gate();
    const view = await r.deps.host.probe();
    let answer: typeof view = { ...view, supported: false };
    const c = createRailgunController({ ...r.deps, host: { ...r.deps.host, probe: () => probe.wait.then(() => answer) } });
    try {
      const v = show(c);
      await visit(v, 'checking', true);
      probe.open();
      await visit(v, 'unsupported');
      answer = view;
      const { config } = r;
      r.config = null;
      await v.user.click(button(tx('again')));
      await visit(v, 'unavailable');
      r.config = config;
      const other = await r.open();
      await v.user.click(button(tx('again')));
      await visit(v, 'elsewhere');
      await other.dispose();
      await v.user.click(button(tx('again')));
      await visit(v, 'no-vault');
    } finally {
      await c.dispose();
    }
  });

  it('a new wallet: unlocking, seed-show, seed-confirm, ready, locked', async () => {
    const r = await rig();
    const making = gate();
    const v = show(await r.open({ storage: { ...r.deps.storage, createVault: (p) => making.wait.then(() => r.deps.storage.createVault(p)) } }));
    const { c } = v;
    const made = c.createWallet(PASS);
    await visit(v, 'unlocking');
    making.open();
    expect(await made).toEqual(OK);
    await visit(v, 'seed-show');
    c.seedWritten();
    await visit(v, 'seed-confirm');
    expect(await c.confirmSeed(WORDS)).toEqual(OK);
    await idle(c);
    await visit(v, 'ready');
    c.lock();
    await visit(v, 'locked');
  });

  it('a store of the runtime that is gone: needs-recovery, restoring', async () => {
    const v = await readyView({ on: { 'restore.scan': (_a, x) => { x.event('checkpoint', 500); return NEVER; } } });
    v.c.lock();
    v.r.engine.address = null;
    expect(await v.c.unlock(PASS)).toEqual(OK);
    await visit(v, 'needs-recovery');
    void v.c.restore({ kind: 'again', words: WORDS });
    await visit(v, 'restoring');
    expect(await v.c.cancelWork()).toEqual(OK);
    await visit(v, 'needs-recovery');
  });

  it('a transfer: compose, quoting, review, authorizing, wallet, not-sent, submitted, reconciling, result', async () => {
    const [fees, proof, chain] = [gate(), gate(), gate()];
    let slowChain = false;
    const on: FakeRuntimeOptions['on'] = {
      'engine.estimateGas': () => fees.wait.then(() => ({ gasLimit: '1000000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' })),
      'engine.proveTransfer': (_a, x) => { x.event('progress', 5_000); return proof.wait.then(() => JSON.parse(JSON.stringify(transferProved(), (_k, y: unknown) => (typeof y === 'bigint' ? y.toString() : y))) as never); },
    };
    const v = await readyView({ on }, (r) => ({ runtime: { ...r.deps.runtime, localRpc: (path) => { const rpc = r.deps.runtime.localRpc(path); return { request: async (...a) => { if (slowChain) await chain.wait; return rpc.request(...a); } }; } } }));
    const { c, r } = v;
    await connect(c);
    c.startCompose('private-transfer');
    await visit(v, 'compose');
    const quoted = c.quote(INPUT['private-transfer']);
    await visit(v, 'quoting');
    fees.open();
    expect(await quoted).toEqual(OK);
    await visit(v, 'review');
    const going = authorize(c);
    await visit(v, 'authorizing');
    let refuse = (): void => undefined;
    r.provider.answer = () => new Promise<string>((_yes, no) => { refuse = () => { rejects().catch(no); }; });
    proof.open();
    expect(await going).toEqual(OK);
    await visit(v, 'wallet');
    refuse();
    await visit(v, 'not-sent');
    r.provider.answer = () => Promise.resolve(TRANSFER_HASH);
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await visit(v, 'submitted');
    r.mine(TRANSFER_HASH);
    r.chain.block += 12n;
    slowChain = true;
    const looked = c.reconcile();
    await visit(v, 'reconciling');
    chain.open();
    expect(await looked).toEqual(OK);
    await visit(v, 'result');
    expect(c.getSnapshot().phase).toEqual({ k: 'result', status: 'confirmed' });
  });

  it('a payment that is given up: abandon-review', async () => {
    const v = await readyView();
    await connect(v.c);
    v.c.startCompose('private-transfer');
    expect(await v.c.quote(INPUT['private-transfer'])).toEqual(OK);
    expect(await authorize(v.c)).toEqual(OK);
    await at(v.c, 'submitted');
    expect(v.c.openAbandon()).toEqual(OK);
    await visit(v, 'abandon-review');
  });

  it('a lost payment record: loss-review, possibly-paid-review', async () => {
    const v = await readyView({ policy: { allowAcceptedJournalLoss: true } });
    const { c, r } = v;
    await connect(c);
    c.startCompose('private-transfer');
    expect(await c.quote(INPUT['private-transfer'])).toEqual(OK);
    expect(await authorize(c)).toEqual(OK);
    await at(c, 'submitted');
    const id = c.getSnapshot().payment?.intentDigest ?? '';
    c.back();
    await idle(c);
    const file = await c.exportBackup(FILE_PASS);
    if (!file.ok) throw new Error('no file');
    expect(await c.wipeAll({ understood: true })).toEqual(OK);
    // A transaction that nobody can match has spent the notes of the transfer.
    const { nullifiers } = transferProved();
    const other: Hex = `0x${'c3'.repeat(32)}`;
    r.chain.receipts.set(other, { ...spendReceipt(other, r.chain.block, [nullifiers], []), to: TOKEN });
    r.chain.txs.set(other, { hash: other, from: DEPOSITOR, to: TOKEN, input: '0x' });
    for (const n of nullifiers) r.chain.spent.add(`0:${n.toLowerCase()}`);
    expect(await c.restore({ kind: 'file', words: WORDS, passphrase: PASS, file: { text: file.value.text, passphrase: FILE_PASS } })).toEqual(OK);
    await visit(v, 'loss-review');
    expect(c.openPossiblyPaid(id)).toEqual(OK);
    await visit(v, 'possibly-paid-review');
  });

  it('the end: wiping, wipe-failed, failed', async () => {
    const del = gate();
    let broken = false;
    const v = await readyView({}, (r) => ({ storage: { ...r.deps.storage, deleteAll: async () => { if (broken) { await del.wait; throw new Error('blocked'); } await r.deps.storage.deleteAll(); } } }));
    v.r.runtime.worker.send({ nonsense: true });
    await visit(v, 'failed');
    v.c.back();
    expect(await v.c.unlock(PASS)).toEqual(OK);
    await idle(v.c);
    broken = true;
    const wiped = v.c.wipeAll({ understood: true });
    await visit(v, 'wiping');
    del.open();
    expect(await wiped).toMatchObject({ ok: false, why: 'vault' });
    await visit(v, 'wipe-failed');
    broken = false;
    expect(await v.c.wipeAll({ understood: true })).toEqual(OK);
    await visit(v, 'no-vault');
  });

  it('RT-U01 no phase of the contract was left out above', () => {
    expect(PHASE_KEYS.filter((k) => !VISITED.has(k))).toEqual([]);
  });
});

describe('RT-U02: keyboard only, on the real flow', () => {
  it('goes from unlock over a deposit to the wallet and to the result', async () => {
    const v = await readyView();
    const { c, r, user } = v;
    r.provider.account = DEPOSITOR;
    await connect(c);
    c.lock();
    await at(c, 'locked');
    await waitFor(() => { button(tx('unlock.button')); });
    const tabTo = async (el: () => HTMLElement): Promise<void> => {
      for (let i = 0; i < 120; i += 1) {
        if (document.activeElement === el()) return;
        await user.tab();
      }
      throw new Error('not reachable with Tab');
    };
    await tabTo(() => screen.getByLabelText(tx('pass.label')));
    await user.keyboard(`${PASS}{Enter}`);
    await visit(v, 'ready');
    await idle(c);
    if (c.getSnapshot().publicWallet.status !== 'connected') {
      await tabTo(() => button(tx('public.find')));
      await user.keyboard('{Enter}');
      await screen.findByRole('button', { name: /Test wallet/ });
      await tabTo(() => button(/Test wallet/));
      await user.keyboard('{Enter}');
      await until(() => c.getSnapshot().publicWallet.status === 'connected', 'the wallet');
      await waitFor(() => { expect(button(new RegExp(`^${tx('h.deposit')}`)).disabled).toBe(false); });
    }
    await tabTo(() => button(new RegExp(`^${tx('h.deposit')}`)));
    await user.keyboard('{Enter}');
    await visit(v, 'compose');
    await tabTo(() => screen.getByLabelText(tx('compose.amount')));
    await user.keyboard(`${INPUT.deposit.amountText}{Enter}`);
    await visit(v, 'review');
    for (const box of screen.getAllByRole('checkbox')) {
      await tabTo(() => box);
      await user.keyboard(' ');
    }
    await tabTo(() => button('Continue'));
    await user.keyboard('{Enter}');
    await at(c, 'submitted', 'wallet');
    await until(() => { r.mine(r.provider.asked.length > 1 ? SHIELD_HASH : `0x${'a1'.repeat(32)}`); r.chain.block += 12n; void r.advance(15_000); return c.getSnapshot().phase.k === 'result'; }, 'the result');
    await visit(v, 'result');
    expect(c.getSnapshot().phase).toEqual({ k: 'result', status: 'confirmed' });
  });
});

describe('ASM-3, ASMV-F2: a step that the wallet refused is never shown as sent, on the real flow', () => {
  const SAYS_SENT = /transaction was sent|Do not send it again|>Sent/;
  const shown = (v: Shown): string => v.container.querySelector('.rg-view')?.innerHTML.replace(/<\/?strong>/g, '') ?? '';
  async function refused(): Promise<Shown & { readonly r: Rig }> {
    const v = await readyView();
    await connect(v.c);
    v.c.startCompose('private-transfer');
    await v.c.quote(INPUT['private-transfer']);
    v.r.provider.answer = rejects;
    expect(await authorize(v.c)).toEqual(OK);
    await visit(v, 'not-sent');
    return v;
  }

  it('after a second refusal, after a check of the chain, and in the list', async () => {
    const v = await refused();
    const { c, r } = v;
    expect(shown(v)).not.toMatch(SAYS_SENT);
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'not-sent');
    expect(r.provider.asked).toHaveLength(2);
    await waitFor(() => { button(tx('activity.retry')); });
    expect(c.getSnapshot().payment?.reconcile).not.toBeNull(); // the chain was asked before the second request
    expect(shown(v)).not.toMatch(SAYS_SENT);
    expect(button(tx('activity.stop')).disabled).toBe(false);

    expect(await c.reconcile()).toEqual(OK);
    await at(c, 'submitted');
    await waitFor(() => { expect(mainHeading(v.container).textContent).toBe(tx('h.notSent')); });
    expect(shown(v)).not.toMatch(SAYS_SENT);
    expect(v.container.textContent).toContain(tx('activity.notSentOpen'));
    button(tx('activity.retry'));
    expect(button(tx('activity.stop')).disabled).toBe(false);
    await expectAccessible(v.container);

    c.back();
    await idle(c);
    await waitFor(() => { button(/^Open .*TST/); });
    expect(shown(v)).not.toMatch(SAYS_SENT);
    expect(v.container.textContent).toContain(tx('h.notSent'));
  });

  it('variant: also when the reviewed fees have expired, and until the chain says something else', async () => {
    const v = await refused();
    const { c, r } = v;
    await act(async () => { await r.advance(700_000); });
    expect(await c.reconcile()).toEqual(OK);
    await at(c, 'submitted');
    await waitFor(() => { expect(v.container.textContent).toContain(tx('activity.noRetry')); });
    expect(screen.queryByRole('button', { name: tx('activity.retry') })).toBeNull();
    expect(shown(v)).not.toMatch(SAYS_SENT);
    // The wallet said no and sent it all the same.
    r.mine(TRANSFER_HASH);
    for (const n of transferProved().nullifiers) r.chain.spent.add(`0:${n.toLowerCase()}`);
    expect(await c.reconcile()).toEqual(OK);
    await visit(v, 'result');
    expect(c.getSnapshot()).toMatchObject({ phase: { status: 'confirmed' }, payment: { notSent: false } });
  });

  it('variant: a payment that the wallet did send is still shown as sent', async () => {
    const v = await refused();
    v.r.provider.answer = () => Promise.resolve(TRANSFER_HASH);
    expect(await v.c.retrySend({ understood: true })).toEqual(OK);
    await visit(v, 'submitted');
    expect(v.c.getSnapshot().payment?.notSent).toBe(false);
    expect(shown(v)).toMatch(SAYS_SENT);
    expect(v.container.textContent).not.toContain(tx('activity.notSentOpen'));
  });

  it('variant: a deposit whose approval reverted is not shown as sent in the list', async () => {
    const v = await readyView();
    const { c, r } = v;
    r.provider.account = DEPOSITOR;
    await connect(c);
    c.startCompose('deposit');
    await c.quote(INPUT.deposit);
    r.mine(`0x${'a1'.repeat(32)}`, { status: 'reverted' });
    expect(await authorize(c)).toEqual(OK);
    await at(c, 'not-sent');
    c.back();
    await idle(c);
    await waitFor(() => { button(/^Open .*TST/); });
    expect(shown(v)).not.toMatch(SAYS_SENT);
  });
});

describe('RT-U07: the recovery words and the lock, on the real flow', () => {
  /** The words in the page, in text, attributes and fields. The words of the fake wallet repeat, so the list on screen is counted. */
  const wordsInDom = (): boolean => document.querySelector('.rg-seed') !== null || /abandon/.test(document.documentElement.outerHTML) || [...document.querySelectorAll<HTMLInputElement>('input, textarea')].some((f) => /abandon/.test(f.value));

  it.each([
    ['the lock button', async (v: Shown) => { await v.user.click(button(tx('lock'))); }],
    ['the lock of the app', async () => { act(() => { notifyAppLock('manual'); }); return Promise.resolve(); }],
  ])('no word is in the DOM after %s, neither shown nor typed', async (_name, lockIt) => {
    const r = await rig();
    const v = show(await r.open());
    const { c, user } = v;
    expect(await c.createWallet(PASS)).toEqual(OK);
    await user.click(await screen.findByRole('button', { name: tx('seed.show') }));
    expect(document.querySelectorAll('.rg-seed li')).toHaveLength(12);
    expect(wordsInDom()).toBe(true);
    await lockIt(v);
    await at(c, 'locked');
    await waitFor(() => { button(tx('unlock.button')); });
    expect(wordsInDom()).toBe(false);
    expect(c.revealSeed()).toBeNull();

    expect(await c.unlock(PASS)).toEqual(OK);
    await user.type(await screen.findByLabelText(tx('words.label')), WORDS);
    expect(wordsInDom()).toBe(true);
    await lockIt(v);
    await at(c, 'locked');
    await waitFor(() => { button(tx('unlock.button')); });
    expect(wordsInDom()).toBe(false);
  });

  it('the confirmed words are not in the DOM', async () => {
    await readyView();
    expect(wordsInDom()).toBe(false);
  });
});
