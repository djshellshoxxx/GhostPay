// R1 remediation regression tests for work package C (src/recovery). Each test is named with the finding id it covers
// (W6 review: RG-REC-01/03/04/05/06, RG-PRIV-03/04, RG-INFO-01, W6-03, W6-10; extra: W1c D2/D3, W6-04 integration).
// New R1 API is reached through the module namespace so that, run against the pre-R1 sources, each test fails on its own.
// SYNTHETIC data only: local chain 31337 values and the committed anvil capture (unmodified upstream contracts).
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { InMemoryIntentJournal, SettlementGuard, type JournalRecord, type SettlementState } from '@ghostpay/settlement-provider';
import { railgunAbi } from '@ghostpay/external-pools-railgun';
import { decodeFunctionData, keccak256, type Hex } from 'viem';
import * as R from './index.js';
import type { InventoryInput, InventoryIntent, JournalView, VerifiedRailgunInventory } from './inventory.js';
import type { RestoreArgs, RestoreReport, ReceiptEvidence } from './restore.js';
import type { SpendSafeguardInput } from './safeguards.js';
import {
  ADDRESS_A, ADDRESS_B, FakeRestorePort, FakeRestorePortWithShieldLookup, PROXIES, PROXY, TOKEN_ADDR, baseInput, depositIntent, digestN, errReason,
  fingerprintOf, inputN, keccakN, nullifiedLog, shieldLog, shieldReceipt, spendIntent, spendReceipt, txN,
} from './recovery.testutil.js';

const NOW = 1_800_000_500;
const FP = fingerprintOf(ADDRESS_A);
const CONFIRMED_1 = baseInput().intents[0]!;
const api = R as unknown as Record<string, (...a: never[]) => unknown>;
const call = <T>(name: string, ...a: unknown[]): T => {
  const f = api[name];
  if (typeof f !== 'function') throw new Error(`R1 export ${name} is missing`);
  return (f as (...x: unknown[]) => T)(...a);
};

let counter = 0;
const random = (b: Uint8Array): Uint8Array => {
  counter += 1;
  b.fill(0);
  b[15] = counter & 0xff;
  b[14] = (counter >> 8) & 0xff;
  return b;
};
const verified = async (over: Partial<InventoryInput> = {}): Promise<VerifiedRailgunInventory> => R.decodeInventory(await R.encodeInventory(R.buildInventory(baseInput(over))));
const reasonAndMessage = async (f: () => unknown): Promise<{ reason: string; message: string }> => {
  try {
    await f();
  } catch (e) {
    return { reason: (e as { reason?: string }).reason ?? (e as { code?: string }).code ?? 'other', message: (e as Error).message };
  }
  return { reason: 'NO_ERROR', message: '' };
};

function setup(inv: Partial<InventoryInput> = {}, port: FakeRestorePort = new FakeRestorePort()) {
  const sessions = new R.InMemoryRestoreSessionStore();
  let clock = NOW;
  const args = async (over: Partial<RestoreArgs> & Record<string, unknown> = {}): Promise<RestoreArgs> =>
    ({ inventory: await verified(inv), port, sessions, now: () => clock, random, minConfirmations: 3, railgunProxies: PROXIES, ...over });
  return { port, sessions, args, tick: (s: number) => { clock += s; }, chain: port.chains.get(31337)! };
}

/** Spend-gate input built the R1 way: branded confirmation, engine state from the port, live phase. */
async function gate(inventory: VerifiedRailgunInventory, port: FakeRestorePort, sessions: R.RestoreSessionPort, over: Partial<SpendSafeguardInput> & Record<string, unknown> = {}): Promise<SpendSafeguardInput> {
  const conf = await call<Promise<R.MnemonicBackupConfirmation>>('confirmRailgunBackup', { walletFingerprint: inventory.walletFingerprint, port, now: port.now });
  return {
    inventory, chainId: 31337, backupConfirmation: conf, openJournal: [], local: await port.readLocalState(31337), headBlock: port.chains.get(31337)!.head,
    now: port.now, restorePhase: await R.readRestorePhase(sessions, inventory.walletFingerprint), ...over,
  };
}

const recOf = (r: RestoreReport, n: number) => r.reconciliations.find((x) => x.intentDigest === digestN(n));
const PROVING = (n: number): InventoryIntent => ({ intentDigest: digestN(n), chainId: 31337, state: 'proving', everSubmitted: false, txHash: null, nullifiers: [], includedBlock: null });
const live = (n: number, state: SettlementState, everSubmitted: boolean): JournalView => ({ intentDigest: digestN(n), state, everSubmitted });
const CONFIRMED_LIVE = live(1, 'confirmed', true);

// ------------------------------------------------------------------------------------------------------ RG-REC-01

