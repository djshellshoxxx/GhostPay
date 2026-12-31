import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, erc20Abi, getAddress, type Hex } from 'viem';
import { encodeRailgunRequest, matchRequestToInvoice, decodeRailgunRequest, signRailgunRequest, type InvoiceFacts } from '@ghostpay/settlement-railgun';
import { bech32m } from '@scure/base';
import { DEPOSITOR, EXIT, NOW, PAYEE_0ZK, PAYER_0ZK, PROXY, SUBMITTER, TOKEN, fakePort, spendReceipt, transferProved } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';
import { NEVER, Refusal, wire } from '../../../../../../packages/settlement-railgun/src/runtime/fake-runtime.testutil';
import type { ActionResult, ComposeInput, ComposeOperation, OpenedInvoice, RailgunController } from '../contract';
import { RailgunVaultError } from '../storage';
import { encodeInvoiceLink } from './records';
import { APPROVAL_HASH, FILE_PASS, OK, OTHER_WORDS, PASS, SELLER, SELLER_KEY, SHIELD_HASH, TRANSFER_HASH, WORDS, at, idle, ready, rejects, reload, setUp, tearDown, until, type Rig, type RigOptions } from './flow.testutil';

/** Switches for two answers that a real local deployment never gives. */
const fake = vi.hoisted(() => ({ poi: false, sepolia: false }));
vi.mock('@ghostpay/settlement-railgun', async (original) => {
  const real = await original<typeof import('@ghostpay/settlement-railgun')>();
  return {
    ...real,
    createRailgunSettlementProvider: async (o: Parameters<typeof real.createRailgunSettlementProvider>[0]) => {
      const p = await real.createRailgunSettlementProvider(o);
      if (!fake.poi) return p;
      const need = { ...p.descriptor, eligibilityNotRequiredOn: [] };
      return { ...p, descriptor: need, checkEligibility: () => Promise.resolve({ status: 'unavailable', reason: 'The engine does not report its Private POI lists.', source: 'poi-lists', checkedAt: Math.floor(Date.now() / 1000) }) };
    },
    verifyDeployment: (...a: Parameters<typeof real.verifyDeployment>) => (fake.sepolia && a[1].chainId === 11155111 ? Promise.resolve({ chainId: 11155111, blockNumber: 77n, shieldFeeBps: 25, unshieldFeeBps: 25 }) : real.verifyDeployment(...a)),
  };
});

beforeEach(() => { Object.assign(fake, { poi: false, sepolia: false }); setUp(); });
afterEach(tearDown);
const phase = (c: RailgunController) => c.getSnapshot().phase;
const refused = (code: string) => ({ ok: false, why: 'input', code });
const STALE = { ok: false, why: 'stale' };
const NOT_ALLOWED = { ok: false, why: 'not-allowed' };

/** The amounts of the capture: only these have a proof. */
const INPUT: Readonly<Record<ComposeOperation, ComposeInput>> = {
  deposit: { asset: TOKEN, amountText: '0.000000000001', recipient: null },
  'private-transfer': { asset: TOKEN, amountText: '0.00000000000025', recipient: PAYEE_0ZK },
  withdrawal: { asset: TOKEN, amountText: '0.0000000000001', recipient: EXIT },
};
/** Another valid 0zk address: another wallet of the seller. */
const otherAddress = (n: number): string => {
  const data = bech32m.fromWords(bech32m.decode(PAYEE_0ZK as `0zk1${string}`, 127).words);
  data[32] = ((data[32] ?? 0) + n) & 0xff; // last byte of the master public key
  return bech32m.encode('0zk', bech32m.toWords(data), 127);
};
/** What the runtime answers for the proving files. The provider asks for them after the proof, before it writes `submitted`. */
const artifacts = (): Promise<unknown> => fakePort().artifacts({ nullifiers: 1, commitments: 2 }).then(({ vkey, ...d }) => ({ vkey: JSON.stringify(vkey), ...d }));
async function connect(c: RailgunController): Promise<void> {
  expect(await c.findWallets()).toEqual(OK);
  expect(await c.connectPayer('fake-wallet')).toEqual(OK);
}
/** Ready with a public wallet: the one that sent the spends of the capture. The deposit came from `DEPOSITOR`. */
async function funded(o: RigOptions = {}, account: string = SUBMITTER): Promise<{ readonly r: Rig; readonly c: RailgunController }> {
  const x = await ready(o);
  x.r.provider.account = account;
  await connect(x.c);
  return x;
}
async function review(c: RailgunController, op: ComposeOperation): Promise<void> {
  expect(c.startCompose(op)).toEqual(OK);
  expect(await c.quote(INPUT[op])).toEqual(OK);
  expect(phase(c)).toEqual({ k: 'review', repeat: false });
}
const go = (c: RailgunController) => {
  const x = c.getSnapshot().review;
  return c.authorize({ intentDigest: x?.intentDigest ?? '', consent: x?.authorization.consent ?? {} });
};
/**
 * The time of the page goes on in steps of 2 s until `test` holds, and only when the flow waits for such a step. So a busy machine takes
 * longer, and the quote does not end meanwhile (V4-FIXAPP-6).
 */
async function advanceUntil(r: Rig, test: () => boolean): Promise<void> {
  const end = performance.now() + 20_000;
  while (!test() && performance.now() < end) await (r.waiting(2_000) > 0 ? r.advance(2_000) : new Promise((done) => { setTimeout(done, 1); }));
}
/** A transfer that the wallet has. */
async function sent(o: RigOptions = {}): Promise<{ readonly r: Rig; readonly c: RailgunController; readonly id: string }> {
  const x = await funded(o);
  await review(x.c, 'private-transfer');
  expect(await go(x.c)).toEqual(OK);
  await at(x.c, 'submitted');
  return { ...x, id: x.c.getSnapshot().payment?.intentDigest ?? '' };
}

describe('public wallet', () => {
  it('finds, connects on the local chain only, and forgets on disconnect or when the account changes', async () => {
    const { r, c } = await ready();
    expect(c.getSnapshot().publicWallet).toEqual({ status: 'none', choices: [], name: null, address: null });
    expect(await c.connectPayer('fake-wallet')).toEqual(STALE);
    await c.findWallets();
    expect(c.getSnapshot().publicWallet.choices).toEqual([{ id: 'fake-wallet', name: 'Test wallet', icon: null, conflict: false }]);
    r.provider.chainId = 1;
    const going = c.connectPayer('fake-wallet');
    expect(c.getSnapshot()).toMatchObject({ busy: 'connectPayer', publicWallet: { status: 'connecting' } });
    expect(await going).toEqual(refused('wallet-wrong-chain'));
    expect(c.getSnapshot().publicWallet.status).toBe('none');
    r.provider.chainId = 31337;
    const real = r.provider.request.bind(r.provider);
    r.provider.request = (a) => (a.method === 'eth_requestAccounts' ? rejects() : real(a));
    expect(await c.connectPayer('fake-wallet')).toEqual(refused('wallet-refused'));
    r.provider.request = real;
    expect(await c.connectPayer('fake-wallet')).toEqual(OK);
    expect(c.getSnapshot().publicWallet).toMatchObject({ status: 'connected', name: 'Test wallet' });
    expect(c.getSnapshot().publicWallet.address?.toLowerCase()).toBe(DEPOSITOR);
    expect(c.disconnectPayer()).toEqual(OK);
    expect(c.getSnapshot().publicWallet).toMatchObject({ status: 'none', address: null });
    await c.connectPayer('fake-wallet');
    r.provider.emit('accountsChanged');
    expect(c.getSnapshot().publicWallet.status).toBe('none');
  });

  it('a new or lost account in the review quotes again, so every tick is gone', async () => {
    const { r, c } = await ready();
    await c.findWallets();
    await review(c, 'private-transfer');
    const first = c.getSnapshot().review;
    expect(first).toMatchObject({ canContinue: false, blocked: 'wallet-not-connected' });
    expect(await go(c)).toEqual(refused('wallet-not-connected'));
    expect(phase(c)).toEqual({ k: 'review', repeat: false });
    expect(await c.connectPayer('fake-wallet')).toEqual(OK);
    const second = c.getSnapshot().review;
    expect(phase(c).k).toBe('review');
    expect(second).toMatchObject({ canContinue: true, blocked: null });
    expect(second?.authorization.gasPayer.address?.toLowerCase()).toBe(DEPOSITOR);
    expect(second?.intentDigest).not.toBe(first?.intentDigest);
    expect(await c.authorize({ intentDigest: first?.intentDigest ?? '', consent: {} })).toEqual(STALE);
    r.provider.emit('accountsChanged');
    expect(c.getSnapshot().review?.canContinue ?? false).toBe(false);
    await until(() => c.getSnapshot().busy === null && phase(c).k === 'review');
    expect(c.getSnapshot().review).toMatchObject({ blocked: 'wallet-not-connected' });
    expect(c.getSnapshot().review?.intentDigest).not.toBe(second?.intentDigest);
    await c.connectPayer('fake-wallet');
    c.disconnectPayer();
    await until(() => c.getSnapshot().busy === null && phase(c).k === 'review');
    expect(c.getSnapshot().review?.blocked).toBe('wallet-not-connected');
  });
});

describe('ASMV-F5: a wallet that never answers', () => {
  it('the user can stop waiting for it, and a late answer changes nothing', async () => {
    const { r, c } = await ready();
    await c.findWallets();
    await review(c, 'private-transfer');
    const real = r.provider.request.bind(r.provider);
    const answers: (() => void)[] = [];
    r.provider.request = (q) => (q.method === 'eth_requestAccounts' ? new Promise((done) => { answers.push(() => { void real(q).then(done); }); }) : real(q));
    const first = c.connectPayer('fake-wallet');
    await until(() => answers.length === 1);
    expect(c.back()).toEqual({ ok: false, why: 'busy' });
    expect(c.disconnectPayer()).toEqual(OK);
    expect(await first).toEqual({ ok: false, why: 'cancelled' });
    expect(c.getSnapshot()).toMatchObject({ busy: null, phase: { k: 'review' }, publicWallet: { status: 'none' }, review: { blocked: 'wallet-not-connected' } });
    // The answer to the first question comes while the second one is open.
    const second = c.connectPayer('fake-wallet');
    await until(() => answers.length === 2);
    answers[0]?.();
    await new Promise((done) => { setTimeout(done, 20); });
    expect(c.getSnapshot()).toMatchObject({ busy: 'connectPayer', publicWallet: { status: 'connecting', address: null } });
    answers[1]?.();
    expect(await second).toEqual(OK);
    expect(c.getSnapshot()).toMatchObject({ publicWallet: { status: 'connected' }, review: { canContinue: true } });
    expect(c.disconnectPayer()).toEqual(OK);
    c.back();
  });

  it('other work is still not interrupted by it', async () => {
    const { c } = await funded();
    c.startCompose('deposit');
    const going = c.quote(INPUT.deposit);
    expect(c.disconnectPayer().ok).toBe(false);
    expect(await going).toEqual(OK);
  });
});

describe('compose', () => {
  it('checks every field and keeps what the user typed', async () => {
    const { c } = await ready();
    expect(c.checkInput(INPUT.deposit)).toBeNull();
    c.startCompose('private-transfer');
    expect(phase(c)).toEqual({ k: 'compose', op: 'private-transfer', from: 'form' });
    expect(c.getSnapshot().compose).toEqual({ op: 'private-transfer', from: 'form', input: null, check: null });
    const base = INPUT['private-transfer'];
    const problem = (over: Partial<ComposeInput>) => c.checkInput({ ...base, ...over });
    expect(problem({})).toMatchObject({ recipient: 'ok', selection: { ok: true, amount: 250_000n } });
    expect(problem({ recipient: ' ' })?.recipient).toBe('missing');
    expect(problem({ recipient: EXIT })?.recipient).toBe('not-0zk');
    expect(problem({ amountText: '1,5' })?.selection.ok).toBe(false);
    expect(await c.quote(null)).toEqual(refused('fields-invalid'));
    expect(await c.quote({ ...base, recipient: 'x' })).toEqual(refused('fields-invalid'));
    expect(c.getSnapshot().compose).toMatchObject({ input: { recipient: 'x' }, check: { recipient: 'not-0zk' } });
    expect(await c.quote(base)).toEqual(OK);
    expect(c.back()).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'compose', op: 'private-transfer', from: 'form' });
    expect(c.getSnapshot()).toMatchObject({ compose: { input: base }, review: null });
    c.back();
    c.startCompose('withdrawal');
    expect(c.checkInput({ ...base, recipient: PAYEE_0ZK })?.recipient).toBe('not-0x');
    expect(c.checkInput({ ...base, recipient: null })?.recipient).toBe('missing');
    expect(c.checkInput(INPUT.withdrawal)?.recipient).toBe('ok');
    c.back();
    expect(phase(c).k).toBe('ready');
    expect(c.getSnapshot().compose).toBeNull();
  });
  it('W4-FUNDS-1: the form refuses a token contract as recipient of a withdrawal, in any letter case', async () => {
    const { c } = await ready();
    c.startCompose('withdrawal');
    for (const asset of c.getSnapshot().assets) {
      for (const recipient of [asset.address, getAddress(asset.address)]) expect(c.checkInput({ ...INPUT.withdrawal, recipient })?.recipient).toBe('token-contract');
    }
    expect(await c.quote({ ...INPUT.withdrawal, recipient: getAddress(TOKEN) })).toEqual(refused('fields-invalid'));
    expect(c.checkInput(INPUT.withdrawal)?.recipient).toBe('ok');
  });

  it('a chain that does not answer ends the quote in the form, with the error', async () => {
    const { r, c } = await ready();
    c.startCompose('deposit');
    r.chain.down.add('getChainId').add('getBlockNumber');
    expect(await c.quote(INPUT.deposit)).toMatchObject({ ok: false, why: 'error' });
    expect(phase(c)).toMatchObject({ k: 'compose', op: 'deposit' });
    expect(c.getSnapshot()).toMatchObject({ compose: { input: INPUT.deposit }, error: { retryable: true } });
    r.chain.down.clear();
    expect(await c.quote(INPUT.deposit)).toEqual(OK);
    expect(c.getSnapshot().error).toBeNull();
  });
  it('W5-LEADS-2: a deposit of a token that the RAILGUN contract blocks ends in the form, before the wallet is asked for an approval', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    r.chain.blocked.add(TOKEN);
    c.startCompose('deposit');
    expect(await c.quote(INPUT.deposit)).toMatchObject({ ok: false, why: 'error' });
    expect(phase(c)).toMatchObject({ k: 'compose', op: 'deposit' });
    expect(c.getSnapshot().error).toMatchObject({ title: 'Token blocked', summary: 'The RAILGUN contract takes no new deposits of this token. Nothing was sent.', retryable: false });
    expect(r.provider.asked).toEqual([]);
  });
});

