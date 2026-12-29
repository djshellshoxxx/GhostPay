import {
  buildErc20Metadata,
  buildNativeMetadata,
  checkAnnouncement,
  deriveStealthPayment,
  encodeMetaAddress,
  generateKeySet,
  parseMetadata,
  type StealthKeySet,
} from '@ghostpay/core-crypto';
import { encodeAbiParameters, encodeFunctionData, keccak256 } from 'viem/utils';
import { ghostPayRouterAbi } from './abi/router.js';
import { grossForNet } from './fees.js';
import { describe, expect, it } from 'vitest';
import { checkAnnouncementDeep } from './deepscan.js';
import { FAKE, SEPOLIA, USDC_SEPOLIA } from './fixtures.testutil.js';
import { ANNOUNCEMENT_TOPIC, MAX_PLAUSIBLE_HEAD, type ScannedAnnouncement } from './logs.js';
import { dedupeClaims, verifyClaimedPayment, verifyPaymentByTxHash, type ClaimedPayment } from './payments.js';
import { createClient, type RpcClient } from './rpc.js';
import { fakeTransport, noSleep } from './rpc.testutil.js';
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

interface Made {
  claim: ClaimedPayment;
}
function make(over: { caller?: Address; token?: 'native' | Address; net?: bigint; wrongTag?: boolean; block?: bigint; logIndex?: number; tx?: Hex | null } = {}): Made {
  const pay = deriveStealthPayment(meta);
  const tag = over.wrongTag === true ? (pay.viewTag[0] as number) ^ 0x5a : (pay.viewTag[0] as number);
  const token = over.token ?? USDC_SEPOLIA;
  const net = over.net ?? NET;
  const md = token === 'native' ? buildNativeMetadata(tag, net) : buildErc20Metadata(tag, token, net);
  const announcement: ScannedAnnouncement = {
    schemeId: 1n,
    stealthAddress: pay.stealthAddress,
    ephemeralPublicKey: hex(pay.ephemeralPublicKey),
    metadata: hex(md),
    caller: over.caller ?? FAKE.router,
    blockNumber: over.block ?? 100n,
    blockHash: BLOCK_HASH,
    logIndex: over.logIndex ?? 4,
    ...(over.tx === null ? {} : { transactionHash: over.tx ?? TX }),
    id: `${BLOCK_HASH}:${String(over.logIndex ?? 4)}`,
  };
  return {
    claim: {
      stealthAddress: pay.stealthAddress,
      announcement,
      metadata: parseMetadata(announcement.metadata),
      viaRouter: (over.caller ?? FAKE.router) === FAKE.router,
    },
  };
}

interface World {
  claim?: ClaimedPayment;
  reorgAfterEvidence?: boolean;
  head?: bigint;
  canonicalHash?: Hex | null;
  transferLogs?: unknown[];
  balance?: bigint;
  receipt?: unknown;
  tx?: unknown;
  failBalance?: boolean;
  failAll?: boolean;
  calls?: string[];
}
function node(w: World): Promise<RpcClient> {
  let blockReads = 0;
  const direct = w.claim === undefined ? undefined : directEvidence(w.claim, w.transferLogs);
  return createClient(SEPOLIA, 'https://rpc.example.test', {
    sleep: noSleep,
    retries: 0,
    chainRecheckMs: 0,
    transport: fakeTransport((m, p) => {
      w.calls?.push(m);
      if (m === 'eth_chainId') return '0xaa36a7';
      if (w.failAll === true) throw new Error('down');
      if (m === 'eth_blockNumber') return `0x${(w.head ?? 150n).toString(16)}`;
      if (m === 'eth_getBlockByNumber') {
        const canonicalHash = w.canonicalHash;
        if (canonicalHash === null) return null;
        blockReads++;
        return { number: p[0], hash: w.reorgAfterEvidence === true && blockReads > 1 ? `0x${'ee'.repeat(32)}` : canonicalHash ?? BLOCK_HASH, parentHash: `0x${'11'.repeat(32)}` };
      }
      if (m === 'eth_getLogs') return w.transferLogs ?? [];
      if (m === 'eth_getBalance') return `0x${(w.balance ?? 0n).toString(16)}`;
      if (m === 'eth_call') {
        if (w.failBalance === true) throw new Error('no');
        return word(w.balance ?? 0n);
      }
      if (m === 'eth_getTransactionReceipt') return w.receipt === undefined ? direct?.receipt ?? null : w.receipt;
      if (m === 'eth_getTransactionByHash') return w.tx === undefined ? direct?.tx ?? null : w.tx;
      return null;
    }),
  });
}
const transferLog = (c: ClaimedPayment, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  address: USDC_SEPOLIA,
  blockNumber: `0x${c.announcement.blockNumber.toString(16)}`,
  blockHash: BLOCK_HASH,
  transactionHash: c.announcement.transactionHash ?? TX,
  logIndex: '0x3',
  topics: [TRANSFER_TOPIC, pad(PAYER), pad(c.stealthAddress)],
  data: word(NET),
  ...over,
});
function announcementLog(c: ClaimedPayment): Record<string, unknown> {
  const a = c.announcement;
  return {
    address: ANN, topics: [ANNOUNCEMENT_TOPIC, word(1n), pad(c.stealthAddress), pad(a.caller)],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [a.ephemeralPublicKey as Hex, a.metadata as Hex]),
    transactionHash: a.transactionHash ?? TX, blockHash: a.blockHash,
    blockNumber: `0x${a.blockNumber.toString(16)}`, logIndex: `0x${a.logIndex.toString(16)}`,
  };
}
function directEvidence(c: ClaimedPayment, transfers: unknown[] = []): { receipt: Record<string, unknown>; tx: Record<string, unknown> } {
  const a = c.announcement;
  const m = c.metadata!;
  const gross = grossForNet(m.netAmount);
  const data = m.kind === 'native'
    ? encodeFunctionData({ abi: ghostPayRouterAbi, functionName: 'payNative', args: [c.stealthAddress, m.netAmount, 9999999999n, a.ephemeralPublicKey as Hex, a.metadata as Hex] })
    : encodeFunctionData({ abi: ghostPayRouterAbi, functionName: 'payERC20', args: [m.token, c.stealthAddress, gross, m.netAmount, 9999999999n, a.ephemeralPublicKey as Hex, a.metadata as Hex] });
  const common = { blockHash: a.blockHash, blockNumber: `0x${a.blockNumber.toString(16)}`, from: PAYER, to: FAKE.router, transactionIndex: '0x0' };
  return {
    receipt: { ...common, status: '0x1', transactionHash: a.transactionHash ?? TX, logs: [announcementLog(c), ...transfers] },
    tx: { ...common, hash: a.transactionHash ?? TX, input: data, value: m.kind === 'native' ? `0x${gross.toString(16)}` : '0x0' },
  };
}
const base = (client: RpcClient, claim: ClaimedPayment) => ({ chain: { ...SEPOLIA, finalityDepth: 64 }, client, router: FAKE.router, announcer: ANN, claim });