describe('RG-REC-01: never infer not-sent without chain or live-journal evidence', () => {
  it('RG-REC-01: a snapshot taken while proving is not reported not-sent once the journal is lost (realistic variant)', async () => {
    const { port, sessions, args, chain } = setup({ intents: [CONFIRMED_1, PROVING(9)] });
    chain.spent.set(txN(99), 150); // the payment left the device after the snapshot and was mined
    const r = await R.restoreRailgunWallet(await args()); // no journal: it was lost with the browser storage
    expect(recOf(r, 9)).toMatchObject({ evidence: 'journal-missing', outcome: 'unresolved', recommendedState: null });
    expect(r.phase).toBe('reconciling');
    expect(r.unresolved).toContain(digestN(9));
    expect(r.nextInventory).toBeNull();
    const inv = await verified({ intents: [CONFIRMED_1, PROVING(9)] });
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions)))).toMatch(/^RECOVERY_SAFEGUARD_UNMET\/(INVENTORY_INCOMPLETE|RESTORE_REQUIRED)$/);
  });

  it('RG-REC-01: an intent with tx hash and nullifiers is checked on chain whatever its snapshot state (F1a input)', async () => {
    const PROVED: InventoryIntent = { ...spendIntent(9), state: 'proved', everSubmitted: false, txHash: txN(9), nullifiers: [{ treeNumber: 0, nullifier: txN(99) }] };
    const { args, chain } = setup({ intents: [CONFIRMED_1, PROVED] });
    chain.spent.set(txN(99), 150);
    chain.receipts.set(txN(9), spendReceipt('success', 150, 9, [txN(99)]));
    const r = await R.restoreRailgunWallet(await args());
    expect(recOf(r, 9)).toMatchObject({ evidence: 'receipt-success', outcome: 'confirmed', block: 150, recommendedState: 'confirmed' });
    expect(r.phase).toBe('restored');
    expect(r.nextInventory!.intents.find((i) => i.intentDigest === digestN(9))).toMatchObject({ state: 'confirmed', everSubmitted: true, includedBlock: 150 });
  });

  it('RG-REC-01: not-sent needs the live journal to still hold the intent before submission', async () => {
    const a = setup({ intents: [CONFIRMED_1, PROVING(9)] });
    const ra = await R.restoreRailgunWallet(await a.args({ journal: [CONFIRMED_LIVE, live(9, 'proving', false)] }));
    expect(recOf(ra, 9)).toEqual({ intentDigest: digestN(9), chainId: 31337, evidence: 'write-ahead-not-submitted', outcome: 'not-sent', block: null, recommendedState: 'abandoned' });
    expect(ra.phase).toBe('restored');
    expect(ra.nextInventory).toMatchObject({ journalCoverage: 'complete' });
    // the live journal moved on (submitted after the snapshot): the snapshot state is no evidence
    const b = setup({ intents: [CONFIRMED_1, PROVING(9)] });
    const rb = await R.restoreRailgunWallet(await b.args({ journal: [CONFIRMED_LIVE, live(9, 'submitted', true)] }));
    expect(recOf(rb, 9)).toMatchObject({ outcome: 'unresolved', recommendedState: null });
    expect(rb.phase).toBe('reconciling');
    // a live journal that contradicts the inventory (pre-submission while the inventory saw it submitted) is a conflict
    const c = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    const rc = await R.restoreRailgunWallet(await c.args({ journal: [CONFIRMED_LIVE, live(5, 'proving', false)] }));
    expect(recOf(rc, 5)).toMatchObject({ outcome: 'conflict', recommendedState: null });
  });

  it('RG-REC-01: restore keeps journal coverage complete only when the live journal covers the inventory', async () => {
    const coverage = async (over: Partial<InventoryInput>, journal: readonly JournalView[] | undefined): Promise<unknown> => {
      const s = setup(over);
      const r = await R.restoreRailgunWallet(await s.args(journal === undefined ? {} : { journal }));
      expect(r.phase).toBe('restored');
      expect((r as unknown as { journalCoverage: string }).journalCoverage).toBe(r.nextInventory!.journalCoverage);
      return r.nextInventory!.journalCoverage;
    };
    expect(await coverage({}, undefined)).toBe('lost'); // journal not given: lost with the storage
    expect(await coverage({}, [])).toBe('lost'); // a new, empty journal does not know the inventory's intents
    expect(await coverage({}, [CONFIRMED_LIVE])).toBe('complete');
    expect(await coverage({ journalRecordCount: 3 }, [CONFIRMED_LIVE])).toBe('lost'); // fewer records than when written
    expect(await coverage({ journalRecordCount: 3 }, [CONFIRMED_LIVE, live(2, 'failed', true), live(3, 'expired', false)])).toBe('complete');
    expect(await coverage({ journalCoverage: 'lost' }, [CONFIRMED_LIVE])).toBe('lost'); // lost is sticky
    const s = setup({ journalRecordCount: 1 });
    const r = await R.restoreRailgunWallet(await s.args({ journal: [CONFIRMED_LIVE, live(2, 'failed', true)] }));
    expect(r.nextInventory).toMatchObject({ journalRecordCount: 2 });
  });

  it('RG-REC-01: a journal record that may be on chain but is missing from the inventory keeps restore unfinished', async () => {
    const { args } = setup();
    const r = await R.restoreRailgunWallet(await args({ journal: [CONFIRMED_LIVE, live(77, 'submitted', true)] }));
    expect(r.phase).toBe('reconciling');
    expect(r.unresolved).toContain(digestN(77));
  });

  it('RG-REC-01: the spend gate cross-checks inventory and open journal in both directions (README rule)', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const sessions = new R.InMemoryRestoreSessionStore();
    const inv = await verified({ intents: [CONFIRMED_1, PROVING(9)] });
    // inventory intent unknown to the journal (journal lost or replaced)
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions)))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions, { openJournal: [live(9, 'proving', false)] })))).toBe('NO_ERROR');
    // journal intent that may be on chain unknown to the inventory
    const base = await verified();
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(base, port, sessions, { openJournal: [live(77, 'submitted', true)] })))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    const c = R.checkInventoryCompleteness(inv, { journal: [] }) as unknown as { unknownToJournal: readonly string[]; complete: boolean };
    expect(c.unknownToJournal).toEqual([digestN(9)]);
    expect(c.complete).toBe(false);
  });

  it('RG-REC-01: the spend gate refuses a journal holding fewer records than the inventory recorded', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const sessions = new R.InMemoryRestoreSessionStore();
    const inv = await verified({ journalRecordCount: 4 });
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions)))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions, { journalRecordCount: 3 })))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions, { journalRecordCount: 4 })))).toBe('NO_ERROR');
  });

  it('RG-REC-01 (ACCEPTED-RESIDUAL): an older inventory is detected only while the restore session store survives', async () => {
    const a = setup({ sequence: 9 });
    await R.restoreRailgunWallet(await a.args({ journal: [CONFIRMED_LIVE] }));
    expect(await errReason(async () => R.restoreRailgunWallet({ ...(await a.args()), inventory: await verified({ sequence: 8 }) }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_ROLLBACK');
    // after the session store is lost as well, nothing local can tell an old export from the latest (no remote counter)
    const b = setup({ sequence: 8 });
    expect((await R.restoreRailgunWallet(await b.args({ journal: [CONFIRMED_LIVE] }))).phase).toBe('restored');
  });
});

// ------------------------------------------------------------------------------------------------------ RG-REC-03

describe('RG-REC-03: identity checks are verified, not asserted by the caller', () => {
  it('RG-REC-03: a self-made backup confirmation is refused; confirmRailgunBackup, restore and decode produce accepted ones', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const sessions = new R.InMemoryRestoreSessionStore();
    const inv = await verified();
    const ok = await gate(inv, port, sessions);
    const plain = { walletFingerprint: FP, method: 'seed-reentry-fingerprint-match' as const, confirmedAt: 1 };
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: plain }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: { ...ok.backupConfirmation! } }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await errReason(() => R.assertRailgunSpendSafeguards(ok))).toBe('NO_ERROR');
    expect(call<boolean>('isVerifiedBackupConfirmation', ok.backupConfirmation)).toBe(true);
    expect(call<boolean>('isVerifiedBackupConfirmation', plain)).toBe(false);
    // persisted through the encrypted store: decode brands it again
    const bytes = await call<Promise<Uint8Array>>('encodeBackupConfirmation', ok.backupConfirmation);
    const back = await call<Promise<R.MnemonicBackupConfirmation>>('decodeBackupConfirmation', bytes);
    expect(back).toEqual(ok.backupConfirmation);
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: back }))).toBe('NO_ERROR');
    // restore re-derives the wallet, so its report carries one
    const s = setup();
    const r = await R.restoreRailgunWallet(await s.args({ journal: [CONFIRMED_LIVE] }));
    const fromRestore = (r as unknown as { backupConfirmation: R.MnemonicBackupConfirmation }).backupConfirmation;
    expect(call<boolean>('isVerifiedBackupConfirmation', fromRestore)).toBe(true);
    expect(fromRestore).toMatchObject({ walletFingerprint: FP, method: 'seed-reentry-fingerprint-match', confirmedAt: NOW });
  });

  it('RG-REC-03: confirmRailgunBackup derives through the port and refuses another wallet; encoding refuses unbranded input', async () => {
    const port = new FakeRestorePort();
    port.address = ADDRESS_B;
    expect(await errReason(() => call('confirmRailgunBackup', { walletFingerprint: FP, port, now: NOW }))).toBe('RECOVERY_SAFEGUARD_UNMET/WRONG_CREDENTIALS');
    port.deriveThrows = true;
    expect(await errReason(() => call('confirmRailgunBackup', { walletFingerprint: FP, port, now: NOW }))).toBe('RECOVERY_SAFEGUARD_UNMET/DERIVATION_FAILED');
    port.deriveThrows = false;
    port.address = ADDRESS_A;
    expect(await errReason(() => call('confirmRailgunBackup', { walletFingerprint: FP, port, now: NOW, subtle: null }))).toBe('RUNTIME_UNSUPPORTED/DIGEST_UNAVAILABLE');
    for (const bad of [{ walletFingerprint: 'x', port, now: NOW }, { walletFingerprint: FP, port: null, now: NOW }, { walletFingerprint: FP, port, now: 0 }, null]) {
      expect(await errReason(() => call('confirmRailgunBackup', bad))).toBe('INVALID_INPUT');
    }
    expect(await errReason(() => call('encodeBackupConfirmation', { walletFingerprint: FP, method: 'seed-reentry-fingerprint-match', confirmedAt: 1 }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    const good = await call<Promise<Uint8Array>>('encodeBackupConfirmation', await call('confirmRailgunBackup', { walletFingerprint: FP, port, now: NOW }));
    const t = new TextDecoder().decode(good);
    expect(t.split('\n')[0]).toBe('ghostpay.railgun-backup-confirmation/v1');
    expect(await errReason(() => call('decodeBackupConfirmation', new TextEncoder().encode(t.replace(`"confirmedAt":${String(NOW)}`, '"confirmedAt":1'))))).toBe('INVALID_INPUT/INVENTORY_INTEGRITY');
    expect(await errReason(() => call('decodeBackupConfirmation', new TextEncoder().encode('garbage')))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });

  it('RG-REC-03: the spend gate refuses engine state that does not name this wallet', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const sessions = new R.InMemoryRestoreSessionStore();
    const ok = await gate(await verified(), port, sessions);
    const anonymous: R.LocalEngineState = { walletLoaded: true, scannedToBlock: ok.local.scannedToBlock, scannedAt: ok.local.scannedAt, scannedFromBlock: 10 };
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, local: anonymous }))).toBe('RECOVERY_SAFEGUARD_UNMET/ENGINE_WALLET_MISMATCH');
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, local: { ...ok.local, walletFingerprint: fingerprintOf(ADDRESS_B) } }))).toBe('RECOVERY_SAFEGUARD_UNMET/ENGINE_WALLET_MISMATCH');
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, local: { ...ok.local, walletFingerprint: 'sha256:xyz' } }))).toBe('INVALID_INPUT');
  });

  it('RG-REC-03: restore does not count an engine that holds another wallet', async () => {
    const s = setup();
    const real = s.port.scan.bind(s.port);
    s.port.scan = async (c, f, cp) => {
      const out = await real(c, f, cp);
      s.port.engineAt(c, f, out, ADDRESS_B); // the engine ended up loading a different wallet
      return out;
    };
    expect(await errReason(async () => R.restoreRailgunWallet(await s.args()))).toBe('RECOVERY_SAFEGUARD_UNMET/ENGINE_WALLET_MISMATCH');
    // after a finished restore, an engine now holding another wallet is not "still restored": it is rescanned
    const t = setup();
    await R.restoreRailgunWallet(await t.args());
    t.port.engineAt(31337, 10, 200, ADDRESS_B);
    const again = await R.restoreRailgunWallet(await t.args());
    expect(again.phase).toBe('restored');
    expect(t.port.scanCalls).toHaveLength(2);
    // an adapter that does not report the engine wallet never reaches restored
    const u = setup();
    u.port.reportsR1Fields = false;
    expect(await errReason(async () => R.restoreRailgunWallet(await u.args()))).toBe('RECOVERY_SAFEGUARD_UNMET/ENGINE_WALLET_MISMATCH');
  });

  it('RG-REC-03: an optional maximum backup-confirmation age is enforced', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const sessions = new R.InMemoryRestoreSessionStore();
    const ok = await gate(await verified(), port, sessions, {});
    const old = await call<Promise<R.MnemonicBackupConfirmation>>('confirmRailgunBackup', { walletFingerprint: FP, port, now: NOW - 100 });
    const policy = (maxBackupAgeSeconds: number) => ({ ...R.DEFAULT_SPEND_SAFEGUARD_POLICY, maxBackupAgeSeconds });
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: old, policy: policy(50) }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: old, policy: policy(100) }))).toBe('NO_ERROR');
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: old }))).toBe('NO_ERROR');
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, policy: policy(0) }))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------- RG-REC-04 / D2