describe('payments', () => {
  it('RT-F05, RT-F09: a deposit asks for the approval, waits until it is confirmed, and stores the inventory first', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    expect(c.getSnapshot().review).toMatchObject({ op: 'deposit', from: 'form', eligibility: null, canContinue: true, fees: { status: 'ready' } });
    const before = c.getSnapshot().recovery?.file.currentSequence ?? 0;
    const phases: unknown[] = [];
    const stored: number[] = [];
    c.subscribe(() => { phases.push(phase(c)); });
    const answer = r.provider.answer;
    r.provider.answer = (tx, n) => { stored.push(c.getSnapshot().recovery?.file.currentSequence ?? 0); return answer(tx, n); };
    expect(await go(c)).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'wallet', index: 0, total: 2, step: 'approval', stage: 'ask' });
    expect(c.getSnapshot()).toMatchObject({ busy: null, compose: null, review: null, payment: { op: 'deposit', amountText: '0.000000000001 TST', txHashes: [null, null] } });
    await until(() => { const p = phase(c); return p.k === 'wallet' && p.stage === 'confirming'; });
    expect(stored).toEqual([before + 1]);
    await r.advance(2_000);
    await r.advance(2_000);
    expect(r.provider.asked).toHaveLength(1);
    expect(r.provider.asked[0]?.to.toLowerCase()).toBe(TOKEN);
    r.mine(APPROVAL_HASH);
    await r.advance(2_000);
    await at(c, 'submitted');
    expect(r.provider.asked.map((x) => x.to.toLowerCase())).toEqual([TOKEN, PROXY]);
    expect(c.getSnapshot().payment).toMatchObject({ txHashes: [APPROVAL_HASH, SHIELD_HASH], canRetrySend: false });
    expect(phases).toContainEqual({ k: 'authorizing', step: 'prepare', fraction: 0 });
    expect(phases).toContainEqual({ k: 'wallet', index: 1, total: 2, step: 'settlement', stage: 'ask' });
    r.mine(SHIELD_HASH);
    await r.advance(15_000);
    await at(c, 'result');
    expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
    expect(c.getSnapshot().payment).toMatchObject({ reconcile: { status: 'confirmed' } });
    c.back();
    await idle(c);
    expect(c.getSnapshot()).toMatchObject({ payment: null, wallet: { blocks: { deposit: null } }, activity: [{ op: 'deposit', amountText: '0.000000000001 TST' }] });
    expect(c.getSnapshot().recovery?.file.currentSequence).toBeGreaterThan(before + 1);
  });

  it('RT-F05: a reverted approval ends the attempt, and the deposit is never asked for', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    r.mine(APPROVAL_HASH, { status: 'reverted' });
    await go(c);
    await at(c, 'not-sent');
    expect(phase(c)).toEqual({ k: 'not-sent', index: 1, total: 2, step: 'settlement' });
    expect(c.getSnapshot()).toMatchObject({ payment: { canRetrySend: false } });
    expect(await c.retrySend({ understood: true })).toEqual(NOT_ALLOWED);
    expect(r.provider.asked).toHaveLength(1);
  });

  it('V3-FLOW-11: a reverted approval says that no deposit was sent, and the attempt can be closed as the text says', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    r.mine(APPROVAL_HASH, { status: 'reverted' });
    await go(c);
    await at(c, 'not-sent');
    expect(c.getSnapshot().error).toMatchObject({ title: 'Token approval failed', tone: 'warning', retryable: false });
    expect(c.getSnapshot().error?.summary).toContain('no deposit was sent');
    expect(c.getSnapshot().error?.nextAction).toContain('stop waiting');
    r.chain.block += 50n;
    expect(await c.reconcile()).toEqual(OK);
    expect(c.openAbandon()).toEqual(OK);
    const { abandon } = c.getSnapshot();
    expect(abandon).toMatchObject({ allowed: true });
    expect(await c.confirmAbandon({ intentDigest: abandon?.payment?.intentDigest ?? '', consent: abandon?.consent ?? { userAcknowledged: true } })).toEqual(OK);
    c.back();
    await idle(c);
    expect(c.getSnapshot().wallet?.blocks.deposit).toBeNull();
    expect(r.provider.asked).toHaveLength(1);
  });

  it('W4-PEOPLE-03: which hash is the approval comes from the record, so it is known after a reload too', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    const { answer } = r.provider;
    r.provider.answer = (tx, n) => (n === 1 ? answer(tx, n) : rejects());
    r.mine(APPROVAL_HASH);
    await go(c);
    await at(c, 'not-sent');
    expect(c.getSnapshot()).toMatchObject({ phase: { k: 'not-sent', index: 1 }, payment: { txSteps: ['approval', 'settlement'], txHashes: [APPROVAL_HASH, null] } });
    const d = await reload(r, c);
    await d.unlock(PASS);
    await idle(d);
    const [p] = d.getSnapshot().activity;
    expect(p).toMatchObject({ op: 'deposit', txSteps: ['approval', 'settlement'], txHashes: [APPROVAL_HASH, null] });
    expect(d.openPayment(p?.intentDigest ?? '')).toEqual(OK);
    expect(d.getSnapshot().payment).toMatchObject({ txSteps: ['approval', 'settlement'], txHashes: [APPROVAL_HASH, null] });
  });

  it('W4-PEOPLE-03: an approval that the wallet refused leaves no hash', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    r.provider.answer = rejects;
    await go(c);
    await at(c, 'not-sent');
    expect(c.getSnapshot()).toMatchObject({ phase: { k: 'not-sent', index: 0 }, payment: { txSteps: ['approval', 'settlement'], txHashes: [null, null] } });
  });

  it('V3-FLOW-11, W6-RECENT-2: an approval that turns out to be reverted at the retry says the same', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    await go(c);
    await until(() => r.provider.asked.length === 1);
    await advanceUntil(r, () => phase(c).k !== 'wallet');
    expect(c.getSnapshot()).toMatchObject({ phase: { k: 'not-sent', index: 1 }, error: { title: 'Token approval not confirmed yet' } });
    r.mine(APPROVAL_HASH, { status: 'reverted' });
    expect(await c.retrySend({ understood: true })).toMatchObject({ ok: false, why: 'error', view: { title: 'Token approval failed' } });
    expect(c.getSnapshot()).toMatchObject({ phase: { k: 'not-sent', index: 1 }, payment: { canRetrySend: false } });
    expect(r.provider.asked).toHaveLength(1);
  });

  it('RT-F05: an approval without a receipt is asked for again on the chain before the deposit is sent', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    await go(c);
    await until(() => r.provider.asked.length === 1);
    await advanceUntil(r, () => phase(c).k !== 'wallet');
    expect(phase(c)).toEqual({ k: 'not-sent', index: 1, total: 2, step: 'settlement' });
    expect(c.getSnapshot().payment?.canRetrySend).toBe(true);
    r.mine(APPROVAL_HASH);
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'submitted');
    expect(r.provider.asked.map((x) => x.to.toLowerCase())).toEqual([TOKEN, PROXY]);
  });

  /** Every question about an allowance: the token, whose tokens, and for whom. */
  const allowanceReads = (r: Rig): readonly string[][] => r.chain.calls.filter((x) => x.data.startsWith('0xdd62ed3e'))
    .map((x) => [x.to, ...decodeFunctionData({ abi: erc20Abi, data: x.data }).args as readonly string[]].map((a) => a.toLowerCase()));
  const isConfirming = (c: RailgunController): boolean => { const p = phase(c); return p.k === 'wallet' && p.stage === 'confirming'; };
  /** The amount of `review(c, 'deposit')`. */
  const DEPOSITED = 1_000_000n;

  it('V5-FIX-1: an approval that the wallet replaced (a speed-up) does not stop the deposit', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    await go(c);
    await until(() => isConfirming(c));
    expect(r.provider.asked).toHaveLength(1);
    // The approval is on the chain under another hash. The hash that the wallet named never gets a receipt.
    r.chain.allowance = DEPOSITED;
    await advanceUntil(r, () => phase(c).k !== 'wallet' || r.provider.asked.length > 1);
    await at(c, 'submitted');
    expect(r.provider.asked.map((x) => x.to.toLowerCase())).toEqual([TOKEN, PROXY]);
    expect(allowanceReads(r).at(-1)).toEqual([TOKEN, DEPOSITOR.toLowerCase(), PROXY]);
    // The page has no better hash for the approval than the one of the wallet.
    expect(c.getSnapshot().payment).toMatchObject({ txHashes: [APPROVAL_HASH, SHIELD_HASH] });
    r.mine(SHIELD_HASH);
    await r.advance(15_000);
    await at(c, 'result');
    expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
  });

  /** A retry that waits for the receipt of the approval, while the clock goes on. */
  const retry = async (r: Rig, c: RailgunController): Promise<unknown> => {
    const over = vi.fn();
    const answer = c.retrySend({ understood: true });
    void answer.then(over);
    await advanceUntil(r, () => over.mock.calls.length > 0);
    return answer;
  };

  it.each([
    ['is one unit short', (r: Rig) => { r.chain.allowance = DEPOSITED - 1n; }],
    ['cannot be read', (r: Rig) => { r.chain.allowance = DEPOSITED; r.chain.garbage.add('allowance'); }],
  ])('V5-FIX-1, W6-RECENT-2: without a receipt, an allowance that %s sends nothing, and the retry works when it covers the amount', async (_name, spoil) => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    await go(c);
    await until(() => r.provider.asked.length === 1);
    spoil(r);
    await advanceUntil(r, () => phase(c).k !== 'wallet' || r.provider.asked.length > 1);
    expect(phase(c)).toEqual({ k: 'not-sent', index: 1, total: 2, step: 'settlement' });
    expect(await retry(r, c)).toMatchObject({ ok: false, why: 'error', view: { title: 'Token approval not confirmed yet' } });
    expect(r.provider.asked).toHaveLength(1);
    r.chain.allowance = DEPOSITED;
    r.chain.garbage.clear();
    expect(await retry(r, c)).toEqual(OK);
    await at(c, 'submitted');
    expect(r.provider.asked.map((x) => x.to.toLowerCase())).toEqual([TOKEN, PROXY]);
  });

  it('W6-RECENT-2: a slow approval says that it is not confirmed yet, and never that the payment may be on the chain', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    await go(c);
    await until(() => r.provider.asked.length === 1);
    await advanceUntil(r, () => phase(c).k !== 'wallet');
    const first = c.getSnapshot().error;
    expect(first).toMatchObject({ title: 'Token approval not confirmed yet', tone: 'warning', retryable: true });
    expect(await retry(r, c)).toEqual({ ok: false, why: 'error', view: first });
    // The page sends the user back to the button that works. The payment cannot be on the chain: the wallet never got the deposit.
    expect(first?.nextAction).toContain('ask the wallet again');
    expect(JSON.stringify(first)).not.toMatch(/may already be on the chain|do not send it again/i);
    // After a refusal in the wallet the retry can end here too, and then only the wallet says that nothing went out.
    expect(first?.summary).not.toContain('no deposit was sent');
    r.mine(APPROVAL_HASH);
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'submitted');
    expect(c.getSnapshot().error).toBeNull();
    expect(r.provider.asked.map((x) => x.to.toLowerCase())).toEqual([TOKEN, PROXY]);
  });

  it('W6-APPROVAL-1: an approval that the user lowered in the wallet sends no deposit, and the page says why', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    r.provider.approves = (amount) => amount - 1n;
    r.mine(APPROVAL_HASH);
    await go(c);
    await at(c, 'not-sent');
    expect(r.provider.asked.map((x) => x.to.toLowerCase())).toEqual([TOKEN]);
    expect(c.getSnapshot()).toMatchObject({
      phase: { k: 'not-sent', index: 1, total: 2, step: 'settlement' }, payment: { txHashes: [APPROVAL_HASH, null], canRetrySend: true }, error: { title: 'Token approval too low', tone: 'warning', retryable: true },
    });
    expect(c.getSnapshot().error?.summary).toContain('no deposit was sent');
    // A press on the button reads the chain again. It asks for nothing while the allowance is short.
    expect(await c.retrySend({ understood: true })).toMatchObject({ ok: false, why: 'error', view: { title: 'Token approval too low' } });
    expect(r.provider.asked).toHaveLength(1);
    r.chain.allowance = DEPOSITED; // raised in the wallet
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'submitted');
    expect(r.provider.asked.map((x) => x.to.toLowerCase())).toEqual([TOKEN, PROXY]);
  });

  it('W6-APPROVAL-1: after a lowered approval the attempt can be closed, and the next deposit asks for a new approval', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    r.provider.approves = () => 1n;
    r.mine(APPROVAL_HASH);
    await go(c);
    await at(c, 'not-sent');
    expect(c.getSnapshot().error?.nextAction).toContain('stop waiting');
    r.chain.block += 50n;
    expect(await c.reconcile()).toEqual(OK);
    expect(c.openAbandon()).toEqual(OK);
    const { abandon } = c.getSnapshot();
    expect(abandon).toMatchObject({ allowed: true });
    expect(await c.confirmAbandon({ intentDigest: abandon?.payment?.intentDigest ?? '', consent: abandon?.consent ?? { userAcknowledged: true } })).toEqual(OK);
    c.back();
    await idle(c);
    r.provider.approves = (amount) => amount;
    await review(c, 'deposit');
    await go(c);
    await at(c, 'submitted');
    expect(r.provider.asked.map((x) => x.to.toLowerCase())).toEqual([TOKEN, TOKEN, PROXY]);
  });

  it.each([
    ['right after the wallet answered', (r: Rig) => r.provider.asked.length === 1],
    ['while the approval is awaited', (_r: Rig, c: RailgunController) => isConfirming(c)],
  ])('V5-FIX-1: a lock %s ends the wait: no allowance is read and nothing is asked for', async (_name, when) => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    await go(c);
    await until(() => when(r, c));
    r.chain.allowance = DEPOSITED;
    const before = allowanceReads(r).length;
    c.lock();
    for (let i = 0; i < 30; i += 1) await r.advance(2_000);
    expect(allowanceReads(r)).toHaveLength(before);
    expect(r.provider.asked).toHaveLength(1);
    expect(phase(c).k).toBe('locked');
  });

  it('a transfer scans and proves first; the wallet gets one call of the proxy', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    expect(c.getSnapshot().review).toMatchObject({ eligibility: { canSpend: true }, canContinue: true });
    const seen: unknown[] = [];
    c.subscribe(() => { const s = c.getSnapshot(); if (s.phase.k === 'authorizing') seen.push([s.phase.step, s.progress === null, s.review !== null]); });
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
    expect(seen).toContainEqual(['prepare', true, true]);
    expect(seen).toContainEqual(['prove', false, true]);
    expect(r.provider.asked).toHaveLength(1);
    expect(r.provider.asked[0]).toMatchObject({ value: '0x0' });
    r.mine(TRANSFER_HASH);
    expect(await c.reconcile()).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
  });

  it('a withdrawal goes to the public address', async () => {
    const { r, c } = await ready({ wallet: 'payee' });
    r.provider.account = SUBMITTER;
    await connect(c);
    await review(c, 'withdrawal');
    expect(c.getSnapshot().review?.authorization.headline.toLowerCase()).toContain(EXIT);
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
    expect(c.getSnapshot().payment).toMatchObject({ op: 'withdrawal', amountText: '0.0000000000001 TST' });
  });

  it('a spend that needs too many notes says so in plain words, and leaves no payment open', async () => {
    const { r, c } = await funded({ on: { 'engine.proveTransfer': () => { throw new Refusal('shape-unsupported'); } } });
    await review(c, 'private-transfer');
    expect(await go(c)).toMatchObject({ ok: false, why: 'error', view: { reason: 'UNSUPPORTED_SHAPE', title: 'Payment needs too many notes' } });
    expect(phase(c).k).toBe('compose');
    expect(r.provider.asked).toHaveLength(0);
    c.back();
    await idle(c);
    expect(c.getSnapshot()).toMatchObject({ activity: [{ status: { terminal: true } }], wallet: { blocks: { 'private-transfer': null } } });
  });

  it('one payment at a time', async () => {
    const { c, id } = await sent();
    c.back();
    expect(phase(c).k).toBe('ready');
    expect(c.getSnapshot().wallet?.blocks).toEqual({ deposit: 'payment-open', 'private-transfer': 'payment-open', withdrawal: 'payment-open' });
    expect(c.startCompose('deposit')).toEqual(refused('operation-blocked'));
    expect(c.openPayment('sha256:00')).toEqual(STALE);
    expect(c.openPayment(id)).toEqual(OK);
    expect(phase(c).k).toBe('submitted');
  });
});

