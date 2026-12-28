import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Address, Hex } from '@ghostpay/chain-adapters';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { stubJournalWindow } from '../test/locks';
import { createSweepOrigin, journalRecords, type SweepOrigin, type SweepTab } from '../test/sweepTabs';
import { AnvilWallet, KEYS, erc20AnvilAvailable, erc20AnvilRequired, startLocalChain, type LocalChain } from './erc20Anvil.testutil';
import { approveIfNeeded, finalize, newSeller, payerSetup, prepareAndSend, realNow, scanSeller, signedInvoice } from './erc20Flow.testutil';
import { quoteBuffer } from './pay';
import type { ScanMatch } from './scanClient';
import { clearSession } from './session';
import { directSweep, isUnresolvedAttempt, reconcileSweepLock, type DirectSweepResult, type SweepLock, type SweepTarget } from './sweep';

// Interrupted direct sweeps on a real local chain: the seller's page is lost (or the node forgets, or the chain
// reorganizes) between the signed bytes leaving the page and a receipt. What the app may claim comes from the durable
// sweep journal (the real store over the IndexedDB emulation and Web Lock of src/test/sweepTabs.ts) plus what the
// seller's own RPC says now through reconcileSweepLock, never from elapsed time. Every case ends with chain truth: the
// destination got the amount exactly once, the stealth address is drained and the owner nonce moved by one.
it('needs anvil and the compiled contracts when REQUIRE_ANVIL=1', () => {
  if (erc20AnvilRequired) expect(erc20AnvilAvailable, 'REQUIRE_ANVIL=1 needs anvil and packages/contracts/out (run forge build)').toBe(true);
});

const NET = 99_750_000n;
const BASE_SEPOLIA = 84532;
const ETHEREUM_SEPOLIA = 11155111;
const PENDING = { translation: { key: 'error.sweepState.pending' } };
const DRY_RUN_REFUSED = { translation: { key: 'error.sweep.blockedADryRunOfThisTransferFailsItWould' } };
/**
 * anvil resolves `finalized` as the best block minus two epochs of 32 slots, so a transaction mined in block B is final
 * (the owner nonce at `finalized` includes it) only once block B + 64 exists. Probed on anvil 1.8.5, the CI version.
 */
const FINAL_DEPTH = 64;

/** A sweep destination the seller controls elsewhere; a fresh synthetic address per call. */
let counter = 0;
const destination = (): Address => getAddress(privateKeyToAccount(`0x${(0xd100 + (counter += 1)).toString(16).padStart(64, '0')}`).address);

type Replaceable = SweepLock & { readonly nonce: number };

/**
 * One disposable anvil for a describe block, a fresh browser origin (journal storage and Web Lock) per case, and the
 * helpers every case shares. `chain()` and `origin()` are read inside a case, after the hooks ran.
 */