describe('RG-REC-04 / W1c D2: the scan lower bound is verified', () => {
  const chain = (over: Record<string, unknown>) => ({ chains: [{ chainId: 31337, creationBlock: 300, firstActivityBlock: null, lastFullScanBlock: 520, lastFullScanAt: 1_800_000_000, lastActivityBlock: 500, ...over }] });

  it('RG-REC-04: a creation block after an included intent falls back to the deployment block (F3a)', () => {
    const inv = R.buildInventory(baseInput({ ...chain({ firstActivityBlock: 400 }), intents: [{ ...CONFIRMED_1, includedBlock: 120 }] }));
    const c = R.checkInventoryCompleteness(inv, { journal: [CONFIRMED_LIVE] });
    expect(c.scanPlan[0]).toMatchObject({ startBlock: 0, source: 'deployment-block' });
    expect(c.flags).toEqual([{ chainId: 31337, flag: 'creation-block-after-activity' }]);
    expect(call<number | null>('effectiveFirstActivity', inv, 31337)).toBe(120);
  });

  it('D2: without a recorded first-activity block the creation block is not trusted', () => {
    const inv = R.buildInventory(baseInput({ ...chain({}), intents: [{ ...CONFIRMED_1, includedBlock: 400 }] }));
    const c = R.checkInventoryCompleteness(inv, { journal: [CONFIRMED_LIVE] });
    expect(c.scanPlan[0]).toMatchObject({ startBlock: 0, source: 'deployment-block' });
    expect(c.flags).toEqual([{ chainId: 31337, flag: 'first-activity-unknown' }]);
    // recorded and consistent: the creation block is used
    const ok = R.buildInventory(baseInput({ ...chain({ firstActivityBlock: 310 }), intents: [{ ...CONFIRMED_1, includedBlock: 400 }] }));
    expect(R.checkInventoryCompleteness(ok, { journal: [CONFIRMED_LIVE] }).scanPlan[0]).toMatchObject({ startBlock: 300, source: 'creation-block' });
    // first activity after last activity is malformed
    expect(() => R.buildInventory(baseInput({ ...chain({ firstActivityBlock: 501 }), intents: [] }))).toThrow(R.RailgunRecoveryError);
  });

  it('RG-REC-04: a restore whose engine was re-created above the plan start is rescanned, not reported restored (F3b)', async () => {
    const s = setup();
    await R.restoreRailgunWallet(await s.args());
    s.port.engine.clear();
    s.port.engineAt(31337, 190, 200); // the app re-created the wallet at block 190 and synced 190..200 itself
    const r = await R.restoreRailgunWallet(await s.args());
    expect(r.phase).toBe('restored');
    expect(s.port.scanCalls.map((c) => c.fromBlock)).toEqual([10, 10]);
    expect(await s.port.readLocalState(31337)).toMatchObject({ scannedFromBlock: 10 });
  });

  it('RG-REC-04: restore refuses a scan whose engine-reported lower bound is above the plan start', async () => {
    const s = setup();
    const real = s.port.scan.bind(s.port);
    s.port.scan = async (c, f, cp) => {
      const out = await real(c, f, cp);
      s.port.engineAt(c, 50, out); // the engine says it only decrypted from block 50
      return out;
    };
    expect(await errReason(async () => R.restoreRailgunWallet(await s.args()))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
  });

  it('RG-REC-04: the spend gate refuses a scan lower bound that is missing or above the plan start', async () => {
    const port = new FakeRestorePort();
    const sessions = new R.InMemoryRestoreSessionStore();
    const inv = await verified();
    for (const [from, want] of [[10, 'NO_ERROR'], [0, 'NO_ERROR'], [11, 'RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE']] as const) {
      port.engineAt(31337, from, 200);
      expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions))), String(from)).toBe(want);
    }
    port.engineAt(31337, 10, 200);
    const ok = await gate(inv, port, sessions);
    const noLower: R.LocalEngineState = { walletLoaded: true, scannedToBlock: ok.local.scannedToBlock, scannedAt: ok.local.scannedAt, walletFingerprint: FP };
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, local: noLower }))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, local: { ...ok.local, scannedFromBlock: 201 } }))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------------ RG-REC-05

