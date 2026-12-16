import { describe, expect, it } from 'vitest';
import { buildInventory, decodeInventory, encodeInventory, type InventoryInput, type VerifiedRailgunInventory } from './inventory.js';
import {
  InMemoryRestoreSessionStore,
  assessLocalState,
  readRestorePhase,
  restoreRailgunWallet,
  restoreSessionKey,
  type RestoreArgs,
  type RestoreSessionPort,
  type RestoreSessionRecord,
} from './restore.js';
import { assertRailgunSpendSafeguards } from './safeguards.js';
import { ADDRESS_A, ADDRESS_B, FakeRestorePort, baseInput, digestN, errReason, fingerprintOf, txN } from './recovery.testutil.js';

const verified = async (over: Partial<InventoryInput> = {}): Promise<VerifiedRailgunInventory> => decodeInventory(await encodeInventory(buildInventory(baseInput(over))));
let counter = 0;
const random = (b: Uint8Array): Uint8Array => {
  counter += 1;
  b.fill(0);
  b[15] = counter & 0xff;
  b[14] = (counter >> 8) & 0xff;
  return b;
};
const SUBMITTED = { intentDigest: digestN(5), chainId: 31337, state: 'submitted' as const, everSubmitted: true, txHash: txN(5), nullifiers: [{ treeNumber: 0, nullifier: txN(55) }], includedBlock: null };

function setup(inv: Partial<InventoryInput> = {}) {
  const port = new FakeRestorePort();
  const sessions = new InMemoryRestoreSessionStore();
  let clock = 1_800_000_500;
  const args = async (over: Partial<RestoreArgs> = {}): Promise<RestoreArgs> => ({
    inventory: await verified(inv), port, sessions, now: () => clock, random, minConfirmations: 3, ...over,
  });
  return { port, sessions, args, tick: (s: number) => { clock += s; }, nowValue: () => clock };
}

