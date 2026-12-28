import {
  CHAINS,
  ChainAdapterError,
  ghostPayRouterAbi,
  grossForNet,
  type Address,
  type ChainConfig,
  type Hex,
  type RpcLog,
  type ScanCursor,
} from '@ghostpay/chain-adapters';
import { encodeMetaAddress, generateKeySet, parseMetadata, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { decodeAbiParameters, encodeAbiParameters, encodeFunctionData } from 'viem/utils';
import { describe, expect, it, vi } from 'vitest';
import { makeLog, TOKEN_84532 } from '../test/announcements';
import { FAKE_ANNOUNCER, FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { InlineWorker } from '../test/inlineWorker';
import { chainWithLogs } from '../test/mockChain';
import { mockRpc } from '../test/mockRpc';
import { recordFromObservedMatch } from './reconciliationLedger';
import { ReconciliationVault } from './reconciliationVault';
import {
  assertServesChain,
  checkpointKeyId,
  maxSecondaryLagBlocks,
  runScan,
  type CheckpointStore,
  type ScanMatch,
  type ScanProgress,
} from './scanClient';

const baseChain = CHAINS.find((c) => c.chainId === 84532) as ChainConfig;
const manifest = fakeManifest(84532);
const PAYER = '0x2222222222222222222222222222222222222222' as Address;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const canonicalHash = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const foreignHash = (n: number): Hex => `0x${(n + 9_000_000).toString(16).padStart(64, '0')}`;

interface ChainOptions {
  readonly chainId?: number;
  readonly head: number;
  readonly logs: readonly RpcLog[];
  readonly hashOf?: (n: number) => Hex;
  readonly onMethod?: (method: string, params: readonly unknown[]) => unknown;
}

function makeChainRpc(opts: ChainOptions) {
  const chainId = opts.chainId ?? 84532;
  const hashOf = opts.hashOf ?? canonicalHash;
  const adjusted = opts.logs.map((log) => ({ ...log, logIndex: `0x${(BigInt(log.logIndex) + 100n).toString(16)}` }));
  const transfers: RpcLog[] = adjusted.flatMap((log) => {
    const sender = log.topics?.[3];
    const recipient = log.topics?.[2];
    if (sender?.toLowerCase() !== `0x${FAKE_ROUTER.slice(2).toLowerCase().padStart(64, '0')}` || recipient === undefined) return [];
    const [, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], log.data as Hex);
    const parsed = parseMetadata(metadata);
    if (parsed.kind !== 'erc20') return [];
    return [{
      address: TOKEN_84532,
      blockNumber: log.blockNumber,
      topics: [TRANSFER_TOPIC, `0x${PAYER.slice(2).padStart(64, '0')}`, recipient],
      data: encodeAbiParameters([{ type: 'uint256' }], [parsed.netAmount]),
      blockHash: log.blockHash,
      ...(log.transactionHash === undefined ? {} : { transactionHash: log.transactionHash }),
      logIndex: `0x${(Number(BigInt(log.logIndex)) - 1).toString(16)}`,
    }];
  });
  return mockRpc(chainId, (method, params) => {
    const override = opts.onMethod?.(method, params);
    if (override !== undefined) return override;
    if (method === 'eth_chainId') return `0x${chainId.toString(16)}`;
    if (method === 'eth_blockNumber') return `0x${opts.head.toString(16)}`;
    if (method === 'eth_getBlockByNumber') {
      const n = Number(params[0]);
      if (n > opts.head) return null;
      return { hash: hashOf(n), parentHash: hashOf(Math.max(0, n - 1)), number: `0x${n.toString(16)}` };
    }
    if (method === 'eth_getLogs') {
      const f = params[0] as { address?: string; fromBlock: bigint; toBlock: bigint; topics?: readonly (string | null)[] };
      const src = f.address?.toLowerCase() === TOKEN_84532.toLowerCase() ? transfers : adjusted;
      const caller = f.topics?.[3];
      return src.filter((l) => BigInt(l.blockNumber) >= f.fromBlock && BigInt(l.blockNumber) <= f.toBlock && (caller == null || l.topics[3] === caller));
    }
    if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') {
      const log = adjusted.find((x) => x.transactionHash?.toLowerCase() === String(params[0]).toLowerCase());
      if (log === undefined) return null;
      const [ephemeral, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], log.data as Hex);
      const parsed = parseMetadata(metadata);
      if (parsed.kind !== 'erc20') throw new Error('fixture requires ERC20');
      const stealth: Address = `0x${log.topics[2]!.slice(-40)}`;
      const common = { to: FAKE_ROUTER, from: PAYER, blockHash: log.blockHash, blockNumber: log.blockNumber };
      if (method === 'eth_getTransactionReceipt') {
        return {
          ...common,
          status: '0x1',
          transactionHash: log.transactionHash,
          logs: [...transfers.filter((t) => t.transactionHash === log.transactionHash), log],
        };
      }
      return {
        ...common,
        hash: log.transactionHash,
        value: '0x0',
        input: encodeFunctionData({
          abi: ghostPayRouterAbi,
          functionName: 'payERC20',
          args: [parsed.token, stealth, grossForNet(parsed.netAmount), parsed.netAmount, 9999999999n, ephemeral, metadata],
        }),
      };
    }
    if (method === 'eth_call' || method === 'eth_getBalance') return '0x0';
    throw new Error(`unexpected ${method}`);
  });
}