describe('RG-REC-05: recommended states are applied through the A lifecycle helper', () => {
  const payload = new Uint8Array([7]);
  const ABANDON = { chainId: 31337, operation: 'private-transfer' as const, submittedAtBlock: 100, checkedAtBlock: 110, minConfirmations: 3, receiptFound: false as const, nullifiersUnspent: true as const, userAcknowledged: true as const };

  async function journalAt(guard: SettlementGuard, n: number, state: 'proving' | 'submitted' | 'included' | 'watched'): Promise<JournalRecord> {
    let r = await guard.acquire(digestN(n), payload);
    r = await guard.advance(digestN(n), r.version, 'proving', payload);
    if (state === 'proving') return r;
    r = await guard.advance(digestN(n), r.version, 'proved', payload);
    r = await guard.advance(digestN(n), r.version, 'submitted', payload);
    if (state === 'included') r = await guard.advance(digestN(n), r.version, 'included', payload, { reconciled: true });
    if (state === 'watched') r = await guard.advance(digestN(n), r.version, 'abandoned', payload, { reconciled: true, abandonEvidence: ABANDON });
    return r;
  }

  it('RG-REC-05: every recommendedState restore produces is applied on a real InMemoryIntentJournal', async () => {
    const guard = new SettlementGuard(new InMemoryIntentJournal());
    const records = new Map<number, JournalRecord>([
      [5, await journalAt(guard, 5, 'submitted')], // bound success, final -> confirmed (submitted -> included -> confirmed)
      [6, await journalAt(guard, 6, 'submitted')], // bound success, not final -> included
      [7, await journalAt(guard, 7, 'included')], // bound success, final -> confirmed from included
      [8, await journalAt(guard, 8, 'submitted')], // own reverted deposit, final -> failed
      [9, await journalAt(guard, 9, 'proving')], // live journal before submission -> abandoned
      [10, await journalAt(guard, 10, 'watched')], // abandoned after submission, landed late -> confirmed
    ]);
    const intents: InventoryIntent[] = [
      spendIntent(5), spendIntent(6), spendIntent(7, { state: 'included' }), depositIntent(8), PROVING(9), spendIntent(10, { state: 'abandoned' }),
    ];
    // the port has the Shield lookup: without it nobody looked for a second copy, and the deposit stays open (R3SR-V2-03)
    const s = setup({ intents }, new FakeRestorePortWithShieldLookup());
    s.chain.head = 200;
    for (const n of [5, 7, 10]) {
      s.chain.receipts.set(txN(n), spendReceipt('success', 150, n, [txN(n * 11)]));
      s.chain.spent.set(txN(n * 11), 150);
    }
    s.chain.receipts.set(txN(6), spendReceipt('success', 199, 6, [txN(66)]));
    s.chain.spent.set(txN(66), 199);
    s.chain.receipts.set(txN(8), shieldReceipt('reverted', 150, 8, txN(8 * 13)));
    const journal = [...records.values()].map((r) => ({ intentDigest: r.intentDigest, state: r.state, everSubmitted: r.everSubmitted }));
    const r = await R.restoreRailgunWallet(await s.args({ journal }));
    const want: Record<number, SettlementState> = { 5: 'confirmed', 6: 'included', 7: 'confirmed', 8: 'failed', 9: 'abandoned', 10: 'confirmed' };
    for (const [n, state] of Object.entries(want)) {
      const rec = recOf(r, Number(n))!;
      expect(rec.recommendedState, n).toBe(state);
      const before = records.get(Number(n))!;
      const after = await call<Promise<JournalRecord>>('applyReconciliation', guard, before, rec);
      expect(after.state, n).toBe(state);
      expect(after.payload).toEqual(payload);
      // applying the same reconciliation again is a no-op
      const again = await call<Promise<JournalRecord>>('applyReconciliation', guard, after, rec);
      expect(again.version, n).toBe(after.version);
    }
    expect((await guard.open()).filter((o) => ['submitted', 'included'].includes(o.record.state)).map((o) => o.record.intentDigest)).toEqual([digestN(6)]);
  });

  it('RG-REC-05: applyReconciliation refuses another intent, leaves null recommendations alone, and fails closed on impossible moves', async () => {
    const guard = new SettlementGuard(new InMemoryIntentJournal());
    const rec5 = await journalAt(guard, 5, 'submitted');
    const none = { intentDigest: digestN(5), chainId: 31337, evidence: 'not-found', outcome: 'unresolved', block: null, recommendedState: null };
    expect(await call<Promise<JournalRecord>>('applyReconciliation', guard, rec5, none)).toEqual(rec5);
    expect(await errReason(() => call('applyReconciliation', guard, rec5, { ...none, intentDigest: digestN(6), recommendedState: 'confirmed' }))).toBe('INVALID_INPUT');
    // a submitted record is never abandoned by a reconciliation (abandoning needs evidence and user consent)
    expect(await errReason(() => call('applyReconciliation', guard, rec5, { ...none, outcome: 'not-sent', recommendedState: 'abandoned' }))).toBe('RECONCILIATION_REQUIRED');
    expect(await errReason(() => call('applyReconciliation', guard, rec5, { ...none, outcome: 'confirmed', recommendedState: 'draft' }))).toBe('ILLEGAL_TRANSITION');
    expect(await errReason(() => call('applyReconciliation', guard, null, none))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------- RG-REC-06 / D3

const CAPTURE = JSON.parse(readFileSync(new URL('../fixtures/anvil-capture.json', import.meta.url), 'utf8')) as {
  shield: { transaction: { to: string; data: string }; receipt: { transactionHash: string; status: number; to: string; blockNumber: number; logs: { address: string; topics: string[]; data: string }[] } };
  transfer: { transaction: { to: string; data: string }; nullifiers: string[]; receipt: { transactionHash: string; status: number; to: string; blockNumber: number; logs: { address: string; topics: string[]; data: string }[] } };
};
const capturedEvidence = (rc: typeof CAPTURE.shield.receipt, input: string): ReceiptEvidence =>
  ({ status: rc.status === 1 ? 'success' : 'reverted', blockNumber: rc.blockNumber, to: rc.to, input, logs: rc.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data })) });

describe('RG-REC-06 / W1c D3: deposits are attributed only to their own proxy receipt and Shield event', () => {
  it('RG-REC-06: a submitted deposit without a tx hash does not block the scan (view restore) but keeps spending blocked (F7a)', async () => {
    const dep = depositIntent(7, { txHash: null });
    const s = setup({ intents: [CONFIRMED_1, dep] });
    const r = await R.restoreRailgunWallet(await s.args({ journal: [CONFIRMED_LIVE, live(7, 'submitted', true)] }));
    expect(s.port.scanCalls).toHaveLength(1);
    expect(r.chains[0]).toMatchObject({ scannedToBlock: 200 });
    expect(recOf(r, 7)).toMatchObject({ outcome: 'unresolved', recommendedState: null });
    expect(r.phase).toBe('reconciling');
    const inv = await verified({ intents: [CONFIRMED_1, dep] });
    expect(await errReason(async () => R.assertRailgunSpendSafeguards(await gate(inv, s.port, s.sessions, { openJournal: [live(7, 'submitted', true)] })))).toMatch(/^RECOVERY_SAFEGUARD_UNMET\//);
  });

  it('RG-REC-06: an unrelated successful receipt (the approve transaction) does not confirm a deposit (F7b)', async () => {
    const s = setup({ intents: [CONFIRMED_1, depositIntent(8)] });
    s.chain.receipts.set(txN(8), shieldReceipt('success', 150, 1008, txN(8 * 13), { to: TOKEN_ADDR, logs: [] })); // approve(): to = token
    const r = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r, 8)).toMatchObject({ evidence: 'receipt-unbound', outcome: 'unresolved', recommendedState: null });
    // the deposit's own calldata on the proxy, but its Shield event carries another note public key: contradictory
    // evidence (the inventory npk disagrees with the transaction), never a confirmation
    const t = setup({ intents: [CONFIRMED_1, depositIntent(8)] });
    t.chain.receipts.set(txN(8), shieldReceipt('success', 150, 8, txN(4242)));
    expect(recOf(await R.restoreRailgunWallet(await t.args()), 8)).toMatchObject({ evidence: 'receipt-success', outcome: 'conflict', recommendedState: null });
    // its own receipt (proxy, own calldata, own npk) confirms it
    const u = setup({ intents: [CONFIRMED_1, depositIntent(8)] });
    u.chain.receipts.set(txN(8), shieldReceipt('success', 150, 8, txN(8 * 13)));
    expect(recOf(await R.restoreRailgunWallet(await u.args()), 8)).toMatchObject({ evidence: 'receipt-success', outcome: 'confirmed', recommendedState: 'confirmed' });
  });

  it('D3: the real captured shield receipt confirms its deposit, and only with the matching npk, calldata and proxy', async () => {
    const data = CAPTURE.shield.transaction.data as Hex;
    const decoded = decodeFunctionData({ abi: railgunAbi, data }) as unknown as { args: [readonly { preimage: { npk: string } }[]] };
    const npk = decoded.args[0][0]!.preimage.npk.toLowerCase();
    const hash = CAPTURE.shield.receipt.transactionHash.toLowerCase();
    const dep = depositIntent(8, { txHash: hash, txKeccak: [keccak256(data)], npk });
    const run = async (intent: InventoryIntent, proxies = PROXIES): Promise<unknown> => {
      const s = setup({ intents: [CONFIRMED_1, intent] });
      s.chain.receipts.set(hash, capturedEvidence(CAPTURE.shield.receipt, data));
      return recOf(await R.restoreRailgunWallet(await s.args({ railgunProxies: proxies })), 8);
    };
    expect(await run(dep)).toMatchObject({ evidence: 'receipt-success', outcome: 'confirmed', block: CAPTURE.shield.receipt.blockNumber, recommendedState: 'confirmed' });
    expect(await run({ ...dep, npk: txN(1) })).toMatchObject({ outcome: 'conflict', recommendedState: null });
    expect(await run({ ...dep, txKeccak: [keccakN(1)] })).toMatchObject({ outcome: 'unresolved', evidence: 'receipt-unbound' });
    expect(await run(dep, { 31337: TOKEN_ADDR })).toMatchObject({ outcome: 'unresolved', evidence: 'receipt-unbound' });
    expect(await run(dep, {})).toMatchObject({ outcome: 'unresolved', evidence: 'receipt-unbound' });
  });

  it('D3: the real captured transfer receipt binds through its Nullified event', async () => {
    const data = CAPTURE.transfer.transaction.data as Hex;
    const hash = CAPTURE.transfer.receipt.transactionHash.toLowerCase();
    const nullifiers = CAPTURE.transfer.nullifiers.map((n) => ({ treeNumber: 0, nullifier: n.toLowerCase() }));
    const intent = spendIntent(5, { txHash: hash, txKeccak: [keccak256(data)], nullifiers });
    const s = setup({ intents: [CONFIRMED_1, intent] });
    s.chain.receipts.set(hash, capturedEvidence(CAPTURE.transfer.receipt, data));
    for (const n of nullifiers) s.chain.spent.set(n.nullifier, CAPTURE.transfer.receipt.blockNumber);
    expect(recOf(await R.restoreRailgunWallet(await s.args()), 5)).toMatchObject({ evidence: 'receipt-success', outcome: 'confirmed', block: CAPTURE.transfer.receipt.blockNumber });
    // a nullifier the event does not carry: not this intent's effect
    const t = setup({ intents: [CONFIRMED_1, { ...intent, nullifiers: [...nullifiers, { treeNumber: 0, nullifier: txN(4) }] }] });
    t.chain.receipts.set(hash, capturedEvidence(CAPTURE.transfer.receipt, data));
    for (const n of [...nullifiers.map((x) => x.nullifier), txN(4)]) t.chain.spent.set(n, CAPTURE.transfer.receipt.blockNumber);
    expect(recOf(await R.restoreRailgunWallet(await t.args()), 5)).toMatchObject({ outcome: 'conflict' });
  });

  it('D3: receipt evidence without target, calldata or logs (an adapter written before R1) is never attributed', async () => {
    for (const over of [{ to: undefined }, { input: undefined }, { logs: undefined }, { to: null }]) {
      const s = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
      s.chain.receipts.set(txN(5), { ...spendReceipt('success', 150, 5, [txN(55)]), ...over } as ReceiptEvidence);
      s.chain.spent.set(txN(55), 150);
      expect(recOf(await R.restoreRailgunWallet(await s.args()), 5), JSON.stringify(over)).toMatchObject({ outcome: 'unresolved', recommendedState: null });
    }
    const legacy = setup({ intents: [CONFIRMED_1, spendIntent(5, { txKeccak: [] })] }); // inventory written without tx digests
    legacy.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)]));
    legacy.chain.spent.set(txN(55), 150);
    // its nullifiers are spent, but no transaction is bound to the intent: never final
    expect(recOf(await R.restoreRailgunWallet(await legacy.args()), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'unresolved', recommendedState: null });
    const legacyDeposit = setup({ intents: [CONFIRMED_1, depositIntent(8, { txKeccak: [] })] });
    legacyDeposit.chain.receipts.set(txN(8), shieldReceipt('success', 150, 8, txN(8 * 13)));
    expect(recOf(await R.restoreRailgunWallet(await legacyDeposit.args()), 8)).toMatchObject({ evidence: 'receipt-unbound', outcome: 'unresolved' });
  });

  it('D3: malformed receipt fields from the port are a chain read failure', async () => {
    for (const bad of [{ to: 'proxy' }, { input: '0xabc' }, { input: 42 }, { logs: 'x' }, { logs: [{ address: PROXY, topics: 'x', data: '0x' }] },
      { logs: [{ address: PROXY, topics: [txN(1), txN(2), txN(3), txN(4), txN(5)], data: '0x' }] }, { logs: [{ address: 'x', topics: [], data: '0x' }] }, { logs: [{ address: PROXY, topics: [], data: '0x1' }] }]) {
      const s = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
      s.chain.receipts.set(txN(5), { ...spendReceipt('success', 150, 5, [txN(55)]), ...bad } as unknown as ReceiptEvidence);
      expect(await errReason(async () => R.restoreRailgunWallet(await s.args())), JSON.stringify(bad)).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
    }
  });

  it('RG-REC-06: a deposit recorded without a tx hash is found through the optional Shield lookup', async () => {
    const port = new FakeRestorePortWithShieldLookup();
    const s = setup({ intents: [CONFIRMED_1, depositIntent(7, { txHash: null })] }, port);
    s.chain.shields.set(txN(7 * 13), txN(70));
    s.chain.receipts.set(txN(70), shieldReceipt('success', 150, 7, txN(7 * 13)));
    const r = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r, 7)).toMatchObject({ evidence: 'shield-event', outcome: 'confirmed', recommendedState: 'confirmed', block: 150 });
    expect(port.shieldLookups).toEqual([{ chainId: 31337, npk: txN(7 * 13), fromBlock: 10 }]);
    // a lookup answer that is not the deposit's own transaction is not attributed
    const p2 = new FakeRestorePortWithShieldLookup();
    const t = setup({ intents: [CONFIRMED_1, depositIntent(7, { txHash: null })] }, p2);
    t.chain.shields.set(txN(7 * 13), txN(71));
    t.chain.receipts.set(txN(71), shieldReceipt('success', 150, 99, txN(7 * 13)));
    expect(recOf(await R.restoreRailgunWallet(await t.args()), 7)).toMatchObject({ outcome: 'unresolved' });
    p2.findShieldTransaction = () => Promise.resolve('nope' as never);
    expect(await errReason(async () => R.restoreRailgunWallet(await setup({ intents: [CONFIRMED_1, depositIntent(7, { txHash: null })] }, p2).args()))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
  });
});

