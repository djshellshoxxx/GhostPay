// UI model tests for the recovery side of the merged R2 behaviour (GP-RAILGUN-01): lost journal, reconciliation details,
// unreadable records and the age of a backup confirmation. Each test is named with its finding id. "Real restore" and
// "real provider" mean that the view input comes from the module over synthetic data.
import { describe, expect, it } from 'vitest';
import * as R from './recovery/index.js';
import type { Reconciliation, ReconciliationDetail, RestoreArgs, RestoreReport } from './recovery/restore.js';
import { FakeRestorePort, FakeRestorePortWithShieldLookup, PROXIES, baseInput, depositIntent, digestN, fingerprintOf, ADDRESS_A, shieldReceipt, spendIntent, spendReceipt, txN } from './recovery/recovery.testutil.js';
import { SettlementError, createIntent, intentDigest, type JournalRecord, type SettlementState } from '@ghostpay/settlement-provider';
import { RailgunSettlementError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { SealContext } from './provider.js';
import { DEPOSITOR, NOW as PROVIDER_NOW, PAYER_0ZK, TOKEN, authorizeReviewed, harness, lower, receiptOf, syntheticDeployment } from './testkit.testutil.js';
import {
  backupStatusView, journalLossReviewView, localStateView, possiblyPaidReviewView, reconcileView, reconciliationItemView, restoreReportView as reportViewOf, settlementErrorView, unreadableRecordsView,
  type JournalLossReviewInput, type RestoreInputs, type UnreadableRecordsInput,
} from './ui-model.js';
import { BANNED_COPY, allStrings } from './ui-model.testutil.js';

const NOW = 1_800_000_500;

function clean(v: unknown): void {
  for (const s of allStrings(v)) {
    expect(s, s).toMatch(/\S/);
    expect(s, s).not.toMatch(BANNED_COPY);
  }
}

let counter = 0;
const random = (b: Uint8Array): Uint8Array => {
  counter += 1;
  b.fill(0);
  b[15] = counter & 0xff;
  return b;
};
function setup(inv: Parameters<typeof baseInput>[0] = {}, port: FakeRestorePort = new FakeRestorePort()) {
  const sessions = new R.InMemoryRestoreSessionStore();
  const args = async (over: Partial<RestoreArgs> = {}): Promise<RestoreArgs> => ({
    inventory: await R.decodeInventory(await R.encodeInventory(R.buildInventory(baseInput(inv)))), port, sessions, now: () => NOW, random, minConfirmations: 3, railgunProxies: PROXIES, ...over,
  });
  return { port, args, chain: [...port.chains.values()][0]! };
}

const DIGEST = `sha256:${'ab'.repeat(32)}`;
const rec = (over: Partial<Reconciliation> = {}): Reconciliation => ({ intentDigest: DIGEST, chainId: 31337, evidence: 'receipt-success', outcome: 'confirmed', block: 100, recommendedState: 'confirmed', ...over });
const report = (over: Partial<RestoreReport> = {}): RestoreReport => ({
  phase: 'restored', walletFingerprint: fingerprintOf(ADDRESS_A), inventorySequence: 3, canSpend: false, journalLost: false, flags: [], chains: [], reconciliations: [rec()], unresolved: [],
  nextInventory: null, journalCoverage: 'complete', journalLossAccepted: false, ...over,
});
/** Without the inputs of the restore, unless a test gives them (UI-V2-04). */
const restoreReportView = (r: RestoreReport, inputs: RestoreInputs | null = null) => reportViewOf(r, inputs);
const lost = { journalLost: true, journalCoverage: 'lost', journalLossAccepted: false } as const;
const accepted = { journalLost: true, journalCoverage: 'lost', journalLossAccepted: true } as const;

// ---------------------------------------------------------------------------------------------------------------
describe('REG-2: a restore with a lost payment record is never shown as a finished success', () => {
  it('REG-2: only a restored report with a complete record, known flags and settled payments has the success tone', () => {
    expect(restoreReportView(report())).toMatchObject({ phaseLabel: 'Restore finished', tone: 'success', journal: 'complete', journalWarning: null, journalNextAction: null });
    const known = report({ flags: [{ chainId: 31337, flag: 'creation-block-missing' }] });
    expect(restoreReportView(known).tone).toBe('success');
    const notOk: Partial<RestoreReport>[] = [
      lost, accepted, { journalLost: true }, { journalCoverage: 'lost' }, { journalCoverage: undefined as never }, { journalCoverage: 'partly' as never }, { journalLost: undefined as never }, { journalLossAccepted: true },
      { unresolved: [DIGEST] }, { unresolved: undefined as never }, { reconciliations: undefined as never }, { reconciliations: [rec({ outcome: 'new' as never })] },
      { reconciliations: [rec({ outcome: 'conflict', evidence: 'nullifiers-spent' })] }, { flags: undefined as never }, { flags: [{ chainId: 31337, flag: 'new-flag' as never }] },
      { flags: [{ chainId: 31337, flag: 'scan-start-unknown' }] },
    ];
    for (const over of notOk) {
      const v = restoreReportView(report(over));
      expect(['warning', 'danger'], JSON.stringify(over)).toContain(v.tone);
      expect(v.phaseLabel, JSON.stringify(over)).not.toBe('Restore finished');
      expect(v.canSpend).toBe(false);
      clean(v);
    }
  });

  it('REG-2: a loss that is not accepted says that spending stays blocked and what to do', () => {
    const v = restoreReportView(report(lost));
    expect(v).toMatchObject({ phase: 'restored', phaseLabel: 'Restored, spending blocked', tone: 'warning', journal: 'lost' });
    expect(v.summary).toMatch(/Spending stays blocked/);
    expect(v.journalWarning).toMatch(/lost/);
    expect(v.journalNextAction).toMatch(/Do not make a recent payment again/);
  });

  it('REG-2: an accepted loss keeps the warning about paying twice', () => {
    const v = restoreReportView(report(accepted));
    expect(v).toMatchObject({ phaseLabel: 'Restored, payment record lost', tone: 'warning', journal: 'loss-accepted' });
    expect(v.journalWarning).toMatch(/not known here/);
    expect(v.journalWarning).toMatch(/paid twice/);
    expect(v.journalNextAction).toMatch(/recipient/);
  });

  it('REG-2: a loss is a warning in every phase, and an acceptance outside "restored" does not count', () => {
    for (const phase of ['restore-required', 'balances-unverified', 'reconciling'] as const) {
      for (const j of [lost, accepted]) expect(restoreReportView(report({ phase, ...j }))).toMatchObject({ tone: 'warning', journal: 'lost' });
      expect(restoreReportView(report({ phase })).tone).not.toBe('success');
    }
  });

  it('REG-2: a payment that this device holds and the recovery record does not list is named', () => {
    const v = restoreReportView(report({ phase: 'reconciling', reconciliations: [rec()], unresolved: [digestN(7)] }));
    expect(v).toMatchObject({ unresolvedCount: 1 });
    expect(v.missingText).toMatch(/1 payment on this device is missing from the recovery record/);
    expect(restoreReportView(report()).missingText).toBeNull();
    clean(v);
  });
});

describe('REG-2: accepting the loss is an explicit step with its own waiting rules', () => {
  const view = (over: Partial<JournalLossReviewInput> = {}) => journalLossReviewView({ report: report(lost), ownerAllows: true, inputs: null, ...over });

  it('REG-2: ready: the pay-twice risk, three acknowledgements, the waiting rules, and only then the consent flag', () => {
    const v = view();
    expect(v).toMatchObject({ kind: 'ready', allowed: true, blockedReason: null, consent: { journalLossAcknowledged: true } });
    expect(v.acknowledgements.map((a) => a.id)).toEqual(['payments-unknown', 'pay-twice', 'given-up']);
    const w = v.warnings.join(' ');
    expect(w).toMatch(/after your last recovery record are not known here\. One of them may still go through/);
    expect(w).toMatch(/paid twice\. Check with the recipient first/);
    expect(v.waitingRules.join(' ')).toMatch(/starts again/);
    clean(v);
  });

  it('REG-2: waiting: the refusal of the restore, or a known block count, is a wait without consent', () => {
    const refusal = new R.RailgunRecoveryError('SCAN_INCOMPLETE', 'fixed', 'journal-loss-too-recent');
    for (const over of [{ lastError: refusal }, { blocksSinceFound: 2, blocksNeeded: 12 }, { blocksSinceFound: -1, blocksNeeded: 12 }, { blocksSinceFound: Number.NaN, blocksNeeded: 12 }, { blocksSinceFound: 2 }]) {
      const v = view(over);
      expect(v, JSON.stringify(over)).toMatchObject({ kind: 'waiting', allowed: false, consent: null, confirmText: null, acknowledgements: [] });
      expect(v.waitingRules.length).toBeGreaterThan(0);
      clean(v);
    }
    expect(view({ blocksSinceFound: 2, blocksNeeded: 12 }).blockedReason).toMatch(/2 of 12 blocks/);
    expect(view({ blocksSinceFound: 12, blocksNeeded: 12 }).kind).toBe('ready');
  });

  it('REG-2: the first restore comes first: without a report there is nothing to accept yet', () => {
    expect(view({ report: null })).toMatchObject({ kind: 'restore-first', allowed: false, consent: null });
    expect(view({ report: null }).blockedReason).toMatch(/Run a restore first/);
  });

  it('OD-18: while the owner switch is off, nothing is offered and the view says that spending stays blocked', () => {
    for (const ownerAllows of [false, 'yes' as never, undefined as never]) {
      const v = view({ ownerAllows });
      expect(v).toMatchObject({ kind: 'switched-off', allowed: false, consent: null });
      expect(v.blockedReason).toMatch(/Spending stays blocked/);
      clean(v);
    }
  });

  it('REG-2: no loss, an accepted loss and an unreadable report offer nothing', () => {
    expect(view({ report: report() })).toMatchObject({ kind: 'no-loss', allowed: false, consent: null });
    expect(view({ report: report(accepted) })).toMatchObject({ kind: 'accepted', allowed: false, consent: null });
    for (const bad of [{ report: 'x' as never }, { report: report({ journalCoverage: undefined as never }) }, { report: report({ phase: 'new' as never }) }]) {
      expect(view(bad)).toMatchObject({ kind: 'unknown', allowed: false, consent: null });
    }
    expect(journalLossReviewView(null as never)).toMatchObject({ kind: 'unknown', allowed: false, consent: null });
  });

  it('REG-2: a payment with chain evidence is named, because it blocks the acceptance until it is settled', () => {
    const open = rec({ outcome: 'unresolved', evidence: 'nullifiers-spent', recommendedState: null, detail: 'spender-unbindable' });
    const v = view({ report: report({ ...lost, phase: 'reconciling', reconciliations: [open, rec({ outcome: 'unresolved', evidence: 'not-found' })], unresolved: [DIGEST] }) });
    expect(v).toMatchObject({ kind: 'ready', allowed: true });
    expect(v.warnings.join(' ')).toMatch(/1 payment has chain evidence/);
    clean(v);
  });

  it('REG-2 real restore: loss, wait, acceptance with the consent of the view, accepted report', async () => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    const first = await R.restoreRailgunWallet(await s.args());
    expect(restoreReportView(first)).toMatchObject({ phase: 'reconciling', tone: 'warning', journal: 'lost' });
    const review = view({ report: first });
    const early = await R.restoreRailgunWallet(await s.args(review.consent ?? {})).then(() => null, (e: unknown) => e);
    expect(settlementErrorView(early)).toMatchObject({ detail: 'journal-loss-too-recent', title: 'More blocks needed first' });
    expect(view({ report: first, lastError: early }).kind).toBe('waiting');
    s.chain.head += 3;
    const done = await R.restoreRailgunWallet(await s.args(review.consent ?? {}));
    const v = restoreReportView(done);
    expect(v).toMatchObject({ phaseLabel: 'Restored, payment record lost', tone: 'warning', journal: 'loss-accepted', watchedCount: 1 });
    expect(v.items[0]).toMatchObject({ label: 'Given up, still watched', tone: 'warning', watched: true });
    clean(v);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('UI-V2-02 / UI-V2-03 / UI-V2-04: the review of a lost payment record follows the restore', () => {
  const view = (over: Partial<JournalLossReviewInput> = {}) => journalLossReviewView({ report: report(lost), ownerAllows: true, inputs: null, ...over });
  const live = (n: number, state: SettlementState = 'submitted') => ({ intentDigest: digestN(n), state, everSubmitted: true });
  const encoded = async (over: Parameters<typeof baseInput>[0]) => R.decodeInventory(await R.encodeInventory(R.buildInventory(baseInput(over))));
  const tooRecent = new R.RailgunRecoveryError('SCAN_INCOMPLETE', 'fixed', 'journal-loss-too-recent');

  it('UI-V2-02: a valid block count that is high enough ends the wait of an earlier refusal, and the view says that it came too early', () => {
    const v = view({ lastError: tooRecent, blocksSinceFound: 50, blocksNeeded: 3 });
    expect(v).toMatchObject({ kind: 'ready', allowed: true, consent: { journalLossAcknowledged: true } });
    expect(v.warnings.join(' ')).toMatch(/last attempt came too early\. If it is refused again, the wait has started again/);
    clean(v);
    // Variants: too few blocks, or a count that is not one, stay a wait.
    for (const counts of [{ blocksSinceFound: 2, blocksNeeded: 3 }, { blocksSinceFound: 50 }, { blocksSinceFound: 50, blocksNeeded: -1 }, { blocksSinceFound: Number.NaN, blocksNeeded: 3 }, { blocksSinceFound: 1e9, blocksNeeded: '3' as never }]) {
      expect(view({ lastError: tooRecent, ...counts }), JSON.stringify(counts)).toMatchObject({ kind: 'waiting', allowed: false, consent: null });
    }
    expect(view({ blocksSinceFound: 50, blocksNeeded: 3 }).warnings.join(' ')).not.toMatch(/too early/);
    expect(view({ lastError: new Error('other') }).warnings.join(' ')).not.toMatch(/too early/);
  });

  it('UI-V2-02 real restore: refused too early, then enough blocks: the review offers what the restore accepts', async () => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    const from = s.chain.head;
    const first = await R.restoreRailgunWallet(await s.args());
    const early = await R.restoreRailgunWallet(await s.args({ journalLossAcknowledged: true })).then(() => null, (e: unknown) => e);
    for (const [blocks, kind] of [[2, 'waiting'], [3, 'ready']] as const) {
      s.chain.head = from + blocks;
      const v = view({ report: first, lastError: early, blocksSinceFound: s.chain.head - from, blocksNeeded: 3 });
      expect(v.kind, String(blocks)).toBe(kind);
      const accepts = await R.restoreRailgunWallet(await s.args({ journalLossAcknowledged: true })).then((r) => r.journalLossAccepted, () => false);
      expect(accepts).toBe(kind === 'ready');
    }
  });

  it('UI-V2-03 real restore: a deposit of a smart account that cannot be tied to its attempt is named as a reason why nothing is accepted', async () => {
    const port = new FakeRestorePortWithShieldLookup();
    const s = setup({ intents: [depositIntent(5, { txHash: null })], journalRecordCount: 1 }, port);
    s.chain.receipts.set(txN(900), shieldReceipt('success', 150, 900, txN(65), { to: `0x${'5c'.repeat(20)}` }));
    s.chain.shields.set(txN(65), txN(900));
    const args = await s.args();
    let last = await R.restoreRailgunWallet(args);
    expect(last.reconciliations[0]).toMatchObject({ evidence: 'receipt-unbound', outcome: 'unresolved' });
    expect(last.reconciliations[0]).not.toHaveProperty('detail');
    for (let k = 0; k < 2; k += 1) {
      s.chain.head += 50;
      const v = view({ report: last, inputs: args, blocksSinceFound: 50, blocksNeeded: 3 });
      expect(v.kind).toBe('ready');
      expect(v.warnings.join(' ')).toMatch(/1 payment has chain evidence that is not settled\. If the restore still cannot settle it, nothing is accepted/);
      clean(v);
      last = await R.restoreRailgunWallet({ ...args, ...v.consent });
      expect(last).toMatchObject({ phase: 'reconciling', journalLossAccepted: false });
    }
  });

  it('UI-V2-03 real restore: a payment that the new payment record holds is named, because it blocks the acceptance until it is settled', async () => {
    const s = setup({ intents: [spendIntent(5), spendIntent(6)], journalRecordCount: 5 });
    const args = await s.args({ journal: [live(6)] });
    const first = await R.restoreRailgunWallet(args);
    const v = view({ report: first, inputs: args });
    expect(v).toMatchObject({ kind: 'ready' });
    expect(v.warnings.join(' ')).toMatch(/1 payment in the payment record of this device is not settled yet\. Nothing is accepted until it is/);
    expect(v.warnings.join(' ')).not.toMatch(/chain evidence/);
    clean(v);
    s.chain.head += 5;
    expect(await R.restoreRailgunWallet({ ...args, ...v.consent })).toMatchObject({ phase: 'reconciling', journalLossAccepted: false });
    // Without that record nothing holds the acceptance up.
    const free = await s.args();
    expect(view({ report: first, inputs: free }).warnings.join(' ')).not.toMatch(/not settled/);
  });

  it('UI-V2-03 real restore: with a payment that the recovery record does not list nothing can be accepted, and the reason is given', async () => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 5 });
    const args = await s.args({ journal: [live(7)] });
    const first = await R.restoreRailgunWallet(args);
    expect(first.unresolved).toContain(digestN(7));
    const v = view({ report: first, inputs: args });
    expect(v).toMatchObject({ kind: 'record-incomplete', allowed: false, consent: null });
    expect(v.blockedReason).toMatch(/Save a new recovery record, then restore again/);
    clean(v);
    s.chain.head += 5;
    expect(await R.restoreRailgunWallet({ ...args, journalLossAcknowledged: true })).toMatchObject({ phase: 'reconciling', journalLossAccepted: false });
  });

  it('UI-V2-03: the review promises an acceptance only when the restore gives one (every open evidence, real restore)', async () => {
    // [name, intents, chain setup]
    const wrong = `0x${'5c'.repeat(20)}`;
    const results: boolean[] = [];
    const cases: readonly (readonly [string, Parameters<typeof baseInput>[0], (s: ReturnType<typeof setup>) => void])[] = [
      ['nothing found', { intents: [spendIntent(5)] }, () => undefined],
      ['foreign recorded receipt', { intents: [spendIntent(5)] }, (s) => s.chain.receipts.set(txN(5), shieldReceipt('success', 150, 5, txN(65), { to: wrong }))],
      ['note found in another transaction', { intents: [depositIntent(5, { txHash: null })] }, (s) => { s.chain.receipts.set(txN(900), shieldReceipt('success', 150, 900, txN(65), { to: wrong })); s.chain.shields.set(txN(65), txN(900)); }],
      ['success without binding data', { intents: [depositIntent(5, { txKeccak: [] })] }, (s) => s.chain.receipts.set(txN(5), shieldReceipt('success', 150, 5, txN(65)))],
      ['funds spent, spender not known', { intents: [spendIntent(5)] }, (s) => s.chain.spent.set(txN(55), 150)],
      ['some funds spent by another payment', { intents: [spendIntent(5, { nullifiers: [{ treeNumber: 0, nullifier: txN(55) }, { treeNumber: 0, nullifier: txN(56) }] })] }, (s) => s.chain.spent.set(txN(55), 150)],
      ['included, too young', { intents: [depositIntent(5)] }, (s) => s.chain.receipts.set(txN(5), shieldReceipt('success', s.chain.head + 5, 5, txN(65)))],
    ];
    for (const [name, inv, chain] of cases) {
      const s = setup({ journalRecordCount: 1, ...inv }, new FakeRestorePortWithShieldLookup());
      chain(s);
      const args = await s.args();
      const first = await R.restoreRailgunWallet(args);
      s.chain.head += 5;
      const v = view({ report: first, inputs: args });
      expect(v.kind, name).toBe('ready');
      const done = await R.restoreRailgunWallet({ ...args, ...v.consent });
      results.push(done.journalLossAccepted === true);
      if (done.journalLossAccepted !== true) expect(v.warnings.join(' '), name).toMatch(/nothing is accepted/);
    }
    expect(results).toEqual([true, true, false, false, false, true, false]);
  });

  it('UI-V2-04 real restore: a loss that was accepted stays accepted while a later payment is being checked', async () => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    await R.restoreRailgunWallet(await s.args());
    s.chain.head += 5;
    const done = await R.restoreRailgunWallet(await s.args({ journalLossAcknowledged: true }));
    const n = done.nextInventory!;
    const next = {
      walletFingerprint: n.walletFingerprint, sequence: n.sequence + 1, journalCoverage: n.journalCoverage, chains: n.chains, journalRecordCount: 1, journalLossAcceptance: n.journalLossAcceptance ?? null,
      intents: [...n.intents, spendIntent(6, { txHash: null })],
    };
    const args = await s.args({ inventory: await encoded(next), journal: [live(6)], deploymentBlocks: { 31337: 1 } });
    const rep = await R.restoreRailgunWallet(args);
    expect(rep).toMatchObject({ phase: 'reconciling', journalCoverage: 'lost', journalLossAccepted: false });
    const v = restoreReportView(rep, args);
    expect(v).toMatchObject({ journal: 'loss-accepted', phaseLabel: 'Checking earlier payments', tone: 'warning', canSpend: false });
    expect(v.journalWarning).toMatch(/not known here/);
    expect(v.journalNextAction).toMatch(/Check with the recipient/);
    // There is no new recovery record before the restore has finished.
    expect(v.journalNextAction).not.toMatch(/Save the new recovery record/);
    const r = view({ report: rep, inputs: args });
    expect(r).toMatchObject({ kind: 'accepted', allowed: false, consent: null });
    expect(r.blockedReason).toMatch(/already accepted this loss/);
    clean([v, r]);
    // Once the payment is settled, the restore ends and says the same.
    s.chain.spent.set(txN(66), s.chain.head);
    s.chain.spentBy.set(txN(66), txN(6));
    s.chain.receipts.set(txN(6), spendReceipt('success', s.chain.head, 6, [txN(66)]));
    s.chain.head += 5;
    const settled = await R.restoreRailgunWallet(args);
    expect(settled).toMatchObject({ phase: 'restored', journalLossAccepted: true });
    const end = restoreReportView(settled, args);
    expect(end).toMatchObject({ journal: 'loss-accepted', phaseLabel: 'Restored, payment record lost' });
    expect(end.journalNextAction).toMatch(/Save the new recovery record now/);
  });

  it('UI-V2-04 real restore: a loss after the acceptance is a new loss, is shown as lost, and can be accepted', async () => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    await R.restoreRailgunWallet(await s.args());
    s.chain.head += 5;
    const done = await R.restoreRailgunWallet(await s.args({ journalLossAcknowledged: true }));
    const n = done.nextInventory!;
    const inventory = await encoded({
      walletFingerprint: n.walletFingerprint, sequence: n.sequence + 1, journalCoverage: n.journalCoverage, chains: n.chains, journalRecordCount: 1, journalLossAcceptance: n.journalLossAcceptance ?? null,
      intents: [...n.intents, spendIntent(6, { txHash: null })],
    });
    for (const journal of [undefined, []]) {
      const args = await s.args({ inventory, deploymentBlocks: { 31337: 1 }, ...(journal === undefined ? {} : { journal }) });
      const rep = await R.restoreRailgunWallet(args);
      expect(restoreReportView(rep, args)).toMatchObject({ journal: 'lost' });
      s.chain.head += 5;
      const v = view({ report: rep, inputs: args });
      expect(v.kind).toBe('ready');
    }
    const args = await s.args({ inventory, deploymentBlocks: { 31337: 1 } });
    const again = await R.restoreRailgunWallet({ ...args, journalLossAcknowledged: true });
    expect(again).toMatchObject({ phase: 'restored', journalLossAccepted: true });
    expect(restoreReportView(again, args).journal).toBe('loss-accepted');
  });

  it('UI-V2-04: inputs of another restore, unverified inputs or malformed ones never turn a loss into an accepted one', async () => {
    const acceptance = { acceptedAt: NOW, intents: [digestN(5)] };
    const chains = [{ chainId: 31337, creationBlock: null, firstActivityBlock: null, lastFullScanBlock: 120, lastFullScanAt: 1_800_000_000, lastActivityBlock: 100 }];
    const inv = { intents: [spendIntent(5, { state: 'abandoned' })], journalCoverage: 'lost', journalRecordCount: 0, journalLossAcceptance: acceptance, chains } as const;
    const inventory = await encoded(inv);
    const rep = report({ ...lost, phase: 'reconciling' });
    expect(restoreReportView(rep, { inventory, journal: [] }).journal).toBe('loss-accepted');
    const wrong: readonly unknown[] = [
      null, undefined, 'x', {}, { inventory }, { inventory, journal: 'x' }, { inventory, journal: [null] }, { inventory: { ...inventory }, journal: [] }, { inventory: null, journal: [] },
      { inventory: await encoded({ ...inv, sequence: 4 }), journal: [] }, { inventory: await encoded({ ...inv, walletFingerprint: digestN(9) }), journal: [] }, { inventory: await encoded({ ...inv, journalRecordCount: null, journalLossAcceptance: null }), journal: [] },
      { inventory: await encoded({ ...inv, journalRecordCount: 1 }), journal: [] }, { inventory: await encoded({ ...inv, journalRecordCount: null, intents: [spendIntent(5, { state: 'abandoned' }), spendIntent(6)] }), journal: [] },
    ];
    for (const inputs of wrong) {
      expect(reportViewOf(rep, inputs as never)).toMatchObject({ journal: 'lost' });
      expect(view({ report: rep, inputs: inputs as never }).kind).toBe('ready');
    }
    // A finished report that says "not accepted" is believed, whatever the inputs say.
    expect(restoreReportView(report(lost), { inventory, journal: [] }).journal).toBe('lost');
  });

  it('UI-V2-04 / UI-V2-07: the review names the wallet and the recovery record that it is about', () => {
    const v = view();
    expect(v.subject).toEqual({ walletFingerprint: fingerprintOf(ADDRESS_A), inventorySequence: 3, text: 'Recovery record number 3 of this wallet' });
    expect(view({ report: null }).subject).toBeNull();
    for (const bad of [{ walletFingerprint: 'x' }, { walletFingerprint: undefined as never }, { inventorySequence: 1.5 }, { inventorySequence: undefined as never }]) {
      expect(view({ report: report({ ...lost, ...bad }) })).toMatchObject({ kind: 'unknown', allowed: false, consent: null, subject: null });
    }
    clean(v);
  });
});

