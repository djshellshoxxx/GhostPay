import {
  buildErc20Metadata,
  deriveStealthPayment,
  encodeMetaAddress,
  generateKeySet,
  parseMetadata,
  type StealthKeySet,
} from '@ghostpay/core-crypto';
import { encodeAbiParameters, encodeFunctionData, keccak256 } from 'viem/utils';
import { describe, expect, it, vi } from 'vitest';
import { ghostPayRouterAbi } from './abi/router.js';
import { ChainAdapterError } from './errors.js';
import { grossForNet } from './fees.js';
import { FAKE, SEPOLIA, USDC_SEPOLIA } from './fixtures.testutil.js';
import { ANNOUNCEMENT_TOPIC, type ScannedAnnouncement } from './logs.js';
import { verifyClaimedPayment, verifyPaymentByTxHash, type ClaimedPayment } from './payments.js';
import { createClient, type RpcClient, type RpcLog, type RpcTransport } from './rpc.js';
import { fakeTransport, noSleep } from './rpc.testutil.js';
import { compareProviders } from './scanVerify.js';
import type { Address, Hex } from './types.js';

const hex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
const ANN = '0x55649E01B5Df198D18D95b5cc5051630cfD45564' as Address;
const BLOCK_HASH: Hex = `0x${'ab'.repeat(32)}`;
const TX: Hex = `0x${'cd'.repeat(32)}`;
const PAYER = '0x1111111111111111111111111111111111111111' as Address;
const NET = 9_975_000n;
const TRANSFER_TOPIC = keccak256(new TextEncoder().encode('Transfer(address,address,uint256)'));
const pad = (a: string): Hex => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

const keys: StealthKeySet = generateKeySet();
const meta = encodeMetaAddress(keys);
const CHAIN = { ...SEPOLIA, finalityDepth: 64 };

function makeClaim(block = 100n): ClaimedPayment {
  const pay = deriveStealthPayment(meta);
  const md = buildErc20Metadata(pay.viewTag[0] as number, USDC_SEPOLIA, NET);
  const announcement: ScannedAnnouncement = {
    schemeId: 1n,
    stealthAddress: pay.stealthAddress,
    ephemeralPublicKey: hex(pay.ephemeralPublicKey),
    metadata: hex(md),
    caller: FAKE.router,
    blockNumber: block,
    blockHash: BLOCK_HASH,
    logIndex: 4,
    transactionHash: TX,
    id: `${BLOCK_HASH}:4`,
  };
  return {
    stealthAddress: pay.stealthAddress,
    announcement,
    metadata: parseMetadata(announcement.metadata),
    viaRouter: true,
  };
}

function directEvidence(c: ClaimedPayment): { receipt: Record<string, unknown>; tx: Record<string, unknown> } {
  const a = c.announcement;
  const m = c.metadata!;
  const gross = grossForNet(m.netAmount);
  const data = encodeFunctionData({
    abi: ghostPayRouterAbi,
    functionName: 'payERC20',
    args: [USDC_SEPOLIA, c.stealthAddress, gross, m.netAmount, 9999999999n, a.ephemeralPublicKey as Hex, a.metadata as Hex],
  });
  const transfer: Record<string, unknown> = {
    address: USDC_SEPOLIA,
    blockNumber: `0x${a.blockNumber.toString(16)}`,
    blockHash: a.blockHash,
    transactionHash: TX,
    logIndex: '0x3',
    topics: [TRANSFER_TOPIC, pad(PAYER), pad(c.stealthAddress)],
    data: word(NET),
  };
  const announcement: Record<string, unknown> = {
    address: ANN,
    topics: [ANNOUNCEMENT_TOPIC, word(1n), pad(c.stealthAddress), pad(a.caller)],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [a.ephemeralPublicKey as Hex, a.metadata as Hex]),
    transactionHash: TX,
    blockHash: a.blockHash,
    blockNumber: `0x${a.blockNumber.toString(16)}`,
    logIndex: `0x${a.logIndex.toString(16)}`,
  };
  const common = { blockHash: a.blockHash, blockNumber: `0x${a.blockNumber.toString(16)}`, from: PAYER, to: FAKE.router, transactionIndex: '0x0' };
  return {
    receipt: { ...common, status: '0x1', transactionHash: TX, logs: [transfer, announcement] },
    tx: { ...common, hash: TX, input: data, value: '0x0' },
  };
}