// --------------------------------------------------------------------------------------------- W6-03 (restore side)

describe('W6-03: receipts and spent nullifiers are attributed only through a bound transaction', () => {
  it('W6-03: a foreign reverted receipt is not attributed to the intent and never yields failed', async () => {
    const s = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    s.chain.receipts.set(txN(5), spendReceipt('reverted', 150, 777, [])); // a broadcaster reported someone else's reverted tx
    s.chain.head = 10_000;
    const r = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r, 5)).toMatchObject({ evidence: 'receipt-unbound', outcome: 'unresolved', recommendedState: null });
    const d = setup({ intents: [CONFIRMED_1, depositIntent(8)] });
    d.chain.receipts.set(txN(8), shieldReceipt('reverted', 150, 777, txN(1)));
    d.chain.head = 10_000;
    expect(recOf(await R.restoreRailgunWallet(await d.args()), 8)).toMatchObject({ outcome: 'unresolved', recommendedState: null });
  });

  it('W6-03: the intent\'s own reverted spend stays unresolved while its nullifiers are unspent (replayable proof); a later replay confirms it', async () => {
    const s = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    s.chain.receipts.set(txN(5), spendReceipt('reverted', 150, 5, []));
    s.chain.head = 10_000;
    const r1 = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r1, 5)).toMatchObject({ evidence: 'receipt-reverted', outcome: 'unresolved', recommendedState: null });
    expect(r1.phase).toBe('reconciling');
    // the broadcaster replays the same calldata later
    s.chain.spent.set(txN(55), 9_000);
    s.chain.spentBy.set(txN(55), txN(500));
    s.chain.receipts.set(txN(500), spendReceipt('success', 9_000, 5, [txN(55)]));
    const r2 = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r2, 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'confirmed', block: 9_000, recommendedState: 'confirmed' });
  });

  it('W6-03: spent nullifiers are not counted as this intent\'s inclusion without a bound transaction', async () => {
    const s = setup({ intents: [CONFIRMED_1, spendIntent(5, { txHash: null })] });
    s.chain.spent.set(txN(55), 160);
    expect(recOf(await R.restoreRailgunWallet(await s.args()), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'unresolved', recommendedState: null });
    // spent by a known transaction that is not this intent's calldata (for example a retry using the same notes)
    const t = setup({ intents: [CONFIRMED_1, spendIntent(5, { txHash: null })] });
    t.chain.spent.set(txN(55), 160);
    t.chain.spentBy.set(txN(55), txN(600));
    t.chain.receipts.set(txN(600), spendReceipt('success', 160, 600, [txN(55)]));
    expect(recOf(await R.restoreRailgunWallet(await t.args()), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'conflict', recommendedState: null });
    // relayed submission: the spending transaction is this intent's own calldata
    const u = setup({ intents: [CONFIRMED_1, spendIntent(5, { txHash: null })] });
    u.chain.spent.set(txN(55), 160);
    u.chain.spentBy.set(txN(55), txN(601));
    u.chain.receipts.set(txN(601), spendReceipt('success', 160, 5, [txN(55)]));
    expect(recOf(await R.restoreRailgunWallet(await u.args()), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'confirmed', block: 160 });
  });

  it('W6-03: a deposit\'s own reverted shield is failed only at the finality depth', async () => {
    // the port has the Shield lookup: without it nobody looked for a second copy, and the deposit stays open (R3SR-V2-03)
    const s = setup({ intents: [CONFIRMED_1, depositIntent(8)] }, new FakeRestorePortWithShieldLookup());
    s.chain.receipts.set(txN(8), shieldReceipt('reverted', 199, 8, txN(8 * 13)));
    const r1 = await R.restoreRailgunWallet(await s.args());
    expect(recOf(r1, 8)).toMatchObject({ evidence: 'receipt-reverted', outcome: 'unresolved', recommendedState: null });
    s.chain.head = 201;
    expect(recOf(await R.restoreRailgunWallet(await s.args()), 8)).toMatchObject({ evidence: 'receipt-reverted', outcome: 'failed', recommendedState: 'failed' });
  });

  it('W6-03 property: restore never reports not-sent, failed or confirmed for a spend without bound evidence', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          state: fc.constantFrom<SettlementState>('proving', 'proved', 'submitted', 'included', 'abandoned'),
          hasTx: fc.boolean(), receipt: fc.constantFrom('none', 'foreign-success', 'foreign-reverted', 'own-reverted'), spent: fc.boolean(), spentByForeign: fc.boolean(),
          journal: fc.constantFrom('none', 'same'), head: fc.integer({ min: 200, max: 5_000 }),
        }),
        async (c) => {
          const everSubmitted = !['proving', 'proved'].includes(c.state);
          const intent = spendIntent(5, { state: c.state, everSubmitted, txHash: c.hasTx ? txN(5) : null });
          const s = setup({ intents: [CONFIRMED_1, intent] });
          s.chain.head = c.head;
          if (c.receipt === 'foreign-success') s.chain.receipts.set(txN(5), spendReceipt('success', 150, 777, [txN(55)]));
          if (c.receipt === 'foreign-reverted') s.chain.receipts.set(txN(5), spendReceipt('reverted', 150, 777, []));
          if (c.receipt === 'own-reverted') s.chain.receipts.set(txN(5), spendReceipt('reverted', 150, 5, []));
          if (c.spent) {
            s.chain.spent.set(txN(55), 150);
            if (c.spentByForeign) {
              s.chain.spentBy.set(txN(55), txN(900));
              s.chain.receipts.set(txN(900), spendReceipt('success', 150, 900, [txN(55)]));
            }
          }
          const journal = c.journal === 'same' ? [CONFIRMED_LIVE, live(5, c.state, everSubmitted)] : undefined;
          const r = await R.restoreRailgunWallet(await s.args(journal === undefined ? {} : { journal }));
          const rec = recOf(r, 5)!;
          const preSubmissionInLiveJournal = journal !== undefined && !everSubmitted;
          if (preSubmissionInLiveJournal) expect(rec.outcome).toBe('not-sent');
          else expect(['not-sent', 'failed', 'confirmed', 'included']).not.toContain(rec.outcome);
        },
      ),
      { seed: 0xc0de, numRuns: 300 },
    );
  });
});

