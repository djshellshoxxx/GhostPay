import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIntent } from '@ghostpay/settlement-provider';
import {
  confirmRailgunBackup, createChainReader, createRailgunSettlementProvider, isVerifiedInventory, railgunWalletFingerprint, type VerifiedRailgunInventory,
} from '@ghostpay/settlement-railgun';
import { CAPTURE } from '../../../../../../packages/settlement-railgun/src/fixtures.testutil';
import { DEPOSITOR, FakeChain, NOW, PAYER_0ZK, TOKEN, harness, receiptOf } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';
import { createVault, openVault, type AppVault } from '../storage';
import { FakeIndexedDb, cheapPassphraseKdf, installLocalStorage } from '../storage/storage.testutil';
import { followJournal, firstInventory, loadInventory, saveInventory } from './recovery';
import { rpcOf } from './rpc.testutil';

const PASS = 'correct horse battery';
beforeEach(() => {
  new FakeIndexedDb().install();
  installLocalStorage();
  cheapPassphraseKdf();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW * 1000 });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('first inventory', () => {
  it('is complete for a new wallet and lost for a wallet from the words alone', async () => {
    const made = await firstInventory({ address: PAYER_0ZK, block: 3, record: 'new' });
    expect(made).toMatchObject({ sequence: 1, journalCoverage: 'complete', journalRecordCount: 0, intents: [], walletFingerprint: await railgunWalletFingerprint(PAYER_0ZK) });
    expect(made.chains).toEqual([{ chainId: 31337, creationBlock: 3, firstActivityBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }]);
    expect(isVerifiedInventory(made)).toBe(true);
    expect(await firstInventory({ address: PAYER_0ZK, block: 3, record: 'lost' })).toMatchObject({ sequence: 1, journalCoverage: 'lost', journalRecordCount: null, intents: [] });
  });
});

describe('RT-F09: the inventory follows the journal', () => {
  /** A provider on the vault, over the chain fake. */
  async function setup(): Promise<{ readonly v: AppVault; readonly chain: FakeChain; readonly provider: Awaited<ReturnType<typeof createRailgunSettlementProvider>>; inventory: VerifiedRailgunInventory }> {
    const chain = new FakeChain();
    const v = await createVault(PASS);
    const inventory = await saveInventory(v, await firstInventory({ address: PAYER_0ZK, block: 3, record: 'new' }));
    const confirmation = await confirmRailgunBackup({ walletFingerprint: inventory.walletFingerprint, port: { deriveRailgunAddress: () => Promise.resolve(PAYER_0ZK) }, now: NOW - 60 });
    const { options } = await harness({ chain });
    const provider = await createRailgunSettlementProvider({
      ...options, reader: createChainReader(rpcOf(chain)), journal: v.journal, seal: v.seal, open: v.open, contentKeySecret: await v.contentKeySecret(),
      recoveryState: () => Promise.resolve({ inventory, backupConfirmation: confirmation, local: { walletLoaded: true, scannedToBlock: 1000, scannedAt: NOW, walletFingerprint: inventory.walletFingerprint, scannedFromBlock: 0 }, restorePhase: null }),
    });
    return { v, chain, provider, inventory };
  }
  const deposit = createIntent({
    providerId: 'railgun-v2', operation: 'deposit', submission: 'self-submission', chainId: 31337, asset: TOKEN, amount: 1_000_000n, recipient: PAYER_0ZK, createdAt: NOW, expiresAt: NOW + 600,
  });

  it('stores a new one after authorize, after the receipt and after the end, and none when only a scan went on', async () => {
    const s = await setup();
    const follow = async (over: Partial<Parameters<typeof followJournal>[0]> = {}): Promise<VerifiedRailgunInventory> => {
      const r = await followJournal({ vault: s.v, provider: s.provider, previous: s.inventory, activity: null, scan: null, block: 3, ...over });
      s.inventory = r.inventory;
      return r.inventory;
    };
    expect((await follow({ activity: { firstBlock: 5, lastBlock: 9, scannedFromBlock: 0 }, scan: { block: 1000, at: NOW } })).sequence).toBe(2);
    // The scan went on by a block and found nothing: the exported file stays the newest one.
    expect((await follow({ activity: { firstBlock: 5, lastBlock: 9, scannedFromBlock: 0 }, scan: { block: 1001, at: NOW + 9 } })).sequence).toBe(2);

    const reviewed = await s.provider.prepareDeposit?.(deposit);
    const sent = await s.provider.authorize(deposit, { from: DEPOSITOR, ...(reviewed === undefined ? {} : { reviewed }) });
    const open = await follow();
    expect(open).toMatchObject({ sequence: 3, journalCoverage: 'complete', journalRecordCount: 1 });
    expect(open.intents).toMatchObject([{ intentDigest: sent.intentDigest, state: 'submitted', everSubmitted: true, txHash: null }]);
    expect(open.intents[0]?.npk).toMatch(/^0x[0-9a-f]{64}$/);

    const mined = receiptOf(CAPTURE.shield);
    s.chain.receipts.set(mined.transactionHash, mined);
    s.chain.block = mined.blockNumber;
    await s.provider.reconcile({ intentDigest: sent.intentDigest, txHash: mined.transactionHash });
    s.chain.block = 1000n;
    expect((await s.provider.reconcile({ intentDigest: sent.intentDigest })).state).toBe('confirmed');
    const end = await follow();
    expect(end.sequence).toBeGreaterThan(3);
    expect(end.journalRecordCount).toBe(1);
    expect(end.intents.filter((i) => i.state === 'submitted')).toEqual([]);

    // What a reload finds is the last one.
    s.v.lock();
    const v = await openVault(PASS);
    expect(await loadInventory(v)).toEqual(end);
  });

  it('gives null for a stored inventory that is missing or damaged', async () => {
    const v = await createVault(PASS);
    expect(await loadInventory(v)).toBeNull();
    await v.docs.put('inventory', new TextEncoder().encode('{"not":"one"}'));
    expect(await loadInventory(v)).toBeNull();
  });

  it('MRG-1: does not call an inventory missing when the browser could not check it', async () => {
    const v = await createVault(PASS);
    const saved = await saveInventory(v, await firstInventory({ address: PAYER_0ZK, block: 3, record: 'new' }));
    vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new DOMException('stopped', 'AbortError'));
    await expect(loadInventory(v)).rejects.toMatchObject({ name: 'RailgunVaultError', code: 'unavailable' });
    expect(await loadInventory(v)).toEqual(saved);
  });
});
