import { getAddress, type Address, type Hex, type PublicClient } from 'viem';
import { poolAbi } from './abi.js';
import { assertPoolChain } from './chain.js';
import { fail } from './errors.js';
import { MAX_TREE_DEPTH, assertField } from './field.js';
import { PoolTree } from './tree.js';

interface EvtBase {
  readonly blockNumber: bigint;
  readonly logIndex: number;
  readonly txHash: Hex;
}

/** `Deposited` event. */
export interface DepositEvt extends EvtBase {
  readonly kind: 'deposit';
  readonly depositor: Address;
  readonly commitment: bigint;
  readonly label: bigint;
  readonly value: bigint;
  readonly precommitment: bigint;
}

/** `Withdrawn` event. */
export interface WithdrawEvt extends EvtBase {
  readonly kind: 'withdraw';
  readonly recipient: Address;
  readonly value: bigint;
  readonly relayerFee: bigint;
  readonly spentNullifier: bigint;
  readonly newCommitment: bigint;
  readonly aspPublisher: Address;
  readonly aspRoot: bigint;
}

/** `Ragequit` event. */
export interface RagequitEvt extends EvtBase {
  readonly kind: 'ragequit';
  readonly depositor: Address;
  readonly commitment: bigint;
  readonly label: bigint;
  readonly value: bigint;
}

/** Any pool event the SDK consumes. */
export type PoolEvt = DepositEvt | WithdrawEvt | RagequitEvt;

/** Narrow RPC surface the SDK needs (keeps the SDK testable and transport-agnostic). */
export interface PoolRpc {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  /** All pool events with `fromBlock <= block <= toBlock`, any order. */
  getPoolEvents(a: { pool: Address; fromBlock: bigint; toBlock: bigint }): Promise<PoolEvt[]>;
  isKnownRoot(pool: Address, root: bigint): Promise<boolean>;
}

/** Adapts a viem `PublicClient` to {@link PoolRpc}. */
export function viemPoolRpc(client: Pick<PublicClient, 'getChainId' | 'getBlockNumber' | 'getLogs' | 'readContract'>): PoolRpc {
  return {
    getChainId: () => client.getChainId(),
    // Bypass viem's default 4s blockNumber cache so post-tx syncPool / assertRootMatches never reads a stale head.
    getBlockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
    async getPoolEvents({ pool, fromBlock, toBlock }) {
      const logs = await client.getLogs({
        address: pool,
        events: poolAbi.filter((x) => x.type === 'event'),
        fromBlock,
        toBlock,
        strict: true,
      });
      const out: PoolEvt[] = [];
      for (const l of logs) {
        const base = { blockNumber: l.blockNumber, logIndex: l.logIndex, txHash: l.transactionHash };
        if (l.eventName === 'Deposited') {
          const a = l.args;
          out.push({ kind: 'deposit', ...base, depositor: getAddress(a.depositor), commitment: a.commitment, label: a.label, value: a.value, precommitment: a.precommitment });
        } else if (l.eventName === 'Withdrawn') {
          const a = l.args;
          out.push({ kind: 'withdraw', ...base, recipient: getAddress(a.recipient), value: a.value, relayerFee: a.relayerFee, spentNullifier: a.spentNullifier, newCommitment: a.newCommitment, aspPublisher: getAddress(a.aspPublisher), aspRoot: a.aspRoot });
        } else {
          const a = l.args;
          out.push({ kind: 'ragequit', ...base, depositor: getAddress(a.depositor), commitment: a.commitment, label: a.label, value: a.value });
        }
      }
      return out;
    },
    isKnownRoot: (pool, root) => client.readContract({ address: pool, abi: poolAbi, functionName: 'isKnownRoot', args: [root] }),
  };
}

function order(a: PoolEvt, b: PoolEvt): number {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
  return a.logIndex - b.logIndex;
}

function eventAddress(a: unknown): Address {
  if (typeof a !== 'string') fail('INVALID_INPUT', 'invalid event address');
  try {
    return getAddress(a);
  } catch {
    return fail('INVALID_INPUT', 'invalid event address');
  }
}

