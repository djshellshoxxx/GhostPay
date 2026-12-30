// R3 regression tests for the third pass on src/recovery (GP-RAILGUN-01, C2V2-01 to 07, and the restore side of AB2-R3-02).
// Each test carries its finding id and was written to fail on the code before its fix, unless its comment says control.
import { describe, expect, it } from 'vitest';
import type { SettlementState } from '@ghostpay/settlement-provider';
import * as R from './index.js';
import type { InventoryChain, InventoryInput, InventoryIntent, JournalView, VerifiedRailgunInventory } from './inventory.js';
import type { RestoreArgs, RestoreReport } from './restore.js';
import type { SpendSafeguardInput } from './safeguards.js';
import {
  ADDRESS_A, FakeRestorePort, FakeRestorePortWithShieldLookup, PROXIES, baseInput, depositIntent, digestN, errReason, fingerprintOf, nodeSha256, shieldReceipt, spendIntent, spendReceipt, txN,
} from './recovery.testutil.js';

const NOW = 1_800_000_500;
const FP = fingerprintOf(ADDRESS_A);
const MALFORMED = 'INVALID_INPUT/INVENTORY_MALFORMED';
const ACK = { journalLossAcknowledged: true } as const;
const ALLOW_LOSS = { ...R.DEFAULT_SPEND_SAFEGUARD_POLICY, allowAcceptedJournalLoss: true };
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
const verified = async (over: Partial<InventoryInput> = {}): Promise<VerifiedRailgunInventory> => seal(baseInput({ intents: [], ...over }));
const detailOf = async (f: () => unknown): Promise<string> => {
  try {
    await f();
  } catch (e) {
    return `${String((e as { reason?: string }).reason)}/${String((e as { detail?: string | null }).detail)}`;
  }
  return 'NO_ERROR';
};
const live = (n: number, state: SettlementState, everSubmitted: boolean): JournalView => ({ intentDigest: digestN(n), state, everSubmitted });

function setup(inv: Partial<InventoryInput> = {}, port: FakeRestorePort = new FakeRestorePort()) {
  const sessions = new R.InMemoryRestoreSessionStore();
  const restore = async (over: Partial<RestoreArgs> = {}): Promise<RestoreReport> =>
    R.restoreRailgunWallet({ inventory: await verified(inv), port, sessions, now: () => NOW, random, minConfirmations: 3, railgunProxies: PROXIES, ...over });
  /** Finds the loss, waits it out and accepts it. */
  const accept = async (over: Partial<RestoreArgs> = {}): Promise<RestoreReport> => {
    await restore(over);
    for (const c of port.chains.values()) c.head += 3;
    return restore({ ...over, ...ACK });
  };
  return { port, sessions, restore, accept, chain: [...port.chains.values()][0]! };
}
async function gate(inventory: VerifiedRailgunInventory, s: { port: FakeRestorePort; sessions: R.RestoreSessionPort }, over: Partial<SpendSafeguardInput> = {}): Promise<string> {
  const chainId = [...s.port.chains.keys()][0]!;
  const input = {
    inventory, chainId, backupConfirmation: await R.confirmRailgunBackup({ walletFingerprint: FP, port: s.port, now: NOW }), openJournal: [], journalRecordCount: 0,
    local: await s.port.readLocalState(chainId), headBlock: s.port.chains.get(chainId)!.head, now: NOW, restorePhase: await R.readRestorePhase(s.sessions, FP), ...over,
  };
  return detailOf(() => R.assertRailgunSpendSafeguards(input));
}
const recOf = (r: RestoreReport, n: number) => r.reconciliations.find((x) => x.intentDigest === digestN(n));
type Export = Omit<R.NextInventoryInput, 'chainId' | 'journalRecordCount'> & { readonly chainId?: number };
const exportNext = (previous: VerifiedRailgunInventory, i: Export): R.RailgunRecoveryInventory => R.nextInventoryFrom(previous, { chainId: 31337, journalRecordCount: i.journal.length, ...i });

