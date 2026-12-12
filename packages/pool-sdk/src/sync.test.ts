import { describe, expect, it, vi } from 'vitest';
import { PoolSdkError } from './errors.js';
import { MAX_TREE_DEPTH, SNARK_SCALAR_FIELD } from './field.js';
import { commitment, deriveNoteSecrets, noteCommitment, nullifierHash, precommitment } from './notes.js';
import { recoverNotes } from './recover.js';
import { SyncedPool, assertRootMatches, syncPool, viemPoolRpc, type PoolEvt } from './sync.js';
import { A1, POOL, dep, fakeRpc, foreignDeposit, synced, wd, withOther, withSeed } from './fixtures.testutil.js';
import { estimatePoolCrowd } from './crowd.js';

describe('syncPool', () => {
  it('builds the tree in chain order and chunks ranges', async () => {
    const evts: PoolEvt[] = [foreignDeposit(1, 3n), dep(withSeed, 0, 1000n, 77n, 2n), foreignDeposit(2, 5n), wd(1n, 1n, 4242n, 9n)];
    const rpc = fakeRpc(evts, 10n);
    const s = await syncPool(rpc, POOL, 1n, { maxRange: 4n });
    expect(rpc.calls).toBe(3);
    expect(s.tree.size).toBe(4);
    expect(s.tree.leaf(0)).toBe(evts[1] && (evts[1] as { commitment: bigint }).commitment);
    expect(s.tree.leaf(3)).toBe(4242n);
    expect(s.lastBlock).toBe(10n);
    expect(s.deposits.length).toBe(3);
    expect(s.withdrawals.length).toBe(1);
    expect(s.ragequits.length).toBe(0);
    await expect(assertRootMatches(rpc, s)).resolves.toBeUndefined();
    await expect(assertRootMatches(fakeRpc(evts, 10n, 31337, () => false), s)).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
  });
  it.each([1, 11155111, 84532])('rejects RPC chain %s before a root request', async (chainId) => {
    const s = synced([foreignDeposit(1, 3n)], 3n);
    const rpc = fakeRpc([], 3n, chainId);
    const known = vi.spyOn(rpc, 'isKnownRoot');
    await expect(assertRootMatches(rpc, s)).rejects.toMatchObject({ code: 'WRONG_CHAIN' });
    expect(known).not.toHaveBeenCalled();
  });
  it.each(['false', 1, {}])('rejects malformed known-root result %j', async (value) => {
    const s = synced([foreignDeposit(1, 3n)], 3n);
    const rpc = fakeRpc([], 3n);
    const known = vi.spyOn(rpc, 'isKnownRoot').mockResolvedValue(value as unknown as boolean);
    await expect(assertRootMatches(rpc, s)).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
    expect(known).toHaveBeenCalledTimes(1);
    expect(known).toHaveBeenCalledWith(s.pool, s.tree.root());
  });
  it('rejects a root that changed during its known-root lookup', async () => {
    const s = synced([foreignDeposit(1, 3n)], 3n);
    const original = s.tree.root();
    const rpc = fakeRpc([], 4n);
    const known = vi.spyOn(rpc, 'isKnownRoot').mockImplementation(async () => {
      await Promise.resolve();
      s.append([foreignDeposit(2, 4n)], 4n);
      return true;
    });
    await expect(assertRootMatches(rpc, s)).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
    expect(known).toHaveBeenCalledTimes(1);
    expect(known).toHaveBeenCalledWith(s.pool, original);
    expect(s.tree.root()).not.toBe(original);
    known.mockResolvedValue(true);
    await expect(assertRootMatches(rpc, s)).resolves.toBeUndefined();
    expect(known).toHaveBeenLastCalledWith(s.pool, s.tree.root());
  });
  it('reports an honest RPC lagging behind the mirror as RPC_BEHIND, never accepting the unverified root', async () => {
    const s = synced([foreignDeposit(1, 3n), foreignDeposit(2, 10n)], 10n);
    for (const head of [9n, 8n, 3n]) {
      const rpc = fakeRpc([], head, 31337, () => false);
      await expect(assertRootMatches(rpc, s)).rejects.toMatchObject({ code: 'RPC_BEHIND' });
      await expect(assertRootMatches(rpc, s)).rejects.toThrow(/lagging or misreporting provider/);
    }
  });
  it('keeps ROOT_MISMATCH for an unknown root at or above the mirror head, or when the head cannot be read', async () => {
    const s = synced([foreignDeposit(1, 3n), foreignDeposit(2, 10n)], 10n);
    for (const head of [10n, 11n, 500n]) await expect(assertRootMatches(fakeRpc([], head, 31337, () => false), s)).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
    const offline = fakeRpc([], 8n, 31337, () => false);
    vi.spyOn(offline, 'getBlockNumber').mockRejectedValue(new Error('offline'));
    await expect(assertRootMatches(offline, s)).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
    // A non-conforming PoolRpc that throws synchronously (or returns a non-promise) ends as the same refusal.
    const throwing = fakeRpc([], 8n, 31337, () => false);
    vi.spyOn(throwing, 'getBlockNumber').mockImplementation(() => { throw new Error('sync failure'); });
    await expect(assertRootMatches(throwing, s)).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
    const plain = fakeRpc([], 8n, 31337, () => false);
    vi.spyOn(plain, 'getBlockNumber').mockImplementation(() => 8n as unknown as Promise<bigint>);
    await expect(assertRootMatches(plain, s)).rejects.toMatchObject({ code: 'RPC_BEHIND' });
  });
  it('accepts a root the pool knows without reading the head, even from a lagging RPC', async () => {
    const s = synced([foreignDeposit(1, 3n)], 10n);
    const rpc = fakeRpc([], 5n);
    const head = vi.spyOn(rpc, 'getBlockNumber');
    await expect(assertRootMatches(rpc, s)).resolves.toBeUndefined();
    expect(head).not.toHaveBeenCalled();
  });
  it('does not check a root when the RPC chain lookup fails', async () => {
    const s = synced([foreignDeposit(1, 3n)], 3n);
    const rpc = fakeRpc([], 3n);
    vi.spyOn(rpc, 'getChainId').mockRejectedValue(new Error('offline'));
    const known = vi.spyOn(rpc, 'isKnownRoot');
    await expect(assertRootMatches(rpc, s)).rejects.toThrow('offline');
    expect(known).not.toHaveBeenCalled();
  });
  it('resumes incrementally and handles a reorg by re-fetching', async () => {
    const e1 = dep(withSeed, 0, 1000n, 77n, 2n);
    const e2 = foreignDeposit(1, 6n);
    const s = await syncPool(fakeRpc([e1, e2], 6n), POOL, 1n);
    expect(s.tree.size).toBe(2);
    // chain reorged: block 6 event replaced
    const e2b = foreignDeposit(9, 6n);
    const s2 = await syncPool(fakeRpc([e1, e2b], 8n), POOL, 1n, { prior: s, reorgDepth: 3n });
    expect(s2.tree.size).toBe(2);
    expect(s2.tree.leaf(1)).toBe(e2b.commitment);
    // deep rollback below block 1
    const s3 = await syncPool(fakeRpc([e1], 8n), POOL, 1n, { prior: s2, reorgDepth: 100n });
    expect(s3.tree.size).toBe(1);
    // no prior depth: incremental only
    const s4 = await syncPool(fakeRpc([e1, e2b], 9n), POOL, 1n, { prior: s3 });
    expect(s4.tree.size).toBe(1);
  });
  it.each([[9n, 0n], [7n, 2n]] as const)('reports head %s behind the retained checkpoint (rewind %s) as a lagging RPC, not a root mismatch', async (head, reorgDepth) => {
    const events = [foreignDeposit(1, 3n), foreignDeposit(2, 9n), foreignDeposit(3, 10n)];
    const s = synced(events, 10n);
    const root = s.tree.root();
    const rpc = fakeRpc([], head);
    await expect(syncPool(rpc, POOL, 1n, { prior: s, reorgDepth })).rejects.toMatchObject({ code: 'RPC_BEHIND' });
    await expect(syncPool(rpc, POOL, 1n, { prior: s, reorgDepth })).rejects.toThrow(/lagging or misreporting provider/);
    expect(s.events).toEqual(events);
    expect(s.tree.size).toBe(3);
    expect(s.tree.root()).toBe(root);
    expect(s.lastBlock).toBe(10n);
    expect(rpc.calls).toBe(0);
    const next = foreignDeposit(4, 11n);
    await syncPool(fakeRpc([next], 11n), POOL, 1n, { prior: s });
    expect(s.events).toEqual([...events, next]);
    expect(s.lastBlock).toBe(11n);
  });
  it('preserves the prior mirror when the head lookup fails before a rewind', async () => {
    const events = [foreignDeposit(1, 3n), foreignDeposit(2, 9n), foreignDeposit(3, 10n)];
    const s = synced(events, 10n);
    const root = s.tree.root();
    const rpc = fakeRpc([], 10n);
    vi.spyOn(rpc, 'getBlockNumber').mockRejectedValue(new Error('offline'));
    await expect(syncPool(rpc, POOL, 1n, { prior: s, reorgDepth: 2n })).rejects.toThrow('offline');
    expect(s.events).toEqual(events);
    expect(s.tree.size).toBe(3);
    expect(s.tree.root()).toBe(root);
    expect(s.lastBlock).toBe(10n);
    expect(rpc.calls).toBe(0);
  });
  it('permits a head exactly at the rewind checkpoint without a log request', async () => {
    const first = foreignDeposit(1, 3n);
    const s = synced([first, foreignDeposit(2, 9n), foreignDeposit(3, 10n)], 10n);
    const rpc = fakeRpc([], 8n);
    expect(await syncPool(rpc, POOL, 1n, { prior: s, reorgDepth: 2n })).toBe(s);
    expect(s.events).toEqual([first]);
    expect(s.tree.root()).toBe(first.commitment);
    expect(s.lastBlock).toBe(8n);
    expect(rpc.calls).toBe(0);
  });
  it('re-fetches the canonical suffix when the head is within rewind depth', async () => {
    const first = foreignDeposit(1, 3n);
    const replacement = foreignDeposit(4, 9n);
    const s = synced([first, foreignDeposit(2, 9n), foreignDeposit(3, 10n)], 10n);
    const rpc = fakeRpc([replacement], 9n);
    await syncPool(rpc, POOL, 1n, { prior: s, reorgDepth: 2n });
    expect(s.events).toEqual([first, replacement]);
    expect(s.tree.leaf(1)).toBe(replacement.commitment);
    expect(s.lastBlock).toBe(9n);
    expect(rpc.calls).toBe(1);
  });
  it('allows an unchanged head and a fresh mirror before deployment', async () => {
    const event = foreignDeposit(1, 3n);
    const s = synced([event], 10n);
    const same = fakeRpc([], 10n);
    expect(await syncPool(same, POOL, 1n, { prior: s })).toBe(s);
    expect(s.events).toEqual([event]);
    expect(s.lastBlock).toBe(10n);
    expect(same.calls).toBe(0);
    const early = fakeRpc([], 5n);
    const fresh = await syncPool(early, POOL, 10n);
    expect(fresh.events).toEqual([]);
    expect(fresh.lastBlock).toBe(9n);
    expect(early.calls).toBe(0);
  });
  it.each(['rewind', 'rebuild', 'advance'] as const)('rejects stale logs after concurrent mirror %s and permits a fresh retry', async (change) => {
    const first = foreignDeposit(1, 3n);
    const second = foreignDeposit(2, 4n);
    const replacement = foreignDeposit(3, 4n);
    const concurrent = foreignDeposit(4, 5n);
    const next = foreignDeposit(5, 6n);
    const s = synced([first, second], 4n);
    const rpc = fakeRpc([], 6n);
    const logs = vi.spyOn(rpc, 'getPoolEvents').mockImplementation(async () => {
      await Promise.resolve();
      if (change === 'rewind') s.rollbackTo(2n);
      else if (change === 'rebuild') {
        s.rollbackTo(3n);
        s.append([replacement], 4n);
      } else s.append([concurrent], 5n);
      return change === 'advance' ? [] : [next];
    });
    await expect(syncPool(rpc, POOL, 1n, { prior: s })).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
    expect(logs).toHaveBeenCalledTimes(1);
    const retained = change === 'rewind' ? [] : change === 'rebuild' ? [first, replacement] : [first, second, concurrent];
    expect(s.lastBlock).toBe(change === 'rewind' ? 2n : change === 'rebuild' ? 4n : 5n);
    expect(s.events).toEqual(retained);
    expect(s.tree.size).toBe(retained.length);
    expect(s.tree.root()).toBe(synced(retained, s.lastBlock).tree.root());
    const canonical = change === 'rewind' ? [first, replacement, next] : [next];
    await expect(syncPool(fakeRpc(canonical, 6n), POOL, 1n, { prior: s })).resolves.toBe(s);
    expect(s.events).toEqual([...retained, ...canonical]);
    expect(s.lastBlock).toBe(6n);
    expect(s.tree.root()).toBe(synced([...retained, ...canonical], 6n).tree.root());
  });
  it('rejects wrong chain, other pool, bad range', async () => {
    await expect(syncPool(fakeRpc([], 1n, 1), POOL, 1n)).rejects.toMatchObject({ code: 'WRONG_CHAIN' });
    const s = await syncPool(fakeRpc([], 1n), POOL, 1n);
    await expect(syncPool(fakeRpc([], 1n), '0x1000000000000000000000000000000000000002', 1n, { prior: s })).rejects.toThrow(/another pool/);
    await expect(syncPool(fakeRpc([], 1n), POOL, 1n, { maxRange: 0n })).rejects.toThrow(/maxRange/);
  });
  it('append refuses events at or below the synced block', () => {
    const s = synced([foreignDeposit(1, 3n)], 3n);
    expect(() => s.append([foreignDeposit(2, 3n)], 4n)).toThrow(/below/);
    expect(new SyncedPool(31337, POOL, 5n).lastBlock).toBe(4n);
  });
  it.each([
    ['deposit above range', foreignDeposit(3, 6n)],
    ['withdrawal above range', wd(55n, 1n, 9n, 6n)],
    ['invalid deposit leaf', { ...foreignDeposit(3, 5n), commitment: SNARK_SCALAR_FIELD }],
    ['invalid withdrawal leaf', wd(55n, 1n, -1n, 5n)],
  ] as const)('rejects %s without changing the mirror and allows a clean retry', (_name, invalid) => {
    const initial = foreignDeposit(1, 3n);
    const next = foreignDeposit(2, 4n);
    const s = synced([initial], 3n);
    const root = s.tree.root();
    expect(() => s.append([invalid, next], 5n)).toThrow(PoolSdkError);
    expect(s.lastBlock).toBe(3n);
    expect(s.events).toEqual([initial]);
    expect(s.tree.size).toBe(1);
    expect(s.tree.root()).toBe(root);
    s.append([next], 5n);
    expect(s.events).toEqual([initial, next]);
    expect(s.tree.size).toBe(2);
    expect(s.tree.leaf(1)).toBe(next.commitment);
    expect(s.lastBlock).toBe(5n);
  });
  it('rejects a batch beyond tree capacity before inserting its first leaf', () => {
    const initial = foreignDeposit(1, 3n);
    const s = synced([initial], 3n);
    const root = s.tree.root();
    const size = vi.spyOn(s.tree, 'size', 'get').mockReturnValue(2 ** MAX_TREE_DEPTH - 1);
    try {
      expect(() => s.append([foreignDeposit(2, 4n), wd(55n, 1n, 9n, 5n)], 5n)).toThrow(PoolSdkError);
    } finally {
      size.mockRestore();
    }
    expect(s.lastBlock).toBe(3n);
    expect(s.events).toEqual([initial]);
    expect(s.tree.size).toBe(1);
    expect(s.tree.root()).toBe(root);
  });
  it.each([
    -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1,
    // Mixed bigint/number subtraction in the sort comparator would otherwise throw a TypeError.
    3n as unknown as number, '3' as unknown as number,
  ])('rejects invalid log index %s before mutation', (logIndex) => {
    const initial = foreignDeposit(1, 3n);
    const next = foreignDeposit(2, 4n);
    const s = synced([initial], 3n);
    const root = s.tree.root();
    expect(() => s.append([{ ...foreignDeposit(3, 5n), logIndex }, next], 5n)).toThrow(PoolSdkError);
    expect(s.events).toEqual([initial]);
    expect(s.tree.size).toBe(1);
    expect(s.tree.root()).toBe(root);
    expect(s.lastBlock).toBe(3n);
    s.append([next], 5n);
    expect(s.events).toEqual([initial, next]);
    expect(s.tree.size).toBe(2);
  });
  it.each([
    ['identical leaf', [foreignDeposit(3, 5n), foreignDeposit(3, 5n)]],
    ['conflicting kinds', [foreignDeposit(3, 5n), wd(55n, 1n, 9n, 5n, 3)]],
    ['non-leaf', [
      { ...foreignDeposit(3, 5n), kind: 'ragequit' as const },
      { ...foreignDeposit(3, 5n), kind: 'ragequit' as const },
    ]],
  ] as const)('rejects duplicate block/log position (%s) before mutation', (_name, duplicates) => {
    const initial = foreignDeposit(1, 3n);
    const next = foreignDeposit(2, 4n);
    const s = synced([initial], 3n);
    const root = s.tree.root();
    expect(() => s.append([...duplicates, next], 5n)).toThrow(PoolSdkError);
    expect(s.events).toEqual([initial]);
    expect(s.tree.size).toBe(1);
    expect(s.tree.root()).toBe(root);
    expect(s.lastBlock).toBe(3n);
    s.append([next], 5n);
    expect(s.events).toEqual([initial, next]);
    expect(s.tree.size).toBe(2);
  });
  it.each([
    ['number block at a bigint duplicate position', [
      { ...foreignDeposit(3, 5n), kind: 'ragequit' as const, logIndex: 0 },
      { ...foreignDeposit(3, 5n), kind: 'ragequit' as const, logIndex: 0, blockNumber: 5 as unknown as bigint },
    ]],
    ['number block alone', [{ ...foreignDeposit(3, 5n), blockNumber: 5 as unknown as bigint }]],
    ['unreduced ragequit value', [{ ...foreignDeposit(3, 5n), kind: 'ragequit' as const, value: SNARK_SCALAR_FIELD }]],
    ['unreduced ragequit label', [{ ...foreignDeposit(3, 5n), kind: 'ragequit' as const, label: SNARK_SCALAR_FIELD }]],
    ['unreduced ragequit commitment', [{ ...foreignDeposit(3, 5n), kind: 'ragequit' as const, commitment: SNARK_SCALAR_FIELD }]],
  ] as const)('rejects a malformed event (%s) before mutation', (_name, bad) => {
    const initial = foreignDeposit(1, 3n);
    const next = foreignDeposit(2, 4n);
    const s = synced([initial], 3n);
    const root = s.tree.root();
    expect(() => s.append([...bad, next], 5n)).toThrow(PoolSdkError);
    expect(s.events).toEqual([initial]);
    expect(s.tree.root()).toBe(root);
    expect(s.lastBlock).toBe(3n);
  });
  it.each([5, '5', undefined])('rejects a non-bigint end block %s before mutation', (toBlock) => {
    const initial = foreignDeposit(1, 3n);
    const s = synced([initial], 3n);
    expect(() => s.append([foreignDeposit(2, 4n)], toBlock as unknown as bigint)).toThrow(PoolSdkError);
    expect(s.events).toEqual([initial]);
    expect(s.lastBlock).toBe(3n);
  });
  it('rejects a bigint log index in a shared block as INVALID_INPUT, not a comparator TypeError', () => {
    const s = synced([], 3n);
    const a = { ...foreignDeposit(1, 4n), logIndex: 2n as unknown as number };
    const b = foreignDeposit(2, 4n);
    expect(() => s.append([a, b], 4n)).toThrow(PoolSdkError);
    expect(s.events).toEqual([]);
  });
  it.each([
    ['sparse hole', (e: PoolEvt): PoolEvt[] => { const batch: PoolEvt[] = [e]; batch.length = 2; return batch; }],
    ['null entry', (e: PoolEvt): PoolEvt[] => [e, null as unknown as PoolEvt]],
    ['primitive entry', (e: PoolEvt): PoolEvt[] => [e, 7 as unknown as PoolEvt]],
  ] as const)('rejects a batch with a %s as INVALID_INPUT before mutation', (_name, make) => {
    const initial = foreignDeposit(1, 3n);
    const s = synced([initial], 3n);
    expect(() => s.append(make(foreignDeposit(2, 4n)), 4n)).toThrow(PoolSdkError);
    expect(s.events).toEqual([initial]);
    expect(s.lastBlock).toBe(3n);
  });
  it('rejects a non-array batch as INVALID_INPUT', () => {
    const s = synced([], 3n);
    expect(() => s.append({} as unknown as PoolEvt[], 4n)).toThrow(PoolSdkError);
  });
  it('allows distinct positions in the same block and reused log indexes in different blocks', () => {
    const first = foreignDeposit(1, 4n);
    const second = foreignDeposit(2, 4n);
    const third = wd(55n, 1n, 9n, 5n, 1);
    const s = synced([third, second, first], 5n);
    expect(s.events).toEqual([first, second, third]);
    expect(s.tree.size).toBe(3);
    expect(s.tree.leaf(0)).toBe(first.commitment);
    expect(s.tree.leaf(1)).toBe(second.commitment);
    expect(s.tree.leaf(2)).toBe(third.newCommitment);
  });
  it('retains deposit values independently of caller mutation and rollback', () => {
    const event = { ...foreignDeposit(1, 3n) };
    const original = { ...event };
    const s = synced([event], 4n);
    const root = s.tree.root();
    event.commitment = 9n;
    event.value = 1n;
    s.rollbackTo(3n);
    expect(s.deposits).toEqual([original]);
    expect(s.tree.root()).toBe(root);
    expect(s.lastBlock).toBe(3n);
  });
  it('retains withdrawal leaf and spent classification independently of caller mutation', () => {
    const event = { ...wd(55n, 1n, 9n, 4n) };
    const original = { ...event };
    const s = synced([foreignDeposit(1, 3n), event], 5n);
    const root = s.tree.root();
    event.spentNullifier = 56n;
    event.newCommitment = 10n;
    expect(s.isSpent(55n)).toBe(true);
    expect(s.isSpent(56n)).toBe(false);
    s.rollbackTo(4n);
    expect(s.withdrawals).toEqual([original]);
    expect(s.tree.root()).toBe(root);
  });
  it('retains ragequit history independently of caller mutation', () => {
    const deposit = foreignDeposit(1, 3n);
    const event = { ...deposit, kind: 'ragequit' as const, blockNumber: 4n };
    const original = { ...event };
    const s = synced([deposit, event], 5n);
    event.commitment = 9n;
    event.blockNumber = 6n;
    s.rollbackTo(4n);
    expect(s.ragequits).toEqual([original]);
    expect(s.tree.root()).toBe(deposit.commitment);
  });
  it('isSpent / leafIndexOf', () => {
    const s = synced([foreignDeposit(1, 3n), wd(55n, 1n, 9n, 4n)], 4n);
    expect(s.isSpent(55n)).toBe(true);
    expect(s.isSpent(56n)).toBe(false);
    expect(s.leafIndexOf(9n)).toBe(1);
  });
});