/** Event-sourced mirror of one pool: ordered events, the local tree, the last synced block. */
export class SyncedPool {
  public readonly chainId: number;
  public readonly pool: Address;
  public tree = new PoolTree();
  public events: PoolEvt[] = [];
  /** Last block fully included (`fromBlock - 1` when nothing synced). */
  public lastBlock: bigint;

  public constructor(chainId: number, pool: Address, fromBlock: bigint) {
    assertPoolChain(chainId);
    this.chainId = chainId;
    this.pool = getAddress(pool);
    this.lastBlock = fromBlock - 1n;
  }

  /** Deposits, in chain order. */
  public get deposits(): DepositEvt[] {
    return this.events.filter((e): e is DepositEvt => e.kind === 'deposit');
  }

  /** Withdrawals, in chain order. */
  public get withdrawals(): WithdrawEvt[] {
    return this.events.filter((e): e is WithdrawEvt => e.kind === 'withdraw');
  }

  /** Ragequits, in chain order. */
  public get ragequits(): RagequitEvt[] {
    return this.events.filter((e): e is RagequitEvt => e.kind === 'ragequit');
  }

  /** Appends events (any order) up to `toBlock` and extends the tree. Events outside `(lastBlock, toBlock]` are refused before mutation. */
  public append(events: readonly PoolEvt[], toBlock: bigint): void {
    if (typeof toBlock !== 'bigint') fail('INVALID_INPUT', 'invalid end block');
    const batch: unknown = events;
    if (!Array.isArray(batch)) fail('INVALID_INPUT', 'invalid event batch');
    // Retain snapshots of the primitive-valued event records, not caller-owned objects. Array.from visits sparse holes
    // (map would skip them and leave undefined entries for the checks below).
    const snapshots = Array.from(events, (e: unknown) => {
      if (typeof e !== 'object' || e === null) fail('INVALID_INPUT', 'invalid event record');
      return { ...(e as PoolEvt) };
    });
    // Validate every position before sorting, so a malformed event is INVALID_INPUT, never a comparator TypeError.
    // A number blockNumber would also compare unequal to the same bigint and pass the duplicate-position check.
    for (const e of snapshots) {
      if (typeof e.blockNumber !== 'bigint') fail('INVALID_INPUT', 'invalid event block number');
      if (typeof e.logIndex !== 'number' || !Number.isSafeInteger(e.logIndex) || e.logIndex < 0) fail('INVALID_INPUT', 'invalid event log index');
    }
    const sorted = snapshots.sort(order);
    // Check the complete batch before modifying the mirror, including the tree's input guards.
    let additions = 0;
    let previous: PoolEvt | undefined;
    for (const e of sorted) {
      if (e.blockNumber <= this.lastBlock) fail('INVALID_INPUT', 'event at or below last synced block');
      if (e.blockNumber > toBlock) fail('INVALID_INPUT', 'event above requested end block');
      // A log index identifies one event within a block, regardless of transaction or event kind.
      if (previous !== undefined && previous.blockNumber === e.blockNumber && previous.logIndex === e.logIndex) fail('INVALID_INPUT', 'duplicate event position');
      previous = e;
      // FSS-1: every address comparison downstream (SP-EXIT depositor guard, settlement matching) is on checksummed
      // form; a custom PoolRpc may report lowercase addresses, so normalise them here, at the single ingress.
      const m = e as { -readonly [K in 'depositor' | 'recipient' | 'aspPublisher']?: Address };
      if (e.kind === 'deposit' || e.kind === 'ragequit') m.depositor = eventAddress(e.depositor);
      else if (e.kind === 'withdraw') {
        m.recipient = eventAddress(e.recipient);
        m.aspPublisher = eventAddress(e.aspPublisher);
      }
      if (e.kind === 'deposit' || e.kind === 'withdraw') {
        const leaf = e.kind === 'deposit' ? e.commitment : e.newCommitment;
        assertField(leaf, 'leaf');
        if (leaf === 0n) fail('INVALID_INPUT', 'zero commitment leaf');
        additions++;
      } else if (e.kind === 'ragequit') {
        // Change-index checks hash every ragequit; one unreduced value would block later withdrawals.
        assertField(e.commitment, 'ragequit commitment');
        assertField(e.label, 'ragequit label');
        assertField(e.value, 'ragequit value');
      } else {
        fail('INVALID_INPUT', 'unknown pool event kind');
      }
    }
    if (this.tree.size + additions > 2 ** MAX_TREE_DEPTH) fail('INVALID_INPUT', 'tree full');
    for (const e of sorted) {
      if (e.kind === 'deposit') this.tree.insert(e.commitment);
      else if (e.kind === 'withdraw') this.tree.insert(e.newCommitment);
      this.events.push(e);
    }
    if (toBlock > this.lastBlock) this.lastBlock = toBlock;
  }