function useSweepHarness(chainId: number) {
  let local: LocalChain | undefined;
  let origin: SweepOrigin | undefined;
  const chain = (): LocalChain => { if (local === undefined) throw new Error('chain not started'); return local; };
  const journal = (): SweepOrigin => { if (origin === undefined) throw new Error('origin not created'); return origin; };

  beforeAll(async () => { local = await startLocalChain({ chainId }); }, 120_000);
  afterAll(() => { local?.stop(); });
  beforeEach(() => {
    origin = createSweepOrigin();
    stubJournalWindow(vi.stubGlobal);
    // The sweep journal's authority is IndexedDB: every tab of this origin shares one emulated database and Web Lock.
    vi.stubGlobal('indexedDB', origin.indexedDB);
    newSeller();
  });
  afterEach(async () => { await chain().automine(true); clearSession(); vi.unstubAllGlobals(); });

  const height = async (): Promise<number> => Number(BigInt(await chain().raw('eth_blockNumber') as string));
  const mineTo = async (target: number): Promise<void> => {
    const now = await height();
    if (now < target) await chain().mine(target - now);
  };
  const gasPrice = async (): Promise<bigint> => BigInt(await chain().raw('eth_gasPrice') as string);

  /** Pays exactly the invoice net with a quoted gas buffer, so the stealth address can pay for its own sweeps. */
  async function bufferedPayment(): Promise<{ readonly match: ScanMatch; readonly target: SweepTarget & { token: Address }; readonly buffer: bigint }> {
    const c = chain();
    const parsed = await signedInvoice(c);
    const wallet = new AnvilWallet(c, KEYS.payer);
    const setup = await payerSetup(c, parsed, wallet);
    await approveIfNeeded(setup);
    const quote = await quoteBuffer(c.rpc, realNow(), { token: c.usdc, from: wallet.account, amount: NET });
    const { built, result } = await prepareAndSend(setup, quote);
    expect(result.receipt?.status).toBe('success');
    expect(built.preview.method).toBe('payERC20WithBuffer');
    await finalize(c);
    const [match] = await scanSeller(c);
    expect(match).toMatchObject({ receipt: 'verified', viaRouter: true, stealthAddress: built.preview.stealth });
    const target = { chainId: c.chainId, token: c.usdc, owner: match!.stealthAddress, announcement: match!.announcement };
    expect(await c.balanceOf(c.usdc, target.owner)).toBe(NET);
    expect(await c.ethBalance(target.owner)).toBe(quote.bufferWei);
    expect(await c.nonce(target.owner)).toBe(0);
    return { match: match!, target, buffer: quote.bufferWei };
  }

  /**
   * The Sweep view's wiring (views/Sweep.tsx sweepDirectly): the lock is persisted through `begin` before the signed bytes
   * leave the page, and the outcome the node reported is compare-and-swapped in afterwards. `replaces` is a same-nonce
   * re-sign of the recorded lock whose handoff outcome is unknown. A failed handoff leaves the lock as begun.
   */
  async function sweepThroughStore(tab: SweepTab, target: SweepTarget, to: Address, amount: bigint, replaces?: Replaceable): Promise<{ readonly result: DirectSweepResult; readonly begun: SweepLock }> {
    const handoff: { lock?: SweepLock } = {};
    const result = await directSweep({
      target, manifest: chain().manifest, destination: to, amount, rpc: chain().rpc,
      ...(replaces === undefined ? {} : { replaceNonce: replaces.nonce }),
      onBeforeHandoff: async (attempt) => { handoff.lock = await tab.store.begin(attempt, replaces); },
      onHandoffAbandoned: () => (handoff.lock === undefined ? Promise.resolve() : tab.store.abandon(handoff.lock, replaces)),
    });
    expect(handoff.lock, 'the lock must be durable before the bytes are handed to the node').toBeDefined();
    expect(await tab.store.resolve(handoff.lock!, { ...handoff.lock!, status: result.attempt.status })).toBe('recorded');
    return { result, begun: handoff.lock! };
  }

  /** A browser reload: a brand-new tab (new store instance, nothing in memory) on the same origin storage. */
  async function reload(target: Pick<SweepTarget, 'chainId' | 'owner'>): Promise<{ readonly tab: SweepTab; readonly lock: SweepLock | undefined }> {
    const tab = journal().openTab();
    tab.store.get(target.chainId, target.owner); // the first read hydrates the tab and starts its authoritative refresh
    await tab.store.waitForRefresh();
    expect(tab.store.isBroken()).toBe(false);
    // The authoritative copy (the IndexedDB snapshot) agrees with what the new tab shows.
    const record = journalRecords(await journal().readSnapshot()).find((r) => String(r['owner']).toLowerCase() === target.owner.toLowerCase());
    expect(record?.['status']).toBe(tab.store.get(target.chainId, target.owner)?.status);
    return { tab, lock: tab.store.get(target.chainId, target.owner) };
  }

  /** Reconciles like the "check status" button: the lock is replaced only by compare-and-swap, so a stale check never overwrites. */
  async function checkStatus(tab: SweepTab, lock: SweepLock): Promise<SweepLock> {
    const next = await reconcileSweepLock(chain().rpc, lock);
    if (next.status !== lock.status || next.expectedHash !== lock.expectedHash) expect(await tab.store.resolve(lock, next)).toBe('recorded');
    return next;
  }

  /** What the chain says, read directly: the destination got `amount`, the stealth address holds no token, one transaction was mined. */
  async function expectSweptOnce(target: SweepTarget & { token: Address }, to: Address, amount: bigint, others: readonly Address[] = []): Promise<void> {
    const c = chain();
    expect(await c.balanceOf(c.usdc, to)).toBe(amount);
    expect(await c.balanceOf(c.usdc, target.owner)).toBe(0n);
    for (const other of others) expect(await c.balanceOf(c.usdc, other)).toBe(0n);
    expect(await c.nonce(target.owner)).toBe(1);
    expect(await c.nonce(target.owner, 'pending')).toBe(1);
  }

  /** With automine on, anvil seals the block on its own thread after the send returns: wait (bounded) for the receipt. */
  async function waitForReceipt(hash: string): Promise<void> {
    for (let i = 0; i < 200; i += 1) {
      if (await chain().raw('eth_getTransactionReceipt', [hash]) !== null) return;
      await new Promise((done) => { setTimeout(done, 25); });
    }
    throw new Error(`no receipt for ${hash}`);
  }

  /** The fee market moves (an empty block lowers the base fee, or steps off Anvil's floor after deep finality), so the same sweep re-signed now has different bytes and hash. */
  async function moveFeeMarket(): Promise<void> {
    const before = await gasPrice();
    await chain().mine(1);
    if (await gasPrice() === before) {
      // At Anvil's floor, gasPrice already includes the tip. Nudging the base fee alone changes
      // the signed bytes without spending more than the original payment's gas buffer.
      const latest = await chain().raw('eth_getBlockByNumber', ['latest', false]) as { baseFeePerGas: string };
      const next = BigInt(latest.baseFeePerGas) + 1_000n;
      await chain().raw('anvil_setNextBlockBaseFeePerGas', [`0x${next.toString(16)}`]);
      await chain().mine(1);
    }
    expect(await gasPrice(), 'an empty block must change eth_gasPrice, otherwise the re-sign is byte-identical').not.toBe(before);
  }

  return { chain, origin: journal, height, mineTo, waitForReceipt, bufferedPayment, sweepThroughStore, reload, checkStatus, expectSweptOnce, moveFeeMarket };
}

