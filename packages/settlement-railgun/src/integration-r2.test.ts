// R2 integration-round tests (GP-RAILGUN-01, int-r2): the adapter and settlement-provider R2 work (AB2) wired to the
// R2 recovery API (C2: nextInventoryFrom, acceptJournalLoss, RECOVERY_DETAILS). Each test name starts with the finding id
// it closes. Written before the wiring (red log in the int-r2 report). Synthetic data only: FakeChain, fake engine port,
// captured anvil fixtures. No network.
import { InMemoryIntentJournal, SettlementGuard, createIntent, intentDigest, type Operation, type SettlementIntent } from '@ghostpay/settlement-provider';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { RailgunProviderOptions, RailgunRecoveryState } from './provider.js';
import {
  InMemoryRestoreSessionStore, acceptJournalLoss, decodeInventory, encodeInventory, isRecoveryError, nextInventoryFrom, planJournalLossAcceptance,
  railgunWalletFingerprint, readRestorePhase, restoreRailgunWallet, type LocalEngineState, type RailgunRecoveryInventory, type RailgunRestorePort,
  type ReceiptEvidence, type RestorePhase, type VerifiedRailgunInventory,
} from './recovery/index.js';
import {
  DEPOSITOR, NOW, PAYEE_0ZK, PAYER_0ZK, SUBMITTER, TOKEN, authorizeReviewed, harness, lower, receiptOf, type Harness,
} from './testkit.testutil.js';

const intent = (operation: Operation, amount: bigint, recipient: string, over: Partial<SettlementIntent> = {}): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient, createdAt: NOW, expiresAt: NOW + 600, ...over,
});
const deposit = (o: Partial<SettlementIntent> = {}): SettlementIntent => intent('deposit', 1_000_000n, PAYER_0ZK, o);
const transfer = (o: Partial<SettlementIntent> = {}): SettlementIntent => intent('private-transfer', 250_000n, PAYEE_0ZK, o);
const shieldHash = lower(CAPTURE.shield.receipt.transactionHash);

const stateOf = (s: Harness): Promise<RailgunRecoveryState> => (s.options.recoveryState as NonNullable<RailgunProviderOptions['recoveryState']>)();
const verified = async (inv: RailgunRecoveryInventory | null): Promise<VerifiedRailgunInventory> => decodeInventory(await encodeInventory(inv as RailgunRecoveryInventory));

/** `reason/detail` of a recovery refusal, `code/reason` of an adapter refusal, `code` otherwise, or `accepted`. */
async function refusal(p: unknown): Promise<string> {
  try {
    await (typeof p === 'function' ? (p as () => unknown)() : p);
  } catch (e) {
    if (isRecoveryError(e)) return `${e.reason}/${String(e.detail)}`;
    if (isRailgunError(e)) return `${e.code}/${e.reason}`;
    return String((e as { code?: unknown }).code ?? e);
  }
  return 'accepted';
}

/** Restore port over the harness chain for the payer wallet (engine scanned from genesis to the head). */
function restorePort(s: Pick<Harness, 'chain'>, fp: string): RailgunRestorePort {
  const local: LocalEngineState = { walletLoaded: true, scannedToBlock: Number(s.chain.block), scannedAt: NOW, walletFingerprint: fp, scannedFromBlock: 0 };
  return {
    deriveRailgunAddress: () => Promise.resolve(PAYER_0ZK),
    readLocalState: () => Promise.resolve(local),
    headBlock: () => Promise.resolve(Number(s.chain.block)),
    scan: async (_c, _from, checkpoint) => {
      await checkpoint(Number(s.chain.block));
      return Number(s.chain.block);
    },
    nullifierStatus: (_c, _t, n) => Promise.resolve(s.chain.spent.has(`0:${n}`) ? { spent: true, blockNumber: 1 } : { spent: false }),
    receipt: async (_c, h): Promise<ReceiptEvidence> => {
      const rc = await s.chain.getTransactionReceipt(h as Hex);
      const tx = await s.chain.getTransaction(h as Hex);
      if (rc === null || tx === null) return { status: 'not-found' };
      return { status: rc.status, blockNumber: Number(rc.blockNumber), to: rc.to, input: tx.input, logs: rc.logs };
    },
  };
}

/** The pre-submission stub payload the provider writes at `acquire` (identity seal in the harness). */
const stubPayload = (op: Operation): Uint8Array => new TextEncoder().encode(JSON.stringify({
  v: 2, op, tree: 0, nullifiers: [], npk: null, txKeccak: [], submittedAtBlock: null, submitter: null, expected: null, feeCheck: null,
}));