describe('review', () => {
  it('RT-F03: an approval that ended between review and authorize stops the payment before anything is recorded', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    (r.config as NonNullable<Rig['config']>).approval['expiresAt'] = NOW - 1;
    expect(await go(c)).toMatchObject({ ok: false, why: 'error', view: { code: 'ACTIVATION_REFUSED' } });
    expect(phase(c).k).toBe('compose');
    c.back();
    expect(c.getSnapshot()).toMatchObject({ activity: [], wallet: { blocks: { deposit: 'not-approved' } } });
    expect(r.provider.asked).toHaveLength(0);
  });

  it('RT-F03: an approval that ends while the proof is made stops the payment before the wallet is asked', async () => {
    const x: { r?: Rig } = {};
    const { r, c } = await funded({ on: { 'engine.artifacts': () => { if (x.r !== undefined) x.r.config = null; return artifacts(); } } });
    await review(c, 'private-transfer');
    x.r = r;
    expect(await go(c)).toEqual(OK);
    await at(c, 'not-sent');
    expect(c.getSnapshot()).toMatchObject({ error: { code: 'ACTIVATION_REFUSED' }, payment: { canRetrySend: true } });
    expect(r.provider.asked).toHaveLength(0);
  });

  it.each([
    ['is withdrawn', (r: Rig) => { r.config = null; }],
    ['names another deployment', (r: Rig) => { Object.assign(r.config as object, { deploymentDigest: `sha256:${'00'.repeat(32)}` }); }],
    ['expires', (r: Rig) => { vi.setSystemTime(((r.config as NonNullable<Rig['config']>).approval['expiresAt'] as number) * 1000); }],
  ])('RT-F03, ASMV-F3: nothing goes to the wallet when the approval %s while the disclosure is open', async (_name, end) => {
    const { r, c } = await funded();
    // The approval ends before the quote does, so only the approval can stop this one.
    (r.config as NonNullable<Rig['config']>).approval['expiresAt'] = NOW + 100;
    const d = await reload(r, c);
    expect(await d.unlock(PASS)).toEqual(OK);
    await idle(d);
    await connect(d);
    await review(d, 'private-transfer');
    r.tap.disclose = () => { end(r); return Promise.resolve(); };
    expect(await go(d)).toEqual(OK);
    await at(d, 'not-sent', 'submitted');
    expect(phase(d).k).toBe('not-sent');
    expect(d.getSnapshot().error).toMatchObject({ code: 'ACTIVATION_REFUSED' });
    expect(r.provider.asked).toHaveLength(0);
    expect(r.attempts.size === 0 || [...r.attempts.values()].every((v) => !v.includes('railgun'))).toBe(true);
  });

  it('RT-F03, ASMV-F3: an approval that expires between the read and the hand-off sends nothing', async () => {
    const { r, c } = await funded();
    (r.config as NonNullable<Rig['config']>).approval['expiresAt'] = NOW + 100;
    const d = await reload(r, c);
    expect(await d.unlock(PASS)).toEqual(OK);
    await idle(d);
    await connect(d);
    await review(d, 'private-transfer');
    // The last question to the wallet before the request is its chain: the approval was read just before.
    const real = r.provider.request.bind(r.provider);
    let shown = false;
    r.tap.disclose = () => { shown = true; return Promise.resolve(); };
    r.provider.request = (q) => { if (shown && q.method === 'eth_chainId') vi.setSystemTime((NOW + 100) * 1000); return real(q); };
    expect(await go(d)).toEqual(OK);
    await at(d, 'not-sent', 'submitted');
    expect(phase(d).k).toBe('not-sent');
    expect(r.provider.asked).toHaveLength(0);
  });

  it.each(['deposit', 'private-transfer'] as const)('ASMV-F4, V3-ASM-F4: the review of a %s names exactly the requests that the wallet gets', async (op) => {
    const { r, c } = await funded({}, op === 'deposit' ? DEPOSITOR : SUBMITTER);
    await review(c, op);
    const signs = c.getSnapshot().review?.authorization.signs ?? [];
    expect(signs.map((s) => `${s.kindText} ${s.description}`).join(' ')).not.toMatch(/shield key|signature by/i);
    r.mine(APPROVAL_HASH);
    r.provider.methods.length = 0;
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
    // Everything that opens a window in the wallet. The rest are questions about the account and the chain.
    const asked = r.provider.methods.filter((m) => !['eth_accounts', 'eth_chainId', 'net_version'].includes(m));
    expect(asked.every((m) => m === 'eth_sendTransaction')).toBe(true);
    expect(signs.filter((s) => s.kind !== 'proof').map((s) => s.kind)).toEqual(asked.map(() => 'evm-transaction'));
  });

  it('V3-ASM-F3: the review says what this app encrypts on the device and what stays readable', async () => {
    const { c } = await funded();
    await review(c, 'private-transfer');
    const a = c.getSnapshot().review?.authorization;
    expect(a?.atRest[0]?.sees).toEqual(expect.arrayContaining(['the amount']));
    expect(a?.atRest[0]?.partyText).toMatch(/passphrase/);
    expect(a?.atRestNote).toMatch(/encrypted with your passphrase/);
    expect(a?.atRestNote).toMatch(/Not encrypted.*your public address and the transaction hash/);
    const tick = a?.acknowledgements.find((x) => x.id === 'device-storage')?.text;
    expect(tick).toMatch(/encrypted with my passphrase/);
    expect(tick).toMatch(/public address.*transaction hashes.*not/);
    expect(JSON.stringify(a)).not.toMatch(/unencrypted|items readable|are readable/);
    // Everything else is what the provider says.
    expect(a?.acknowledgements.map((x) => x.id)).toEqual(['fees', 'gas-payer-link', 'observers', 'external-services', 'device-storage', 'testnet-experimental']);
  });

  it('V3-ASM-F3: what stays readable is what the text says, and nothing about the shielded part', async () => {
    const { r } = await sent();
    const kept = [...r.attempts.values()].join(' ');
    expect(kept.toLowerCase()).toContain(SUBMITTER);
    expect(kept).toContain(TRANSFER_HASH);
    expect(kept).not.toContain(PAYEE_0ZK);
    expect(kept).not.toMatch(/250000|0\.00000000000025/);
    const text = (v: unknown): string => (v instanceof Uint8Array ? String.fromCharCode(...v) : v instanceof Map ? [...v].map((x) => x.map(text).join(' ')).join(' ') : Array.isArray(v) ? v.map(text).join(' ')
      : typeof v === 'object' && v !== null ? Object.values(v).map(text).join(' ') : String(v));
    const stored = [...r.idb.databases.values()].map((db) => text(db.stores)).join(' ').toLowerCase();
    expect(stored.length).toBeGreaterThan(1000);
    for (const secret of [PAYEE_0ZK, PAYER_0ZK, TRANSFER_HASH, SUBMITTER]) expect(stored).not.toContain(secret.toLowerCase());
  });

  /** The next reads of the local config end like this. Null: they work again. */
  function answerConfig(r: Rig): { with: (() => Promise<Response>) | null } {
    const { host } = r.deps;
    const { fetch } = host;
    const box: { with: (() => Promise<Response>) | null } = { with: null };
    Object.assign(host, { fetch: (...a: Parameters<typeof fetch>) => (box.with === null ? fetch(...a) : box.with()) });
    return box;
  }

  it('V3-FLOW-6: an approval file that could not be read stops this step only, and says so', async () => {
    const { r, c } = await funded();
    const file = answerConfig(r);
    for (const down of [() => Promise.reject(new TypeError('failed to fetch')), () => Promise.resolve(new Response('', { status: 503 }))]) {
      expect(c.startCompose('private-transfer')).toEqual(OK);
      file.with = down;
      expect(await c.quote(INPUT['private-transfer'])).toMatchObject({ ok: false, why: 'error', view: { code: 'DEPENDENCY_UNAVAILABLE', retryable: true } });
      file.with = null;
      expect(await c.quote(INPUT['private-transfer'])).toEqual(OK);
      file.with = down;
      expect(await go(c)).toMatchObject({ ok: false, why: 'error', view: { code: 'DEPENDENCY_UNAVAILABLE' } });
      file.with = null;
      c.back();
      expect(c.getSnapshot().wallet?.blocks).toEqual({ deposit: null, 'private-transfer': null, withdrawal: null });
    }
    expect(r.provider.asked).toHaveLength(0);
  });

  it('V3-FLOW-6: the wallet is not asked while the approval cannot be read, and the same payment can be sent afterwards', async () => {
    const { r, c } = await funded();
    const file = answerConfig(r);
    await review(c, 'private-transfer');
    r.tap.put = (key) => { if (key === 'inventory') file.with = () => Promise.reject(new TypeError('failed to fetch')); };
    expect(await go(c)).toEqual(OK);
    await at(c, 'not-sent');
    expect(c.getSnapshot()).toMatchObject({ error: { code: 'DEPENDENCY_UNAVAILABLE' }, payment: { canRetrySend: true } });
    expect(await c.retrySend({ understood: true })).toMatchObject({ ok: false, why: 'error', view: { code: 'DEPENDENCY_UNAVAILABLE' } });
    expect(r.provider.asked).toHaveLength(0);
    r.tap.put = () => undefined;
    file.with = null;
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'submitted');
  });

  it('V3-FLOW-6: a file that is back opens the operations again, without a lock; one that is not valid does not', async () => {
    const { r, c } = await funded();
    const good = r.config;
    c.startCompose('deposit');
    r.config = null;
    expect(await c.quote(INPUT.deposit)).toMatchObject({ ok: false, why: 'error', view: { code: 'ACTIVATION_REFUSED' } });
    expect(c.back()).toEqual(OK);
    await idle(c);
    expect(c.getSnapshot().wallet?.blocks.deposit).toBe('not-approved');
    r.config = { ...(good as NonNullable<Rig['config']>), format: 'other' };
    await c.refreshBalances();
    expect(c.getSnapshot().wallet?.blocks.deposit).toBe('not-approved');
    r.config = good;
    await c.refreshBalances();
    expect(c.getSnapshot().wallet?.blocks.deposit).toBeNull();
    c.startCompose('deposit');
    r.config = null;
    await c.quote(INPUT.deposit);
    r.config = good;
    c.back();
    await until(() => c.getSnapshot().wallet?.blocks.deposit === null);
  });

  it('RT-F04: a fee that changed clears the review: the same consent is worth nothing for the new one', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    const old = c.getSnapshot().review;
    r.chain.fees = { shieldFee: 20n, unshieldFee: 25n };
    expect(await go(c)).toMatchObject({ ok: false, why: 'error', view: { code: 'QUOTE_CHANGED' } });
    expect(phase(c)).toEqual({ k: 'compose', op: 'deposit', from: 'form' });
    expect(c.getSnapshot()).toMatchObject({ review: null, compose: { input: INPUT.deposit } });
    expect(await c.quote(INPUT.deposit)).toEqual(OK);
    expect(c.getSnapshot().review?.fees).not.toEqual(old?.fees);
    expect(await c.authorize({ intentDigest: old?.intentDigest ?? '', consent: {} })).toEqual(STALE);
    expect(r.provider.asked).toHaveLength(0);
  });

  it('W4-PEOPLE-02: a review gives no remaining time, because it would stand still. The time of its end is there', async () => {
    const { c } = await funded();
    for (const op of ['deposit', 'withdrawal'] as const) {
      await review(c, op);
      const shown = c.getSnapshot().review;
      expect(shown?.fees, op).toMatchObject({ status: 'ready', expiresText: null });
      expect(shown?.expiresAt).toBeGreaterThan(NOW);
      c.back();
      c.back();
    }
  });

  it('a review ends by itself at the end of its quote', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    const left = (c.getSnapshot().review?.expiresAt ?? 0) - NOW;
    expect(left).toBeGreaterThan(60);
    await r.advance((left - 1) * 1000);
    expect(phase(c).k).toBe('review');
    await r.advance(1000);
    expect(phase(c)).toMatchObject({ k: 'compose' });
    expect(c.getSnapshot().error).toMatchObject({ code: 'QUOTE_EXPIRED' });
  });

  it('takes no consent that the review does not have', async () => {
    const { c } = await funded();
    await review(c, 'deposit');
    expect(await c.authorize({ intentDigest: c.getSnapshot().review?.intentDigest ?? '', consent: { repeatPayment: true } })).toEqual(STALE);
    expect(phase(c).k).toBe('review');
  });

  it('RT-F08, T12: a required eligibility check without lists keeps Continue disabled, and authorize refuses too', async () => {
    fake.poi = true;
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    expect(c.getSnapshot().review).toMatchObject({ canContinue: false, blocked: 'not-eligible', eligibility: { status: 'unavailable', canSpend: false } });
    expect(await go(c)).toEqual(refused('operation-blocked'));
    expect(phase(c).k).toBe('review');
    expect(r.provider.asked).toHaveLength(0);
  });

  it('the same payment again needs one more tick', async () => {
    const { r, c } = await sent();
    r.mine(TRANSFER_HASH);
    await c.reconcile();
    c.back();
    await idle(c);
    await review(c, 'private-transfer');
    const first = c.getSnapshot().review;
    expect(await go(c)).toMatchObject({ ok: false, why: 'error', view: { reason: 'REPEAT_PAYMENT' } });
    expect(phase(c)).toEqual({ k: 'review', repeat: true });
    const s = c.getSnapshot();
    expect(s.review?.authorization.consent).toEqual({ repeatPayment: true });
    expect(s.review?.authorization.acknowledgements.map((x) => x.id)).toContain('repeat-payment');
    expect(first?.authorization.acknowledgements.map((x) => x.id)).not.toContain('repeat-payment');
    expect(await c.authorize({ intentDigest: s.review?.intentDigest ?? '', consent: {} })).toEqual(STALE);
    r.provider.answer = () => Promise.resolve(`0x${'7b'.repeat(32)}`);
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
  });
});

