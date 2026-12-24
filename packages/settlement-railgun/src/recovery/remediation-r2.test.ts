// R2 remediation regression tests for work package C2 (src/recovery). Each test is named with the W6 pass-2 finding id
// it covers (FV-01, REG-1, REG-2, REG-3, REG-4, REG-5, REG-INFO-3, RG-REC-03 partial), docs item 6 (DOCS-6), or the
// shared R2 one-read rule (R2-ONE-READ). New R2 API is reached through the module namespace so that, run against the
// pre-R2 sources, each test fails on its own. SYNTHETIC data only: local chain 31337 values, no network.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as R from './index.js';
import type { InventoryChain, InventoryInput, InventoryIntent, JournalView, RailgunRecoveryInventory, VerifiedRailgunInventory } from './inventory.js';
import type { RailgunRestorePort, RestoreArgs, RestoreReport } from './restore.js';
import type { SpendSafeguardInput } from './safeguards.js';
import {
  ADDRESS_A, FakeRestorePort, PROXIES, baseInput, depositIntent, digestN, errReason, fingerprintOf, keccakN, nodeSha256, shieldReceipt, spendIntent,
  spendReceipt, txN,
} from './recovery.testutil.js';

const NOW = 1_800_000_500;
const FP = fingerprintOf(ADDRESS_A);
const CONFIRMED_1 = baseInput().intents[0]!;
const api = R as unknown as Record<string, unknown>;
const call = <T>(name: string, ...a: unknown[]): T => {
  const f = api[name];
  if (typeof f !== 'function') throw new Error(`R2 export ${name} is missing`);
  return (f as (...x: unknown[]) => T)(...a);
};
const constant = (name: string): unknown => {
  if (!Object.hasOwn(api, name)) throw new Error(`R2 export ${name} is missing`);
  return api[name];
};

let counter = 0x200;
const random = (b: Uint8Array): Uint8Array => {
  counter += 1;
  b.fill(0);
  b[15] = counter & 0xff;
  b[14] = (counter >> 8) & 0xff;
  return b;
};

/** `code/reason/detail` of a thrown recovery error (detail `-` when absent), the bare code for other settlement errors. */
const errDetail = async (f: () => unknown): Promise<string> => {
  try {
    await f();
  } catch (e) {
    const x = e as { code?: unknown; reason?: unknown; detail?: unknown };
    if (typeof x.reason === 'string') return `${String(x.code)}/${x.reason}/${typeof x.detail === 'string' ? x.detail : '-'}`;
    if (typeof x.code === 'string') return x.code;
    throw e;
  }
  return 'NO_ERROR';
};

const verified = async (over: Partial<InventoryInput> = {}): Promise<VerifiedRailgunInventory> => R.decodeInventory(await R.encodeInventory(R.buildInventory(baseInput(over))));
const roundTrip = async (inv: RailgunRecoveryInventory): Promise<VerifiedRailgunInventory> => R.decodeInventory(await R.encodeInventory(inv));
const live = (n: number, state: JournalView['state'], everSubmitted: boolean): JournalView => ({ intentDigest: digestN(n), state, everSubmitted });
const CONFIRMED_LIVE = live(1, 'confirmed', true);
const PROVING = (n: number): InventoryIntent => ({ intentDigest: digestN(n), chainId: 31337, state: 'proving', everSubmitted: false, txHash: null, nullifiers: [], includedBlock: null });
const recOf = (r: RestoreReport, n: number) => r.reconciliations.find((x) => x.intentDigest === digestN(n));
const digests = (xs: readonly { intentDigest: string }[]): string[] => xs.map((x) => x.intentDigest);

function setup(inv: Partial<InventoryInput> = {}, port: FakeRestorePort = new FakeRestorePort()) {
  const sessions = new R.InMemoryRestoreSessionStore();
  let clock = NOW;
  const args = async (over: Partial<RestoreArgs> & Record<string, unknown> = {}): Promise<RestoreArgs> =>
    ({ inventory: await verified(inv), port, sessions, now: () => clock, random, minConfirmations: 3, railgunProxies: PROXIES, ...over });
  return { port, sessions, args, tick: (s: number) => { clock += s; }, chain: port.chains.get(31337)! };
}

/** Spend-gate input built the R1 way: branded confirmation, engine state from the port, live phase. */
async function gate(inventory: VerifiedRailgunInventory, port: FakeRestorePort, sessions: R.RestoreSessionPort, over: Partial<SpendSafeguardInput> & Record<string, unknown> = {}): Promise<SpendSafeguardInput> {
  const conf = await R.confirmRailgunBackup({ walletFingerprint: inventory.walletFingerprint, port, now: port.now });
  return {
    inventory, chainId: 31337, backupConfirmation: conf, openJournal: [], local: await port.readLocalState(31337), headBlock: port.chains.get(31337)!.head,
    now: port.now, restorePhase: await R.readRestorePhase(sessions, inventory.walletFingerprint), ...over,
  };
}

const readme = (): string => readFileSync(new URL('./README.md', import.meta.url), 'utf8');

// ------------------------------------------------------------------------------------------- FV-01 / REG-3 / RG-REC-03