describe('dedupeClaims', () => {
  it('collapses replays of the same (stealth address, ephemeral key) and prefers the router announcement', () => {
    const a = make({ caller: FAKE.announcer, net: 10n ** 12n, block: 90n });
    const router = { ...make().claim };
    const replay = {
      ...router,
      announcement: { ...router.announcement, caller: FAKE.announcer, blockNumber: 50n },
      viaRouter: false,
    };
    const genuineLater = { ...router, announcement: { ...router.announcement, blockNumber: 120n } };
    const r = dedupeClaims([replay, genuineLater, a.claim]);
    expect(r.items).toHaveLength(2);
    expect(r.duplicates).toBe(1);
    expect(r.items[0]?.viaRouter).toBe(true);
    // same pair, no router claim: the earliest block wins, then the lowest log index
    const d1 = { ...replay, announcement: { ...replay.announcement, blockNumber: 70n, logIndex: 9 } };
    const d2 = { ...replay, announcement: { ...replay.announcement, blockNumber: 70n, logIndex: 2 } };
    expect(dedupeClaims([d1, d2]).items.map((c) => c.announcement.logIndex)).toEqual([2]);
    expect(dedupeClaims([d2, d1]).items.map((c) => c.announcement.logIndex)).toEqual([2]);
    expect(dedupeClaims([d1, d2]).duplicates).toBe(1);
    expect(dedupeClaims([]).items).toEqual([]);
  });

  it('never drops one router payment for another that reuses its address and ephemeral key', () => {
    // The router moves funds in the transaction that announces, so each router log is its own transfer. Anyone can
    // copy a pending payment's address and ephemeral key and get a 1-unit router payment mined first.
    const genuine = make({ block: 100n, logIndex: 4, tx: `0x${'cd'.repeat(32)}` }).claim;
    const dustMetadata = buildErc20Metadata(Number.parseInt(genuine.announcement.metadata.slice(2, 4), 16), USDC_SEPOLIA, 1n);
    const frontRun: ClaimedPayment = {
      ...genuine,
      announcement: { ...genuine.announcement, metadata: hex(dustMetadata), blockNumber: 99n, blockHash: `0x${'ef'.repeat(32)}`, logIndex: 1, transactionHash: `0x${'ef'.repeat(32)}`, id: `0x${'ef'.repeat(32)}:1` },
      metadata: parseMetadata(hex(dustMetadata)),
    };
    for (const order of [[frontRun, genuine], [genuine, frontRun]]) {
      const kept = dedupeClaims(order);
      expect(kept.duplicates).toBe(0);
      expect(kept.items.map((c) => c.metadata?.netAmount).sort()).toEqual([1n, NET].sort());
      expect(kept.items.map((c) => c.announcement.transactionHash)).toEqual(order.map((c) => c.announcement.transactionHash));
    }
    // A free replay posted directly at the announcer is still dropped when any router payment exists for the pair.
    const replayHash: Hex = `0x${'12'.repeat(32)}`;
    const freeReplay = { ...genuine, announcement: { ...genuine.announcement, caller: FAKE.announcer, blockNumber: 50n, blockHash: replayHash, logIndex: 0 }, viaRouter: false };
    const mixed = dedupeClaims([freeReplay, frontRun, genuine]);
    expect(mixed.duplicates).toBe(1);
    expect(mixed.items.every((c) => c.viaRouter)).toBe(true);
    expect(mixed.items).toHaveLength(2);
    // The same router log seen twice (two sources, an overlapping page) is one payment.
    expect(dedupeClaims([genuine, { ...genuine }])).toEqual({ items: [genuine], duplicates: 1 });
  });

  it('F1: keeps every distinct router log of a pair in order of first appearance', () => {
    const router = { ...make().claim };
    // same group, both router (F1): every router record is its own item, in order of first appearance
    const e1 = { ...router, announcement: { ...router.announcement, blockNumber: 70n, logIndex: 9, id: `${BLOCK_HASH}:9` } };
    const e2 = { ...router, announcement: { ...router.announcement, blockNumber: 70n, logIndex: 2, id: `${BLOCK_HASH}:2` } };
    expect(dedupeClaims([e1, e2]).items.map((c) => c.announcement.logIndex)).toEqual([9, 2]);
    expect(dedupeClaims([e2, e1]).items.map((c) => c.announcement.logIndex)).toEqual([2, 9]);
    expect(dedupeClaims([e1, e2]).duplicates).toBe(0);
    // the exact same log seen twice is one item
    expect(dedupeClaims([e1, e1])).toEqual({ items: [e1], duplicates: 1 });
    expect(dedupeClaims([]).items).toEqual([]);
  });
  it('F1: a front-run router dust announcement for the same (S, E) never hides the genuine router payment', () => {
    const genuine = make({ block: 101n, logIndex: 7 }).claim;
    const dust: ClaimedPayment = {
      ...genuine,
      announcement: { ...genuine.announcement, blockNumber: 100n, logIndex: 1, id: `${BLOCK_HASH}:1`, transactionHash: `0x${'ee'.repeat(32)}` },
    };
    const replay = { ...genuine, announcement: { ...genuine.announcement, caller: FAKE.announcer, blockNumber: 99n, logIndex: 0, id: `${BLOCK_HASH}:0` }, viaRouter: false };
    const other = make({ caller: FAKE.announcer }).claim;
    const r = dedupeClaims([replay, dust, other, genuine]);
    // the first router record takes the replay's place; the later genuine router record is kept, not dropped
    expect(r.items).toEqual([dust, other, genuine]);
    expect(r.duplicates).toBe(1);
    // without any router record the earliest non-router record is kept
    const laterReplay = { ...replay, announcement: { ...replay.announcement, blockNumber: 140n, id: `${BLOCK_HASH}:x` } };
    expect(dedupeClaims([laterReplay, replay])).toEqual({ items: [replay], duplicates: 1 });
    // a non-router record after a router record is dropped
    expect(dedupeClaims([genuine, replay, dust])).toEqual({ items: [genuine, dust], duplicates: 1 });
  });
});