function mkProvider(claim: ClaimedPayment, head: bigint, overrides: { hangMethod?: string; onAbort?: () => void; uppercaseTopic0?: boolean; malformedLogs?: 'before' | 'only' } = {}): Promise<RpcClient> {
  const direct = directEvidence(claim);
  if (overrides.uppercaseTopic0 === true) {
    const logs = direct.receipt['logs'] as Record<string, unknown>[];
    const ann = logs[1]!;
    const topics = ann['topics'] as string[];
    ann['topics'] = [ANNOUNCEMENT_TOPIC.toUpperCase().replace('0X', '0x'), ...topics.slice(1)];
  }
  if (overrides.malformedLogs !== undefined) {
    const logs = direct.receipt['logs'] as Record<string, unknown>[];
    const transfer = logs[0]!;
    logs.splice(0, overrides.malformedLogs === 'only' ? 1 : 0,
      { ...transfer, blockNumber: null, logIndex: '0x1' },
      { ...transfer, logIndex: 'not-hex' },
    );
  }
  const transport: RpcTransport = {
    send(_u, body, init) {
      const req = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      const ok = (result: unknown) => Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
      if (req.method === 'eth_chainId') return ok('0xaa36a7');
      if (overrides.hangMethod === req.method) {
        return new Promise<string>((_res, rej) => {
          init.signal?.addEventListener('abort', () => {
            overrides.onAbort?.();
            rej(new Error('aborted'));
          }, { once: true });
        });
      }
      if (req.method === 'eth_blockNumber') return ok(`0x${head.toString(16)}`);
      if (req.method === 'eth_getBlockByNumber') return ok({ number: req.params[0], hash: BLOCK_HASH, parentHash: `0x${'11'.repeat(32)}` });
      if (req.method === 'eth_getTransactionReceipt') return ok(direct.receipt);
      if (req.method === 'eth_getTransactionByHash') return ok(direct.tx);
      return ok(null);
    },
  };
  return createClient(CHAIN, 'https://rpc.example.test', { transport, sleep: noSleep, retries: 0, chainRecheckMs: 0 });
}