// --------------------------------------------------------------------------------------------------------- W6-10

describe('W6-10: one finality depth per chain, supplied by the caller', () => {
  const sepolia = { chains: [{ chainId: 11155111, creationBlock: 6_000_000, firstActivityBlock: 6_000_100, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: 6_000_100 }], intents: [] };

  it('W6-10: confirmation depth is accepted per chain, and below the public-testnet floor off 31337 is refused', async () => {
    const port = new FakeRestorePort([11155111], 6_000_200);
    const s = setup(sepolia, port);
    for (const minConfirmations of [2, { 11155111: 11 }, { 31337: 12 }, { 11155111: 0 }, { abc: 12 }, 'x']) {
      expect(await errReason(async () => R.restoreRailgunWallet(await s.args({ minConfirmations: minConfirmations as never }))), JSON.stringify(minConfirmations)).toBe('INVALID_INPUT');
    }
    expect(port.scanCalls).toEqual([]);
    expect((await R.restoreRailgunWallet(await s.args({ minConfirmations: { 11155111: 12 } as never }))).phase).toBe('restored');
    expect((await R.restoreRailgunWallet(await setup({}).args({ minConfirmations: { 31337: 1 } as never }))).phase).toBe('restored');
  });

  it('W6-10: success and reverted receipts become final at the same caller-supplied depth', async () => {
    // the port has the Shield lookup: without it nobody looked for a second copy, and the deposit stays open (R3SR-V2-03)
    const s = setup({ intents: [CONFIRMED_1, spendIntent(5), depositIntent(8)] }, new FakeRestorePortWithShieldLookup());
    s.chain.receipts.set(txN(5), spendReceipt('success', 196, 5, [txN(55)]));
    s.chain.spent.set(txN(55), 196);
    s.chain.receipts.set(txN(8), shieldReceipt('reverted', 196, 8, txN(8 * 13)));
    const r4 = await R.restoreRailgunWallet(await s.args({ minConfirmations: { 31337: 6 } as never }));
    expect(recOf(r4, 5)).toMatchObject({ outcome: 'included' });
    expect(recOf(r4, 8)).toMatchObject({ outcome: 'unresolved' });
    s.chain.head = 201;
    const r5 = await R.restoreRailgunWallet(await s.args({ minConfirmations: { 31337: 6 } as never }));
    expect(recOf(r5, 5)).toMatchObject({ outcome: 'confirmed' });
    expect(recOf(r5, 8)).toMatchObject({ outcome: 'failed' });
  });
});

