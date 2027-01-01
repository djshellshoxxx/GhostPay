// R3 regression tests for the third pass on the provider (GP-RAILGUN-01, AB2-R3-01 to 08). Each test carries its finding id
// and was written to fail on the code before its fix, unless its comment says that it is a control.
import { intentDigest } from '@ghostpay/settlement-provider';
import fc from 'fast-check';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { MAX_LOG_QUERIES, MAX_LOG_RANGE_BLOCKS, SHIELD_TOPIC, readLogs } from './chain.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { ChainReader } from './port.js';
import { InMemoryRestoreSessionStore, buildInventory, checkInventoryCompleteness, decodeInventory, encodeInventory, nextInventoryFrom, restoreRailgunWallet } from './recovery/index.js';
import {
  DEPOSITOR, EXIT, FakeChain, PAYER_0ZK, PROXY, authorizeReviewed, capturedVerifier, harness, lower, mutateTransact, receiptOf, spendReceipt, transferProved, type HarnessOptions,
} from './testkit.testutil.js';
import { contextOf, damage, err, foreignTx, h32, hashOf, intentOf, limitRange, pinned, record, restorePortOver, sealed, submitted, variant, vaultOf, type Submitted } from './remediation.testutil.js';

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

describe('AB2-R3-02: a repaired spend whose notes are spent always has a way on', () => {
  const T = h32(0xb0b);
  const W = h32(0x77);
  const NOTE = lower(CAPTURE.transfer.nullifiers[0] as string);
  const ack = { userAcknowledged: true, acknowledgePossiblyPaid: true } as const;
  /** Another payment (perhaps of another device) spent the only note of the transfer in `T`. */
  const spentByAnother = (a: Submitted): void => {
    a.chain.receipts.set(T, spendReceipt(T, a.chain.block + 1n, [[NOTE]], [h32(8)]));
    a.chain.txs.set(T, foreignTx(T));
    a.chain.spent.add(`0:${NOTE}`);
    a.chain.block += 1n;
  };
  /** The withdrawal landed inside `W`, a transaction of a wrapper contract. */
  const wrapped = (a: Submitted): void => {
    a.chain.receipts.set(W, { ...receiptOf(CAPTURE.unshield), transactionHash: W, blockNumber: a.chain.block, to: EXIT });
    a.chain.txs.set(W, foreignTx(W, '0xdeadbeef', EXIT, EXIT));
    a.chain.spent.add(`0:${lower(CAPTURE.unshield.nullifiers[0] as string)}`);
  };
  const repaired = async (op: 'transfer' | 'withdrawal') => {
    const a = await submitted(op, pinned);
    const previous = await vaultOf(a);
    await damage(a);
    (op === 'transfer' ? spentByAnother : wrapped)(a);
    return { ...a, previous, hash: op === 'transfer' ? T : W };
  };

  it('AB2-R3-02: the user can end it once the spending transaction is final, and is told that it may already be paid', async () => {
    for (const op of ['transfer', 'withdrawal'] as const) {
      const a = await repaired(op);
      const early = await a.provider.reconcile({ intentDigest: a.d, previous: a.previous });
      expect(early).toMatchObject({ status: 'needs-scan', state: 'submitted', evidence: 'nullifier-spent', abandonable: false });
      expect(early).not.toHaveProperty('possiblyPaidIn');
      expect(await err(a.provider.abandon({ intentDigest: a.d, ...ack }))).toBe('RECONCILIATION_REQUIRED');
      a.chain.block += 2n;
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'needs-scan', state: 'submitted', evidence: 'nullifier-spent', abandonable: false, possiblyPaidIn: a.hash });
      expect(await a.provider.reconcile({ intentDigest: a.d, txHash: a.hash })).toMatchObject({ status: 'needs-scan', possiblyPaidIn: a.hash });
      for (const q of [{ userAcknowledged: true }, { userAcknowledged: true, acknowledgeUnsearched: true, acknowledgeMatchingDeposit: true }] as const) {
        expect(await err(a.provider.abandon({ intentDigest: a.d, ...q }))).toBe('RECONCILIATION_REQUIRED');
      }
      expect(await err(a.provider.abandon({ intentDigest: a.d, ...ack, acknowledgePossiblyPaid: 'yes' } as never))).toBe('INVALID_INPUT');
      expect(await a.provider.abandon({ intentDigest: a.d, ...ack })).toMatchObject({ status: 'abandoned', state: 'abandoned', evidence: 'nullifier-spent', possiblyPaidIn: a.hash });
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'abandoned', state: 'abandoned', evidence: 'nullifier-spent', possiblyPaidIn: a.hash });
      expect((await authorizeReviewed(a, intentOf('deposit'), contextOf('deposit'))).operation).toBe('deposit');
    }
  });

  it('AB2-R3-02: paying the same again needs the repeat question, because the first may be paid', async () => {
    const a = await repaired('transfer');
    a.chain.block += 2n;
    await a.provider.reconcile({ intentDigest: a.d, previous: a.previous });
    await a.provider.abandon({ intentDigest: a.d, ...ack });
    const p = transferProved();
    const otherNotes = { ...p, nullifiers: [h32(2)], transaction: { ...p.transaction, data: mutateTransact(p.transaction.data, (t) => ({ ...t, nullifiers: [h32(2)] })) } };
    let armed = false;
    const next = await harness({
      chain: a.chain, journal: a.journal, portOver: { proveTransfer: () => Promise.resolve(otherNotes) },
      over: { ...sealed, ...pinned.over, verifier: (vk, sig, proof) => (armed ? Promise.resolve(true) : capturedVerifier(vk, sig, proof)) },
    });
    armed = true;
    expect(await err(authorizeReviewed(next, intentOf('transfer'), contextOf('transfer')))).toBe('DUPLICATE_AUTHORIZATION/REPEAT_PAYMENT');
    expect((await authorizeReviewed(next, intentOf('transfer'), { ...contextOf('transfer'), repeatPayment: true })).operation).toBe('private-transfer');
  });

  it('AB2-R3-02: a payload that can tell the spender apart never takes this way', async () => {
    const other = await submitted('transfer', pinned);
    spentByAnother(other);
    other.chain.block += 5n;
    expect(await err(other.provider.abandon({ intentDigest: other.d, ...ack }))).toBe('RECONCILIATION_REQUIRED');
    expect(await other.provider.reconcile({ intentDigest: other.d })).toMatchObject({ status: 'failed', evidence: 'nullifier-spent' });
    const own = await submitted('withdrawal', pinned);
    wrapped(own);
    own.chain.block += 5n;
    expect(await err(own.provider.abandon({ intentDigest: own.d, ...ack }))).toBe('RECONCILIATION_REQUIRED');
    expect(await own.provider.reconcile({ intentDigest: own.d })).toMatchObject({ status: 'confirmed' });
    // Its own transaction, found by its calldata after a repair, is still the payment.
    const back = await submitted('withdrawal', pinned);
    const previous = await vaultOf(back);
    await damage(back);
    back.chain.receipts.set(hashOf('withdrawal'), { ...receiptOf(CAPTURE.unshield), blockNumber: back.chain.block });
    back.chain.spent.add(`0:${lower(CAPTURE.unshield.nullifiers[0] as string)}`);
    back.chain.block += 5n;
    expect(await back.provider.reconcile({ intentDigest: back.d, previous })).toMatchObject({ status: 'confirmed' });
    // Notes that nobody spent: the usual evidence rules, whatever was acknowledged.
    const free = await submitted('transfer', pinned);
    expect(await err(free.provider.abandon({ intentDigest: free.d, ...ack }))).toBe('RECONCILIATION_REQUIRED');
    free.chain.block += 3n;
    expect(await free.provider.abandon({ intentDigest: free.d, ...ack })).toMatchObject({ status: 'abandoned', evidence: 'no-receipt' });
    expect(await err(free.provider.abandon({ intentDigest: free.d, ...ack }))).toBe('RECONCILIATION_REQUIRED');
  });

  it('AB2-R3-02: a hash that the inventory holds with its block is judged landed already', async () => {
    for (const depth of [0n, 5n]) {
      const a = await submitted('withdrawal', pinned);
      wrapped(a);
      expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W })).toMatchObject({ status: 'included', state: 'included' });
      const previous = await vaultOf(a);
      await damage(a);
      a.chain.block += depth;
      expect(await a.provider.reconcile({ intentDigest: a.d, previous })).toMatchObject({ status: depth === 0n ? 'included' : 'confirmed', evidence: 'receipt' });
      expect((await a.provider.recoveryBindings()).ownActivity).toEqual({ firstBlock: 1000, lastBlock: 1000 });
    }
    // The same transaction without the payment in it (its inner call failed after a reorganisation) proves nothing.
    const b = await submitted('withdrawal', pinned);
    wrapped(b);
    await b.provider.reconcile({ intentDigest: b.d, txHash: W });
    const previous = await vaultOf(b);
    await damage(b);
    b.chain.spent.clear();
    b.chain.receipts.set(W, { ...receiptOf(CAPTURE.unshield), logs: [], transactionHash: W, blockNumber: b.chain.block, to: EXIT });
    b.chain.block += 5n;
    expect((await b.provider.reconcile({ intentDigest: b.d, previous })).status).not.toBe('confirmed');
  });

  it('AB2-R3-02: an included record repaired from an older inventory steps back and gets the same way on', async () => {
    const a = await submitted('withdrawal', pinned);
    const older = await vaultOf(a);
    wrapped(a);
    await a.provider.reconcile({ intentDigest: a.d, txHash: W });
    await damage(a);
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: older })).toMatchObject({ status: 'needs-scan', state: 'submitted', possiblyPaidIn: W });
    expect(await a.provider.abandon({ intentDigest: a.d, ...ack })).toMatchObject({ status: 'abandoned', possiblyPaidIn: W });
  });

  it('AB2-R3-02: a spending transaction outside the searched window is reached by its block or its hash', async () => {
    const a = await repaired('transfer');
    a.chain.block += MAX_LOG_RANGE_BLOCKS;
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: a.previous })).not.toHaveProperty('possiblyPaidIn');
    expect(await err(a.provider.abandon({ intentDigest: a.d, ...ack }))).toBe('RECONCILIATION_REQUIRED');
    expect(await a.provider.reconcile({ intentDigest: a.d, searchFromBlock: 1000 })).toMatchObject({ possiblyPaidIn: T });
    expect(await a.provider.abandon({ intentDigest: a.d, txHashes: [T], ...ack })).toMatchObject({ status: 'abandoned', possiblyPaidIn: T });
  });

  it('AB2-R3-02: a watched record gets it too, and the acknowledgement survives export, repair and restore', async () => {
    const a = await submitted('transfer', pinned);
    a.chain.block += 5n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    const watched = await vaultOf(a);
    await damage(a);
    spentByAnother(a);
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: watched })).toMatchObject({ status: 'needs-scan', state: 'abandoned', possiblyPaidIn: T });
    expect(await err(authorizeReviewed(a, intentOf('transfer'), contextOf('transfer')))).toBe('RECONCILIATION_REQUIRED/NULLIFIER_SPENT');
    expect(await a.provider.abandon({ intentDigest: a.d, ...ack })).toMatchObject({ status: 'abandoned', state: 'abandoned', possiblyPaidIn: T });
    const kept = await vaultOf(a);
    expect(kept.intents[0]).toMatchObject({ state: 'abandoned', possiblyPaid: true });
    await damage(a);
    expect((await a.provider.recoveryBindings({ previous: kept })).intents[0]).toMatchObject({ possiblyPaid: true });
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: kept })).toMatchObject({ status: 'abandoned', possiblyPaidIn: T });
  });

  it('AB2-R3-02: evidence that turns up later still wins over the acknowledgement', async () => {
    const a = await submitted('withdrawal', pinned);
    const previous = await vaultOf(a);
    await damage(a);
    const own = hashOf('withdrawal');
    a.chain.receipts.set(own, { ...receiptOf(CAPTURE.unshield), blockNumber: a.chain.block });
    a.chain.spent.add(`0:${lower(CAPTURE.unshield.nullifiers[0] as string)}`);
    const tx = a.chain.txs.get(own);
    a.chain.txs.delete(own); // the node does not return the transaction
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d, previous })).toMatchObject({ status: 'needs-scan', possiblyPaidIn: own });
    await a.provider.abandon({ intentDigest: a.d, ...ack });
    a.chain.txs.set(own, tx);
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    expect((await a.provider.recoveryBindings()).intents).toEqual([]);
  });
});

