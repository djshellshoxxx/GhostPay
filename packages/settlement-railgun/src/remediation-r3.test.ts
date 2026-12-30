// R3 regression tests for the third pass on the provider (GP-RAILGUN-01, AB2-R3-01 to 08). Each test carries its finding id
// and was written to fail on the code before its fix, unless its comment says that it is a control.
import { describe, expect, it } from 'vitest';
import { MAX_LOG_RANGE_BLOCKS } from './chain.js';
import { CAPTURE } from './fixtures.testutil.js';
import { DEPOSITOR, authorizeReviewed, lower, receiptOf, type HarnessOptions } from './testkit.testutil.js';
import { contextOf, damage, err, foreignTx, h32, hashOf, intentOf, pinned, record, submitted, variant, vaultOf } from './remediation.testutil.js';

const shieldHash = hashOf('deposit');

describe('AB2-R3-01: a repaired payload trusts the creation block only as far as the recovery module does', () => {
  const repaired = async (chain: Parameters<typeof variant>[1], head: bigint) => {
    const a = await submitted('deposit');
    const previous = await variant(await vaultOf(a), chain);
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: 1002n });
    a.chain.block = head;
    await damage(a);
    return { ...a, previous };
  };
  it('AB2-R3-01: a creation block after the first activity does not hide the deposit', async () => {
    const a = await repaired({ creationBlock: 5000, firstActivityBlock: 1002, lastActivityBlock: 1002 }, 20_000n);
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: a.previous })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
  it('AB2-R3-01: where the search cannot reach the deposit it says so, and no second deposit starts without the acknowledgement', async () => {
    for (const chain of [{ creationBlock: 5000, firstActivityBlock: 1002, lastActivityBlock: 1002 }, { creationBlock: 5000, firstActivityBlock: null }]) {
      const a = await repaired(chain, 1002n + MAX_LOG_RANGE_BLOCKS);
      expect(await a.provider.reconcile({ intentDigest: a.d, previous: a.previous })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
      a.chain.block += 5n;
      expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
      expect(await err(authorizeReviewed(a, intentOf('deposit'), contextOf('deposit')))).toBe('RECONCILIATION_REQUIRED');
      expect(await a.provider.reconcile({ intentDigest: a.d, searchFromBlock: 1000 })).toMatchObject({ status: 'confirmed' });
    }
  });
  it('AB2-R3-01 (control): a creation block at or before the first activity is still where the search starts', async () => {
    const a = await submitted('deposit');
    const previous = await variant(await vaultOf(a), { creationBlock: 150_000, firstActivityBlock: 150_000, lastActivityBlock: 150_000 });
    a.chain.block = 200_000n;
    await damage(a);
    expect(await a.provider.reconcile({ intentDigest: a.d, previous })).toMatchObject({ status: 'pending', evidence: 'no-receipt' });
    expect(a.chain.logQueries.every((q) => q.fromBlock >= 150_000n)).toBe(true);
  });
});