describe('verifyClaimedPayment', () => {
  it('RECEIVED: router announcement, canonical block, matching token Transfer; shows depth versus finality', async () => {
    const { claim } = make();
    const v = await verifyClaimedPayment({ ...base(await node({ claim, transferLogs: [transferLog(claim)], balance: NET }), claim), observeBalance: true });
    expect(v.status).toBe('received');
    expect(v.evidence).toEqual(['router-caller', 'block-hash', 'receipt', 'transfer-log']);
    expect(v.confirmations).toBe(51n);
    expect(v.final).toBe(false);
    expect(v.observedBalance).toBe(NET);
    const deep = await verifyClaimedPayment({ ...base(await node({ claim, transferLogs: [transferLog(claim)], head: 400n }), claim), observeBalance: true });
    expect(deep.final).toBe(true);
    expect(deep.observedBalance).toBe(0n); // already swept: still received, evidenced by the Transfer log
  });
  it('binds direct ERC20 payer-to-stealth evidence to exact calldata and receipt', async () => {
    const { claim } = make();
    const direct = directEvidence(claim, [transferLog(claim)]);
    const good = await verifyClaimedPayment(base(await node({ ...direct }), claim));
    expect(good.status).toBe('received');
    for (const bad of [
      { ...direct, tx: { ...direct.tx, from: FAKE.router } },
      { ...direct, tx: { ...direct.tx, to: FAKE.announcer } },
      { ...direct, tx: { ...direct.tx, input: '0x1234' } },
      { ...direct, tx: { ...direct.tx, blockHash: `0x${'ee'.repeat(32)}` } },
      { ...direct, receipt: { ...direct.receipt, logs: [announcementLog(claim)] } },
      { ...direct, receipt: { ...direct.receipt, logs: [announcementLog(claim), transferLog(claim, { topics: [TRANSFER_TOPIC, pad(FAKE.router), pad(claim.stealthAddress)] })] } },
      { ...direct, receipt: { ...direct.receipt, logs: [transferLog(claim)] } },
      { ...direct, receipt: { ...direct.receipt, status: '0x0' } },
    ]) expect((await verifyClaimedPayment(base(await node(bad), claim))).status).toBe('unverified-claim');
  });
  it.each([false, true])('samples the primary tip after all receipt reads, including a second provider (%s)', async (twoProviders) => {
    const { claim } = make({ token: 'native' });
    const world: World = { claim, head: 200n };
    const primary = await node(world);
    const reader = twoProviders ? await node({ claim, head: 164n }) : primary;
    const duringReceipt: RpcClient = { ...reader, request: async (method, params) => {
      const value = await reader.request(method, params);
      if (method === 'eth_getTransactionReceipt') world.head = 162n;
      return value;
    } };
    const input = twoProviders ? { ...base(primary, claim), secondaryClient: duringReceipt } : base(duringReceipt, claim);
    expect(await verifyClaimedPayment(input)).toMatchObject({ status: 'received', confirmations: 63n, final: false });
  });

  it('rechecks the primary token payment block after the secondary transaction read', async () => {
    const { claim } = make();
    const world: World = { claim, head: 200n, transferLogs: [transferLog(claim)] };
    const primary = await node(world);
    const reader = await node({ ...world });
    const secondaryClient: RpcClient = { ...reader, request: async (method, params) => {
      const value = await reader.request(method, params);
      if (method === 'eth_getTransactionByHash') world.canonicalHash = null;
      return value;
    } };
    const consumedTransfers = new Set<string>();
    const result = await verifyClaimedPayment({ ...base(primary, claim), secondaryClient, consumedTransfers });
    expect(result).toMatchObject({ status: 'unverified-claim', confirmations: 0n, final: false });
    expect(result.evidenceId).toBeUndefined();
    expect(consumedTransfers.size).toBe(0);
  });

  it.each(['single', 'primary', 'secondary'] as const)('withholds an orphaned %s payment block if a reorg crosses the final tip reads', async (which) => {
    const { claim } = make();
    const world: World = { claim, head: 200n, transferLogs: [transferLog(claim)] };
    const stable = await node({ ...world });
    const changing = await node(world);
    let tips = 0;
    const duringTip = (rpc: RpcClient): RpcClient => ({ ...rpc, blockNumber: async () => {
      const tip = await rpc.blockNumber();
      if (++tips === 2) world.canonicalHash = `0x${'ee'.repeat(32)}`;
      return tip;
    } });
    const consumedTransfers = new Set<string>();
    const input = which === 'single' ? base(duringTip(changing), claim)
      : which === 'primary' ? { ...base(changing, claim), secondaryClient: duringTip(stable) }
      : { ...base(duringTip(stable), claim), secondaryClient: changing };
    const result = await verifyClaimedPayment({ ...input, consumedTransfers });
    expect(tips).toBe(2);
    expect(result).toMatchObject({ status: 'unverified-claim', confirmations: 0n, final: false });
    expect(result.evidenceId).toBeUndefined();
    expect(result.evidenceBinding).toBeUndefined();
    expect(consumedTransfers.size).toBe(0);
  });

  it.each([99n, MAX_PLAUSIBLE_HEAD + 1n])('withholds credit when the final tip is inconsistent (%s)', async (head) => {
    const { claim } = make({ token: 'native' });
    const world: World = { claim, head: 200n };
    const reader = await node(world);
    let blockReads = 0;
    const client: RpcClient = { ...reader, getBlock: async (height) => {
      const block = await reader.getBlock(height);
      if (++blockReads === 2) world.head = head;
      return block;
    } };
    const consumedTransfers = new Set<string>();
    const result = await verifyClaimedPayment({ ...base(client, claim), consumedTransfers });
    expect(result).toMatchObject({ status: 'unverified-claim', confirmations: 0n, final: false });
    expect(result.evidenceId).toBeUndefined();
    expect(consumedTransfers.size).toBe(0);
  });

  it('does not accept evidence orphaned during receipt retrieval', async () => {
    const { claim } = make({ token: 'native' });
    const result = await verifyClaimedPayment(base(await node({ ...directEvidence(claim), reorgAfterEvidence: true }), claim));
    expect(result.status).toBe('unverified-claim');
  });
  it('honors cancellation during the final depth check without consuming the payment', async () => {
    const { claim } = make({ token: 'native' });
    const controller = new AbortController();
    let tips = 0;
    const client = await node({
      claim,
      get head() {
        if (++tips === 2) controller.abort();
        return 200n;
      },
    });
    const consumedTransfers = new Set<string>();
    const result = verifyClaimedPayment({ ...base(client, claim), consumedTransfers, signal: controller.signal });
    await expect(result).rejects.toMatchObject({ code: 'ABORTED' });
    expect(consumedTransfers.size).toBe(0);
  });
  it('honors cancellation during the final payment block recheck without consuming the transfer', async () => {
    const { claim } = make();
    const controller = new AbortController();
    let reads = 0;
    const client = await node({
      claim, head: 200n, transferLogs: [transferLog(claim)],
      get canonicalHash() {
        if (++reads === 3) controller.abort();
        return BLOCK_HASH;
      },
    });
    const consumedTransfers = new Set<string>();
    const result = verifyClaimedPayment({ ...base(client, claim), consumedTransfers, signal: controller.signal });
    await expect(result).rejects.toMatchObject({ code: 'ABORTED' });
    expect(reads).toBe(3);
    expect(consumedTransfers.size).toBe(0);
  });
  it('sanitizes unexpected provider errors instead of leaking raw payloads', async () => {
    const { claim } = make();
    const client = await node({});
    const broken = { ...client, blockNumber: () => Promise.reject(new Error('https://rpc.test/?apiKey=SECRET')) };
    const result = await verifyClaimedPayment(base(broken, claim));
    expect(result.status).toBe('unverified-claim');
    expect(result.reason).not.toMatch(/SECRET|rpc.test/);
  });
  it('NON-ROUTER announcements are never "received", whatever they claim', async () => {
    const { claim } = make({ caller: FAKE.announcer, net: 10n ** 30n });
    const calls: string[] = [];
    const v = await verifyClaimedPayment(base(await node({ claim, transferLogs: [transferLog(claim)], calls }), claim));
    expect(v.status).toBe('unverified-announcement');
    expect(v.reason).toMatch(/Anyone can post/);
    expect(v.evidence).toEqual([]);
    expect(calls).not.toContain('eth_getLogs');
  });
  it('does not read balances of unlisted (attacker-named) tokens', async () => {
    const evil = '0x00000000000000000000000000000000deadbeef' as Address;
    const { claim } = make({ caller: FAKE.announcer, token: evil });
    const calls: string[] = [];
    const v = await verifyClaimedPayment(base(await node({ calls, balance: 5n }), claim));
    expect(v.observedBalance).toBeUndefined();
    expect(calls).not.toContain('eth_call');
  });
  it('does not reveal a matched stealth address through balance reads by default', async () => {
    const { claim } = make({ caller: FAKE.announcer });
    const calls: string[] = [];
    await verifyClaimedPayment(base(await node({ calls, balance: 5n }), claim));
    expect(calls).not.toContain('eth_getBalance');
    expect(calls).not.toContain('eth_call');
  });
  it('router claim without a matching Transfer is unverified', async () => {
    const { claim } = make();
    const w = (logs: unknown[]) => node({ claim, transferLogs: logs });
    for (const logs of [
      [],
      [transferLog(claim, { data: word(NET + 1n) })],
      [transferLog(claim, { address: FAKE.announcer })],
      [transferLog(claim, { blockHash: `0x${'ee'.repeat(32)}` })],
      [transferLog(claim, { topics: [TRANSFER_TOPIC, pad(FAKE.announcer), pad(claim.stealthAddress)] })],
      [transferLog(claim, { topics: [TRANSFER_TOPIC, pad(FAKE.router), pad(FAKE.announcer)] })],
      [transferLog(claim, { topics: [`0x${'00'.repeat(32)}`, pad(FAKE.router), pad(claim.stealthAddress)] })],
      [transferLog(claim, { topics: [TRANSFER_TOPIC, 1, pad(claim.stealthAddress)] })],
      [transferLog(claim, { transactionHash: `0x${'ee'.repeat(32)}` })],
      [transferLog(claim, { blockNumber: '0x65' })],
      [transferLog(claim, { logIndex: '0x1000000' })],
      [transferLog(claim, { removed: true })],
      [transferLog(claim, { data: '0x12' })],
      [null],
    ]) {
      const v = await verifyClaimedPayment(base(await w(logs), claim));
      expect(v.status).toBe('unverified-claim');
      expect(v.reason).toMatch(/Transfer|router transaction|announcement/);
    }
  });
  it('a non-canonical block hash or a missing block is unverified (fabricated or reorged log)', async () => {
    const { claim } = make();
    expect((await verifyClaimedPayment(base(await node({ claim, canonicalHash: `0x${'ee'.repeat(32)}`, transferLogs: [transferLog(claim)] }), claim))).reason).toMatch(/canonical hash/);
    expect((await verifyClaimedPayment(base(await node({ claim, canonicalHash: null }), claim))).status).toBe('unverified-claim');
  });
  it('RPC failure degrades to unverified instead of throwing', async () => {
    const { claim } = make();
    const v = await verifyClaimedPayment(base(await node({ failAll: true }), claim));
    expect(v.status).toBe('unverified-claim');
    expect(v.reason).toMatch(/could not confirm/);
    const v2 = await verifyClaimedPayment({ ...base(await node({ claim, failBalance: true, transferLogs: [transferLog(claim)] }), claim), observeBalance: true });
    expect(v2.status).toBe('received');
    expect(v2.observedBalance).toBeUndefined();
  });
  it('requires chain-bound allowlisted metadata and reconciled exact evidence', async () => {
    const evil = '0x00000000000000000000000000000000deadbeef' as Address;
    const { claim: unknownToken } = make({ token: evil });
    expect((await verifyClaimedPayment(base(await node({ claim: unknownToken, transferLogs: [transferLog(unknownToken)] }), unknownToken))).status).toBe('unverified-claim');
    const { claim } = make();
    const goodLog = transferLog(claim);
    const primary = await node({ claim, transferLogs: [goodLog] });
    const secondary = await node({ claim, transferLogs: [transferLog(claim, { data: word(NET + 1n) })] });
    const reconciled = await verifyClaimedPayment({ ...base(primary, claim), secondaryClient: secondary });
    expect(reconciled.status).toBe('unverified-claim');
    expect(reconciled.reason).toMatch(/providers did not agree/);
    const wrongChain = await verifyClaimedPayment({ ...base(primary, claim), chain: { ...SEPOLIA, chainId: 1 } });
    expect(wrongChain.status).toBe('unverified-claim');
  });
  it('consumes each matching transfer once and only after successful verification', async () => {
    const { claim } = make();
    const consumed = new Set<string>();
    const input = { ...base(await node({ claim, transferLogs: [transferLog(claim)] }), claim), consumedTransfers: consumed };
    const first = await verifyClaimedPayment(input);
    expect(first.status).toBe('received');
    expect(first.evidenceId).toBeDefined();
    expect(consumed.size).toBe(1);
    const second = await verifyClaimedPayment(input);
    expect(second.status).toBe('unverified-claim');
    expect(second.reason).toMatch(/already been credited/);
    const empty = new Set<string>();
    const failed = await verifyClaimedPayment({ ...input, consumedTransfers: empty, client: await node({}) });
    expect(failed.status).toBe('unverified-claim');
    expect(empty.size).toBe(0);
  });
  it('rejects providers that disagree on the direct payer even at identical transaction and log positions', async () => {
    const { claim } = make();
    const otherPayer = '0x2222222222222222222222222222222222222222' as Address;
    const differentLog = transferLog(claim, { topics: [TRANSFER_TOPIC, pad(otherPayer), pad(claim.stealthAddress)] });
    const different = directEvidence(claim, [differentLog]);
    different.tx['from'] = otherPayer;
    different.receipt['from'] = otherPayer;
    const primary = await node({ claim, transferLogs: [transferLog(claim)] });
    const secondary = await node({ claim, tx: different.tx, receipt: different.receipt });
    const result = await verifyClaimedPayment({ ...base(primary, claim), secondaryClient: secondary });
    expect(result.status).toBe('unverified-claim');
    expect(result.reason).toMatch(/providers did not agree/);
  });
  it('rejects contradictory receipt sender and transaction chain fields', async () => {
    const { claim } = make();
    const direct = directEvidence(claim, [transferLog(claim)]);
    for (const world of [
      { claim, tx: direct.tx, receipt: { ...direct.receipt, from: '0x2222222222222222222222222222222222222222' } },
      { claim, tx: { ...direct.tx, chainId: '0x1' }, receipt: direct.receipt },
    ]) expect((await verifyClaimedPayment(base(await node(world), claim))).status).toBe('unverified-claim');
  });
  it('does not reuse one transaction Transfer for a different ephemeral announcement to the same address', async () => {
    const { claim } = make();
    const second = { ...claim, announcement: { ...claim.announcement, ephemeralPublicKey: `0x02${'55'.repeat(32)}`, logIndex: claim.announcement.logIndex + 1 } };
    const consumedTransfers = new Set<string>();
    const client = await node({ claim, transferLogs: [transferLog(claim)] });
    const first = await verifyClaimedPayment({ ...base(client, claim), consumedTransfers });
    const replay = await verifyClaimedPayment({ ...base(client, second), consumedTransfers });
    expect(first.status).toBe('received');
    expect(replay.status).toBe('unverified-claim');
    expect(replay.reason).toMatch(/bound to this exact announcement/);
  });
  it('F1: one Transfer cannot be credited to two router announcements of the same (S, E) in one transaction', async () => {
    const { claim } = make({ logIndex: 4 });
    const second = { ...claim, announcement: { ...claim.announcement, logIndex: 6, id: `${BLOCK_HASH}:6` } };
    const direct = directEvidence(claim, [transferLog(claim)]);
    const receipt = { ...direct.receipt, logs: [transferLog(claim), announcementLog(claim), announcementLog(second)] };
    const client = await node({ claim, tx: direct.tx, receipt });
    // both survive dedupe now, so the evidence ledger is what keeps the single Transfer from counting twice
    expect(dedupeClaims([claim, second]).items).toHaveLength(2);
    const consumedTransfers = new Set<string>();
    const first = await verifyClaimedPayment({ ...base(client, claim), consumedTransfers });
    const again = await verifyClaimedPayment({ ...base(client, second), consumedTransfers });
    expect(first.status).toBe('received');
    expect(again.status).toBe('unverified-claim');
    expect(again.reason).toMatch(/already been credited/);
    expect(again.evidenceId).toBeUndefined();
    expect(consumedTransfers.size).toBe(1);
  });
  it('router announcement with foreign metadata is unverified', async () => {
    const { claim } = make();
    const v = await verifyClaimedPayment(base(await node({}), { ...claim, metadata: undefined }));
    expect(v.status).toBe('unverified-claim');
    expect(v.reason).toMatch(/not in the router layout/);
  });
  it('block ahead of the head gives 0 confirmations', async () => {
    const { claim } = make({ block: 500n });
    const v = await verifyClaimedPayment(base(await node({ claim, head: 150n, transferLogs: [transferLog(claim)] }), claim));
    expect(v.confirmations).toBe(0n);
  });

  it('refuses an implausible verification head without crediting the transfer, while accepting the exact head limit', async () => {
    const { claim } = make({ block: MAX_PLAUSIBLE_HEAD - 63n });
    const consumedTransfers = new Set<string>();
    const calls: string[] = [];
    const check = async (head: bigint) => verifyClaimedPayment({
      ...base(await node({ claim, head, transferLogs: [transferLog(claim)], calls }), claim),
      consumedTransfers,
    });
    const refused = await check(MAX_PLAUSIBLE_HEAD + 1n);
    expect(refused).toMatchObject({ status: 'unverified-claim', confirmations: 0n, final: false });
    expect(refused.reason).toMatch(/could not confirm/);
    expect(refused.evidenceId).toBeUndefined();
    expect(consumedTransfers.size).toBe(0);
    expect(calls.filter((method) => method !== 'eth_chainId')).toEqual(['eth_blockNumber']);
    expect(await check(MAX_PLAUSIBLE_HEAD)).toMatchObject({ status: 'received', confirmations: 64n, final: true });
    expect(consumedTransfers.size).toBe(1);
  });

  it('does not read stealth balance before head plausibility and canonical block checks pass', async () => {
    const { claim } = make({ block: MAX_PLAUSIBLE_HEAD - 10n });
    const badHeadCalls: string[] = [];
    const badHead = await verifyClaimedPayment({
      ...base(await node({ claim, head: MAX_PLAUSIBLE_HEAD + 1n, transferLogs: [transferLog(claim)], calls: badHeadCalls }), claim),
      observeBalance: true,
    });
    expect(badHead.status).toBe('unverified-claim');
    expect(badHead).not.toHaveProperty('observedBalance');
    expect(badHeadCalls.filter((m) => m !== 'eth_chainId')).toEqual(['eth_blockNumber']);

    const badBlockCalls: string[] = [];
    const badBlock = await verifyClaimedPayment({
      ...base(await node({ claim, canonicalHash: `0x${'ab'.repeat(32)}`, transferLogs: [transferLog(claim)], calls: badBlockCalls }), claim),
      observeBalance: true,
    });
    expect(badBlock.status).toBe('unverified-claim');
    expect(badBlock).not.toHaveProperty('observedBalance');
    expect(badBlockCalls).not.toContain('eth_call');
    expect(badBlockCalls).not.toContain('eth_getBalance');
  });

  describe('native', () => {
    const nativeOk = (c: ClaimedPayment) => directEvidence(c);
    it('does not use an existing balance as proof of a native payment', async () => {
      const { claim } = make({ token: 'native' });
      const v = await verifyClaimedPayment(base(await node({ balance: NET }), claim));
      expect(v.status).toBe('unverified-claim');
      expect(v.evidence).toEqual(['router-caller', 'block-hash']);
    });
    it('received after a sweep when the receipt shows a successful router call carrying enough value', async () => {
      const { claim } = make({ token: 'native' });
      const v = await verifyClaimedPayment(base(await node({ balance: 0n, ...nativeOk(claim) }), claim));
      expect(v.status).toBe('received');
      expect(v.evidence).toContain('receipt');
    });
    it('rejects native calldata or announcement bytes unrelated to the claimed receipt', async () => {
      const { claim } = make({ token: 'native' });
      const valid = nativeOk(claim);
      const originalLog = (valid.receipt['logs'] as Record<string, unknown>[])[0]!;
      for (const bad of [
        { ...valid, tx: { ...valid.tx, input: '0x1234' } },
        { ...valid, tx: { ...valid.tx, blockHash: `0x${'ee'.repeat(32)}` } },
        { ...valid, receipt: { ...valid.receipt, logs: [{ ...originalLog, data: '0x' }] } },
        { ...valid, receipt: { ...valid.receipt, logs: [{ ...originalLog, removed: true }] } },
        { ...valid, receipt: { ...valid.receipt, logs: new Array(2001).fill(originalLog) } },
      ]) expect((await verifyClaimedPayment(base(await node(bad), claim))).status).toBe('unverified-claim');
    });
    it('unverified when neither balance nor receipt supports the claim', async () => {
      const { claim } = make({ token: 'native' });
      const ok = nativeOk(claim);
      const cases: World[] = [
        { balance: 1n },
        { balance: 0n, receipt: { ...ok.receipt, status: '0x0' }, tx: ok.tx },
        { balance: 0n, receipt: { ...ok.receipt, blockHash: `0x${'ee'.repeat(32)}` }, tx: ok.tx },
        { balance: 0n, receipt: { ...ok.receipt, logs: [{ address: ANN, logIndex: '0x99' }] }, tx: ok.tx },
        { balance: 0n, receipt: { ...ok.receipt, logs: 'x' }, tx: ok.tx },
        { balance: 0n, receipt: ok.receipt, tx: { ...ok.tx, to: FAKE.announcer } },
        { balance: 0n, receipt: ok.receipt, tx: { ...ok.tx, value: '0x1' } },
        { balance: 0n, receipt: null, tx: ok.tx },
        { balance: 0n, receipt: ok.receipt, tx: null },
      ];
      for (const w of cases) expect((await verifyClaimedPayment(base(await node(w), claim))).status).toBe('unverified-claim');
      const noTx = make({ token: 'native', tx: null }).claim;
      expect((await verifyClaimedPayment(base(await node({ balance: 0n, ...nativeOk(noTx) }), noTx))).status).toBe('unverified-claim');
    });
  });
});