  /** Drops every event above `block` and rebuilds the tree (reorg handling). */
  public rollbackTo(block: bigint): void {
    const keep = this.events.filter((e) => e.blockNumber <= block);
    this.events = [];
    this.tree = new PoolTree();
    for (const e of keep) {
      if (e.kind === 'deposit') this.tree.insert(e.commitment);
      else if (e.kind === 'withdraw') this.tree.insert(e.newCommitment);
      this.events.push(e);
    }
    if (this.lastBlock > block) this.lastBlock = block;
  }

  /** Leaf index of a commitment, or -1. */
  public leafIndexOf(commitmentValue: bigint): number {
    return this.tree.indexOf(commitmentValue);
  }

  /** True if some `Withdrawn` spent this nullifier hash. */
  public isSpent(nullifierHashValue: bigint): boolean {
    return this.events.some((e) => e.kind === 'withdraw' && e.spentNullifier === nullifierHashValue);
  }
}

/** Options for {@link syncPool}. */
export interface SyncOptions {
  /** Resume from this mirror instead of starting over. */
  readonly prior?: SyncedPool;
  /** Re-fetch this many blocks behind `prior.lastBlock` (reorg depth; use the chain's `finalityDepth`). Default 0. */
  readonly reorgDepth?: bigint;
  /** Maximum block span of one log request. Default 1000. */
  readonly maxRange?: bigint;
}

/**
 * Syncs the pool's events into a local tree.
 *
 * @param rpc RPC adapter.
 * @param pool Pool address.
 * @param fromBlock Deployment block (ignored when `opts.prior` is given).
 * @throws PoolSdkError `WRONG_CHAIN` if the RPC reports a non-testnet chain, or `RPC_BEHIND` if the RPC head is below checkpoint.
 * @security The RPC sees the pool address and the block ranges queried (N5); it does not see notes or seeds.
 */
const activeSyncs = new WeakSet<SyncedPool>();

