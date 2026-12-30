import { afterEach, describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import { MAX_LOG_RANGE_BLOCKS, SHIELD_TOPIC } from '../chain.js';
import { CAPTURE } from '../fixtures.testutil.js';
import type { ChainReceipt } from '../port.js';
import {
  InMemoryRestoreSessionStore, buildInventory, decodeInventory, encodeInventory, railgunWalletFingerprint, restoreRailgunWallet, type InventoryIntent, type RailgunRestorePort,
  type RestoreSessionPort, type RestoreSessionRecord,
} from '../recovery/index.js';
import { digestN, errReason } from '../recovery/recovery.testutil.js';
import { FakeChain, PAYER_0ZK, PAYEE_0ZK, PROXY, eventLog, lower, receiptOf } from '../testkit.testutil.js';
import { createRuntimeClient, type RuntimeClient } from './client.js';
import { FakeRuntime, NEVER, Refusal, seed, type FakeRuntimeOptions, type HandlerContext } from './fake-runtime.testutil.js';
import { createRuntimeRestorePort } from './restore-port.js';

const open: RuntimeClient[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.stop()));
});

interface Rig { readonly chain: FakeChain; readonly runtime: FakeRuntime; readonly client: RuntimeClient; readonly port: RailgunRestorePort; readonly words: Uint8Array<ArrayBuffer>[] }
/** A started runtime and a chain that holds the captured transactions. */
async function rig(o: FakeRuntimeOptions = {}): Promise<Rig> {
  const chain = new FakeChain();
  const runtime = new FakeRuntime(o);
  const client = createRuntimeClient(runtime.options());
  open.push(client);
  await client.start();
  for (const s of [CAPTURE.shield, CAPTURE.transfer]) chain.receipts.set(lower(s.receipt.transactionHash), receiptOf(s));
  chain.spent.add(`0:${NULLIFIER}`);
  const words: Uint8Array<ArrayBuffer>[] = [];
  const mnemonic = (): Uint8Array<ArrayBuffer> => {
    const w = seed();
    words.push(w);
    return w;
  };
  return { chain, runtime, client, words, port: createRuntimeRestorePort({ client, reader: chain, proxy: PROXY, mnemonic }) };
}

const TRANSFER = lower(CAPTURE.transfer.receipt.transactionHash);
const SHIELD = lower(CAPTURE.shield.receipt.transactionHash);
const NULLIFIER = lower(CAPTURE.transfer.nullifiers[0] as string);
const NPK = ((): string => {
  // Shield event words: treeNumber, startPosition, three offsets, the number of commitments, then the npk of the first one.
  const l = receiptOf(CAPTURE.shield).logs.find((x) => x.topics[0] === SHIELD_TOPIC) as ChainReceipt['logs'][number];
  return `0x${l.data.slice(2 + 64 * 6, 2 + 64 * 7)}`;
})();
const OTHER = `0x${'0e'.repeat(32)}` as const;
const FAILED = 'RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED';
/** The reason, or `threw` for an error the restore flow turns into CHAIN_READ_FAILED by itself. */
const failure = async (p: Promise<unknown>): Promise<string> => p.then(() => 'accepted', async (e: unknown) => errReason(() => Promise.reject(e as Error)).catch(() => 'threw'));