describe('AB2-R3-02 (restore side): a spend given up as possibly paid does not block the restore', () => {
  const paid = spendIntent(5, { state: 'abandoned', possiblyPaid: true });
  const spentByUnknown = (s: ReturnType<typeof setup>, at: number, hash?: string): void => {
    s.chain.spent.set(txN(55), at);
    if (hash !== undefined) s.chain.spentBy.set(txN(55), hash);
    s.chain.receipts.set(txN(9), spendReceipt('success', at, 777, [txN(55)]));
  };
  const journal = [live(5, 'abandoned', true)];

  it('AB2-R3-02: once the spending transaction is final it ends as abandoned and watched; without the acknowledgement it stays a conflict', async () => {
    for (const [hash, plain] of [[txN(9), 'conflict'], [undefined, 'unresolved']] as const) {
      for (const [intent, at, outcome, phase] of [
        [paid, 150, 'abandoned-watched', 'restored'], [paid, 199, plain, 'reconciling'], [spendIntent(5, { state: 'abandoned' }), 150, plain, 'reconciling'],
      ] as const) {
        const s = setup({ intents: [intent] });
        spentByUnknown(s, at, hash);
        const r = await s.restore({ journal });
        expect(recOf(r, 5)?.outcome).toBe(outcome);
        expect(r.phase).toBe(phase);
        if (phase !== 'restored') continue;
        expect(recOf(r, 5)).toMatchObject({ evidence: 'nullifiers-spent', recommendedState: null, block: 150, detail: 'possibly-paid-acknowledged' });
        expect(r.nextInventory?.intents[0]).toMatchObject({ state: 'abandoned', possiblyPaid: true });
        expect(await s.restore({ journal })).toEqual(r); // the stored session reads back
      }
    }
  });

  it('AB2-R3-02 (control): its own bound transaction still confirms it', async () => {
    const s = setup({ intents: [paid] });
    s.chain.spent.set(txN(55), 150);
    s.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)]));
    const r = await s.restore({ journal });
    expect(recOf(r, 5)).toMatchObject({ outcome: 'confirmed' });
    expect(r.nextInventory?.intents[0]).not.toHaveProperty('possiblyPaid');
  });

  it('AB2-R3-02: the mark is canonical, stays while the intent is abandoned, and leaves with that state', async () => {
    const inv = await verified({ intents: [paid] });
    expect(inv.intents[0]).toMatchObject({ possiblyPaid: true });
    expect(new TextDecoder().decode(await R.encodeInventory(R.buildInventory(baseInput({ intents: [spendIntent(5)] }))))).not.toContain('possiblyPaid');
    for (const intent of [{ ...paid, possiblyPaid: false }, { ...paid, possiblyPaid: 1 }]) {
      expect(await errReason(async () => verified({ intents: [intent as never] }))).toBe(MALFORMED);
    }
    expect((await verified({ intents: [{ ...paid, state: 'included' }] })).intents[0]).not.toHaveProperty('possiblyPaid');
    // the bindings of an unreadable record do not name it: what the previous inventory knew stays
    const next = (state: SettlementState) => exportNext(inv, { journal: [live(5, state, true)], intents: [spendIntent(5, { state, txHash: null, nullifiers: [], txKeccak: [] })], ownActivity: null });
    expect(next('abandoned').intents[0]).toMatchObject({ possiblyPaid: true });
    expect(next('included').intents[0]).not.toHaveProperty('possiblyPaid');
  });
});

describe('AB2-R3-02 (restore side): a payment of a lost journal that may already be made has an acknowledged end too', () => {
  const told = { possiblyPaidAcknowledged: [digestN(5)] };
  const END = { outcome: 'abandoned-watched', detail: 'possibly-paid-acknowledged' };
  const spend = (at = 150) => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    s.chain.spent.set(txN(55), at);
    s.chain.spentBy.set(txN(55), txN(9));
    s.chain.receipts.set(txN(9), spendReceipt('success', at, 777, [txN(55)]));
    return s;
  };

  it('AB2-R3-02: a spend whose notes an unknown transaction spent: the loss and this payment are acknowledged separately', async () => {
    const s = spend();
    expect(recOf(await s.accept(), 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'conflict' });
    expect(recOf(await s.restore(told), 5)).toMatchObject({ outcome: 'conflict' }); // the loss itself is not accepted
    expect(recOf(await s.restore({ ...ACK, possiblyPaidAcknowledged: [digestN(6)] }), 5)).toMatchObject({ outcome: 'conflict' });
    const r = await s.restore({ ...ACK, ...told });
    expect(recOf(r, 5)).toMatchObject({ ...END, evidence: 'nullifiers-spent', block: 150, recommendedState: 'abandoned' });
    expect(r).toMatchObject({ phase: 'restored', journalLossAccepted: true });
    const next = await seal(r.nextInventory!);
    expect(next.intents[0]).toMatchObject({ state: 'abandoned', everSubmitted: true, possiblyPaid: true });
    // it is not asked again, and the wallet can pay
    const again = await s.restore({ inventory: next, journal: [] });
    expect(recOf(again, 5)).toMatchObject(END);
    expect(await gate(await seal(again.nextInventory!), s, { policy: ALLOW_LOSS })).toBe('NO_ERROR');
  });

  it('AB2-R3-02: the same when the notes were spent after the loss was accepted', async () => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    const inventory = await seal((await s.accept()).nextInventory!);
    s.chain.spent.set(txN(55), 204);
    s.chain.head = 205;
    expect(recOf(await s.restore({ inventory, journal: [], ...told }), 5)).toMatchObject({ outcome: 'unresolved' }); // not final yet
    s.chain.head = 206;
    expect(recOf(await s.restore({ inventory, journal: [] }), 5)).toMatchObject({ outcome: 'unresolved' });
    const r = await s.restore({ inventory, journal: [], ...told });
    expect(recOf(r, 5)).toMatchObject({ ...END, recommendedState: null });
    expect(r.nextInventory?.intents[0]).toMatchObject({ possiblyPaid: true });
  });

  it('AB2-R3-02: a deposit whose note is on chain in a transaction that cannot be matched', async () => {
    const s = setup({ intents: [depositIntent(5)], journalRecordCount: 1 }, new FakeRestorePortWithShieldLookup());
    s.chain.receipts.set(txN(50), shieldReceipt('success', 150, 777, txN(65)));
    s.chain.shields.set(txN(65), txN(50));
    expect(recOf(await s.accept(), 5)).toMatchObject({ evidence: 'receipt-unbound', outcome: 'unresolved' });
    const r = await s.restore({ ...ACK, ...told });
    expect(recOf(r, 5)).toMatchObject({ ...END, evidence: 'receipt-unbound', block: 150 });
    const next = await seal(r.nextInventory!);
    expect(next.intents[0]).toMatchObject({ possiblyPaid: true });
    expect(recOf(await s.restore({ inventory: next, journal: [] }), 5)).toMatchObject(END);
    // a success that cannot be bound for lack of inputs is the same question
    const u = setup({ intents: [depositIntent(5, { txKeccak: [], npk: null })], journalRecordCount: 1 });
    u.chain.receipts.set(txN(5), shieldReceipt('success', 150, 5, txN(65)));
    expect(recOf(await u.accept(), 5)).toMatchObject({ outcome: 'unresolved', detail: 'receipt-unbindable' });
    expect(recOf(await u.restore({ ...ACK, ...told }), 5)).toMatchObject(END);
  });

  it('AB2-R3-02: it never covers a live record, better evidence, or a malformed list', async () => {
    const s = spend();
    expect(recOf(await s.restore({ ...told, journal: [live(5, 'submitted', true)] }), 5)).toMatchObject({ outcome: 'conflict' });
    const own = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    own.chain.spent.set(txN(55), 150);
    own.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)]));
    expect(recOf(await own.accept(told), 5)).toMatchObject({ outcome: 'confirmed' });
    const none = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    expect(recOf(await none.accept(told), 5)).toMatchObject({ evidence: 'not-found', detail: 'journal-loss-accepted' });
    for (const possiblyPaidAcknowledged of [true, digestN(5), ['x'], [5]]) {
      expect(await errReason(async () => s.restore({ possiblyPaidAcknowledged: possiblyPaidAcknowledged as never }))).toBe('INVALID_INPUT');
    }
  });
});