describe('RV-C2-04 / REG-1 / REG-03: the detail of a reconciliation has its own text', () => {
  const item = (detail: ReconciliationDetail | undefined, over: Partial<Reconciliation> = {}) =>
    reconciliationItemView(rec({ outcome: 'unresolved', evidence: 'receipt-unbound', recommendedState: null, ...over, ...(detail === undefined ? {} : { detail }) }));

  it('RV-C2-04 real restore: a deposit that succeeded but cannot be bound is "probably on the chain", never "not found"', async () => {
    const port = new FakeRestorePortWithShieldLookup();
    const s = setup({ intents: [depositIntent(5, { txKeccak: [] })], journalRecordCount: 1 }, port);
    s.chain.receipts.set(txN(5), shieldReceipt('success', 150, 5, txN(65)));
    const r = await R.restoreRailgunWallet(await s.args({ journal: [{ intentDigest: digestN(5), state: 'submitted', everSubmitted: true }] }));
    expect(r.reconciliations[0]).toMatchObject({ detail: 'receipt-unbindable', outcome: 'unresolved' });
    const v = restoreReportView(r);
    expect(v.items[0]).toMatchObject({ label: 'Probably on the chain', tone: 'warning', final: false });
    expect(v.items[0]?.explanation.summary).toMatch(/may have gone through/);
    expect(v.items[0]?.nextAction).toMatch(/Do not pay again/);
    clean(v);
  });

  it('REG-1: spender-unbindable, REG-03: notes-spent-elsewhere and REG-2: journal-loss-accepted say what happened', () => {
    const spender = item('spender-unbindable', { evidence: 'nullifiers-spent' });
    expect(spender).toMatchObject({ label: 'Funds spent, not matched', final: false });
    expect(spender.nextAction).toMatch(/Save a new recovery record/);
    const elsewhere = item('notes-spent-elsewhere', { outcome: 'abandoned-watched', evidence: 'nullifiers-spent' });
    expect(elsewhere).toMatchObject({ label: 'Replaced by another payment', watched: true, final: true });
    expect(elsewhere.explanation.summary).toMatch(/can never go through/);
    const given = item('journal-loss-accepted', { outcome: 'abandoned-watched', evidence: 'not-found' });
    expect(given).toMatchObject({ label: 'Given up, still watched', watched: true });
    expect(given.explanation.summary).not.toMatch(/You stopped waiting/);
    expect(given.nextAction).toMatch(/recipient/);
    for (const v of [spender, elsewhere, given]) {
      expect(v.explanation.details).toHaveLength(1);
      expect(v.tone).toBe('warning');
      clean(v);
    }
  });

  it('REG-1: an unknown detail, or a detail that contradicts the outcome, needs review and is not final', () => {
    for (const v of [item('new-detail' as never), item(null as never), item('receipt-unbindable', { outcome: 'confirmed', evidence: 'receipt-success' }), item('notes-spent-elsewhere', { outcome: 'unresolved' })]) {
      expect(v).toMatchObject({ outcome: 'unknown', label: 'Needs review', tone: 'danger', final: false, watched: false });
      expect(v.nextAction).toMatch(/Do not pay again/);
      clean(v);
    }
  });

  it('C recovery: every open outcome tells the user not to pay again; a payment that failed on the chain is not "not found"', () => {
    for (const outcome of ['included', 'unresolved', 'conflict'] as const) expect(item(undefined, { outcome }).nextAction, outcome).toMatch(/Do not pay again/);
    expect(item(undefined, { outcome: 'unresolved', evidence: 'receipt-reverted' }).label).toBe('Not settled yet');
    expect(item(undefined, { outcome: 'confirmed', evidence: 'receipt-success' }).nextAction).toBeNull();
  });
});

