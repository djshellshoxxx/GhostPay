// R2 remediation regression tests for work package C2 (src/recovery). Each test is named with the finding id it covers
// (W6 pass 2: FV-01, REG-03 restore side, REG-1, REG-2, REG-3, REG-4, REG-5, REG-INFO-3, RG-REC-03 PARTIAL). SYNTHETIC data only.
import { describe, expect, it } from 'vitest';
import type { SettlementState } from '@ghostpay/settlement-provider';
import type { RailgunRecoveryBindings } from '../provider.js';
import * as R from './index.js';
import type { InventoryInput, InventoryIntent, JournalView, VerifiedRailgunInventory } from './inventory.js';
import type { ReceiptEvidence, RestoreArgs, RestoreReport } from './restore.js';
import type { SpendSafeguardInput } from './safeguards.js';
import {
  ADDRESS_A, ADDRESS_B, FakeRestorePort, PROXIES, TOKEN_ADDR, baseInput, depositIntent, digestN, errReason, fingerprintOf, nodeSha256, spendIntent, spendReceipt, txN,
} from './recovery.testutil.js';

const NOW = 1_800_000_500;
const FP = fingerprintOf(ADDRESS_A);
const CONFIRMED_1 = baseInput().intents[0]!;
let counter = 0;
const random = (b: Uint8Array): Uint8Array => {
  counter += 1;
  b.fill(0);
  b[15] = counter & 0xff;
  b[14] = (counter >> 8) & 0xff;
  return b;
};
const seal = async (i: InventoryInput | R.RailgunRecoveryInventory): Promise<VerifiedRailgunInventory> =>
  R.decodeInventory(await R.encodeInventory({ ...i, backupVersion: R.INVENTORY_VERSION }));
const verified = async (over: Partial<InventoryInput> = {}): Promise<VerifiedRailgunInventory> => seal(baseInput(over));
/** `reason/detail` of a thrown recovery error (R2: `detail` says which condition of a shared reason failed). */
const detailOf = async (f: () => unknown): Promise<string> => {
  try {
    await f();
  } catch (e) {
    return `${String((e as { reason?: string }).reason ?? (e as { code?: string }).code)}/${String((e as { detail?: string | null }).detail)}`;
  }
  return 'NO_ERROR';
};
const envelope = (head: string, body: string): Uint8Array => new TextEncoder().encode(`${head}\n${nodeSha256(`${head}\n${body}`)}\n${body}`);
const live = (n: number, state: SettlementState, everSubmitted: boolean): JournalView => ({ intentDigest: digestN(n), state, everSubmitted });

function setup(inv: Partial<InventoryInput> = {}, port: FakeRestorePort = new FakeRestorePort()) {
  const sessions = new R.InMemoryRestoreSessionStore();
  const args = async (over: Partial<RestoreArgs> & Record<string, unknown> = {}): Promise<RestoreArgs> =>
    ({ inventory: await verified(inv), port, sessions, now: () => NOW, random, minConfirmations: 3, railgunProxies: PROXIES, ...over });
  return { port, sessions, args, chain: [...port.chains.values()][0]! };
}
/** Spend-gate input for the port's chain: fresh confirmation, engine state from the port, live restore phase. */
async function gate(inventory: VerifiedRailgunInventory, s: { port: FakeRestorePort; sessions: R.RestoreSessionPort }, over: Partial<SpendSafeguardInput> = {}): Promise<SpendSafeguardInput> {
  const chainId = [...s.port.chains.keys()][0]!;
  return {
    inventory, chainId, backupConfirmation: await R.confirmRailgunBackup({ walletFingerprint: FP, port: s.port, now: NOW }), openJournal: [], journalRecordCount: 0,
    local: await s.port.readLocalState(chainId), headBlock: s.port.chains.get(chainId)!.head, now: NOW, restorePhase: await R.readRestorePhase(s.sessions, FP), ...over,
  };
}
const recOf = (r: RestoreReport, n: number) => r.reconciliations.find((x) => x.intentDigest === digestN(n));

// ------------------------------------------------------------------------------- FV-01, REG-3, RG-REC-03 (PARTIAL)

describe('FV-01 / REG-3 / RG-REC-03: a backup confirmation has a maximum age by default', () => {
  const forged = (confirmedAt: number): Promise<R.VerifiedBackupConfirmation> => R.decodeBackupConfirmation(
    envelope('ghostpay.railgun-backup-confirmation/v1', JSON.stringify({ walletFingerprint: FP, method: 'seed-reentry-fingerprint-match', confirmedAt })));

  it('FV-01 / REG-3: decoded bytes with confirmedAt 1 no longer pass the gate without a policy', async () => {
    const s = setup();
    s.port.engineAt(31337, 10, 200);
    const ok = await gate(await verified(), s);
    expect(await errReason(() => R.assertRailgunSpendSafeguards(ok))).toBe('NO_ERROR');
    const old = await forged(1);
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: old }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await detailOf(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: old }))).toBe('BACKUP_UNCONFIRMED/backup-too-old');
    expect(await detailOf(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: null }))).toBe('BACKUP_UNCONFIRMED/null');
  });

  it('RG-REC-03: a policy that omits the age gets the default; only an explicit value changes it', async () => {
    const s = setup();
    s.port.engineAt(31337, 10, 200);
    const max = (R.DEFAULT_SPEND_SAFEGUARD_POLICY as { maxBackupAgeSeconds?: number }).maxBackupAgeSeconds!;
    expect(max).toBe(90 * 86_400);
    const ok = await gate(await verified(), s);
    const at = async (confirmedAt: number, policy?: R.SpendSafeguardPolicy): Promise<string> => {
      const backupConfirmation = await R.confirmRailgunBackup({ walletFingerprint: FP, port: s.port, now: confirmedAt });
      return errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation, ...(policy === undefined ? {} : { policy }) }));
    };
    const silent: R.SpendSafeguardPolicy = { maxScanLagBlocks: 32, maxScanAgeSeconds: 600 };
    expect(await at(NOW - max)).toBe('NO_ERROR');
    expect(await at(NOW - max - 1)).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await at(NOW - max - 1, silent)).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await at(NOW - max - 1, { ...silent, maxBackupAgeSeconds: max + 1 })).toBe('NO_ERROR');
  });
});