describe('C2V2-01: an intent given up with a lost journal, when that journal is back and never submitted it', () => {
  const early = (state: SettlementState = 'proving'): InventoryIntent => spendIntent(5, { state, everSubmitted: false, txHash: null, nullifiers: [], txKeccak: [] });
  const accepted = async () => {
    const s = setup({ intents: [early()], journalRecordCount: 1 }, new FakeRestorePortWithShieldLookup());
    const r = await s.accept();
    expect(recOf(r, 5)).toMatchObject({ outcome: 'abandoned-watched', detail: 'journal-loss-accepted' });
    const inventory = await seal(r.nextInventory!);
    // it may have been submitted after the export, so it is watched like any other
    expect(inventory.intents[0]).toMatchObject({ state: 'abandoned', everSubmitted: true, neverSeenSubmitted: true });
    return { ...s, inventory };
  };
  const usable = async (s: Awaited<ReturnType<typeof accepted>>, inventory: VerifiedRailgunInventory, journal: readonly JournalView[]): Promise<void> => {
    const r = await s.restore({ inventory, journal });
    expect(r).toMatchObject({ phase: 'restored', journalLossAccepted: true, unresolved: [] });
    const next = await seal(r.nextInventory!);
    expect(next.journalLossAcceptance?.intents).toEqual([]);
    expect(await gate(next, s, { openJournal: journal.map((j) => ({ ...j, state: 'abandoned' as const })), journalRecordCount: 1, policy: ALLOW_LOSS })).toBe('NO_ERROR');
  };

  it('C2V2-01: accept, journal back, restore, gate: the write-ahead rule applies again', async () => {
    for (const j of [live(5, 'proving', false), live(5, 'abandoned', false), live(5, 'failed', false)]) {
      const s = await accepted();
      const r = await s.restore({ inventory: s.inventory, journal: [j] });
      expect(recOf(r, 5)).toMatchObject({ evidence: 'write-ahead-not-submitted', outcome: 'not-sent', recommendedState: j.state === 'proving' ? 'abandoned' : j.state });
      expect(r.nextInventory?.intents[0]).toMatchObject({ everSubmitted: false, includedBlock: null });
      expect(r.nextInventory?.intents[0]).not.toHaveProperty('neverSeenSubmitted');
      await usable(s, s.inventory, [j]);
    }
  });

  it('C2V2-01: accept, journal back, export, restore, gate: the export follows the journal and records no new loss', async () => {
    for (const state of ['proving', 'abandoned'] as const) {
      const s = await accepted();
      const next = await seal(exportNext(s.inventory, { journal: [live(5, state, false)], intents: state === 'proving' ? [early()] : [], ownActivity: null }));
      expect(next).toMatchObject({ journalCoverage: 'lost', journalLossAcceptance: { acceptedAt: NOW, intents: [] } });
      expect(next.intents.map((i) => [i.state, i.everSubmitted])).toEqual(state === 'proving' ? [['proving', false]] : []);
      await usable(s, next, [live(5, state, false)]);
    }
  });

  it('C2V2-01: a second loss in between does not close the way', async () => {
    const s = await accepted();
    const D = depositIntent(8);
    const used = await seal(exportNext(s.inventory, { journal: [live(8, 'submitted', true)], intents: [D], ownActivity: null }));
    const wiped = await seal(exportNext(used, { journal: [], intents: [], ownActivity: null }));
    expect(wiped.journalLossAcceptance).toBeNull();
    const again = await seal((await s.accept({ inventory: wiped, journal: [] })).nextInventory!);
    expect(recOf(await s.restore({ inventory: again, journal: [live(5, 'proving', false)] }), 5)).toMatchObject({ outcome: 'not-sent' });
  });

  it('C2V2-01: once the live journal says that it was submitted, a later "never submitted" is a rollback again', async () => {
    const s = await accepted();
    const next = await seal(exportNext(s.inventory, { journal: [live(5, 'abandoned', true)], intents: [spendIntent(5, { state: 'abandoned' })], ownActivity: null }));
    expect(next.intents[0]).not.toHaveProperty('neverSeenSubmitted');
    expect(recOf(await s.restore({ inventory: next, journal: [live(5, 'proving', false)] }), 5)).toMatchObject({ evidence: 'journal-conflict', outcome: 'conflict' });
    expect(exportNext(next, { journal: [live(5, 'proving', false)], intents: [early()], ownActivity: null })).toMatchObject({ journalCoverage: 'lost', journalLossAcceptance: null });
  });

  it('C2V2-01: a restore whose journal shows it as submitted ends the mark as well', async () => {
    const s = await accepted();
    const next = await seal((await s.restore({ inventory: s.inventory, journal: [live(5, 'abandoned', true)] })).nextInventory!);
    expect(next.intents[0]).toMatchObject({ state: 'abandoned', everSubmitted: true });
    expect(next.intents[0]).not.toHaveProperty('neverSeenSubmitted');
  });

  it('C2V2-01: the mark is canonical and only an intent that an accepted loss made abandoned can hold it', async () => {
    const marked = spendIntent(5, { state: 'abandoned', neverSeenSubmitted: true });
    expect((await verified({ intents: [marked] })).intents[0]).toEqual(marked);
    expect(await errReason(async () => verified({ intents: [{ ...marked, neverSeenSubmitted: false as never }] }))).toBe(MALFORMED);
    for (const state of ['submitted', 'included', 'confirmed'] as const) expect((await verified({ intents: [{ ...marked, state }] })).intents[0]).not.toHaveProperty('neverSeenSubmitted');
  });
});

