import { createClient, type Hex, type ScanCursor } from '@ghostpay/chain-adapters';
import { unsafeRevealSecret } from '@ghostpay/core-crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { expect, it, vi } from 'vitest';
import type { MadeLog } from '../test/announcements';
import { SyntheticChain } from '../test/disclosureChain';
import { CHAIN, KEY_ID, MANIFEST, newSeller, sellerLog } from '../test/disclosureHarness';
import { InlineWorker } from '../test/inlineWorker';
import { blockHash } from '../test/mockChain';
import { handlerTransport } from '../test/rpcDisclosure';
import { runScan, type ScanParams } from './scanClient';
import { scanOutcome } from './scanOutcome';

const block = 120;
const cursor: ScanCursor = { nextBlock: BigInt(block), last: { number: 119n, hash: blockHash(119) as Hex } };

function fixture() {
  const seller = newSeller();
  const payment = (height: number, index = 0) => sellerLog(seller, { block: height, index });
  const provider = (head: number, payments: MadeLog[]) => {
    const chain = new SyntheticChain({ chainId: CHAIN.chainId, head, logs: payments.map((p) => p.log) });
    const calls = vi.fn(chain.handler);
    const connect = (role: string) => createClient(CHAIN, `https://${role}.invalid/`, {
      transport: handlerTransport(calls, () => new Error('offline')), retries: 0,
    });
    return { chain, calls, connect };
  };
  const scan = (params: Pick<ScanParams, 'client'> & Partial<ScanParams>) => runScan({
    chain: CHAIN, manifest: MANIFEST, cursor, spendingPublicKeyHex: bytesToHex(seller.keys.spendingPublicKey),
    keyId: KEY_ID, viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
    createWorker: () => new InlineWorker(), signal: new AbortController().signal, ...params,
  });
  return { payment, provider, scan };
}

it('retains an omitted payment exactly at the saved cursor and recovers it on a healthy resume without repeating the range', async () => {
  const { payment, provider, scan } = fixture();
  const old = payment(block);
  const tip = block + CHAIN.finalityDepth - 1;
  const initial = provider(tip, [old]);
  const firstSave = vi.fn<NonNullable<ScanParams['onCheckpoint']>>(() => Promise.resolve());
  const first = await scan({ client: await initial.connect('primary'), cursor: { nextBlock: 100n }, onCheckpoint: firstSave });
  expect(first.matches).toMatchObject([{ receipt: 'verified' }]);
  expect(firstSave.mock.lastCall?.[0]).toEqual(cursor);
  const replayExpected = first.matches.map(({ announcement: a }) => ({ blockNumber: a.blockNumber, id: a.id }));
  const replayBlocks = replayExpected.map((e) => e.blockNumber);

  // Both RPCs omit the same old log. A later payment should still be discoverable.
  const later = payment(tip + 20);
  const head = tip + 20 + CHAIN.finalityDepth;
  const incomplete = provider(head, [later]);
  const save = vi.fn<NonNullable<ScanParams['onCheckpoint']>>(() => Promise.resolve());
  const missing = await scan({
    client: await incomplete.connect('primary'), secondaryClient: await incomplete.connect('secondary'),
    replayBlocks, replayExpected, onCheckpoint: save, matchCover: true,
  });
  expect(missing.matches).toMatchObject([{ stealthAddress: later.stealthAddress, receipt: 'verified' }]);
  expect(missing.unreplayedBlocks).toEqual([BigInt(block)]);
  expect(scanOutcome(missing, { cancelled: false, persistenceIssue: false }).status).toBe('incomplete');
  expect(save.mock.lastCall?.[3]).toEqual([BigInt(block)]);
  const advanced = save.mock.lastCall![0];
  expect(advanced.nextBlock).toBeGreaterThan(cursor.nextBlock);
  // No lookup targeted at a missing saved payment during the incremental pass.
  expect(incomplete.calls.mock.calls.some(([method, args]) =>
    (method === 'eth_getBlockByNumber' && Number(args[0]) === block) ||
    (method === 'eth_getTransactionReceipt' && args[0] === old.log.transactionHash))).toBe(false);

  const healthy = provider(head + 1, [old, later]);
  const retained = [...replayExpected, ...missing.matches.map(({ announcement: a }) => ({ blockNumber: a.blockNumber, id: a.id }))];
  const recovered = await scan({
    client: await healthy.connect('primary'), secondaryClient: await healthy.connect('secondary'),
    cursor: advanced, replayBlocks: retained.map((e) => e.blockNumber), replayExpected: retained,
  });
  expect(recovered.matches).toHaveLength(2);
  expect(recovered.matches).toContainEqual(expect.objectContaining({ stealthAddress: old.stealthAddress, receipt: 'verified' }));
  expect(recovered.unreplayedBlocks).toBeUndefined();
});