describe('RT-R01: chain evidence comes from the chain reader', () => {
  it('RT-R01: head, nullifiers, receipts and the shield search never call the runtime', async () => {
    const { chain, runtime, client, port } = await rig();
    const asked = runtime.worker.received.length;
    expect(await port.headBlock(31337)).toBe(1000);
    expect(await port.nullifierStatus(31337, 0, OTHER)).toEqual({ spent: false });
    expect(await port.nullifierStatus(31337, 0, NULLIFIER)).toEqual({ spent: true, blockNumber: CAPTURE.transfer.receipt.blockNumber, txHash: TRANSFER });
    expect(await port.receipt(31337, TRANSFER)).toEqual({ status: 'success', blockNumber: CAPTURE.transfer.receipt.blockNumber, to: PROXY, input: CAPTURE.transfer.transaction.data, logs: receiptOf(CAPTURE.transfer).logs });
    expect(await port.receipt(31337, OTHER)).toEqual({ status: 'not-found' });
    expect(await port.findShieldTransaction?.(31337, NPK, 0)).toBe(SHIELD);
    expect(await port.findShieldTransaction?.(31337, OTHER, 0)).toBeNull();
    expect(runtime.worker.received.length).toBe(asked);
    // They also work without any runtime.
    await client.stop();
    expect(await port.headBlock(31337)).toBe(1000);
    chain.down.add('getBlockNumber');
    expect(await failure(port.headBlock(31337))).not.toBe('accepted');
  });
  it('RT-R01: a runtime that lies about the scan cannot change the evidence', async () => {
    const { port } = await rig({ on: { 'restore.scan': () => ({ scannedToBlock: 5_000_000 }) } });
    expect(await port.scan(31337, 0, () => Promise.resolve())).toBe(5_000_000);
    expect(await port.headBlock(31337)).toBe(1000);
  });
  it('RT-R01: evidence of another chain is refused', async () => {
    const { chain, port } = await rig();
    chain.chainId = 11155111;
    for (const p of [port.headBlock(31337), port.nullifierStatus(31337, 0, OTHER), port.receipt(31337, OTHER), port.findShieldTransaction?.(31337, OTHER, 0)]) expect(await failure(p as Promise<unknown>)).toBe(FAILED);
  });
  it('RT-R01: a spent nullifier whose event cannot be found is an error, never unspent', async () => {
    const { chain, port } = await rig();
    chain.receipts.delete(TRANSFER);
    expect(await failure(port.nullifierStatus(31337, 0, NULLIFIER))).toBe(FAILED);
    chain.down.add('getLogs');
    expect(await failure(port.nullifierStatus(31337, 0, NULLIFIER))).not.toBe('accepted');
  });
  it('RT-R01: the event must name the same tree', async () => {
    const { chain, port } = await rig();
    chain.receipts.set(TRANSFER, { ...receiptOf(CAPTURE.transfer), logs: [eventLog('Nullified', [1, [NULLIFIER]])] });
    expect(await failure(port.nullifierStatus(31337, 0, NULLIFIER))).toBe(FAILED);
  });
  it('RT-R01: a receipt without its transaction or with another hash is an error', async () => {
    const { chain, port } = await rig();
    chain.txs.delete(TRANSFER);
    expect(await failure(port.receipt(31337, TRANSFER))).toBe(FAILED);
    chain.txs.set(TRANSFER, { hash: SHIELD, from: PROXY, to: PROXY, input: '0x' });
    expect(await failure(port.receipt(31337, TRANSFER))).toBe(FAILED);
    chain.receipts.set(OTHER, receiptOf(CAPTURE.transfer));
    expect(await failure(port.receipt(31337, OTHER))).toBe(FAILED);
  });
  it('RT-R01: a shield search that could not read every block is an error, not null', async () => {
    const { chain, port } = await rig();
    const all = chain.getLogs.bind(chain);
    chain.getLogs = (q) => (q.fromBlock <= 500n && 500n <= q.toBlock ? Promise.reject(new Error('limit')) : all(q));
    expect(await failure(port.findShieldTransaction?.(31337, OTHER, 0) as Promise<unknown>)).toBe(FAILED);
    // A note that is found is evidence on its own.
    expect(await port.findShieldTransaction?.(31337, NPK, 0)).toBe(SHIELD);
  });
  it('RT-R01: a head below the start of the search is an error', async () => {
    const { port } = await rig();
    expect(await failure(port.findShieldTransaction?.(31337, OTHER, 1001) as Promise<unknown>)).toBe(FAILED);
  });
  it('RT-R01: the searches cover more than one log window and end at a bound', async () => {
    const { chain, port } = await rig();
    const late = MAX_LOG_RANGE_BLOCKS * 2n + 5n;
    chain.block = MAX_LOG_RANGE_BLOCKS * 3n;
    chain.receipts.set(TRANSFER, { ...receiptOf(CAPTURE.transfer), blockNumber: late });
    chain.receipts.set(SHIELD, { ...receiptOf(CAPTURE.shield), blockNumber: late });
    expect(await port.nullifierStatus(31337, 0, NULLIFIER)).toMatchObject({ blockNumber: Number(late) });
    expect(await port.findShieldTransaction?.(31337, NPK, 7)).toBe(SHIELD);
    expect(await port.findShieldTransaction?.(31337, OTHER, 7)).toBeNull();
    chain.block = MAX_LOG_RANGE_BLOCKS * 11n;
    chain.logQueries = [];
    expect(await failure(port.findShieldTransaction?.(31337, OTHER, 0) as Promise<unknown>)).toBe(FAILED);
    expect(chain.logQueries.every((q) => q.toBlock < MAX_LOG_RANGE_BLOCKS * 10n)).toBe(true);
    chain.receipts.delete(TRANSFER);
    expect(await failure(port.nullifierStatus(31337, 0, NULLIFIER))).toBe(FAILED);
  });
});