describe('C2V2-02: activity below the creation block is not forgotten while the first block is unknown', () => {
  const chain = (over: Partial<InventoryChain> = {}): InventoryChain => ({ chainId: 31337, creationBlock: 100, firstActivityBlock: null, lastFullScanBlock: 200, lastFullScanAt: NOW, lastActivityBlock: null, ...over });
  const none = { journal: [], intents: [], ownActivity: null };
  const planOf = (i: R.RailgunRecoveryInventory) => R.checkInventoryCompleteness(i, { journal: [] }).scanPlan[0];

  it('C2V2-02: two exports: notes at block 70 from a late scan, then own activity at 150', async () => {
    const one = await seal(exportNext(await verified({ chains: [chain()] }), { ...none, receivedActivity: { firstBlock: 70, lastBlock: 170, scannedFromBlock: 60 } }));
    expect(one.chains[0]).toMatchObject({ firstActivityBlock: 70, lastActivityBlock: 170 });
    const two = await seal(exportNext(one, { ...none, ownActivity: { firstBlock: 150, lastBlock: 150 } }));
    expect(two.chains[0]).toMatchObject({ firstActivityBlock: 70, lastActivityBlock: 170 });
    expect(planOf(two)).toMatchObject({ startBlock: 0, source: 'deployment-block' });
    const s = setup();
    s.port.engineAt(31337, 100, 200);
    expect(await gate(two, s, { restorePhase: null })).toBe('SCAN_INCOMPLETE/scan-starts-too-late');
  });

  it('C2V2-02: the same for a last activity and for own activity below the creation block', async () => {
    const last = exportNext(await verified({ chains: [chain({ lastActivityBlock: 80 })] }), { ...none, ownActivity: { firstBlock: 150, lastBlock: 150 } });
    expect(last.chains[0]).toMatchObject({ firstActivityBlock: 80, lastActivityBlock: 150 });
    const own = exportNext(await verified({ chains: [chain()] }), { ...none, ownActivity: { firstBlock: 90, lastBlock: 95 }, receivedActivity: { firstBlock: 85, lastBlock: 170, scannedFromBlock: 60 } });
    expect(own.chains[0]).toMatchObject({ firstActivityBlock: 85, lastActivityBlock: 170 });
  });

  it('C2V2-02 (control): received notes above the creation block still do not show that it is early enough', async () => {
    const n = await seal(exportNext(await verified({ chains: [chain()] }), { ...none, receivedActivity: { firstBlock: 120, lastBlock: 170, scannedFromBlock: 60 } }));
    expect(n.chains[0]).toMatchObject({ firstActivityBlock: null, lastActivityBlock: 170 });
    expect(planOf(n)).toMatchObject({ source: 'deployment-block' });
  });

  it('C2V2-02: a restore does not forget it either when it finds later activity', async () => {
    const s = setup({ chains: [chain({ lastActivityBlock: 80 })], intents: [spendIntent(5)] });
    s.chain.spent.set(txN(55), 150);
    s.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)]));
    const next = await seal((await s.restore({ journal: [live(5, 'submitted', true)] })).nextInventory!);
    expect(next.chains[0]).toMatchObject({ lastActivityBlock: 150 });
    expect(planOf(next)).toMatchObject({ source: 'deployment-block' });
    const later = exportNext(next, { ...none, journal: [live(5, 'confirmed', true)], ownActivity: { firstBlock: 150, lastBlock: 150 } });
    expect(planOf(later)).toMatchObject({ source: 'deployment-block' });
  });
});

