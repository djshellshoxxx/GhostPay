import {
  CHAINS,
  ghostPayRouterAbi,
  grossForNet,
  type Address,
  type FetchOptions,
  type FetchResult,
  type Hex,
  type RpcLog,
  type ScanCursor,
} from '@ghostpay/chain-adapters';
import { encodeMetaAddress, generateKeySet, parseMetadata, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeAbiParameters, encodeFunctionData } from 'viem/utils';
import { makeLog, TOKEN_84532 } from '../test/announcements';
import { FAKE_ANNOUNCER, FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { InlineWorker } from '../test/inlineWorker';
import { mockRpc, type MockRpc } from '../test/mockRpc';
import { checkpointKeyId, runScan, type ScanMatch } from './scanClient';
import type { ToWorker } from './scannerCore';

const hoisted = vi.hoisted(() => ({
  fetchOverride: undefined as ((opts: FetchOptions) => Promise<FetchResult>) | undefined,
  realFetch: undefined as ((opts: FetchOptions) => Promise<FetchResult>) | undefined,
}));

vi.mock('@ghostpay/chain-adapters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ghostpay/chain-adapters')>();
  hoisted.realFetch = actual.fetchAnnouncements;
  return {
    ...actual,
    fetchAnnouncements: (opts: FetchOptions) =>
      hoisted.fetchOverride !== undefined ? hoisted.fetchOverride(opts) : actual.fetchAnnouncements(opts),
  };
});

const chain = CHAINS.find((c) => c.chainId === 84532)!;
const manifest = fakeManifest(84532);
const KEY = checkpointKeyId('02aa', '03bb');
const PAYER = '0x2222222222222222222222222222222222222222' as Address;
const OTHER_CALLER = '0x8888888888888888888888888888888888888888' as Address;
const ATTACKER_TOKEN = '0x9999999999999999999999999999999999999999' as Address;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const blockHash = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const forkHash = (n: number): Hex => `0x${(n + 5_000_000).toString(16).padStart(64, '0')}`;

beforeEach(() => {
  hoisted.fetchOverride = undefined;
});

function buildClient(head: number, rawLogs: readonly RpcLog[], opts?: { readonly omitTransferFor?: ReadonlySet<string> }): MockRpc {
  const logs: RpcLog[] = rawLogs.map((log) => ({ ...log, logIndex: `0x${(BigInt(log.logIndex) + 100n).toString(16)}` }));
  const routerTopic = `0x${FAKE_ROUTER.slice(2).toLowerCase().padStart(64, '0')}`;
  const transfers: RpcLog[] = logs.flatMap((log) => {
    const sender = log.topics[3];
    const recipient = log.topics[2];
    if (sender?.toLowerCase() !== routerTopic || recipient === undefined) return [];
    if (log.transactionHash !== undefined && opts?.omitTransferFor?.has(log.transactionHash.toLowerCase()) === true) return [];
    const [, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], log.data as Hex);
    const parsed = parseMetadata(metadata);
    return [{
      address: parsed.token.toLowerCase() as Address,
      blockNumber: log.blockNumber,
      topics: [TRANSFER_TOPIC, `0x${PAYER.slice(2).padStart(64, '0')}`, recipient],
      data: `0x${parsed.netAmount.toString(16).padStart(64, '0')}`,
      blockHash: log.blockHash,
      ...(log.transactionHash === undefined ? {} : { transactionHash: log.transactionHash }),
      logIndex: `0x${(Number(BigInt(log.logIndex)) - 1).toString(16)}`,
    }];
  });
  return mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_blockNumber') return `0x${head.toString(16)}`;
    if (method === 'eth_getBlockByNumber') {
      const n = Number(params[0]);
      return { hash: blockHash(n), parentHash: blockHash(n - 1), number: `0x${n.toString(16)}` };
    }
    if (method === 'eth_getLogs') {
      const f = params[0] as { address?: string; fromBlock: bigint; toBlock: bigint; topics?: readonly (string | null)[] };
      const addr = f.address?.toLowerCase();
      if (addr === FAKE_ANNOUNCER.toLowerCase()) {
        const caller = f.topics?.[3];
        return logs.filter((l) => BigInt(l.blockNumber) >= f.fromBlock && BigInt(l.blockNumber) <= f.toBlock && (caller == null || l.topics[3] === caller));
      }
      return transfers.filter((l) => l.address.toLowerCase() === addr && BigInt(l.blockNumber) >= f.fromBlock && BigInt(l.blockNumber) <= f.toBlock);
    }
    if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') {
      const log = logs.find((item) => item.transactionHash?.toLowerCase() === String(params[0]).toLowerCase());
      if (log === undefined) return null;
      const [ephemeral, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], log.data as Hex);
      const parsed = parseMetadata(metadata);
      if (parsed.kind !== 'erc20') throw new Error('fixture requires ERC20');
      const stealth = `0x${log.topics[2]!.slice(-40)}` as const;
      const common = { to: FAKE_ROUTER, from: PAYER, blockHash: log.blockHash, blockNumber: log.blockNumber };
      if (method === 'eth_getTransactionReceipt') {
        return {
          ...common, status: '0x1', transactionHash: log.transactionHash,
          logs: [...transfers.filter((item) => item.transactionHash === log.transactionHash), log],
        };
      }
      return {
        ...common, hash: log.transactionHash, value: '0x0', input: encodeFunctionData({
          abi: ghostPayRouterAbi, functionName: 'payERC20',
          args: [parsed.token, stealth, grossForNet(parsed.netAmount), parsed.netAmount, 9999999999n, ephemeral, metadata],
        }),
      };
    }
    if (method === 'eth_call' || method === 'eth_getBalance') return '0x0';
    throw new Error(`unexpected ${method}`);
  });
}