// ----------------------------------------------------------------------------------------------------------- REG-1

describe('REG-1: a spend whose own transaction cannot be bound for lack of inputs is unresolved, not a contradiction', () => {
  const landed = (intent: InventoryIntent, receipt: ReceiptEvidence, spender = txN(5)) => {
    const s = setup({ intents: [CONFIRMED_1, intent] });
    s.chain.spent.set(txN(55), 150);
    s.chain.spentBy.set(txN(55), spender);
    s.chain.receipts.set(spender, receipt);
    return s;
  };
  const OWN = spendReceipt('success', 150, 5, [txN(55)]);
  const UNBINDABLE = { evidence: 'nullifiers-spent', outcome: 'unresolved', block: 150, recommendedState: null, detail: 'spender-unbindable' };

  it('REG-1: an inventory without txKeccak whose recorded transaction spent the notes is unresolved, and a re-export confirms it', async () => {
    const s = landed(spendIntent(5, { txKeccak: [] }), OWN);
    const r = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r, 5)).toMatchObject(UNBINDABLE);
    expect(r.phase).toBe('reconciling');
    expect(r.nextInventory).toBeNull();
    // the re-exported inventory (higher sequence, txKeccak from the sealed payload) finishes
    const again = await R.restoreRailgunWallet(await s.args({ inventory: await verified({ sequence: 4, intents: [CONFIRMED_1, spendIntent(5)] }) }));
    expect(recOf(again, 5)).toMatchObject({ evidence: 'receipt-success', outcome: 'confirmed' });
    expect(recOf(again, 5)).not.toHaveProperty('detail');
    expect(again.phase).toBe('restored');
  });

  it('REG-1: the same without a recorded hash, without a configured proxy, or with an adapter that omits receipt fields', async () => {
    expect(recOf(await R.restoreRailgunWallet(await landed(spendIntent(5, { txKeccak: [], txHash: null }), OWN).args()), 5)).toMatchObject(UNBINDABLE);
    expect(recOf(await R.restoreRailgunWallet(await landed(spendIntent(5), OWN).args({ railgunProxies: {} })), 5)).toMatchObject(UNBINDABLE);
    for (const over of [{ to: undefined }, { input: undefined }, { logs: undefined }]) {
      const s = landed(spendIntent(5), { ...OWN, ...over } as ReceiptEvidence);
      expect(recOf(await R.restoreRailgunWallet(await s.args()), 5), JSON.stringify(over)).toMatchObject(UNBINDABLE);
    }
  });

  it('REG-1: real contradictions stay conflicts', async () => {
    const cases: [string, InventoryIntent, ReceiptEvidence, string][] = [
      ['spender differs from the recorded hash', spendIntent(5, { txKeccak: [] }), OWN, txN(600)],
      ['spender carries other calldata', spendIntent(5), spendReceipt('success', 150, 600, [txN(55)]), txN(5)],
      ['spender is not the proxy, no digests recorded', spendIntent(5, { txKeccak: [] }), { ...OWN, to: TOKEN_ADDR } as ReceiptEvidence, txN(5)],
      ['spender created a contract', spendIntent(5), { ...OWN, to: null } as ReceiptEvidence, txN(5)],
      ['spender carries other calldata and the adapter omits the logs', spendIntent(5), { ...spendReceipt('success', 150, 600, []), logs: undefined } as unknown as ReceiptEvidence, txN(5)],
      ['spender reverted, no digests recorded', spendIntent(5, { txKeccak: [] }), spendReceipt('reverted', 150, 5, []), txN(5)],
    ];
    for (const [name, intent, receipt, spender] of cases) {
      const rec = recOf(await R.restoreRailgunWallet(await landed(intent, receipt, spender).args()), 5);
      expect(rec, name).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'conflict', recommendedState: null });
      expect(rec, name).not.toHaveProperty('detail');
    }
  });

  it('REG-1: an abandoned intent whose notes its unbindable transaction spent is not final', async () => {
    const s = landed(spendIntent(5, { state: 'abandoned', txKeccak: [] }), OWN);
    const r = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r, 5)).toMatchObject(UNBINDABLE);
    expect(r.phase).toBe('reconciling');
  });
});

// ------------------------------------------------------------------------------------------------------ REG-INFO-3