describe('C2V2-03: a stored restore result belongs to the journal and the inventory it was made from', () => {
  const versionOf = async (s: ReturnType<typeof setup>): Promise<number> => (await s.sessions.get(R.restoreSessionKey(FP)))!.version;

  it('C2V2-03: a spend given up as notes-spent-elsewhere is judged again once the journal is back', async () => {
    const S = spendIntent(5, { nullifiers: [{ treeNumber: 0, nullifier: txN(551) }, { treeNumber: 0, nullifier: txN(552) }] });
    const s = setup({ intents: [S], journalRecordCount: 1 });
    s.chain.spent.set(txN(551), 150);
    s.chain.spentBy.set(txN(551), txN(9));
    expect(recOf(await s.accept(), 5)).toMatchObject({ outcome: 'abandoned-watched', detail: 'notes-spent-elsewhere' });
    const journal = [live(5, 'submitted', true)];
    const back = await s.restore({ journal });
    expect(back).toMatchObject({ phase: 'reconciling', unresolved: [digestN(5)], nextInventory: null });
    const fresh = setup({ intents: [S], journalRecordCount: 1 });
    fresh.chain.spent.set(txN(551), 150);
    fresh.chain.spentBy.set(txN(551), txN(9));
    expect(back.reconciliations).toEqual((await fresh.restore({ journal })).reconciliations);
  });

  it('C2V2-03: an intent that was submitted since is not reported as not sent', async () => {
    const s = setup({ intents: [spendIntent(5, { state: 'proving', everSubmitted: false, txHash: null })], journalRecordCount: 1 });
    expect(recOf(await s.restore({ journal: [live(5, 'proving', false)] }), 5)).toMatchObject({ outcome: 'not-sent' });
    const r = await s.restore({ journal: [live(5, 'submitted', true)] });
    expect(recOf(r, 5)).toMatchObject({ outcome: 'unresolved' });
    expect(r.phase).toBe('reconciling');
  });

  it('C2V2-03 (found by the model fuzz): a payment given up in the inventory is open again while the journal that is back holds it as submitted', async () => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    const inventory = await seal((await s.accept()).nextInventory!);
    const r = await s.restore({ inventory, journal: [live(5, 'submitted', true)] });
    expect(recOf(r, 5)).toMatchObject({ evidence: 'not-found', outcome: 'unresolved' });
    expect(r).toMatchObject({ phase: 'reconciling', nextInventory: null });
    // given up there as well, with its evidence: settled
    expect((await s.restore({ inventory, journal: [live(5, 'abandoned', true)] })).phase).toBe('restored');
  });

  it('C2V2-03: another inventory under the same sequence is not answered from the stored result', async () => {
    const s = setup();
    const journal = [live(5, 'submitted', true)];
    expect((await s.restore({ inventory: await verified({ intents: [spendIntent(6, { state: 'abandoned' })] }), journal: [...journal, live(6, 'abandoned', true)] })).phase).toBe('reconciling');
    const old = setup();
    expect((await old.restore({ journal: [] })).phase).toBe('restored');
    const r = await old.restore({ inventory: await verified({ intents: [spendIntent(5, { state: 'abandoned' })] }), journal: [] });
    expect(r.reconciliations).toHaveLength(1);
  });

  it('C2V2-03: the same journal in any order is still answered without a write; a session without the new field is run again', async () => {
    const s = setup({ intents: [spendIntent(5, { state: 'abandoned' })] });
    const journal = [live(5, 'abandoned', true), live(6, 'confirmed', true)];
    const first = await s.restore({ journal });
    const version = await versionOf(s);
    expect(await s.restore({ journal: [...journal].reverse() })).toEqual(first);
    expect(await versionOf(s)).toBe(version);
    const key = R.restoreSessionKey(FP);
    const [head, , body] = new TextDecoder().decode((await s.sessions.get(key))!.payload).split('\n') as [string, string, string];
    const { basis, ...rest } = JSON.parse(body) as Record<string, unknown>;
    expect(basis).toMatch(/^sha256:[0-9a-f]{64}$/);
    const put = async (o: object): Promise<void> => {
      const b = JSON.stringify(o);
      const at = await versionOf(s);
      await s.sessions.compareAndSet(key, at, { key, version: at + 1, payload: new TextEncoder().encode(`${head}\n${nodeSha256(`${head}\n${b}`)}\n${b}`) });
    };
    await put(rest);
    const before = await versionOf(s);
    expect((await s.restore({ journal })).phase).toBe('restored');
    expect(await versionOf(s)).toBeGreaterThan(before);
    await put({ ...rest, basis: 'x' });
    expect(await errReason(async () => s.restore({ journal }))).toMatch(/SESSION_CORRUPT/);
  });
});