describe('RG-REC-01 / RG-REC-04: networks and the local engine state in words', () => {
  it('RG-REC-01: the report says where the balance scan of each network started and how far it came', () => {
    const chain = { chainId: 31337, startBlock: 10, source: 'creation-block', checkpointBlock: 200, scannedToBlock: 200, scannedAt: NOW } as const;
    const v = restoreReportView(report({ chains: [chain, { ...chain, chainId: 11155111, source: 'deployment-block', scannedToBlock: null }] }));
    expect(v.networks).toEqual([
      'Local test chain (31337): scanned from the first block of your wallet, block 10, to block 200.',
      'Ethereum Sepolia test network: the scan from the start of the contract, block 10, is not finished.',
    ]);
    const odd = restoreReportView(report({ chains: [{ ...chain, source: 'new' as never }, null as never] }));
    expect(odd.networks).toEqual(Array(2).fill('The scan of a network could not be read; treat this restore as incomplete.'));
    expect(odd.tone).toBe('warning');
    expect(restoreReportView(report({ chains: undefined as never })).tone).toBe('warning');
    clean([v, odd]);
  });

  it('RG-REC-04: each local engine state has its text; only "consistent" is not a warning, and none allows a spend', () => {
    const all = (['consistent', 'sync-required', 'restore-required'] as const).map((status) => localStateView({ chainId: 31337, status }));
    expect(all.map((v) => v.tone)).toEqual(['info', 'warning', 'warning']);
    expect(new Set(all.map((v) => v.label)).size).toBe(3);
    const odd = [localStateView({ chainId: 31337, status: 'new' as never }), localStateView(null as never)];
    for (const v of odd) expect(v).toMatchObject({ status: 'unknown', tone: 'danger' });
    clean([all, odd]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('REG-04 / AB2-NEW-03: a payment record that does not open', () => {
  const D = (n: number): string => digestN(n);
  const j = (n: number, state: SettlementState, everSubmitted: boolean) => ({ intentDigest: D(n), state, everSubmitted });
  const previous = async (intents = [depositIntent(5)]) => R.decodeInventory(await R.encodeInventory(R.buildInventory(baseInput({ intents }))));
  const view = (over: Partial<UnreadableRecordsInput> = {}) => unreadableRecordsView({ bindings: { journal: [j(5, 'submitted', true)], unreadable: [D(5)] }, chainId: 31337, previous: null, ...over });

  it('AB2-NEW-03: with evidence in the last recovery record the record can be repaired, and the view says what is lost', async () => {
    for (const [state, intents] of [['submitted', [depositIntent(5)]], ['included', [spendIntent(5)]], ['abandoned', [spendIntent(5)]]] as const) {
      const v = view({ bindings: { journal: [j(5, state, true)], unreadable: [D(5)] }, previous: await previous([...intents]) });
      expect(v.records[0], state).toMatchObject({ intentDigest: D(5), action: 'repair', label: 'Can be repaired', tone: 'warning' });
      expect(v.records[0]?.nextAction).toMatch(/Repair it from your last recovery record/);
      const after = v.afterRepair.join(' ');
      expect(after).toMatch(/fee is not compared/);
      expect(after).toMatch(/counts from the repair/);
      clean(v);
    }
  });

  it('REG-04: without usable evidence it stays blocked and asks for the last recovery record', async () => {
    const cases: UnreadableRecordsInput['previous'][] = [
      null, undefined, { ...(await previous()) }, await previous([depositIntent(6)]), await previous([spendIntent(5, { nullifiers: [] })]),
      await previous([spendIntent(5, { nullifiers: [{ treeNumber: 0, nullifier: txN(1) }, { treeNumber: 1, nullifier: txN(2) }] })]),
    ];
    for (const p of cases) {
      const v = view({ previous: p });
      expect(v.records[0]).toMatchObject({ action: 'none', label: 'Cannot be repaired yet', tone: 'danger' });
      expect(v.records[0]?.nextAction).toMatch(/Do not pay again/);
      expect(v.summary).toMatch(/Spending stays blocked/);
      expect(v.afterRepair).toEqual([]);
      clean(v);
    }
    expect(view({ chainId: 11155111, previous: await previous() }).records[0]?.action).toBe('none');
  });

  it('REG-04: a record that was never sent can be cancelled; a confirmed one needs nothing', () => {
    const v = view({ bindings: { journal: [j(5, 'quoted', false), j(6, 'confirmed', true)], unreadable: [D(5), D(6)] } });
    expect(v.records.map((r) => [r.action, r.label, r.tone])).toEqual([['cancel', 'Never sent', 'neutral'], ['none', 'Confirmed, details lost', 'neutral']]);
    expect(v.records[0]?.nextAction).toMatch(/Cancel it/);
    expect(v.records[1]?.nextAction).toBeNull();
    expect(v).toMatchObject({ count: 2 });
    clean(v);
  });

  it('REG-04: the summary says that spending is blocked for exactly the records for which the spend gate is closed', () => {
    const all: readonly (readonly [SettlementState, boolean])[] = [['quoted', false], ['proving', false], ['submitted', true], ['included', true], ['confirmed', true], ['abandoned', true]];
    for (const [state, everSubmitted] of all) {
      const v = view({ bindings: { journal: [j(5, state, everSubmitted)], unreadable: [D(5)] } });
      expect(/blocked/.test(v.summary), `${state} ${String(everSubmitted)}`).toBe(R.intentClass({ state, everSubmitted }) === 'may-be-on-chain');
    }
    expect(view({ bindings: { journal: [], unreadable: [D(5)] } }).summary).toMatch(/blocked/);
    // The provider never lists an attempt that ended without a payment.
    for (const [state, everSubmitted] of [['abandoned', false], ['failed', true], ['expired', false]] as const) {
      expect(view({ bindings: { journal: [j(5, state, everSubmitted)], unreadable: [D(5)] } }).records[0]?.label, state).toBe('Needs review');
    }
  });

  it('REG-04: nothing unreadable is a plain sentence; an unknown record or malformed bindings need review', () => {
    expect(view({ bindings: { journal: [], unreadable: [] } })).toMatchObject({ count: 0, tone: 'neutral', records: [] });
    for (const bindings of [{ journal: [], unreadable: [D(5)] }, { journal: [j(5, 'new' as never, true)], unreadable: [D(5)] }, { journal: [j(5, 'submitted', false)], unreadable: [D(5)] }]) {
      expect(view({ bindings }).records[0]).toMatchObject({ action: 'none', label: 'Needs review', tone: 'danger' });
    }
    for (const bad of [null, {}, { bindings: null }, { bindings: { journal: 'x', unreadable: [] } }, { bindings: { journal: [], unreadable: [5] } }]) {
      const v = unreadableRecordsView(bad as never);
      expect(v).toMatchObject({ tone: 'danger', records: [] });
      expect(v.summary).toMatch(/could not be read/);
      clean(v);
    }
  });

  it('AB2-NEW-03 real provider: damaged record, repair with the last recovery record, then the result without a fee comparison', async () => {
    const context = (c: SealContext): string => JSON.stringify([c.intentDigest, c.version, c.state]);
    const seal = (plain: Uint8Array, c: SealContext): Promise<Uint8Array> => Promise.resolve(new TextEncoder().encode(JSON.stringify([context(c), [...plain]])));
    const open = (sealed: Uint8Array, c: SealContext): Promise<Uint8Array> => {
      const [text, plain] = JSON.parse(new TextDecoder().decode(sealed)) as [string, number[]];
      return text === context(c) ? Promise.resolve(new Uint8Array(plain)) : Promise.reject(new Error('other context'));
    };
    const s = await harness({ over: { seal, open, deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    const i = createIntent({
      providerId: 'railgun-v2', operation: 'deposit', submission: 'self-submission', chainId: 31337, asset: TOKEN, amount: 1_000_000n, recipient: PAYER_0ZK, createdAt: PROVIDER_NOW,
      expiresAt: PROVIDER_NOW + 600,
    });
    await authorizeReviewed(s, i, { from: DEPOSITOR });
    const d = await intentDigest(i);
    const inventory = (await s.options.recoveryState?.())?.inventory;
    const cur = (await s.guard.records()).find((r) => r.intentDigest === d) as JournalRecord;
    await s.journal.compareAndSet(d, cur.version, { ...cur, version: cur.version + 1, payload: new Uint8Array([1, 2, 3]) });
    const bindings = await s.provider.recoveryBindings({ previous: inventory! });
    const v = unreadableRecordsView({ bindings, chainId: 31337, previous: inventory! });
    expect(v.records).toMatchObject([{ intentDigest: d, action: 'repair' }]);
    const waiting = await s.provider.reconcile({ intentDigest: d, previous: inventory! });
    expect(reconcileView(waiting)).toMatchObject({ status: 'pending', canAbandon: false, acknowledgedExit: null });
    expect(unreadableRecordsView({ bindings: await s.provider.recoveryBindings(), chainId: 31337 })).toMatchObject({ count: 0 });
    const hash = lower(CAPTURE.shield.receipt.transactionHash);
    s.chain.receipts.set(hash, { ...receiptOf(CAPTURE.shield), blockNumber: s.chain.block + 1n });
    s.chain.block += 5n;
    const done = reconcileView(await s.provider.reconcile({ intentDigest: d }));
    expect(done).toMatchObject({ status: 'confirmed', feeDifference: false });
    expect(done.feeText).toMatch(/its record was repaired/);
  });

  it('REG-04: a repair that is refused says why: a locked wallet, or a recovery record without this payment', () => {
    expect(settlementErrorView(new RailgunSettlementError('WALLET_UNAVAILABLE', 'fixed'))).toMatchObject({ title: 'Wallet unavailable', retryable: true });
    expect(settlementErrorView(new SettlementError('RECONCILIATION_REQUIRED', 'fixed')).nextAction).toMatch(/Do not send it again/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('FV-01 / REG-3: the backup confirmation has an age', () => {
  const MAX = R.DEFAULT_MAX_BACKUP_AGE_SECONDS;
  const at = (confirmedAt: number | null, maxBackupAgeSeconds?: number) => backupStatusView({ confirmedAt, now: NOW, ...(maxBackupAgeSeconds === undefined ? {} : { maxBackupAgeSeconds }) });

  it('FV-01: older than the policy asks for the recovery phrase again and says that the balance stays visible', () => {
    const v = at(NOW - MAX - 1);
    expect(v).toMatchObject({ status: 'too-old', tone: 'warning', blocksSpending: true });
    expect(v.explanation.summary).toMatch(/90 days/);
    expect(v.explanation.summary).toMatch(/balance stays visible/);
    expect(v.nextAction).toMatch(/recovery phrase/);
    clean(v);
  });

  it('FV-01: the limit is the same as the spend gate, to the second, with the default and with a policy value', async () => {
    const port = new FakeRestorePort();
    port.engineAt(31337, 10, 200);
    const inventory = await R.decodeInventory(await R.encodeInventory(R.buildInventory(baseInput())));
    for (const [age, max] of [[MAX, undefined], [MAX + 1, undefined], [10, 10], [11, 10]] as const) {
      const confirmedAt = NOW - age;
      const backupConfirmation = await R.confirmRailgunBackup({ walletFingerprint: inventory.walletFingerprint, port, now: confirmedAt });
      const policy = { ...R.DEFAULT_SPEND_SAFEGUARD_POLICY, ...(max === undefined ? {} : { maxBackupAgeSeconds: max }) };
      const gate = (): unknown => R.assertRailgunSpendSafeguards({
        inventory, chainId: 31337, backupConfirmation, openJournal: [], journalRecordCount: 0, now: NOW, headBlock: 200, restorePhase: null, policy,
        local: { walletLoaded: true, scannedToBlock: 200, scannedAt: NOW, walletFingerprint: inventory.walletFingerprint, scannedFromBlock: 10 },
      });
      const v = at(confirmedAt, max);
      if (v.blocksSpending) expect(gate).toThrow();
      else expect(gate).not.toThrow();
      expect(v.blocksSpending).toBe(age > (max ?? MAX));
    }
  });

  it('UI-V2-08: a limit that the spend gate refuses is never shown as a confirmed backup, and the text blames the setting, not the phrase', async () => {
    const inventory = await R.decodeInventory(await R.encodeInventory(R.buildInventory(baseInput())));
    const port = new FakeRestorePort();
    const TEN_YEARS = 315_360_000;
    for (const [max, ok] of [[1, true], [TEN_YEARS, true], [TEN_YEARS + 1, false], [400_000_000, false], [0, false], [-1, false], [1.5, false], [Number.POSITIVE_INFINITY, false], [Number.NaN, false], ['90' as never, false], [null as never, false]] as const) {
      const backupConfirmation = await R.confirmRailgunBackup({ walletFingerprint: inventory.walletFingerprint, port, now: NOW });
      const gate = (): unknown => R.assertRailgunSpendSafeguards({
        inventory, chainId: 31337, backupConfirmation, openJournal: [], journalRecordCount: 0, now: NOW, headBlock: 200, restorePhase: null, policy: { ...R.DEFAULT_SPEND_SAFEGUARD_POLICY, maxBackupAgeSeconds: max },
        local: { walletLoaded: true, scannedToBlock: 200, scannedAt: NOW, walletFingerprint: inventory.walletFingerprint, scannedFromBlock: 10 },
      });
      const v = at(NOW, max);
      expect(v.blocksSpending, String(max)).toBe(!ok);
      if (ok) {
        expect(gate, String(max)).not.toThrow();
        expect(v.status).toBe('current');
      } else {
        expect(gate, String(max)).toThrow();
        expect(v).toMatchObject({ status: 'unknown', tone: 'danger', label: 'Backup limit not valid' });
        expect(v.explanation.summary).toMatch(/setting of this app/);
        expect(v.nextAction).not.toMatch(/recovery phrase/);
        clean(v);
      }
    }
    // Without a confirmation the same setting is still the reason.
    expect(at(null, TEN_YEARS + 1)).toMatchObject({ label: 'Backup limit not valid', blocksSpending: true });
  });

  it('REG-3: current, missing and impossible times', () => {
    expect(at(NOW - 86_400)).toMatchObject({ status: 'current', tone: 'success', blocksSpending: false });
    expect(at(NOW - 86_400).explanation.summary).toMatch(/89 days/);
    expect(at(NOW - MAX).explanation.summary).toMatch(/less than a day/);
    expect(at(null)).toMatchObject({ status: 'missing', tone: 'warning', blocksSpending: true });
    for (const v of [at(NOW + 1), at(Number.NaN), at('1' as never), at(NOW, 0), at(NOW, Number.NaN), backupStatusView(null as never)]) {
      expect(v).toMatchObject({ status: 'unknown', tone: 'danger', blocksSpending: true });
      clean(v);
    }
    clean([at(NOW), at(null)]);
  });

  it('W5-INTEGRATION-2: every state that blocks names what is blocked, because deposits go on', () => {
    for (const v of [at(NOW - MAX - 1), at(null), at(NOW + 1), at(NOW, 0)]) {
      expect(v.blocksSpending).toBe(true);
      expect(v.explanation.summary).toMatch(/[Ss]hielded transfers and unshielding are blocked/);
      expect(v.explanation.summary).not.toMatch(/payments|deposit/);
    }
    expect(settlementErrorView(new R.RailgunRecoveryError('BACKUP_UNCONFIRMED', 'fixed', 'backup-too-old')).summary).toMatch(/Shielded transfers and unshielding are blocked/);
  });
});

describe('AB2-R3-02: a restore entry the user gave up as possibly paid', () => {
  it('AB2-R3-02: says that it may already have been made, for the outcome it belongs to only', () => {
    const at = (outcome: string) => reconciliationItemView({
      intentDigest: digestN(5), chainId: 31337, evidence: 'nullifiers-spent', outcome, block: 150, recommendedState: null, detail: 'possibly-paid-acknowledged',
    } as never);
    expect(at('abandoned-watched')).toMatchObject({ label: 'Given up, may already be paid', tone: 'warning', watched: true, final: true });
    expect(at('abandoned-watched').nextAction).toMatch(/recipient/);
    // It also ends a deposit whose transaction could not be matched, and a deposit spends no notes.
    expect(allStrings(at('abandoned-watched')).join(' ')).not.toMatch(/spent/);
    expect(at('abandoned-watched').explanation.summary).toMatch(/may be this payment/);
    expect(at('unresolved')).toMatchObject({ label: 'Needs review', tone: 'danger' });
    clean(at('abandoned-watched'));
  });
});

// The restore option `possiblyPaidAcknowledged` comes from another lane (AB2-R3-02). A restore without it ignores the list.
describe('UI-V2-10: giving up one payment of a lost record that may already be made', () => {
  const live = (n: number) => ({ intentDigest: digestN(n), state: 'submitted' as const, everSubmitted: true });
  /** Real restore of a lost record: one payment whose funds are spent by a transaction that cannot be tied to it. */
  const openSpend = async (journal?: RestoreArgs['journal']) => {
    const s = setup({ intents: [spendIntent(5, { txKeccak: [] })], journalRecordCount: 5 });
    s.chain.spent.set(txN(55), 150);
    s.chain.spentBy.set(txN(55), txN(5));
    s.chain.receipts.set(txN(5), spendReceipt('success', 150, 5, [txN(55)]));
    const args = await s.args(journal === undefined ? {} : { journal });
    const rep = await R.restoreRailgunWallet(args);
    return { s, args, rep };
  };

  it('UI-V2-10: only an open entry that a transaction on the chain may have settled offers this exit', () => {
    const exits = (over: Partial<Reconciliation>) => reconciliationItemView(rec({ outcome: 'unresolved', recommendedState: null, ...over })).acknowledgedExit;
    expect(exits({ evidence: 'nullifiers-spent' })).toBe('possibly-paid');
    expect(exits({ evidence: 'nullifiers-spent', outcome: 'conflict' })).toBe('possibly-paid');
    expect(exits({ evidence: 'nullifiers-spent', detail: 'spender-unbindable' })).toBe('possibly-paid');
    expect(exits({ evidence: 'receipt-unbound' })).toBe('possibly-paid');
    expect(exits({ evidence: 'receipt-unbound', detail: 'receipt-unbindable' })).toBe('possibly-paid');
    for (const over of [
      { evidence: 'not-found' }, { evidence: 'nullifiers-partially-spent', outcome: 'conflict' }, { evidence: 'receipt-reverted' }, { evidence: 'journal-missing' }, { evidence: 'receipt-success', outcome: 'included' },
      { evidence: 'nullifiers-spent', outcome: 'abandoned-watched', detail: 'notes-spent-elsewhere' }, { evidence: 'nullifiers-spent', outcome: 'new' }, { evidence: 'nullifiers-spent', detail: 'new' },
      // Nobody looked for the deposit, so nothing says that it was made: the restore refuses this answer.
      { evidence: 'receipt-unbound', detail: 'shield-search-missing' },
    ]) expect(exits(over as never), JSON.stringify(over)).toBeNull();
  });

  it('UI-V2-10 real restore: the review names one payment, the risk of paying twice, and the list with this payment only', async () => {
    const { args, rep } = await openSpend();
    const item = restoreReportView(rep, args).items[0];
    expect(item).toMatchObject({ intentDigest: digestN(5), acknowledgedExit: 'possibly-paid', final: false });
    const v = possiblyPaidReviewView({ report: rep, inputs: args, intentDigest: digestN(5) });
    expect(v).toMatchObject({
      allowed: true, kind: 'possibly-paid', needsLossAcceptance: true, blockedReason: null, consent: { possiblyPaidAcknowledged: [digestN(5)] },
      payment: { intentDigest: digestN(5), text: 'Payment on Local test chain (31337), amount not known' },
    });
    expect(v.acknowledgements.map((a) => a.id)).toEqual(['maybe-paid', 'pay-twice']);
    expect(v.warnings.join(' ')).toMatch(/you pay twice/);
    expect(v.warnings.join(' ')).toMatch(/only together with accepting the lost payment record/);
    clean(v);
  });

  it('UI-V2-10 real restore: with both answers the restore takes the payment as given up, or, without the option, leaves it open as before', async () => {
    const { s, args, rep } = await openSpend();
    s.chain.head += 5;
    const v = possiblyPaidReviewView({ report: rep, inputs: args, intentDigest: digestN(5) });
    const after = restoreReportView(await R.restoreRailgunWallet({ ...args, journalLossAcknowledged: true, ...v.consent }), args);
    expect(after.items).toHaveLength(1);
    expect(['Given up, may already be paid', 'Funds spent, not matched']).toContain(after.items[0]?.label);
    expect(after.items[0]?.final).toBe(after.phase === 'restored');
    clean(after);
  });

  it('UI-V2-10 real restore: a payment that the record of this device holds is stopped there, not here', async () => {
    const { args, rep } = await openSpend([live(5)]);
    const v = possiblyPaidReviewView({ report: rep, inputs: args, intentDigest: digestN(5) });
    expect(v).toMatchObject({ allowed: false, kind: 'not-allowed', consent: null, confirmText: null });
    expect(v.blockedReason).toMatch(/still has its record on this device/);
    clean(v);
  });

  it('UI-V2-10: another payment, a settled one, or inputs that are missing or of another restore give no consent', async () => {
    const { args, rep } = await openSpend();
    const settled = report({ ...lost, phase: 'reconciling' });
    const bad: readonly unknown[] = [
      null, {}, { report: rep, inputs: args, intentDigest: digestN(6) }, { report: rep, inputs: args, intentDigest: 'x' }, { report: rep, inputs: null, intentDigest: digestN(5) }, { report: rep, intentDigest: digestN(5) },
      { report: null, inputs: args, intentDigest: digestN(5) }, { report: settled, inputs: args, intentDigest: DIGEST }, { report: { ...rep, inventorySequence: 9 }, inputs: args, intentDigest: digestN(5) },
      { report: { ...rep, journalCoverage: 'new' }, inputs: args, intentDigest: digestN(5) }, { report: { ...rep, journalLost: false, journalCoverage: 'complete' }, inputs: args, intentDigest: digestN(5) },
    ];
    for (const [k, i] of bad.entries()) {
      const v = possiblyPaidReviewView(i as never);
      expect(v, String(k)).toMatchObject({ allowed: false, consent: null, acknowledgements: [] });
      expect(v.blockedReason).toMatch(/\S/);
      clean(v);
    }
  });

  it('UI-V2-10 real restore: after an accepted loss, a payment that was given up needs only this answer', async () => {
    const s = setup({ intents: [spendIntent(5)], journalRecordCount: 1 });
    await R.restoreRailgunWallet(await s.args());
    s.chain.head += 5;
    const n = (await R.restoreRailgunWallet(await s.args({ journalLossAcknowledged: true }))).nextInventory!;
    s.chain.spent.set(txN(55), s.chain.head);
    const args = await s.args({ inventory: await R.decodeInventory(await R.encodeInventory(n)), journal: [] });
    s.chain.head += 5;
    const rep = await R.restoreRailgunWallet(args);
    expect(rep.reconciliations[0]).toMatchObject({ evidence: 'nullifiers-spent', outcome: 'unresolved' });
    const v = possiblyPaidReviewView({ report: rep, inputs: args, intentDigest: digestN(5) });
    expect(v).toMatchObject({ allowed: true, needsLossAcceptance: false });
    expect(v.warnings.join(' ')).not.toMatch(/lost payment record/);
  });
});

describe('C2V2-05: a deposit that nobody looked for', () => {
  it('C2V2-05: says that it was not looked for, stays open, and warns against a second deposit', () => {
    const v = reconciliationItemView({
      intentDigest: digestN(5), chainId: 31337, evidence: 'not-found', outcome: 'unresolved', block: null, recommendedState: null, detail: 'shield-search-missing',
    } as never);
    expect(v).toMatchObject({ label: 'Deposit not looked for', tone: 'warning', final: false, watched: false });
    expect(v.nextAction).toMatch(/Do not deposit again/);
    clean(v);
  });
});