// ------------------------------------------------------------------------------------------------------ RG-PRIV-04

describe('RG-PRIV-04: recovery error messages carry no block numbers', () => {
  it('RG-PRIV-04: gate and restore messages are fixed text', async () => {
    const port = new FakeRestorePort();
    const sessions = new R.InMemoryRestoreSessionStore();
    port.engineAt(31337, 10, 50);
    const inv = await verified();
    const msgs: { reason: string; message: string }[] = [];
    msgs.push(await reasonAndMessage(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions, { headBlock: 60 })))); // scan below activity 100
    msgs.push(await reasonAndMessage(async () => R.assertRailgunSpendSafeguards(await gate(inv, port, sessions, { chainId: 11155111 }))));
    port.engineAt(31337, 10, 200);
    const pending = await verified({ intents: [CONFIRMED_1, spendIntent(5)] });
    msgs.push(await reasonAndMessage(async () => R.assertRailgunSpendSafeguards(await gate(pending, port, sessions, { openJournal: [live(5, 'submitted', true)] }))));
    const a = setup();
    a.port.scanStep = 30;
    a.port.failScanAt = 70;
    msgs.push(await reasonAndMessage(async () => R.restoreRailgunWallet(await a.args())));
    const b = setup();
    b.port.scanReportsTo = 99;
    msgs.push(await reasonAndMessage(async () => R.restoreRailgunWallet(await b.args())));
    expect(msgs.map((m) => m.reason)).toEqual(['SCAN_INCOMPLETE', 'INVENTORY_INCOMPLETE', 'UNRECONCILED_INTENTS', 'SCAN_INTERRUPTED', 'SCAN_INCOMPLETE']);
    for (const m of msgs) expect(m.message, m.message).not.toMatch(/[0-9]/);
  });
});

// ------------------------------------------------------------------------------------------------------ RG-INFO-01

describe('RG-INFO-01: the encoder never produces an inventory the decoder refuses', () => {
  const many = (perIntent: number): InventoryInput => baseInput({
    intents: Array.from({ length: 512 }, (_, i) => ({
      intentDigest: digestN(i + 1), chainId: 31337, state: 'confirmed' as const, everSubmitted: true, txHash: txN(i + 1),
      nullifiers: Array.from({ length: perIntent }, (_, k) => ({ treeNumber: 0, nullifier: txN(i * 100 + k + 1) })), includedBlock: 100,
    })),
  });

  it('RG-INFO-01: an inventory over the decoder cap is refused at encode time; one under it round-trips', async () => {
    expect(await errReason(async () => R.encodeInventory(R.buildInventory(many(64))))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    const ok = await R.encodeInventory(R.buildInventory(many(13)));
    expect(ok.length).toBeLessThanOrEqual(R.MAX_INVENTORY_BYTES);
    expect((await R.decodeInventory(ok)).intents).toHaveLength(512);
  });
});

// ------------------------------------------------------------------------------------------------------ RG-PRIV-03

describe('RG-PRIV-03 (ACCEPTED-RESIDUAL): the session key is derivable from a public 0zk address', () => {
  it('RG-PRIV-03: anyone holding the public 0zk address can compute the restore session key (pinned; keep the store encrypted)', async () => {
    const s = setup();
    await R.restoreRailgunWallet(await s.args());
    const fromPublicAddress = R.restoreSessionKey(await R.railgunWalletFingerprint(ADDRESS_A));
    expect(await s.sessions.get(fromPublicAddress)).toBeDefined();
  });
});

// ------------------------------------------------------------------------------------- W6-04 integration (A finding 3)

describe('W6-04 integration: an intent abandoned after submission is watched, not "not sent"', () => {
  const WATCHED = spendIntent(5, { state: 'abandoned' });

  it('W6-04: the inventory accepts abandoned with everSubmitted and keeps refusing other contradictions', () => {
    expect(R.buildInventory(baseInput({ intents: [CONFIRMED_1, WATCHED] })).intents[1]).toMatchObject({ state: 'abandoned', everSubmitted: true });
    expect(() => R.buildInventory(baseInput({ intents: [{ ...WATCHED, state: 'proved' }] }))).toThrow(R.RailgunRecoveryError);
    expect(() => R.buildInventory(baseInput({ intents: [{ ...WATCHED, state: 'expired' }] }))).toThrow(R.RailgunRecoveryError);
  });

  it('W6-04: restore keeps watching it; without inclusion evidence it is final for restore but never not-sent', async () => {
    const s = setup({ intents: [CONFIRMED_1, WATCHED] });
    const r = await R.restoreRailgunWallet(await s.args({ journal: [CONFIRMED_LIVE, live(5, 'abandoned', true)] }));
    expect(recOf(r, 5)).toMatchObject({ outcome: 'abandoned-watched', recommendedState: null });
    expect(r.phase).toBe('restored');
    expect(r.nextInventory!.intents.find((i) => i.intentDigest === digestN(5))).toMatchObject({ state: 'abandoned', everSubmitted: true });
  });

  it('W6-04: the spend gate does not block on a watched intent (A policy) but reports it', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const inv = await verified({ intents: [CONFIRMED_1, WATCHED] });
    const res = R.assertRailgunSpendSafeguards(await gate(inv, port, new R.InMemoryRestoreSessionStore(), { openJournal: [live(5, 'abandoned', true)] }));
    expect((res as unknown as { watchedIntents: readonly string[] }).watchedIntents).toEqual([digestN(5)]);
  });
});

// keep the shield-log helper exercised (used by fixtures elsewhere)
it('test helper sanity: shieldLog targets the proxy', () => {
  expect(shieldLog(txN(1)).address).toBe(PROXY);
  expect(inputN(1)).toMatch(/^0xd8ae136a/);
});

// ------------------------------------------------------------------------------------- R1 format and input validation