describe('AB2-R3-03: the hash of another sender\'s copy that now reverts does not stop the way out', () => {
  const W = h32(0xc0de);
  const cap = CAPTURE.unshield;
  /** The withdrawal landed in somebody else's transaction W, was recorded, and W left the chain in a reorganisation. */
  const reorged = async (nullBetween: boolean) => {
    const a = await submitted('withdrawal', pinned);
    a.chain.txs.set(W, foreignTx(W, cap.transaction.data));
    a.chain.receipts.set(W, { ...receiptOf(cap), transactionHash: W, blockNumber: a.chain.block });
    a.chain.spent.add(`0:${lower(cap.nullifiers[0] as string)}`);
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W })).toMatchObject({ state: 'included' });
    a.chain.spent.clear();
    if (nullBetween) {
      a.chain.receipts.delete(W);
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'submitted', evidence: 'no-receipt' });
      expect((await a.provider.recoveryBindings()).intents[0]).toMatchObject({ txHash: W });
    }
    a.chain.receipts.set(W, { ...receiptOf(cap, 'reverted'), logs: [], transactionHash: W, blockNumber: a.chain.block + 1n });
    return a;
  };
  it('AB2-R3-03: reconcile offers the abandon and the abandon works, with and without a missing receipt in between', async () => {
    for (const nullBetween of [false, true]) {
      const a = await reorged(nullBetween);
      a.chain.block += 200n;
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'no-receipt', abandonable: true });
      expect((await a.provider.recoveryBindings()).intents[0]).toMatchObject({ txHash: null, includedBlock: null });
      expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true })).state).toBe('abandoned');
    }
  });
  it('AB2-R3-03: the copy still counts when it is mined successfully once more', async () => {
    const a = await reorged(true);
    a.chain.block += 1n;
    await a.provider.reconcile({ intentDigest: a.d });
    a.chain.receipts.set(W, { ...receiptOf(cap), transactionHash: W, blockNumber: a.chain.block });
    a.chain.spent.add(`0:${lower(cap.nullifiers[0] as string)}`);
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
});

describe('AB2-R3-04 / AB2-R3-07: the search for a second copy of a reverted deposit', () => {
  const R = h32(0x11);
  const reverted = async (h: HarnessOptions = {}) => {
    const a = await submitted('deposit', h);
    a.chain.receipts.set(R, { ...receiptOf(CAPTURE.shield, 'reverted'), transactionHash: R, logs: [], blockNumber: a.chain.block + 1n });
    a.chain.txs.set(R, foreignTx(R, CAPTURE.shield.transaction.data, DEPOSITOR));
    a.chain.block += 5n;
    return a;
  };
  it('AB2-R3-04: an RPC without eth_getLogs gives "not searched", not an error, and the deposit fails once the logs answer', async () => {
    const a = await reverted();
    a.chain.down.add('getLogs');
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: R })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'log-range-too-large', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [R], userAcknowledged: true }))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    a.chain.down.clear();
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: R })).toMatchObject({ status: 'failed', state: 'failed', evidence: 'receipt' });
  });
  it('AB2-R3-04: other failures of that search are still reported', async () => {
    const a = await reverted();
    a.chain.getLogs = () => Promise.resolve([{ address: '0x' } as never]);
    expect(await err(a.provider.reconcile({ intentDigest: a.d, txHash: R }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    expect((await record(a, a.d)).state).toBe('submitted');
  });
  it('AB2-R3-07 (control): a landed copy that was read from the logs but has no receipt keeps the deposit open', async () => {
    const a = await reverted();
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block - 3n });
    const real = a.chain.getTransactionReceipt.bind(a.chain);
    a.chain.getTransactionReceipt = (h) => (h === shieldHash ? Promise.resolve(null) : real(h));
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: R })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'log-range-too-large', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [R], userAcknowledged: true, acknowledgeUnsearched: true, acknowledgeMatchingDeposit: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.getTransactionReceipt = real;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: R })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
  it('AB2-R3-07 (control): a repaired included record keeps its block and hash, also when the reconcile after the repair fails', async () => {
    const a = await submitted('withdrawal', pinned);
    a.chain.receipts.set(hashOf('withdrawal'), { ...receiptOf(CAPTURE.unshield), blockNumber: a.chain.block });
    await a.provider.reconcile({ intentDigest: a.d, txHash: hashOf('withdrawal') });
    const previous = await vaultOf(a);
    await damage(a);
    a.chain.down.add('getTransactionReceipt');
    expect(await err(a.provider.reconcile({ intentDigest: a.d, previous }))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    expect(await a.provider.recoveryBindings()).toMatchObject({ unreadable: [], intents: [{ state: 'included', txHash: hashOf('withdrawal'), includedBlock: 1000 }], ownActivity: { firstBlock: 1000, lastBlock: 1000 } });
  });
});