describe('REG-INFO-3: a restore session written before R2 is re-run, never replayed', () => {
  const KEY = R.restoreSessionKey(FP);
  const oldBody = (over: Record<string, unknown> = {}): string => JSON.stringify({
    walletFingerprint: FP, inventorySequence: 3, attemptId: '0'.repeat(31) + '1', leaseExpiresAt: 0, phase: 'restored',
    chains: [{ chainId: 31337, startBlock: 10, source: 'creation-block', checkpointBlock: 200, scannedToBlock: 200, scannedAt: NOW - 10 }],
    // what a pre-R1 restore recorded from a receipt it never bound to the intent
    reconciliations: [{ intentDigest: digestN(5), chainId: 31337, evidence: 'receipt-success', outcome: 'confirmed', block: 150, recommendedState: 'confirmed' }], ...over,
  });
  const store = async (s: { sessions: R.RestoreSessionPort }, body: string, version = 1): Promise<void> => {
    expect(await s.sessions.putIfAbsent({ key: KEY, version: 1, payload: envelope(`${R.SESSION_FORMAT_TAG}/v${String(version)}`, body) })).toBe(true);
  };

  it('REG-INFO-3: the stale confirmation is not replayed; the restore scans and reconciles again', async () => {
    const s = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    s.port.engineAt(31337, 10, 200); // the engine still holds everything: the old code replayed the session
    s.chain.receipts.set(txN(5), spendReceipt('success', 150, 777, [txN(55)])); // someone else's transaction
    await store(s, oldBody());
    const r = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r, 5)).toMatchObject({ evidence: 'receipt-unbound', outcome: 'unresolved' });
    expect(r.phase).toBe('reconciling');
    expect(r.nextInventory).toBeNull();
    expect(s.port.scanCalls).toHaveLength(1);
  });

  it('REG-INFO-3: until then the old phase does not let the spend gate pass, and one new restore clears it', async () => {
    const s = setup();
    s.port.engineAt(31337, 10, 200);
    await store(s, oldBody({ reconciliations: [] }));
    expect(await R.readRestorePhase(s.sessions, FP)).toBe('restore-required');
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(await verified(), s)))).toBe('RECOVERY_SAFEGUARD_UNMET/RESTORE_REQUIRED');
    expect((await R.restoreRailgunWallet(await s.args())).phase).toBe('restored');
    expect(await R.readRestorePhase(s.sessions, FP)).toBe('restored');
    expect(new TextDecoder().decode((await s.sessions.get(KEY))!.payload).split('\n')[0]).toBe(`${R.SESSION_FORMAT_TAG}/v2`);
  });

  it('REG-INFO-3: an old session with another scan plan under the same sequence is re-run, not a manual reset', async () => {
    const s = setup();
    await store(s, oldBody({ chains: [{ chainId: 31337, startBlock: 0, source: 'deployment-block', checkpointBlock: 200, scannedToBlock: 200, scannedAt: NOW - 10 }] }));
    expect((await R.restoreRailgunWallet(await s.args())).phase).toBe('restored');
  });

  it('REG-INFO-3: an old session still refuses an older inventory and a second live attempt; a damaged or newer format fails closed', async () => {
    const run = async (body: string, version = 1): Promise<string> => {
      const s = setup();
      await store(s, body, version);
      return errReason(async () => R.restoreRailgunWallet(await s.args()));
    };
    expect(await run(oldBody({ inventorySequence: 4 }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_ROLLBACK');
    expect(await run(oldBody({ leaseExpiresAt: NOW + 5 }))).toBe('JOURNAL_CONFLICT/RESTORE_IN_PROGRESS');
    for (const version of [1, 2]) {
      expect(await run(oldBody({ phase: 'done' }), version)).toBe('INVALID_INPUT/SESSION_CORRUPT');
      expect(await run(oldBody({ walletFingerprint: fingerprintOf(ADDRESS_B) }), version)).toBe('INVALID_INPUT/SESSION_CORRUPT');
    }
    expect(await run(oldBody(), 3)).toBe('INVALID_INPUT/SESSION_CORRUPT');
  });
});

// ----------------------------------------------------------------------------------------------------------- REG-5

describe('REG-5: a scan that starts too late names its own cause and has a way out', () => {
  const receiveOnly = { chains: [{ chainId: 31337, creationBlock: 60, firstActivityBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [] };

  it('REG-5: a receive-only wallet scanned from its creation block is refused with scan-starts-too-late; a restore clears it', async () => {
    const s = setup(receiveOnly);
    const inventory = await verified(receiveOnly);
    s.port.engineAt(31337, 60, 200);
    expect(await detailOf(async () => R.assertRailgunSpendSafeguards(await gate(inventory, s)))).toBe('SCAN_INCOMPLETE/scan-starts-too-late');
    // repeating the scan the engine already did changes nothing
    s.port.engineAt(31337, 60, 200);
    expect(await detailOf(async () => R.assertRailgunSpendSafeguards(await gate(inventory, s)))).toBe('SCAN_INCOMPLETE/scan-starts-too-late');
    // the restore asks the adapter for the wider scan, from the deployment block, and the gate then passes
    expect((await R.restoreRailgunWallet(await s.args({ journal: [] }))).phase).toBe('restored');
    expect(s.port.scanCalls).toEqual([{ chainId: 31337, fromBlock: 0 }]);
    expect(await detailOf(async () => R.assertRailgunSpendSafeguards(await gate(inventory, s)))).toBe('NO_ERROR');
  });

  it('REG-5: the other scan failures, which a repeated scan does clear, carry no detail', async () => {
    const s = setup();
    s.port.engineAt(31337, 10, 200);
    const ok = await gate(await verified(), s);
    const local = (over: object) => ({ ...ok, local: { ...ok.local, ...over } });
    expect(await detailOf(() => R.assertRailgunSpendSafeguards(local({ scannedToBlock: null })))).toBe('SCAN_INCOMPLETE/null');
    expect(await detailOf(() => R.assertRailgunSpendSafeguards(local({ scannedToBlock: 99 })))).toBe('SCAN_INCOMPLETE/null');
    expect(await detailOf(() => R.assertRailgunSpendSafeguards(local({ scannedFromBlock: null })))).toBe('SCAN_INCOMPLETE/scan-starts-too-late');
  });
});

describe('REG-2: INVENTORY_INCOMPLETE says which condition failed', () => {
  it('REG-2: a lost journal, a short journal and a stale inventory have distinct details', async () => {
    const s = setup();
    s.port.engineAt(31337, 10, 200);
    const why = async (inv: Partial<InventoryInput>, over: Partial<SpendSafeguardInput> = {}): Promise<string> => {
      const i = await verified(inv);
      return detailOf(async () => R.assertRailgunSpendSafeguards(await gate(i, s, over)));
    };
    expect(await why({ journalCoverage: 'lost' })).toBe('INVENTORY_INCOMPLETE/journal-lost');
    expect(await why({ journalRecordCount: 3 }, { journalRecordCount: 2 })).toBe('INVENTORY_INCOMPLETE/journal-behind');
    expect(await why({ intents: [CONFIRMED_1, spendIntent(5)] })).toBe('INVENTORY_INCOMPLETE/intents-missing-from-journal');
    expect(await why({}, { openJournal: [live(6, 'submitted', true)] })).toBe('INVENTORY_INCOMPLETE/intents-missing-from-inventory');
    expect(await why({ intents: [spendIntent(5, { txHash: null, nullifiers: [] })] }, { openJournal: [live(5, 'submitted', true)] })).toBe('INVENTORY_INCOMPLETE/intent-unreconcilable');
    expect(await why({ chains: [{ ...baseInput().chains[0]!, chainId: 11155111 }], intents: [] })).toBe('INVENTORY_INCOMPLETE/chain-not-covered');
    expect(await why({ chains: [...baseInput().chains, { ...baseInput().chains[0]!, chainId: 84532, creationBlock: null }] })).toBe('INVENTORY_INCOMPLETE/scan-start-unknown');
    expect(await why({ chains: [{ ...baseInput().chains[0]!, creationBlock: null }] }, { deploymentBlocks: {} })).toBe('INVENTORY_INCOMPLETE/scan-start-unknown');
  });
});

// ----------------------------------------------------------------------------------------------------------- REG-4

describe('REG-4: the next inventory is built from the previous one, so a lost journal cannot be exported away', () => {
  type Bindings = RailgunRecoveryBindings; // exactly what provider.recoveryBindings() returns
  const bind = (journal: readonly JournalView[], intents: readonly InventoryIntent[], ownActivity: Bindings['ownActivity'] = null): Bindings =>
    ({ journal, journalRecordCount: journal.length, intents, ownActivity, railgunProxies: PROXIES, minConfirmations: { 31337: 3 } });
  const next = (previous: VerifiedRailgunInventory, b: Bindings, over: Partial<R.NextInventoryInput> = {}): R.RailgunRecoveryInventory =>
    R.nextInventoryFrom(previous, { chainId: 31337, ...b, ...over });
  const gateWhy = async (inv: VerifiedRailgunInventory, b: Bindings): Promise<string> => {
    const s = setup();
    s.port.engineAt(31337, 0, 200);
    return detailOf(async () => R.assertRailgunSpendSafeguards(await gate(inv, s, { openJournal: b.journal, journalRecordCount: b.journalRecordCount })));
  };
  const S = spendIntent(5);
  const D = depositIntent(8);

  it('REG-4: journal wiped, deposit made and confirmed, inventory re-exported: the in-flight spend is still listed and spending stays blocked', async () => {
    const vault = await verified({ sequence: 7, intents: [S], journalRecordCount: 3 });
    const pending = bind([live(8, 'submitted', true)], [D]);
    const afterDeposit = await seal(next(vault, pending));
    expect(await gateWhy(afterDeposit, pending)).toBe('INVENTORY_INCOMPLETE/journal-lost');
    const settled = bind([live(8, 'confirmed', true)], [], { firstBlock: 150, lastBlock: 150 });
    const afterFinal = await seal(next(afterDeposit, settled));
    expect(afterFinal).toMatchObject({ sequence: 9, journalCoverage: 'lost', journalRecordCount: 3 });
    expect(afterFinal.intents).toEqual([expect.objectContaining({ intentDigest: digestN(5), state: 'submitted', nullifiers: S.nullifiers, txKeccak: S.txKeccak })]);
    expect(await gateWhy(afterFinal, settled)).toBe('INVENTORY_INCOMPLETE/journal-lost');
    // more records than the old journal ever held do not clear it either
    const many = bind([live(8, 'confirmed', true), live(9, 'confirmed', true), live(10, 'confirmed', true), live(11, 'confirmed', true)], []);
    expect(next(afterFinal, many)).toMatchObject({ journalCoverage: 'lost', journalRecordCount: 4 });
  });

  it('REG-4: with the journal intact, finished intents leave the inventory and spending is allowed', async () => {
    const vault = await verified({ sequence: 7, intents: [S, D], journalRecordCount: 2 });
    const b = bind([live(5, 'confirmed', true), live(8, 'confirmed', true)], [], { firstBlock: 90, lastBlock: 160 });
    const n = await seal(next(vault, b));
    expect(n).toMatchObject({ sequence: 8, journalCoverage: 'complete', journalRecordCount: 2, intents: [] });
    expect(n.chains).toEqual([{ chainId: 31337, creationBlock: 10, firstActivityBlock: 90, lastFullScanBlock: 120, lastFullScanAt: 1_800_000_000, lastActivityBlock: 160 }]);
    expect(await gateWhy(n, b)).toBe('NO_ERROR');
    // new and still pending intents come from the bindings
    const c = bind([...b.journal, live(6, 'included', true)], [spendIntent(6, { state: 'included', includedBlock: 170 })]);
    expect(next(n, c)).toMatchObject({ journalCoverage: 'complete', journalRecordCount: 3, intents: [{ intentDigest: digestN(6), state: 'included', includedBlock: 170 }] });
  });

  it('REG-4: each sign of a replaced journal marks the loss: fewer records, a missing intent, a submitted intent that went back', async () => {
    const empty = bind([], []);
    expect(next(await verified({ intents: [], journalRecordCount: 1 }), empty).journalCoverage).toBe('lost');
    expect(next(await verified({ intents: [S] }), empty).journalCoverage).toBe('lost');
    expect(next(await verified({ intents: [spendIntent(5, { state: 'abandoned' })] }), empty).journalCoverage).toBe('lost');
    expect(next(await verified({ intents: [spendIntent(5, { state: 'proving', everSubmitted: false })] }), empty).journalCoverage).toBe('lost');
    expect(next(await verified({ intents: [], journalCoverage: 'lost' }), empty).journalCoverage).toBe('lost');
    // records are never deleted, so a missing final record is a sign too (the gate cannot see this one)
    expect(next(await verified({ intents: [CONFIRMED_1] }), empty)).toMatchObject({ journalCoverage: 'lost', intents: [] });
    for (const [state, intents] of [['proving', [spendIntent(5, { state: 'proving', everSubmitted: false })]], ['abandoned', []]] as const) {
      const back = next(await verified({ intents: [S] }), bind([live(5, state, false)], intents));
      expect(back, state).toMatchObject({ journalCoverage: 'lost', intents: [{ intentDigest: digestN(5), state: 'submitted', everSubmitted: true }] });
    }
  });

  it('REG-4: unverified, partial or inconsistent input is refused instead of being recorded', async () => {
    const prev = await verified({ intents: [S], journalRecordCount: 1 });
    const ok = bind([live(5, 'submitted', true)], [S]);
    expect(await errReason(() => next({ ...prev }, ok))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_UNVERIFIED');
    const bad = 'INVALID_INPUT/INVENTORY_MALFORMED';
    expect(await errReason(() => next(prev, { ...ok, journalRecordCount: 2 }))).toBe(bad); // only the open records were passed
    expect(await errReason(() => next(prev, bind([live(5, 'submitted', true)], [])))).toBe(bad); // a pending record without its intent
    expect(await errReason(() => next(prev, bind([live(5, 'submitted', true)], [S, spendIntent(6)])))).toBe(bad); // an intent without a record
    expect(await errReason(() => next(prev, bind([live(5, 'submitted', true)], [spendIntent(5, { state: 'included', includedBlock: 3 })])))).toBe(bad); // another state
    expect(await errReason(() => next(prev, bind([live(5, 'submitted', true), live(5, 'submitted', true)], [S])))).toBe(bad);
    expect(await errReason(() => next(prev, { ...ok, ownActivity: { firstBlock: 9, lastBlock: 8 } }))).toBe(bad);
    expect(await errReason(() => next(prev, ok, { receivedActivity: { firstBlock: 9, lastBlock: 10, scannedFromBlock: 10 } }))).toBe(bad);
    expect(await errReason(() => next(prev, ok, { fullScan: { block: 200, at: 0 } }))).toBe(bad);
    expect(await errReason(() => next(prev, null as never))).toBe(bad);
    expect(await detailOf(() => next(prev, ok, { chainId: 11155111 }))).toBe('INVENTORY_INCOMPLETE/chain-not-covered');
  });

  it('REG-4 / REG-5: activity widens; received notes set the first activity only when found by a scan from the deployment block', async () => {
    const receiveOnly = await verified({ chains: [{ chainId: 31337, creationBlock: 60, firstActivityBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [] });
    const none = bind([], []);
    const blocks = { 31337: 5 };
    const chain = (n: R.RailgunRecoveryInventory) => n.chains[0]!;
    const late = next(receiveOnly, none, { deploymentBlocks: blocks, receivedActivity: { firstBlock: 70, lastBlock: 90, scannedFromBlock: 60 } });
    expect(chain(late)).toMatchObject({ firstActivityBlock: null, lastActivityBlock: 90 });
    const full = next(receiveOnly, none, { deploymentBlocks: blocks, receivedActivity: { firstBlock: 70, lastBlock: 90, scannedFromBlock: 5 }, fullScan: { block: 200, at: NOW } });
    expect(chain(full)).toEqual({ chainId: 31337, creationBlock: 60, firstActivityBlock: 70, lastFullScanBlock: 200, lastFullScanAt: NOW, lastActivityBlock: 90 });
    expect(R.checkInventoryCompleteness(full, { journal: [] }).scanPlan[0]).toMatchObject({ startBlock: 60, source: 'creation-block' });
    // a first block above activity already known does not become the first activity
    const legacy = await verified({ chains: [{ ...baseInput().chains[0]!, firstActivityBlock: null }], intents: [] });
    expect(chain(next(legacy, bind([], [], { firstBlock: 150, lastBlock: 150 })))).toMatchObject({ firstActivityBlock: null, lastActivityBlock: 150 });
    expect(chain(next(legacy, bind([], [], { firstBlock: 90, lastBlock: 95 })))).toMatchObject({ firstActivityBlock: 90, lastActivityBlock: 100 });
    // an older scan never replaces a newer one
    expect(chain(next(await seal(full), none, { fullScan: { block: 150, at: NOW } }))).toMatchObject({ lastFullScanBlock: 200 });
    expect(await errReason(() => next(receiveOnly, none, { receivedActivity: { firstBlock: 1, lastBlock: 2, scannedFromBlock: 0 }, deploymentBlocks: 'x' as never }))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });
});

// ----------------------------------------------------------------------------------------------- REG-2 (way out)

describe('REG-2: a lost journal has an explicit way out that the user takes and the owner enables', () => {
  const S = spendIntent(5);
  const ALLOW = { ...R.DEFAULT_SPEND_SAFEGUARD_POLICY, allowAcceptedJournalLoss: true };
  const ACK = { journalLossAcknowledged: true } as const;
  const inFlight = { intents: [CONFIRMED_1, S], journalRecordCount: 3 };
  const seen = (s: ReturnType<typeof setup>) => s.sessions.get(R.restoreSessionKey(FP)).then((r) => /journalLossSeen/.test(new TextDecoder().decode(r!.payload)));
  /** Restore without a journal, wait `blocks`, then restore again with the acknowledgement. */
  const accept = async (s: ReturnType<typeof setup>, blocks = 3): Promise<RestoreReport> => {
    await R.restoreRailgunWallet(await s.args());
    s.chain.head += blocks;
    return R.restoreRailgunWallet(await s.args(ACK));
  };

  it('REG-2: without the acknowledgement nothing changes; with it, the wait, the full scan and the owner policy still apply', async () => {
    const s = setup(inFlight);
    // the very first restore cannot accept anything: nothing recorded the loss yet
    expect(await detailOf(async () => R.restoreRailgunWallet(await s.args(ACK)))).toBe('SCAN_INCOMPLETE/journal-loss-too-recent');
    expect(await s.sessions.get(R.restoreSessionKey(FP))).toBeUndefined();
    const first = await R.restoreRailgunWallet(await s.args());
    expect(first).toMatchObject({ phase: 'reconciling', journalCoverage: 'lost', nextInventory: null });
    expect(await detailOf(async () => R.restoreRailgunWallet(await s.args(ACK)))).toBe('SCAN_INCOMPLETE/journal-loss-too-recent');
    s.chain.head += 2;
    expect(await detailOf(async () => R.restoreRailgunWallet(await s.args(ACK)))).toBe('SCAN_INCOMPLETE/journal-loss-too-recent');
    s.chain.head += 1;
    // a further restore in between does not start the wait again
    expect((await R.restoreRailgunWallet(await s.args())).phase).toBe('reconciling');
    const r = await R.restoreRailgunWallet(await s.args(ACK));
    expect(r).toMatchObject({ phase: 'restored', journalCoverage: 'lost', journalLossAccepted: true, unresolved: [], canSpend: false });
    expect(recOf(r, 5)).toEqual({ intentDigest: digestN(5), chainId: 31337, evidence: 'not-found', outcome: 'abandoned-watched', block: null, recommendedState: 'abandoned', detail: 'journal-loss-accepted' });
    const accepted = await seal(r.nextInventory!);
    expect(accepted).toMatchObject({ journalCoverage: 'lost', journalRecordCount: 0, journalLossAcceptance: { acceptedAt: NOW, intents: [digestN(1), digestN(5)] } });
    expect(accepted.intents[1]).toMatchObject({ intentDigest: digestN(5), state: 'abandoned', everSubmitted: true, nullifiers: S.nullifiers, txKeccak: S.txKeccak });
    expect(accepted.chains[0]).toMatchObject({ creationBlock: null });

    // the owner has not enabled it: still blocked
    expect(await detailOf(async () => R.assertRailgunSpendSafeguards(await gate(accepted, s)))).toBe('INVENTORY_INCOMPLETE/journal-lost');
    // enabled: the engine must have scanned from the deployment block, not from the creation block
    expect(await detailOf(async () => R.assertRailgunSpendSafeguards(await gate(accepted, s, { policy: ALLOW })))).toBe('SCAN_INCOMPLETE/scan-starts-too-late');
    const again = await R.restoreRailgunWallet(await s.args({ inventory: accepted, journal: [] }));
    expect(again).toMatchObject({ phase: 'restored', journalCoverage: 'lost', journalLossAccepted: true });
    expect(s.port.scanCalls.at(-1)).toEqual({ chainId: 31337, fromBlock: 0 });
    const after = await seal(again.nextInventory!);
    expect(after.journalLossAcceptance).toEqual(accepted.journalLossAcceptance);
    const ok = R.assertRailgunSpendSafeguards(await gate(after, s, { policy: ALLOW }));
    expect(ok).toMatchObject({ journalLossAccepted: true, watchedIntents: [digestN(5)] });
    for (const policy of [undefined, { maxScanLagBlocks: 32, maxScanAgeSeconds: 600 }, { ...ALLOW, allowAcceptedJournalLoss: false }]) {
      expect(await detailOf(async () => R.assertRailgunSpendSafeguards(await gate(after, s, policy === undefined ? {} : { policy })))).toBe('INVENTORY_INCOMPLETE/journal-lost');
    }
  });

  it('REG-2: the acknowledgement never covers evidence that a payment landed or may land', async () => {
    const other = spendReceipt('success', 150, 777, [txN(55)]);
    const cases: [string, InventoryIntent, (c: ReturnType<typeof setup>['chain']) => void, string][] = [
      ['notes spent by another transaction', S, (c) => { c.spent.set(txN(55), 150); c.spentBy.set(txN(55), txN(9)); c.receipts.set(txN(9), other); }, 'conflict'],
      ['notes spent by an unknown transaction', S, (c) => { c.spent.set(txN(55), 150); }, 'unresolved'],
      ['own transaction cannot be bound', spendIntent(5, { txKeccak: [] }), (c) => { c.spent.set(txN(55), 150); c.spentBy.set(txN(55), txN(5)); c.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)])); }, 'unresolved'],
      ['included, not final', S, (c) => { c.spent.set(txN(55), 202); c.receipts.set(txN(5), spendReceipt('success', 202, 5, [txN(55)])); }, 'included'],
    ];
    for (const [name, intent, chain, outcome] of cases) {
      const s = setup({ intents: [intent] });
      chain(s.chain);
      const r = await accept(s);
      expect(recOf(r, 5)?.outcome, name).toBe(outcome);
      expect(r, name).toMatchObject({ phase: 'reconciling', journalLossAccepted: false, nextInventory: null });
      expect(await seen(s), name).toBe(true); // refused, so the wait already served still counts
    }
    // a payment that did land is confirmed, not abandoned
    const s = setup(inFlight);
    s.chain.spent.set(txN(55), 150);
    s.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)]));
    const r = await accept(s);
    expect(recOf(r, 5)).toMatchObject({ outcome: 'confirmed', recommendedState: 'confirmed' });
    expect(r.nextInventory).toMatchObject({ journalLossAcceptance: { intents: [digestN(1), digestN(5)] } });
    // an intent the journal still holds is settled there (abandon with evidence), not here
    const held = setup(inFlight);
    const journal = [live(5, 'submitted', true)];
    await R.restoreRailgunWallet(await held.args({ journal }));
    held.chain.head += 3;
    const kept = await R.restoreRailgunWallet(await held.args({ journal, ...ACK }));
    expect(recOf(kept, 5)).toMatchObject({ evidence: 'not-found', outcome: 'unresolved' });
    expect(kept.phase).toBe('reconciling');
  });

  it('REG-2: only the literal value true acknowledges, and it has no effect when nothing was lost', async () => {
    const s = setup({ intents: [CONFIRMED_1] });
    for (const v of ['true', 1, {}, null, false]) expect(await errReason(async () => R.restoreRailgunWallet(await s.args({ journalLossAcknowledged: v as never })))).toBe('INVALID_INPUT');
    const r = await R.restoreRailgunWallet(await s.args({ ...ACK, journal: [live(1, 'confirmed', true)] }));
    expect(r).toMatchObject({ phase: 'restored', journalCoverage: 'complete', journalLossAccepted: false });
    expect(r.nextInventory!.journalLossAcceptance).toBeNull();
    expect(await seen(s)).toBe(false);
  });

  it('REG-2: a second loss is a new loss: the acceptance ends and the wait starts again', async () => {
    const s = setup(inFlight);
    const accepted = await seal((await accept(s)).nextInventory!);
    // normal use after the acceptance: the export keeps it
    const D = depositIntent(8);
    const b = { chainId: 31337, journal: [live(8, 'submitted', true)], journalRecordCount: 1, intents: [D], ownActivity: null };
    const used = await seal(R.nextInventoryFrom(accepted, b));
    expect(used).toMatchObject({ journalCoverage: 'lost', journalRecordCount: 1, journalLossAcceptance: { acceptedAt: NOW, intents: [digestN(5)] } });
    expect(used.intents.map((i) => i.intentDigest)).toEqual([digestN(5), digestN(8)]);
    // the new journal is lost too
    const wiped = R.nextInventoryFrom(used, { ...b, journal: [], journalRecordCount: 0, intents: [] });
    expect(wiped).toMatchObject({ journalCoverage: 'lost', journalLossAcceptance: null });
    expect(wiped.intents).toHaveLength(2);
    s.port.engineAt(31337, 0, s.chain.head);
    expect(await detailOf(async () => R.assertRailgunSpendSafeguards(await gate(used, s, { policy: ALLOW })))).toBe('INVENTORY_INCOMPLETE/journal-behind');
    expect(await detailOf(async () => R.assertRailgunSpendSafeguards(await gate(await seal(wiped), s, { policy: ALLOW })))).toBe('INVENTORY_INCOMPLETE/journal-lost');
    expect(await detailOf(async () => R.restoreRailgunWallet(await s.args({ inventory: used, ...ACK })))).toBe('SCAN_INCOMPLETE/journal-loss-too-recent');
    const lostAgain = await R.restoreRailgunWallet(await s.args({ inventory: used }));
    expect(lostAgain).toMatchObject({ phase: 'reconciling', journalLossAccepted: false });
    s.chain.head += 3;
    expect(await R.restoreRailgunWallet(await s.args({ inventory: used, ...ACK }))).toMatchObject({ phase: 'restored', journalLossAccepted: true });
  });

  it('REG-2: losing the accepted report is not a dead end, and an old restored session still records the loss', async () => {
    const s = setup({ intents: [CONFIRMED_1] });
    // restored with the journal; the journal is lost later, under the same inventory
    expect((await R.restoreRailgunWallet(await s.args({ journal: [live(1, 'confirmed', true)] }))).journalCoverage).toBe('complete');
    expect(await seen(s)).toBe(false);
    s.chain.head += 50;
    expect(await detailOf(async () => R.restoreRailgunWallet(await s.args(ACK)))).toBe('SCAN_INCOMPLETE/journal-loss-too-recent');
    for (let round = 0; round < 2; round++) {
      expect(await R.restoreRailgunWallet(await s.args())).toMatchObject({ phase: 'restored', journalCoverage: 'lost', journalLossAccepted: false });
      expect(await seen(s)).toBe(true);
      s.chain.head += 3;
      expect(await R.restoreRailgunWallet(await s.args(ACK))).toMatchObject({ phase: 'restored', journalLossAccepted: true });
      expect(await seen(s)).toBe(false); // the report was not stored: the next round starts over
    }
  });

  it('REG-2: the acceptance is part of the canonical inventory and is checked', async () => {
    const ok = { journalCoverage: 'lost' as const, intents: [CONFIRMED_1, spendIntent(5, { state: 'abandoned' }), spendIntent(6)], journalRecordCount: 1 };
    const a = { acceptedAt: NOW, intents: [digestN(5), digestN(1)] };
    const inv = await verified({ ...ok, journalLossAcceptance: a });
    expect(inv.journalLossAcceptance).toEqual({ acceptedAt: NOW, intents: [digestN(1), digestN(5)] });
    expect(new TextDecoder().decode(await R.encodeInventory(R.buildInventory(baseInput())))).not.toContain('journalLossAcceptance');
    const bad = async (over: object): Promise<string> => errReason(async () => verified({ ...ok, journalRecordCount: null, journalLossAcceptance: a, ...over }));
    expect(await bad({})).toBe('NO_ERROR');
    expect(await bad({ journalCoverage: 'complete' })).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    expect(await bad({ journalRecordCount: 0 })).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    for (const x of [{ acceptedAt: 0 }, { intents: [digestN(6)] }, { intents: [digestN(9)] }, { intents: [digestN(1), digestN(1)] }, { intents: ['x'] }, { extra: 1 }]) {
      expect(await bad({ journalLossAcceptance: { ...a, ...x } }), JSON.stringify(x)).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    }
    const s = setup();
    s.port.engineAt(31337, 10, 200);
    for (const v of ['yes', 1, null]) {
      expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(await verified(), s, { policy: { ...ALLOW, allowAcceptedJournalLoss: v as never } })))).toBe('INVALID_INPUT');
    }
    // the policy alone, without an acceptance, allows nothing
    expect(await detailOf(async () => R.assertRailgunSpendSafeguards(await gate(await verified({ journalCoverage: 'lost' }), s, { policy: ALLOW })))).toBe('INVENTORY_INCOMPLETE/journal-lost');
  });
});