describe('C2V2-04: the export says which confirmed payment spent the notes of a watched one', () => {
  const S = h32(0x5e1f).replace('0x', 'sha256:');
  const NULLIFIER = lower(CAPTURE.transfer.nullifiers[0] as string);
  /** A payment given up with a lost journal, and its retry O (another payment, the same note) in the new journal. */
  const retried = async (note: Partial<{ treeNumber: number; nullifier: string }> = {}, state: 'abandoned' | 'confirmed' = 'abandoned') => {
    const a = await submitted('transfer');
    const inv = await vaultOf(a);
    const lost = { ...inv.intents[0]!, intentDigest: S, state, txHash: h32(0x99), txKeccak: [h32(0x98)], nullifiers: [{ treeNumber: 0, nullifier: NULLIFIER, ...note }] };
    const next: Record<string, unknown> = { ...inv, intents: [lost], journalRecordCount: 0, journalCoverage: 'lost', journalLossAcceptance: { acceptedAt: 1_800_000_000, intents: [S] } };
    delete next['backupVersion'];
    const previous = await decodeInventory(await encodeInventory(buildInventory(next as unknown as Parameters<typeof buildInventory>[0])));
    a.chain.receipts.set(hashOf('transfer'), receiptOf(CAPTURE.transfer));
    a.chain.spent.add(`0:${NULLIFIER}`);
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: hashOf('transfer') })).toMatchObject({ state: 'confirmed' });
    return { ...a, previous };
  };

  it('C2V2-04: a retry confirmed between two exports is exported, and a restore can then settle the payment given up', async () => {
    const a = await retried();
    const b = await a.provider.recoveryBindings({ previous: a.previous });
    expect(b.intents).toMatchObject([{ intentDigest: a.d, state: 'confirmed', everSubmitted: true, txHash: hashOf('transfer'), includedBlock: CAPTURE.transfer.receipt.blockNumber, nullifiers: [{ treeNumber: 0, nullifier: NULLIFIER }] }]);
    const next = await decodeInventory(await encodeInventory(nextInventoryFrom(a.previous, { chainId: 31337, ...b })));
    expect(next.intents.map((i) => [i.intentDigest === S, i.state])).toEqual(expect.arrayContaining([[true, 'abandoned'], [false, 'confirmed']]));
    expect(next).toMatchObject({ journalCoverage: 'lost', journalRecordCount: 1, journalLossAcceptance: { intents: [S] } });
    const report = await restoreRailgunWallet({
      inventory: next, port: await restorePortOver(a.chain, PAYER_0ZK), sessions: new InMemoryRestoreSessionStore(), now: () => 1_800_000_500,
      journal: b.journal, railgunProxies: b.railgunProxies, minConfirmations: b.minConfirmations,
    });
    expect(report).toMatchObject({ phase: 'restored', reconciliations: [{ intentDigest: S, outcome: 'abandoned-watched', detail: 'notes-spent-elsewhere' }] });
    // the export after it still holds both
    expect(nextInventoryFrom(next, { chainId: 31337, ...(await a.provider.recoveryBindings({ previous: next })) }).intents).toHaveLength(2);
  });

  it('C2V2-04: also when the watched payment is in this journal', async () => {
    const a = await submitted('transfer');
    a.chain.block += 5n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    const retry = intentOf('transfer');
    await authorizeReviewed(a, retry, contextOf('transfer'));
    a.chain.receipts.set(hashOf('transfer'), { ...receiptOf(CAPTURE.transfer), blockNumber: a.chain.block });
    a.chain.spent.add(`0:${NULLIFIER}`);
    expect(await a.provider.reconcile({ intentDigest: await intentDigest(retry), txHash: hashOf('transfer') })).toMatchObject({ state: 'confirmed' });
    expect((await a.provider.recoveryBindings()).intents.map((i) => i.state).sort()).toEqual(['abandoned', 'confirmed']);
  });

  it('C2V2-04 (control): a confirmed payment that shares no note with a watched one is not exported', async () => {
    for (const [note, state] of [[{ nullifier: h32(7) }, 'abandoned'], [{ treeNumber: 1 }, 'abandoned'], [{}, 'confirmed']] as const) {
      const a = await retried(note, state);
      expect((await a.provider.recoveryBindings({ previous: a.previous })).intents, state).toEqual([]);
      expect((await a.provider.recoveryBindings()).intents).toEqual([]);
    }
  });
});