describe('checkAnnouncementDeep', () => {
  it('finds a payment whose payer published a WRONG view tag, which the tag filter misses (D4)', () => {
    const { claim } = make({ wrongTag: true });
    const a = claim.announcement;
    expect(checkAnnouncement(a, keys.viewingSecret, keys.spendingPublicKey).matches).toBe(false);
    const deep = checkAnnouncementDeep(a, keys.viewingSecret, keys.spendingPublicKey);
    expect(deep.matches).toBe(true);
    expect(deep.matches && deep.tagMatches).toBe(false);
  });
  it('does not match other recipients, tampered addresses or malformed input, and never throws', () => {
    const { claim } = make();
    const a = claim.announcement;
    const stranger = generateKeySet();
    expect(checkAnnouncementDeep(a, stranger.viewingSecret, stranger.spendingPublicKey).matches).toBe(false);
    expect(checkAnnouncementDeep({ ...a, stealthAddress: FAKE.router }, keys.viewingSecret, keys.spendingPublicKey).matches).toBe(false);
    expect(checkAnnouncementDeep({ ...a, stealthAddress: 'nope' }, keys.viewingSecret, keys.spendingPublicKey).matches).toBe(false);
    expect(checkAnnouncementDeep({ ...a, ephemeralPublicKey: '0x1234' }, keys.viewingSecret, keys.spendingPublicKey).matches).toBe(false);
    expect(checkAnnouncementDeep({ ...a, ephemeralPublicKey: `0x02${'ff'.repeat(32)}` }, keys.viewingSecret, keys.spendingPublicKey).matches).toBe(false);
    expect(checkAnnouncementDeep({ ...a, metadata: '0x' }, keys.viewingSecret, keys.spendingPublicKey).matches).toBe(false);
    expect(checkAnnouncementDeep({ ...a, metadata: 'zz' }, keys.viewingSecret, keys.spendingPublicKey).matches).toBe(false);
    expect(checkAnnouncementDeep({ ...a, schemeId: 2n }, keys.viewingSecret, keys.spendingPublicKey).matches).toBe(false);
  });
});