describe('V3-FLOW-10: the question about a payment that was made before', () => {
  const REPEAT = { k: 'review', repeat: true };
  const asks = (c: RailgunController): boolean => c.getSnapshot().review?.authorization.acknowledgements.some((x) => x.id === 'repeat-payment') === true;
  /** The payment is confirmed, and the review of the same one asks for one more tick. */
  async function asked(): Promise<{ readonly r: Rig; readonly c: RailgunController }> {
    const x = await sent();
    x.r.mine(TRANSFER_HASH);
    await x.c.reconcile();
    x.c.back();
    await idle(x.c);
    await review(x.c, 'private-transfer');
    expect(await go(x.c)).toMatchObject({ ok: false, view: { reason: 'REPEAT_PAYMENT' } });
    expect([phase(x.c), asks(x.c)]).toEqual([REPEAT, true]);
    return x;
  }

  it('is gone for another payment after the quote ended', async () => {
    const { r, c } = await asked();
    await r.advance(((c.getSnapshot().review?.expiresAt ?? 0) - NOW) * 1000);
    expect(phase(c).k).toBe('compose');
    expect(await c.quote({ asset: TOKEN, amountText: '0.0000000000001', recipient: otherAddress(3) })).toEqual(OK);
    expect([phase(c), asks(c)]).toEqual([{ k: 'review', repeat: false }, false]);
    expect(c.getSnapshot().review?.authorization.consent).toEqual({});
  });

  it('is asked again for the same payment after a new quote', async () => {
    const { c } = await asked();
    vi.setSystemTime((c.getSnapshot().review?.expiresAt ?? 0) * 1000);
    expect(await go(c)).toMatchObject({ ok: false, view: { code: 'QUOTE_EXPIRED' } });
    expect(phase(c).k).toBe('compose');
    expect(await c.quote(INPUT['private-transfer'])).toEqual(OK);
    expect([phase(c), asks(c)]).toEqual([{ k: 'review', repeat: false }, false]);
    expect(await go(c)).toMatchObject({ ok: false, view: { reason: 'REPEAT_PAYMENT' } });
    expect([phase(c), asks(c)]).toEqual([REPEAT, true]);
  });

  it('stays when only the public wallet changed: it is the same payment', async () => {
    const { r, c } = await asked();
    r.provider.emit('accountsChanged');
    await until(() => c.getSnapshot().busy === null && phase(c).k === 'review');
    expect([phase(c), asks(c)]).toEqual([REPEAT, true]);
  });
});

describe('T9: what the wallet did', () => {
  it('RT-F07: an unknown outcome is submitted, never failed, and is not sent again', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    r.provider.answer = () => Promise.reject(new Error('socket hang up'));
    await go(c);
    await at(c, 'submitted');
    expect(c.getSnapshot()).toMatchObject({ error: { tone: 'danger' }, payment: { canRetrySend: false, txHashes: [null] } });
    expect(await c.retrySend({ understood: true })).toEqual(NOT_ALLOWED);
    expect(await c.reconcile()).toEqual(OK);
    expect(phase(c).k).toBe('submitted');
    c.back();
    expect(c.startCompose('private-transfer')).toEqual(refused('operation-blocked'));
    expect(r.provider.asked).toHaveLength(1);
  });

  it('a refusal in the wallet is not sent; the same transaction can be tried again', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    const answer = r.provider.answer;
    r.provider.answer = rejects;
    await go(c);
    await at(c, 'not-sent');
    expect(c.getSnapshot()).toMatchObject({ error: null, payment: { canRetrySend: true } });
    expect(await c.retrySend({} as never)).toEqual(STALE);
    r.provider.answer = answer;
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'submitted');
    expect(r.provider.asked).toHaveLength(2);
    expect(r.provider.asked[1]).toEqual(r.provider.asked[0]);
    expect(c.getSnapshot().payment).toMatchObject({ canRetrySend: false, txHashes: [TRANSFER_HASH] });
  });

  it('a refused transaction that is on the chain all the same is not sent again', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    r.mine(APPROVAL_HASH);
    r.provider.answer = (tx) => (tx.to.toLowerCase() === TOKEN ? Promise.resolve(APPROVAL_HASH) : rejects());
    await go(c);
    await at(c, 'not-sent');
    r.mine(SHIELD_HASH);
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
    expect(r.provider.asked).toHaveLength(2);
  });

  it('a retry needs the account that the payment was made for, a quote that still holds, and an approval that still stands', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    const answer = r.provider.answer;
    r.provider.answer = rejects;
    await go(c);
    await at(c, 'not-sent');
    r.provider.answer = answer;
    r.provider.account = EXIT;
    r.provider.emit('accountsChanged');
    expect(await c.retrySend({ understood: true })).toEqual(refused('wallet-not-connected'));
    await c.connectPayer('fake-wallet');
    expect(await c.retrySend({ understood: true })).toEqual(refused('wallet-not-connected'));
    r.provider.account = SUBMITTER;
    await c.connectPayer('fake-wallet');
    const config = r.config;
    r.config = null;
    expect(await c.retrySend({ understood: true })).toMatchObject({ ok: false, why: 'error', view: { code: 'ACTIVATION_REFUSED' } });
    expect(phase(c).k).toBe('not-sent');
    r.config = config;
    r.chain.down.add('getBlockNumber');
    expect(await c.retrySend({ understood: true })).toMatchObject({ ok: false, why: 'error' });
    r.chain.down.clear();
    expect(phase(c).k).toBe('not-sent');
    await r.advance(400_000);
    expect(c.getSnapshot().payment?.canRetrySend).toBe(false);
    expect(await c.retrySend({ understood: true })).toEqual(NOT_ALLOWED);
    expect(r.provider.asked).toHaveLength(1);
  });

  it('a reload while the wallet is open finds the payment and its hash again', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    let answer: ((hash: string) => void) | null = null;
    r.provider.answer = () => new Promise((done) => { answer = done; });
    await go(c);
    await until(() => answer !== null);
    c.lock();
    expect(phase(c)).toEqual({ k: 'locked', error: null });
    (answer as unknown as (hash: string) => void)(TRANSFER_HASH);
    await until(() => [...r.attempts.values()].some((v) => v.includes(TRANSFER_HASH)));
    expect(phase(c).k).toBe('locked');
    const d = await reload(r, c);
    expect(await d.unlock(PASS)).toEqual(OK);
    expect(phase(d)).toEqual({ k: 'ready' });
    const s = d.getSnapshot();
    expect(s).toMatchObject({ wallet: { blocks: { deposit: 'payment-open' } }, activity: [{ op: 'private-transfer', amountText: '0.00000000000025 TST', canRetrySend: false }] });
    d.openPayment(s.activity[0]?.intentDigest ?? '');
    expect(phase(d).k).toBe('submitted');
    r.mine(TRANSFER_HASH);
    await r.advance(15_000);
    await at(d, 'result');
    expect(d.getSnapshot()).toMatchObject({ phase: { status: 'confirmed' }, payment: { txHashes: [TRANSFER_HASH] } });
  });

  it('nothing is handed over when the inventory cannot be stored', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    r.tap.put = (key) => { if (key === 'inventory') throw new RailgunVaultError('write-failed'); };
    expect(await go(c)).toEqual(OK);
    await at(c, 'not-sent');
    expect(r.provider.asked).toHaveLength(0);
    expect(c.getSnapshot().error).toMatchObject({ code: 'JOURNAL_UNAVAILABLE', title: 'Storage unavailable' }); // V3-FLOW-7: not "Unexpected error"
    r.tap.put = () => undefined;
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'submitted');
  });

  it('V3-FLOW-12, W6-RECENT-2: a retry without a receipt for the approval is refused, and the wallet is not asked for the deposit', async () => {
    const { r, c } = await funded({}, DEPOSITOR);
    await review(c, 'deposit');
    await go(c);
    await until(() => r.provider.asked.length === 1);
    await advanceUntil(r, () => phase(c).k !== 'wallet');
    expect(phase(c)).toMatchObject({ k: 'not-sent', index: 1 });
    const retry = c.retrySend({ understood: true });
    const over = vi.fn();
    void retry.then(over);
    await advanceUntil(r, () => over.mock.calls.length > 0);
    expect(await retry).toMatchObject({ ok: false, why: 'error', view: { title: 'Token approval not confirmed yet' } });
    expect(phase(c)).toMatchObject({ k: 'not-sent', index: 1 });
    expect(r.provider.asked).toHaveLength(1);
  });

  it('V3-FLOW-12: a quote that ends while the proof is made stops the payment before the wallet is asked', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    const end = c.getSnapshot().review?.expiresAt ?? 0;
    r.tap.put = (key) => { if (key === 'inventory') vi.setSystemTime(end * 1000); };
    expect(await go(c)).toEqual(OK);
    await at(c, 'not-sent');
    expect(c.getSnapshot()).toMatchObject({ error: { code: 'QUOTE_EXPIRED' }, payment: { canRetrySend: false } });
    expect(r.provider.asked).toHaveLength(0);
  });

  it('V3-FLOW-12: a wallet that changed just before the hand-off gets nothing, also when it has the same account again', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    const { host } = r.deps;
    const fetch = host.fetch;
    Object.assign(host, { fetch: (...a: Parameters<typeof fetch>) => { if (phase(c).k === 'wallet') r.provider.emit('accountsChanged'); return fetch(...a); } });
    expect(await go(c)).toEqual(OK);
    await at(c, 'not-sent');
    expect(c.getSnapshot()).toMatchObject({ publicWallet: { status: 'none' }, error: { code: 'CONSENT_REQUIRED' } });
    expect(r.provider.asked).toHaveLength(0);
  });

  it('V3-FLOW-12: only a refusal in the wallet clears the attempt record before the retry', async () => {
    const { r, c } = await funded();
    const cleared: string[] = [];
    const { clearAttempt } = r.deps.wallet;
    Object.assign(r.deps.wallet, { clearAttempt: (key: string, ok: true) => { cleared.push(key); return clearAttempt(key, ok); } });
    await review(c, 'private-transfer');
    r.tap.disclose = () => Promise.reject(new Error('closed by the user'));
    await go(c);
    await at(c, 'not-sent');
    r.tap.disclose = () => Promise.resolve();
    const { answer } = r.provider;
    r.provider.answer = rejects;
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'not-sent');
    expect(cleared).toEqual([]); // the wallet had not seen the first one
    r.provider.answer = answer;
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'submitted');
    expect(cleared).toHaveLength(1);
    expect(r.provider.asked).toHaveLength(2);
  });
});

describe('checks of a submitted payment', () => {
  it('asks every 15 s, only while the page is visible and nothing else runs, and keeps the phase', async () => {
    const { r, c } = await sent();
    const asked = (): number => r.chain.logQueries.length + r.chain.calls.length;
    await r.turn(false);
    let n = asked();
    await r.advance(15_000);
    await r.advance(15_000);
    await new Promise((done) => { setTimeout(done, 20); });
    expect(asked()).toBe(n);
    await r.turn(true); // at once, not with the next timer
    await until(() => asked() > n);
    await until(() => c.getSnapshot().payment?.reconcile !== null);
    expect(phase(c)).toEqual({ k: 'submitted' });
    c.back();
    n = asked();
    await r.advance(30_000);
    await new Promise((done) => { setTimeout(done, 20); });
    expect(asked()).toBe(n);
  });

  it('V3-FLOW-3: a check by hand moves the next automatic one and adds none', async () => {
    const { r, c } = await sent();
    const one = r.waiting(15_000);
    for (let i = 0; i < 10; i += 1) {
      await r.advance(1_000);
      await idle(c);
      expect(await c.reconcile()).toEqual(OK);
    }
    expect(r.waiting(15_000)).toBe(one);
    const heads = vi.spyOn(r.chain, 'getBlockNumber');
    for (let i = 0; i < 15; i += 1) {
      await r.advance(1_000);
      await new Promise((done) => { setTimeout(done, 5); });
    }
    await until(() => heads.mock.calls.length > 0);
    await until(() => r.waiting(15_000) >= one, 'the next automatic check'); // it is set when this check is over
    await idle(c);
    expect(heads).toHaveBeenCalledTimes(1);
    expect(r.waiting(15_000)).toBe(one);
  });

  it('V3-FLOW-4: the automatic check goes on after a look at the review of "stop waiting", also after a long one', async () => {
    const { r, c } = await sent();
    const one = r.waiting(15_000);
    expect(c.openAbandon()).toEqual(OK);
    await r.advance(16_000);
    expect(c.back()).toEqual(OK);
    expect(r.waiting(15_000)).toBe(one);
    r.mine(TRANSFER_HASH);
    await r.advance(15_000);
    await at(c, 'result');
    expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
  });

  it('a check that fails keeps the payment open and shows the error', async () => {
    const { r, c } = await sent();
    r.chain.down.add('getBlockNumber');
    expect(await c.reconcile()).toMatchObject({ ok: false, why: 'error' });
    expect(phase(c)).toEqual({ k: 'submitted' });
    expect(c.getSnapshot().error).not.toBeNull();
  });

  it('"stop waiting" needs the depth and exactly the consent of the review; the payment stays watched', async () => {
    const { r, c, id } = await sent();
    expect(c.openAbandon()).toEqual(OK);
    expect(c.getSnapshot().abandon).toMatchObject({ allowed: false, consent: null });
    expect(await c.confirmAbandon({ intentDigest: id, consent: { userAcknowledged: true } })).toEqual(STALE);
    expect(c.back()).toEqual(OK);
    expect(phase(c).k).toBe('submitted');
    r.chain.block += 50n;
    await c.reconcile();
    c.openAbandon();
    const view = c.getSnapshot().abandon;
    expect(view).toMatchObject({ allowed: true, kind: 'no-receipt', payment: { intentDigest: id } });
    expect(await c.confirmAbandon({ intentDigest: 'sha256:00', consent: { userAcknowledged: true } })).toEqual(STALE);
    // V3-FLOW-12: an answer to another question is no consent.
    expect(await c.confirmAbandon({ intentDigest: id, consent: { userAcknowledged: true, acknowledgePossiblyPaid: true } })).toEqual(STALE);
    expect(await c.confirmAbandon({ intentDigest: id, consent: {} as never })).toEqual(STALE);
    expect(await c.confirmAbandon({ intentDigest: id, consent: { userAcknowledged: true } })).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'result', status: 'abandoned' });
    c.back();
    await idle(c);
    expect(c.getSnapshot()).toMatchObject({ wallet: { blocks: { deposit: null } }, activity: [{ intentDigest: id }] });
  });
});