// ------------------------------------------------------------------------------------------ REG-03 (recovery side)

describe('REG-03 (recovery side): an abandoned spend whose notes a retry spent does not block the restore for good', () => {
  const [A, B, C] = [txN(551), txN(552), txN(553)];
  const notes = (...n: string[]) => n.map((nullifier) => ({ treeNumber: 0, nullifier }));
  const S = spendIntent(5, { state: 'abandoned', nullifiers: notes(A, B) });
  const spentBy = (s: ReturnType<typeof setup>, tx: string, block: number, ...n: string[]): void => {
    for (const x of n) { s.chain.spent.set(x, block); s.chain.spentBy.set(x, tx); }
  };
  const ELSEWHERE = { outcome: 'abandoned-watched', recommendedState: null, detail: 'notes-spent-elsewhere' };

  it('REG-03: one note spent and another free, or notes spent by two transactions: the abandoned spend can never land', async () => {
    const s = setup({ intents: [S] });
    spentBy(s, txN(9), 150, A);
    const r = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r, 5)).toMatchObject({ ...ELSEWHERE, evidence: 'nullifiers-partially-spent' });
    expect(r.phase).toBe('restored');
    expect(r.nextInventory!.intents[0]).toMatchObject({ state: 'abandoned', everSubmitted: true });
    const two = setup({ intents: [S] });
    spentBy(two, txN(9), 150, A);
    spentBy(two, txN(10), 160, B);
    expect(recOf(await R.restoreRailgunWallet(await two.args()), 5)).toMatchObject({ ...ELSEWHERE, evidence: 'nullifiers-spent', block: 160 });
  });

  it('REG-03: all notes spent by one transaction: only one bound to another intent of this inventory counts', async () => {
    const retry = spendIntent(6, { state: 'confirmed', includedBlock: 150, nullifiers: notes(A, B, C) });
    const run = async (intents: readonly InventoryIntent[], over: Partial<RestoreArgs> = {}) => {
      const s = setup({ intents });
      spentBy(s, txN(6), 150, A, B, C);
      s.chain.receipts.set(txN(6), spendReceipt('success', 150, 6, [A, B, C]));
      return recOf(await R.restoreRailgunWallet(await s.args(over)), 5);
    };
    expect(await run([S, retry])).toMatchObject({ ...ELSEWHERE, evidence: 'nullifiers-spent', block: 150 });
    // an unknown transaction may be this payment in another wrapping: no inference
    for (const intents of [[S], [S, { ...retry, nullifiers: notes(C) }], [S, { ...retry, txKeccak: [] }]]) {
      expect(await run(intents)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'conflict' });
    }
    // not final yet
    expect(await run([S, retry], { minConfirmations: 60 })).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'conflict' });
  });

  it('REG-03: a spend that was not abandoned keeps the conflict, and so does contradictory evidence about its own transaction', async () => {
    const s = setup({ intents: [{ ...S, state: 'submitted' }] });
    spentBy(s, txN(9), 150, A);
    expect(recOf(await R.restoreRailgunWallet(await s.args()), 5)).toMatchObject({ evidence: 'nullifiers-partially-spent', outcome: 'conflict' });
    const own = setup({ intents: [S] });
    spentBy(own, txN(5), 150, A);
    own.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [A, B]));
    expect(recOf(await R.restoreRailgunWallet(await own.args()), 5)).toMatchObject({ evidence: 'receipt-success', outcome: 'conflict' });
    const success = setup({ intents: [{ ...S, txKeccak: [] }] }); // its recorded transaction succeeded but cannot be bound
    spentBy(success, txN(9), 150, A);
    success.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [A, B]));
    expect(recOf(await R.restoreRailgunWallet(await success.args()), 5)).toMatchObject({ evidence: 'nullifiers-partially-spent', outcome: 'conflict' });
    const silent = setup({ intents: [S] }); // its own transaction took a note, but the adapter has no receipt for it
    spentBy(silent, txN(5), 150, A);
    expect(recOf(await R.restoreRailgunWallet(await silent.args()), 5)).toMatchObject({ evidence: 'nullifiers-partially-spent', outcome: 'conflict' });
    const early = setup({ intents: [S] });
    spentBy(early, txN(9), 199, A);
    expect(recOf(await R.restoreRailgunWallet(await early.args()), 5)).toMatchObject({ outcome: 'conflict' });
    // spent notes without a transaction hash never prove two spenders
    const blind = setup({ intents: [S] });
    blind.chain.spent.set(A, 150).set(B, 160);
    expect(recOf(await R.restoreRailgunWallet(await blind.args()), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'unresolved' });
  });

  it('REG-03 / REG-4: the next inventory keeps the confirmed retry while the abandoned spend is watched', async () => {
    const retry = spendIntent(6, { nullifiers: notes(A, B) });
    const prev = await verified({ intents: [S, retry, spendIntent(7)], journalRecordCount: 3 });
    const n = R.nextInventoryFrom(prev, {
      chainId: 31337, journal: [live(5, 'abandoned', true), live(6, 'confirmed', true), live(7, 'confirmed', true)], journalRecordCount: 3, intents: [S], ownActivity: null,
    });
    expect(n.journalCoverage).toBe('complete');
    expect(n.intents.map((i) => [i.intentDigest, i.state])).toEqual([[digestN(5), 'abandoned'], [digestN(6), 'confirmed']]);
  });
});

