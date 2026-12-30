// R3 regression tests for the third pass on the provider (GP-RAILGUN-01, AB2-R3-01 to 08). Each test carries its finding id
// and was written to fail on the code before its fix, unless its comment says that it is a control.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MAX_LOG_QUERIES, MAX_LOG_RANGE_BLOCKS, SHIELD_TOPIC, readLogs } from './chain.js';
import { CAPTURE } from './fixtures.testutil.js';
import { DEPOSITOR, FakeChain, PROXY, authorizeReviewed, lower, receiptOf, type HarnessOptions } from './testkit.testutil.js';
import { contextOf, damage, err, foreignTx, h32, hashOf, intentOf, limitRange, pinned, record, submitted, variant, vaultOf } from './remediation.testutil.js';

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

describe('AB2-R3-06: the log budget is not spent on refused spans or on the wrong end', () => {
  const counted = (c: FakeChain): readonly { readonly from: bigint; readonly to: bigint }[] => {
    const ok: { from: bigint; to: bigint }[] = [];
    const base = c.getLogs.bind(c);
    c.getLogs = async (q) => {
      const out = await base(q);
      ok.push({ from: q.fromBlock, to: q.toBlock });
      return out;
    };
    return ok;
  };
  it('AB2-R3-06: a whole window is read from an RPC that answers 500 blocks at most', async () => {
    for (const newestFirst of [false, true]) {
      const c = new FakeChain();
      limitRange(c, 500);
      const ok = counted(c);
      expect(await readLogs(c, PROXY, 1n, MAX_LOG_RANGE_BLOCKS, SHIELD_TOPIC, undefined, newestFirst)).toEqual({ logs: [], complete: true });
      expect(ok.reduce((n, q) => n + q.to - q.from + 1n, 0n)).toBe(MAX_LOG_RANGE_BLOCKS);
      expect(ok[0]?.[newestFirst ? 'to' : 'from']).toBe(newestFirst ? MAX_LOG_RANGE_BLOCKS : 1n);
    }
  });
  it('AB2-R3-06: a few refused blocks do not keep the span small for the rest of the search', async () => {
    const c = new FakeChain();
    const dead = [70n, 30_000n, 60_001n];
    const base = c.getLogs.bind(c);
    let queries = 0;
    c.getLogs = (q) => (queries++, dead.some((b) => q.fromBlock <= b && q.toBlock >= b) ? Promise.reject(new Error('response too large')) : base(q));
    c.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: 99_000n });
    const r = await readLogs(c, PROXY, 1n, MAX_LOG_RANGE_BLOCKS, SHIELD_TOPIC);
    expect({ hashes: r.logs.map((l) => l.transactionHash), complete: r.complete }).toEqual({ hashes: [shieldHash], complete: false });
    expect(queries).toBeLessThan(160);
  });
  it('AB2-R3-06: whatever the RPC refuses, both directions read each block at most once and never call a gap complete', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 30_000 }), fc.integer({ min: 1, max: 6_000 }), fc.array(fc.integer({ min: 0, max: 29_999 }), { maxLength: 4 }), fc.boolean(), async (blocks, limit, dead, newestFirst) => {
      const c = new FakeChain();
      limitRange(c, limit);
      const base = c.getLogs.bind(c);
      c.getLogs = (q) => (dead.some((b) => q.fromBlock <= BigInt(b) && q.toBlock >= BigInt(b)) ? Promise.reject(new Error('response too large')) : base(q));
      const ok = counted(c);
      const complete = await readLogs(c, PROXY, 0n, BigInt(blocks - 1), undefined, undefined, newestFirst).then((r) => r.complete, () => null);
      const spans = [...ok].sort((x, y) => Number(x.from - y.from));
      for (let i = 1; i < spans.length; i++) expect((spans[i] as { from: bigint }).from).toBeGreaterThan((spans[i - 1] as { to: bigint }).to);
      const read = Number(spans.reduce((n, q) => n + q.to - q.from + 1n, 0n));
      expect(c.logQueries.length).toBeLessThanOrEqual(MAX_LOG_QUERIES);
      expect(complete).toBe(read === 0 ? null : read === blocks);
    }), { numRuns: 300, seed: 20_261_230 });
  });
  it('AB2-R3-06: a repaired deposit is searched from the head backwards, by reconcile and by abandon', async () => {
    const old = async () => {
      const a = await submitted('deposit');
      a.chain.block += 80_000n;
      const previous = await vaultOf(a);
      await damage(a);
      limitRange(a.chain, 100); // 256 queries reach about 25,000 blocks
      return { ...a, previous };
    };
    const land = (a: Awaited<ReturnType<typeof old>>): void => {
      a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block - 3n });
      a.chain.block += 20n;
    };
    const a = await old();
    land(a);
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: a.previous })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    const b = await old();
    expect(await b.provider.reconcile({ intentDigest: b.d, previous: b.previous })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large' });
    b.chain.block += 5n;
    land(b);
    expect(await err(b.provider.abandon({ intentDigest: b.d, userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
  });
});