// Review of the fixes above (R3SR-V2-01 to 05).

describe('R3SR-V2-01: a repaired payload uses the creation block only where the recovery scan plan does', () => {
  const D2 = h32(0xab).replace('0x', 'sha256:');
  /** The last inventory has a creation block that is too late, and another payment included above it. The deposit landed in block 1002. */
  const setup = async (firstActivityBlock: number | null, received: boolean) => {
    const a = await submitted('deposit');
    const inv = await vaultOf(a);
    const other = { ...inv.intents[0]!, intentDigest: D2, state: 'included' as const, npk: null, txHash: h32(0x66), txKeccak: [h32(0x67)], nullifiers: [{ treeNumber: 0, nullifier: h32(0x68) }], includedBlock: 6000 };
    const seal = async (chain: object, intents: readonly object[]) => {
      const next: Record<string, unknown> = { ...inv, journalRecordCount: 2, intents, chains: inv.chains.map((c) => ({ ...c, creationBlock: 5000, ...chain })) };
      delete next['backupVersion'];
      return decodeInventory(await encodeInventory(buildInventory(next as unknown as Parameters<typeof buildInventory>[0])));
    };
    // `received`: the ordinary export reaches the same record. Notes at 5500 from a scan that began at the creation block, then a payment at 6000.
    const previous = !received ? await seal({ firstActivityBlock, lastActivityBlock: 6000 }, [...inv.intents, other]) : await decodeInventory(await encodeInventory(nextInventoryFrom(
      await seal({ firstActivityBlock: null, lastActivityBlock: null }, [...inv.intents, { ...other, state: 'submitted', includedBlock: null, txHash: null }]), {
        chainId: 31337, journal: [inv.intents[0]!, other].map((i) => ({ intentDigest: i.intentDigest, state: i.state, everSubmitted: true })), journalRecordCount: 2, intents: [inv.intents[0]!, other],
        ownActivity: { firstBlock: 6000, lastBlock: 6000 }, receivedActivity: { firstBlock: 5500, lastBlock: 5500, scannedFromBlock: 5000 },
      })));
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: 1002n });
    await damage(a);
    return { ...a, previous };
  };
  it('R3SR-V2-01: an included payment above the creation block does not prove that block early enough', async () => {
    for (const received of [false, true]) {
      const a = await setup(null, received);
      expect(a.previous.chains[0]).toMatchObject({ creationBlock: 5000, firstActivityBlock: null });
      expect(checkInventoryCompleteness(a.previous, { journal: [], deploymentBlocks: { 31337: 0 } }).scanPlan[0]).toMatchObject({ source: 'deployment-block' });
      a.chain.block = 20_000n;
      expect(await a.provider.reconcile({ intentDigest: a.d, previous: a.previous })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    }
  });
  it('R3SR-V2-01: out of reach of the search, no plain abandon and no second deposit', async () => {
    const a = await setup(null, true);
    a.chain.block = 1002n + MAX_LOG_RANGE_BLOCKS;
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: a.previous })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
    a.chain.block += 200n;
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    expect(await err(authorizeReviewed(a, intentOf('deposit'), contextOf('deposit')))).toBe('RECONCILIATION_REQUIRED');
  });
  it('R3SR-V2-01 (control): with a recorded first activity at or above it, the creation block still bounds the search', async () => {
    const a = await setup(6000, false);
    a.chain.block = 20_000n;
    await a.provider.reconcile({ intentDigest: a.d, previous: a.previous });
    expect(a.chain.logQueries.every((q) => q.fromBlock >= 5000n)).toBe(true);
  });
});