describe('restore port over the runtime', () => {
  it('derives the address from the words and leaves none of them readable', async () => {
    const { port, words, runtime } = await rig();
    expect(await port.deriveRailgunAddress()).toBe(PAYER_0ZK);
    expect(words.map((w) => w.byteLength)).toEqual([0]);
    expect(runtime.worker.ops()).toEqual(['boot', 'wallet.derive']);
  });
  it('reads the local state with the fingerprint of the loaded wallet', async () => {
    const { port } = await rig();
    expect(await port.readLocalState(31337)).toMatchObject({ walletLoaded: true, scannedToBlock: 1000, walletFingerprint: await railgunWalletFingerprint(PAYER_0ZK) });
  });
  it('a scan below the creation block of the engine wallet says that repeating it does not help', async () => {
    const { port } = await rig({ on: { 'restore.scan': () => { throw new Refusal('wallet-mismatch'); } } });
    const e: unknown = await port.scan(31337, 0, () => Promise.resolve()).catch((x: unknown) => x);
    expect(e).toMatchObject({ reason: 'SCAN_INCOMPLETE', detail: 'scan-starts-too-late' });
  });
  it('other scan errors pass through', async () => {
    const { port } = await rig({ on: { 'restore.scan': () => { throw new Refusal('sync-incomplete'); } } });
    await expect(port.scan(31337, 0, () => Promise.resolve())).rejects.toMatchObject({ code: 'sync-incomplete' });
  });
});