// ------------------------------------------------------------------------------------ one read (REMEDIATION2, FV-01)

describe('R2 one read: the gate, the restore and the export read each caller field once', () => {
  /** `o` with every field behind a getter that answers once. */
  const once = <T extends object>(o: T): T => {
    const seen = new Set<string>();
    return Object.defineProperties({}, Object.fromEntries(Object.entries(o).map(([k, v]) => [k, {
      enumerable: true,
      get: (): unknown => {
        if (seen.has(k)) throw new Error(`${k} was read twice`);
        seen.add(k);
        return v;
      },
    }]))) as T;
  };

  it('R2 one read: a field that changes between the check and the use has no effect', async () => {
    const s = setup();
    const r = await R.restoreRailgunWallet(once(await s.args({ deploymentBlocks: { 31337: 0 }, leaseSeconds: 60 })));
    expect(r.phase).toBe('restored');
    const ok = await gate(await verified(), s, { policy: once({ ...R.DEFAULT_SPEND_SAFEGUARD_POLICY }), local: once(await s.port.readLocalState(31337)), deploymentBlocks: { 31337: 0 } });
    expect(await errReason(() => R.assertRailgunSpendSafeguards(once(ok)))).toBe('NO_ERROR');
    const input = { chainId: 31337, journal: [], journalRecordCount: 0, intents: [], ownActivity: once({ firstBlock: 90, lastBlock: 95 }), deploymentBlocks: { 31337: 0 },
      receivedActivity: once({ firstBlock: 90, lastBlock: 95, scannedFromBlock: 0 }), fullScan: once({ block: 200, at: NOW }) };
    expect(await errReason(async () => R.nextInventoryFrom(await verified({ intents: [] }), once(input)))).toBe('NO_ERROR');
  });
});