describe('viemPoolRpc', () => {
  it('maps logs', async () => {
    const tx = `0x${'cd'.repeat(32)}` as const;
    const seenBlockOpts: unknown[] = [];
    const client = {
      getChainId: () => Promise.resolve(31337),
      getBlockNumber: (opts?: unknown) => {
        seenBlockOpts.push(opts);
        return Promise.resolve(5n);
      },
      getLogs: () =>
        Promise.resolve([
          { eventName: 'Deposited', blockNumber: 1n, logIndex: 0, transactionHash: tx, args: { depositor: A1, commitment: 1n, label: 2n, value: 3n, precommitment: 4n } },
          { eventName: 'Withdrawn', blockNumber: 2n, logIndex: 1, transactionHash: tx, args: { recipient: A1, value: 3n, relayerFee: 0n, spentNullifier: 8n, newCommitment: 9n, aspPublisher: A1, aspRoot: 0n } },
          { eventName: 'Ragequit', blockNumber: 3n, logIndex: 2, transactionHash: tx, args: { depositor: A1, commitment: 1n, label: 2n, value: 3n } },
        ]),
      readContract: () => Promise.resolve(true),
    };
    const rpc = viemPoolRpc(client as never);
    expect(await rpc.getChainId()).toBe(31337);
    expect(await rpc.getBlockNumber()).toBe(5n);
    expect(seenBlockOpts).toEqual([{ cacheTime: 0 }]);
    const ev = await rpc.getPoolEvents({ pool: POOL, fromBlock: 0n, toBlock: 5n });
    expect(ev.map((e) => e.kind)).toEqual(['deposit', 'withdraw', 'ragequit']);
    expect(await rpc.isKnownRoot(POOL, 1n)).toBe(true);
  });
});