describe('payments.ts C01 fixes', () => {
  it('handles two-provider finality skew without degrading a valid payment to unverified-claim', async () => {
    const claim = makeClaim(100n);
    // Primary has 65 confirmations (final=true); secondary has 63 confirmations (final=false).
    const primary = await mkProvider(claim, 164n);
    const secondary = await mkProvider(claim, 162n);
    const consumed = new Set<string>();

    const r1 = await verifyClaimedPayment({
      chain: CHAIN,
      client: primary,
      secondaryClient: secondary,
      router: FAKE.router,
      announcer: ANN,
      claim,
      consumedTransfers: consumed,
    });
    expect(r1.status).toBe('received');
    expect(r1.final).toBe(false);
    expect(r1.confirmations).toBe(63n);
    expect(r1.evidenceId).toBeDefined();
    expect(consumed.size).toBe(1);

    // Reverse skew: secondary is final (70), primary is pending (62).
    const r2 = await verifyClaimedPayment({
      chain: CHAIN,
      client: await mkProvider(claim, 161n),
      secondaryClient: await mkProvider(claim, 169n),
      router: FAKE.router,
      announcer: ANN,
      claim,
    });
    expect(r2.status).toBe('received');
    expect(r2.final).toBe(false);
    expect(r2.confirmations).toBe(62n);

    // Both final with different heads -> final=true, confirmations=min(primary, secondary).
    const r3 = await verifyClaimedPayment({
      chain: CHAIN,
      client: await mkProvider(claim, 175n),
      secondaryClient: await mkProvider(claim, 168n),
      router: FAKE.router,
      announcer: ANN,
      claim,
    });
    expect(r3.status).toBe('received');
    expect(r3.final).toBe(true);
    expect(r3.confirmations).toBe(69n);
  });

  it('verifyPaymentByTxHash matches uppercase ANNOUNCEMENT_TOPIC in receipt logs', async () => {
    const claim = makeClaim(100n);
    const client = await mkProvider(claim, 170n, { uppercaseTopic0: true });
    const results = await verifyPaymentByTxHash({
      chain: CHAIN,
      client,
      router: FAKE.router,
      announcer: ANN,
      txHash: TX,
      viewingSecret: keys.viewingSecret,
      spendingPublicKey: keys.spendingPublicKey,
    });
    expect(results).toHaveLength(1);
    expect(results[0]?.verification.status).toBe('received');
  });

  it('skips malformed sibling logs before a valid Transfer in transferMatches', async () => {
    const claim = makeClaim(100n);
    const client = await mkProvider(claim, 170n, { malformedLogs: 'before' });
    const consumedTransfers = new Set<string>();
    const res = await verifyClaimedPayment({
      chain: CHAIN,
      client,
      router: FAKE.router,
      announcer: ANN,
      claim,
      consumedTransfers,
    });
    expect(res.status).toBe('received');
    expect(res.final).toBe(true);
    const evidence = `erc20:${USDC_SEPOLIA.toLowerCase()}:100:${BLOCK_HASH}:${TX}:3`;
    expect(res.evidenceId).toBe(evidence);
    expect([...consumedTransfers]).toEqual([evidence]);
  });

  it('never credits malformed sibling logs when the genuine Transfer is missing', async () => {
    const claim = makeClaim(100n);
    const client = await mkProvider(claim, 170n, { malformedLogs: 'only' });
    const consumedTransfers = new Set<string>();
    const res = await verifyClaimedPayment({ chain: CHAIN, client, router: FAKE.router, announcer: ANN, claim, consumedTransfers });
    expect(res.status).toBe('unverified-claim');
    expect(res.evidenceId).toBeUndefined();
    expect(consumedTransfers.size).toBe(0);
  });

  it('verifyClaimedPayment threads AbortSignal cleanly without consuming transfers or degrading to unverified-claim', async () => {
    const claim = makeClaim(100n);
    const consumed = new Set<string>();

    // Pre-aborted: makes zero RPC calls
    const pre = new AbortController();
    pre.abort();
    const blockSpy = vi.fn(() => Promise.resolve(150n));
    const untouched: RpcClient = {
      chainId: CHAIN.chainId,
      request: () => Promise.resolve(null),
      blockNumber: blockSpy,
      getBlock: () => Promise.resolve(null),
      getLogs: () => Promise.resolve([]),
    };
    await expect(
      verifyClaimedPayment({ chain: CHAIN, client: untouched, router: FAKE.router, announcer: ANN, claim, consumedTransfers: consumed, signal: pre.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(blockSpy).not.toHaveBeenCalled();
    expect(consumed.size).toBe(0);

    // Mid-flight hang in secondaryClient
    const ac = new AbortController();
    let secondaryAborted = 0;
    const primary = await mkProvider(claim, 170n);
    const secondary = await mkProvider(claim, 170n, {
      hangMethod: 'eth_getTransactionReceipt',
      onAbort: () => { secondaryAborted++; },
    });
    const pending = verifyClaimedPayment({
      chain: CHAIN,
      client: primary,
      secondaryClient: secondary,
      router: FAKE.router,
      announcer: ANN,
      claim,
      consumedTransfers: consumed,
      signal: ac.signal,
    });
    setTimeout(() => { ac.abort(); }, 10);
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expect(secondaryAborted).toBe(1);
    expect(consumed.size).toBe(0);
  });
});

describe('scanVerify.ts C01 fixes', () => {
  const bh = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
  const wordAddr = (a: string): string => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
  const STEALTH = '0x00000000000000000000000000000000000000aa' as const;
  const OTHER = '0x00000000000000000000000000000000000000ee' as const;
  const eph: Hex = `0x${Buffer.from(deriveStealthPayment(meta).ephemeralPublicKey).toString('hex')}`;

  const mkSecLog = (block: number, index: number, over: Partial<RpcLog> = {}): RpcLog => ({
    address: FAKE.announcer,
    topics: [ANNOUNCEMENT_TOPIC, word(1n), wordAddr(STEALTH), wordAddr(FAKE.router)],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [eph, `0x${'ab'.repeat(57)}`]),
    blockNumber: `0x${block.toString(16)}`,
    blockHash: bh(block),
    logIndex: `0x${index.toString(16)}`,
    ...over,
  });

  const makeSec = (logs: RpcLog[]): RpcClient => ({
    chainId: SEPOLIA.chainId,
    request: () => Promise.resolve(null),
    blockNumber: () => Promise.resolve(500n),
    getBlock: (n) => Promise.resolve({ number: n, hash: bh(Number(n)), parentHash: bh(Number(n - 1n)) }),
    getLogs: () => Promise.resolve(logs),
  });

  it('rejects conflicting duplicate logs at same blockHash:logIndex instead of silently overwriting', async () => {
    const first = mkSecLog(100, 0, { transactionHash: `0x${'11'.repeat(32)}` });
    const conflicting = mkSecLog(100, 0, { topics: [ANNOUNCEMENT_TOPIC, word(1n), wordAddr(STEALTH), wordAddr(OTHER)] });
    const primary = [first].map((l) => {
      const a = l;
      return {
        schemeId: 1n,
        stealthAddress: STEALTH,
        ephemeralPublicKey: eph,
        metadata: `0x${'ab'.repeat(57)}`,
        caller: FAKE.router,
        blockNumber: 100n,
        blockHash: a.blockHash as Hex,
        logIndex: 0,
        transactionHash: a.transactionHash as Hex,
        id: `${a.blockHash}:0`,
      };
    });
    const cmp = await compareProviders({
      chain: SEPOLIA,
      secondary: makeSec([first, conflicting]),
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: 200n,
      primaryAnnouncements: primary,
      primarySkipped: 0,
    });
    expect(cmp.discrepancies).toEqual([{ kind: 'secondary_error', ref: '200' }]);

    // Identical duplicate from secondary remains accepted
    const ok = await compareProviders({
      chain: SEPOLIA,
      secondary: makeSec([first, { ...first }]),
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: 200n,
      primaryAnnouncements: primary,
      primarySkipped: 0,
    });
    expect(ok.discrepancies).toEqual([]);
  });

  it('rejects invalid comparison ranges (fromBlock > toBlock or negative) with INVALID_INPUT', async () => {
    await expect(
      compareProviders({
        chain: SEPOLIA,
        secondary: makeSec([]),
        announcer: FAKE.announcer,
        fromBlock: 201n,
        toBlock: 200n,
        primaryAnnouncements: [],
        primarySkipped: 0,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      compareProviders({
        chain: SEPOLIA,
        secondary: makeSec([]),
        announcer: FAKE.announcer,
        fromBlock: -1n,
        toBlock: 10n,
        primaryAnnouncements: [],
        primarySkipped: 0,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('threads AbortSignal through compareProviders and rejects with ABORTED instead of secondary_error', async () => {
    const pre = new AbortController();
    pre.abort();
    await expect(
      compareProviders({
        chain: SEPOLIA,
        secondary: makeSec([]),
        announcer: FAKE.announcer,
        fromBlock: 0n,
        toBlock: 10n,
        primaryAnnouncements: [],
        primarySkipped: 0,
        signal: pre.signal,
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    const mid = new AbortController();
    let cancelled = 0;
    const sec = await createClient(SEPOLIA, 'https://sec.example.test', {
      retries: 0,
      transport: {
        send(_u, body, init) {
          const req = JSON.parse(body) as { id: number; method: string };
          const ok = (result: unknown) => Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
          if (req.method === 'eth_chainId') return ok('0xaa36a7');
          if (req.method === 'eth_blockNumber') return ok('0x100');
          return new Promise<string>((_res, rej) => {
            init.signal?.addEventListener('abort', () => {
              cancelled++;
              rej(new Error('aborted'));
            }, { once: true });
            setTimeout(() => { mid.abort(); }, 10);
          });
        },
      },
    });
    await expect(
      compareProviders({
        chain: SEPOLIA,
        secondary: sec,
        announcer: FAKE.announcer,
        fromBlock: 0n,
        toBlock: 10n,
        primaryAnnouncements: [],
        primarySkipped: 0,
        signal: mid.signal,
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(cancelled).toBe(1);
    expect(ChainAdapterError).toBeDefined();
  });

  it('flags conflicting primary duplicates and conflicting secondary skipped logs', async () => {
    const first = mkSecLog(100, 0, { transactionHash: `0x${'11'.repeat(32)}` });
    const a1 = {
      schemeId: 1n,
      stealthAddress: STEALTH,
      ephemeralPublicKey: eph,
      metadata: `0x${'ab'.repeat(57)}` as const,
      caller: FAKE.router,
      blockNumber: 100n,
      blockHash: first.blockHash as Hex,
      logIndex: 0,
      transactionHash: first.transactionHash as Hex,
      id: `${first.blockHash}:0`,
    };
    const a2 = { ...a1, caller: OTHER };
    const cmpPrimary = await compareProviders({
      chain: SEPOLIA,
      secondary: makeSec([first]),
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: 200n,
      primaryAnnouncements: [a1, a2],
      primarySkipped: 0,
    });
    expect(cmpPrimary.discrepancies).toEqual([{ kind: 'content_differs', ref: a1.id }]);

    const badSkipped1 = mkSecLog(101, 0, { data: '0xdead' });
    const badSkipped2 = mkSecLog(101, 0, { data: '0xbeef' });
    const cmpSkipped = await compareProviders({
      chain: SEPOLIA,
      secondary: makeSec([badSkipped1, badSkipped2]),
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: 200n,
      primaryAnnouncements: [],
      primarySkipped: 2,
    });
    expect(cmpSkipped.discrepancies).toEqual([{ kind: 'secondary_error', ref: '200' }]);

    const validThenSkipped = await compareProviders({
      chain: SEPOLIA,
      secondary: makeSec([first, mkSecLog(100, 0, { data: '0xdead' })]),
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: 200n,
      primaryAnnouncements: [a1],
      primarySkipped: 0,
    });
    expect(validThenSkipped.discrepancies).toEqual([{ kind: 'secondary_error', ref: '200' }]);
  });

  it('verifyPaymentByTxHash rejects with ABORTED when cancelled and skips invalid logs gracefully', async () => {
    const claim = makeClaim(100n);
    const ac = new AbortController();
    const hanging = await mkProvider(claim, 170n, {
      hangMethod: 'eth_getTransactionReceipt',
      onAbort: () => undefined,
    });
    const pending = verifyPaymentByTxHash({
      chain: CHAIN,
      client: hanging,
      router: FAKE.router,
      announcer: ANN,
      txHash: TX,
      viewingSecret: keys.viewingSecret,
      spendingPublicKey: keys.spendingPublicKey,
      signal: ac.signal,
    });
    setTimeout(() => { ac.abort(); }, 10);
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });

    // Invalid log entry with matching topic0/txHash/blockHash is skipped safely instead of throwing
    const badReceiptProvider = await createClient(CHAIN, 'https://rpc.example.test', {
      sleep: noSleep,
      retries: 0,
      transport: fakeTransport((m, p) => {
        if (m === 'eth_chainId') return `0x${CHAIN.chainId.toString(16)}`;
        if (m === 'eth_getBlockByNumber') {
          const n = Number(BigInt(p[0] as string));
          return { number: `0x${n.toString(16)}`, hash: bh(n), parentHash: bh(n > 0 ? n - 1 : 0) };
        }
        if (m === 'eth_getTransactionReceipt') {
          return {
            status: '0x1',
            transactionHash: TX,
            blockNumber: '0x64',
            blockHash: bh(100),
            logs: [
              {
                address: ANN,
                topics: [ANNOUNCEMENT_TOPIC, '0x1234'], // wrong scheme topic -> validateAnnouncementLog throws ChainAdapterError('INVALID_LOG')
                data: '0x',
                blockNumber: '0x64',
                blockHash: bh(100),
                logIndex: '0x0',
                transactionHash: TX,
              },
            ],
          };
        }
        return null;
      }),
    });
    await expect(
      verifyPaymentByTxHash({
        chain: CHAIN,
        client: badReceiptProvider,
        router: FAKE.router,
        announcer: ANN,
        txHash: TX,
        viewingSecret: keys.viewingSecret,
        spendingPublicKey: keys.spendingPublicKey,
      }),
    ).resolves.toEqual([]);
  });
});