describe('R2-INT REG-4: the provider bindings and the recovery builder (nextInventoryFrom) agree', () => {
  it('R2-INT REG-4: the bindings are a nextInventoryFrom update as they are; with previous they carry that builder\'s result', async () => {
    const a = await harness();
    await authorizeReviewed(a, transfer(), { from: SUBMITTER });
    const prev = (await stateOf(a)).inventory;
    const b = await a.provider.recoveryBindings();
    expect(b).toMatchObject({ chainId: 31337, journalRecordCount: 1, journalCoverage: 'complete', carriedForward: [], nextInventory: null });
    const next = nextInventoryFrom(prev, b);
    expect(next).toMatchObject({ journalCoverage: 'complete', journalRecordCount: 1, sequence: prev.sequence + 1 });
    const withPrev = await a.provider.recoveryBindings({ previous: prev });
    expect(withPrev.nextInventory).toEqual(next);
    // With or without previous the live fields are the same (the live journal only).
    expect({ journal: withPrev.journal, intents: withPrev.intents, count: withPrev.journalRecordCount }).toEqual({ journal: b.journal, intents: b.intents, count: b.journalRecordCount });
    const scanned = await a.provider.recoveryBindings({ previous: prev, lastFullScan: { block: 77, at: NOW + 5 } });
    expect(scanned.nextInventory?.chains[0]).toMatchObject({ lastFullScanBlock: 77, lastFullScanAt: NOW + 5 });
    expect(await refusal(a.provider.recoveryBindings({ lastFullScan: { block: 77, at: NOW } }))).toBe('INVALID_INPUT');
    expect(await refusal(a.provider.recoveryBindings({ previous: prev, lastFullScan: { block: -1, at: NOW } }))).toBe('INVALID_INPUT');
  });

  it('R2-INT REG-4: a journal that lost only final records stays lost when its bindings go through nextInventoryFrom', async () => {
    const a = await harness();
    const D = deposit();
    await authorizeReviewed(a, D, { from: DEPOSITOR });
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect((await a.provider.reconcile({ intentDigest: await intentDigest(D), txHash: shieldHash })).state).toBe('confirmed');
    const current = (await stateOf(a)).inventory;
    expect(current).toMatchObject({ journalRecordCount: 1, intents: [] });
    const c = await harness({ chain: a.chain, journal: new InMemoryIntentJournal(), over: { operations: ['deposit'], recoveryState: undefined } as never });
    const bd = await c.provider.recoveryBindings({ previous: current });
    expect(bd).toMatchObject({ journalCoverage: 'lost', journalRecordCount: 0 });
    // The live bindings fed to the builder do not hide the shorter journal (no inflated record count).
    expect(nextInventoryFrom(current, bd).journalCoverage).toBe('lost');
    expect(bd.nextInventory).toMatchObject({ journalCoverage: 'lost', journalRecordCount: 1 });
  });

  it('R2-INT REG-4: a journal that went backwards (submitted, now authorized) is lost; the submitted copy is kept and spends stay refused', async () => {
    const a = await harness();
    const S = transfer();
    const dS = await intentDigest(S);
    await authorizeReviewed(a, S, { from: SUBMITTER });
    const vault = await stateOf(a);
    expect(vault.inventory.intents).toMatchObject([{ intentDigest: dS, state: 'submitted', everSubmitted: true }]);
    // An older copy of the journal comes back (e.g. a restored device profile): S is only `authorized` there.
    const older = new InMemoryIntentJournal();
    await new SettlementGuard(older).acquire(dS, stubPayload('private-transfer'));
    let stored = vault.inventory;
    const c = await harness({ chain: a.chain, journal: older, over: { recoveryState: () => Promise.resolve({ ...vault, inventory: stored }) } });
    const bd = await c.provider.recoveryBindings({ previous: stored });
    expect(bd.intents).toMatchObject([{ intentDigest: dS, state: 'authorized', everSubmitted: false }]);
    expect(bd).toMatchObject({ journalCoverage: 'lost', carriedForward: [dS] });
    expect(bd.nextInventory?.intents).toMatchObject([{ intentDigest: dS, state: 'submitted', everSubmitted: true }]);
    stored = await verified(bd.nextInventory);
    expect(await refusal(authorizeReviewed(c, transfer({ createdAt: NOW + 1 }), { from: SUBMITTER }))).toBe('INVENTORY_INCOMPLETE/journal-lost');
  });
});