describe('local state assessment', () => {
  it('distinguishes storage loss, a lagging engine and a consistent engine', async () => {
    const inv = await verified();
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: false, scannedToBlock: null, scannedAt: null } }])).toEqual([{ chainId: 31337, status: 'restore-required' }]);
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: true, scannedToBlock: null, scannedAt: null } }])).toEqual([{ chainId: 31337, status: 'sync-required' }]);
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: true, scannedToBlock: 99, scannedAt: 1 } }])).toEqual([{ chainId: 31337, status: 'sync-required' }]);
    expect(assessLocalState(inv, [{ chainId: 31337, state: { walletLoaded: true, scannedToBlock: 100, scannedAt: 1 } }])).toEqual([{ chainId: 31337, status: 'consistent' }]);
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
    expect(await errReason(async () => restoreRailgunWallet(await s2.args()))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    const s3 = setup({ intents: [{ ...SUBMITTED, txHash: null, nullifiers: [] }] });
    expect(await errReason(async () => restoreRailgunWallet(await s3.args()))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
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
    port.chains.get(31337)!.receipts.set(txN(5), { status: 'success', blockNumber: 150 });
    port.chains.get(31337)!.spent.set(txN(55), 150);
    const r = await restoreRailgunWallet(await args());
    expect(r.phase).toBe('restored');
    expect(r.reconciliations).toEqual([{ intentDigest: digestN(5), chainId: 31337, evidence: 'receipt-success', outcome: 'confirmed', block: 150, recommendedState: 'confirmed' }]);
    expect(r.nextInventory!.intents.find((i) => i.intentDigest === digestN(5))).toMatchObject({ state: 'confirmed', includedBlock: 150 });
    expect(r.nextInventory!.chains[0]!.lastActivityBlock).toBe(150);
  });

  it('spent nullifiers without a receipt (relayed submission) count as inclusion', async () => {
    const { port, args } = setup({ intents: [{ ...SUBMITTED, txHash: null }] });
    port.chains.get(31337)!.spent.set(txN(55), 160);
    const r = await restoreRailgunWallet(await args());
    expect(r.reconciliations[0]).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'confirmed', block: 160 });
  });

  it('a reverted receipt with unspent nullifiers reconciles to failed', async () => {
    const { port, args } = setup({ intents: [SUBMITTED] });
    port.chains.get(31337)!.receipts.set(txN(5), { status: 'reverted', blockNumber: 150 });
    const r = await restoreRailgunWallet(await args());
    expect(r.reconciliations[0]).toMatchObject({ evidence: 'receipt-reverted', outcome: 'failed', recommendedState: 'failed' });
    expect(r.phase).toBe('restored');
  });

  it('nothing on chain yet: stays reconciling (spend blocked) and completes on a later run', async () => {
    const { port, args, sessions } = setup({ intents: [SUBMITTED] });
    const r1 = await restoreRailgunWallet(await args());
    expect(r1.phase).toBe('reconciling');
    expect(r1.unresolved).toEqual([digestN(5)]);
    expect(r1.nextInventory).toBeNull();
    port.chains.get(31337)!.receipts.set(txN(5), { status: 'success', blockNumber: 199 });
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
    a.port.chains.get(31337)!.receipts.set(txN(5), { status: 'success', blockNumber: 150 }); // success but nullifier unspent
    expect((await restoreRailgunWallet(await a.args())).reconciliations[0]).toMatchObject({ outcome: 'conflict', recommendedState: null });
    const b = setup({ intents: [SUBMITTED] });
    b.port.chains.get(31337)!.receipts.set(txN(5), { status: 'reverted', blockNumber: 150 });
    b.port.chains.get(31337)!.spent.set(txN(55), 151);
    expect((await restoreRailgunWallet(await b.args())).reconciliations[0]).toMatchObject({ outcome: 'conflict' });
    const c = setup({ intents: [{ ...SUBMITTED, txHash: null, nullifiers: [{ treeNumber: 0, nullifier: txN(55) }, { treeNumber: 0, nullifier: txN(56) }] }] });
    c.port.chains.get(31337)!.spent.set(txN(55), 151);
    expect((await restoreRailgunWallet(await c.args())).reconciliations[0]).toMatchObject({ outcome: 'conflict' });
  });

  it('intents that never left the device are reported not-sent and recommended abandoned', async () => {
    const { args } = setup({ intents: [{ intentDigest: digestN(8), chainId: 31337, state: 'proved', everSubmitted: false, txHash: null, nullifiers: [], includedBlock: null }] });
    const r = await restoreRailgunWallet(await args());
    expect(r.reconciliations).toEqual([{ intentDigest: digestN(8), chainId: 31337, evidence: 'write-ahead-not-submitted', outcome: 'not-sent', block: null, recommendedState: 'abandoned' }]);
    expect(r.phase).toBe('restored');
    expect(r.nextInventory!.intents[0]).toMatchObject({ state: 'abandoned' });
  });

  it('rejects malformed chain evidence from the port', async () => {
    const { port, args } = setup({ intents: [SUBMITTED] });
    port.receipt = () => Promise.resolve({ status: 'success', blockNumber: -1 } as never);
    expect(await errReason(async () => restoreRailgunWallet(await args()))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
    port.receipt = () => Promise.resolve({ status: 'not-found' });
    port.nullifierStatus = () => Promise.resolve({ spent: 'maybe' } as never);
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
    for (const bad of [{ ...a, port: null }, { ...a, sessions: null }, { ...a, now: 5 }, { ...a, leaseSeconds: 0 }, { ...a, minConfirmations: 0 }, { ...a, now: () => -1 }]) {
      expect(await errReason(() => restoreRailgunWallet(bad as never))).toMatch(/^INVALID_INPUT|RECOVERY_SAFEGUARD_UNMET/);
    }
    expect(() => restoreSessionKey('nope')).toThrow();
  });
});

describe('end to end with the spend gate', () => {
  it('after restore, re-encoding the next inventory and a fresh scan let the gate pass; before, it refuses', async () => {
    const { port, sessions, args, nowValue } = setup({ intents: [SUBMITTED] });
    port.chains.get(31337)!.receipts.set(txN(5), { status: 'success', blockNumber: 150 });
    port.chains.get(31337)!.spent.set(txN(55), 150);
    const inv = await verified({ intents: [SUBMITTED] });
    const conf = { walletFingerprint: fingerprintOf(ADDRESS_A), method: 'seed-reentry-fingerprint-match' as const, confirmedAt: nowValue() };
    const gate = (inventory: VerifiedRailgunInventory, phase: Parameters<typeof assertRailgunSpendSafeguards>[0]['restorePhase']) => async () =>
      assertRailgunSpendSafeguards({ inventory, chainId: 31337, backupConfirmation: conf, openJournal: [], local: await port.readLocalState(31337), headBlock: 200, now: nowValue(), restorePhase: phase });
    expect(await errReason(gate(inv, await readRestorePhase(sessions, fingerprintOf(ADDRESS_A))))).toBe('RECOVERY_SAFEGUARD_UNMET/RESTORE_REQUIRED');
    const r = await restoreRailgunWallet(await args());
    expect(await errReason(gate(inv, r.phase))).toBe('RECONCILIATION_REQUIRED/UNRECONCILED_INTENTS');
    const next = await decodeInventory(await encodeInventory(r.nextInventory!));
    expect(await errReason(gate(next, await readRestorePhase(sessions, fingerprintOf(ADDRESS_A))))).toBe('NO_ERROR');
  });
});