describe('R3SR-V2-02: an RPC that refuses some calls at random does not shrink the search', () => {
  const random = (seed: number) => (): number => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  type Logs = Pick<ChainReader, 'getLogs'>;
  /** The search before AB2-R3-06: every chunk starts at 5,000 blocks and is halved when it is refused. */
  const halving = async (r: Logs, from: bigint, to: bigint): Promise<boolean> => {
    let [queries, complete] = [0, true];
    const read = async (a: bigint, b: bigint): Promise<boolean> => {
      if (queries++ === MAX_LOG_QUERIES) return (complete = false);
      if (await r.getLogs({ address: PROXY, fromBlock: a, toBlock: b }).then(() => true, () => false)) return true;
      if (a === b) return (complete = false);
      const mid = (a + b) / 2n;
      return (await read(a, mid)) && read(mid + 1n, b);
    };
    for (let a = from; a <= to; a += 5_000n) if (!(await read(a, a + 4_999n < to ? a + 4_999n : to))) break;
    return complete;
  };
  /** An RPC with a range limit that also refuses a share `p` of the calls. */
  const flaky = (limit: bigint, p: number, seed: number) => {
    const next = random(seed);
    const seen = { queries: 0, blocks: 0n };
    const reader: Logs = {
      getLogs: ({ fromBlock, toBlock }) => {
        seen.queries++;
        if (toBlock - fromBlock >= limit || next() < p) return Promise.reject(new Error('rate limited'));
        seen.blocks += toBlock - fromBlock + 1n;
        return Promise.resolve([]);
      },
    };
    return { reader, seen };
  };
  it('R3SR-V2-02: the covered share stays at least as large as with the search before AB2-R3-06', async () => {
    const SEEDS = 60;
    for (const [blocks, limit, p, share] of [
      [MAX_LOG_RANGE_BLOCKS, 2_000n, 0.1, 1], [MAX_LOG_RANGE_BLOCKS, 1_000n, 0.1, 1], [20_000n, 1_000n, 0.1, 1], [20_000n, 1_000n, 0.2, 1], [3_000n, 10_000n, 0.3, 0.95],
    ] as const) {
      for (const newestFirst of [false, true]) {
        const done = { now: 0, before: 0 };
        const covered = { now: 0n, before: 0n };
        for (let k = 0; k < SEEDS; k++) {
          const a = flaky(limit, p, 7919 * k + 13);
          done.now += Number((await readLogs(a.reader as ChainReader, PROXY, 1n, blocks, undefined, undefined, newestFirst)).complete);
          covered.now += a.seen.blocks;
          expect(a.seen.queries).toBeLessThanOrEqual(MAX_LOG_QUERIES);
          const b = flaky(limit, p, 7919 * k + 13);
          done.before += Number(await halving(b.reader, 1n, blocks));
          covered.before += b.seen.blocks;
        }
        const name = `${String(blocks)} blocks, limit ${String(limit)}, ${String(p)} refused: ${JSON.stringify(done)}`;
        expect(done.now, name).toBeGreaterThanOrEqual(Math.floor(SEEDS * share));
        expect(done.now, name).toBeGreaterThanOrEqual(done.before - 1);
        expect(covered.now >= (covered.before * 99n) / 100n, name).toBe(true);
      }
    }
  });
  it('R3SR-V2-02: a refused block is asked again before it is left out; one that never answers still is', async () => {
    const c = new FakeChain();
    c.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: 70n });
    const base = c.getLogs.bind(c);
    let refused = 0;
    // every range over block 70 fails, and block 70 itself fails once
    c.getLogs = (q) => (q.fromBlock <= 70n && q.toBlock >= 70n && (q.toBlock > q.fromBlock || refused++ === 0) ? Promise.reject(new Error('try again')) : base(q));
    const r = await readLogs(c, PROXY, 1n, 5_000n, SHIELD_TOPIC);
    expect({ hashes: r.logs.map((l) => l.transactionHash), complete: r.complete }).toEqual({ hashes: [shieldHash], complete: true });
    c.getLogs = (q) => (q.fromBlock <= 70n && q.toBlock >= 70n ? Promise.reject(new Error('gone')) : base(q));
    expect(await readLogs(c, PROXY, 1n, 5_000n, SHIELD_TOPIC)).toEqual({ logs: [], complete: false });
  });
  it('R3SR-V2-02: the halves of a refused range are read in the order of the search', async () => {
    for (const newestFirst of [false, true]) {
      const read: bigint[] = [];
      const reader = { getLogs: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        if (fromBlock <= 7000n && toBlock >= 7000n && toBlock - fromBlock >= 700n) return Promise.reject(new Error('too many results'));
        read.push(fromBlock);
        return Promise.resolve([]);
      } } as unknown as ChainReader;
      expect(await readLogs(reader, PROXY, 1n, 15_000n, undefined, undefined, newestFirst)).toEqual({ logs: [], complete: true });
      expect(read.length).toBeGreaterThan(4);
      expect(read).toEqual([...read].sort((a, b) => Number(newestFirst ? b - a : a - b)));
    }
  });
  it('R3SR-V2-02: a provider that lowers its limit during the search is followed without asking each wide range again', async () => {
    let queries = 0;
    let blocks = 0n;
    const reader = { getLogs: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      if (toBlock - fromBlock >= (++queries > 5 ? 1_000n : 10_000n)) return Promise.reject(new Error('range too wide'));
      blocks += toBlock - fromBlock + 1n;
      return Promise.resolve([]);
    } } as unknown as ChainReader;
    expect(await readLogs(reader, PROXY, 1n, MAX_LOG_RANGE_BLOCKS)).toEqual({ logs: [], complete: true });
    expect(blocks).toBe(MAX_LOG_RANGE_BLOCKS);
    expect(queries).toBeLessThan(105);
  });
});

