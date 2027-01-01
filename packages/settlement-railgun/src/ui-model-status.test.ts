import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RUNTIME_PROFILES,
  SETTLEMENT_STATES,
  authorizes,
  detectRuntime,
  detectRuntimeAsync,
  type EligibilityResult,
  type EligibilityStatus,
  type RecoveryRequirement,
  type RuntimeReport,
} from '@ghostpay/settlement-provider';
import {
  PROOF_STAGES,
  eligibilityView,
  proofProgressView,
  recoveryChecklistView,
  runtimeSupportView,
  syncProgressView,
  transactionStatusView,
  type SyncStatus,
} from './ui-model.js';
import { clampPercent } from './ui-model-text.js';
import { BANNED_COPY, RAILGUN_DESCRIPTOR, SYNTHETIC_NOW, allStrings } from './ui-model.testutil.js';

const clean = (v: unknown): void => {
  for (const t of allStrings(v)) expect(t, t).not.toMatch(BANNED_COPY);
};

describe('proofProgressView', () => {
  it('walks the stages with determinate, monotonic percentages', () => {
    const seen: number[] = [];
    for (const stage of PROOF_STAGES) {
      for (const p of [0, 50, 100]) seen.push(proofProgressView({ stage, stagePercent: p }).percent);
    }
    seen.push(proofProgressView({ stage: 'done' }).percent);
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(100);
    for (let k = 1; k < seen.length; k += 1) expect(seen[k]).toBeGreaterThanOrEqual(seen[k - 1] ?? 0);
  });

  it('flags the timer-driven generate-proof share as an estimate and says "about"', () => {
    const v = proofProgressView({ stage: 'generate-proof', stagePercent: 50 });
    expect(v).toMatchObject({ percent: 55, estimated: true, done: false, failed: false, label: 'Generating the proof on this device' });
    expect(v.valueText).toBe('Generating the proof on this device, about 55 percent');
    expect(v.steps.map((s) => s.state)).toEqual(['done', 'done', 'done', 'current', 'pending', 'pending']);
    expect(v.detail).toMatch(/Keep this page open/);
    const before = proofProgressView({ stage: 'prepare-inputs' });
    expect(before).toMatchObject({ percent: 20, estimated: false });
    expect(before.valueText).toBe('Preparing proof inputs from your keys on this device, 20 percent');
    clean(v);
  });

  it('reports done and failures without counting the failed stage', () => {
    const done = proofProgressView({ stage: 'done' });
    expect(done).toMatchObject({ percent: 100, done: true, label: 'Proof ready', valueText: 'Proof ready, 100 percent', estimated: false });
    expect(done.steps.every((s) => s.state === 'done')).toBe(true);
    const failed = proofProgressView({ stage: 'failed', failedStage: 'check-proof', stagePercent: 90 });
    expect(failed).toMatchObject({ percent: 85, failed: true, estimated: false, label: 'Failed while checking the proof on this device' });
    expect(failed.steps[4]?.state).toBe('failed');
    expect(failed.detail).toMatch(/^Nothing was sent/);
    expect(proofProgressView({ stage: 'failed' })).toMatchObject({ percent: 0, label: 'Failed while downloading proof files' });
  });

  it('clamps any stage percent to an integer 0..100 (property)', () => {
    fc.assert(fc.property(fc.constantFrom(...PROOF_STAGES), fc.double(), (stage, p) => {
      const v = proofProgressView({ stage, stagePercent: p });
      return Number.isInteger(v.percent) && v.percent >= 0 && v.percent < 100;
    }), { numRuns: 500, seed: 11 });
    expect(clampPercent(Infinity)).toBe(100);
    expect(clampPercent(-Infinity)).toBe(0);
    expect(clampPercent(Number.NaN)).toBe(0);
  });
});