describe('recoverNotes', () => {
  it('recovers deposits and change chains after wiping local state', () => {
    const d0 = dep(withSeed, 0, 1000n, 77n, 2n);
    const n0 = deriveNoteSecrets(withSeed, 31337, POOL, 0);
    // partial withdrawal of 300 -> change note index 1 (value 700)
    const pre1 = precommitment(deriveNoteSecrets(withSeed, 31337, POOL, 1));
    const change1 = commitment(700n, 77n, pre1);
    // second withdrawal of the change note, full (700) -> zero-value change at index 2
    const n1 = deriveNoteSecrets(withSeed, 31337, POOL, 1);
    const pre2 = precommitment(deriveNoteSecrets(withSeed, 31337, POOL, 2));
    const change2 = commitment(0n, 77n, pre2);
    const d3 = dep(withSeed, 3, 50n, 88n, 7n);
    const rq = { kind: 'ragequit' as const, blockNumber: 8n, logIndex: 0, txHash: d3.txHash, depositor: A1, commitment: d3.commitment, label: 88n, value: 50n };
    const s = synced([foreignDeposit(1, 1n), d0, wd(nullifierHash(n0.nullifier), 300n, change1, 4n), wd(nullifierHash(n1.nullifier), 700n, change2, 5n), d3, rq, dep(withOther, 0, 5n, 1n, 6n)], 9n);
    const r = recoverNotes(withSeed, s, 10);
    expect(r.notes.map((n) => [n.index, n.value, n.spent])).toEqual([
      [0, 1000n, true],
      [3, 50n, true],
      [1, 700n, true],
    ]);
    expect(r.nextIndex).toBe(4);
    expect(r.notes[0]?.leafIndex).toBe(1);
    expect(noteCommitment(r.notes[2] as never)).toBe(change1);
    expect(recoverNotes(withOther, s, 10).notes.length).toBe(1);
  });
  it('unspent note, empty chain, bad arg', () => {
    const d0 = dep(withSeed, 0, 10n, 5n, 2n);
    const r = recoverNotes(withSeed, synced([d0], 2n), 3);
    expect(r.notes[0]?.spent).toBe(false);
    expect(recoverNotes(withSeed, synced([], 1n), 3)).toEqual({ notes: [], nextIndex: 0 });
    expect(() => recoverNotes(withSeed, synced([], 1n), 0)).toThrow(PoolSdkError);
  });
  it('withdrawal larger than note is ignored; change not derivable stays unfound', () => {
    const d0 = dep(withSeed, 0, 10n, 5n, 2n);
    const n0 = deriveNoteSecrets(withSeed, 31337, POOL, 0);
    const s1 = synced([d0, wd(nullifierHash(n0.nullifier), 11n, 5n, 3n)], 3n);
    expect(recoverNotes(withSeed, s1, 3).notes.length).toBe(1);
    const s2 = synced([d0, wd(nullifierHash(n0.nullifier), 4n, 5n, 3n)], 3n);
    expect(recoverNotes(withSeed, s2, 3).notes.length).toBe(1);
  });
});

describe('crowd', () => {
  it('counts deposits in the window with enough value', () => {
    const evts: PoolEvt[] = [];
    for (let i = 0; i < 12; i++) evts.push(foreignDeposit(i, BigInt(100 + i)));
    evts.push(foreignDeposit(99, 10n));
    const s = synced(evts, 120n);
    expect(estimatePoolCrowd(s, 100n, 12 * 200).deposits).toBe(13);
    expect(estimatePoolCrowd(s, 100n, 12 * 30).deposits).toBe(12);
    expect(estimatePoolCrowd(s, 101n, 12 * 30).label).toBe('none');
    expect(estimatePoolCrowd(synced([foreignDeposit(1, 5n)], 6n), 1n, 100, { blockTimeSec: 1 }).label).toBe('tiny');
    expect(estimatePoolCrowd(s, 100n, 12 * 100).label).toBe('small');
    const big: PoolEvt[] = [];
    for (let i = 0; i < 60; i++) big.push(foreignDeposit(i, 5n));
    expect(estimatePoolCrowd(synced(big, 6n), 1n, 600).label).toBe('larger');
    expect(estimatePoolCrowd(s, 1n, -5).deposits).toBe(0);
  });
});