function tokenQueries(client: MockRpc, token: Address): MockRpc['calls'] {
  const target = token.toLowerCase();
  return client.calls.filter((c) => {
    const f = c.params[0] as { address?: string; topics?: readonly unknown[] } | undefined;
    return c.method === 'eth_getLogs' && f?.address?.toLowerCase() === target && f.topics?.length === 1;
  });
}

function baseScanArgs(keys: ReturnType<typeof generateKeySet>, client: MockRpc) {
  return {
    chain,
    manifest,
    client,
    cursor: { nextBlock: 0n },
    spendingPublicKeyHex: hexOf(keys.spendingPublicKey),
    keyId: KEY,
    viewingKey: unsafeRevealSecret(keys.viewingSecret).slice(),
    createWorker: () => new InlineWorker(),
    signal: new AbortController().signal,
  };
}

describe('scanClient privacySetTransfers filtering', () => {
  it('never queries eth_getLogs for a forged direct announcement with an attacker-chosen token', async () => {
    const keys = generateKeySet();
    const forged = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: encodeMetaAddress(keys), block: 2100, index: 0, caller: OTHER_CALLER, token: ATTACKER_TOKEN });
    const client = buildClient(2500, [forged.log]);
    const res = await runScan({ ...baseScanArgs(keys, client), privacySetTransfers: true });
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0]?.viaRouter).toBe(false);
    expect(res.matches[0]?.receipt).toBe('claimed');
    expect(res.telemetry?.anonymity?.transfers).toEqual({ status: 'unknown', reason: 'noPayment' });
    expect(tokenQueries(client, ATTACKER_TOKEN)).toHaveLength(0);
    expect(tokenQueries(client, TOKEN_84532)).toHaveLength(0);
  });

  it('never queries eth_getLogs when only an unverified router announcement exists', async () => {
    const keys = generateKeySet();
    const unverified = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: encodeMetaAddress(keys), block: 2100, index: 0, caller: FAKE_ROUTER, token: TOKEN_84532 });
    const omit = new Set<string>(unverified.log.transactionHash === undefined ? [] : [unverified.log.transactionHash.toLowerCase()]);
    const client = buildClient(2500, [unverified.log], { omitTransferFor: omit });
    const res = await runScan({ ...baseScanArgs(keys, client), privacySetTransfers: true });
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0]?.receipt).toBe('claimed');
    expect(res.telemetry?.anonymity?.transfers).toEqual({ status: 'unknown', reason: 'noPayment' });
    expect(tokenQueries(client, TOKEN_84532)).toHaveLength(0);
  });

  it('ignores newer forged, unlisted-token, and unverified announcements and uses the latest verified allowlisted router payment', async () => {
    const keys = generateKeySet();
    const meta = encodeMetaAddress(keys);
    const verified = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 1900, index: 0, caller: FAKE_ROUTER, token: TOKEN_84532, amount: 1_000_000n });
    const forgedDirect = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 2100, index: 1, caller: OTHER_CALLER, token: ATTACKER_TOKEN, amount: 5_000_000n });
    const unlistedRouter = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 2200, index: 2, caller: FAKE_ROUTER, token: ATTACKER_TOKEN, amount: 7_000_000n });
    const unverifiedRouter = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 2300, index: 3, caller: FAKE_ROUTER, token: TOKEN_84532, amount: 9_000_000n });
    const omit = new Set<string>(unverifiedRouter.log.transactionHash === undefined ? [] : [unverifiedRouter.log.transactionHash.toLowerCase()]);
    const client = buildClient(2500, [verified.log, forgedDirect.log, unlistedRouter.log, unverifiedRouter.log], { omitTransferFor: omit });
    const res = await runScan({ ...baseScanArgs(keys, client), privacySetTransfers: true });
    expect(res.matches).toHaveLength(4);
    expect(tokenQueries(client, ATTACKER_TOKEN)).toHaveLength(0);
    expect(tokenQueries(client, TOKEN_84532).length).toBeGreaterThan(0);
    // Block 2300 has no transfer log; count === 1 confirms block 1900 (amount 1_000_000n) was selected.
    expect(res.telemetry?.anonymity?.transfers).toEqual({ status: 'estimate', token: TOKEN_84532, count: 1, windowBlocks: 2000 });
  });
});