describe('syncProgressView', () => {
  it('allows spending only after a complete scan and never shows 100 before that', () => {
    const statuses: SyncStatus[] = ['not-started', 'started', 'updated', 'complete', 'incomplete', 'failed'];
    const views = statuses.map((status) => syncProgressView({ status, progress: 1, source: 'chain-events' }));
    expect(views.map((v) => v.percent)).toEqual([0, 99, 99, 100, 99, 99]);
    expect(views.map((v) => v.canSpend)).toEqual([false, false, false, true, false, false]);
    expect(views.map((v) => v.tone)).toEqual(['neutral', 'info', 'info', 'success', 'warning', 'danger']);
    expect(views.map((v) => v.failed)).toEqual([false, false, false, false, true, true]);
    expect(views[1]?.detail).toMatch(/contract events read through your RPC provider/);
    const idx = syncProgressView({ status: 'updated', progress: 0.424, source: 'indexer' });
    expect(idx).toMatchObject({ percent: 42, valueText: 'Scanning the chain, 42 percent' });
    expect(idx.detail).toMatch(/an indexer/);
    expect(syncProgressView({ status: 'started', source: 'indexer' }).percent).toBe(0);
    clean(views);
  });
});

describe('eligibilityView', () => {
  const r = (status: EligibilityStatus, checkedAt = SYNTHETIC_NOW - 10): EligibilityResult => ({ status, reason: 'synthetic', source: 'synthetic', checkedAt });

  it('covers verified, pending, blocked, unavailable, unsupported and not-required', () => {
    const statuses: EligibilityStatus[] = ['verified', 'pending', 'blocked', 'unavailable', 'unsupported', 'not-required'];
    const req = statuses.map((s) => eligibilityView(r(s), 'required', SYNTHETIC_NOW, 300));
    expect(req.map((v) => v.label)).toEqual(['Eligible', 'Waiting for eligibility', 'Not eligible', 'Cannot check now', 'Not supported here', 'Check required']);
    expect(req.map((v) => v.canSpend)).toEqual([true, false, false, false, false, false]);
    expect(req[5]).toMatchObject({ tone: 'danger', status: 'not-required' });
    expect(req[1]?.explanation.details[0]).toMatch(/1 minute on test networks/);
    const notReq = eligibilityView(r('not-required'), 'not-required', SYNTHETIC_NOW, 300);
    expect(notReq).toMatchObject({ label: 'Not required on this network', canSpend: true, tone: 'info' });
    clean([req, notReq]);
  });

  it('treats stale, future-dated, missing and malformed results as not spendable', () => {
    expect(eligibilityView(r('verified', SYNTHETIC_NOW - 301), 'required', SYNTHETIC_NOW, 300)).toMatchObject({ status: 'stale', canSpend: false, tone: 'warning' });
    expect(eligibilityView(r('verified', SYNTHETIC_NOW + 1), 'required', SYNTHETIC_NOW, 300).status).toBe('stale');
    expect(eligibilityView(undefined, 'required', SYNTHETIC_NOW, 300)).toMatchObject({ status: 'not-checked', canSpend: false });
    expect(eligibilityView({ status: 'verified' } as unknown as EligibilityResult, 'required', SYNTHETIC_NOW, 300)).toMatchObject({ status: 'stale', canSpend: false });
  });

  it('never disagrees with authorizes() (property)', () => {
    const statusArb = fc.constantFrom<EligibilityStatus>('verified', 'pending', 'blocked', 'unavailable', 'unsupported', 'not-required');
    fc.assert(fc.property(statusArb, fc.integer({ min: -400, max: 400 }), fc.constantFrom('required' as const, 'not-required' as const), (s, age, req) => {
      const res = r(s, SYNTHETIC_NOW - age);
      return eligibilityView(res, req, SYNTHETIC_NOW, 300).canSpend === authorizes(res, req, SYNTHETIC_NOW, 300);
    }), { numRuns: 1000, seed: 3 });
  });
});

describe('transactionStatusView', () => {
  it('has a label for every state and marks terminal ones', () => {
    // R1 (W6-04 / W6-13): a consistent journal record; `abandoned` before submission is the final, cancelled one.
    const views = SETTLEMENT_STATES.map((state) => transactionStatusView({ state, everSubmitted: ['submitted', 'included', 'confirmed', 'failed'].includes(state) }));
    expect(views.filter((v) => v.terminal).map((v) => v.state).sort()).toEqual(['abandoned', 'confirmed', 'expired', 'failed']);
    expect(transactionStatusView({ state: 'submitted' }).nextAction).toMatch(/Do not send it again/);
    expect(transactionStatusView({ state: 'confirmed' }).nextAction).toBeNull();
    clean(views);
  });

  it('shows confirmations and the start-up recovery action after an interruption', () => {
    expect(transactionStatusView({ state: 'included', confirmations: 2, requiredConfirmations: 3 }).explanation.details).toEqual(['2 of 3 confirmations.']);
    expect(transactionStatusView({ state: 'included', confirmations: 2 }).explanation.details).toEqual([]);
    const reconcile = transactionStatusView({ state: 'submitted', interrupted: true });
    expect(reconcile.nextAction).toMatch(/Checking the chain/);
    expect(reconcile.explanation.details[0]).toMatch(/avoid paying twice/);
    expect(transactionStatusView({ state: 'proved', interrupted: true }).nextAction).toBe('Resume or cancel this attempt. Nothing was sent.');
    expect(transactionStatusView({ state: 'quoted', interrupted: true }).nextAction).toBe('This draft was not approved and can be discarded.');
    expect(transactionStatusView({ state: 'confirmed', interrupted: true }).nextAction).toBeNull();
  });
});