function makeSeller() {
  const keys = generateKeySet();
  const spendingPublicKeyHex = hexOf(keys.spendingPublicKey);
  const viewingPublicKeyHex = hexOf(keys.viewingPublicKey);
  const keyId = checkpointKeyId(spendingPublicKeyHex, viewingPublicKeyHex);
  const metaAddress = encodeMetaAddress(keys);
  return { keys, spendingPublicKeyHex, viewingPublicKeyHex, keyId, metaAddress };
}

function memoryCheckpoints() {
  const saved: ScanCursor[] = [];
  let current: ScanCursor | undefined;
  const clear = vi.fn(() => { current = undefined; });
  const save = vi.fn((_c: number, _k: string, cursor: ScanCursor) => {
    current = cursor;
    saved.push(cursor);
  });
  const store: CheckpointStore = {
    load: () => current,
    save,
    clear,
  };
  return { store, saved, save, clear, current: () => current };
}

async function openVaultWithVerifiedMatch(seller: ReturnType<typeof makeSeller>, match: ScanMatch) {
  const data = new Map<string, string>();
  const vault = new ReconciliationVault(
    {
      read: (key) => Promise.resolve(data.get(key) ?? null),
      compareAndSwap: (key, expected, next, guard) => {
        guard();
        if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
        data.set(key, next);
        return Promise.resolve(true);
      },
    },
    { sellerKeyId: seller.keyId, chainId: baseChain.chainId },
    () => undefined,
  );
  await vault.unlock(unsafeRevealSecret(seller.keys.viewingSecret).slice());
  await vault.save(recordFromObservedMatch(match, seller.keyId));
  return vault;
}