describe('FV-01 / REG-3 / RG-REC-03: backup confirmations have a default maximum age; decode authenticates nothing', () => {
  const forged = (confirmedAt: number): Uint8Array => {
    const head = `${R.BACKUP_CONFIRMATION_FORMAT_TAG}/v1`;
    const body = JSON.stringify({ walletFingerprint: FP, method: 'seed-reentry-fingerprint-match', confirmedAt });
    return new TextEncoder().encode(`${head}\n${nodeSha256(`${head}\n${body}`)}\n${body}`);
  };

  it('FV-01: the gate bounds the age of a backup confirmation by default (a confirmation from long ago is refused)', async () => {
    expect(constant('DEFAULT_MAX_BACKUP_AGE_SECONDS')).toBe(7_776_000);
    expect(R.DEFAULT_SPEND_SAFEGUARD_POLICY.maxBackupAgeSeconds).toBe(7_776_000);
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const sessions = new R.InMemoryRestoreSessionStore();
    const input = await gate(await verified(), port, sessions);
    const at = async (confirmedAt: number, over: Partial<SpendSafeguardInput> = {}): Promise<string> =>
      errReason(async () => R.assertRailgunSpendSafeguards({ ...input, backupConfirmation: await R.decodeBackupConfirmation(forged(confirmedAt)), ...over }));
    expect(await at(1)).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    // a caller policy that omits the field gets the same default: omitting it no longer means "no limit"
    expect(await at(1, { policy: { maxScanLagBlocks: 32, maxScanAgeSeconds: 600 } })).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await at(NOW - 7_776_000)).toBe('NO_ERROR');
    expect(await at(NOW - 7_776_001)).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    // an explicit longer bound stays possible (owner choice), inside the existing 10-year ceiling
    expect(await at(NOW - 10_000_000, { policy: { ...R.DEFAULT_SPEND_SAFEGUARD_POLICY, maxBackupAgeSeconds: 20_000_000 } })).toBe('NO_ERROR');
  });

  it('REG-3 (ACCEPTED-RESIDUAL): decodeBackupConfirmation authenticates nothing; well-formed recent bytes decode and pass', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const c = await R.decodeBackupConfirmation(forged(NOW - 60));
    expect(R.isVerifiedBackupConfirmation(c)).toBe(true);
    const input = await gate(await verified(), port, new R.InMemoryRestoreSessionStore(), { backupConfirmation: c });
    expect(await errReason(() => R.assertRailgunSpendSafeguards(input))).toBe('NO_ERROR');
    // the brand does not survive a copy (fail closed)
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...input, backupConfirmation: structuredClone(c) }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
  });

  it('REG-3: the docs no longer call these functions "the only way" and say that decode authenticates nothing', () => {
    expect(readme()).not.toMatch(/the only way to get a seed-phrase backup confirmation/);
    expect(readme()).toMatch(/`decodeBackupConfirmation` authenticates nothing/);
    expect(readFileSync(new URL('./backup.ts', import.meta.url), 'utf8')).toMatch(/authenticates nothing/);
  });
});

// --------------------------------------------------------------------------------------------------------- REG-1

describe('REG-1: an own landed spend that cannot be bound only for missing inputs is unresolved, not conflict', () => {
  const OLD_SPEND: InventoryIntent = { intentDigest: digestN(5), chainId: 31337, state: 'submitted', everSubmitted: true, txHash: txN(5), nullifiers: [{ treeNumber: 0, nullifier: txN(55) }], includedBlock: null };
  const JOURNAL = [CONFIRMED_LIVE, live(5, 'submitted', true)];
  const landed = (chain: ReturnType<typeof setup>['chain'], receipt = spendReceipt('success', 150, 5, [txN(55)])): void => {
    chain.receipts.set(txN(5), receipt);
    chain.spent.set(txN(55), 150);
    chain.spentBy.set(txN(55), txN(5));
  };

  it('REG-1: a pre-R1 inventory (no txKeccak) whose recorded spend landed restores unresolved (nullifiers-spent)', async () => {
    expect(new TextDecoder().decode(await R.encodeInventory(R.buildInventory(baseInput({ intents: [CONFIRMED_1, OLD_SPEND] }))))).not.toMatch(/txKeccak/);
    const { args, chain } = setup({ intents: [CONFIRMED_1, OLD_SPEND] });
    landed(chain);
    const r = await R.restoreRailgunWallet(await args({ journal: JOURNAL }));
    expect(recOf(r, 5)).toEqual({ intentDigest: digestN(5), chainId: 31337, evidence: 'nullifiers-spent', outcome: 'unresolved', block: 150, recommendedState: null });
    expect(r.phase).toBe('reconciling');
  });

  it('REG-1: an adapter receipt without to/input/logs, or a chain without a proxy, is unresolved for the recorded spender', async () => {
    const r1 = setup({ intents: [CONFIRMED_1, spendIntent(5, { nullifiers: [{ treeNumber: 0, nullifier: txN(55) }] })] });
    landed(r1.chain, { status: 'success', blockNumber: 150 });
    expect(recOf(await R.restoreRailgunWallet(await r1.args({ journal: JOURNAL })), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'unresolved', recommendedState: null });
    const r2 = setup({ intents: [CONFIRMED_1, spendIntent(5, { nullifiers: [{ treeNumber: 0, nullifier: txN(55) }] })] });
    landed(r2.chain);
    expect(recOf(await R.restoreRailgunWallet(await r2.args({ journal: JOURNAL, railgunProxies: {} })), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'unresolved' });
  });

  it('REG-1: a spending transaction other than the recorded one, or a positive mismatch, stays conflict', async () => {
    const a = setup({ intents: [CONFIRMED_1, OLD_SPEND] });
    a.chain.spent.set(txN(55), 150);
    a.chain.spentBy.set(txN(55), txN(77));
    a.chain.receipts.set(txN(77), { status: 'success', blockNumber: 150 });
    expect(recOf(await R.restoreRailgunWallet(await a.args({ journal: JOURNAL })), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'conflict' });
    // the recorded hash points to a transaction sent elsewhere: a positive mismatch, not a missing input
    const b = setup({ intents: [CONFIRMED_1, OLD_SPEND] });
    landed(b.chain, spendReceipt('success', 150, 5, [txN(55)], { to: '0x00000000000000000000000000000000000000aa' }));
    expect(recOf(await R.restoreRailgunWallet(await b.args({ journal: JOURNAL })), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'conflict' });
  });

  it('REG-1: an unbindable own reverted receipt is receipt-reverted and unresolved, never failed', async () => {
    const a = setup({ intents: [CONFIRMED_1, OLD_SPEND] });
    a.chain.receipts.set(txN(5), { status: 'reverted', blockNumber: 150 });
    expect(recOf(await R.restoreRailgunWallet(await a.args({ journal: JOURNAL })), 5)).toMatchObject({ evidence: 'receipt-reverted', outcome: 'unresolved', block: 150, recommendedState: null });
    // a deposit recorded with its npk but without calldata digests: reverted at depth, but not bound, so not failed
    const dep = depositIntent(6, { txKeccak: [] });
    const b = setup({ intents: [CONFIRMED_1, dep] });
    b.chain.receipts.set(txN(6), shieldReceipt('reverted', 150, 6, txN(78)));
    expect(recOf(await R.restoreRailgunWallet(await b.args({ journal: [CONFIRMED_LIVE, live(6, 'submitted', true)] })), 6)).toMatchObject({ evidence: 'receipt-reverted', outcome: 'unresolved', recommendedState: null });
  });

  it('REG-1: re-exporting with txKeccak (what recoveryBindings supplies from the sealed payload) confirms the same spend', async () => {
    const { args, chain } = setup({ intents: [CONFIRMED_1, OLD_SPEND] });
    landed(chain);
    expect(recOf(await R.restoreRailgunWallet(await args({ journal: JOURNAL })), 5)!.outcome).toBe('unresolved');
    const re = await verified({ sequence: 4, intents: [CONFIRMED_1, { ...OLD_SPEND, txKeccak: [keccakN(5)] }] });
    const r = await R.restoreRailgunWallet({ ...(await args({ journal: JOURNAL })), inventory: re });
    expect(recOf(r, 5)).toMatchObject({ evidence: 'receipt-success', outcome: 'confirmed', block: 150 });
    expect(r.phase).toBe('restored');
  });
});