export async function syncPool(rpc: PoolRpc, pool: Address, fromBlock: bigint, opts: SyncOptions = {}): Promise<SyncedPool> {
  const depth = opts.reorgDepth ?? 0n;
  if (typeof depth !== 'bigint' || depth < 0n) fail('INVALID_INPUT', 'reorgDepth must be >= 0');
  const prior = opts.prior;
  const priorSnap =
    prior === undefined
      ? undefined
      : { lastBlock: prior.lastBlock, tree: prior.tree, eventsLen: prior.events.length };
  if (prior !== undefined) {
    if (activeSyncs.has(prior)) fail('ROOT_MISMATCH', 'sync already in progress for this pool mirror');
    activeSyncs.add(prior);
  }
  try {
    const chainId = await rpc.getChainId();
    assertPoolChain(chainId);
    const maxRange = opts.maxRange ?? 1000n;
    if (maxRange < 1n) fail('INVALID_INPUT', 'maxRange must be >= 1');
    const st = prior ?? new SyncedPool(chainId, pool, fromBlock);
    if (st.chainId !== chainId || st.pool !== getAddress(pool)) fail('INVALID_INPUT', 'prior state is for another pool');
    const head = await rpc.getBlockNumber();
    let checkpoint = st.lastBlock;
    if (priorSnap !== undefined) {
      if (st.lastBlock !== priorSnap.lastBlock || st.tree !== priorSnap.tree || st.events.length !== priorSnap.eventsLen) {
        fail('ROOT_MISMATCH', 'recovery mirror changed during sync initialization');
      }
      const back = st.lastBlock - depth;
      checkpoint = depth > 0n ? (back < 0n ? -1n : back) : st.lastBlock;
      // Do not report a mirror ahead of the observed head as synchronized, or rewind on a failed head lookup. A head below
      // the checkpoint is a provider that has not seen blocks the mirror already holds: retryable, not a root mismatch.
      if (head < checkpoint) fail('RPC_BEHIND', 'the RPC reports a head behind the synced mirror (lagging or misreporting provider); retry or use another RPC');
    }
    if (priorSnap !== undefined && depth > 0n) {
      const staged = new SyncedPool(st.chainId, st.pool, 0n);
      staged.lastBlock = st.lastBlock;
      staged.events = [...st.events];
      staged.rollbackTo(checkpoint);
      let start = staged.lastBlock + 1n;
      while (start <= head) {
        const end = start + maxRange - 1n > head ? head : start + maxRange - 1n;
        const evts = await rpc.getPoolEvents({ pool: st.pool, fromBlock: start, toBlock: end });
        if (st.lastBlock !== priorSnap.lastBlock || st.tree !== priorSnap.tree || st.events.length !== priorSnap.eventsLen) {
          fail('ROOT_MISMATCH', 'recovery mirror changed during log request');
        }
        staged.append(evts, end);
        start = end + 1n;
      }
      st.tree = staged.tree;
      st.events = staged.events;
      st.lastBlock = staged.lastBlock;
    } else {
      let start = st.lastBlock + 1n;
      while (start <= head) {
        const end = start + maxRange - 1n > head ? head : start + maxRange - 1n;
        const tree = st.tree;
        const evts = await rpc.getPoolEvents({ pool: st.pool, fromBlock: start, toBlock: end });
        // A concurrent rewind or advancement invalidates the range we requested.
        if (st.lastBlock !== start - 1n || st.tree !== tree) fail('ROOT_MISMATCH', 'recovery mirror changed during log request');
        st.append(evts, end);
        start = end + 1n;
      }
    }
    return st;
  } finally {
    if (prior !== undefined) activeSyncs.delete(prior);
  }
}

/**
 * Checks that the RPC reports the mirror's chain and that the pool still accepts the local root (SP-SDK-4).
 *
 * @throws PoolSdkError `WRONG_CHAIN`, `RPC_BEHIND` (the pool does not know the root and the RPC head is below the mirror's
 *   last block, so a lagging provider cannot know it yet) or `ROOT_MISMATCH`.
 * @security Run before proving: proving against a stale or forked tree wastes a proof and may leak timing.
 */
export async function assertRootMatches(rpc: PoolRpc, st: SyncedPool): Promise<void> {
  const chainId = await rpc.getChainId();
  assertPoolChain(chainId);
  if (chainId !== st.chainId) fail('WRONG_CHAIN', 'RPC chain differs from recovery mirror');
  const root = st.tree.root();
  if ((await rpc.isKnownRoot(st.pool, root)) !== true) {
    // Only classifies the refusal: an unknown root is never accepted. A head that cannot be read proves no lag.
    // Promise.resolve().then also catches a synchronous throw or non-promise from a non-conforming PoolRpc.
    const head = await Promise.resolve().then(() => rpc.getBlockNumber()).catch(() => undefined);
    if (typeof head === 'bigint' && head < st.lastBlock) fail('RPC_BEHIND', 'the RPC reports a head behind the synced mirror (lagging or misreporting provider); retry or use another RPC');
    fail('ROOT_MISMATCH', 'local tree root is not known to the pool');
  }
  if (st.tree.root() !== root) fail('ROOT_MISMATCH', 'local tree changed during root check');
}