describe('ASMV-F1: a wallet that answers with the hash of another transaction', () => {
  const LIE: Hex = `0x${'e7'.repeat(32)}`;
  /** Everything is sent, and the wallet names `hash` for the last step. The transaction with that hash is on the chain. */
  async function lied(op: 'deposit' | 'private-transfer', mined = true): Promise<{ readonly r: Rig; readonly c: RailgunController; readonly id: string }> {
    const { r, c } = await funded({}, op === 'deposit' ? DEPOSITOR : SUBMITTER);
    r.mine(APPROVAL_HASH);
    if (mined) r.mine(LIE);
    r.provider.answer = (tx) => Promise.resolve(tx.to.toLowerCase() === TOKEN ? APPROVAL_HASH : LIE);
    await review(c, op);
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
    return { r, c, id: c.getSnapshot().payment?.intentDigest ?? '' };
  }

  it('W5-REQUEST-4: finds a deposit that landed by itself, and shows its hash and not the one of the other transaction', async () => {
    const { r, c } = await lied('deposit');
    r.mine(SHIELD_HASH);
    expect(await c.reconcile()).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
    expect(c.getSnapshot().payment?.txHashes).toEqual([APPROVAL_HASH, SHIELD_HASH]);
  });

  it('finds it in the next look too, without a click, and after a reload', async () => {
    const { r, c } = await lied('deposit');
    expect(await c.reconcile()).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'submitted' });
    expect(c.getSnapshot().payment).toMatchObject({ reconcile: { status: 'pending' }, txHashes: [APPROVAL_HASH, null] });
    const d = await reload(r, c);
    expect(await d.unlock(PASS)).toEqual(OK);
    d.openPayment(d.getSnapshot().activity[0]?.intentDigest ?? '');
    r.mine(SHIELD_HASH);
    await r.advance(15_000);
    await at(d, 'result');
    expect(phase(d)).toEqual({ k: 'result', status: 'confirmed' });
  });

  it('lets the user stop waiting for a transfer that never landed, at the depth and not before', async () => {
    const { r, c, id } = await lied('private-transfer');
    await c.reconcile();
    c.openAbandon();
    expect(c.getSnapshot().abandon).toMatchObject({ allowed: false });
    c.back();
    r.chain.block += 50n;
    await c.reconcile();
    c.openAbandon();
    expect(c.getSnapshot().abandon).toMatchObject({ allowed: true, kind: 'no-receipt' });
    expect(await c.confirmAbandon({ intentDigest: id, consent: { userAcknowledged: true } })).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'result', status: 'abandoned' });
    // It can still land, so it stays watched.
    c.back();
    await idle(c);
    for (const n of transferProved().nullifiers) r.chain.spent.add(`0:${n.toLowerCase()}`);
    c.openPayment(id);
    await c.reconcile();
    expect(c.getSnapshot().payment?.reconcile?.status).not.toBe('abandoned');
  });

  it('does not let the user stop waiting for a transfer whose notes are spent', async () => {
    const { r, c, id } = await lied('private-transfer');
    for (const n of transferProved().nullifiers) r.chain.spent.add(`0:${n.toLowerCase()}`);
    r.chain.block += 50n;
    await c.reconcile();
    c.openAbandon();
    expect(c.getSnapshot().abandon).toMatchObject({ allowed: false });
    expect(await c.confirmAbandon({ intentDigest: id, consent: { userAcknowledged: true } })).toEqual(STALE);
  });

  it('a hash that is on no chain changes nothing: the landed transfer is found through its notes', async () => {
    const { r, c } = await lied('private-transfer', false);
    r.mine(TRANSFER_HASH);
    for (const n of transferProved().nullifiers) r.chain.spent.add(`0:${n.toLowerCase()}`);
    expect(await c.reconcile()).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
    expect(c.getSnapshot().payment?.txHashes).toEqual([TRANSFER_HASH]); // W5-REQUEST-4
  });

  it('finds a transfer that landed under another hash than the mined one that the wallet named', async () => {
    const { r, c } = await lied('private-transfer');
    r.mine(TRANSFER_HASH);
    for (const n of transferProved().nullifiers) r.chain.spent.add(`0:${n.toLowerCase()}`);
    expect(await c.reconcile()).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
    expect(c.getSnapshot().payment?.txHashes).toEqual([TRANSFER_HASH]); // W5-REQUEST-4
  });
});

describe('stopping', () => {
  it('RT-F02: a lock during the proof leaves a record that can be closed; nothing reached the wallet', async () => {
    const { r, c } = await funded({ on: { 'engine.proveTransfer': (_a, x) => { x.event('progress', 5_000); return NEVER; } } });
    await review(c, 'private-transfer');
    const going = go(c);
    await until(() => { const p = phase(c); return p.k === 'authorizing' && p.step === 'prove'; });
    c.lock();
    expect(phase(c)).toEqual({ k: 'locked', error: null });
    expect(await going).toEqual({ ok: false, why: 'locked' });
    const d = await reload(r, c);
    await d.unlock(PASS);
    const id = d.getSnapshot().activity[0]?.intentDigest ?? '';
    expect(d.getSnapshot().wallet?.blocks['private-transfer']).toBe('payment-open');
    expect(d.openPayment(id)).toEqual(OK);
    expect(phase(d)).toEqual({ k: 'result', status: 'not-submitted' });
    expect(d.openAbandon()).toEqual(OK);
    const view = d.getSnapshot().abandon;
    expect(view).toMatchObject({ allowed: true, kind: 'before-submission' });
    expect(await d.confirmAbandon({ intentDigest: id, consent: view?.consent ?? { userAcknowledged: true } })).toEqual(OK);
    expect(phase(d)).toEqual({ k: 'result', status: 'abandoned' });
    d.back();
    await idle(d);
    expect(d.getSnapshot().wallet?.blocks['private-transfer']).toBeNull();
    expect(r.provider.asked).toHaveLength(0);
  });

  it('cancelWork ends a proof in the form, with the runtime ready and no payment left open', async () => {
    let hang = true;
    const { r, c } = await funded({ on: { 'engine.proveTransfer': (_a, x) => { x.event('progress', 5_000); return hang ? NEVER : wire(transferProved()); } } });
    await review(c, 'private-transfer');
    const going = go(c);
    await until(() => { const p = phase(c); return p.k === 'authorizing' && p.step === 'prove'; });
    const stop = c.cancelWork();
    expect(await going).toEqual({ ok: false, why: 'cancelled' });
    expect(await stop).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'compose', op: 'private-transfer', from: 'form' });
    expect(c.getSnapshot()).toMatchObject({ busy: null, runtime: 'ready', review: null, compose: { input: INPUT['private-transfer'] } });
    hang = false;
    expect(await c.quote(INPUT['private-transfer'])).toEqual(OK);
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
    expect(r.provider.asked).toHaveLength(1);
  });

  it('T9: cancelWork at the moment the proof is done keeps the payment as sent for the record, and nothing went to the wallet', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    let stop: Promise<unknown> = Promise.resolve();
    r.tap.stored = (state) => { if (state === 'submitted') stop = c.cancelWork(); };
    expect(await go(c)).toEqual({ ok: false, why: 'cancelled' });
    expect(await stop).toEqual(OK);
    expect(phase(c)).toMatchObject({ k: 'not-sent' });
    expect(r.provider.asked).toHaveLength(0);
    expect(c.getSnapshot()).toMatchObject({ busy: null, payment: { status: { state: 'submitted' }, canRetrySend: true }, wallet: { blocks: { deposit: 'payment-open' } } });
    expect(c.startCompose('deposit')).toEqual(NOT_ALLOWED);
    expect(await c.retrySend({ understood: true })).toEqual(OK); // only when the user asks for it
    await at(c, 'submitted');
    expect(r.provider.asked).toHaveLength(1);
    expect(c.back()).toEqual(OK);
    expect(c.startCompose('deposit')).toEqual(refused('operation-blocked'));
  });

  it('T9: an authorize that fails after its record says sent is shown as sent, never as failed', async () => {
    const { r, c } = await funded();
    await review(c, 'private-transfer');
    r.tap.stored = (state) => { if (state === 'submitted') throw new Error('the answer of the store got lost'); };
    expect(await go(c)).toMatchObject({ ok: false, why: 'error' });
    expect(phase(c)).toMatchObject({ k: 'submitted' });
    expect(r.provider.asked).toHaveLength(0);
    expect(c.getSnapshot()).toMatchObject({ payment: { status: { state: 'submitted' }, canRetrySend: false }, wallet: { blocks: { deposit: 'payment-open' } } });
  });

  it('cancelWork ends a quote, and there is nothing to cancel anywhere else', async () => {
    let hang = true;
    const { c } = await funded({ on: { 'engine.estimateGas': () => (hang ? NEVER : { gasLimit: '1000000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' }) } });
    expect(await c.cancelWork()).toEqual(NOT_ALLOWED);
    c.startCompose('deposit');
    const going = c.quote(INPUT.deposit);
    await until(() => c.getSnapshot().runtime === 'busy');
    const stop = c.cancelWork();
    expect(await c.cancelWork()).toEqual({ ok: false, why: 'busy' });
    expect(await going).toEqual({ ok: false, why: 'cancelled' });
    expect(await stop).toEqual(OK);
    expect(phase(c)).toMatchObject({ k: 'compose', op: 'deposit' });
    hang = false;
    expect(await c.quote(INPUT.deposit)).toEqual(OK);
  });
});

// ---------------------------------------------------------------- requests

const INVOICE: Hex = `0x${'1f'.repeat(32)}`;
async function facts(over: Partial<InvoiceFacts> = {}): Promise<InvoiceFacts> {
  return { digest: INVOICE, signatureValid: true, signer: await SELLER, chainId: 31337, token: TOKEN, amountPolicy: { mode: 'fixed_token', tokenAmount: '250000' }, expiresAt: NOW + 3600, ...over };
}
const opened = async (over: Partial<InvoiceFacts> = {}, trust: 'pinned' | 'valid-not-pinned' | 'invalid' = 'pinned'): Promise<OpenedInvoice> => ({ status: 'ok', facts: await facts(over), trust });
const requestText = async (over: Partial<Parameters<typeof signRailgunRequest>[0]> = {}, key = SELLER_KEY): Promise<string> =>
  encodeRailgunRequest(await signRailgunRequest({ invoiceDigest: INVOICE, chainId: 31337, token: TOKEN, amount: '250000', railgunAddress: PAYEE_0ZK, issuedAt: NOW, expiresAt: NOW + 3600, ...over }, key));
const NONE = { text: null, passphrase: null };

describe('T10: a request to pay an invoice', () => {
  it('payee: signs a request for an own invoice, to the own address', async () => {
    const { r, c } = await ready({ wallet: 'payee' });
    for (const [status, code] of [['missing', 'invoice-missing'], ['invalid', 'invoice-invalid'], ['needs-passphrase', 'invoice-passphrase-needed'], ['wrong-passphrase', 'invoice-passphrase-wrong'], ['unavailable', 'invoice-unavailable']] as const) {
      r.invoice = { status };
      expect(await c.makeRequest(NONE)).toEqual(refused(code));
    }
    r.invoice = await opened();
    r.seller.signer = null;
    expect(await c.makeRequest(NONE)).toEqual(refused('session-missing'));
    r.seller.signer = `02${'11'.repeat(32)}`;
    expect(await c.makeRequest(NONE)).toEqual(refused('signer-mismatch'));
    r.seller.signer = await SELLER;
    r.invoice = await opened({}, 'invalid');
    expect(await c.makeRequest(NONE)).toEqual(refused('invoice-invalid'));
    r.invoice = await opened({ token: EXIT });
    expect(await c.makeRequest(NONE)).toEqual(refused('invoice-wrong-token'));
    r.invoice = await opened({ amountPolicy: { mode: 'open' } });
    expect(await c.makeRequest(NONE)).toMatchObject({ ok: false, why: 'error', view: { reason: 'amount-not-fixed' } });
    r.invoice = await opened({ expiresAt: NOW });
    expect(await c.makeRequest(NONE)).toMatchObject({ ok: false, why: 'error', view: { reason: 'expired' } });
    expect(c.getSnapshot().error).not.toBeNull();
    r.invoice = await opened();
    const made = await c.makeRequest(NONE);
    if (!made.ok) throw new Error(JSON.stringify(made));
    expect(phase(c).k).toBe('ready');
    expect(made.value).toMatchObject({ expiresAt: NOW + 3600, amountText: '0.00000000000025 TST', asset: { symbol: 'TST' } });
    expect(made.value.disclosure).not.toBeNull();
    const back = await decodeRailgunRequest(made.value.text);
    expect(matchRequestToInvoice(back, await facts(), NOW)).toMatchObject({ recipient: PAYEE_0ZK, amount: 250_000n });
  });

  it('payer: opens the request with its invoice, pays exactly that, and RT-F10: never twice', async () => {
    const { r, c } = await funded();
    r.invoice = { status: 'needs-passphrase' };
    expect(await c.openRequest({ requestText: await requestText(), invoice: NONE })).toEqual(refused('invoice-passphrase-needed'));
    r.invoice = await opened({ expiresAt: NOW + 300 }, 'valid-not-pinned');
    expect(await c.openRequest({ requestText: 'nonsense', invoice: NONE })).toMatchObject({ ok: false, why: 'error', view: { reason: 'malformed' } });
    const text = await requestText({ expiresAt: NOW + 300 });
    expect(phase(c).k).toBe('ready');
    // A pasted text or a file often ends with a new line. The codec takes none.
    expect(await c.openRequest({ requestText: `\n ${text}\r\n`, invoice: NONE })).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'compose', op: 'private-transfer', from: 'request' });
    expect(c.getSnapshot()).toMatchObject({
      compose: { from: 'request', input: { asset: TOKEN, amountText: '0.00000000000025', recipient: PAYEE_0ZK } },
      payRequest: { invoiceDigest: INVOICE, recipient: PAYEE_0ZK, amountText: '0.00000000000025 TST', expiresAt: NOW + 300, trust: 'valid-not-pinned', signer: await SELLER },
    });
    expect(await c.quote(INPUT['private-transfer'])).toEqual(refused('fields-invalid'));
    expect(await c.quote(null)).toEqual(OK);
    const s = c.getSnapshot();
    expect(s.review).toMatchObject({ from: 'request', canContinue: true });
    expect(s.review?.expiresAt).toBeLessThanOrEqual(NOW + 300);
    expect(s.review?.authorization.acknowledgements.at(-1)?.id).toBe('invoice-not-updated');
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
    expect(c.getSnapshot().payRequest).not.toBeNull();
    r.mine(TRANSFER_HASH);
    await c.reconcile();
    expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
    c.back();
    await idle(c);
    expect(c.getSnapshot().payRequest).toBeNull();
    expect(await c.openRequest({ requestText: text, invoice: NONE })).toEqual(refused('invoice-already-used'));
    // Another request for the same invoice is the same payment for the seller.
    expect(await c.openRequest({ requestText: await requestText({ expiresAt: NOW + 200 }), invoice: NONE })).toEqual(refused('invoice-already-used'));
  });

  it('refuses a request for another invoice, amount, token, signer or chain', async () => {
    const { r, c } = await funded();
    const why = async (invoice: Partial<InvoiceFacts>, over: Partial<Parameters<typeof signRailgunRequest>[0]> = {}): Promise<unknown> => {
      r.invoice = await opened(invoice);
      const x = await c.openRequest({ requestText: await requestText(over), invoice: NONE });
      expect(phase(c).k).toBe('ready');
      return x.ok ? null : x.why === 'error' ? (x.view as { reason: string }).reason : x;
    };
    expect(await why({ digest: `0x${'2e'.repeat(32)}` })).toBe('invoice-mismatch');
    expect(await why({ amountPolicy: { mode: 'fixed_token', tokenAmount: '250001' } })).toBe('amount-mismatch');
    expect(await why({ token: EXIT })).toBe('token-mismatch');
    expect(await why({ token: EXIT }, { token: EXIT })).toEqual(refused('invoice-wrong-token'));
    expect(await why({ signer: `02${'11'.repeat(32)}` })).toBe('signer-mismatch');
    expect(await why({ chainId: 11155111 })).toBe('chain-mismatch');
    expect(await why({ expiresAt: NOW + 3000 })).toBe('invoice-mismatch');
    expect(await why({}, { issuedAt: NOW - 10, expiresAt: NOW })).toBe('expired');
  });

  it('W4-COMPLETE-02: an invoice for another network, another token or the coin of the network is named as that, on both sides', async () => {
    const cases: readonly (readonly [Partial<InvoiceFacts>, object])[] = [
      [{ chainId: 84532, token: EXIT }, refused('invoice-wrong-chain')],
      [{ chainId: 84532 }, refused('invoice-wrong-chain')], // the same address can be another token there
      [{ chainId: 1 }, refused('invoice-wrong-chain')],
      [{ token: EXIT }, refused('invoice-wrong-token')],
      [{ token: 'native' }, { ok: false, why: 'error', view: { reason: 'native-token' } }],
      [{ token: 'native', chainId: 84532 }, { ok: false, why: 'error', view: { reason: 'native-token' } }],
    ];
    const { r, c } = await funded();
    const { sign } = r.deps.seller;
    let signed = 0;
    Object.assign(r.deps.seller, { sign: (body: Parameters<typeof sign>[0]) => { signed += 1; return sign(body); } });
    for (const [over, want] of cases) {
      const name = JSON.stringify(over);
      r.invoice = await opened(over);
      const made = await c.makeRequest(NONE);
      expect(made, `payee ${name}`).toMatchObject(want);
      // The payer has a request that fits the invoice, so only the network and the token are left to refuse. No request exists for the coin of a
      // network or for a public main network, so that invoice comes with a request that names the local test chain.
      const { chainId = 31337, token = TOKEN } = over as { readonly chainId?: number; readonly token?: Hex | 'native' };
      const fits = token !== 'native' && chainId !== 1;
      const opens = await c.openRequest({ requestText: await requestText(fits ? { chainId, token } : {}), invoice: NONE });
      expect(opens, `payer ${name}`).toMatchObject(!fits && chainId !== 31337 ? { ok: false, why: 'error', view: { reason: 'chain-mismatch' } } : want);
      expect(phase(c), name).toEqual({ k: 'ready' });
    }
    expect(signed, 'nothing was signed').toBe(0);
    expect(c.getSnapshot().compose).toBeNull();
  });

  it('matches again with a fresh clock before authorize and before the wallet is asked', async () => {
    const { r, c } = await funded();
    r.invoice = await opened({ expiresAt: NOW + 100 });
    await c.openRequest({ requestText: await requestText({ expiresAt: NOW + 100 }), invoice: NONE });
    await c.quote(null);
    vi.setSystemTime((NOW + 100) * 1000);
    expect(await go(c)).toMatchObject({ ok: false, why: 'error', view: { reason: 'expired' } });
    expect(phase(c)).toMatchObject({ k: 'compose', from: 'request' });
    expect(await c.quote(null)).toMatchObject({ ok: false, why: 'error', view: { reason: 'expired' } });
    c.back();
    expect(c.getSnapshot().activity).toEqual([]);

    // The proof took so long that the request ended: the record says submitted, and the wallet is not asked.
    vi.setSystemTime(NOW * 1000);
    await c.openRequest({ requestText: await requestText({ expiresAt: NOW + 100 }), invoice: NONE });
    await c.quote(null);
    const put = r.tap.put;
    r.tap.put = (key) => { if (key === 'inventory') vi.setSystemTime((NOW + 100) * 1000); };
    expect(await go(c)).toEqual(OK);
    await at(c, 'not-sent');
    r.tap.put = put;
    expect(c.getSnapshot()).toMatchObject({ error: { reason: 'expired' }, payment: { canRetrySend: false } });
    expect(r.provider.asked).toHaveLength(0);
  });

  it('V3-FLOW-5: a payment that was opened again from the list still belongs to its request', async () => {
    const { r, c } = await funded();
    r.invoice = await opened();
    await c.openRequest({ requestText: await requestText({ issuedAt: NOW + 290 }), invoice: NONE }); // the clock of the seller is ahead
    await c.quote(null);
    const { answer } = r.provider;
    r.provider.answer = rejects;
    await go(c);
    await at(c, 'not-sent');
    const shown = c.getSnapshot().payRequest;
    expect(shown).toMatchObject({ invoiceDigest: INVOICE });
    const id = c.getSnapshot().payment?.intentDigest ?? '';
    c.back();
    await idle(c);
    expect(c.openPayment(id)).toEqual(OK);
    expect(c.getSnapshot()).toMatchObject({ payment: { canRetrySend: true }, payRequest: shown });
    r.provider.answer = answer;
    // The clock goes back a little. The quote still holds, and the request is not valid yet.
    vi.setSystemTime((NOW - 20) * 1000);
    expect(await c.retrySend({ understood: true })).toMatchObject({ ok: true });
    await until(() => phase(c).k !== 'wallet');
    expect(c.getSnapshot()).toMatchObject({ phase: { k: 'not-sent' }, error: { reason: 'not-yet-valid' } });
    expect(r.provider.asked).toHaveLength(1);
    vi.setSystemTime(NOW * 1000);
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'submitted');
    expect(r.provider.asked).toHaveLength(2);
    c.back();
    expect(c.getSnapshot().payRequest).toBeNull();
  });

  it('an invoice whose first attempt never left the app can be paid', async () => {
    let low = false;
    const { r, c } = await funded({ on: { 'engine.balances': (a) => ({ Spendable: a.token === TOKEN && low ? '1' : '2000000', ShieldPending: '0', ProofSubmitted: '0', MissingInternalPOI: '0', MissingExternalPOI: '0', ShieldBlocked: '0', Spent: '0' }) } });
    r.invoice = await opened();
    const request = { requestText: await requestText(), invoice: NONE };
    await c.openRequest(request);
    await c.quote(null);
    low = true;
    expect(await go(c)).toMatchObject({ ok: false, why: 'error', view: { reason: 'INSUFFICIENT_BALANCE' } });
    low = false;
    c.back();
    expect(await c.openRequest(request)).toEqual(OK);
    await c.quote(null);
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
  });
});