describe('scanClient confirmed reorg unreplayedBlocks pruning', () => {
  const replayFetch = (opts: FetchOptions): Promise<FetchResult> => {
    if (opts.toBlock === opts.cursor.nextBlock && (opts.toBlock === 50n || opts.toBlock === 100n || opts.toBlock === 120n)) {
      return Promise.resolve({ announcements: [], cursor: { nextBlock: opts.toBlock + 1n }, truncated: true, skipped: 0, head: 300n });
    }
    if (opts.cursor.nextBlock === 200n) {
      return Promise.resolve({
        announcements: [],
        cursor: { nextBlock: 100n, last: { number: 99n, hash: blockHash(99) } },
        truncated: true,
        skipped: 0,
        head: 300n,
        reorg: { rolledBackTo: 100n },
      });
    }
    return Promise.resolve({
      announcements: [],
      cursor: { nextBlock: 301n, last: { number: 300n, hash: blockHash(300) } },
      truncated: false,
      skipped: 0,
      head: 300n,
    });
  };

  it('prunes entries >= rolledBackTo while retaining entries < rolledBackTo after a confirmed reorg', async () => {
    hoisted.fetchOverride = replayFetch;
    const keys = generateKeySet();
    const client = buildClient(300, []);
    const checkpointedUnreplayed: (readonly bigint[])[] = [];
    const onCheckpoint = vi.fn((_c: ScanCursor, _m: readonly ScanMatch[], _r: readonly bigint[], unreplayed: readonly bigint[]) => {
      checkpointedUnreplayed.push([...unreplayed]);
      return Promise.resolve();
    });
    let reorgedTo: bigint | undefined;
    const onReorg = vi.fn((rolledBackTo: bigint) => { reorgedTo = rolledBackTo; });
    const res = await runScan({
      ...baseScanArgs(keys, client),
      cursor: { nextBlock: 200n, last: { number: 199n, hash: blockHash(199) } },
      replayBlocks: [50n, 100n, 120n],
      onCheckpoint,
      onReorg,
    });
    expect(reorgedTo).toBe(100n);
    expect(res.unreplayedBlocks).toEqual([50n]);
    expect(checkpointedUnreplayed.length).toBeGreaterThan(0);
    expect(checkpointedUnreplayed.every((blocks) => blocks.length === 1 && blocks[0] === 50n)).toBe(true);
  });

  it('keeps unreplayedBlocks intact when secondary provider rejects the rollback', async () => {
    hoisted.fetchOverride = replayFetch;
    const keys = generateKeySet();
    const client = buildClient(300, []);
    const secondary = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_blockNumber') return `0x${(300).toString(16)}`;
      if (method === 'eth_getBlockByNumber') {
        const n = Number(params[0]);
        return { hash: forkHash(n), parentHash: forkHash(n - 1), number: `0x${n.toString(16)}` };
      }
      throw new Error(`unexpected ${method}`);
    });
    const onReorg = vi.fn();
    const res = await runScan({
      ...baseScanArgs(keys, client),
      secondaryClient: secondary,
      cursor: { nextBlock: 200n, last: { number: 199n, hash: blockHash(199) } },
      replayBlocks: [50n, 100n, 120n],
      onReorg,
    });
    expect(onReorg).not.toHaveBeenCalled();
    expect(new Set(res.unreplayedBlocks)).toEqual(new Set([50n, 100n, 120n]));
  });

  it('removes rolled-back replayed matches from the replay budget credit so maxMatchesPerScan holds after a reorg', async () => {
    const keys = generateKeySet();
    const meta = encodeMetaAddress(keys);
    const replayPay = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 120, index: 0, caller: FAKE_ROUTER, token: TOKEN_84532, amount: 1_000_000n });
    const inc1 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 260, index: 0, caller: FAKE_ROUTER, token: TOKEN_84532, amount: 2_000_000n });
    const inc2 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 280, index: 0, caller: FAKE_ROUTER, token: TOKEN_84532, amount: 3_000_000n });
    const client = buildClient(300, [replayPay.log, inc1.log, inc2.log]);
    let reorged = false;
    hoisted.fetchOverride = async (opts: FetchOptions): Promise<FetchResult> => {
      if (opts.toBlock === 120n && opts.cursor.nextBlock === 120n) {
        return hoisted.realFetch!(opts);
      }
      if (!reorged && opts.cursor.nextBlock === 200n) {
        reorged = true;
        return {
          announcements: [],
          cursor: { nextBlock: 250n, last: { number: 249n, hash: blockHash(249) } },
          truncated: true,
          skipped: 0,
          head: 300n,
          reorg: { rolledBackTo: 100n },
        };
      }
      if (opts.cursor.nextBlock === 250n) {
        const res = await hoisted.realFetch!({ ...opts, toBlock: 265n });
        return { ...res, cursor: { nextBlock: 270n, last: { number: 265n, hash: blockHash(265) } }, truncated: true };
      }
      return hoisted.realFetch!({ ...opts, toBlock: 300n });
    };
    const res = await runScan({
      ...baseScanArgs(keys, client),
      cursor: { nextBlock: 200n, last: { number: 199n, hash: blockHash(199) } },
      replayBlocks: [120n],
      maxMatchesPerScan: 1,
    });
    expect(res.limitReached).toBe(true);
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0]?.announcement.blockNumber).toBe(260n);
  });
});