describe('R1 format: optional inventory fields, journal views and backup confirmations are strictly validated', () => {
  const enc = async (input: InventoryInput): Promise<string> => new TextDecoder().decode(await R.encodeInventory(R.buildInventory(input)));
  const reseal = async (body: string): Promise<Uint8Array> => {
    const head = `${R.INVENTORY_FORMAT_TAG}/v1`;
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${head}\n${body}`)));
    return new TextEncoder().encode(`${head}\nsha256:${Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('')}\n${body}`);
  };

  it('R1 wire layout: the optional fields are written after their pre-R1 neighbours and only when set', async () => {
    const t = await enc(baseInput({ journalRecordCount: 2, intents: [CONFIRMED_1, depositIntent(8)] }));
    const body = t.split('\n')[2]!;
    expect(body).toContain('"journalCoverage":"complete","journalRecordCount":2,"chains"');
    expect(body).toContain('"creationBlock":10,"firstActivityBlock":100,"lastFullScanBlock"');
    expect(body).toContain(`"includedBlock":null,"txKeccak":["${[keccakN(8), keccakN(1008)].sort().join('","')}"],"npk":"${txN(104)}"}`);
    expect(body).not.toContain('"npk":null');
    const back = await R.decodeInventory(new TextEncoder().encode(t));
    expect(back.intents[1]).toMatchObject({ npk: txN(104), txKeccak: [keccakN(8), keccakN(1008)].sort() });
    // a default written explicitly is not canonical
    expect(await errReason(async () => R.decodeInventory(await reseal(body.replace('"firstActivityBlock":100', '"firstActivityBlock":null'))))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    expect(await errReason(async () => R.decodeInventory(await reseal(body.replace(',"journalRecordCount":2', ',"journalRecordCount":null'))))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });

  it('R1 inventory fields: bad values are malformed', () => {
    const bad: Partial<InventoryInput>[] = [
      { intents: [spendIntent(5, { txKeccak: [keccakN(1), keccakN(2), keccakN(3), keccakN(4), keccakN(5)] })] },
      { intents: [spendIntent(5, { txKeccak: ['0x1'] })] },
      { intents: [spendIntent(5, { txKeccak: [keccakN(1), keccakN(1)] })] },
      { intents: [spendIntent(5, { txKeccak: 'x' as never })] },
      { intents: [depositIntent(8, { npk: 'x' })] },
      { intents: [depositIntent(8, { nullifiers: [{ treeNumber: 0, nullifier: txN(1) }] })] },
      { intents: [{ ...CONFIRMED_1, extra: 1 } as never] },
      { journalRecordCount: 0 }, { journalRecordCount: -1 }, { journalRecordCount: 2 ** 31 },
      { chains: [{ ...baseInput().chains[0]!, firstActivityBlock: -1 }] },
      { chains: [{ ...baseInput().chains[0]!, lastActivityBlock: null }] },
    ];
    for (const over of bad) expect(() => R.buildInventory(baseInput(over)), JSON.stringify(over).slice(0, 120)).toThrow(R.RailgunRecoveryError);
    // undefined optional fields count as absent
    expect(R.buildInventory(baseInput({ journalRecordCount: undefined, intents: [{ ...CONFIRMED_1, txKeccak: undefined, npk: undefined } as never] } as never)).journalRecordCount).toBeNull();
  });

  it('R1 completeness: journal views, record counts, watched intents and intent classes', () => {
    const inv = R.buildInventory(baseInput({ intents: [CONFIRMED_1, spendIntent(5, { state: 'abandoned' })], journalRecordCount: 2 }));
    const c = R.checkInventoryCompleteness(inv, { journal: [CONFIRMED_LIVE, live(5, 'abandoned', true), live(6, 'abandoned', true)], journalRecordCount: 3 });
    expect(c).toMatchObject({ complete: false, journalBehind: false, watched: [digestN(5), digestN(6)], missingIntents: [digestN(6)] });
    expect(R.checkInventoryCompleteness(inv, { journal: [CONFIRMED_LIVE, live(5, 'abandoned', true)] })).toMatchObject({ complete: false, journalBehind: true });
    expect(R.checkInventoryCompleteness(inv, { journal: [CONFIRMED_LIVE, live(5, 'abandoned', true)], journalRecordCount: 2 })).toMatchObject({ complete: true, journalBehind: false });
    for (const bad of [{ journal: 'x' }, { journal: [{ intentDigest: 'x', state: 'proved' }] }, { journal: [null] }, { journal: [{ intentDigest: digestN(1), state: 'proved', everSubmitted: 1 }] },
      { journal: [], journalRecordCount: -1 }, { journal: [], journalRecordCount: 1.5 }]) {
      expect(() => R.checkInventoryCompleteness(inv, bad as never), JSON.stringify(bad)).toThrow(R.RailgunRecoveryError);
    }
    expect(() => R.checkInventoryCompleteness(null as never, { journal: [] })).toThrow(R.RailgunRecoveryError);
    const cls = (v: unknown): string => R.intentClass(v as never);
    expect([cls({ state: 'mystery' }), cls({ state: 'proved', everSubmitted: true }), cls({ state: 'submitted' }), cls({ state: 'abandoned' }), cls({ state: 'abandoned', everSubmitted: false }),
      cls({ state: 'proving' }), cls({ state: 'confirmed', everSubmitted: true })]).toEqual(['may-be-on-chain', 'may-be-on-chain', 'may-be-on-chain', 'watched', 'final', 'before-submission', 'final']);
    expect(R.checkJournalView([{ intentDigest: digestN(1), state: 'proved' }])).toEqual([{ intentDigest: digestN(1), state: 'proved' }]);
  });

  it('R1 backup confirmation envelope: version, fields and canonical form are checked', async () => {
    const port = new FakeRestorePort();
    const good = new TextDecoder().decode(await call<Promise<Uint8Array>>('encodeBackupConfirmation', await call('confirmRailgunBackup', { walletFingerprint: FP, port, now: NOW })));
    const [, , body] = good.split('\n');
    const seal = async (head: string, b: string): Promise<Uint8Array> => {
      const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${head}\n${b}`)));
      return new TextEncoder().encode(`${head}\nsha256:${Array.from(d, (x) => x.toString(16).padStart(2, '0')).join('')}\n${b}`);
    };
    const head = 'ghostpay.railgun-backup-confirmation/v1';
    expect(await errReason(async () => call('decodeBackupConfirmation', await seal('ghostpay.railgun-backup-confirmation/v2', body!)))).toBe('INVALID_INPUT/INVENTORY_VERSION_UNSUPPORTED');
    expect(await errReason(async () => call('decodeBackupConfirmation', await seal(head, ` ${body!}`)))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    expect(await errReason(async () => call('decodeBackupConfirmation', await seal(head, body!.replace('seed-reentry-fingerprint-match', 'clicked-ok'))))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    expect(await errReason(async () => call('decodeBackupConfirmation', await seal(head, JSON.stringify({ walletFingerprint: FP, method: 'seed-reentry-fingerprint-match', confirmedAt: 1, x: 1 }))))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    expect(call<boolean>('isVerifiedBackupConfirmation', await call('decodeBackupConfirmation', await seal(head, body!)))).toBe(true);
    port.address = 'not-an-address';
    expect(await errReason(() => call('confirmRailgunBackup', { walletFingerprint: FP, port, now: NOW }))).toBe('RECOVERY_SAFEGUARD_UNMET/DERIVATION_FAILED');
  });

  it('R1 receipt binding: undecodable proxy events never count as the intent\'s effect', async () => {
    const SHIELD_TOPIC = shieldLog(txN(1)).topics[0]!;
    const NULLIFIED_TOPIC = '0x781745c57906dc2f175fec80a9c691744c91c48a34a83672c41c2604774eb11f';
    const d = setup({ intents: [CONFIRMED_1, depositIntent(8)] });
    d.chain.receipts.set(txN(8), shieldReceipt('success', 150, 8, txN(104), { logs: [{ address: PROXY, topics: [SHIELD_TOPIC], data: '0x00' }] }));
    expect(recOf(await R.restoreRailgunWallet(await d.args()), 8)).toMatchObject({ outcome: 'conflict', recommendedState: null });
    const s = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    s.chain.spent.set(txN(55), 150);
    s.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)], { logs: [{ address: PROXY, topics: [NULLIFIED_TOPIC], data: '0x00' }] }));
    expect(recOf(await R.restoreRailgunWallet(await s.args()), 5)).toMatchObject({ outcome: 'conflict', recommendedState: null });
    // a Nullified event from another contract is not the proxy's
    const o = setup({ intents: [CONFIRMED_1, spendIntent(5)] });
    o.chain.spent.set(txN(55), 150);
    o.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)], { logs: [nullifiedLog(0, [txN(55)], TOKEN_ADDR)] }));
    expect(recOf(await R.restoreRailgunWallet(await o.args()), 5)).toMatchObject({ outcome: 'conflict' });
  });
});