// --------------------------------------------------------------------------------------------------------- REG-2

describe('REG-2: a lost journal has its own refusal detail and an explicit, acknowledged way out', () => {
  it('REG-2: the gate tells a recorded journal loss apart from other incomplete inventories', async () => {
    const port = new FakeRestorePort([31337, 84532]);
    port.engineAt(31337, 10, 200);
    const sessions = new R.InMemoryRestoreSessionStore();
    const run = async (inv: VerifiedRailgunInventory, over: Partial<SpendSafeguardInput> = {}): Promise<string> =>
      errDetail(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions, over)));
    const INC = 'RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE';
    expect(await run(await verified({ journalCoverage: 'lost' }), { openJournal: [CONFIRMED_LIVE] })).toBe(`${INC}/journal-lost`);
    expect(await run(await verified({ journalRecordCount: 4 }), { openJournal: [CONFIRMED_LIVE], journalRecordCount: 1 })).toBe(`${INC}/journal-behind`);
    expect(await run(await verified({ intents: [CONFIRMED_1, PROVING(9)] }))).toBe(`${INC}/journal-behind`);
    expect(await run(await verified(), { openJournal: [live(77, 'submitted', true)] })).toBe(`${INC}/journal-ahead`);
    expect(await run(await verified(), { chainId: 11155111 })).toBe(`${INC}/chain-not-covered`);
    const noStart = await verified({ chains: [...baseInput().chains, { chainId: 84532, creationBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }] });
    expect(await run(noStart, { chainId: 84532 })).toBe(`${INC}/scan-start-unknown`);
    // another chain of the same inventory without a scan start also leaves it incomplete
    expect(await run(noStart)).toBe(`${INC}/scan-start-unknown`);
    const blind: InventoryIntent = { ...PROVING(9), state: 'submitted', everSubmitted: true };
    expect(await run(await verified({ intents: [CONFIRMED_1, blind] }), { openJournal: [live(9, 'submitted', true)] })).toBe(`${INC}/unreconcilable`);
    const details = constant('RECOVERY_DETAILS') as Record<string, string>;
    expect(details).toMatchObject({
      'journal-lost': 'INVENTORY_INCOMPLETE', 'journal-behind': 'INVENTORY_INCOMPLETE', 'journal-ahead': 'INVENTORY_INCOMPLETE', 'chain-not-covered': 'INVENTORY_INCOMPLETE',
      'scan-start-unknown': 'INVENTORY_INCOMPLETE', unreconcilable: 'INVENTORY_INCOMPLETE', 'scan-missing': 'SCAN_INCOMPLETE', 'scan-start-above-plan': 'SCAN_INCOMPLETE',
      'scan-below-activity': 'SCAN_INCOMPLETE', 'unsettled-evidence': 'UNRECONCILED_INTENTS',
    });
  });

  it('REG-2: restore, then acceptJournalLoss, then the gate: the acknowledged loss is recorded and spending is possible again', async () => {
    const { port, sessions, args } = setup({ intents: [CONFIRMED_1], journalRecordCount: 3 });
    const r = await R.restoreRailgunWallet(await args({ journal: [] }));
    expect(r).toMatchObject({ phase: 'restored', journalCoverage: 'lost' });
    const next = await roundTrip(r.nextInventory!);
    expect(await errDetail(async () => R.assertRailgunSpendSafeguards(await gate(next, port, sessions, { journalRecordCount: 0 })))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE/journal-lost');
    expect(call('planJournalLossAcceptance', r, [])).toEqual({ acceptable: true, untracked: [], replayable: [], blocking: [] });
    const update = { chainId: 31337, journal: [], journalRecordCount: 0, intents: [], ownActivity: null };
    // the user's acknowledgment is required, as the literal `true`
    expect(await errReason(() => call('acceptJournalLoss', { report: r, update, now: NOW }))).toBe('INVALID_INPUT');
    expect(await errReason(() => call('acceptJournalLoss', { report: r, update, userAcknowledged: 'yes', now: NOW }))).toBe('INVALID_INPUT');
    const acc = call<{ inventory: RailgunRecoveryInventory; untracked: readonly string[] }>('acceptJournalLoss', { report: r, update, userAcknowledged: true, now: NOW + 5 });
    expect(acc).toMatchObject({ untracked: [], replayable: [] });
    expect(acc.inventory).toMatchObject({ journalCoverage: 'complete', journalRecordCount: 0, intents: [], sequence: 5, journalLossAcceptedAt: NOW + 5 });
    // the confirmed intent is no longer listed, but its activity block is kept on the chain record
    expect(acc.inventory.chains[0]).toMatchObject({ creationBlock: 10, firstActivityBlock: 100, lastActivityBlock: 100, lastFullScanBlock: 200, lastFullScanAt: NOW });
    const accepted = await roundTrip(acc.inventory);
    const res = R.assertRailgunSpendSafeguards(await gate(accepted, port, sessions, { journalRecordCount: 0 }));
    expect((res as unknown as { journalLossAcceptedAt: unknown }).journalLossAcceptedAt).toBe(NOW + 5);
    // the next restore keeps coverage complete and carries the acceptance record
    const r2 = await R.restoreRailgunWallet({ ...(await args({ journal: [] })), inventory: accepted });
    expect(r2.journalCoverage).toBe('complete');
    expect(r2.nextInventory).toMatchObject({ journalCoverage: 'complete', journalLossAcceptedAt: NOW + 5 });
  });

  it('REG-2: acceptJournalLoss refuses a report it did not produce, a complete journal, and inconsistent arguments', async () => {
    const lostRun = setup({ intents: [CONFIRMED_1], journalRecordCount: 3 });
    const r = await R.restoreRailgunWallet(await lostRun.args({ journal: [] }));
    const update = { chainId: 31337, journal: [], journalRecordCount: 0, intents: [] };
    const ok = { report: r, update, userAcknowledged: true, now: NOW };
    expect(call('isRestoreReport', r)).toBe(true);
    expect(call('isRestoreReport', { ...r })).toBe(false);
    expect(call('isRestoreReport', null)).toBe(false);
    expect(await errDetail(() => call('acceptJournalLoss', { ...ok, report: { ...r } }))).toBe('RECOVERY_SAFEGUARD_UNMET/RESTORE_REQUIRED/-');
    expect(await errReason(() => call('planJournalLossAcceptance', { ...r }, []))).toBe('RECOVERY_SAFEGUARD_UNMET/RESTORE_REQUIRED');
    const completeRun = setup();
    const rc = await R.restoreRailgunWallet(await completeRun.args({ journal: [CONFIRMED_LIVE] }));
    expect(call('planJournalLossAcceptance', rc, [CONFIRMED_LIVE])).toEqual({ acceptable: false, untracked: [], replayable: [], blocking: [] });
    expect(await errReason(() => call('acceptJournalLoss', { ...ok, report: rc }))).toBe('INVALID_INPUT');
    for (const bad of [null, 'x', { ...ok, now: 0 }, { ...ok, acknowledgeReplayable: 1 }, { ...ok, update: null }, { ...ok, update: { ...update, intents: [spendIntent(5)] } },
      { ...ok, update: { ...update, journal: [live(5, 'submitted', true)], journalRecordCount: 1 } }, { ...ok, update: { ...update, chainId: 84532 } },
      { ...ok, update: { ...update, intents: [() => 1] } }]) {
      expect(await errReason(() => call('acceptJournalLoss', bad)), JSON.stringify(bad)?.slice(0, 80)).toBe('INVALID_INPUT');
    }
    expect(await errReason(() => call('planJournalLossAcceptance', r, 'x'))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });

  it('REG-2: unsettled evidence blocks the acceptance, a replayable proof needs its own acknowledgment, the rest becomes untracked', async () => {
    const A = spendIntent(5); // nothing on chain: untracked (a signed copy may still land)
    const B = PROVING(9); // snapshot before submission, journal lost: untracked
    const C = spendIntent(6); // confirmed: resolved, not listed
    const D = spendIntent(7); // own bound spend reverted at depth, nullifiers unspent: the public proof is replayable
    const E = spendIntent(8); // included below the finality depth: blocking until it confirms
    const F = spendIntent(12, { state: 'abandoned' }); // abandoned after submission, reverted at depth and replayable
    const G = spendIntent(14, { state: 'abandoned' }); // abandoned after submission, nothing on chain: untracked
    const H = depositIntent(15, { txKeccak: [] }); // deposit reverted at depth (unbindable, but mined: the signed tx cannot run again): untracked
    const I = spendIntent(16); // every nullifier spent by an unknown transaction: its proof cannot execute: untracked
    const J = depositIntent(13); // deposit reverted below the finality depth (a reorg could still re-include it): blocking
    const { args, chain } = setup({ intents: [CONFIRMED_1, A, B, C, D, E, F, G, H, I, J], journalRecordCount: 12 });
    chain.receipts.set(txN(6), spendReceipt('success', 150, 6, [txN(66)]));
    chain.spent.set(txN(66), 150);
    chain.spentBy.set(txN(66), txN(6));
    chain.receipts.set(txN(7), spendReceipt('reverted', 150, 7, []));
    chain.receipts.set(txN(8), spendReceipt('success', 199, 8, [txN(88)]));
    chain.spent.set(txN(88), 199);
    chain.spentBy.set(txN(88), txN(8));
    chain.receipts.set(txN(12), spendReceipt('reverted', 150, 12, []));
    chain.receipts.set(txN(15), shieldReceipt('reverted', 150, 15, txN(15 * 13)));
    chain.spent.set(txN(176), 150);
    chain.receipts.set(txN(13), shieldReceipt('reverted', 199, 13, txN(13 * 13)));
    const r = await R.restoreRailgunWallet(await args({ journal: [] }));
    expect(r.phase).toBe('reconciling');
    expect(recOf(r, 15)).toMatchObject({ evidence: 'receipt-reverted', outcome: 'unresolved' });
    const plan = call<{ acceptable: boolean; untracked: readonly string[]; replayable: readonly string[]; blocking: readonly string[] }>('planJournalLossAcceptance', r, []);
    expect(plan).toEqual({
      acceptable: false, blocking: [digestN(8), digestN(13)], replayable: [digestN(7), digestN(12)],
      untracked: [digestN(5), digestN(9), digestN(14), digestN(15), digestN(16)],
    });
    const update = { chainId: 31337, journal: [], journalRecordCount: 0, intents: [] };
    expect(await errDetail(() => call('acceptJournalLoss', { report: r, update, userAcknowledged: true, acknowledgeReplayable: true, now: NOW })))
      .toBe('RECONCILIATION_REQUIRED/UNRECONCILED_INTENTS/unsettled-evidence');
    // without the blocking intents: the replayable proofs need their own acknowledgment, then the acceptance goes through
    const s2 = setup({ intents: [CONFIRMED_1, A, B, C, D, F, G, H, I], journalRecordCount: 10 }, Object.assign(new FakeRestorePort(), { chains: new Map([[31337, chain]]) }));
    const r2 = await R.restoreRailgunWallet(await s2.args({ journal: [] }));
    expect(call('planJournalLossAcceptance', r2, [])).toMatchObject({ acceptable: true, blocking: [], replayable: [digestN(7), digestN(12)] });
    expect(await errDetail(() => call('acceptJournalLoss', { report: r2, update, userAcknowledged: true, now: NOW })))
      .toBe('RECONCILIATION_REQUIRED/UNRECONCILED_INTENTS/replayable-unacknowledged');
    const acc = call<{ inventory: RailgunRecoveryInventory; untracked: readonly string[]; replayable: readonly string[] }>('acceptJournalLoss', {
      report: r2, update, userAcknowledged: true, acknowledgeReplayable: true, now: NOW,
    });
    expect(acc.untracked).toEqual([digestN(5), digestN(9), digestN(14), digestN(15), digestN(16)]);
    expect(acc.replayable).toEqual([digestN(7), digestN(12)]);
    expect(acc.inventory).toMatchObject({ journalCoverage: 'complete', intents: [], journalRecordCount: 0, sequence: 5 });
    expect(acc.inventory.chains[0]!.lastActivityBlock).toBe(150);
    const accepted = await roundTrip(acc.inventory);
    const r3 = await R.restoreRailgunWallet({ ...(await s2.args({ journal: [] })), inventory: accepted });
    expect(r3).toMatchObject({ phase: 'restored', journalCoverage: 'complete' });
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(accepted, s2.port, s2.sessions, { journalRecordCount: 0 })))).toBe('NO_ERROR');
  });

  it('REG-2: evidence from a live journal record that is gone, or a journal that went backwards, blocks the acceptance', async () => {
    const { args } = setup({ intents: [CONFIRMED_1, spendIntent(5), PROVING(9)], journalRecordCount: 5 });
    const journal = [live(5, 'proving', false), live(9, 'proving', false)];
    const r = await R.restoreRailgunWallet(await args({ journal }));
    expect(r.journalCoverage).toBe('lost');
    expect(recOf(r, 5)).toMatchObject({ evidence: 'journal-conflict', outcome: 'conflict' });
    expect(recOf(r, 9)).toMatchObject({ evidence: 'write-ahead-not-submitted', outcome: 'not-sent' });
    expect(call('planJournalLossAcceptance', r, journal)).toMatchObject({ acceptable: false, blocking: [digestN(5)] });
    // the journal records are gone since the restore: neither the conflict nor the write-ahead result can be relied on
    expect(call('planJournalLossAcceptance', r, [])).toMatchObject({ acceptable: false, blocking: [digestN(5), digestN(9)] });
  });

  it('REG-2: a replayed restored session reads no depth, so reverted evidence blocks until a fresh restore', async () => {
    const H = depositIntent(15, { txKeccak: [], state: 'abandoned' }); // watched deposit, unbindable revert at depth
    const { args, chain } = setup({ intents: [CONFIRMED_1, H], journalRecordCount: 3 });
    chain.receipts.set(txN(15), shieldReceipt('reverted', 150, 15, txN(15 * 13)));
    const r = await R.restoreRailgunWallet(await args({ journal: [] }));
    expect(r.phase).toBe('restored');
    expect(call('planJournalLossAcceptance', r, [])).toMatchObject({ acceptable: true, untracked: [digestN(15)] });
    const replayed = await R.restoreRailgunWallet(await args({ journal: [] }));
    expect(call('planJournalLossAcceptance', replayed, [])).toMatchObject({ acceptable: false, blocking: [digestN(15)] });
    // the way out: restore with the report's next inventory (a new sequence reads the chain again)
    const fresh = await R.restoreRailgunWallet({ ...(await args({ journal: [] })), inventory: await roundTrip(replayed.nextInventory!) });
    expect(call('planJournalLossAcceptance', fresh, [])).toMatchObject({ acceptable: true, untracked: [digestN(15)] });
  });

  it('REG-2: journalLossAcceptedAt is optional, validated, and written only when set (older bytes are unchanged)', async () => {
    const before = new TextDecoder().decode(await R.encodeInventory(R.buildInventory(baseInput())));
    expect(before).not.toMatch(/journalLossAcceptedAt/);
    expect(new TextDecoder().decode(await R.encodeInventory(R.buildInventory(baseInput({ journalLossAcceptedAt: null }))))).toBe(before);
    const set = await verified({ journalLossAcceptedAt: NOW });
    expect(set.journalLossAcceptedAt).toBe(NOW);
    for (const bad of [0, -1, 1.5, '1']) {
      expect(await errReason(() => R.buildInventory(baseInput({ journalLossAcceptedAt: bad as never }))), String(bad)).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    }
  });

  it('REG-2: an intent the live journal still holds is carried from the bindings, not dropped', async () => {
    const S = spendIntent(5);
    const { port, sessions, args } = setup({ intents: [CONFIRMED_1, S], journalRecordCount: 3 });
    const journal = [live(5, 'submitted', true)];
    const r = await R.restoreRailgunWallet(await args({ journal }));
    expect(r).toMatchObject({ phase: 'reconciling', journalCoverage: 'lost' });
    expect(call('planJournalLossAcceptance', r, journal)).toEqual({ acceptable: true, untracked: [], replayable: [], blocking: [] });
    const update = { chainId: 31337, journal, journalRecordCount: 1, intents: [S] };
    expect(await errReason(() => call('acceptJournalLoss', { report: r, update: { ...update, intents: [] }, userAcknowledged: true, now: NOW }))).toBe('INVALID_INPUT');
    const acc = call<{ inventory: RailgunRecoveryInventory; untracked: readonly string[] }>('acceptJournalLoss', { report: r, update, userAcknowledged: true, now: NOW });
    expect(acc.untracked).toEqual([]);
    expect(digests(acc.inventory.intents)).toEqual([digestN(5)]);
    expect(acc.inventory).toMatchObject({ journalCoverage: 'complete', journalRecordCount: 1 });
    // the spend is still pending: the provider journal tracks it, the gate says so (not a journal loss any more)
    const accepted = await roundTrip(acc.inventory);
    expect(await errDetail(async () => R.assertRailgunSpendSafeguards(await gate(accepted, port, sessions, { openJournal: journal, journalRecordCount: 1, restorePhase: null }))))
      .toBe('RECONCILIATION_REQUIRED/UNRECONCILED_INTENTS/-');
  });
});