it.each([false, true])('carries an unreached saved block through the first checkpoint (cancel there: %s)', async (cancel) => {
  const { payment, provider, scan } = fixture();
  const later = payment(190);
  const rpc = provider(220 + CHAIN.finalityDepth, [later]);
  const controller = new AbortController();
  const retained: bigint[][] = [];
  const result = await scan({
    chain: { ...CHAIN, getLogsMaxRange: 1 }, maxPages: 2, signal: controller.signal, client: await rpc.connect('primary'),
    replayBlocks: [190n], replayExpected: [{ blockNumber: 190n, id: `${blockHash(190)}:100` }],
    onCheckpoint: (_cursor, _matches, _coverage, blocks) => {
      retained.push([...blocks]);
      if (cancel) controller.abort();
      return Promise.resolve();
    },
  });
  expect(retained).toEqual(cancel ? [[190n]] : [[190n], []]);
  expect(result.matches).toHaveLength(cancel ? 0 : 1);
  expect(result.unreplayedBlocks).toEqual(cancel ? [190n] : undefined);
});

it('retains an omitted observation when another payment from the same canonical block is present', async () => {
  const { payment, provider, scan } = fixture();
  const fresh = payment(block, 2);
  const rpc = provider(block + CHAIN.finalityDepth, [fresh]);
  const result = await scan({
    client: await rpc.connect('primary'), replayBlocks: [120n],
    replayExpected: [100, 102].map((index) => ({ blockNumber: 120n, id: `${blockHash(block)}:${index}` })),
  });
  expect(result.matches).toMatchObject([{ stealthAddress: fresh.stealthAddress, receipt: 'verified' }]);
  expect(result.unreplayedBlocks).toEqual([120n]);
});

it.each([
  { state: 'replaced', check: true, left: undefined },
  { state: 'replaced', check: false, left: [120n] },
  { state: 'unreadable', check: true, left: [120n] },
  { state: 'unchanged', check: true, left: [120n] },
])('a missing payment in a block that is $state, with the record check reading it: $check, leaves $left', async ({ state, check, left }) => {
  const { provider, scan } = fixture();
  const rpc = provider(block + CHAIN.finalityDepth + 20, []);
  if (state === 'replaced') rpc.chain.fork(block);
  if (state === 'unreadable') rpc.chain.intercept = (method, args) => method === 'eth_getBlockByNumber' && Number(args[0]) === block ? null : undefined;
  const save = vi.fn<NonNullable<ScanParams['onCheckpoint']>>(() => Promise.resolve());
  const result = await scan({
    client: await rpc.connect('primary'), secondaryClient: await rpc.connect('secondary'), onCheckpoint: save,
    replayBlocks: [120n], replayExpected: [{ blockNumber: 120n, id: `${blockHash(block)}:100` }],
    onPageMatches: async (_matches, page) => {
      if (check) await page.canonicalHash(120n).catch(() => undefined);
      return true;
    },
  });
  expect(result.unreplayedBlocks).toEqual(left);
  expect(save.mock.lastCall?.[3]).toEqual(left ?? []);
  // The scan itself never asks for the block of the missing payment.
  const reads = rpc.calls.mock.calls.filter(([method, args]) => method === 'eth_getBlockByNumber' && Number(args[0]) === block);
  expect(reads.length > 0).toBe(check);
});