describe('R3SR-V2-04: the depth of a spender that cannot be told apart, for a record that is watched already', () => {
  it('R3SR-V2-04: one block deep is not final, so abandon refuses until the pinned depth', async () => {
    const a = await submitted('transfer', pinned);
    a.chain.block += 5n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    const previous = await vaultOf(a);
    await damage(a);
    const [T, note] = [h32(0xb0b), lower(CAPTURE.transfer.nullifiers[0] as string)];
    a.chain.receipts.set(T, spendReceipt(T, a.chain.block, [[note]], [h32(8)]));
    a.chain.txs.set(T, foreignTx(T));
    a.chain.spent.add(`0:${note}`);
    expect(await a.provider.reconcile({ intentDigest: a.d, previous })).toMatchObject({ status: 'needs-scan', state: 'abandoned' });
    const ack = { intentDigest: a.d, userAcknowledged: true, acknowledgePossiblyPaid: true, txHashes: [T] } as const;
    for (const depth of [1, 2]) {
      expect(await err(a.provider.abandon(ack)), `depth ${String(depth)}`).toBe('RECONCILIATION_REQUIRED');
      expect((await a.provider.recoveryBindings()).intents[0]).not.toHaveProperty('possiblyPaid');
      a.chain.block += 1n;
    }
    expect(await a.provider.abandon(ack)).toMatchObject({ state: 'abandoned', possiblyPaidIn: T });
  });
});