// --------------------------------------------------------------------------------------------------------- REG-4

describe('REG-4: re-exporting from bindings never forgets an in-flight intent or a journal loss', () => {
  it('REG-4: the documented re-export after a journal loss keeps the in-flight spend and records the loss', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const sessions = new R.InMemoryRestoreSessionStore();
    const S = spendIntent(5);
    const vault = await verified({ sequence: 7, intents: [S], journalRecordCount: 3 });
    // the journal is lost; the user shields D (deposits never pass the spend gate) and the integration re-exports
    const D = depositIntent(9);
    const afterDeposit = [live(9, 'submitted', true)];
    const v8 = await roundTrip(call<RailgunRecoveryInventory>('nextInventoryFrom', vault, { chainId: 31337, journal: afterDeposit, journalRecordCount: 1, intents: [D], ownActivity: null }));
    expect(v8).toMatchObject({ sequence: 8, journalCoverage: 'lost', journalRecordCount: 3 });
    expect(digests(v8.intents)).toEqual([digestN(5), digestN(9)]);
    expect(await errDetail(async () => R.assertRailgunSpendSafeguards(await gate(v8, port, sessions, { openJournal: afterDeposit, journalRecordCount: 1 }))))
      .toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE/journal-lost');
    // D confirms and the integration re-exports again: S is still listed, the loss is still recorded
    const afterConfirm = [live(9, 'confirmed', true)];
    const v9 = await roundTrip(call<RailgunRecoveryInventory>('nextInventoryFrom', v8, { chainId: 31337, journal: afterConfirm, journalRecordCount: 1, intents: [], ownActivity: { firstBlock: 150, lastBlock: 150 } }));
    expect(v9).toMatchObject({ sequence: 9, journalCoverage: 'lost', journalRecordCount: 3 });
    expect(digests(v9.intents)).toEqual([digestN(5)]);
    expect(await errDetail(async () => R.assertRailgunSpendSafeguards(await gate(v9, port, sessions, { openJournal: afterConfirm, journalRecordCount: 1 }))))
      .toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE/journal-lost');
  });

  it('REG-4: a healthy re-export follows the journal: final intents drop, open ones update, the count never goes down', async () => {
    const prev = await verified({ intents: [CONFIRMED_1, spendIntent(5), depositIntent(6)], journalRecordCount: 3, journalLossAcceptedAt: 1_700_000_000 });
    const journal = [CONFIRMED_LIVE, live(5, 'confirmed', true), live(6, 'included', true), live(7, 'authorized', false)];
    const D6 = depositIntent(6, { state: 'included', includedBlock: 160 });
    const A7: InventoryIntent = { ...PROVING(7), state: 'authorized' };
    const next = call<RailgunRecoveryInventory>('nextInventoryFrom', prev, {
      chainId: 31337, journal, journalRecordCount: 4, intents: [A7, D6], ownActivity: { firstBlock: 90, lastBlock: 160 }, lastFullScan: { block: 205, at: NOW },
    });
    expect(next).toMatchObject({ sequence: 4, journalCoverage: 'complete', journalRecordCount: 4, journalLossAcceptedAt: 1_700_000_000 });
    expect(digests(next.intents)).toEqual([digestN(6), digestN(7)]);
    expect(next.intents[0]).toMatchObject({ state: 'included', includedBlock: 160 });
    expect(next.chains[0]).toEqual({ chainId: 31337, creationBlock: 10, firstActivityBlock: 90, lastFullScanBlock: 205, lastFullScanAt: NOW, lastActivityBlock: 160 });
    // an unknown first activity stays unknown: own activity does not cover received notes (RG-REC-04)
    const unknownFirst = await verified({ chains: [{ ...(baseInput().chains[0] as InventoryChain), firstActivityBlock: null }] });
    const n2 = call<RailgunRecoveryInventory>('nextInventoryFrom', unknownFirst, { chainId: 31337, journal: [CONFIRMED_LIVE], journalRecordCount: 1, intents: [], ownActivity: { firstBlock: 90, lastBlock: 160 } });
    expect(n2.chains[0]).toMatchObject({ firstActivityBlock: null, lastActivityBlock: 160, lastFullScanBlock: 120 });
    // a healthy result passes the gate (the scan starts at the deployment block: first activity unknown)
    const port = new FakeRestorePort();
    port.engineAt(31337, 0, 200);
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(await roundTrip(n2), port, new R.InMemoryRestoreSessionStore(), { openJournal: [CONFIRMED_LIVE], journalRecordCount: 1 }))))
      .toBe('NO_ERROR');
  });

  it('REG-4: a journal that went backwards (not submitted while the inventory saw it submitted) keeps the inventory copy and records a loss', async () => {
    const prev = await verified({ intents: [CONFIRMED_1, spendIntent(5)], journalRecordCount: 2 });
    const next = call<RailgunRecoveryInventory>('nextInventoryFrom', prev, {
      chainId: 31337, journal: [CONFIRMED_LIVE, live(5, 'proving', false)], journalRecordCount: 2, intents: [{ ...PROVING(5) }],
    });
    expect(next.journalCoverage).toBe('lost');
    expect(next.intents).toEqual([R.buildInventory(baseInput({ intents: [spendIntent(5)] })).intents[0]]);
  });

  it('REG-4: unverified inventories and inconsistent bindings are refused', async () => {
    const prev = await verified({ intents: [CONFIRMED_1, spendIntent(5)] });
    const ok = { chainId: 31337, journal: [CONFIRMED_LIVE, live(5, 'submitted', true)], journalRecordCount: 2, intents: [spendIntent(5)] };
    expect(await errReason(() => call('nextInventoryFrom', prev, ok))).toBe('NO_ERROR');
    expect(await errReason(() => call('nextInventoryFrom', R.buildInventory(baseInput()), ok))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_UNVERIFIED');
    expect(await errReason(() => call('nextInventoryFrom', prev, { ...ok, chainId: 1 }))).toBe('MAINNET_REFUSED');
    for (const bad of [null, 'x', { ...ok, chainId: 11155111 }, { ...ok, journalRecordCount: 1 }, { ...ok, journalRecordCount: -1 },
      { ...ok, intents: [spendIntent(5), spendIntent(6)] }, { ...ok, intents: [] }, { ...ok, intents: [spendIntent(5, { state: 'included' })] },
      { ...ok, intents: [spendIntent(5, { chainId: 84532 })] }, { ...ok, intents: [spendIntent(5, { everSubmitted: false, state: 'proving', txHash: null })] },
      { ...ok, journal: [...ok.journal, live(5, 'submitted', true)], journalRecordCount: 3 }, { ...ok, intents: 'x' },
      { ...ok, ownActivity: { firstBlock: 9, lastBlock: 8 } }, { ...ok, ownActivity: 'x' }, { ...ok, lastFullScan: { block: 5, at: 0 } }, { ...ok, lastFullScan: 5 }]) {
      expect(await errReason(() => call('nextInventoryFrom', prev, bad)), JSON.stringify(bad)?.slice(0, 120)).toBe('INVALID_INPUT');
    }
    expect(await errReason(() => call('nextInventoryFrom', prev, { ...ok, journal: 'x' }))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });

  it('REG-4: the README tells integrators to build the next inventory with nextInventoryFrom', () => {
    expect(readme()).toMatch(/`nextInventoryFrom\(previous, update\)`/);
  });
});