describe('scanClient wait() synchronous postMessage failure cleanup', () => {
  it.each(['start', 'batch'] as const)('rejects cleanly without leaking timer or abort listener when %s postMessage throws', async (failOn) => {
    hoisted.fetchOverride = () => Promise.resolve({
      announcements: [],
      cursor: { nextBlock: 10n, last: { number: 9n, hash: blockHash(9) } },
      truncated: false,
      skipped: 0,
      head: 9n,
    });
    const keys = generateKeySet();
    const client = buildClient(9, []);
    const ctl = new AbortController();
    const viewingKey = unsafeRevealSecret(keys.viewingSecret).slice();
    let created: InlineWorker | undefined;
    class ThrowingWorker extends InlineWorker {
      public override postMessage(m: ToWorker): void {
        if (m.type === failOn) throw new Error(`${failOn} postMessage boom`);
        super.postMessage(m);
      }
    }
    const addSpy = vi.spyOn(ctl.signal, 'addEventListener');
    const removeSpy = vi.spyOn(ctl.signal, 'removeEventListener');
    vi.useFakeTimers();
    try {
      await expect(runScan({
        ...baseScanArgs(keys, client),
        viewingKey,
        signal: ctl.signal,
        createWorker: () => {
          created = new ThrowingWorker();
          return created;
        },
      })).rejects.toThrow(`${failOn} postMessage boom`);
      expect(vi.getTimerCount()).toBe(0);
      const addedAbort = addSpy.mock.calls.filter((call) => call[0] === 'abort').map((call) => call[1]);
      const removedAbort = removeSpy.mock.calls.filter((call) => call[0] === 'abort').map((call) => call[1]);
      expect(addedAbort.length).toBeGreaterThanOrEqual(2);
      for (const listener of addedAbort) expect(removedAbort).toContain(listener);
      expect(created?.terminated).toBe(true);
      expect(viewingKey.every((b) => b === 0)).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
