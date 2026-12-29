import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ghostPaySweepRelayerAbi, type Address, type Hex } from '@ghostpay/chain-adapters';
import { createPublicClient, encodeFunctionData, getAddress, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { stubJournalWindow } from '../test/locks';
import { createSweepOrigin, type SweepOrigin, type SweepTab } from '../test/sweepTabs';
import { KEYS, FEE_RECIPIENT, AnvilWallet, erc20AnvilRequired, erc20SweepRelayerAvailable, startLocalChain, type LocalChain } from './erc20Anvil.testutil';
import { approveAndPay, finalize, newSeller, payerSetup, realNow, scanSeller, signedInvoice } from './erc20Flow.testutil';
import { UserFacingError } from './errors';
import type { FetchFn } from './relayerClient';
import type { ScanMatch } from './scanClient';
import { clearSession } from './session';
import {
  directSweep, getSweepQuote, isUnresolvedAttempt, reconcileRelayedOrder, reconcileSweepLock, relayedSweep, RELAYED_EXPIRY_MARGIN_SECONDS,
  type DirectSweepResult, type RelayedOrderRef, type SweepLock, type SweepTarget,
} from './sweep';

// Client-signed relayed sweeps against the REAL GhostPaySweepRelayer on a disposable local anvil. The app's relayedSweep
// signs the EIP-712 order and the ERC-2612 permit with the stealth key exactly as the Sweep view does; the only fake is the
// relayer service itself, played by an injected fetchFn that sends the contract call from a separate EOA (no relayer code).
// The journal lock is the real sweep store (src/test/sweepTabs.ts) wired as views/Sweep.tsx wires it. Reconciliation reads
// the chain: nonceUsed at latest, and the nonce at the finalized block for expiry. Not a deployed relayer, not an audit.
it('needs anvil and the compiled contracts including GhostPaySweepRelayer when REQUIRE_ANVIL=1', () => {
  if (erc20AnvilRequired) expect(erc20SweepRelayerAvailable, 'REQUIRE_ANVIL=1 needs anvil and packages/contracts/out incl. GhostPaySweepRelayer (run forge build)').toBe(true);
});

const NET = 99_750_000n;
/** 1 percent of the amount: well inside the published sponsor cap, so the app's own fee check accepts it. */
const feeFor = (amount: bigint): bigint => amount / 100n;
const RELAYER_URL = 'https://relayer.local.test';
const RELAYER_EOA = privateKeyToAccount(KEYS.relayer).address;
const PENDING = { translation: { key: 'error.sweepState.pending' } };
const DRY_RUN_REFUSED = { translation: { key: 'error.sweep.blockedADryRunOfThisTransferFailsItWould' } };
/** anvil resolves `finalized` as best - 64, so a block is finalized once 64 blocks follow it (probed on anvil 1.8.5). */
const FINAL_DEPTH = 64;
/** The documented expiry margin, written out so a change of the app constant is a visible, deliberate edit of this test. */
const MARGIN = 600;

let counter = 0;
const destination = (): Address => getAddress(privateKeyToAccount(`0x${(0xe100 + (counter += 1)).toString(16).padStart(64, '0')}`).address);

interface SweepBody {
  readonly chainId: number;
  readonly sweep: { token: Address; owner: Address; destination: Address; feeTo: Address; amount: string; fee: string; deadline: string; nonce: string };
  readonly sweepSig: Hex;
  readonly permit: { value: string; deadline: string; v: number; r: Hex; s: Hex };
  readonly quoteToken: string;
}

/**
 * The relayer service, played in the test: answers /v1/quote with a fee inside the cap, and /v1/sweep either by really
 * sending `sweepWithPermit` from a separate funded EOA and returning its hash, or (offline) by failing the request after
 * recording the signed order, like a relayer that never received or never forwarded it.
 */
function fakeRelayer(local: LocalChain, mode: 'execute' | 'offline'): { readonly fetchFn: FetchFn; readonly bodies: SweepBody[] } {
  const bodies: SweepBody[] = [];
  const json = (value: unknown): Response => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchFn: FetchFn = async (url, init) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    const path = new URL(url).pathname;
    if (path === '/v1/quote') {
      const amount = BigInt(body['amount'] as string);
      return json({ fee: feeFor(amount).toString(), feeTo: local.manifest.feeRecipient, expiresAt: realNow() + 600, quoteToken: 'local-quote-token' });
    }
    if (path !== '/v1/sweep') return new Response('{}', { status: 404 });
    const sweep = body as unknown as SweepBody;
    bodies.push(sweep);
    if (mode === 'offline') throw new TypeError('network down');
    const hash = await local.send(KEYS.relayer, { to: local.manifest.sweepRelayer, data: callData(sweep) });
    return json({ txHash: hash });
  };
  return { fetchFn, bodies };
}