// --------------------------------------------------------------------------------------------------------- REG-5

describe('REG-5: a scan lower bound above the plan start has its own detail, and a restore full scan clears it', () => {
  it('REG-5: a receive-only wallet with a creation block and no recorded first activity is told to run a full scan, which then passes', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 100, 200); // the engine wallet was created at the wallet's creation block
    const sessions = new R.InMemoryRestoreSessionStore();
    const inv = await verified({ journalRecordCount: 0, intents: [], chains: [{ chainId: 31337, creationBlock: 100, firstActivityBlock: null, lastFullScanBlock: 200, lastFullScanAt: NOW - 5, lastActivityBlock: null }] });
    const input = await gate(inv, port, sessions, { journalRecordCount: 0 });
    expect(await errDetail(() => R.assertRailgunSpendSafeguards(input))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE/scan-start-above-plan');
    expect(await errDetail(() => R.assertRailgunSpendSafeguards({ ...input, local: { ...input.local, scannedToBlock: null, scannedFromBlock: 0 } })))
      .toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE/scan-missing');
    const active = await verified({ journalRecordCount: 0, intents: [], chains: [{ chainId: 31337, creationBlock: 10, firstActivityBlock: 150, lastFullScanBlock: 140, lastFullScanAt: NOW - 5, lastActivityBlock: 150 }] });
    expect(await errDetail(() => R.assertRailgunSpendSafeguards({ ...input, inventory: active, local: { ...input.local, scannedFromBlock: 0, scannedToBlock: 140 }, headBlock: 140 })))
      .toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE/scan-below-activity');
    // the documented way out: a restore scans from the plan start (the deployment block, 0 on 31337)
    const r = await R.restoreRailgunWallet({ inventory: inv, port, sessions, now: () => port.now, random, minConfirmations: 3, railgunProxies: PROXIES, journal: [] });
    expect(port.scanCalls).toEqual([{ chainId: 31337, fromBlock: 0 }]);
    expect(r.phase).toBe('restored');
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions, { journalRecordCount: 0 })))).toBe('NO_ERROR');
  });

  it('REG-5: the README documents where a first-activity block may come from for received notes', () => {
    expect(readme()).toMatch(/received notes/i);
    expect(readme()).toMatch(/scan-start-above-plan/);
  });
});