describe('R3SR-V2-05: the recorded hash of a copy that reverts, before the revert is final and when the caller names it', () => {
  const W = h32(0xc0de);
  const cap = CAPTURE.unshield;
  const NOTE = `0:${lower(cap.nullifiers[0] as string)}`;
  const put = (a: Submitted, status: 'success' | 'reverted', block: bigint): void => {
    a.chain.receipts.set(W, { ...receiptOf(cap, status), ...(status === 'reverted' ? { logs: [] } : {}), transactionHash: W, blockNumber: block });
    a.chain.spent.clear();
    if (status === 'success') a.chain.spent.add(NOTE);
  };
  /** Somebody else sent the withdrawal in W; it was recorded as included. */
  const included = async () => {
    const a = await submitted('withdrawal', pinned);
    a.chain.txs.set(W, foreignTx(W, cap.transaction.data));
    put(a, 'success', a.chain.block);
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W })).toMatchObject({ state: 'included' });
    return a;
  };
  it('R3SR-V2-05: a revert that is not final keeps the hash, offers no abandon, and the copy still counts without logs', async () => {
    const a = await included();
    a.chain.down.add('getLogs');
    a.chain.block += 10n; // the submission is deep enough for an abandon
    put(a, 'reverted', a.chain.block);
    for (const call of ['first', 'second']) {
      expect(await a.provider.reconcile({ intentDigest: a.d }), call).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'no-receipt', abandonable: false });
      expect((await a.provider.recoveryBindings()).intents[0]).toMatchObject({ txHash: W, includedBlock: null });
      expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    }
    put(a, 'success', a.chain.block);
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
  it('R3SR-V2-05: naming the recorded hash gives the same way out as naming none, whatever the record said before', async () => {
    for (const steppedBack of [false, true]) {
      const a = await included();
      if (steppedBack) {
        a.chain.receipts.delete(W);
        a.chain.spent.clear();
        expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'submitted' });
      }
      put(a, 'reverted', a.chain.block + 1n);
      a.chain.block += 200n;
      expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'no-receipt', abandonable: true });
      expect((await a.provider.recoveryBindings()).intents[0]).toMatchObject({ txHash: null });
      expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true })).state).toBe('abandoned');
    }
  });
  it('R3SR-V2-05: an app that always names the last hash gets the same answer on every later call', async () => {
    const a = await included();
    put(a, 'reverted', a.chain.block + 1n);
    a.chain.block += 200n;
    for (const call of ['first', 'second', 'third']) {
      expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W }), call).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'no-receipt', abandonable: true });
    }
    // W6-04: `abandon` still refuses a named receipt that this device did not send; without it, it goes through
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [W], userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    expect(await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true })).toMatchObject({ state: 'abandoned', evidence: 'no-receipt' });
  });
  it('R3SR-V2-05: the same for a recorded wrapper that reverts now', async () => {
    const a = await submitted('withdrawal', pinned);
    a.chain.txs.set(W, foreignTx(W, '0xdeadbeef', EXIT, EXIT));
    const wrapped = (status: 'success' | 'reverted', block: bigint): void => {
      put(a, status, block);
      a.chain.receipts.set(W, { ...a.chain.receipts.get(W)!, to: EXIT });
    };
    wrapped('success', a.chain.block);
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W })).toMatchObject({ state: 'included' });
    wrapped('reverted', a.chain.block + 1n);
    a.chain.block += 200n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'no-receipt', abandonable: true });
    // from now on nothing links this hash to the payment, so naming it says that and nothing else
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W })).toMatchObject({ status: 'needs-scan', evidence: 'receipt-not-bound' });
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', evidence: 'no-receipt', abandonable: true });
    expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true })).state).toBe('abandoned');
  });
  it('R3SR-V2-05: beside the own reverted transaction, a copy whose revert is not final still holds the abandon back', async () => {
    const a = await included();
    const own = hashOf('withdrawal');
    a.chain.receipts.set(own, { ...receiptOf(cap, 'reverted'), logs: [], blockNumber: a.chain.block });
    a.chain.block += 10n;
    put(a, 'reverted', a.chain.block);
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: own })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'reverted-replayable', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [own], userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: own })).toMatchObject({ evidence: 'reverted-replayable', abandonable: true });
    expect((await a.provider.abandon({ intentDigest: a.d, txHashes: [own], userAcknowledged: true })).state).toBe('abandoned');
  });
  it('R3SR-V2-05 (control): the copy is ignored only when it reverts for good, carries this calldata to the proxy and can be read', async () => {
    const other = `${cap.transaction.data.slice(0, -2)}${cap.transaction.data.endsWith('00') ? '01' : '00'}` as Hex;
    const tx = (over: object) => ({ ...foreignTx(W, cap.transaction.data), ...over });
    const cases: readonly (readonly [string, ReturnType<typeof tx> | null, bigint])[] = [
      ['not final', tx({}), 2n], ['other calldata', tx({ input: other }), 200n], ['another target', tx({ to: EXIT }), 200n], ['unreadable', null, 200n],
    ];
    for (const [name, sent, wait] of cases) {
      const a = await submitted('withdrawal', pinned);
      if (sent !== null) a.chain.txs.set(W, sent);
      a.chain.block += 10n;
      put(a, 'reverted', a.chain.block);
      a.chain.block += wait - 1n;
      expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W }), name).toMatchObject({ abandonable: false, state: 'submitted' });
    }
  });
  it('R3SR-V2-05 (control): a note that is spent still stops the abandon beside a reverted copy', async () => {
    const a = await included();
    put(a, 'reverted', a.chain.block + 1n);
    a.chain.block += 200n;
    a.chain.spent.add(NOTE);
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: W })).toMatchObject({ status: 'needs-scan', evidence: 'nullifier-spent', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
  });
  it('R3SR-V2-05: naming the own reverted transaction does not leave the recorded copy in the way either', async () => {
    for (const steppedBack of [false, true]) {
      const a = await included();
      const own = hashOf('withdrawal');
      put(a, 'reverted', a.chain.block + 1n);
      if (steppedBack) expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'submitted', abandonable: false });
      a.chain.receipts.set(own, { ...receiptOf(cap, 'reverted'), logs: [], blockNumber: a.chain.block + 1n });
      a.chain.block += 200n;
      expect(await a.provider.reconcile({ intentDigest: a.d, txHash: own })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'reverted-replayable', abandonable: true });
      expect(await a.provider.abandon({ intentDigest: a.d, txHashes: [own], userAcknowledged: true })).toMatchObject({ state: 'abandoned', evidence: 'reverted-replayable' });
    }
  });
});