describe('R2-INT REG-2 / REG-4: refusals name their cause and the journal-loss exit runs through the provider bindings', () => {
  it('R2-INT REG-2: the deposit gate\'s INVENTORY_INCOMPLETE carries the recovery detail (journal-behind, then journal-lost)', async () => {
    const a = await harness();
    await authorizeReviewed(a, transfer(), { from: SUBMITTER });
    const vault = await stateOf(a);
    let stored = vault.inventory;
    const b = await harness({ chain: a.chain, over: { recoveryState: () => Promise.resolve({ ...vault, inventory: stored }) } });
    expect(await refusal(authorizeReviewed(b, deposit(), { from: DEPOSITOR }))).toBe('INVENTORY_INCOMPLETE/journal-behind');
    stored = await verified((await b.provider.recoveryBindings({ previous: stored })).nextInventory);
    expect(stored.journalCoverage).toBe('lost');
    expect(await refusal(authorizeReviewed(b, deposit(), { from: DEPOSITOR }))).toBe('INVENTORY_INCOMPLETE/journal-lost');
    expect(await b.journal.list()).toEqual([]);
  });

  it('R2-INT REG-2: lost journal -> spend refused (journal-lost) -> restore -> acceptJournalLoss(update = bindings) -> restore -> spend passes', async () => {
    const a = await harness();
    const S = transfer();
    const dS = await intentDigest(S);
    await authorizeReviewed(a, S, { from: SUBMITTER });
    const vault = await stateOf(a);
    const fp = await railgunWalletFingerprint(PAYER_0ZK);
    const sessions = new InMemoryRestoreSessionStore();
    let stored = vault.inventory;
    let phase: RestorePhase | null = null;
    const b = await harness({
      chain: a.chain, journal: new InMemoryIntentJournal(), over: { recoveryState: () => Promise.resolve({ ...vault, inventory: stored, restorePhase: phase }) },
    });
    const next = transfer({ createdAt: NOW + 1 });
    expect(await refusal(authorizeReviewed(b, next, { from: SUBMITTER }))).toBe('INVENTORY_INCOMPLETE/journal-behind');
    // 1. Re-export as documented: the loss is recorded (sticky) and S is kept.
    const bd = await b.provider.recoveryBindings({ previous: stored });
    expect(bd).toMatchObject({ journalCoverage: 'lost', carriedForward: [dS], intents: [], journalRecordCount: 0 });
    stored = await verified(bd.nextInventory);
    expect(await refusal(authorizeReviewed(b, next, { from: SUBMITTER }))).toBe('INVENTORY_INCOMPLETE/journal-lost');
    // 2. Restore with the provider's journal, proxies and depth: coverage lost, S has no chain evidence (untracked).
    const restore = (inventory: VerifiedRailgunInventory, journal: typeof bd.journal) => restoreRailgunWallet({
      inventory, port: restorePort(b, fp), sessions, now: () => NOW, journal, railgunProxies: bd.railgunProxies, minConfirmations: bd.minConfirmations,
    });
    const report = await restore(stored, bd.journal);
    expect(report.journalCoverage).toBe('lost');
    expect(planJournalLossAcceptance(report, bd.journal)).toEqual({ acceptable: true, untracked: [dS], replayable: [], blocking: [] });
    // 3. Accept with the live bindings as the update, as they are.
    expect(await refusal(() => acceptJournalLoss({ report, update: bd, userAcknowledged: false as never, now: NOW }))).toBe('INVALID_INPUT');
    const accepted = acceptJournalLoss({ report, update: await b.provider.recoveryBindings(), userAcknowledged: true, now: NOW });
    expect(accepted.untracked).toEqual([dS]);
    stored = await verified(accepted.inventory);
    expect(stored).toMatchObject({ journalCoverage: 'complete', journalLossAcceptedAt: NOW, intents: [], journalRecordCount: 0 });
    // 4. Restore with the accepted inventory; the gate passes once the restore finished.
    expect((await restore(stored, (await b.provider.recoveryBindings()).journal)).phase).toBe('restored');
    phase = await readRestorePhase(sessions, fp);
    expect(phase).toBe('restored');
    expect((await authorizeReviewed(b, next, { from: SUBMITTER })).operation).toBe('private-transfer');
    // 5. Re-exports keep the acceptance time.
    expect((await b.provider.recoveryBindings({ previous: stored })).nextInventory).toMatchObject({ journalCoverage: 'complete', journalLossAcceptedAt: NOW });
  });
});