// ---------------------------------------------------------------------------------------------------- REG-INFO-3

describe('REG-INFO-3: restore sessions written before R2 are never replayed', () => {
  const head1 = `${R.SESSION_FORMAT_TAG}/v1`;
  const seal = (head: string, body: string): Uint8Array => new TextEncoder().encode(`${head}\n${nodeSha256(`${head}\n${body}`)}\n${body}`);
  const legacyBody = (over: Record<string, unknown> = {}): string => JSON.stringify({
    walletFingerprint: FP, inventorySequence: 3, attemptId: `${'0'.repeat(31)}1`, leaseExpiresAt: 0, phase: 'restored',
    chains: [{ chainId: 31337, startBlock: 10, source: 'creation-block', checkpointBlock: 200, scannedToBlock: 200, scannedAt: NOW - 10 }],
    reconciliations: [{ intentDigest: digestN(5), chainId: 31337, evidence: 'receipt-success', outcome: 'confirmed', block: 150, recommendedState: 'confirmed' }],
    ...over,
  });
  const headerOf = async (sessions: R.RestoreSessionPort): Promise<string> => new TextDecoder().decode((await sessions.get(R.restoreSessionKey(FP)))!.payload).split('\n')[0]!;
  const JOURNAL = [CONFIRMED_LIVE, live(5, 'submitted', true)];

  it('REG-INFO-3: a restored v1 session for the same inventory is re-run under the current rules, not replayed', async () => {
    const { port, sessions, args, chain } = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    port.engineAt(31337, 10, 200);
    chain.receipts.set(txN(5), { status: 'success', blockNumber: 150 }); // no to/input/logs: never bound under R1 rules
    await sessions.putIfAbsent({ key: R.restoreSessionKey(FP), version: 1, payload: seal(head1, legacyBody()) });
    expect(await R.readRestorePhase(sessions, FP)).toBe('restore-required');
    const r = await R.restoreRailgunWallet(await args({ journal: JOURNAL }));
    expect(recOf(r, 5)).toMatchObject({ outcome: 'unresolved', recommendedState: null });
    expect(r.phase).toBe('reconciling');
    expect(port.scanCalls).toEqual([]); // the engine still holds the scanned range: no rescan, only a fresh reconciliation
    expect(await headerOf(sessions)).toBe(`${R.SESSION_FORMAT_TAG}/v2`);
  });

  it('REG-INFO-3: a v1 session still guards rollback and its live lease; a changed scan plan restarts instead of failing', async () => {
    const a = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    await a.sessions.putIfAbsent({ key: R.restoreSessionKey(FP), version: 1, payload: seal(head1, legacyBody({ inventorySequence: 5 })) });
    expect(await errReason(async () => R.restoreRailgunWallet(await a.args({ journal: JOURNAL })))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_ROLLBACK');
    const b = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    await b.sessions.putIfAbsent({ key: R.restoreSessionKey(FP), version: 1, payload: seal(head1, legacyBody({ leaseExpiresAt: NOW + 100, phase: 'balances-unverified', reconciliations: [] })) });
    expect(await errReason(async () => R.restoreRailgunWallet(await b.args({ journal: JOURNAL })))).toBe('JOURNAL_CONFLICT/RESTORE_IN_PROGRESS');
    const c = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    const otherPlan = [{ chainId: 31337, startBlock: 0, source: 'deployment-block', checkpointBlock: 200, scannedToBlock: 200, scannedAt: NOW - 10 }];
    await c.sessions.putIfAbsent({ key: R.restoreSessionKey(FP), version: 1, payload: seal(head1, legacyBody({ chains: otherPlan })) });
    const r = await R.restoreRailgunWallet(await c.args({ journal: JOURNAL }));
    expect(r.chains[0]).toMatchObject({ startBlock: 10, source: 'creation-block' });
    expect(await headerOf(c.sessions)).toBe(`${R.SESSION_FORMAT_TAG}/v2`);
  });

  it('REG-INFO-3: taking over a v1 session resets its phase, so a failure right after never leaves a replayable restored session', async () => {
    const { port, sessions, args } = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    await sessions.putIfAbsent({ key: R.restoreSessionKey(FP), version: 1, payload: seal(head1, legacyBody()) });
    const broken: RailgunRestorePort = Object.assign(Object.create(port) as FakeRestorePort, { readLocalState: () => Promise.reject(new Error('engine db closed')) });
    expect(await errReason(async () => R.restoreRailgunWallet(await args({ journal: JOURNAL, port: broken })))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
    expect(await R.readRestorePhase(sessions, FP)).toBe('restore-required');
    expect(await headerOf(sessions)).toBe(`${R.SESSION_FORMAT_TAG}/v2`);
  });

  it('REG-INFO-3: a session in an unknown later version is SESSION_CORRUPT', async () => {
    const { sessions, args } = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    await sessions.putIfAbsent({ key: R.restoreSessionKey(FP), version: 1, payload: seal(`${R.SESSION_FORMAT_TAG}/v3`, legacyBody()) });
    expect(await errReason(async () => R.restoreRailgunWallet(await args({ journal: JOURNAL })))).toBe('INVALID_INPUT/SESSION_CORRUPT');
    expect(await errReason(() => R.readRestorePhase(sessions, FP))).toBe('INVALID_INPUT/SESSION_CORRUPT');
  });
});

// ------------------------------------------------------------------------------------------------------- DOCS-6

describe('DOCS-6: the README reflects the reverted-replayable abandon (R1-INT-W6-04)', () => {
  it('DOCS-6: a reverted spend points to the provider abandon path instead of a pending owner rule', () => {
    expect(readme()).toMatch(/reverted-replayable/);
    expect(readme()).not.toMatch(/until\s+an owner-approved abandon rule exists/);
  });
});

// -------------------------------------------------------------------------------------------------- R2-ONE-READ

/** Wraps `target` so that every string-keyed property read is counted. */
function counted<T extends object>(target: T): { proxy: T; reads: Map<string, number> } {
  const reads = new Map<string, number>();
  const proxy = new Proxy(target, {
    get(t, k, r) {
      if (typeof k === 'string') reads.set(k, (reads.get(k) ?? 0) + 1);
      return Reflect.get(t, k, r) as unknown;
    },
  });
  return { proxy, reads };
}
const maxReads = (reads: Map<string, number>): [string, number] => [...reads.entries()].reduce((m, e) => (e[1] > m[1] ? e : m), ['', 0]);

describe('R2-ONE-READ: caller objects are read once', () => {
  it('R2-ONE-READ: the spend gate reads each input field once', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const { proxy, reads } = counted(await gate(await verified(), port, new R.InMemoryRestoreSessionStore()));
    R.assertRailgunSpendSafeguards(proxy);
    expect(maxReads(reads)[1], String(maxReads(reads)[0])).toBe(1);
  });

  it('R2-ONE-READ: restore reads each argument once', async () => {
    const { args } = setup();
    const { proxy, reads } = counted(await args({ journal: [CONFIRMED_LIVE] }));
    expect((await R.restoreRailgunWallet(proxy)).phase).toBe('restored');
    expect(maxReads(reads)[1], String(maxReads(reads)[0])).toBe(1);
  });

  it('R2-ONE-READ: nextInventoryFrom reads each update field once', async () => {
    const prev = await verified();
    const { proxy, reads } = counted({ chainId: 31337, journal: [CONFIRMED_LIVE], journalRecordCount: 1, intents: [], ownActivity: null, lastFullScan: null });
    call('nextInventoryFrom', prev, proxy);
    expect(maxReads(reads)[1], String(maxReads(reads)[0])).toBe(1);
  });

  it('R2-ONE-READ: local engine state and journal views keep the values that were validated', () => {
    let n = 0;
    const flipping = { walletLoaded: true, get scannedToBlock() { n += 1; return n === 1 ? 50 : 'later'; }, scannedAt: 100, walletFingerprint: FP, scannedFromBlock: 0 };
    expect(R.checkLocalState(flipping).scannedToBlock).toBe(50);
    let m = 0;
    const view = { intentDigest: digestN(1), state: 'confirmed', get everSubmitted() { m += 1; return m === 1 ? true : 'x'; } };
    expect(R.checkJournalView([view])[0]!.everSubmitted).toBe(true);
  });
});
