import { describe, expect, it } from 'vitest';
import { InMemoryIntentJournal, SettlementGuard } from '@ghostpay/settlement-provider';
import { buildInventory, decodeInventory, encodeInventory, type InventoryInput, type JournalView, type VerifiedRailgunInventory } from './inventory.js';
import {
  InMemoryRestoreSessionStore,
  applyReconciliation,
  assessLocalState,
  readRestorePhase,
  restoreRailgunWallet,
  restoreSessionKey,
  type RestoreArgs,
  type RestoreSessionPort,
  type RestoreSessionRecord,
} from './restore.js';
import { assertRailgunSpendSafeguards } from './safeguards.js';
import {
  ADDRESS_A, ADDRESS_B, FakeRestorePort, FakeRestorePortWithShieldLookup, PROXIES, baseInput, depositIntent, digestN, errReason, fingerprintOf, shieldReceipt, spendIntent, spendReceipt, txN,
} from './recovery.testutil.js';

const verified = async (over: Partial<InventoryInput> = {}): Promise<VerifiedRailgunInventory> => decodeInventory(await encodeInventory(buildInventory(baseInput(over))));
let counter = 0;
const random = (b: Uint8Array): Uint8Array => {
  counter += 1;
  b.fill(0);
  b[15] = counter & 0xff;
  b[14] = (counter >> 8) & 0xff;
  return b;
};
// R1: the submitted spend records the keccak256 of its calldata (txKeccak) so its receipt can be bound to it.
const SUBMITTED = spendIntent(5);
const FP = fingerprintOf(ADDRESS_A);
const live = (n: number, state: JournalView['state'], everSubmitted: boolean): JournalView => ({ intentDigest: digestN(n), state, everSubmitted });

function setup(inv: Partial<InventoryInput> = {}, port: FakeRestorePort = new FakeRestorePort()) {
  const sessions = new InMemoryRestoreSessionStore();
  let clock = 1_800_000_500;
  const args = async (over: Partial<RestoreArgs> = {}): Promise<RestoreArgs> => ({
    inventory: await verified(inv), port, sessions, now: () => clock, random, minConfirmations: 3, railgunProxies: PROXIES, ...over,
  });
  return { port, sessions, args, tick: (s: number) => { clock += s; }, nowValue: () => clock };
}

describe('local state assessment', () => {
  it('distinguishes storage loss, a lagging engine and a consistent engine', async () => {
    const inv = await verified();
    const own = { walletFingerprint: FP, scannedFromBlock: 10 };
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: false, scannedToBlock: null, scannedAt: null } }])).toEqual([{ chainId: 31337, status: 'restore-required' }]);
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: true, scannedToBlock: null, scannedAt: null, ...own } }])).toEqual([{ chainId: 31337, status: 'sync-required' }]);
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: true, scannedToBlock: 99, scannedAt: 1, ...own } }])).toEqual([{ chainId: 31337, status: 'sync-required' }]);
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: true, scannedToBlock: 100, scannedAt: 1, ...own } }])).toEqual([{ chainId: 31337, status: 'consistent' }]);
    // R1 (RG-REC-03): an engine that does not name this wallet is not this wallet's state
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: true, scannedToBlock: 100, scannedAt: 1 } }])).toEqual([{ chainId: 31337, status: 'restore-required' }]);
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: true, scannedToBlock: 100, scannedAt: 1, ...own, walletFingerprint: fingerprintOf(ADDRESS_B) } }]))
      .toEqual([{ chainId: 31337, status: 'restore-required' }]);
    // R1 (RG-REC-04): a scan lower bound above the plan start (or unknown) needs a sync
    for (const scannedFromBlock of [11, null]) {
      expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: true, scannedToBlock: 100, scannedAt: 1, ...own, scannedFromBlock } }])).toEqual([{ chainId: 31337, status: 'sync-required' }]);
    }
    const noStart = buildInventory(baseInput({ chains: [{ chainId: 84532, creationBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [] }));
    expect(assessLocalState(noStart, [{ chainId: 84532, state: { walletLoaded: true, scannedToBlock: 100, scannedAt: 1, ...own } }])).toEqual([{ chainId: 84532, status: 'sync-required' }]);
    // a chain the inventory covers but the caller did not report is treated as lost
    expect(assessLocalState(inv, [])).toEqual([{ chainId: 31337, status: 'restore-required' }]);
    expect(() => assessLocalState(inv, [{ chainId: 31337, state: null as never }])).toThrow();
  });
});