describe('V3-FLOW-1: an invoice is paid once, also when the user stopped waiting for the first payment', () => {
  const USED = refused('invoice-already-used');
  const NORMAL = { ShieldPending: '0', ProofSubmitted: '0', MissingInternalPOI: '0', MissingExternalPOI: '0', ShieldBlocked: '0', Spent: '0' };
  const open = async (c: RailgunController, over: Parameters<typeof requestText>[0] = {}) => c.openRequest({ requestText: await requestText(over), invoice: NONE });
  async function giveUp(r: Rig, c: RailgunController): Promise<string> {
    await at(c, 'submitted');
    const id = c.getSnapshot().payment?.intentDigest ?? '';
    r.chain.block += 50n;
    expect(await c.reconcile()).toEqual(OK);
    c.openAbandon();
    expect(await c.confirmAbandon({ intentDigest: id, consent: c.getSnapshot().abandon?.consent ?? { userAcknowledged: true } })).toEqual(OK);
    c.back();
    await idle(c);
    return id;
  }
  /** The first request was paid to `PAYEE_0ZK`. The transaction is out, no receipt came, and the user stopped waiting. */
  async function givenUp(o: RigOptions = {}): Promise<{ readonly r: Rig; readonly c: RailgunController; readonly id: string }> {
    const x = await funded(o);
    x.r.invoice = await opened();
    expect(await open(x.c)).toEqual(OK);
    expect(await x.c.quote(null)).toEqual(OK);
    expect(await go(x.c)).toEqual(OK);
    return { ...x, id: await giveUp(x.r, x.c) };
  }

  it('refuses a new request that names another address, because both payments could go through', async () => {
    const { r, c } = await givenUp();
    expect(await open(c, { railgunAddress: otherAddress(1), issuedAt: NOW + 1 })).toEqual(USED);
    expect(phase(c).k).toBe('ready');
    const d = await reload(r, c);
    await d.unlock(PASS);
    await idle(d);
    expect(await open(d, { railgunAddress: otherAddress(1), issuedAt: NOW + 1 })).toEqual(USED);
    expect(r.provider.asked).toHaveLength(1);
  });

  it('takes a new request with the same address: that payment spends one of the same notes', async () => {
    const { r, c } = await givenUp();
    expect(await open(c, { issuedAt: NOW + 1 })).toEqual(OK);
    expect(await c.quote(null)).toEqual(OK);
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
    expect(r.provider.asked).toHaveLength(2);
    // Now two payments can land. A third request with another address is still refused after both were given up.
    await giveUp(r, c);
    expect(await open(c, { railgunAddress: otherAddress(1), issuedAt: NOW + 2 })).toEqual(USED);
  });

  it('keeps the first payment in mind when a later attempt never left the app', async () => {
    let low = false;
    const { r, c } = await givenUp({ on: { 'engine.balances': (a) => ({ ...NORMAL, Spendable: a.token === TOKEN && low ? '1' : '2000000' }) } });
    expect(await open(c, { issuedAt: NOW + 1 })).toEqual(OK);
    await c.quote(null);
    low = true;
    expect(await go(c)).toMatchObject({ ok: false, why: 'error', view: { reason: 'INSUFFICIENT_BALANCE' } });
    low = false;
    c.back();
    await idle(c);
    expect(await open(c, { railgunAddress: otherAddress(1), issuedAt: NOW + 2 })).toEqual(USED);
    expect(r.provider.asked).toHaveLength(1);
    expect(await open(c, { issuedAt: NOW + 3 })).toEqual(OK);
  });

  it('asks the chain first: a payment that landed after all has paid the invoice', async () => {
    const { r, c, id } = await givenUp();
    r.mine(TRANSFER_HASH);
    expect(await open(c, { issuedAt: NOW + 1 })).toEqual(USED);
    await idle(c);
    expect(c.getSnapshot().activity).toMatchObject([{ intentDigest: id, status: { state: 'confirmed' } }]);
    expect(await open(c, { railgunAddress: otherAddress(1), issuedAt: NOW + 1 })).toEqual(USED);
  });

  it('refuses while the chain does not answer, and says so', async () => {
    const { r, c } = await givenUp();
    r.chain.down.add('getChainId').add('getBlockNumber');
    expect(await open(c, { issuedAt: NOW + 1 })).toMatchObject({ ok: false, why: 'error', view: { reason: 'RPC_UNAVAILABLE' } });
    expect(phase(c).k).toBe('ready');
    r.chain.down.clear();
    expect(await open(c, { issuedAt: NOW + 1 })).toEqual(OK);
  });

  it('is free for any address once the notes of the first payment went into another one for good', async () => {
    const { r, c, id } = await givenUp();
    for (const n of transferProved().nullifiers) r.chain.spent.add(`0:${n.toLowerCase()}`);
    expect(await open(c, { issuedAt: NOW + 1 })).toEqual(USED); // the notes are gone, and nothing says where they went
    spendElsewhere(r);
    expect(await open(c, { railgunAddress: otherAddress(1), issuedAt: NOW + 1 })).toEqual(OK);
    expect(c.getSnapshot().payRequest).toMatchObject({ recipient: otherAddress(1) });
    c.back();
    await idle(c);
    expect(c.getSnapshot().activity).toMatchObject([{ intentDigest: id, status: { state: 'failed' } }]);
  });

  it('stays used when the notes were spent, the record says no more, and the user gave the payment up as possibly paid', async () => {
    const { r, c } = await funded();
    r.invoice = await opened();
    await open(c);
    await c.quote(null);
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
    const id = c.getSnapshot().payment?.intentDigest ?? '';
    const payload = String((await r.vault?.journal.get(id))?.payload);
    r.tap.open = (_digest, bytes) => { if (String(bytes) === payload) throw new Error('damaged'); };
    const d = await reload(r, c);
    await d.unlock(PASS);
    await idle(d);
    expect(await d.repairRecord(id)).toEqual(OK); // from the inventory, which does not know the outputs
    spendElsewhere(r);
    r.chain.block += 50n;
    expect(d.openPayment(id)).toEqual(OK);
    expect(await d.reconcile()).toEqual(OK);
    expect(d.openAbandon()).toEqual(OK);
    const { abandon } = d.getSnapshot();
    expect(abandon).toMatchObject({ kind: 'possibly-paid', allowed: true });
    expect(await d.confirmAbandon({ intentDigest: id, consent: abandon?.consent ?? { userAcknowledged: true } })).toEqual(OK);
    d.back();
    await idle(d);
    expect(d.getSnapshot().wallet?.blocks['private-transfer']).toBeNull();
    for (const over of [{}, { railgunAddress: otherAddress(1) }]) expect(await open(d, { ...over, issuedAt: NOW + 1 })).toEqual(USED);
  });

  /** The note about a payment that has no record. */
  const LINK = encodeInvoiceLink([{ intentDigest: `sha256:${'ab'.repeat(32)}`, requestDigest: `0x${'cd'.repeat(32)}`, recipient: PAYEE_0ZK }]);

  it('is free when the app stopped before the payment had a record, and no record was ever lost', async () => {
    const { r, c } = await funded();
    r.invoice = await opened();
    await r.vault?.docs.put(`invoice:${INVOICE}`, LINK);
    expect(await open(c)).toEqual(OK);
  });

  it('stays used when a payment for it has no record and records were lost', async () => {
    const { r, c, id, restore } = await lostRecord();
    expect(await restore()).toEqual(OK);
    await laterBlocks(r, c);
    expect(await c.acceptLoss(LOSS)).toEqual(OK);
    r.mine(TRANSFER_HASH); // the payment that the file brought along ends
    expect(c.openPayment(id)).toEqual(OK);
    expect(await c.reconcile()).toEqual(OK);
    c.back();
    await idle(c);
    expect(c.getSnapshot().wallet?.blocks['private-transfer']).toBeNull();
    r.invoice = await opened();
    expect(await open(c)).toEqual(OK);
    c.back();
    await r.vault?.docs.put(`invoice:${INVOICE}`, LINK);
    expect(await open(c)).toEqual(USED);
  });

  it('stays used when the note about its payments cannot be read', async () => {
    const { r, c } = await givenUp();
    const key = `invoice:${INVOICE}` as const;
    await r.vault?.docs.put(key, new TextEncoder().encode('{"v":2}'));
    expect(await open(c, { issuedAt: NOW + 1 })).toEqual(USED);
  });
});