describe('C2V2-05: accepting a loss never gives up a deposit whose note nobody looked for', () => {
  const noHash = depositIntent(5, { txHash: null });

  it('C2V2-05: without the Shield lookup a deposit stays unresolved and the detail names the missing search', async () => {
    const s = setup({ intents: [noHash], journalRecordCount: 1 });
    s.chain.receipts.set(txN(50), shieldReceipt('success', 150, 5, txN(65))); // it landed; this adapter cannot tell
    const r = await s.accept();
    expect(recOf(r, 5)).toMatchObject({ evidence: 'not-found', outcome: 'unresolved', detail: 'shield-search-missing', recommendedState: null });
    expect(r).toMatchObject({ phase: 'reconciling', journalLossAccepted: false, nextInventory: null });
    // an adapter with the lookup finds it
    const w = new FakeRestorePortWithShieldLookup();
    const t = setup({ intents: [noHash], journalRecordCount: 1 }, w);
    t.chain.receipts.set(txN(50), shieldReceipt('success', 150, 5, txN(65)));
    t.chain.shields.set(txN(65), txN(50));
    expect(recOf(await t.accept(), 5)).toMatchObject({ evidence: 'shield-event', outcome: 'confirmed', block: 150 });
    // and one that finds nothing may give it up, as may a spend without the lookup
    expect(recOf(await setup({ intents: [noHash], journalRecordCount: 1 }, new FakeRestorePortWithShieldLookup()).accept(), 5)).toMatchObject({ outcome: 'abandoned-watched', detail: 'journal-loss-accepted' });
    expect(recOf(await setup({ intents: [spendIntent(5)], journalRecordCount: 1 }).accept(), 5)).toMatchObject({ outcome: 'abandoned-watched' });
  });

  it('C2V2-05: a recorded transaction that carries the own note is never given up, although its calldata differs', async () => {
    for (const Port of [FakeRestorePort, FakeRestorePortWithShieldLookup]) {
      for (const railgunProxies of [PROXIES, undefined]) {
        const s = setup({ intents: [depositIntent(5)], journalRecordCount: 1 }, new Port());
        s.chain.receipts.set(txN(5), shieldReceipt('success', 150, 777, txN(65)));
        const r = await s.accept(railgunProxies === undefined ? { railgunProxies: {} } : { railgunProxies });
        expect(recOf(r, 5)).toMatchObject({ evidence: 'receipt-unbound', outcome: 'unresolved' });
        expect(recOf(r, 5)).not.toHaveProperty('detail');
        expect(r.phase).toBe('reconciling');
      }
    }
    // control: a foreign note in the recorded transaction is no hint; the search then decides
    const s = setup({ intents: [depositIntent(5)], journalRecordCount: 1 }, new FakeRestorePortWithShieldLookup());
    s.chain.receipts.set(txN(5), shieldReceipt('success', 150, 777, txN(66)));
    expect(recOf(await s.accept(), 5)).toMatchObject({ outcome: 'abandoned-watched', detail: 'journal-loss-accepted' });
  });

  it('C2V2-05: a deposit whose note the lookup found is not given up and not failed while its transaction cannot be read', async () => {
    for (const reverted of [false, true]) {
      const s = setup({ intents: [reverted ? depositIntent(5) : noHash], journalRecordCount: 1 }, new FakeRestorePortWithShieldLookup());
      s.chain.shields.set(txN(65), txN(50)); // the log is there, the receipt is not (another node answered)
      if (reverted) s.chain.receipts.set(txN(5), shieldReceipt('reverted', 150, 5, txN(65)));
      const r = await s.accept();
      expect(recOf(r, 5)).toMatchObject({ outcome: 'unresolved', recommendedState: null });
      expect(r).toMatchObject({ phase: 'reconciling', journalLossAccepted: false });
      s.chain.receipts.set(txN(50), shieldReceipt('success', 150, 5, txN(65)));
      expect(recOf(await s.accept(), 5)).toMatchObject({ evidence: 'shield-event', outcome: 'confirmed' });
    }
  });
});