it.each([
  { role: 'primary', failAt: 1 }, { role: 'primary', failAt: 2 }, { role: 'secondary', failAt: 1 }, { role: 'secondary', failAt: 3 },
] as const)('keeps a saved payment unchecked and scans on when the $role gives no answer to network check $failAt of its replay page', async ({ role, failAt }) => {
  const { payment, provider, scan } = fixture();
  const old = payment(100);
  const later = payment(150);
  const rpcs = { primary: provider(150 + CHAIN.finalityDepth, [old, later]), secondary: provider(150 + CHAIN.finalityDepth, [old, later]) };
  const clients = { client: await rpcs.primary.connect('primary'), secondaryClient: await rpcs.secondary.connect('secondary') };
  let asked = 0;
  rpcs[role].chain.intercept = (method) => {
    if (method === 'eth_chainId' && ++asked === failAt) throw new Error('offline');
    return undefined;
  };
  const save = vi.fn<NonNullable<ScanParams['onCheckpoint']>>(() => Promise.resolve());
  const result = await scan({
    ...clients, onCheckpoint: save, replayBlocks: [100n], replayExpected: [{ blockNumber: 100n, id: `${blockHash(100)}:100` }],
  });
  expect(asked).toBeGreaterThan(failAt);
  expect(result.matches).toMatchObject([{ stealthAddress: later.stealthAddress, receipt: 'verified' }]);
  expect(result.unreplayedBlocks).toEqual([100n]);
  expect(save.mock.lastCall?.[3]).toEqual([100n]);
  expect(scanOutcome(result, { cancelled: false, persistenceIssue: false }).status).toBe('incomplete');
});

it('stops on another network reported by one provider even if the other gives no answer on a replay page', async () => {
  const { provider, scan } = fixture();
  const primary = provider(200, []);
  const secondary = provider(200, []);
  const client = await primary.connect('primary');
  const secondaryClient = await secondary.connect('secondary');
  primary.chain.intercept = (method) => { if (method === 'eth_chainId') throw new Error('offline'); return undefined; };
  secondary.chain.intercept = (method) => method === 'eth_chainId' ? '0x1' : undefined;
  const save = vi.fn<NonNullable<ScanParams['onCheckpoint']>>(() => Promise.resolve());
  await expect(scan({ client, secondaryClient, onCheckpoint: save, replayBlocks: [100n] })).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  expect(save).not.toHaveBeenCalled();
});

it.each([119, 120])('does not carry an orphan once a fork at block %i is confirmed', async (fork) => {
  const { provider, scan } = fixture();
  const rpc = provider(block, []);
  rpc.chain.fork(fork);
  // A replaced saved anchor causes rollback to genesis, whose parent is the zero hash.
  rpc.chain.intercept = (method, args) => method === 'eth_getBlockByNumber' && args[0] === '0x0'
    ? { number: '0x0', hash: blockHash(0), parentHash: blockHash(0) } : undefined;
  const save = vi.fn<NonNullable<ScanParams['onCheckpoint']>>(() => Promise.resolve());
  const result = await scan({
    client: await rpc.connect('primary'), secondaryClient: await rpc.connect('secondary'), onCheckpoint: save,
    replayBlocks: [120n], replayExpected: [{ blockNumber: 120n, id: `${blockHash(block)}:100` }],
  });
  expect(result.discrepancies).toEqual([]);
  expect(result.unreplayedBlocks).toBeUndefined();
  expect(save.mock.lastCall?.[3]).toEqual([]);
  expect(result.matches).toEqual([]);
});