describe('V3-FLOW-2: a payment that the user stopped waiting for is still watched', () => {
  const state = (c: RailgunController): string | undefined => c.getSnapshot().activity[0]?.status.state;
  async function stopped(): Promise<{ readonly r: Rig; readonly c: RailgunController }> {
    const { r, c, id } = await sent();
    r.chain.block += 50n;
    await c.reconcile();
    c.openAbandon();
    expect(await c.confirmAbandon({ intentDigest: id, consent: { userAcknowledged: true } })).toEqual(OK);
    c.back();
    await idle(c);
    expect(state(c)).toBe('abandoned');
    return { r, c };
  }
  const syncs = (r: Rig): number => r.runtime.worker.ops().filter((x) => x === 'engine.sync').length;

  it('is looked up after an unlock, and the balances are read again when it landed', async () => {
    const { r, c } = await stopped();
    c.lock();
    r.mine(TRANSFER_HASH);
    const d = await reload(r, c);
    await d.unlock(PASS);
    await until(() => state(d) === 'confirmed', 'the late payment');
    await until(() => syncs(r) === 2, 'a scan after it');
    await idle(d);
    expect(d.getSnapshot()).toMatchObject({ phase: { k: 'ready' }, error: null, activity: [{ reconcile: { status: 'confirmed' } }] });
  });

  it('is looked up after the balances were read, and once a minute while the wallet is open', async () => {
    const { r, c } = await stopped();
    r.chain.block += 1n;
    const heads = vi.spyOn(r.chain, 'getBlockNumber');
    expect(await c.refreshBalances()).toEqual(OK);
    await until(() => heads.mock.calls.length > 0);
    await new Promise((done) => { setTimeout(done, 30); }); // the round ends
    expect(state(c)).toBe('abandoned');
    const scans = syncs(r);
    heads.mockClear();
    for (let i = 0; i < 3; i += 1) {
      await r.advance(60_000);
      await until(() => heads.mock.calls.length === i + 1, `look ${String(i + 1)}`);
      await new Promise((done) => { setTimeout(done, 30); });
    }
    expect(syncs(r)).toBe(scans); // nothing changed, so nothing is scanned
    r.mine(TRANSFER_HASH);
    await r.advance(60_000);
    await until(() => state(c) === 'confirmed');
  });

  it('is left alone while the page is hidden, while something else runs, and after a lock', async () => {
    const { r, c } = await stopped();
    const heads = vi.spyOn(r.chain, 'getBlockNumber');
    const quiet = async (): Promise<void> => {
      await r.advance(60_000);
      await new Promise((done) => { setTimeout(done, 20); });
      expect(heads).not.toHaveBeenCalled();
    };
    await r.turn(false);
    await quiet();
    await r.turn(true);
    c.startCompose('deposit');
    await quiet();
    c.back();
    await r.advance(60_000);
    await until(() => heads.mock.calls.length === 1, 'the look after it');
    await new Promise((done) => { setTimeout(done, 20); });
    heads.mockClear();
    c.lock();
    await quiet();
  });
});
describe('records and backup', () => {
  it('repairs a record that cannot be read, from the inventory', async () => {
    const { r, c, id } = await sent();
    const payload = String((await r.vault?.journal.get(id))?.payload);
    r.tap.open = (_digest, bytes) => { if (String(bytes) === payload) throw new Error('damaged'); };
    const d = await reload(r, c);
    await d.unlock(PASS);
    await idle(d);
    expect(d.getSnapshot()).toMatchObject({ wallet: { blocks: { deposit: 'records-unreadable' } }, recovery: { unreadable: { records: [{ intentDigest: id, action: 'repair' }] } } });
    expect(await d.cancelRecord(id)).toEqual(STALE);
    expect(await d.repairRecord(id)).toEqual(OK);
    expect(d.getSnapshot().recovery?.unreadable).toBeNull();
    expect(await d.repairRecord(id)).toEqual(STALE);
  });

  it('SWP-3: a check that could not open a good record does not replace it with the poorer one of the inventory', async () => {
    const { r, c, id } = await sent();
    const before = await r.vault?.journal.get(id);
    const payload = String(before?.payload);
    let failing = true; // only for this record: the probe before a repair works
    r.tap.open = (_digest, bytes) => { if (failing && String(bytes) === payload) throw new RailgunVaultError('unavailable'); };
    expect(await c.reconcile()).toMatchObject({ ok: false, why: 'error', view: { reason: 'WALLET_UNAVAILABLE' } });
    expect(await r.vault?.journal.get(id)).toEqual(before);
    failing = false;
    expect(await c.reconcile()).toEqual(OK);
    expect(String((await r.vault?.journal.get(id))?.payload)).toBe(payload);
  });

  it('LCO-2: a good record that could not be opened once is not shown as damaged', async () => {
    const { r, c, id } = await sent();
    c.back();
    await idle(c);
    const payload = String((await r.vault?.journal.get(id))?.payload);
    let failing = true;
    r.tap.open = (_digest, bytes) => { if (failing && String(bytes) === payload) throw new RailgunVaultError('unavailable'); };
    expect(await c.refreshBalances()).toMatchObject({ ok: false, why: 'error', view: { reason: 'WALLET_UNAVAILABLE', retryable: true } });
    expect(c.getSnapshot()).toMatchObject({ wallet: { blocks: { deposit: 'payment-open' } }, recovery: { unreadable: null } });
    failing = false;
    expect(await c.refreshBalances()).toEqual(OK);
    expect(c.getSnapshot().recovery?.unreadable).toBeNull();
  });

  describe('END-1 END-2: one read of a good record that was not finished does not call finished work a failure', () => {
    /** Runs `work` again and again. Each time another read of `payload` fails once, until there is none left to fail. */
    async function eachRead(r: Rig, payload: string, work: (at: number) => Promise<void>): Promise<number> {
      for (let at = 1; ; at += 1) {
        let n = 0;
        r.tap.open = (_digest, bytes) => { if (String(bytes) === payload && ++n === at) throw new RailgunVaultError('unavailable'); };
        await work(at);
        r.tap.open = () => undefined;
        if (n < at) return at - 1;
      }
    }
    it('a restore', async () => {
      const { r, c, id } = await sent();
      r.mine(TRANSFER_HASH);
      expect(await c.reconcile()).toEqual(OK);
      expect(phase(c)).toEqual({ k: 'result', status: 'confirmed' });
      c.back();
      await idle(c);
      const refusedAt: number[] = [];
      const reads = await eachRead(r, String((await r.vault?.journal.get(id))?.payload), async (at) => {
        r.chain.block += 20n;
        vi.setSystemTime(Date.now() + 2_000); // the note of a restore that failed holds up the next one for a second
        const answer = await c.restore({ kind: 'again', words: WORDS });
        if (answer.ok) expect(phase(c), `read ${String(at)}`).toEqual({ k: 'ready' });
        else {
          refusedAt.push(at);
          expect(answer).toMatchObject({ why: 'error', view: { reason: 'WALLET_UNAVAILABLE', retryable: true } });
          expect(c.getSnapshot()).toMatchObject({ phase: { k: 'needs-recovery', why: 'restore-required' }, recovery: { report: null } });
        }
        await idle(c);
      });
      expect(reads).toBeGreaterThan(1);
      expect(refusedAt).toEqual([1]); // before anything was done
      expect(c.getSnapshot()).toMatchObject({ phase: { k: 'ready' }, recovery: { unreadable: null, report: { journal: 'complete' } } });
    });
    it('but a restore still fails when the runtime gives no answer at its end', async () => {
      let broken = false;
      const { r, c } = await sent({ on: { 'engine.activity': () => { if (broken) throw new Refusal('rpc'); return { firstBlock: 5, lastBlock: 9, scannedFromBlock: 0 }; } } });
      r.mine(TRANSFER_HASH);
      expect(await c.reconcile()).toEqual(OK);
      c.back();
      await idle(c);
      broken = true;
      expect(await c.restore({ kind: 'again', words: WORDS })).toMatchObject({ ok: false });
      expect(phase(c)).toMatchObject({ k: 'needs-recovery', why: 'restore-required' });
    });
    it('giving up a payment', async () => {
      let reads = 0;
      const refusedAt: number[] = [];
      for (let at = 1; reads >= at - 1; at += 1) {
        const { r, c, id } = await sent();
        r.chain.block += 50n;
        expect(await c.reconcile()).toEqual(OK);
        expect(c.openAbandon()).toEqual(OK);
        const consent = c.getSnapshot().abandon?.consent ?? { userAcknowledged: true as const };
        let n = 0;
        r.tap.open = (digest) => { if (digest === id && ++n === at) throw new RailgunVaultError('unavailable'); };
        const answer = await c.confirmAbandon({ intentDigest: id, consent });
        r.tap.open = () => undefined;
        const state = (await r.vault?.journal.get(id))?.state;
        if (answer.ok) expect([state, phase(c)], `read ${String(at)}`).toEqual(['abandoned', { k: 'result', status: 'abandoned' }]);
        else {
          refusedAt.push(at);
          expect([state, phase(c)], `read ${String(at)}`).toEqual(['submitted', { k: 'abandon-review' }]);
          expect(await c.confirmAbandon({ intentDigest: id, consent })).toEqual(OK);
        }
        if (answer.ok && n >= at) expect(c.getSnapshot().error).toMatchObject({ reason: 'WALLET_UNAVAILABLE' });
        reads = Math.min(n, at);
        await tearDown();
        setUp();
      }
      expect(reads).toBeGreaterThan(1);
      expect(refusedAt).toEqual([1]);
    });
  });

  it('closes an attempt that never left the device, also when its record cannot be read', async () => {
    const { r, c } = await funded({ on: { 'engine.proveTransfer': () => NEVER } });
    await review(c, 'private-transfer');
    void go(c);
    await until(() => r.runtime.worker.ops().includes('engine.proveTransfer'));
    c.lock();
    await c.unlock(PASS);
    const id = c.getSnapshot().activity[0]?.intentDigest ?? '';
    const payload = String((await r.vault?.journal.get(id))?.payload);
    r.tap.open = (_digest, bytes) => { if (String(bytes) === payload) throw new Error('damaged'); };
    await c.refreshBalances();
    expect(c.getSnapshot().recovery?.unreadable?.records).toMatchObject([{ intentDigest: id, action: 'cancel' }]);
    expect(await c.repairRecord(id)).toEqual(STALE);
    expect(await c.cancelRecord(id)).toEqual(OK);
    expect(c.getSnapshot()).toMatchObject({ wallet: { blocks: { deposit: null } }, recovery: { unreadable: null } });
  });

  it('records that cannot be read at all keep every operation closed, and the wallet still opens', async () => {
    const { r, c, id } = await sent();
    r.tap.open = () => { throw new Error('no key'); };
    const d = await reload(r, c);
    expect(await d.unlock(PASS)).toEqual(OK);
    expect(phase(d).k).toBe('ready');
    await idle(d);
    expect(d.getSnapshot()).toMatchObject({ activity: [{ intentDigest: id }], wallet: { blocks: { deposit: 'records-unreadable', withdrawal: 'records-unreadable' } }, error: { reason: 'WALLET_UNAVAILABLE' } });
  });

  it('a full store still shows everything and gives a backup file, but nothing can be paid', async () => {
    const { r, c } = await funded();
    const failed = vi.fn(() => 'quota' as const);
    Object.assign(r.vault as object, { failed });
    await c.refreshBalances();
    expect(c.getSnapshot().wallet).toMatchObject({ storage: 'quota', blocks: { deposit: 'storage-read-only' }, canRequest: false });
    expect(await c.makeRequest(NONE)).toEqual(refused('operation-blocked'));
    expect(await c.openRequest({ requestText: await requestText(), invoice: NONE })).toEqual(refused('operation-blocked'));
    expect(await c.exportBackup('a long file passphrase')).toMatchObject({ ok: true });
  });

  it('an old confirmation of the words blocks spends, not deposits; typing them again opens spends', async () => {
    const { r, c } = await ready();
    vi.setSystemTime((NOW + 91 * 86_400) * 1000);
    (r.config as NonNullable<Rig['config']>).approval['expiresAt'] = NOW + 200 * 86_400;
    await c.refreshBalances();
    expect(c.getSnapshot().wallet?.blocks).toEqual({ deposit: null, 'private-transfer': 'backup-not-current', withdrawal: 'backup-not-current' });
    expect(c.recheckBackup()).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'seed-confirm', purpose: 'recheck', attemptsLeft: 5, canShowAgain: false });
    expect(c.getSnapshot().wallet?.address).toBe(PAYER_0ZK);
    expect(c.back()).toEqual(OK);
    c.recheckBackup();
    expect(await c.confirmSeed(WORDS)).toEqual(OK);
    expect(c.getSnapshot().wallet?.blocks.withdrawal).toBeNull();
  });
});
/** A transfer reached the wallet, and then the browser data was lost. */
async function lostRecord(o: RigOptions = {}): Promise<{ readonly r: Rig; readonly c: RailgunController; readonly id: string; readonly restore: () => Promise<unknown> }> {
  const x = await sent({ policy: { allowAcceptedJournalLoss: true }, ...o });
  expect(x.c.back()).toEqual(OK);
  await idle(x.c);
  const made = await x.c.exportBackup(FILE_PASS);
  if (!made.ok) throw new Error('no file');
  expect(await x.c.wipeAll({ understood: true })).toEqual(OK);
  return { ...x, restore: () => x.c.restore({ kind: 'file', words: WORDS, passphrase: PASS, file: { text: made.value.text, passphrase: FILE_PASS } }) };
}
/** A transaction that nobody can match has spent the notes of the transfer. */
function spendElsewhere(r: Rig): void {
  const { nullifiers } = transferProved();
  const other: Hex = `0x${'c3'.repeat(32)}`;
  r.chain.receipts.set(other, { ...spendReceipt(other, r.chain.block, [nullifiers], []), to: TOKEN }); // sent through another contract
  r.chain.txs.set(other, { hash: other, from: DEPOSITOR, to: TOKEN, input: '0x' });
  for (const n of nullifiers) r.chain.spent.add(`0:${n.toLowerCase()}`);
}
async function maybePaid(o: RigOptions = {}): Promise<{ readonly r: Rig; readonly c: RailgunController; readonly id: string }> {
  const x = await lostRecord(o);
  spendElsewhere(x.r);
  expect(await x.restore()).toEqual(OK);
  expect(phase(x.c)).toEqual({ k: 'loss-review' });
  expect(x.c.getSnapshot().recovery?.report?.items).toMatchObject([{ intentDigest: x.id, acknowledgedExit: 'possibly-paid' }]);
  return x;
}
/** Enough blocks after the loss was found. */
async function laterBlocks(r: Rig, c: RailgunController): Promise<void> {
  r.chain.block += 12n;
  await r.advance(15_000);
  await until(() => c.getSnapshot().recovery?.loss?.review.allowed === true, 'the loss review');
}
const LOSS = { words: WORDS, consent: { journalLossAcknowledged: true } } as const;
const OTHER_ID = `0x${'0'.repeat(64)}`;

describe('CHANGE 8: the error of an action', () => {
  it('is the same object in the answer and in the snapshot, so a panel can show it once', async () => {
    const { r, c } = await funded();
    const same = (x: ActionResult<unknown>): void => {
      if (x.ok || x.why !== 'error') throw new Error(JSON.stringify(x));
      expect(c.getSnapshot().error).toBe(x.view);
    };
    r.seller.signer = await SELLER;
    r.invoice = await opened({ expiresAt: NOW });
    same(await c.makeRequest(NONE)); // refused by the flow
    same(await c.openRequest({ requestText: 'nonsense', invoice: NONE })); // refused by the codec
    r.sepolia.rpc = { request: () => Promise.resolve('0x1') };
    same(await c.checkSepolia());
    c.startCompose('deposit');
    r.chain.down.add('getChainId').add('getBlockNumber');
    same(await c.quote(INPUT.deposit)); // refused by the provider
    r.chain.down.clear();
    expect(await c.quote(INPUT.deposit)).toEqual(OK);
    expect(c.getSnapshot().error).toBeNull();
  });
});

describe('CHANGE 7: the wallet disclosure of the app', () => {
  it('is asked before the wallet connects and before it gets a transaction, and a no keeps the request away', async () => {
    const { r, c } = await ready();
    r.provider.account = SUBMITTER;
    const shown: string[] = [];
    const seen: number[] = [];
    let open = false;
    r.tap.disclose = (q) => {
      shown.push(q.method);
      seen.push(r.provider.methods.filter((m) => m === q.method).length);
      return open ? Promise.resolve() : Promise.reject(new Error('closed by the user'));
    };
    await c.findWallets();
    expect(await c.connectPayer('fake-wallet')).toEqual(refused('wallet-refused'));
    expect([shown, r.provider.methods.includes('eth_requestAccounts')]).toEqual([['eth_requestAccounts'], false]);
    open = true;
    await connect(c);
    await review(c, 'private-transfer');
    open = false;
    expect(await go(c)).toEqual(OK);
    await at(c, 'not-sent');
    expect(r.provider.asked).toHaveLength(0);
    open = true;
    expect(await c.retrySend({ understood: true })).toEqual(OK);
    await at(c, 'submitted');
    expect(r.provider.asked).toHaveLength(1);
    expect(shown).toEqual(['eth_requestAccounts', 'eth_requestAccounts', 'eth_sendTransaction', 'eth_sendTransaction']);
    expect(seen).toEqual([0, 0, 0, 0]);
  });
});