describe('restoreRailgunWallet over the runtime', () => {
  const spend: InventoryIntent = {
    intentDigest: digestN(1), chainId: 31337, state: 'submitted', everSubmitted: true, txHash: TRANSFER, nullifiers: [{ treeNumber: 0, nullifier: NULLIFIER }], includedBlock: null,
    txKeccak: [keccak256(CAPTURE.transfer.transaction.data)], npk: null,
  };
  const deposit: InventoryIntent = {
    intentDigest: digestN(2), chainId: 31337, state: 'submitted', everSubmitted: true, txHash: null, nullifiers: [], includedBlock: null, txKeccak: [keccak256(CAPTURE.shield.transaction.data)], npk: NPK,
  };
  async function args(port: RailgunRestorePort, address = PAYER_0ZK): Promise<Parameters<typeof restoreRailgunWallet>[0]> {
    const inventory = await decodeInventory(await encodeInventory(buildInventory({
      walletFingerprint: await railgunWalletFingerprint(address), derivationIndex: 0, usesMnemonicPassword: false, sequence: 1, journalCoverage: 'complete',
      chains: [{ chainId: 31337, creationBlock: 0, firstActivityBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [spend, deposit],
    })));
    let n = 0;
    return {
      inventory, port, sessions: new InMemoryRestoreSessionStore(), now: () => 1_800_000_000, minConfirmations: 3, railgunProxies: { 31337: PROXY },
      random: (b) => b.fill(++n),
    };
  }
  it('scans, finds the deposit without a hash and confirms both payments', async () => {
    const { port, runtime } = await rig();
    const r = await restoreRailgunWallet(await args(port));
    expect(r.phase).toBe('restored');
    expect(r.canSpend).toBe(false);
    expect(r.chains).toMatchObject([{ chainId: 31337, startBlock: 0, checkpointBlock: 1000, scannedToBlock: 1000 }]);
    expect(r.reconciliations.map((x) => [x.evidence, x.outcome, x.block])).toEqual([
      ['receipt-success', 'confirmed', CAPTURE.transfer.receipt.blockNumber], ['shield-event', 'confirmed', CAPTURE.shield.receipt.blockNumber],
    ]);
    expect(runtime.worker.ops()).toContain('restore.scan');
  });
  it('refuses the words of another wallet', async () => {
    const { port, runtime } = await rig();
    expect(await errReason(async () => restoreRailgunWallet(await args(port, PAYEE_0ZK)))).toBe('RECOVERY_SAFEGUARD_UNMET/WRONG_CREDENTIALS');
    expect(runtime.worker.ops()).not.toContain('restore.scan');
  });
  it('a runtime that stops in the scan leaves an interrupted scan', async () => {
    const { port, client } = await rig({ on: { 'restore.scan': (_a, c) => { setTimeout(() => void client.stop(), 20); c.event('checkpoint', 5); return NEVER; } } });
    expect(await errReason(async () => restoreRailgunWallet(await args(port)))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INTERRUPTED');
  });
  /** Session store that does one operation at a time and takes some milliseconds for each, like IndexedDB. */
  class SlowStore implements RestoreSessionPort {
    public writes = 0;
    private readonly inner = new InMemoryRestoreSessionStore();
    private last: Promise<unknown> = Promise.resolve();
    private run<T>(f: () => Promise<T>): Promise<T> {
      const p = this.last.then(() => new Promise((r) => setTimeout(r, 3))).then(f);
      this.last = p.catch(() => undefined);
      return p;
    }
    public get(k: string): ReturnType<RestoreSessionPort['get']> {
      return this.run(() => this.inner.get(k));
    }
    public putIfAbsent(r: RestoreSessionRecord): Promise<boolean> {
      return this.run(() => { this.writes++; return this.inner.putIfAbsent(r); });
    }
    public compareAndSet(k: string, v: number, n: RestoreSessionRecord): Promise<boolean> {
      return this.run(() => { this.writes++; return this.inner.compareAndSet(k, v, n); });
    }
  }
  const cut: readonly [string, number, (c: HandlerContext, client: RuntimeClient) => unknown][] = [
    ['the worker refuses after one checkpoint', 1, () => { throw new Refusal('rpc'); }],
    ['the worker refuses after five checkpoints', 5, () => { throw new Refusal('sync-incomplete'); }],
    ['the user stops the runtime', 5, (_c, client) => { setTimeout(() => void client.stop(), 10); return NEVER; }],
    ['the worker ends itself', 5, (c) => { c.worker.reply(0, { t: 'fatal', code: 'store-write' }); return NEVER; }],
  ];
  it.each(cut)('WP1-R1: a restore can be repeated at once after a scan that was cut short: %s', async (_name, checkpoints, end) => {
    let first = true;
    const { port, client }: Rig = await rig({ on: { 'restore.scan': (_a, c) => {
      if (!first) { c.event('checkpoint', 1000); return { scannedToBlock: 1000 }; }
      first = false;
      for (let i = 1; i <= checkpoints; i++) c.event('checkpoint', i * 10);
      return end(c, client);
    } } });
    const sessions = new SlowStore();
    const a = { ...await args(port), sessions };
    expect(await errReason(() => restoreRailgunWallet(a))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INTERRUPTED');
    const { writes } = sessions;
    await new Promise((r) => setTimeout(r, 60));
    expect(sessions.writes).toBe(writes);
    if (client.state() !== 'ready') await client.start();
    expect((await restoreRailgunWallet(a)).phase).toBe('restored');
  });
  it('WP1-R8: a checksummed proxy works in the restore port too', async () => {
    const { chain, client } = await rig();
    const port = createRuntimeRestorePort({ client, reader: chain, proxy: CAPTURE.deployment.proxy as `0x${string}`, mnemonic: seed });
    expect(await port.nullifierStatus(31337, 0, NULLIFIER)).toMatchObject({ spent: true, txHash: TRANSFER });
    expect(await port.findShieldTransaction?.(31337, NPK, 0)).toBe(SHIELD);
  });
  it('a chain that cannot be read stops the restore', async () => {
    const { port, chain } = await rig();
    chain.down.add('getLogs');
    expect(await errReason(async () => restoreRailgunWallet(await args(port)))).toBe(FAILED);
  });
});