describe('HD-1 & HD-2: post-page and canonical-hash chain identity verification', () => {
  // Keep the saved checkpoint anchored at block 2400 and advance both providers by 100 on resume.
  const initialHead = 2400 + baseChain.finalityDepth;
  const resumedHead = initialHead + 100;

  it('HD-1: rejects with CHAIN_MISMATCH on mid-scan chain switch without calling onReorg, onQuarantine, or invalidating saved ledger records', async () => {
    const seller = makeSeller();
    const payment = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: seller.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const cp = memoryCheckpoints();

    // First scan on Base Sepolia discovers and verifies the payment, saving a checkpoint.
    const initial = await runScan({
      chain: baseChain,
      manifest,
      client: makeChainRpc({ head: initialHead, logs: [payment.log] }),
      cursor: { nextBlock: 0n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      checkpoints: cp.store,
    });
    expect(initial.matches).toHaveLength(1);
    expect(initial.matches[0]?.receipt).toBe('verified');
    const savedCursor = cp.current();
    expect(savedCursor?.last).toBeDefined();

    const vault = await openVaultWithVerifiedMatch(seller, initial.matches[0]!);
    expect((await vault.read())[0]?.evidenceStatus).toBe('verified-at-scan');

    // Second scan resumes from savedCursor, but the RPC has silently switched to Ethereum mainnet (0x1)
    // with foreign block hashes, which causes fetchAnnouncements to observe a hash mismatch at the anchor.
    const switchedRpc = makeChainRpc({
      head: resumedHead,
      logs: [],
      hashOf: foreignHash,
      onMethod: (method) => (method === 'eth_chainId' ? '0x1' : undefined),
    });
    const onQuarantine = vi.fn();
    const onReorg = vi.fn((from: bigint, canonical: (height: bigint) => Promise<Hex>) => vault.invalidateFrom(from, [], canonical));
    const onCheckpoint = vi.fn(() => Promise.resolve());
    const progress: ScanProgress[] = [];
    const worker = new InlineWorker();
    const viewingKey = unsafeRevealSecret(seller.keys.viewingSecret).slice();
    cp.save.mockClear();
    cp.clear.mockClear();

    await expect(
      runScan({
        chain: baseChain,
        manifest,
        client: switchedRpc,
        cursor: savedCursor!,
        checkpoints: cp.store,
        spendingPublicKeyHex: seller.spendingPublicKeyHex,
        keyId: seller.keyId,
        viewingKey,
        createWorker: () => worker,
        signal: new AbortController().signal,
        onQuarantine,
        onReorg,
        onCheckpoint,
        onProgress: (p) => { progress.push(p); },
      }),
    ).rejects.toMatchObject({ code: 'CHAIN_MISMATCH', message: 'CHAIN_MISMATCH: the provider serves another chain' });

    expect(onQuarantine).not.toHaveBeenCalled();
    expect(onReorg).not.toHaveBeenCalled();
    expect(onCheckpoint).not.toHaveBeenCalled();
    expect(cp.save).not.toHaveBeenCalled();
    expect(cp.clear).not.toHaveBeenCalled();
    expect(progress.some((p) => p.caughtUp)).toBe(false);
    expect((await vault.read())[0]?.evidenceStatus).toBe('verified-at-scan');
    expect(worker.terminated).toBe(true);
    expect(viewingKey.every((b) => b === 0)).toBe(true);
    vault.lock();
  });

  it.each([
    ['wrong chain hex', '0x1'],
    ['empty hex', '0x'],
    ['non-hex string', 'mainnet'],
    ['oversized hex', `0x${'1'.repeat(17)}`],
    ['non-string response', 84532],
    ['null response', null],
  ])('HD-2: rejects an empty first scan when eth_chainId returns %s without reporting finished or saving a checkpoint', async (_label, badChainId) => {
    const seller = makeSeller();
    const cp = memoryCheckpoints();
    const progress: ScanProgress[] = [];
    const onCheckpoint = vi.fn(() => Promise.resolve());
    const worker = new InlineWorker();
    const viewingKey = unsafeRevealSecret(seller.keys.viewingSecret).slice();

    const wrongChainRpc = makeChainRpc({
      head: 500,
      logs: [],
      onMethod: (method) => (method === 'eth_chainId' ? badChainId : undefined),
    });

    await expect(
      runScan({
        chain: baseChain,
        manifest,
        client: wrongChainRpc,
        cursor: { nextBlock: 0n },
        checkpoints: cp.store,
        spendingPublicKeyHex: seller.spendingPublicKeyHex,
        keyId: seller.keyId,
        viewingKey,
        createWorker: () => worker,
        signal: new AbortController().signal,
        onCheckpoint,
        onProgress: (p) => { progress.push(p); },
      }),
    ).rejects.toMatchObject({ code: 'CHAIN_MISMATCH', message: 'CHAIN_MISMATCH: the provider serves another chain' });

    expect(progress.some((p) => p.caughtUp)).toBe(false);
    expect(cp.save).not.toHaveBeenCalled();
    expect(onCheckpoint).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(true);
    expect(viewingKey.every((b) => b === 0)).toBe(true);
  });

  it.each(['missing', 'throwing'] as const)('HD-2: a %s chain identity stops the page without publication', async (reply) => {
    const seller = makeSeller();
    const fixture = makeChainRpc({ head: 500, logs: [] });
    const failure = new Error('unexpected eth_chainId rejection');
    const client = mockRpc(84532, (method, params) => {
      if (method !== 'eth_chainId') return fixture.request(method, params);
      if (reply === 'throwing') throw failure;
      return undefined;
    });
    const cp = memoryCheckpoints();
    const worker = new InlineWorker();
    const viewingKey = unsafeRevealSecret(seller.keys.viewingSecret).slice();
    const onProgress = vi.fn();
    const onCheckpoint = vi.fn();
    const onPageMatches = vi.fn();
    const task = runScan({
      chain: baseChain, manifest, client, checkpoints: cp.store, cursor: { nextBlock: 0n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex, keyId: seller.keyId, viewingKey,
      createWorker: () => worker, signal: new AbortController().signal, onProgress, onCheckpoint, onPageMatches,
    });
    if (reply === 'throwing') await expect(task).rejects.toBe(failure);
    else await expect(task).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
    expect(client.calls.filter((call) => call.method === 'eth_chainId')).toHaveLength(1);
    expect(onProgress).not.toHaveBeenCalled();
    expect(onCheckpoint).not.toHaveBeenCalled();
    expect(onPageMatches).not.toHaveBeenCalled();
    expect(cp.save).not.toHaveBeenCalled();
    expect(cp.clear).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(true);
    expect(viewingKey.every((byte) => byte === 0)).toBe(true);
  });

  it('honors a scan view fixture’s chain identity, including overrides and failures', async () => {
    const healthy = chainWithLogs(84532, 500, []);
    await expect(assertServesChain(healthy, 84532)).resolves.toBeUndefined();
    const switched = chainWithLogs(84532, 500, [], () => '0x1');
    await expect(assertServesChain(switched, 84532)).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
    const failure = new Error('unexpected eth_chainId rejection');
    const unavailable = chainWithLogs(84532, 500, [], () => { throw failure; });
    await expect(assertServesChain(unavailable, 84532)).rejects.toBe(failure);
  });

  it('canonicalHashAt rejects a foreign-chain block hash even when getBlock returns a block during onReorg', async () => {
    const seller = makeSeller();
    const payment = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: seller.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const cp = memoryCheckpoints();

    const initial = await runScan({
      chain: baseChain,
      manifest,
      client: makeChainRpc({ head: initialHead, logs: [payment.log] }),
      cursor: { nextBlock: 0n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      checkpoints: cp.store,
    });
    const savedCursor = cp.current()!;
    const vault = await openVaultWithVerifiedMatch(seller, initial.matches[0]!);

    // Primary serves 84532 during fetchAnnouncements and post-page check, then switches to 0x1
    // right as onReorg invokes canonicalHash(120n).
    let switched = false;
    const primary = makeChainRpc({
      head: resumedHead,
      logs: [],
      hashOf: (n) => (n >= savedCursor.last!.number || switched ? foreignHash(n) : canonicalHash(n)),
      onMethod: (method) => (method === 'eth_chainId' && switched ? '0x1' : undefined),
    });

    const onReorg = vi.fn(async (from: bigint, canonical: (height: bigint) => Promise<Hex>) => {
      switched = true;
      await vault.invalidateFrom(from, [], canonical);
    });

    await expect(
      runScan({
        chain: baseChain,
        manifest,
        client: primary,
        cursor: savedCursor,
        spendingPublicKeyHex: seller.spendingPublicKeyHex,
        keyId: seller.keyId,
        viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
        createWorker: () => new InlineWorker(),
        signal: new AbortController().signal,
        onReorg,
      }),
    ).rejects.toMatchObject({ code: 'CHAIN_MISMATCH', message: 'CHAIN_MISMATCH: the provider serves another chain' });

    expect(onReorg).toHaveBeenCalledOnce();
    expect((await vault.read())[0]?.evidenceStatus).toBe('verified-at-scan');
    vault.lock();
  });

  it('canonicalHashAt rejects when the secondary provider switches chain even if both providers return a block', async () => {
    const seller = makeSeller();
    const payment = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: seller.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const cp = memoryCheckpoints();

    const initial = await runScan({
      chain: baseChain,
      manifest,
      client: makeChainRpc({ head: initialHead, logs: [payment.log] }),
      cursor: { nextBlock: 0n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      checkpoints: cp.store,
    });
    const savedCursor = cp.current()!;
    const vault = await openVaultWithVerifiedMatch(seller, initial.matches[0]!);

    let secondarySwitched = false;
    const primary = makeChainRpc({
      head: resumedHead,
      logs: [],
      hashOf: (n) => (n >= savedCursor.last!.number ? foreignHash(n) : canonicalHash(n)),
    });
    const secondary = makeChainRpc({
      head: resumedHead,
      logs: [],
      hashOf: (n) => (n >= savedCursor.last!.number ? foreignHash(n) : canonicalHash(n)),
      onMethod: (method) => (method === 'eth_chainId' && secondarySwitched ? '0x1' : undefined),
    });

    const onReorg = vi.fn(async (from: bigint, canonical: (height: bigint) => Promise<Hex>) => {
      secondarySwitched = true;
      await vault.invalidateFrom(from, [], canonical);
    });

    await expect(
      runScan({
        chain: baseChain,
        manifest,
        client: primary,
        secondaryClient: secondary,
        cursor: savedCursor,
        spendingPublicKeyHex: seller.spendingPublicKeyHex,
        keyId: seller.keyId,
        viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
        createWorker: () => new InlineWorker(),
        signal: new AbortController().signal,
        onReorg,
      }),
    ).rejects.toMatchObject({ code: 'CHAIN_MISMATCH', message: 'CHAIN_MISMATCH: the provider serves another chain' });

    expect(onReorg).toHaveBeenCalledOnce();
    expect((await vault.read())[0]?.evidenceStatus).toBe('verified-at-scan');
    vault.lock();
  });

  it('confirmRollback propagates CHAIN_MISMATCH instead of downgrading a secondary chain switch to secondary_error', async () => {
    const seller = makeSeller();
    const payment = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: seller.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const cp = memoryCheckpoints();

    const initial = await runScan({
      chain: baseChain,
      manifest,
      client: makeChainRpc({ head: initialHead, logs: [payment.log] }),
      cursor: { nextBlock: 0n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      checkpoints: cp.store,
    });
    const savedCursor = cp.current()!;
    const rollbackHeight = savedCursor.last!.number;

    // Both providers agree on the forked blocks so pageComparison passes and confirmRollback runs.
    // Once confirmRollback reads the rollback anchor block twice (pass 0 & 1), secondary switches to chain 0x1.
    let secondaryBlockReads = 0;
    let secondarySwitched = false;
    const primary = makeChainRpc({
      head: resumedHead,
      logs: [],
      hashOf: (n) => (n >= rollbackHeight ? foreignHash(n) : canonicalHash(n)),
    });
    const secondary = makeChainRpc({
      head: resumedHead,
      logs: [],
      hashOf: (n) => (n >= rollbackHeight ? foreignHash(n) : canonicalHash(n)),
      onMethod: (method, params) => {
        const blockTag = params[0];
        if (method === 'eth_getBlockByNumber') {
          const blockNum = typeof blockTag === 'bigint'
            ? blockTag
            : typeof blockTag === 'string' && /^0x[0-9a-fA-F]+$/.test(blockTag)
              ? BigInt(blockTag)
              : undefined;
          if (blockNum === rollbackHeight) {
            secondaryBlockReads += 1;
            if (secondaryBlockReads >= 2) secondarySwitched = true;
          }
        }
        if (method === 'eth_chainId' && secondarySwitched) return '0x1';
        return undefined;
      },
    });
    const onReorg = vi.fn();
    const onDiscrepancy = vi.fn();

    await expect(
      runScan({
        chain: baseChain,
        manifest,
        client: primary,
        secondaryClient: secondary,
        cursor: savedCursor,
        spendingPublicKeyHex: seller.spendingPublicKeyHex,
        keyId: seller.keyId,
        viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
        createWorker: () => new InlineWorker(),
        signal: new AbortController().signal,
        onReorg,
        onDiscrepancy,
      }),
    ).rejects.toMatchObject({ code: 'CHAIN_MISMATCH', message: 'CHAIN_MISMATCH: the provider serves another chain' });

    expect(secondaryBlockReads).toBe(2);
    expect(secondarySwitched).toBe(true);
    expect(onReorg).not.toHaveBeenCalled();
    expect(onDiscrepancy).not.toHaveBeenCalled();
    expect(initial.matches).toHaveLength(1);
  });
});

describe('C3: secondary-RPC lag tolerance decoupled from multi-thousand-block L2 finalityDepth', () => {
  it.each([
    { behind: 'secondary', lag: 900, warn: false },
    { behind: 'secondary', lag: 901, warn: true },
    { behind: 'primary', lag: 900, warn: false },
    { behind: 'primary', lag: 901, warn: false },
  ])('scans configured Base Sepolia with the $behind RPC $lag blocks behind', async ({ behind, lag, warn }) => {
    expect(baseChain).toMatchObject({ blockTimeMs: 200, finalityDepth: 10_000 });
    const seller = makeSeller();
    const primary = behind === 'primary' ? 30_000 - lag : 30_000;
    const secondary = behind === 'secondary' ? 30_000 - lag : 30_000;
    const progress: ScanProgress[] = [];
    const result = await runScan({
      chain: baseChain,
      manifest,
      client: makeChainRpc({ head: primary, logs: [] }),
      secondaryClient: makeChainRpc({ head: secondary, logs: [] }),
      cursor: { nextBlock: 29_000n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      onProgress: (p) => { progress.push(p); },
    });

    // Both directions stop at the lower tip. Only a trailing secondary can hold the scan short of the primary.
    expect(result.discrepancies).toEqual([]);
    expect(result.cursor.nextBlock).toBe(BigInt(Math.min(primary, secondary)) + 1n);
    expect(progress.at(-1)?.caughtUp).toBe(behind === 'primary');
    expect(result.secondaryLag).toEqual(warn ? { secondaryHead: BigInt(secondary), head: BigInt(primary) } : undefined);
  });

  it('flags secondaryLag on a 10,000-block finality L2 when secondary lags beyond the bounded time window (even well below 10,000 blocks)', async () => {
    const seller = makeSeller();
    const highFinalityBase: ChainConfig = { ...baseChain, finalityDepth: 10_000, blockTimeMs: 2000 }; // 3 min = 90 blocks
    const progress: ScanProgress[] = [];

    // 500 blocks behind (~16.7 minutes): well below 10_000 finalityDepth, MUST report secondaryLag.
    const stalled = await runScan({
      chain: highFinalityBase,
      manifest,
      client: makeChainRpc({ head: 30_000, logs: [] }),
      secondaryClient: makeChainRpc({ head: 29_500, logs: [] }),
      cursor: { nextBlock: 29_000n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      onProgress: (p) => { progress.push(p); },
    });
    expect(stalled.discrepancies).toEqual([]);
    expect(stalled.secondaryLag).toEqual({ secondaryHead: 29_500n, head: 30_000n });
    expect(progress.some((p) => p.caughtUp)).toBe(false);

    // Exactly at the 90-block bound -> no secondaryLag; 91 blocks behind -> secondaryLag flagged.
    const atBound = await runScan({
      chain: highFinalityBase,
      manifest,
      client: makeChainRpc({ head: 30_000, logs: [] }),
      secondaryClient: makeChainRpc({ head: 29_910, logs: [] }),
      cursor: { nextBlock: 29_500n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
    });
    expect(atBound.secondaryLag).toBeUndefined();

    const overBound = await runScan({
      chain: highFinalityBase,
      manifest,
      client: makeChainRpc({ head: 30_000, logs: [] }),
      secondaryClient: makeChainRpc({ head: 29_909, logs: [] }),
      cursor: { nextBlock: 29_500n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
    });
    expect(overBound.secondaryLag).toEqual({ secondaryHead: 29_909n, head: 30_000n });
  });

  it('never weakens lag detection on small-finality chains (e.g. finalityDepth 12)', async () => {
    const seller = makeSeller();
    const smallFinality: ChainConfig = { ...baseChain, finalityDepth: 12, blockTimeMs: 2000 };

    const over = await runScan({
      chain: smallFinality,
      manifest,
      client: makeChainRpc({ head: 1_000, logs: [] }),
      secondaryClient: makeChainRpc({ head: 987, logs: [] }),
      cursor: { nextBlock: 900n },
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
    });
    expect(over.secondaryLag).toEqual({ secondaryHead: 987n, head: 1_000n });
  });
});

describe('Cancellation & incomplete-scan safety', () => {
  // Both 5000-block page fixtures need the first page fully settled before the interruption.
  const multiPageHead = 9900 + baseChain.finalityDepth;

  it('halts immediately when aborted during post-page eth_chainId verification without saving checkpoints or reporting finished', async () => {
    const seller = makeSeller();
    const ctl = new AbortController();
    const cp = memoryCheckpoints();
    const progress: ScanProgress[] = [];
    const worker = new InlineWorker();
    const viewingKey = unsafeRevealSecret(seller.keys.viewingSecret).slice();
    let chainCheckStarted = false;
    let callsAfterAbort = 0;

    const rpc = makeChainRpc({
      head: 500,
      logs: [],
      onMethod: (method) => {
        if (ctl.signal.aborted) callsAfterAbort++;
        if (method === 'eth_chainId') {
          chainCheckStarted = true;
          return new Promise<string>(() => undefined);
        }
        return undefined;
      },
    });

    const task = runScan({
      chain: baseChain,
      manifest,
      client: rpc,
      cursor: { nextBlock: 0n },
      checkpoints: cp.store,
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey,
      createWorker: () => worker,
      signal: ctl.signal,
      onProgress: (p) => { progress.push(p); },
    });

    await vi.waitFor(() => expect(chainCheckStarted).toBe(true));
    ctl.abort();
    const res = await task;

    expect(callsAfterAbort).toBe(0);
    expect(res.cursor.nextBlock).toBe(0n);
    expect(res.matches).toEqual([]);
    expect(cp.save).not.toHaveBeenCalled();
    expect(progress.some((p) => p.caughtUp)).toBe(false);
    expect(worker.terminated).toBe(true);
    expect(viewingKey.every((b) => b === 0)).toBe(true);
  });

  it('aborts cleanly between pages: preserves page-1 verified matches and safe checkpoint, stops page-2 RPCs, and never marks caughtUp', async () => {
    const seller = makeSeller();
    const pay1 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: seller.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const pay2 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: seller.metaAddress, block: 6500, index: 0, caller: FAKE_ROUTER });
    const ctl = new AbortController();
    const cp = memoryCheckpoints();
    const progress: ScanProgress[] = [];
    const callsAfterAbort: string[] = [];

    const rpc = makeChainRpc({
      head: multiPageHead,
      logs: [pay1.log, pay2.log],
      onMethod: (method) => {
        if (ctl.signal.aborted) callsAfterAbort.push(method);
        return undefined;
      },
    });

    const multiPageChain: ChainConfig = { ...baseChain, getLogsMaxRange: 100 };
    const res = await runScan({
      chain: multiPageChain,
      manifest,
      client: rpc,
      cursor: { nextBlock: 0n },
      checkpoints: cp.store,
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: ctl.signal,
      onProgress: (p) => {
        progress.push(p);
        ctl.abort();
      },
    });

    expect(callsAfterAbort).toEqual([]);
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0]?.stealthAddress).toBe(pay1.stealthAddress);
    expect(res.matches[0]?.receipt).toBe('verified');
    expect(cp.save).toHaveBeenCalledTimes(1);
    expect(cp.current()!.nextBlock).toBeLessThanOrEqual(5000n);
    expect(progress.some((p) => p.caughtUp)).toBe(false);
  });

  it('aborts mid-verification across multiple matches: halts further payment lookups immediately without committing partial page or checkpoint', async () => {
    const seller = makeSeller();
    const pay1 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: seller.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const pay2 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: seller.metaAddress, block: 130, index: 0, caller: FAKE_ROUTER });
    const ctl = new AbortController();
    const cp = memoryCheckpoints();
    const onMatch = vi.fn();
    const progress: ScanProgress[] = [];
    const callsAfterAbort: string[] = [];
    const receiptHashes: string[] = [];
    let abortedOnFirstReceipt = false;

    const rpc = makeChainRpc({
      head: 500,
      logs: [pay1.log, pay2.log],
      onMethod: (method, params) => {
        if (ctl.signal.aborted) callsAfterAbort.push(method);
        if (method === 'eth_getTransactionReceipt') {
          receiptHashes.push(String(params[0]).toLowerCase());
          if (!abortedOnFirstReceipt) {
            abortedOnFirstReceipt = true;
            ctl.abort();
            return new Promise(() => undefined);
          }
        }
        return undefined;
      },
    });

    const res = await runScan({
      chain: baseChain,
      manifest,
      client: rpc,
      cursor: { nextBlock: 0n },
      checkpoints: cp.store,
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: ctl.signal,
      onMatch,
      onProgress: (p) => { progress.push(p); },
    });

    expect(abortedOnFirstReceipt).toBe(true);
    expect(receiptHashes).toEqual([pay1.log.transactionHash!.toLowerCase()]);
    expect(callsAfterAbort).toEqual([]);
    expect(onMatch).not.toHaveBeenCalled();
    expect(res.matches).toEqual([]);
    expect(res.cursor.nextBlock).toBe(0n);
    expect(cp.save).not.toHaveBeenCalled();
    expect(progress.some((p) => p.caughtUp)).toBe(false);
  });
  it('HD-1: mid-scan chain switch between page 1 and page 2 preserves page-1 checkpoint and rejects with CHAIN_MISMATCH', async () => {
    const seller = makeSeller();
    const multiPageChain: ChainConfig = { ...baseChain, getLogsMaxRange: 100 };
    const cp = memoryCheckpoints();
    let chainChecks = 0;

    // Page 1 succeeds on 84532; before page 2 completes, the provider switches to 0x1.
    const switching = makeChainRpc({
      head: multiPageHead,
      logs: [],
      onMethod: (method) => {
        if (method === 'eth_chainId') {
          chainChecks++;
          return chainChecks === 1 ? '0x14a34' : '0x1';
        }
        return undefined;
      },
    });

    await expect(
      runScan({
        chain: multiPageChain,
        manifest,
        client: switching,
        cursor: { nextBlock: 0n },
        checkpoints: cp.store,
        spendingPublicKeyHex: seller.spendingPublicKeyHex,
        keyId: seller.keyId,
        viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
        createWorker: () => new InlineWorker(),
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'CHAIN_MISMATCH', message: 'CHAIN_MISMATCH: the provider serves another chain' });

    expect(chainChecks).toBe(2);
    expect(cp.save).toHaveBeenCalledTimes(1);
    expect(cp.current()!.nextBlock).toBeLessThanOrEqual(5000n);
  });

  it('stops immediately if signal aborts just as post-page eth_chainId resolves without saving checkpoint or marking caughtUp', async () => {
    const seller = makeSeller();
    const ctl = new AbortController();
    const cp = memoryCheckpoints();
    const progress: ScanProgress[] = [];

    const rpc = makeChainRpc({
      head: 500,
      logs: [],
      onMethod: (method) => {
        if (method === 'eth_chainId') {
          ctl.abort();
          return '0x14a34';
        }
        return undefined;
      },
    });

    const res = await runScan({
      chain: baseChain,
      manifest,
      client: rpc,
      cursor: { nextBlock: 0n },
      checkpoints: cp.store,
      spendingPublicKeyHex: seller.spendingPublicKeyHex,
      keyId: seller.keyId,
      viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
      createWorker: () => new InlineWorker(),
      signal: ctl.signal,
      onProgress: (p) => { progress.push(p); },
    });

    expect(res.cursor.nextBlock).toBe(0n);
    expect(cp.save).not.toHaveBeenCalled();
    expect(progress.some((p) => p.caughtUp)).toBe(false);
  });

  it('onPageMatches canonicalHash rejects when provider switches chain before the callback reads a block hash', async () => {
    const seller = makeSeller();
    let switched = false;
    const rpc = makeChainRpc({
      head: 500,
      logs: [],
      onMethod: (method) => (method === 'eth_chainId' && switched ? '0x1' : undefined),
    });

    await expect(
      runScan({
        chain: baseChain,
        manifest,
        client: rpc,
        cursor: { nextBlock: 0n },
        spendingPublicKeyHex: seller.spendingPublicKeyHex,
        keyId: seller.keyId,
        viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
        createWorker: () => new InlineWorker(),
        signal: new AbortController().signal,
        onPageMatches: async (_matches, page) => {
          switched = true;
          await page.canonicalHash(100n);
          return true;
        },
      }),
    ).rejects.toMatchObject({ code: 'CHAIN_MISMATCH', message: 'CHAIN_MISMATCH: the provider serves another chain' });
  });
});

describe('assertServesChain and maxSecondaryLagBlocks direct bounds', () => {
  it('assertServesChain accepts matching lowercase/uppercase hex and rejects wrong, malformed, or undefined answers', async () => {
    const okLower = mockRpc(84532, (m) => (m === 'eth_chainId' ? '0x14a34' : '0x0'));
    const okUpper = mockRpc(84532, (m) => (m === 'eth_chainId' ? '0x14A34' : '0x0'));
    await expect(assertServesChain(okLower, 84532)).resolves.toBeUndefined();
    await expect(assertServesChain(okUpper, 84532)).resolves.toBeUndefined();

    const wrongClientId = mockRpc(1, (m) => (m === 'eth_chainId' ? '0x14a34' : '0x0'));
    await expect(assertServesChain(wrongClientId, 84532)).rejects.toBeInstanceOf(ChainAdapterError);

    const undefRpc = {
      chainId: 84532,
      request: () => Promise.resolve(undefined),
      blockNumber: () => Promise.resolve(0n),
      getBlock: () => Promise.resolve(null),
      getLogs: () => Promise.resolve([]),
    };
    await expect(assertServesChain(undefRpc, 84532)).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  });

  it('maxSecondaryLagBlocks computes deterministic bounded lag across L1, L2, small-finality, and malformed configs', () => {
    expect(maxSecondaryLagBlocks({ finalityDepth: 10_000, blockTimeMs: 2000 })).toBe(90);
    expect(maxSecondaryLagBlocks({ finalityDepth: 10_000, blockTimeMs: 200 })).toBe(900);
    expect(maxSecondaryLagBlocks({ finalityDepth: 14_400, blockTimeMs: 250 })).toBe(720);
    expect(maxSecondaryLagBlocks({ finalityDepth: 1_200, blockTimeMs: 2000 })).toBe(90);
    expect(maxSecondaryLagBlocks({ finalityDepth: 128, blockTimeMs: 12_000 })).toBe(15);
    expect(maxSecondaryLagBlocks({ finalityDepth: 12, blockTimeMs: 2000 })).toBe(12);
    expect(maxSecondaryLagBlocks({ finalityDepth: 40, blockTimeMs: 750 })).toBe(40);
    expect(maxSecondaryLagBlocks({ finalityDepth: 10_000, blockTimeMs: 0 })).toBe(120);
    expect(maxSecondaryLagBlocks({ finalityDepth: 10_000, blockTimeMs: Number.NaN })).toBe(120);
    expect(maxSecondaryLagBlocks({ finalityDepth: 10_000, blockTimeMs: 1 })).toBe(1_000);
    expect(maxSecondaryLagBlocks({ finalityDepth: 10, blockTimeMs: 600_000 })).toBe(1);
    expect(maxSecondaryLagBlocks({ finalityDepth: 0, blockTimeMs: 2000 })).toBe(1);
  });
});