describe('a payment that may already be made, after the record was lost', () => {
  it('is given up on its own before the loss is accepted, and only then the restore ends', async () => {
    const { r, c, id } = await maybePaid();
    expect(c.openPossiblyPaid(OTHER_ID)).toEqual(STALE);
    expect(c.openPossiblyPaid(id)).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'possibly-paid-review', intentDigest: id });
    expect(c.back()).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'loss-review' });
    c.openPossiblyPaid(id);
    const view = c.getSnapshot().recovery?.possiblyPaid;
    expect(view).toMatchObject({ allowed: true, needsLossAcceptance: true, consent: { possiblyPaidAcknowledged: [id] } });
    const consent = { possiblyPaidAcknowledged: [id] };
    expect(await c.confirmPossiblyPaid({ words: null, consent: { possiblyPaidAcknowledged: [OTHER_ID] } })).toEqual(STALE);
    expect(await c.confirmPossiblyPaid({ words: WORDS, consent })).toEqual(STALE);
    expect(await c.confirmPossiblyPaid({ words: null, consent })).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'loss-review' });
    expect(c.getSnapshot().wallet?.blocks.deposit).toBe('journal-lost');
    await laterBlocks(r, c);
    expect(await c.acceptLoss(LOSS)).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'ready' });
    expect(c.getSnapshot().recovery?.report?.items).toMatchObject([{ intentDigest: id, outcome: 'abandoned-watched', watched: true, acknowledgedExit: null }]);
  });

  it('keeps every operation closed when only the loss is accepted: the acceptance does not count yet', async () => {
    const { r, c, id } = await maybePaid();
    await laterBlocks(r, c);
    expect(await c.acceptLoss(LOSS)).toEqual(OK); // the restore ended, and the phase says how
    expect(phase(c)).toEqual({ k: 'loss-review' });
    expect(c.getSnapshot().wallet?.blocks).toEqual({ deposit: 'journal-lost', 'private-transfer': 'journal-lost', withdrawal: 'journal-lost' });
    expect(c.openPossiblyPaid(id)).toEqual(OK);
    expect(await c.confirmPossiblyPaid({ words: null, consent: { possiblyPaidAcknowledged: [id] } })).toEqual(OK);
    expect(await c.acceptLoss(LOSS)).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'ready' });
    // The file brought the old record of the payment along. It is still open there, and ends there.
    expect(c.getSnapshot().wallet?.blocks.deposit).toBe('payment-open');
    expect(c.openPayment(id)).toEqual(OK);
    expect(await c.reconcile()).toEqual(OK);
    expect(phase(c)).toMatchObject({ k: 'result' });
    expect(c.back()).toEqual(OK);
    await idle(c);
    expect(c.getSnapshot().wallet?.blocks.deposit).toBeNull();
  });

  /** The loss is accepted first. Then a transaction shows up that may be the payment. */
  async function turnsUpLater(x: Awaited<ReturnType<typeof lostRecord>>): Promise<void> {
    const { r, c, id, restore } = x;
    expect(await restore()).toEqual(OK);
    await laterBlocks(r, c);
    expect(await c.acceptLoss(LOSS)).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'ready' });
    expect(c.getSnapshot().recovery?.report?.items).toMatchObject([{ intentDigest: id, outcome: 'abandoned-watched' }]);
    spendElsewhere(r);
    r.chain.block += 12n;
    expect(await c.restore({ kind: 'again', words: WORDS })).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'needs-recovery', why: 'unresolved' }); // not the loss review: that loss is accepted
    expect(c.getSnapshot()).toMatchObject({ recovery: { loss: null }, wallet: { blocks: { deposit: 'restore-unfinished' } } });
    expect(c.openPossiblyPaid(id)).toEqual(OK);
  }

  it('that turns up after the loss was accepted is stopped in the activity list while its record is there', async () => {
    const x = await lostRecord();
    await turnsUpLater(x);
    const { c, id } = x;
    expect(c.getSnapshot().recovery?.possiblyPaid).toMatchObject({ allowed: false, consent: null });
    expect(await c.confirmPossiblyPaid({ words: WORDS, consent: { possiblyPaidAcknowledged: [id] } })).toEqual(STALE);
    expect(c.back()).toEqual(OK);
    expect(c.continueViewOnly()).toEqual(OK);
    expect(c.openPayment(id)).toEqual(OK);
    expect(await c.reconcile()).toEqual(OK);
    expect(c.back()).toEqual(OK);
    expect(c.getSnapshot().wallet?.blocks.deposit).toBe('restore-unfinished');
    expect(await c.restore({ kind: 'again', words: WORDS })).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'ready' });
    await idle(c);
    expect(c.getSnapshot().wallet?.blocks.deposit).toBeNull();
  });

  it('that turns up after the loss was accepted, without a record here, is given up with the words', async () => {
    const x = await lostRecord();
    const { r, c, id } = x;
    r.tap.noJournal = true;
    await turnsUpLater(x);
    const consent = { possiblyPaidAcknowledged: [id] };
    expect(c.getSnapshot().recovery?.possiblyPaid).toMatchObject({ allowed: true, needsLossAcceptance: false, consent });
    expect(await c.confirmPossiblyPaid({ words: null, consent })).toEqual(refused('words-malformed'));
    expect(await c.confirmPossiblyPaid({ words: OTHER_WORDS, consent })).toEqual(refused('words-wrong'));
    expect(phase(c)).toEqual({ k: 'possibly-paid-review', intentDigest: id });
    expect(await c.confirmPossiblyPaid({ words: WORDS, consent })).toEqual(OK);
    expect(phase(c)).toEqual({ k: 'ready' });
    expect(c.getSnapshot().recovery?.report?.items).toMatchObject([{ intentDigest: id, outcome: 'abandoned-watched' }]);
    await idle(c);
    expect(c.getSnapshot().wallet?.blocks.deposit).toBeNull();
  });

  it('V3-FLOW-3: a second restore from the loss review does not double the wait for blocks', async () => {
    const { r, c } = await maybePaid();
    const wait = async (): Promise<number> => { await r.advance(15_000); await new Promise((done) => { setTimeout(done, 20); }); return r.waiting(15_000); };
    const one = await wait();
    for (let i = 0; i < 3; i += 1) {
      expect(await c.restore({ kind: 'again', words: WORDS })).toEqual(OK);
      expect(phase(c)).toEqual({ k: 'loss-review' });
    }
    expect(r.waiting(15_000)).toBe(one);
    await laterBlocks(r, c);
    expect(await wait()).toBe(one);
  });

  it('cannot be given up without the owner switch', async () => {
    const { c, id } = await maybePaid({ policy: { allowAcceptedJournalLoss: false } });
    expect(c.openPossiblyPaid(id)).toEqual(NOT_ALLOWED);
    expect(phase(c)).toEqual({ k: 'loss-review' });
  });
});
describe('T13: the public test network', () => {
  it('is only read, in any phase, and its answer changes nothing else', async () => {
    const { r, c } = await ready();
    expect(await c.checkSepolia()).toEqual(refused('no-sepolia-rpc'));
    r.sepolia.rpc = { request: () => Promise.resolve('0x1') };
    expect(await c.checkSepolia()).toMatchObject({ ok: false, why: 'error' });
    expect(c.getSnapshot().sepolia).toMatchObject({ status: 'failed', block: null });
    expect(c.getSnapshot().sepolia.error).toEqual(c.getSnapshot().error);
    fake.sepolia = true;
    const going = c.checkSepolia();
    expect(c.getSnapshot().sepolia.status).toBe('checking');
    expect(await going).toEqual(OK);
    expect(c.getSnapshot().sepolia).toMatchObject({ status: 'matches', block: '77', shieldFeeBps: 25, unshieldFeeBps: 25, error: null });
    expect(phase(c).k).toBe('ready');
    c.lock();
    expect(c.getSnapshot().sepolia.status).toBe('idle');
    expect(await c.checkSepolia()).toEqual(OK);
    expect(phase(c).k).toBe('locked');
  });

  /** A public RPC that never answers. It keeps the signals that it was given. */
  function deaf(r: Rig): AbortSignal[] {
    const signals: AbortSignal[] = [];
    r.sepolia.rpc = { request: (_m, _p, signal) => { if (signal !== undefined) signals.push(signal); return new Promise(() => undefined); } };
    return signals;
  }

  it('V3-FLOW-9: a public RPC that does not answer holds up neither the wallet, nor a lock, nor the next unlock', async () => {
    const { r, c } = await funded();
    const signals = deaf(r);
    const going = c.checkSepolia();
    await until(() => signals.length > 0);
    expect(c.getSnapshot()).toMatchObject({ busy: null, sepolia: { status: 'checking' } });
    expect(await c.checkSepolia()).toEqual({ ok: false, why: 'busy' });
    await review(c, 'private-transfer');
    expect(await go(c)).toEqual(OK);
    await at(c, 'submitted');
    c.lock();
    expect(await going).toEqual({ ok: false, why: 'locked' });
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(c.getSnapshot().sepolia.status).toBe('idle');
    expect(await c.unlock(PASS)).toEqual(OK);
    expect(phase(c).k).toBe('ready');
  });

  it('V3-FLOW-9: the same while the wallet is locked, and dispose does not wait for it', async () => {
    const { r, c } = await ready();
    c.lock();
    const signals = deaf(r);
    const going = c.checkSepolia();
    await until(() => signals.length > 0);
    expect(await c.unlock(PASS)).toEqual(OK);
    await idle(c);
    expect(c.getSnapshot()).toMatchObject({ phase: { k: 'ready' }, sepolia: { status: 'checking' } });
    await c.dispose();
    expect(await going).toEqual({ ok: false, why: 'disposed' });
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('V3-FLOW-9: a check that fails late does not hide the error of the payment, and does not start next to an action', async () => {
    const { r, c } = await ready();
    let fail: (e: Error) => void = () => undefined;
    r.sepolia.rpc = { request: () => new Promise((_done, no) => { fail = no; }) };
    const going = c.checkSepolia();
    expect(c.startCompose('deposit')).toEqual(OK);
    r.chain.down.add('getChainId').add('getBlockNumber');
    const quoted = c.quote(INPUT.deposit);
    expect(await c.checkSepolia()).toEqual({ ok: false, why: 'busy' });
    expect(await quoted).toMatchObject({ ok: false, why: 'error' });
    const { error } = c.getSnapshot();
    expect(error).not.toBeNull();
    fail(new Error('gone'));
    expect(await going).toMatchObject({ ok: false, why: 'error' });
    expect(c.getSnapshot().error).toBe(error);
    expect(c.getSnapshot().sepolia).toMatchObject({ status: 'failed' });
  });
});

describe('V4-FIXAPP-1: what a wallet that can only be viewed says about its earlier payments', () => {
  const FOUND_ONLY = /can only be found on the chain/;
  const KNOWN = /payments that are still known are in this report or in the list "Payments" of the open wallet\. Later ones may be missing/;
  /** The words and the newest file, with the policy of this version. */
  async function fromFile(x: { readonly r: Rig; readonly c: RailgunController }): Promise<void> {
    const made = await x.c.exportBackup(FILE_PASS);
    if (!made.ok) throw new Error('no file');
    expect(await x.c.wipeAll({ understood: true })).toEqual(OK);
    expect(await x.c.restore({ kind: 'file', words: WORDS, passphrase: PASS, file: { text: made.value.text, passphrase: FILE_PASS } })).toEqual(OK);
    expect(phase(x.c)).toEqual({ k: 'loss-review' });
  }
  const warning = (c: RailgunController): string => c.getSnapshot().recovery?.report?.journalWarning ?? '';

  it('a file whose payments are all settled brought them back, so the report does not send the reader to the chain', async () => {
    const x = await sent();
    x.r.mine(TRANSFER_HASH);
    expect(await x.c.reconcile()).toEqual(OK);
    expect(x.c.back()).toEqual(OK);
    await idle(x.c);
    await fromFile(x);
    expect(x.c.getSnapshot()).toMatchObject({ activity: [{ intentDigest: x.id }], recovery: { viewOnly: true, report: { items: [] } } });
    expect(warning(x.c)).toMatch(KNOWN);
    expect(warning(x.c)).not.toMatch(FOUND_ONLY);
    expect(x.c.continueViewOnly()).toEqual(OK);
    await idle(x.c);
    expect(x.c.getSnapshot().activity).toMatchObject([{ intentDigest: x.id }]);
    expect(warning(x.c)).toMatch(KNOWN);
  });

  it('says the same for a file with a payment that is still open', async () => {
    const x = await sent();
    expect(x.c.back()).toEqual(OK);
    await idle(x.c);
    await fromFile(x);
    expect(x.c.getSnapshot().activity).toMatchObject([{ intentDigest: x.id }]);
    expect(warning(x.c)).toMatch(KNOWN);
  });

  it('a restore from the words alone knows no payment, so the report still says where they are', async () => {
    const x = await sent();
    x.r.mine(TRANSFER_HASH);
    await x.c.reconcile();
    x.c.back();
    await idle(x.c);
    expect(await x.c.wipeAll({ understood: true })).toEqual(OK);
    expect(await x.c.restore({ kind: 'words', words: WORDS, passphrase: PASS })).toEqual(OK);
    expect(x.c.getSnapshot()).toMatchObject({ activity: [], recovery: { viewOnly: true } });
    expect(warning(x.c)).toMatch(FOUND_ONLY);
    expect(warning(x.c)).not.toMatch(KNOWN);
  });

  it('V4-FIXAPP-3: after each reload such a wallet asks for the words again and then opens for viewing', async () => {
    const x = await sent();
    x.r.mine(TRANSFER_HASH);
    await x.c.reconcile();
    x.c.back();
    await idle(x.c);
    await fromFile(x);
    x.c.continueViewOnly();
    await idle(x.c);
    let { c } = x;
    for (const turn of [1, 2]) {
      c = await reload(x.r, c);
      await c.unlock(PASS);
      expect(c.getSnapshot(), String(turn)).toMatchObject({ phase: { k: 'needs-recovery', why: 'rolled-back' }, recovery: { viewOnly: true }, wallet: { blocks: { deposit: 'journal-lost' } } });
      expect(await c.restore({ kind: 'again', words: WORDS })).toEqual(OK);
      expect(phase(c)).toEqual({ k: 'loss-review' });
      expect(warning(c)).toMatch(KNOWN);
      expect(c.continueViewOnly()).toEqual(OK);
      await idle(c);
      expect(c.getSnapshot()).toMatchObject({ phase: { k: 'ready' }, activity: [{ intentDigest: x.id }], wallet: { blocks: { deposit: 'journal-lost', 'private-transfer': 'journal-lost', withdrawal: 'journal-lost' } } });
    }
  });
});