const callData = (b: SweepBody): Hex => encodeFunctionData({
  abi: ghostPaySweepRelayerAbi,
  functionName: 'sweepWithPermit',
  args: [
    { token: b.sweep.token, owner: b.sweep.owner, destination: b.sweep.destination, feeTo: b.sweep.feeTo, amount: BigInt(b.sweep.amount), fee: BigInt(b.sweep.fee), deadline: BigInt(b.sweep.deadline), nonce: BigInt(b.sweep.nonce) },
    b.sweepSig,
    { value: BigInt(b.permit.value), deadline: BigInt(b.permit.deadline), v: b.permit.v, r: b.permit.r, s: b.permit.s },
  ],
});

/** One disposable anvil with the real relayer, a fresh browser origin per case, and the helpers both scenarios share. */
function useRelayerHarness() {
  let local: LocalChain | undefined;
  let origin: SweepOrigin | undefined;
  const chain = (): LocalChain => { if (local === undefined) throw new Error('chain not started'); return local; };
  const journal = (): SweepOrigin => { if (origin === undefined) throw new Error('origin not created'); return origin; };
  beforeAll(async () => { local = await startLocalChain({ token: 'permit', sweepRelayer: true }); }, 120_000);
  afterAll(() => { local?.stop(); });
  beforeEach(() => {
    origin = createSweepOrigin();
    stubJournalWindow(vi.stubGlobal);
    vi.stubGlobal('indexedDB', origin.indexedDB);
    newSeller();
  });
  afterEach(async () => { await chain().automine(true); clearSession(); vi.unstubAllGlobals(); });

  const height = async (): Promise<number> => Number(BigInt(await chain().raw('eth_blockNumber') as string));
  const mineTo = async (target: number): Promise<void> => {
    const now = await height();
    if (now < target) await chain().mine(target - now);
  };
  const finalizedBlock = async (): Promise<{ readonly number: number; readonly timestamp: number }> => {
    const block = await chain().raw('eth_getBlockByNumber', ['finalized', false]) as { number: string; timestamp: string };
    return { number: Number(BigInt(block.number)), timestamp: Number(BigInt(block.timestamp)) };
  };
  /**
   * Mines one block stamped exactly `at`, then FINAL_DEPTH more that carry the very same stamp (anvil_mine with a zero
   * interval, so no wall-clock second can tick into a filler block): that block is then the finalized one, with exactly the
   * time `at`, and so are its fillers. Asserts both, so a different anvil `finalized` rule fails here and not as a silent pass.
   */
  async function finalizeBlockStampedAt(at: number): Promise<void> {
    await chain().raw('evm_setNextBlockTimestamp', [at]);
    await chain().mine(1);
    const stamped = await height();
    await chain().raw('anvil_mine', [`0x${FINAL_DEPTH.toString(16)}`, '0x0']);
    expect(await finalizedBlock()).toEqual({ number: stamped, timestamp: at });
  }
  async function waitForReceipt(hash: string): Promise<{ status: string }> {
    for (let i = 0; i < 200; i += 1) {
      const receipt = await chain().raw('eth_getTransactionReceipt', [hash]) as { status: string } | null;
      if (receipt !== null) return receipt;
      await new Promise((done) => { setTimeout(done, 25); });
    }
    throw new Error(`no receipt for ${hash}`);
  }

  /** A permit token paid to a stealth address through the router: the stealth holds `NET` tokens and no native coin. */
  async function paidStealth(): Promise<{ readonly match: ScanMatch; readonly target: SweepTarget & { token: Address } }> {
    const c = chain();
    const setup = await payerSetup(c, await signedInvoice(c), new AnvilWallet(c, KEYS.payer));
    const { built, result } = await approveAndPay(setup);
    expect(result.receipt?.status).toBe('success');
    await finalize(c);
    const [match] = await scanSeller(c);
    expect(match).toMatchObject({ receipt: 'verified', viaRouter: true, stealthAddress: built.preview.stealth });
    const target = { chainId: c.chainId, token: c.usdc, owner: match!.stealthAddress, announcement: match!.announcement };
    expect(await c.balanceOf(c.usdc, target.owner)).toBe(NET);
    expect(await c.ethBalance(target.owner)).toBe(0n);
    await c.setBalance(RELAYER_EOA, 10n ** 18n);
    return { match: match!, target };
  }

  /** views/Sweep.tsx relayed flow: quote, then lock before handoff, then the relayer's hash recorded as `submitted`. */
  async function relayThroughStore(tab: SweepTab, target: SweepTarget & { token: Address }, to: Address, fetchFn: FetchFn): Promise<{ readonly hash: string | undefined; readonly begun: SweepLock; readonly order: RelayedOrderRef; readonly failure: unknown }> {
    const c = chain();
    const quote = await getSweepQuote(RELAYER_URL, target, to, NET, realNow(), c.manifest.feeRecipient, fetchFn);
    expect(quote.quote.fee).toBe(feeFor(NET));
    expect(quote.net).toBe(NET - feeFor(NET));
    const handoff: { lock?: SweepLock; order?: RelayedOrderRef } = {};
    let hash: string | undefined;
    let failure: unknown;
    try {
      hash = await relayedSweep({
        target, manifest: c.manifest, destination: to, amount: NET, quote: quote.quote, relayerUrl: RELAYER_URL, rpc: c.rpc, nowSeconds: realNow, fetchFn,
        onBeforeHandoff: async (order) => { handoff.order = order; handoff.lock = await tab.store.begin({ chainId: c.chainId, owner: target.owner, order, status: 'unknown-after-handoff' }); },
        onHandoffAbandoned: () => (handoff.lock === undefined ? Promise.resolve() : tab.store.abandon(handoff.lock)),
      });
    } catch (error) {
      failure = error;
    }
    expect(handoff.lock, 'the order lock must be durable before the order is posted').toBeDefined();
    if (hash !== undefined) expect(await tab.store.resolve(handoff.lock!, { ...handoff.lock!, expectedHash: hash.toLowerCase() as Hex, status: 'submitted' })).toBe('recorded');
    return { hash, begun: handoff.lock!, order: handoff.order!, failure };
  }

  /** The signed order replayed through the contract by anyone: the revert name from a dry run, then really mined (it reverts). */
  async function replayRevert(body: SweepBody, errorName: string): Promise<void> {
    const c = chain();
    const publicClient = createPublicClient({ transport: http(c.url) });
    const args = {
      address: c.manifest.sweepRelayer, abi: ghostPaySweepRelayerAbi, functionName: 'sweepWithPermit', account: RELAYER_EOA,
      args: [
        { token: body.sweep.token, owner: body.sweep.owner, destination: body.sweep.destination, feeTo: body.sweep.feeTo, amount: BigInt(body.sweep.amount), fee: BigInt(body.sweep.fee), deadline: BigInt(body.sweep.deadline), nonce: BigInt(body.sweep.nonce) },
        body.sweepSig,
        { value: BigInt(body.permit.value), deadline: BigInt(body.permit.deadline), v: body.permit.v, r: body.permit.r, s: body.permit.s },
      ],
    } as const;
    await expect(publicClient.simulateContract(args)).rejects.toThrow(new RegExp(`Error: ${errorName}\\(\\)`));
    // And on chain: with a gas limit given nothing is estimated, so the transaction is mined and fails there.
    const hash = await c.send(KEYS.relayer, { to: c.manifest.sweepRelayer, data: callData(body), gas: 600_000n });
    expect((await waitForReceipt(hash)).status).toBe('0x0');
  }

  return { chain, origin: journal, height, mineTo, finalizedBlock, finalizeBlockStampedAt, waitForReceipt, paidStealth, relayThroughStore, replayRevert };
}