describe('recoveryChecklistView', () => {
  const reqs: RecoveryRequirement[] = [
    { id: 'mnemonic', kind: 'secret-material', description: 'Recovery phrase written down offline', mandatory: true, offlineCapable: true },
    { id: 'attempt-log', kind: 'local-record', description: 'Attempt log on this device', mandatory: true, offlineCapable: true },
    { id: 'merkle', kind: 'chain-state', description: 'Merkle tree rebuilt from chain events', mandatory: true, offlineCapable: false },
    { id: 'ppoi', kind: 'external-service', description: 'Eligibility proofs from the PPOI nodes', mandatory: false, offlineCapable: false },
  ];

  it('blocks spending until every required item is checked', () => {
    const partial = recoveryChecklistView(reqs, { mnemonic: 'verified', 'attempt-log': 'present-unverified' });
    expect(partial).toMatchObject({ canSpend: false, error: null, summary: '1 of 3 required recovery items are checked. Spending stays blocked until all are checked.' });
    expect(partial.items.map((x) => [x.id, x.statusText, x.done, x.needsNetwork])).toEqual([
      ['mnemonic', 'Checked', true, false], ['attempt-log', 'Present, not checked yet', false, false], ['merkle', 'Missing', false, true], ['ppoi', 'Missing', false, true],
    ]);
    expect(partial.items[3]).toMatchObject({ mandatory: false, kindText: 'Comes from an outside service' });
    const full = recoveryChecklistView(reqs, { mnemonic: 'verified', 'attempt-log': 'verified', merkle: 'verified' });
    expect(full).toMatchObject({ canSpend: true, summary: 'All 3 required recovery items are checked.' });
    clean([partial, full]);
  });

  it('fails closed on malformed requirements or inventory', () => {
    expect(recoveryChecklistView([], {})).toMatchObject({ canSpend: false, items: [], error: 'Malformed recovery requirements or inventory.' });
    expect(recoveryChecklistView(reqs, { unknown: 'verified' }).canSpend).toBe(false);
  });
});

describe('runtimeSupportView', () => {
  const required = RAILGUN_DESCRIPTOR.runtime;

  it('explains missing WebAssembly with Tor Browser guidance and no confidentiality claim', () => {
    const v = runtimeSupportView(required, detectRuntime(RUNTIME_PROFILES['tor-browser-safer-like']));
    expect(v.supported).toBe(false);
    expect(v.missing.map((m) => m.feature)).toEqual(['webassembly']);
    expect(v.details.join(' ')).toMatch(/Safer or Safest/);
    expect(v.details.join(' ')).toMatch(/does not change what is public on the chain/);
    expect(v.details.join(' ')).toMatch(/not tested in Tor Browser itself/);
    clean(v);
  });

  it('reports support, missing storage and malformed reports', async () => {
    // R1 (W5): only an active probe report can show support for WebAssembly and workers.
    const ok = runtimeSupportView(required, await detectRuntimeAsync(RUNTIME_PROFILES['static-hosting-like'], { blobWorker: true }), { probe: 'active' });
    expect(ok).toMatchObject({ supported: true, missing: [], details: [] });
    const noIdb = runtimeSupportView(required, { ...detectRuntime(RUNTIME_PROFILES['static-hosting-like']), indexeddb: false });
    expect(noIdb.missing.map((m) => m.feature)).toEqual(['indexeddb']);
    expect(noIdb.details[0]).toMatch(/IndexedDB/);
    const bad = runtimeSupportView(required, { bigint: true } as unknown as RuntimeReport);
    expect(bad).toMatchObject({ supported: false, missing: [] });
  });
});