describe('restore after browser storage loss', () => {
  it('rescans from the creation block, reconciles, and ends restored without authorizing spend', async () => {
    const { port, sessions, args } = setup();
    const r = await restoreRailgunWallet(await args());
    expect(r.phase).toBe('restored');
    expect(r.canSpend).toBe(false);
    expect(port.scanCalls).toEqual([{ chainId: 31337, fromBlock: 10 }]);
    expect(r.chains).toEqual([{ chainId: 31337, startBlock: 10, source: 'creation-block', checkpointBlock: 200, scannedToBlock: 200, scannedAt: 1_800_000_500 }]);
    expect(r.nextInventory).toMatchObject({ sequence: 4, chains: [{ chainId: 31337, creationBlock: 10, lastFullScanBlock: 200, lastFullScanAt: 1_800_000_500, lastActivityBlock: 100 }] });
    expect(await readRestorePhase(sessions, r.walletFingerprint)).toBe('restored');
    expect(Object.isFrozen(r)).toBe(true);
  });

  it('is idempotent: a second run after restored returns the same report without rescanning', async () => {
    const { port, args } = setup();
    const a = await restoreRailgunWallet(await args());
    const b = await restoreRailgunWallet(await args());
    expect(b).toEqual(a);
    expect(port.scanCalls).toHaveLength(1);
  });

  it('a second storage loss after a finished restore (same inventory) rescans instead of returning the stale report', async () => {
    const { port, sessions, args } = setup();
    await restoreRailgunWallet(await args());
    port.engine.clear();
    const r = await restoreRailgunWallet(await args());
    expect(r.phase).toBe('restored');
    expect(port.scanCalls.map((c) => c.fromBlock)).toEqual([10, 10]);
    expect(await readRestorePhase(sessions, fingerprintOf(ADDRESS_A))).toBe('restored');
  });

  it('a session that does not match the inventory plan under the same sequence fails closed', async () => {
    const a = setup();
    await restoreRailgunWallet(await a.args());
    const other = await verified({ chains: [{ chainId: 31337, creationBlock: 5, lastFullScanBlock: 120, lastFullScanAt: 1_800_000_000, lastActivityBlock: 100 }] });
    expect(await errReason(async () => restoreRailgunWallet({ ...(await a.args()), inventory: other }))).toBe('INVALID_INPUT/SESSION_CORRUPT');
  });

  it('a missing creation block degrades to a deployment-block scan and is flagged', async () => {
    const { port, args } = setup({ chains: [{ chainId: 31337, creationBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: 100 }] });
    const r = await restoreRailgunWallet(await args());
    expect(port.scanCalls[0]).toEqual({ chainId: 31337, fromBlock: 0 });
    expect(r.flags).toEqual([{ chainId: 31337, flag: 'creation-block-missing' }]);
    expect(r.phase).toBe('restored');
  });

  it('a creation block later than known activity is not trusted, and is cleared in the next inventory', async () => {
    const { port, args } = setup({ chains: [{ chainId: 31337, creationBlock: 150, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: 100 }] });
    const r = await restoreRailgunWallet(await args());
    expect(port.scanCalls[0]!.fromBlock).toBe(0);
    expect(r.nextInventory!.chains[0]!.creationBlock).toBeNull();
  });

  it('incorrect recovery credentials are refused before any scan and never reported as recovered', async () => {
    const { port, sessions, args } = setup();
    port.address = ADDRESS_B; // e.g. a wrong BIP39 passphrase or derivation index silently derives another, empty wallet
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/WRONG_CREDENTIALS');
    expect(port.scanCalls).toEqual([]);
    expect(await readRestorePhase(sessions, fingerprintOf(ADDRESS_A))).toBeNull();
  });

  it('an SDK derivation failure is reported with a fixed message (no secret text from the SDK error)', async () => {
    const { port, args } = setup();
    port.deriveThrows = true;
    try {
      await restoreRailgunWallet(await args());
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain('secret');
      expect(await errReason(() => Promise.reject(e as Error))).toBe('RECOVERY_SAFEGUARD_UNMET/DERIVATION_FAILED');
    }
    port.deriveThrows = false;
    port.address = 'not-an-address';
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/DERIVATION_FAILED');
  });

  it('refuses unverified and incomplete inventories', async () => {
    const { args } = setup();
    expect(await errReason(async () => restoreRailgunWallet({ ...(await args()), inventory: buildInventory(baseInput()) as VerifiedRailgunInventory }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_UNVERIFIED');
    const s2 = setup({ chains: [{ chainId: 84532, creationBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [] });
    // R1 (W6-10): a public testnet chain needs at least the public-testnet confirmation floor
    expect(await errReason(async () => restoreRailgunWallet(await s2.args()))).toBe('INVALID_INPUT');
    expect(await errReason(async () => restoreRailgunWallet(await s2.args({ minConfirmations: 12 })))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    // R1 (RG-REC-06): an intent without reconcilable evidence no longer refuses the (view-only) restore; it stays
    // unresolved, so the restore never finishes and the spend gate keeps refusing
    const s3 = setup({ intents: [{ ...SUBMITTED, txHash: null, nullifiers: [], txKeccak: [] }] });
    const r3 = await restoreRailgunWallet(await s3.args());
    expect(s3.port.scanCalls).toHaveLength(1);
    expect(r3.phase).toBe('reconciling');
    expect(r3.unresolved).toEqual([digestN(5)]);
  });
});

describe('duplicate and concurrent restore attempts', () => {
  it('a second concurrent attempt is refused by the session lock; the first completes', async () => {
    const { port, args } = setup();
    let second = '';
    port.onScanStart = async () => {
      port.onScanStart = undefined;
      second = await errReason(async () => restoreRailgunWallet(await args()));
    };
    const r = await restoreRailgunWallet(await args());
    expect(second).toBe('JOURNAL_CONFLICT/RESTORE_IN_PROGRESS');
    expect(r.phase).toBe('restored');
    expect(port.scanCalls).toHaveLength(1);
  });

  it('a racing creator that wins putIfAbsent makes the other attempt back off', async () => {
    const { sessions, args } = setup();
    const real = sessions.putIfAbsent.bind(sessions);
    sessions.putIfAbsent = async (rec: RestoreSessionRecord) => {
      await real({ ...rec, payload: rec.payload });
      return false;
    };
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('JOURNAL_CONFLICT/RESTORE_IN_PROGRESS');
  });

  it('an interrupted attempt releases its lease, so an immediate retry resumes from its checkpoint', async () => {
    const { port, sessions, args } = setup();
    port.scanStep = 30;
    port.failScanAt = 70;
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INTERRUPTED');
    const key = restoreSessionKey(fingerprintOf(ADDRESS_A));
    const held = await sessions.get(key);
    expect(held).toBeDefined();
    // lease released after the interruption: an immediate retry resumes
    const r = await restoreRailgunWallet(await args());
    expect(r.phase).toBe('restored');
    expect(port.scanCalls.map((c) => c.fromBlock)).toEqual([10, 70]);
  });

  it('a live lease from another attempt refuses; after expiry the session is taken over', async () => {
    const { port, sessions, args, tick } = setup();
    let release: (() => void) | undefined;
    port.onScanStart = () => new Promise<void>((res) => { release = res; });
    const first = restoreRailgunWallet(await args());
    await new Promise((r) => setTimeout(r, 0));
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('JOURNAL_CONFLICT/RESTORE_IN_PROGRESS');
    tick(10_000); // the first attempt's lease is now expired: treat it as crashed
    port.onScanStart = undefined;
    const second = await restoreRailgunWallet(await args());
    expect(second.phase).toBe('restored');
    release!();
    // the stale first attempt loses its compare-and-set and aborts instead of overwriting the newer session
    expect(await errReason(() => first)).toBe('JOURNAL_CONFLICT/SESSION_CONFLICT');
    expect(await readRestorePhase(sessions, fingerprintOf(ADDRESS_A))).toBe('restored');
  });
});

describe('interrupted synchronization', () => {
  it('resumes from the last durable checkpoint, never beyond what the engine still has', async () => {
    const { port, sessions, args } = setup();
    port.scanStep = 40;
    port.failScanAt = 90;
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INTERRUPTED');
    expect(await readRestorePhase(sessions, fingerprintOf(ADDRESS_A))).toBe('balances-unverified');
    const r = await restoreRailgunWallet(await args());
    expect(port.scanCalls.map((c) => c.fromBlock)).toEqual([10, 90]);
    expect(r.phase).toBe('restored');
  });

  it('if the engine state was lost again, the checkpoint is ignored and the scan restarts at the scan start', async () => {
    const { port, args } = setup();
    port.scanStep = 40;
    port.failScanAt = 90;
    await errReason(async () => restoreRailgunWallet(await args()));
    port.engine.clear(); // second storage loss during recovery
    await restoreRailgunWallet(await args());
    expect(port.scanCalls.map((c) => c.fromBlock)).toEqual([10, 10]);
  });

  it('a scan that ends before the last known activity, or that the engine does not confirm, stays balances-unverified', async () => {
    const s = setup();
    s.port.scanReportsTo = 99; // claims less than lastActivityBlock 100
    expect(await errReason(async () => restoreRailgunWallet(await s.args()))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
    expect(await readRestorePhase(s.sessions, fingerprintOf(ADDRESS_A))).toBe('balances-unverified');
    const t = setup();
    t.port.scanReportsTo = 250; // claims more than the engine reports
    expect(await errReason(async () => restoreRailgunWallet(await t.args()))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
  });

  it('refuses checkpoints that go backwards or outside the scanned range', async () => {
    const { port, args } = setup();
    port.scan = async (_c: number, from: number, cp: (b: number) => Promise<void>) => {
      await cp(from + 20);
      await cp(from + 5);
      return 200;
    };
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
    port.scan = async (_c: number, _from: number, cp: (b: number) => Promise<void>) => {
      await cp(1.5);
      return 200;
    };
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
  });

  it('chain port failures in head or reconciliation reads keep the restore unfinished', async () => {
    const { port, sessions, args } = setup({ intents: [SUBMITTED] });
    port.receipt = () => Promise.reject(new Error('rpc down'));
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
    expect(await readRestorePhase(sessions, fingerprintOf(ADDRESS_A))).toBe('reconciling');
    const s2 = setup();
    s2.port.headBlock = () => Promise.reject(new Error('rpc down'));
    expect(await errReason(async () => restoreRailgunWallet(await s2.args()))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
  });
});

describe('journal reconciliation against chain', () => {
  it('a confirmed receipt with spent nullifiers reconciles to confirmed and records the inclusion block', async () => {
    const { port, args } = setup({ intents: [SUBMITTED] });
    port.chains.get(31337)!.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)]));
    port.chains.get(31337)!.spent.set(txN(55), 150);
    const r = await restoreRailgunWallet(await args());
    expect(r.phase).toBe('restored');
    expect(r.reconciliations).toEqual([{ intentDigest: digestN(5), chainId: 31337, evidence: 'receipt-success', outcome: 'confirmed', block: 150, recommendedState: 'confirmed' }]);
    expect(r.nextInventory!.intents.find((i) => i.intentDigest === digestN(5))).toMatchObject({ state: 'confirmed', includedBlock: 150 });
    expect(r.nextInventory!.chains[0]!.lastActivityBlock).toBe(150);
  });

  it('spent nullifiers without a recorded hash (relayed submission) count as inclusion only through the bound spending transaction', async () => {
    const { port, args } = setup({ intents: [{ ...SUBMITTED, txHash: null }] });
    port.chains.get(31337)!.spent.set(txN(55), 160);
    port.chains.get(31337)!.spentBy.set(txN(55), txN(601));
    port.chains.get(31337)!.receipts.set(txN(601), spendReceipt('success', 160, 5, [txN(55)]));
    const r = await restoreRailgunWallet(await args());
    expect(r.reconciliations[0]).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'confirmed', block: 160 });
    // R1 (W6-03): spent, but the spending transaction is unknown: never final
    const u = setup({ intents: [{ ...SUBMITTED, txHash: null }] });
    u.port.chains.get(31337)!.spent.set(txN(55), 160);
    expect((await restoreRailgunWallet(await u.args())).reconciliations[0]).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'unresolved', recommendedState: null });
  });

  it('a reverted own receipt: a deposit fails at the finality depth; a spend stays unresolved while its nullifiers are unspent', async () => {
    // R1 (W6-03): a reverted spend's proof is replayable while its nullifiers are unspent, so it is never terminal
    const { port, args } = setup({ intents: [SUBMITTED] });
    port.chains.get(31337)!.receipts.set(txN(5), spendReceipt('reverted', 150, 5, []));
    const r = await restoreRailgunWallet(await args());
    expect(r.reconciliations[0]).toMatchObject({ evidence: 'receipt-reverted', outcome: 'unresolved', recommendedState: null });
    expect(r.phase).toBe('reconciling');
    // the port has the Shield lookup: without it nobody looked for a second copy, and the deposit stays open (R3SR-V2-03)
    const d = setup({ intents: [depositIntent(8)] }, new FakeRestorePortWithShieldLookup());
    d.port.chains.get(31337)!.receipts.set(txN(8), shieldReceipt('reverted', 150, 8, txN(8 * 13)));
    const rd = await restoreRailgunWallet(await d.args());
    expect(rd.reconciliations[0]).toMatchObject({ evidence: 'receipt-reverted', outcome: 'failed', recommendedState: 'failed' });
    expect(rd.phase).toBe('restored');
  });

  it('nothing on chain yet: stays reconciling (spend blocked) and completes on a later run', async () => {
    const { port, args, sessions } = setup({ intents: [SUBMITTED] });
    const r1 = await restoreRailgunWallet(await args());
    expect(r1.phase).toBe('reconciling');
    expect(r1.unresolved).toEqual([digestN(5)]);
    expect(r1.nextInventory).toBeNull();
    port.chains.get(31337)!.receipts.set(txN(5), spendReceipt('success', 199, 5, [txN(55)]));
    port.chains.get(31337)!.spent.set(txN(55), 199);
    const r2 = await restoreRailgunWallet(await args());
    expect(r2.reconciliations[0]).toMatchObject({ outcome: 'included', recommendedState: 'included' });
    expect(r2.phase).toBe('reconciling'); // 2 confirmations < 3
    port.chains.get(31337)!.head = 210;
    const r3 = await restoreRailgunWallet(await args());
    expect(r3.phase).toBe('restored');
    expect(port.scanCalls).toHaveLength(1); // reconciliation reruns do not rescan
    expect(await readRestorePhase(sessions, fingerprintOf(ADDRESS_A))).toBe('restored');
  });

  it('contradictory evidence is a conflict and never resolves on its own', async () => {
    const a = setup({ intents: [SUBMITTED] });
    a.port.chains.get(31337)!.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)])); // success but nullifier unspent
    expect((await restoreRailgunWallet(await a.args())).reconciliations[0]).toMatchObject({ outcome: 'conflict', recommendedState: null });
    // R1 (W6-03): own reverted, and the nullifier was spent by a known transaction that is not this intent's
    const b = setup({ intents: [SUBMITTED] });
    b.port.chains.get(31337)!.receipts.set(txN(5), spendReceipt('reverted', 150, 5, []));
    b.port.chains.get(31337)!.spent.set(txN(55), 151);
    b.port.chains.get(31337)!.spentBy.set(txN(55), txN(700));
    b.port.chains.get(31337)!.receipts.set(txN(700), spendReceipt('success', 151, 700, [txN(55)]));
    expect((await restoreRailgunWallet(await b.args())).reconciliations[0]).toMatchObject({ outcome: 'conflict' });
    const c = setup({ intents: [{ ...SUBMITTED, txHash: null, nullifiers: [{ treeNumber: 0, nullifier: txN(55) }, { treeNumber: 0, nullifier: txN(56) }] }] });
    c.port.chains.get(31337)!.spent.set(txN(55), 151);
    expect((await restoreRailgunWallet(await c.args())).reconciliations[0]).toMatchObject({ outcome: 'conflict' });
    // nullifiers spent by two different transactions cannot be one intent's inclusion
    const d = setup({ intents: [{ ...SUBMITTED, txHash: null, nullifiers: [{ treeNumber: 0, nullifier: txN(55) }, { treeNumber: 0, nullifier: txN(56) }] }] });
    for (const [n, by] of [[55, 801], [56, 802]] as const) {
      d.port.chains.get(31337)!.spent.set(txN(n), 151);
      d.port.chains.get(31337)!.spentBy.set(txN(n), txN(by));
    }
    expect((await restoreRailgunWallet(await d.args())).reconciliations[0]).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'conflict' });
  });

  it('intents that never left the device are reported not-sent and recommended abandoned (live journal required)', async () => {
    const proved = { intentDigest: digestN(8), chainId: 31337, state: 'proved' as const, everSubmitted: false, txHash: null, nullifiers: [], includedBlock: null };
    const { args } = setup({ intents: [proved] });
    const r = await restoreRailgunWallet(await args({ journal: [live(8, 'proved', false)] }));
    expect(r.reconciliations).toEqual([{ intentDigest: digestN(8), chainId: 31337, evidence: 'write-ahead-not-submitted', outcome: 'not-sent', block: null, recommendedState: 'abandoned' }]);
    expect(r.phase).toBe('restored');
    expect(r.nextInventory!.intents[0]).toMatchObject({ state: 'abandoned' });
    // a live journal holding it as expired (never submitted): not-sent, no move
    const e = setup({ intents: [proved] });
    expect((await restoreRailgunWallet(await e.args({ journal: [live(8, 'expired', false)] }))).reconciliations[0])
      .toMatchObject({ outcome: 'not-sent', recommendedState: 'expired' });
    // R1 (RG-REC-01): without the live journal the snapshot state is no evidence
    const j = setup({ intents: [proved] });
    expect((await restoreRailgunWallet(await j.args())).reconciliations[0]).toMatchObject({ evidence: 'journal-missing', outcome: 'unresolved', recommendedState: null });
  });

  it('rejects malformed chain evidence from the port', async () => {
    const { port, args } = setup({ intents: [SUBMITTED] });
    port.receipt = () => Promise.resolve({ status: 'success', blockNumber: -1 } as never);
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
    port.receipt = () => Promise.resolve(null as never);
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
    port.receipt = () => Promise.resolve({ status: 'not-found' });
    port.nullifierStatus = () => Promise.resolve({ spent: 'maybe' } as never);
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
    port.nullifierStatus = () => Promise.resolve({ spent: true, blockNumber: 1, txHash: 'x' } as never);
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
  });
});

