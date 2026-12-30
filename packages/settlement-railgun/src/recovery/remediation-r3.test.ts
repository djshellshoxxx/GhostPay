// R3 regression tests for the third pass on src/recovery (GP-RAILGUN-01, C2V2-01 to 07, and the restore side of AB2-R3-02).
// Each test carries its finding id and was written to fail on the code before its fix, unless its comment says control.
import { describe, expect, it } from 'vitest';
import type { SettlementState } from '@ghostpay/settlement-provider';
import * as R from './index.js';
import type { InventoryChain, InventoryInput, InventoryIntent, JournalView, VerifiedRailgunInventory } from './inventory.js';
import type { RestoreArgs, RestoreReport } from './restore.js';
import type { SpendSafeguardInput } from './safeguards.js';
import {
  ADDRESS_A, FakeRestorePort, FakeRestorePortWithShieldLookup, PROXIES, baseInput, depositIntent, digestN, errReason, fingerprintOf, keccakN, shieldReceipt, spendIntent, spendReceipt, txN,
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
    for (const intent of [{ ...paid, possiblyPaid: false }, { ...paid, possiblyPaid: 1 }, { ...depositIntent(5, { state: 'abandoned' }), possiblyPaid: true }]) {
      expect(await errReason(async () => verified({ intents: [intent as never] }))).toBe(MALFORMED);
    }
    expect((await verified({ intents: [{ ...paid, state: 'included' }] })).intents[0]).not.toHaveProperty('possiblyPaid');
    // the bindings of an unreadable record do not name it: what the previous inventory knew stays
    const next = (state: SettlementState) => exportNext(inv, { journal: [live(5, state, true)], intents: [spendIntent(5, { state, txHash: null, nullifiers: [], txKeccak: [] })], ownActivity: null });
    expect(next('abandoned').intents[0]).toMatchObject({ possiblyPaid: true });
    expect(next('included').intents[0]).not.toHaveProperty('possiblyPaid');
  });
});
