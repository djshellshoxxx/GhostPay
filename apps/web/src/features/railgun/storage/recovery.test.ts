// A rolled-back vault and an imported backup against the merged recovery module, its spend gate and the RAILGUN provider (T7, T18).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettlementError, SettlementGuard, createIntent } from '@ghostpay/settlement-provider';
import {
  type InventoryInput, type JournalView, type RestoreArgs, type RestoreReport, assertRailgunSpendSafeguards, buildInventory, decodeInventory, encodeInventory, railgunWalletFingerprint, readRestorePhase, restoreRailgunWallet,
} from '../../../../../../packages/settlement-railgun/src/index';
import { FakeRestorePort, PROXIES } from '../../../../../../packages/settlement-railgun/src/recovery/recovery.testutil';
import { DEPOSITOR, type FakeChain, type Harness, NOW, PAYER_0ZK, TOKEN, authorizeReviewed, harness, verifiedInventory } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';
import { type AppVault, RailgunVaultError, createVault, exportRailgunBackup, importRailgunBackup, openVault } from './index';
import { FakeIndexedDb, installLocalStorage } from './storage.testutil';

const PASS = 'correct horse battery';
const FILE_PASS = 'another long passphrase';
const APP_DB = 'ghostpay-railgun';
let idb: FakeIndexedDb;
beforeEach(() => {
  idb = new FakeIndexedDb().install();
  installLocalStorage();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW * 1000 });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

/** A payment to the same recipient with the same amount: another intent each time, the same content. */
const payment = (): ReturnType<typeof createIntent> => createIntent({
  providerId: 'railgun-v2', operation: 'deposit', submission: 'self-submission', chainId: 31337, asset: TOKEN, amount: 1_000_000n, recipient: PAYER_0ZK, createdAt: NOW, expiresAt: NOW + 600,
});
const code = async (f: () => Promise<unknown>): Promise<string> => {
  try { await f(); } catch (e) {
    if (e instanceof RailgunVaultError) return e.code;
    if (e instanceof SettlementError) { const { reason, detail } = e as { reason?: string; detail?: string }; return [e.code, reason, detail].filter(Boolean).join('/'); }
    throw e;
  }
  return 'NO_ERROR';
};
const on = async (v: AppVault, chain?: FakeChain): Promise<Harness> =>
  harness({ over: { journal: v.journal, seal: v.seal, open: v.open, contentKeySecret: await v.contentKeySecret() }, ...(chain === undefined ? {} : { chain }) });
const pay = (h: Harness, repeatPayment?: true): Promise<string> => code(() => authorizeReviewed(h, payment(), { from: DEPOSITOR, ...(repeatPayment === undefined ? {} : { repeatPayment }) }));
/** Stores an inventory of this wallet. By default: complete, nothing sent yet. */
const putInventory = async (v: AppVault, chain: FakeChain, over: Partial<InventoryInput> = {}): Promise<void> => {
  const { chains, walletFingerprint, derivationIndex, usesMnemonicPassword } = (await verifiedInventory(PAYER_0ZK, 31337, Number(chain.block))).inventory;
  await v.docs.put('inventory', await encodeInventory(buildInventory({
    walletFingerprint, derivationIndex, usesMnemonicPassword, sequence: 1, chains, journalCoverage: 'complete', journalRecordCount: 0, intents: [], ...over,
  })));
};
const stored = async (v: AppVault): ReturnType<typeof decodeInventory> => decodeInventory((await v.docs.get('inventory')) ?? new Uint8Array());
const view = async (v: AppVault): Promise<readonly JournalView[]> => (await v.journal.list()).map((r) => ({ intentDigest: r.intentDigest, state: r.state, everSubmitted: r.everSubmitted }));

/** The app side of a restore. The engine and the chain keep their state between the calls. */
function restorer(v: AppVault, chain: FakeChain): { readonly port: FakeRestorePort; readonly run: (over?: Partial<RestoreArgs>) => Promise<RestoreReport> } {
  const port = new FakeRestorePort([31337], Number(chain.block));
  port.address = PAYER_0ZK;
  return {
    port,
    run: async (over = {}) => {
      port.now = Math.floor(Date.now() / 1000);
      return restoreRailgunWallet({
        inventory: await stored(v), port, sessions: v.sessions, now: () => Math.floor(Date.now() / 1000), minConfirmations: 1, railgunProxies: PROXIES, deploymentBlocks: { 31337: 0 }, ...over,
      });
    },
  };
}
type Restorer = ReturnType<typeof restorer>;
/** What the user does to accept that payments may be missing: a restore, some blocks, then the explicit answer. */
async function acceptLoss({ port, run }: Restorer): Promise<RestoreReport> {
  await run();
  port.chains.get(31337)!.head += 5;
  vi.setSystemTime(Date.now() + 60_000);
  return run({ journalLossAcknowledged: true });
}
/** The spend gate as the provider calls it, with everything the vault holds now. */
async function spendGate(v: AppVault, { port }: Restorer, report: RestoreReport): Promise<string> {
  const [journal, inventory] = [await view(v), await stored(v)];
  const fp = await railgunWalletFingerprint(PAYER_0ZK);
  return code(async () => assertRailgunSpendSafeguards({
    inventory, chainId: 31337, backupConfirmation: report.backupConfirmation, openJournal: journal, journalRecordCount: journal.length, local: await port.readLocalState(31337), headBlock: await port.headBlock(31337),
    now: Math.floor(Date.now() / 1000), restorePhase: await readRestorePhase(v.sessions, fp), deploymentBlocks: { 31337: 0 },
  }));
}