describe('session store safety', () => {
  it('a corrupted session record fails closed', async () => {
    const { sessions, args } = setup();
    const key = restoreSessionKey(fingerprintOf(ADDRESS_A));
    await sessions.putIfAbsent({ key, version: 1, payload: new TextEncoder().encode('garbage') });
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('INVALID_INPUT/SESSION_CORRUPT');
    expect(await errReason(() => readRestorePhase(sessions, fingerprintOf(ADDRESS_A)))).toBe('INVALID_INPUT/SESSION_CORRUPT');
  });

  it('a session store failure stops with JOURNAL_UNAVAILABLE', async () => {
    const broken: RestoreSessionPort = {
      get: () => Promise.reject(new Error('quota')), putIfAbsent: () => Promise.reject(new Error('quota')), compareAndSet: () => Promise.reject(new Error('quota')),
    };
    const { args } = setup();
    expect(await errReason(async () => restoreRailgunWallet({ ...(await args()), sessions: broken }))).toBe('JOURNAL_UNAVAILABLE/SESSION_STORE_UNAVAILABLE');
    const malformed: RestoreSessionPort = { ...broken, get: () => Promise.resolve({ key: 'x', version: 0, payload: 'no' } as never) };
    expect(await errReason(async () => restoreRailgunWallet({ ...(await args()), sessions: malformed }))).toBe('INVALID_INPUT/SESSION_CORRUPT');
  });

  it('restoring an older inventory than a previous session used is refused (rollback)', async () => {
    const s = setup({ sequence: 9 });
    await restoreRailgunWallet(await s.args());
    const older = await verified({ sequence: 8 });
    expect(await errReason(async () => restoreRailgunWallet({ ...(await s.args()), inventory: older }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_ROLLBACK');
    // a newer inventory after a finished restore starts a new session
    const newer = await verified({ sequence: 10 });
    const r = await restoreRailgunWallet({ ...(await s.args()), inventory: newer });
    expect(r.inventorySequence).toBe(10);
    expect(s.port.scanCalls).toHaveLength(2);
  });

  it('a session for another wallet stored under this key is corrupt', async () => {
    const a = setup();
    await restoreRailgunWallet(await a.args());
    const key = restoreSessionKey(fingerprintOf(ADDRESS_A));
    const rec = (await a.sessions.get(key))!;
    const b = setup();
    await b.sessions.putIfAbsent({ ...rec, key: restoreSessionKey(fingerprintOf(ADDRESS_B)) });
    b.port.address = ADDRESS_B;
    const invB = await verified({ walletFingerprint: fingerprintOf(ADDRESS_B) });
    expect(await errReason(async () => restoreRailgunWallet({ ...(await b.args()), inventory: invB }))).toBe('INVALID_INPUT/SESSION_CORRUPT');
  });

  it('validates arguments', async () => {
    const { args } = setup();
    const a = await args();
    for (const bad of [{ ...a, port: null }, { ...a, sessions: null }, { ...a, now: 5 }, { ...a, leaseSeconds: 0 }, { ...a, minConfirmations: 0 }, { ...a, now: () => -1 },
      { ...a, railgunProxies: null }, { ...a, railgunProxies: { 31337: 'x' } }, { ...a, railgunProxies: [] }, { ...a, journal: 'x' },
      { ...a, port: Object.assign(new FakeRestorePort(), { findShieldTransaction: 'x' }) }]) {
      expect(await errReason(() => restoreRailgunWallet(bad as never))).toMatch(/^INVALID_INPUT|RECOVERY_SAFEGUARD_UNMET/);
    }
    expect(() => restoreSessionKey('nope')).toThrow();
  });
});

describe('end to end with the spend gate', () => {
  it('after restore, applying the reconciliations to the journal and re-encoding the next inventory let the gate pass; before, it refuses', async () => {
    const { port, sessions, args, nowValue } = setup({ intents: [SUBMITTED] });
    port.chains.get(31337)!.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)]));
    port.chains.get(31337)!.spent.set(txN(55), 150);
    // the live journal (it survived; only the engine database was lost) still holds the intent as submitted
    const journalPort = new InMemoryIntentJournal();
    const guard = new SettlementGuard(journalPort);
    const payload = new Uint8Array([1]);
    const acquired = await guard.acquire(digestN(5), payload);
    await guard.advance(digestN(5), acquired.version, 'submitted', payload);
    const view = async (): Promise<JournalView[]> => (await journalPort.list()).map((r) => ({ intentDigest: r.intentDigest, state: r.state, everSubmitted: r.everSubmitted }));
    const inv = await verified({ intents: [SUBMITTED] });
    const gate = (inventory: VerifiedRailgunInventory, phase: Parameters<typeof assertRailgunSpendSafeguards>[0]['restorePhase'], conf: unknown, journalRecordCount?: number) => async () =>
      assertRailgunSpendSafeguards({
        inventory, chainId: 31337, backupConfirmation: conf as never, openJournal: (await guard.open()).map((o) => o.record), local: await port.readLocalState(31337),
        headBlock: 200, now: nowValue(), restorePhase: phase, ...(journalRecordCount === undefined ? {} : { journalRecordCount }),
      });
    const before = await (await import('./backup.js')).confirmRailgunBackup({ walletFingerprint: FP, port, now: nowValue() });
    expect(await errReason(gate(inv, await readRestorePhase(sessions, FP), before))).toBe('RECOVERY_SAFEGUARD_UNMET/RESTORE_REQUIRED');
    const r = await restoreRailgunWallet(await args({ journal: await view() }));
    expect(r.journalCoverage).toBe('complete');
    expect(await errReason(gate(inv, r.phase, r.backupConfirmation))).toBe('RECONCILIATION_REQUIRED/UNRECONCILED_INTENTS');
    // apply the recommended state to the journal record (submitted -> included -> confirmed), then store the next inventory
    const rec = (await journalPort.get(digestN(5)))!;
    expect((await applyReconciliation(guard, rec, r.reconciliations[0]!)).state).toBe('confirmed');
    const next = await decodeInventory(await encodeInventory(r.nextInventory!));
    expect(next.journalRecordCount).toBe(1);
    expect(await errReason(gate(next, await readRestorePhase(sessions, FP), r.backupConfirmation))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(await errReason(gate(next, await readRestorePhase(sessions, FP), r.backupConfirmation, (await journalPort.list()).length))).toBe('NO_ERROR');
  });
});