describe.skipIf(!erc20AnvilAvailable)('interrupted ERC-20 direct sweeps on a real local chain (Base Sepolia chain id)', () => {
  const h = useSweepHarness(BASE_SEPOLIA);

  it('pending in the mempool: the lock is durable, a reloaded tab sees it, reconciliation stays unresolved, a second sweep is refused and nothing else is broadcast; once mined it is included', async () => {
    const local = h.chain();
    const { target } = await h.bufferedPayment();
    const dest = destination();
    await local.automine(false);
    const tabA = h.origin().openTab();
    const { result, begun } = await h.sweepThroughStore(tabA, target, dest, NET);
    expect(result.attempt).toMatchObject({ status: 'submitted', nonce: 0, expectedHash: result.hash, destination: dest, amount: NET });
    expect(begun).toMatchObject({ status: 'unknown-after-handoff', nonce: 0, expectedHash: result.hash });
    // On chain nothing moved yet: the node only holds the transaction.
    expect(await local.nonce(target.owner)).toBe(0);
    expect(await local.nonce(target.owner, 'pending')).toBe(1);
    expect(await local.balanceOf(local.usdc, dest)).toBe(0n);
    expect(await local.balanceOf(local.usdc, target.owner)).toBe(NET);

    // Reload: a new tab has no memory, and still finds the lock from the durable journal.
    const { tab: tabB, lock } = await h.reload(target);
    expect(lock).toMatchObject({ status: 'submitted', nonce: 0, expectedHash: result.hash });
    expect(isUnresolvedAttempt(lock!)).toBe(true);
    // The node still holds the transaction, so reconciliation proves nothing and leaves the lock exactly as it was.
    expect(await reconcileSweepLock(local.rpc, lock!)).toEqual(lock);
    expect(tabB.store.get(local.chainId, target.owner)).toEqual(lock);

    // #1126 rejects a pending nonce before the dry run. The mined, drained case below still exercises the dry run.
    await expect(h.sweepThroughStore(tabB, target, destination(), NET)).rejects.toMatchObject(PENDING);
    expect(await local.nonce(target.owner)).toBe(0);
    expect(await local.balanceOf(local.usdc, dest)).toBe(0n);
    // And the store itself refuses a competing admission for the same (chain, owner) while the first lock is unresolved.
    const competing: SweepLock = { chainId: local.chainId, owner: target.owner, nonce: 1, expectedHash: `0x${'ab'.repeat(32)}`, status: 'unknown-after-handoff' };
    await expect(tabB.store.begin(competing)).rejects.toMatchObject(PENDING);
    expect(await local.nonce(target.owner, 'pending')).toBe(1);
    expect(tabB.store.get(local.chainId, target.owner)).toEqual(lock);
    expect(journalRecords(await h.origin().readSnapshot())).toHaveLength(1);

    await local.mine(1);
    const mined = await h.checkStatus(tabB, lock!);
    expect(mined).toMatchObject({ status: 'included', expectedHash: result.hash });
    expect(tabB.store.get(local.chainId, target.owner)).toMatchObject({ status: 'included' });
    await h.expectSweptOnce(target, dest, NET);
    // Settled: the signing lock is released, and the drained address cannot be swept again.
    await expect(h.sweepThroughStore(tabB, target, destination(), NET)).rejects.toMatchObject(DRY_RUN_REFUSED);
    await h.expectSweptOnce(target, dest, NET);
  });

  it('dropped from the mempool: reconcile downgrades submitted to unknown-after-handoff, a same-nonce re-sign replaces it, and exactly one transfer settles', async () => {
    const local = h.chain();
    const { target } = await h.bufferedPayment();
    const dest = destination();
    await local.automine(false);
    const tabA = h.origin().openTab();
    const { result: first } = await h.sweepThroughStore(tabA, target, dest, NET);
    await local.dropTransaction(first.hash);
    expect(await local.raw('eth_getTransactionByHash', [first.hash])).toBeNull();

    const { tab, lock } = await h.reload(target);
    expect(lock).toMatchObject({ status: 'submitted', nonce: 0, expectedHash: first.hash });
    // The RPC forgot the transaction: it may still be on another node, so the lock stays unresolved and keeps its nonce.
    const forgotten = await h.checkStatus(tab, lock!);
    expect(forgotten).toMatchObject({ status: 'unknown-after-handoff', nonce: 0, expectedHash: first.hash });
    expect(isUnresolvedAttempt(forgotten)).toBe(true);
    expect(await local.balanceOf(local.usdc, target.owner)).toBe(NET);
    // A fresh sweep without a same-nonce takeover is still refused.
    await expect(h.sweepThroughStore(tab, target, destination(), NET)).rejects.toMatchObject(PENDING);

    // The replacement bytes are a function of eth_gasPrice: re-signed unchanged they would be identical, with the same hash.
    await h.moveFeeMarket();
    const stored = tab.store.get(local.chainId, target.owner) as Replaceable;
    expect(stored).toMatchObject({ status: 'unknown-after-handoff' });
    const { result: second, begun } = await h.sweepThroughStore(tab, target, dest, NET, stored);
    expect(second.attempt.nonce).toBe(0);
    expect(second.hash).not.toBe(first.hash);
    expect(begun).toMatchObject({ nonce: 0, expectedHash: second.hash, otherHashes: [first.hash] });
    expect(await local.nonce(target.owner, 'pending')).toBe(1);

    await local.mine(1);
    const settled = await h.checkStatus(tab, tab.store.get(local.chainId, target.owner)!);
    expect(settled).toMatchObject({ status: 'included', nonce: 0, expectedHash: second.hash, otherHashes: [first.hash] });
    expect(tab.store.get(local.chainId, target.owner)).toMatchObject({ status: 'included', expectedHash: second.hash, otherHashes: [first.hash] });
    expect(await local.raw('eth_getTransactionReceipt', [first.hash])).toBeNull();
    await h.expectSweptOnce(target, dest, NET);
    // The owner has no tokens left: the second sweep is refused before anything is signed.
    await expect(h.sweepThroughStore(tab, target, destination(), NET)).rejects.toMatchObject(DRY_RUN_REFUSED);
    await h.expectSweptOnce(target, dest, NET);
  });

  it('the first attempt, forgotten by this RPC and re-signed, is the one that gets mined: reconcile settles the lock by the first hash, keeps the replacement as an other hash, and exactly one transfer settles', async () => {
    const local = h.chain();
    const { target } = await h.bufferedPayment();
    const dest = destination();
    await local.automine(false);
    const tabA = h.origin().openTab();
    const { result: first } = await h.sweepThroughStore(tabA, target, dest, NET);
    // What another node (or a miner that kept it) still holds: the signed bytes of the first attempt.
    const firstRaw = await local.raw('eth_getRawTransactionByHash', [first.hash]) as Hex;
    expect(firstRaw).toMatch(/^0x02[0-9a-f]+$/);
    await local.dropTransaction(first.hash);
    const { tab, lock } = await h.reload(target);
    expect(await h.checkStatus(tab, lock!)).toMatchObject({ status: 'unknown-after-handoff', nonce: 0, expectedHash: first.hash });

    // The same-nonce re-sign replaces the lock: its expected hash is now the replacement, the first stays recorded.
    await h.moveFeeMarket();
    const { result: second, begun } = await h.sweepThroughStore(tab, target, dest, NET, tab.store.get(local.chainId, target.owner) as Replaceable);
    expect(second.hash).not.toBe(first.hash);
    expect(begun).toMatchObject({ nonce: 0, expectedHash: second.hash, otherHashes: [first.hash] });

    // This RPC now loses the replacement and the first attempt reaches the chain instead: only one can use nonce 0.
    await local.dropTransaction(second.hash);
    expect(await local.raw('eth_sendRawTransaction', [firstRaw])).toBe(first.hash);
    const stored = tab.store.get(local.chainId, target.owner)!;
    expect(stored).toMatchObject({ status: 'submitted', expectedHash: second.hash, otherHashes: [first.hash] });
    // Held by the node but not mined: nothing is proven, and the lock stays exactly as recorded.
    expect(await reconcileSweepLock(local.rpc, stored)).toEqual(stored);
    expect(await local.nonce(target.owner)).toBe(0);

    await local.mine(1);
    const settled = await h.checkStatus(tab, stored);
    expect(settled).toMatchObject({ status: 'included', nonce: 0, expectedHash: first.hash, otherHashes: [second.hash] });
    expect(isUnresolvedAttempt(settled)).toBe(false);
    expect(tab.store.get(local.chainId, target.owner)).toMatchObject({ status: 'included', expectedHash: first.hash, otherHashes: [second.hash] });
    expect(await local.raw('eth_getTransactionReceipt', [second.hash])).toBeNull();
    expect(await local.raw('eth_getTransactionReceipt', [first.hash])).toMatchObject({ status: '0x1' });
    await h.expectSweptOnce(target, dest, NET);
    await expect(h.sweepThroughStore(tab, target, destination(), NET)).rejects.toMatchObject(DRY_RUN_REFUSED);
    await h.expectSweptOnce(target, dest, NET);
  });

  it('another transaction takes the nonce: not claimed replaced before the nonce is final, replaced once it is, and the funds moved exactly once', async () => {
    const local = h.chain();
    const { target } = await h.bufferedPayment();
    const mine = destination();
    const elsewhere = destination();
    await local.automine(false);
    const tab = h.origin().openTab();
    const { result: lost } = await h.sweepThroughStore(tab, target, mine, NET);
    await local.dropTransaction(lost.hash);
    const unknown = await h.checkStatus(tab, tab.store.get(local.chainId, target.owner)!);
    expect(unknown).toMatchObject({ status: 'unknown-after-handoff', expectedHash: lost.hash });

    // A different sweep with the same nonce, signed elsewhere (another device, a recovered key): this journal never saw it.
    await h.moveFeeMarket();
    const other = await directSweep({ target, manifest: local.manifest, destination: elsewhere, amount: NET, rpc: local.rpc, replaceNonce: 0 });
    expect(other.hash).not.toBe(lost.hash);
    await local.mine(1);
    const inclusion = await h.height();
    expect(await local.nonce(target.owner)).toBe(1);
    await h.expectSweptOnce(target, elsewhere, NET, [mine]);

    // Mined, but not final: it could still be reorganized away, so the lock must not claim it was replaced.
    await local.mine(10);
    expect(await reconcileSweepLock(local.rpc, unknown)).toMatchObject({ status: 'unknown-after-handoff', expectedHash: lost.hash });
    await h.mineTo(inclusion + FINAL_DEPTH - 1);
    const almost = await reconcileSweepLock(local.rpc, unknown);
    expect(almost).toMatchObject({ status: 'unknown-after-handoff', expectedHash: lost.hash });
    expect(isUnresolvedAttempt(almost)).toBe(true);
    expect(await local.raw('eth_getTransactionCount', [target.owner, 'finalized'])).toBe('0x0');

    // Past the final depth the nonce is used at the finalized block and no recorded transaction has a receipt.
    await h.mineTo(inclusion + FINAL_DEPTH + 1);
    expect(await local.raw('eth_getTransactionCount', [target.owner, 'finalized'])).toBe('0x1');
    const replaced = await h.checkStatus(tab, unknown);
    expect(replaced).toMatchObject({ status: 'replaced', nonce: 0, expectedHash: lost.hash });
    expect(isUnresolvedAttempt(replaced)).toBe(false);
    expect(tab.store.get(local.chainId, target.owner)).toMatchObject({ status: 'replaced' });
    // Chain truth is unchanged by reconciliation: the other sweep moved the funds once, this lock's destination got nothing.
    await h.expectSweptOnce(target, elsewhere, NET, [mine]);
  });

  it('a mined sweep that is reorganized away is not reported included; the same-nonce re-sign then moves the funds exactly once', async () => {
    const local = h.chain();
    const { target } = await h.bufferedPayment();
    const dest = destination();
    // The snapshot precedes the send (as in the interrupted payment cases): a reverted transaction does not return to the pool.
    const snapshot = await local.raw('evm_snapshot', []);
    const tab = h.origin().openTab();
    const { result: first, begun } = await h.sweepThroughStore(tab, target, dest, NET);
    expect(begun).toMatchObject({ status: 'unknown-after-handoff', nonce: 0, expectedHash: first.hash });
    const preInclusion = tab.store.get(local.chainId, target.owner)!;
    expect(preInclusion).toMatchObject({ status: 'submitted' });
    // Automine mines it on anvil's own thread right after the send: while that block is canonical the lock reconciles to included.
    await h.waitForReceipt(first.hash);
    expect(await reconcileSweepLock(local.rpc, preInclusion)).toMatchObject({ status: 'included', expectedHash: first.hash });
    await h.expectSweptOnce(target, dest, NET);

    expect(await local.raw('evm_revert', [snapshot])).toBe(true);
    await local.mine(1);
    expect(await local.nonce(target.owner)).toBe(0);
    expect(await local.balanceOf(local.usdc, target.owner)).toBe(NET);
    expect(await local.balanceOf(local.usdc, dest)).toBe(0n);
    // The stored lock is the one from before inclusion: the reorganized transaction is not reported included.
    const { tab: reloaded, lock } = await h.reload(target);
    expect(lock).toMatchObject({ status: 'submitted', nonce: 0, expectedHash: first.hash });
    const after = await h.checkStatus(reloaded, lock!);
    expect(after).toMatchObject({ status: 'unknown-after-handoff', nonce: 0, expectedHash: first.hash });
    expect(await local.raw('eth_getTransactionReceipt', [first.hash])).toBeNull();

    // Same nonce again: it can replace the recorded lock, and only one transaction can be mined at nonce 0.
    await local.automine(false);
    const stored = reloaded.store.get(local.chainId, target.owner) as Replaceable;
    const { result: second, begun: replacement } = await h.sweepThroughStore(reloaded, target, dest, NET, stored);
    expect(second.attempt.nonce).toBe(0);
    expect(replacement).toMatchObject({ nonce: 0, expectedHash: second.hash });
    await local.mine(1);
    const settled = await h.checkStatus(reloaded, reloaded.store.get(local.chainId, target.owner)!);
    expect(settled).toMatchObject({ status: 'included', expectedHash: second.hash });
    await h.expectSweptOnce(target, dest, NET);
    await expect(h.sweepThroughStore(reloaded, target, destination(), NET)).rejects.toMatchObject(DRY_RUN_REFUSED);
  });
});