describe('C2V2-07: conditions that had no test', () => {
  it('C2V2-07: one chain without a deployment block is enough to refuse the acceptance', async () => {
    const chains = [11155111, 84532].map((chainId) => ({ ...baseInput().chains[0]!, chainId }));
    const s = setup({ chains, intents: [], journalCoverage: 'lost' }, new FakeRestorePort([11155111, 84532]));
    const opts = { minConfirmations: 12 };
    await s.restore(opts);
    for (const c of s.port.chains.values()) c.head += 12;
    expect(await detailOf(async () => s.restore({ ...opts, ...ACK }))).toBe('INVENTORY_INCOMPLETE/scan-start-unknown');
    expect((await s.restore({ ...opts, ...ACK, deploymentBlocks: { 11155111: 1, 84532: 5 } })).phase).toBe('restored');
  });

  it('C2V2-07: a session never says restored when the report could not be built', async () => {
    const s = setup({ intents: [], sequence: Number.MAX_SAFE_INTEGER });
    for (let k = 0; k < 2; k++) {
      expect(await errReason(async () => s.restore({ journal: [] }))).toBe(MALFORMED);
      expect(await R.readRestorePhase(s.sessions, FP)).toBe('reconciling');
    }
  });
});

// Review of the fixes above (R3SR-V2-04, 06).

describe('R3SR-V2-04: conditions of the restore that had no test', () => {
  const told = { possiblyPaidAcknowledged: [digestN(5)] };

  it('R3SR-V2-04 (control): a payment that the inventory saw as submitted gets no mark from an accepted loss, so a rolled back journal is a contradiction', async () => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    const inventory = await seal((await s.accept()).nextInventory!);
    expect(inventory.intents[0]).toMatchObject({ state: 'abandoned', everSubmitted: true });
    expect(inventory.intents[0]).not.toHaveProperty('neverSeenSubmitted');
    const back = [live(5, 'proving', false)];
    const r = await s.restore({ inventory, journal: back });
    expect(recOf(r, 5)).toMatchObject({ evidence: 'journal-conflict', outcome: 'conflict' });
    expect(r).toMatchObject({ phase: 'reconciling', nextInventory: null });
    const next = await seal(exportNext(inventory, { journal: back, intents: [spendIntent(5, { state: 'proving', everSubmitted: false, txHash: null, nullifiers: [], txKeccak: [] })], ownActivity: null }));
    expect(next).toMatchObject({ journalCoverage: 'lost', journalLossAcceptance: null });
    expect(next.intents[0]).toMatchObject({ state: 'abandoned', everSubmitted: true });
    const lost = setup();
    lost.port.engineAt(31337, 0, 200);
    expect(await gate(next, lost, { openJournal: back, journalRecordCount: 1, policy: ALLOW_LOSS, restorePhase: null })).toMatch(/^INVENTORY_INCOMPLETE\//);
  });

  it('R3SR-V2-04 (control): a deposit in a transaction that is not final cannot be given up as possibly paid', async () => {
    for (const lookup of [true, false]) {
      const s = setup({ intents: [depositIntent(5, lookup ? { txHash: null } : {})], journalRecordCount: 1 }, new FakeRestorePortWithShieldLookup());
      await s.restore();
      s.chain.head += 3;
      s.chain.receipts.set(txN(lookup ? 50 : 5), shieldReceipt('success', s.chain.head - 1, 777, txN(65)));
      if (lookup) s.chain.shields.set(txN(65), txN(50));
      const early = await s.restore({ ...ACK, ...told });
      expect(recOf(early, 5)).toMatchObject({ evidence: 'receipt-unbound', outcome: 'unresolved', recommendedState: null });
      expect(early).toMatchObject({ phase: 'reconciling', journalLossAccepted: false });
      s.chain.head += 1;
      expect(recOf(await s.restore({ ...ACK, ...told }), 5)).toMatchObject({ outcome: 'abandoned-watched', detail: 'possibly-paid-acknowledged' });
    }
  });

  it('R3SR-V2-04 (control): a payment that the live journal watches is given up there, not by the restore option', async () => {
    const s = setup({ intents: [spendIntent(5, { state: 'abandoned' })], journalRecordCount: 1 });
    s.chain.spent.set(txN(55), 150);
    s.chain.spentBy.set(txN(55), txN(9));
    s.chain.receipts.set(txN(9), spendReceipt('success', 150, 777, [txN(55)]));
    const r = await s.restore({ ...told, journal: [live(5, 'abandoned', true)] });
    expect(recOf(r, 5)).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'conflict' });
    expect(r).toMatchObject({ phase: 'reconciling', nextInventory: null });
  });
});