describe('verifyPaymentByTxHash', () => {
  function receiptFor(claims: ClaimedPayment[], over: Record<string, unknown> = {}): unknown {
    return {
      status: '0x1',
      from: PAYER,
      to: FAKE.router,
      transactionHash: TX,
      blockNumber: '0x64',
      blockHash: BLOCK_HASH,
      logs: [...claims.map((c, i) => ({
        address: ANN,
        topics: [ANNOUNCEMENT_TOPIC, word(1n), pad(c.stealthAddress), pad(c.announcement.caller)],
        data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [c.announcement.ephemeralPublicKey as Hex, c.announcement.metadata as Hex]),
        transactionHash: TX,
        blockNumber: '0x64',
        blockHash: BLOCK_HASH,
        logIndex: `0x${(i + 4).toString(16)}`,
      })), ...claims.filter((c) => c.metadata?.kind === 'erc20').map((c) => transferLog(c))],
      ...over,
    };
  }
  const input = (client: RpcClient, txHash: string = TX) => ({
    chain: { ...SEPOLIA, finalityDepth: 64 },
    client,
    router: FAKE.router,
    announcer: ANN,
    txHash,
    viewingSecret: keys.viewingSecret,
    spendingPublicKey: keys.spendingPublicKey,
  });

  it('finds and verifies a payment even though the payer published a wrong view tag', async () => {
    const { claim } = make({ wrongTag: true });
    const w: World = { claim, receipt: receiptFor([claim]), transferLogs: [transferLog(claim)] };
    const res = await verifyPaymentByTxHash(input(await node(w)));
    expect(res).toHaveLength(1);
    expect(res[0]?.tagMatches).toBe(false);
    expect(res[0]?.verification.status).toBe('received');
    expect(res[0]?.claim.stealthAddress).toBe(claim.stealthAddress);
  });
  it('ignores announcements for other recipients and non-router announcements in the same transaction', async () => {
    const mine = make().claim;
    const fake = make({ caller: FAKE.announcer }).claim; // for the same seller but not from the router
    const strangerPay = deriveStealthPayment(encodeMetaAddress(generateKeySet()));
    const stranger: ClaimedPayment = { ...mine, stealthAddress: strangerPay.stealthAddress, announcement: { ...mine.announcement, stealthAddress: strangerPay.stealthAddress, ephemeralPublicKey: hex(strangerPay.ephemeralPublicKey) } };
    const w: World = { receipt: receiptFor([fake, stranger]), transferLogs: [] };
    expect(await verifyPaymentByTxHash(input(await node(w)))).toEqual([]);
  });
  it('skips hostile log entries without failing', async () => {
    const mine = make().claim;
    const r = receiptFor([mine]) as { logs: unknown[] };
    r.logs.unshift(null, { address: '0x00000000000000000000000000000000deadbeef', topics: [] }, { address: ANN, topics: 'x' }, { address: ANN, topics: [ANNOUNCEMENT_TOPIC] }, { address: ANN, topics: [ANNOUNCEMENT_TOPIC, word(1n), word(1n), word(2n)], data: '0x', blockNumber: '0x64', blockHash: BLOCK_HASH, logIndex: '0x1' });
    const res = await verifyPaymentByTxHash(input(await node({ claim: mine, receipt: r, transferLogs: [transferLog(mine)] })));
    expect(res).toHaveLength(1);
  });
  it('rejects bad input, unknown, failed and malformed receipts', async () => {
    const mine = make().claim;
    await expect(verifyPaymentByTxHash(input(await node({}), '0x12'))).rejects.toThrow(/INVALID_INPUT/);
    await expect(verifyPaymentByTxHash(input(await node({})))).rejects.toThrow(/does not know/);
    await expect(verifyPaymentByTxHash(input(await node({ receipt: receiptFor([mine], { status: '0x0' }) })))).rejects.toThrow(/did not succeed/);
    await expect(verifyPaymentByTxHash(input(await node({ receipt: 'x' })))).rejects.toThrow(/malformed receipt/);
    await expect(verifyPaymentByTxHash(input(await node({ receipt: receiptFor([mine], { logs: 'x' }) })))).rejects.toThrow(/malformed receipt logs/);
    await expect(verifyPaymentByTxHash(input(await node({ receipt: receiptFor([mine], { logs: new Array(2001).fill(null) }) })))).rejects.toThrow(/malformed receipt logs/);
  });
  it('returns a fixed typed error for unexpected provider failures', async () => {
    const client = await node({});
    const broken = { ...client, request: () => Promise.reject(new Error('https://rpc.test/?apiKey=SECRET')) };
    await expect(verifyPaymentByTxHash(input(broken))).rejects.toMatchObject({ code: 'RPC_FAILURE', message: 'RPC_FAILURE: your RPC could not verify this transaction' });
  });
  it('lowercases the hash it sends', async () => {
    const mine = make().claim;
    const res = await verifyPaymentByTxHash(input(await node({ claim: mine, receipt: receiptFor([mine]), transferLogs: [transferLog(mine)] }), TX.toUpperCase().replace('0X', '0x')));
    expect(res).toHaveLength(1);
  });
  it('refuses a matching receipt block hash from the wrong height before checking announcements', async () => {
    const claim = make().claim;
    const reader = await node({ claim, receipt: receiptFor([claim]), transferLogs: [transferLog(claim)] });
    const reads: bigint[] = [];
    const client: RpcClient = { ...reader, getBlock: async (height) => {
      reads.push(height);
      const block = await reader.getBlock(height);
      return block === null ? null : { ...block, number: height + 1n };
    } };
    await expect(verifyPaymentByTxHash(input(client))).rejects.toMatchObject({
      code: 'PAYMENT_UNVERIFIED', message: 'PAYMENT_UNVERIFIED: receipt block is not canonical',
    });
    expect(reads).toEqual([100n]);
  });
  it('requires the receipt and its announcements to bind to the requested canonical transaction', async () => {
    const mine = make().claim;
    const valid = receiptFor([mine]) as { logs: Record<string, unknown>[] };
    const wrongReceiptTx = await node({ receipt: { ...valid, transactionHash: `0x${'ee'.repeat(32)}` }, transferLogs: [transferLog(mine)] });
    await expect(verifyPaymentByTxHash(input(wrongReceiptTx))).rejects.toThrow(/receipt transaction hash does not match/);
    const wrongBlock = await node({ receipt: { ...valid, blockHash: `0x${'ee'.repeat(32)}` }, transferLogs: [transferLog(mine)] });
    await expect(verifyPaymentByTxHash(input(wrongBlock))).rejects.toThrow(/receipt block is not canonical/);
    const forgedLogHash = { ...valid, logs: [{ ...valid.logs[0], transactionHash: `0x${'ee'.repeat(32)}` }] };
    expect(await verifyPaymentByTxHash(input(await node({ receipt: forgedLogHash, transferLogs: [transferLog(mine)] })))).toEqual([]);
  });

  it('refuses a lagging head before querying block/tx and refuses wrong chainId or bad blockNumber in verifyPaymentByTxHash', async () => {
    const mine = make().claim;
    const calls: string[] = [];
    const lagging = await node({ claim: mine, head: mine.announcement.blockNumber - 1n, transferLogs: [transferLog(mine)], calls });
    const res = await verifyClaimedPayment(base(lagging, mine));
    expect(res.status).toBe('unverified-claim');
    expect(calls).not.toContain('eth_getBlockByNumber');
    expect(calls).not.toContain('eth_getTransactionReceipt');
    expect(calls).not.toContain('eth_getTransactionByHash');

    const wrongCalls: string[] = [];
    const wrongBase = await node({ claim: mine, calls: wrongCalls });
    const wrongChain: RpcClient = { ...wrongBase, chainId: 1 };
    await expect(verifyPaymentByTxHash(input(wrongChain))).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
    expect(wrongCalls).not.toContain('eth_getTransactionReceipt');

    const badBlockHeight = await node({ receipt: receiptFor([mine], { blockNumber: '0x10000000000000000' }) });
    await expect(verifyPaymentByTxHash(input(badBlockHeight))).rejects.toMatchObject({ code: 'RPC_FAILURE' });
    const badBlockFormat = await node({ receipt: receiptFor([mine], { blockNumber: 'not-a-quantity' }) });
    await expect(verifyPaymentByTxHash(input(badBlockFormat))).rejects.toMatchObject({ code: 'RPC_FAILURE' });
  });
});