// A separate chain for the native-ETH case. Base Sepolia's chain id makes anvil charge an OP Stack L1 data fee that the
// harness' zero fee oracle (erc20Anvil.testutil.ts) does not report, so a whole-balance native sweep, which has no slack
// to absorb it, would be accepted into the pool and then discarded unmined. Ethereum Sepolia has no such fee.
describe.skipIf(!erc20AnvilAvailable)('interrupted native ETH direct sweep on a real local chain (Ethereum Sepolia chain id)', () => {
  const h = useSweepHarness(ETHEREUM_SEPOLIA);

  it('a dropped sweep is reconciled to unknown-after-handoff, re-signed with the same nonce, and the whole balance minus the fee moves exactly once', async () => {
    const local = h.chain();
    const { match, buffer } = await h.bufferedPayment();
    const owner = match.stealthAddress;
    const target: SweepTarget = { chainId: local.chainId, token: 'native', owner, announcement: match.announcement };
    // The gas buffer alone is below what the fee-share guard allows a native sweep to spend on fees: fund a real balance.
    await local.send(KEYS.payer3, { to: owner, value: 10n ** 17n });
    await local.mine(1);
    const balance = await local.ethBalance(owner);
    expect(balance).toBe(buffer + 10n ** 17n);
    const dest = destination();
    expect(await local.ethBalance(dest)).toBe(0n);
    await local.automine(false);
    const tab = h.origin().openTab();
    const { result: first } = await h.sweepThroughStore(tab, target, dest, balance);
    expect(first.attempt).toMatchObject({ asset: 'native', status: 'submitted', nonce: 0 });
    await local.dropTransaction(first.hash);
    const { tab: reloaded, lock } = await h.reload(target);
    const unknown = await h.checkStatus(reloaded, lock!);
    expect(unknown).toMatchObject({ status: 'unknown-after-handoff', nonce: 0, expectedHash: first.hash });
    expect(await local.ethBalance(owner)).toBe(balance);

    await h.moveFeeMarket();
    const stored = reloaded.store.get(local.chainId, owner) as Replaceable;
    const { result: second } = await h.sweepThroughStore(reloaded, target, dest, balance, stored);
    expect(second.hash).not.toBe(first.hash);
    await local.mine(1);
    const settled = await h.checkStatus(reloaded, reloaded.store.get(local.chainId, owner)!);
    expect(settled).toMatchObject({ status: 'included', nonce: 0, expectedHash: second.hash, otherHashes: [first.hash] });

    // Chain truth: the destination got exactly what the replacement sent; the owner paid its real gas out of the rest.
    const receipt = await local.raw('eth_getTransactionReceipt', [second.hash]) as { status: string; gasUsed: string; effectiveGasPrice: string };
    expect(receipt.status).toBe('0x1');
    expect(await local.ethBalance(dest)).toBe(second.sent);
    expect(await local.ethBalance(owner)).toBe(balance - second.sent - BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice));
    expect(await local.nonce(owner)).toBe(1);
    expect(await local.nonce(owner, 'pending')).toBe(1);
    // The dropped transaction never moved anything, and the token side is untouched by a native sweep.
    expect(await local.raw('eth_getTransactionReceipt', [first.hash])).toBeNull();
    expect(await local.balanceOf(local.usdc, owner)).toBe(NET);
    expect(isUnresolvedAttempt(reloaded.store.get(local.chainId, owner)!)).toBe(false);
  });
});