/** A vault whose newest payment is lost: `rollback` puts an older database back, `backup` imports a file from before it. */
async function lossy(kind: 'rollback' | 'backup', inventory: Partial<InventoryInput> = {}): Promise<{ readonly v: AppVault; readonly chain: FakeChain }> {
  let v = await createVault(PASS);
  const h = await on(v);
  await putInventory(v, h.chain, inventory);
  const old = idb.snapshot(APP_DB);
  const file = await exportRailgunBackup(v, FILE_PASS, { address: PAYER_0ZK, sequence: 1 });
  expect(await pay(h)).toBe('NO_ERROR'); // handed to the wallet, still pending
  expect(await pay(h)).toBe('RECONCILIATION_REQUIRED');
  v.lock();
  if (kind === 'rollback') {
    idb.restore(APP_DB, old);
    v = await openVault(PASS);
  } else {
    idb = new FakeIndexedDb().install();
    installLocalStorage();
    v = await createVault(PASS);
    await importRailgunBackup(v, FILE_PASS, file, PAYER_0ZK);
  }
  expect(v.freshness).toBe('rolled-back');
  return { v, chain: h.chain };
}

describe('a vault that may miss payments', () => {
  for (const kind of ['rollback', 'backup'] as const) {
    it(`WP3-V1 T18: after a ${kind} a restore that takes the old journal as complete does not make the vault current`, async () => {
      const { v, chain } = await lossy(kind);
      const report = await restorer(v, chain).run({ journal: await view(v) });
      expect([report.phase, report.journalCoverage, report.unresolved]).toEqual(['restored', 'complete', []]); // it cannot know better
      expect(await code(() => v.acceptFreshness(report, encodeInventory))).toBe('restore-required');
      expect([v.freshness, v.failed()]).toEqual(['rolled-back', null]);
      expect(await pay(await on(v, chain))).toBe('JOURNAL_UNAVAILABLE');
    });

    it(`WP3-V1 T18: after a ${kind} only an accepted loss makes the vault current, and then the spend gate still knows of the loss`, async () => {
      const { v, chain } = await lossy(kind);
      const r = restorer(v, chain);
      const found = await r.run();
      expect([found.phase, found.journalCoverage, found.journalLossAccepted]).toEqual(['restored', 'lost', false]);
      expect(await code(() => v.acceptFreshness(found, encodeInventory))).toBe('restore-required');
      const accepted = await acceptLoss(r);
      await v.acceptFreshness(accepted, encodeInventory);
      expect(v.freshness).toBe('ok');
      expect(await stored(v)).toEqual(accepted.nextInventory);
      expect(await spendGate(v, r, accepted)).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE/journal-lost'); // OD-18 is off by default
      v.lock();
      const again = await openVault(PASS);
      expect([again.freshness, (await stored(again)).journalCoverage]).toEqual(['ok', 'lost']);
      expect(await pay(await on(again, chain))).toBe('NO_ERROR'); // the user accepted that
    });
  }

  it('WP3-V1: a crash while the loss is accepted never leaves a current vault with an inventory that looks complete', async () => {
    for (const failing of [1, 2]) {
      idb = new FakeIndexedDb().install();
      installLocalStorage();
      const { v, chain } = await lossy('rollback');
      const report = await acceptLoss(restorer(v, chain));
      let commits = 0;
      idb.onCommit = () => { if (++commits === failing) throw new DOMException('gone', 'AbortError'); };
      expect(await code(() => v.acceptFreshness(report, encodeInventory))).toBe(failing === 1 ? 'write-failed' : 'NO_ERROR');
      v.lock();
      const again = await openVault(PASS);
      expect([again.freshness, (await stored(again)).journalCoverage]).toEqual(failing === 1 ? ['rolled-back', 'complete'] : ['ok', 'lost']);
    }
  });

  it('WP3-V1: a loss accepted earlier does not count for this one', async () => {
    // The old copy already carries an acceptance, so a restore with its journal reports an accepted loss, without a new answer.
    const { v, chain } = await lossy('rollback', { journalCoverage: 'lost', journalLossAcceptance: { acceptedAt: NOW - 1000, intents: [] } });
    const r = restorer(v, chain);
    const report = await r.run({ journal: await view(v) });
    expect([report.phase, report.journalCoverage, report.journalLossAccepted, report.nextInventory?.journalRecordCount]).toEqual(['restored', 'lost', true, 0]);
    expect(await code(() => v.acceptFreshness(report, encodeInventory))).toBe('restore-required');
    await v.acceptFreshness(await acceptLoss(r), encodeInventory);
    expect(v.freshness).toBe('ok');
  });

  it('WP3-V1: a restore that got the old journal is not taken: that journal can say "never sent" for a payment that was sent', async () => {
    let v = await createVault(PASS);
    const { chain } = await on(v);
    const D = `sha256:${'7'.repeat(64)}`;
    const guard = new SettlementGuard(v.journal);
    await guard.acquire(D, await v.seal(new Uint8Array([1]), { intentDigest: D, version: 1, state: 'authorized' }));
    const known = { journalRecordCount: 1, intents: [{ intentDigest: D, chainId: 31337, state: 'authorized', everSubmitted: false, txHash: null, nullifiers: [], includedBlock: null }] } as const;
    await putInventory(v, chain, known);
    const old = idb.snapshot(APP_DB); // from before the second journal write
    await guard.advance(D, 1, 'submitted', await v.seal(new Uint8Array([2]), { intentDigest: D, version: 2, state: 'submitted' }));
    v.lock();
    idb.restore(APP_DB, old);
    v = await openVault(PASS);
    const r = restorer(v, chain);
    const wrong = await r.run({ journal: await view(v) });
    expect(wrong.reconciliations[0]?.outcome).toBe('not-sent'); // it was sent
    expect(await code(() => v.acceptFreshness(wrong, encodeInventory))).toBe('restore-required');
    const right = await r.run();
    expect([right.phase, right.reconciliations[0]?.outcome]).toEqual(['reconciling', 'unresolved']);
    // The same with an inventory that is marked as lost, and with the user's answer.
    await putInventory(v, chain, { ...known, sequence: 2, journalCoverage: 'lost' });
    const journal = await view(v);
    await r.run({ journal });
    r.port.chains.get(31337)!.head += 5;
    const mixed = await r.run({ journal, journalLossAcknowledged: true });
    expect([mixed.phase, mixed.journalLossAccepted, mixed.reconciliations[0]?.outcome]).toEqual(['restored', true, 'not-sent']);
    expect(await code(() => v.acceptFreshness(mixed, encodeInventory))).toBe('restore-required');
  });

  it('WP3-V2 WP3-V3: a confirmed payment from the backup is known as a repeat, and nothing is authorized before the loss is accepted', async () => {
    let v = await createVault(PASS);
    let h = await on(v);
    const sent = await authorizeReviewed(h, payment(), { from: DEPOSITOR });
    const guard = new SettlementGuard(v.journal);
    const record = await v.journal.get(sent.intentDigest);
    if (record === undefined) throw new Error('not journaled');
    await guard.advanceTo(sent.intentDigest, record.version, 'confirmed', record.payload, { reconciled: true });
    expect(await pay(h)).toBe('DUPLICATE_AUTHORIZATION/REPEAT_PAYMENT');
    await putInventory(v, h.chain, { journalRecordCount: 1 });
    const secret = await v.contentKeySecret();
    let file = await exportRailgunBackup(v, FILE_PASS, { address: PAYER_0ZK, sequence: 1 });
    v.lock();
    // Twice: a vault that was itself made from a backup has to pass the tag key on.
    for (const pass of [FILE_PASS, 'a third passphrase']) {
      idb = new FakeIndexedDb().install();
      installLocalStorage();
      v = await createVault(PASS);
      await importRailgunBackup(v, pass, file, PAYER_0ZK);
      expect(await v.contentKeySecret()).toEqual(secret);
      h = await on(v, h.chain);
      expect(await pay(h)).toBe('DUPLICATE_AUTHORIZATION/REPEAT_PAYMENT');
      expect(await pay(h, true)).toBe('JOURNAL_UNAVAILABLE');
      expect(await v.journal.list()).toHaveLength(1);
      file = await exportRailgunBackup(v, 'a third passphrase', { address: PAYER_0ZK, sequence: 1 });
      if (pass === FILE_PASS) v.lock();
    }
    await v.acceptFreshness(await acceptLoss(restorer(v, h.chain)), encodeInventory);
    v.lock();
    v = await openVault(PASS);
    h = await on(v, h.chain);
    expect(await pay(h)).toBe('DUPLICATE_AUTHORIZATION/REPEAT_PAYMENT');
    expect(await pay(h, true)).toBe('NO_ERROR');
  });
});