describe('R3SR-V2-06: a payment that the wallet had already seen included', () => {
  /** A wrapper contract carried the payment: another target, other calldata. The provider judged it by its outputs. */
  const wrapped = (kind: 'spend' | 'deposit', at = 150) => kind === 'spend' ? spendReceipt('success', at, 777, [txN(55)], { to: `0x${'77'.repeat(20)}` }) : shieldReceipt('success', at, 777, txN(65), { to: `0x${'77'.repeat(20)}` });
  const intent = (kind: 'spend' | 'deposit', includedBlock: number | null, over: Partial<InventoryIntent> = {}): InventoryIntent =>
    (kind === 'spend' ? spendIntent : depositIntent)(5, { state: includedBlock === null ? 'submitted' : 'included', includedBlock, ...over });
  const landed = (i: InventoryIntent, kind: 'spend' | 'deposit', at = 150) => {
    const s = setup({ intents: [i], journalRecordCount: 1 }, new FakeRestorePortWithShieldLookup());
    s.chain.receipts.set(txN(5), wrapped(kind, at));
    if (kind === 'spend') {
      s.chain.spent.set(txN(55), at);
      s.chain.spentBy.set(txN(55), txN(5));
    } else s.chain.shields.set(txN(65), txN(5));
    return s;
  };

  it('R3SR-V2-06: the recorded transaction with its block still counts as this payment after the journal is lost', async () => {
    for (const kind of ['spend', 'deposit'] as const) {
      const s = landed(intent(kind, 150), kind);
      const r = await s.restore();
      expect(recOf(r, 5), kind).toMatchObject({ evidence: 'receipt-success', outcome: 'confirmed', block: 150, recommendedState: 'confirmed' });
      expect(r).toMatchObject({ phase: 'restored', unresolved: [] });
      expect(r.nextInventory?.intents[0]).toMatchObject({ state: 'confirmed', includedBlock: 150 });
      // mined again elsewhere and not final yet
      expect(recOf(await landed(intent(kind, 150), kind, 199).restore(), 5)).toMatchObject({ outcome: 'included', block: 199 });
      // also for one that an accepted loss gave up before
      expect(recOf(await landed(intent(kind, 150, { state: 'abandoned' }), kind).restore(), 5)).toMatchObject({ outcome: 'confirmed' });
    }
  });

  it('R3SR-V2-06 (control): without the block, without the effect, or in another transaction it is not', async () => {
    for (const kind of ['spend', 'deposit'] as const) {
      expect(recOf(await landed(intent(kind, null), kind).restore(), 5)?.outcome, kind).not.toBe('confirmed');
      expect(recOf(await landed(intent(kind, 150, { txKeccak: [] }), kind).restore(), 5)?.outcome, kind).not.toBe('confirmed');
      const other = landed(intent(kind, 150, { txHash: txN(6) }), kind);
      expect(recOf(await other.restore(), 5)?.outcome, kind).not.toBe('confirmed');
      // the call to the wrapper succeeded, the payment in it did not
      const empty = setup({ intents: [intent(kind, 150)], journalRecordCount: 1 }, new FakeRestorePortWithShieldLookup());
      empty.chain.receipts.set(txN(5), { ...wrapped(kind), logs: [] } as never);
      expect(recOf(await empty.restore(), 5), kind).toMatchObject({ evidence: 'receipt-unbound', outcome: 'unresolved' });
      // an event of another contract is no evidence, and without the proxy nothing can be checked
      const foreign = landed(intent(kind, 150), kind);
      expect(recOf(await foreign.restore({ railgunProxies: { 31337: `0x${'11'.repeat(20)}` } }), 5)?.outcome, kind).not.toBe('confirmed');
      expect(recOf(await landed(intent(kind, 150), kind).restore({ railgunProxies: {} }), 5)?.outcome, kind).not.toBe('confirmed');
    }
  });
});

describe('R3SR-V2-03 (found by the model fuzz): a reverted deposit without the Shield lookup', () => {
  /** Transaction 5 reverted for good. The same calldata was sent again and landed in transaction 50. */
  const twice = (port: FakeRestorePort) => {
    const s = setup({ intents: [depositIntent(5)], journalRecordCount: 1 }, port);
    s.chain.receipts.set(txN(5), shieldReceipt('reverted', 100, 5, txN(65)));
    s.chain.receipts.set(txN(50), shieldReceipt('success', 120, 5, txN(65)));
    s.chain.shields.set(txN(65), txN(50));
    return s;
  };
  it('R3SR-V2-03: it is not reported as failed, because nobody looked for a second copy', async () => {
    const s = twice(new FakeRestorePort());
    const missing = { evidence: 'receipt-reverted', outcome: 'unresolved', recommendedState: null, detail: 'shield-search-missing' };
    expect(recOf(await s.restore(), 5)).toMatchObject(missing);
    s.chain.head += 3;
    const r = await s.restore(ACK);
    expect(recOf(r, 5)).toMatchObject(missing);
    expect(r).toMatchObject({ phase: 'reconciling', nextInventory: null });
  });
  it('R3SR-V2-03 (control): with the lookup the copy is found, or its absence ends the deposit; a journal that says failed had searched', async () => {
    expect(recOf(await twice(new FakeRestorePortWithShieldLookup()).restore(), 5)).toMatchObject({ evidence: 'shield-event', outcome: 'confirmed' });
    const none = twice(new FakeRestorePortWithShieldLookup());
    none.chain.shields.clear();
    expect(recOf(await none.restore(), 5)).toMatchObject({ evidence: 'receipt-reverted', outcome: 'failed', recommendedState: 'failed' });
    const known = twice(new FakeRestorePort());
    expect(recOf(await known.restore({ journal: [live(5, 'failed', true)] }), 5)).toMatchObject({ evidence: 'receipt-reverted', outcome: 'failed' });
  });
});
