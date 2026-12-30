// UI model tests for the recovery side of the merged R2 behaviour (GP-RAILGUN-01): lost journal, reconciliation details,
// unreadable records and the age of a backup confirmation. Each test is named with its finding id. "Real restore" and
// "real provider" mean that the view input comes from the module over synthetic data.
import { describe, expect, it } from 'vitest';
import * as R from './recovery/index.js';
import type { Reconciliation, ReconciliationDetail, RestoreArgs, RestoreReport } from './recovery/restore.js';
import { FakeRestorePort, FakeRestorePortWithShieldLookup, PROXIES, baseInput, depositIntent, digestN, fingerprintOf, ADDRESS_A, shieldReceipt, spendIntent, txN } from './recovery/recovery.testutil.js';
import { journalLossReviewView, reconciliationItemView, restoreReportView, settlementErrorView, type JournalLossReviewInput } from './ui-model.js';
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
  const view = (over: Partial<JournalLossReviewInput> = {}) => journalLossReviewView({ report: report(lost), ownerAllows: true, ...over });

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