describe.skipIf(!erc20SweepRelayerAvailable)('relayed sweep executed on the real GhostPaySweepRelayer', () => {
  const h = useRelayerHarness();

  it('the order and permit signed by the app are accepted on chain: net to the destination, fee to the fee recipient, stealth drained, nonce used, reconciled included, replay reverts', async () => {
    const local = h.chain();
    const { target } = await h.paidStealth();
    const dest = destination();
    const feeBefore = await local.balanceOf(local.usdc, FEE_RECIPIENT);
    const relayerEthBefore = await local.ethBalance(RELAYER_EOA);
    const relayer = fakeRelayer(local, 'execute');
    const tab = h.origin().openTab();

    const { hash, begun, order, failure } = await h.relayThroughStore(tab, target, dest, relayer.fetchFn);
    expect(failure).toBeUndefined();
    expect(order).toMatchObject({ relayer: local.manifest.sweepRelayer });
    expect(begun).toMatchObject({ status: 'unknown-after-handoff', order, owner: target.owner });
    expect(relayer.bodies).toHaveLength(1);
    expect(relayer.bodies[0]).toMatchObject({ chainId: local.chainId, sweep: { token: local.usdc, owner: target.owner, destination: dest, feeTo: FEE_RECIPIENT, amount: NET.toString(), fee: feeFor(NET).toString() } });
    expect((await h.waitForReceipt(hash!)).status).toBe('0x1');

    // Chain truth: the stealth address never had a native coin, yet its tokens moved by its own signatures.
    expect(await local.balanceOf(local.usdc, dest)).toBe(NET - feeFor(NET));
    expect(await local.balanceOf(local.usdc, FEE_RECIPIENT)).toBe(feeBefore + feeFor(NET));
    expect(await local.balanceOf(local.usdc, target.owner)).toBe(0n);
    expect(await local.balanceOf(local.usdc, local.manifest.sweepRelayer)).toBe(0n);
    expect(await local.ethBalance(target.owner)).toBe(0n);
    expect(await local.nonce(target.owner)).toBe(0);
    expect(await local.ethBalance(RELAYER_EOA)).toBeLessThan(relayerEthBefore);
    // The permit was consumed by the sweep contract: its nonce moved and no allowance is left behind.
    expect(await local.raw('eth_call', [{ to: local.usdc, data: `0x7ecebe00${target.owner.slice(2).toLowerCase().padStart(64, '0')}` }, 'latest'])).toBe(`0x${'0'.repeat(63)}1`);
    expect(await local.raw('eth_call', [{ to: local.usdc, data: `0xdd62ed3e${target.owner.slice(2).toLowerCase().padStart(64, '0')}${local.manifest.sweepRelayer.slice(2).toLowerCase().padStart(64, '0')}` }, 'latest'])).toBe(`0x${'0'.repeat(64)}`);
    const used = await local.raw('eth_call', [{ to: local.manifest.sweepRelayer, data: encodeFunctionData({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', args: [target.owner, order.nonce] }) }, 'latest']);
    expect(used).toBe(`0x${'0'.repeat(63)}1`);

    // Reconciliation from the real eth_call: the order is included, with no relayer trust involved.
    const lock = tab.store.get(local.chainId, target.owner)!;
    expect(lock).toMatchObject({ status: 'submitted', expectedHash: hash });
    expect(await reconcileRelayedOrder(local.rpc, lock)).toMatchObject({ status: 'included', order });
    const checked = await reconcileSweepLock(local.rpc, lock);
    expect(checked.status).toBe('included');
    expect(await tab.store.resolve(lock, checked)).toBe('recorded');
    expect(isUnresolvedAttempt(tab.store.get(local.chainId, target.owner)!)).toBe(false);

    // Replaying the same signed order is refused by the contract, and nothing moves again.
    await h.replayRevert(relayer.bodies[0]!, 'NonceAlreadyUsed');
    expect(await local.balanceOf(local.usdc, dest)).toBe(NET - feeFor(NET));
    expect(await local.balanceOf(local.usdc, FEE_RECIPIENT)).toBe(feeBefore + feeFor(NET));
    expect(await local.balanceOf(local.usdc, target.owner)).toBe(0n);
  });
});

// The chain clock is moved past the order's deadline here, and an anvil time offset persists: this scenario has its own
// chain, so no other case is signed against a clock that is ahead of the wall clock.
describe.skipIf(!erc20SweepRelayerAvailable)('relayed sweep that is signed but never executed expires on the real GhostPaySweepRelayer', () => {
  const h = useRelayerHarness();

  it('an unexecuted order is left unchanged while the finalized block is within deadline + margin (inside it and exactly at it), expires once it is past, reverts Expired when run late, and a direct sweep then succeeds once', async () => {
    const local = h.chain();
    const { target } = await h.paidStealth();
    const dest = destination();
    const feeBefore = await local.balanceOf(local.usdc, FEE_RECIPIENT);
    const relayer = fakeRelayer(local, 'offline');
    const tab = h.origin().openTab();

    // The relayer never receives the order: a network failure, not a refusal, so the lock stays unresolved.
    const { begun, order, failure } = await h.relayThroughStore(tab, target, dest, relayer.fetchFn);
    expect(failure).toBeInstanceOf(UserFacingError);
    expect(failure).toMatchObject({ translation: { key: 'error.relayerClient.couldNotReachTheRelayer' } });
    expect(relayer.bodies).toHaveLength(1);
    expect(begun).toMatchObject({ status: 'unknown-after-handoff', order, owner: target.owner });
    const lock = tab.store.get(local.chainId, target.owner)!;
    expect(isUnresolvedAttempt(lock)).toBe(true);
    await expect(tab.store.begin({ ...begun, order: { ...order, nonce: order.nonce + 1n } })).rejects.toMatchObject(PENDING);
    expect(BigInt(relayer.bodies[0]!.sweep.nonce)).toBe(order.nonce);
    expect(BigInt(relayer.bodies[0]!.sweep.deadline)).toBe(BigInt(order.deadline));

    // Nothing is on chain: the order is unused, the funds are where they were, and it is still before the deadline.
    expect(await local.balanceOf(local.usdc, target.owner)).toBe(NET);
    expect(await reconcileRelayedOrder(local.rpc, lock)).toEqual(lock);
    expect(await reconcileSweepLock(local.rpc, lock)).toEqual(lock);

    // The margin is what keeps a lock open past the deadline, so the finalized block is walked through it: each step makes
    // a block stamped exactly so the finalized block, not a wall clock, decides. The order is never expired by a finalized
    // block that is later than the deadline but not later than deadline + margin (a clock-skew and slow-node allowance).
    expect(RELAYED_EXPIRY_MARGIN_SECONDS, 'the documented expiry margin changed: update MARGIN and the docs together').toBe(MARGIN);
    await h.finalizeBlockStampedAt(order.deadline + MARGIN / 2);
    expect((await h.finalizedBlock()).timestamp).toBeGreaterThan(order.deadline);
    expect((await h.finalizedBlock()).timestamp).toBeLessThan(order.deadline + MARGIN);
    expect(await reconcileRelayedOrder(local.rpc, lock)).toEqual(lock);
    expect(await reconcileSweepLock(local.rpc, lock)).toEqual(lock);
    // Exactly deadline + margin is still inside it: the order expires strictly after the margin, not at it.
    await h.finalizeBlockStampedAt(order.deadline + MARGIN);
    expect(await reconcileRelayedOrder(local.rpc, lock)).toEqual(lock);
    expect(await reconcileSweepLock(local.rpc, lock)).toEqual(lock);
    expect(await local.balanceOf(local.usdc, target.owner)).toBe(NET);

    // Chain time jumps past deadline + margin. The finalized block is 64 blocks behind, so until 64 blocks follow the
    // block that carries the new time the finalized block is still the one at exactly deadline + margin and the order
    // must stay unresolved.
    const expiresAfter = order.deadline + MARGIN;
    await local.raw('evm_setNextBlockTimestamp', [expiresAfter + 30]);
    await local.mine(1);
    const jumped = await h.height();
    expect(await local.timestamp()).toBe(expiresAfter + 30);
    expect(await reconcileRelayedOrder(local.rpc, lock)).toEqual(lock);
    await h.mineTo(jumped + FINAL_DEPTH - 1);
    expect(await h.finalizedBlock()).toEqual({ number: jumped - 1, timestamp: expiresAfter });
    expect(await reconcileRelayedOrder(local.rpc, lock)).toEqual(lock);
    expect(await reconcileSweepLock(local.rpc, lock)).toEqual(lock);

    // Once a finalized block is past the margin and still shows the nonce unused (EIP-1898 blockHash + requireCanonical).
    await h.mineTo(jumped + FINAL_DEPTH + 1);
    expect((await h.finalizedBlock()).timestamp).toBeGreaterThan(expiresAfter);
    const expired = await reconcileRelayedOrder(local.rpc, lock);
    expect(expired).toMatchObject({ status: 'expired', order });
    expect(await reconcileSweepLock(local.rpc, lock)).toMatchObject({ status: 'expired' });
    expect(await tab.store.resolve(lock, expired)).toBe('recorded');
    expect(isUnresolvedAttempt(tab.store.get(local.chainId, target.owner)!)).toBe(false);

    // Run late by anyone: the contract refuses, and the funds stay where they were.
    await h.replayRevert(relayer.bodies[0]!, 'Expired');
    expect(await local.balanceOf(local.usdc, target.owner)).toBe(NET);
    expect(await local.balanceOf(local.usdc, dest)).toBe(0n);
    expect(await local.balanceOf(local.usdc, FEE_RECIPIENT)).toBe(feeBefore);

    // The expired order released the lock: a direct sweep (the owner pays gas) now moves the funds, exactly once.
    await local.setBalance(target.owner, 10n ** 16n);
    const swept = await directSweepThroughStore(tab, local, target, dest);
    await h.waitForReceipt(swept.hash);
    const settled = await reconcileSweepLock(local.rpc, tab.store.get(local.chainId, target.owner)!);
    expect(settled).toMatchObject({ status: 'included', nonce: 0 });
    expect(await tab.store.resolve(tab.store.get(local.chainId, target.owner)!, settled)).toBe('recorded');
    expect(await local.balanceOf(local.usdc, dest)).toBe(NET);
    expect(await local.balanceOf(local.usdc, target.owner)).toBe(0n);
    expect(await local.balanceOf(local.usdc, FEE_RECIPIENT)).toBe(feeBefore);
    expect(await local.nonce(target.owner)).toBe(1);
    await expect(directSweepThroughStore(tab, local, target, destination())).rejects.toMatchObject(DRY_RUN_REFUSED);
    expect(await local.balanceOf(local.usdc, dest)).toBe(NET);
  });
});

/** views/Sweep.tsx direct flow: the lock is begun before the bytes leave the page and the node's answer is recorded after. */
async function directSweepThroughStore(tab: SweepTab, local: LocalChain, target: SweepTarget, to: Address): Promise<DirectSweepResult> {
  const handoff: { lock?: SweepLock } = {};
  const result = await directSweep({
    target, manifest: local.manifest, destination: to, amount: NET, rpc: local.rpc,
    onBeforeHandoff: async (attempt) => { handoff.lock = await tab.store.begin(attempt); },
    onHandoffAbandoned: () => (handoff.lock === undefined ? Promise.resolve() : tab.store.abandon(handoff.lock)),
  });
  expect(await tab.store.resolve(handoff.lock!, { ...handoff.lock!, status: result.attempt.status })).toBe('recorded');
  return result;
}
