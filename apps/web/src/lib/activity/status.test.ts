import { describe, expect, it } from 'vitest';
import type { AttemptResolution } from '../attemptStatus';
import {
  ATTEMPT_STATUS_TO_ACTIVITY, EVIDENCE_STATUS_TO_ACTIVITY, PHASE_TO_ACTIVITY, RESOLUTION_STATE_TO_ACTIVITY,
  STATUS_MAPPING_ROWS, promoteFinalized, statusFromAttempt, statusFromEvidence, statusFromPhase,
} from './status';
import { ACTIVITY_STATUSES, type ActivityStatus } from './types';

/** Written out independently of the implementation tables: one line per documented mapping row. */
const EVIDENCE_EXPECTED: readonly (readonly [string, ActivityStatus])[] = [
  ['verified-at-scan', 'observed'],
  ['pending-at-scan', 'pending'],
  ['unverified-at-scan', 'unverified'],
  ['invalidated-after-reorg', 'needs-reconciliation'],
];
const RESOLUTION_EXPECTED: readonly (readonly [AttemptResolution['state'], ActivityStatus])[] = [
  ['no-hash', 'unknown'],
  ['not-found', 'unknown'],
  ['pending', 'pending'],
  ['confirmed', 'confirmed'],
  ['reverted', 'failed'],
  ['mismatch', 'needs-reconciliation'],
  ['replaced', 'needs-reconciliation'],
  ['nonce-consumed', 'needs-reconciliation'],
  ['rpc-error', 'unknown'],
];
const PHASE_EXPECTED: readonly (readonly [string, ActivityStatus | null])[] = [
  ['prepared', null],
  ['awaiting-authorization', null],
  ['signed', null],
  ['broadcast-attempted', 'submitted'],
  ['broadcast-unknown', 'unknown'],
  ['pending-confirmation', 'pending'],
  ['confirmed', 'confirmed'],
  ['failed', 'failed'],
  ['replaced', 'needs-reconciliation'],
  ['reorganized', 'needs-reconciliation'],
  ['unsupported', null],
  ['verification-incomplete', 'unknown'],
];

describe('status mapping tables', () => {
  it.each(EVIDENCE_EXPECTED)('evidence %s -> %s', (source, expected) => {
    expect(statusFromEvidence(source)).toBe(expected);
  });
  it.each(RESOLUTION_EXPECTED)('attempt resolution %s -> %s', (state, expected) => {
    expect(RESOLUTION_STATE_TO_ACTIVITY[state]).toBe(expected);
  });
  it.each(PHASE_EXPECTED)('transaction phase %s -> %s', (phase, expected) => {
    expect(statusFromPhase(phase)).toBe(expected);
  });
  it('wallet attempt status: unknown stays unknown, submitted stays submitted', () => {
    expect(ATTEMPT_STATUS_TO_ACTIVITY).toEqual({ unknown: 'unknown', submitted: 'submitted' });
  });
  it('tables cover exactly the documented source states (no extras, none missing)', () => {
    expect(Object.keys(EVIDENCE_STATUS_TO_ACTIVITY).sort()).toEqual(EVIDENCE_EXPECTED.map((r) => r[0]).sort());
    expect(Object.keys(RESOLUTION_STATE_TO_ACTIVITY).sort()).toEqual(RESOLUTION_EXPECTED.map((r) => r[0]).sort());
    expect(Object.keys(PHASE_TO_ACTIVITY).sort()).toEqual(PHASE_EXPECTED.map((r) => r[0]).sort());
  });
  it('no current source state ever maps to finalized', () => {
    const all = [
      ...Object.values(EVIDENCE_STATUS_TO_ACTIVITY), ...Object.values(RESOLUTION_STATE_TO_ACTIVITY),
      ...Object.values(ATTEMPT_STATUS_TO_ACTIVITY), ...Object.values(PHASE_TO_ACTIVITY),
    ];
    expect(all.length).toBeGreaterThan(20);
    expect(all).not.toContain('finalized');
  });
  it('every mapped value is a closed ActivityStatus code', () => {
    for (const v of [...Object.values(EVIDENCE_STATUS_TO_ACTIVITY), ...Object.values(RESOLUTION_STATE_TO_ACTIVITY), ...Object.values(ATTEMPT_STATUS_TO_ACTIVITY)]) {
      expect(ACTIVITY_STATUSES).toContain(v);
    }
  });
  it('a submitted or unknown source is never shown as paid, confirmed or finalized', () => {
    expect(ATTEMPT_STATUS_TO_ACTIVITY.submitted).toBe('submitted');
    for (const state of ['no-hash', 'not-found', 'rpc-error'] as const) {
      expect(['failed', 'confirmed', 'finalized', 'observed']).not.toContain(RESOLUTION_STATE_TO_ACTIVITY[state]);
    }
  });
});

describe('STATUS_MAPPING_ROWS (documentation table)', () => {
  it('has exactly one row per table entry and agrees with the tables', () => {
    const evidence = STATUS_MAPPING_ROWS.filter((r) => r.source === 'reconciliation-evidence');
    const resolution = STATUS_MAPPING_ROWS.filter((r) => r.source === 'attempt-resolution');
    const attempt = STATUS_MAPPING_ROWS.filter((r) => r.source === 'wallet-attempt');
    const phase = STATUS_MAPPING_ROWS.filter((r) => r.source === 'transaction-phase');
    expect(evidence.map((r) => [r.fact, r.status])).toEqual(EVIDENCE_EXPECTED.map((r) => [r[0], r[1]]));
    expect(resolution.map((r) => [r.fact, r.status])).toEqual(RESOLUTION_EXPECTED.map((r) => [r[0], r[1]]));
    expect(attempt.map((r) => r.fact)).toEqual(['unknown', 'submitted']);
    expect(phase.map((r) => [r.fact, r.status])).toEqual(PHASE_EXPECTED.map((r) => [r[0], r[1]]));
    expect(STATUS_MAPPING_ROWS.every((r) => r.why.length > 10)).toBe(true);
  });
});

describe('statusFromEvidence / statusFromPhase on untrusted values', () => {
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', '', 'VERIFIED-AT-SCAN', 'finalized', 'verified-at-scan '])(
    'rejects %s', (value) => {
      expect(statusFromEvidence(value)).toBeUndefined();
      expect(statusFromPhase(value)).toBeUndefined();
    });
  it.each([undefined, null, 1, 0, true, {}, [], Symbol('x'), 10n].map((v) => [v] as const))('rejects non-string %s', (value) => {
    expect(statusFromEvidence(value)).toBeUndefined();
    expect(statusFromPhase(value)).toBeUndefined();
  });
});

describe('statusFromAttempt', () => {
  const HASHED = true;
  it('hashless attempt is unknown whatever the resolution says', () => {
    expect(statusFromAttempt(false, undefined)).toEqual({ status: 'unknown', resolution: 'unresolved', reorged: false });
    expect(statusFromAttempt(false, { state: 'no-hash' })).toEqual({ status: 'unknown', resolution: 'no-hash', reorged: false });
    expect(statusFromAttempt(false, { state: 'confirmed', nonce: 1 })).toEqual({ status: 'unknown', resolution: 'ignored', reorged: false });
    expect(statusFromAttempt(false, 'garbage')).toEqual({ status: 'unknown', resolution: 'ignored', reorged: false });
  });
  it('submitted without a resolution stays submitted (never paid)', () => {
    expect(statusFromAttempt(HASHED, undefined)).toEqual({ status: 'submitted', resolution: 'unresolved', reorged: false });
  });
  it.each(RESOLUTION_EXPECTED.filter(([state]) => state !== 'no-hash' && state !== 'not-found' && state !== 'pending'))(
    'submitted + %s -> %s', (state, expected) => {
      expect(statusFromAttempt(HASHED, { state })).toEqual({ status: expected, resolution: state, reorged: false });
    });
  it('not-found and pending carry a reorged flag', () => {
    expect(statusFromAttempt(HASHED, { state: 'not-found', reorged: false })).toEqual({ status: 'unknown', resolution: 'not-found', reorged: false });
    expect(statusFromAttempt(HASHED, { state: 'pending', reorged: false, nonce: 3 })).toEqual({ status: 'pending', resolution: 'pending', reorged: false });
    expect(statusFromAttempt(HASHED, { state: 'not-found', reorged: true })).toEqual({ status: 'needs-reconciliation', resolution: 'not-found', reorged: true });
    expect(statusFromAttempt(HASHED, { state: 'pending', reorged: true, nonce: 3 })).toEqual({ status: 'needs-reconciliation', resolution: 'pending', reorged: true });
  });
  it('a resolution that cannot be trusted is unknown, not submitted and not failed', () => {
    const bad: readonly unknown[] = [
      null, 5, 'confirmed', [], {}, { state: 5 }, { state: 'bogus' }, { state: '__proto__' }, { state: 'constructor' },
      { state: 'not-found' }, { state: 'pending', reorged: 'no' }, { state: 'not-found', reorged: 1 },
    ];
    for (const resolution of bad) {
      expect(statusFromAttempt(HASHED, resolution)).toEqual({ status: 'unknown', resolution: 'invalid', reorged: false });
    }
  });
  it('a no-hash resolution contradicting a recorded hash is not trusted', () => {
    expect(statusFromAttempt(HASHED, { state: 'no-hash' })).toEqual({ status: 'unknown', resolution: 'ignored', reorged: false });
  });
});

describe('statusFromAttempt reads own properties only', () => {
  it('ignores a state or reorged supplied by the prototype', () => {
    const inheritedState = Object.create({ state: 'confirmed' }) as unknown;
    expect(statusFromAttempt(true, inheritedState)).toEqual({ status: 'unknown', resolution: 'invalid', reorged: false });
    expect(statusFromAttempt(false, inheritedState)).toEqual({ status: 'unknown', resolution: 'ignored', reorged: false });
    const inheritedReorg = Object.assign(Object.create({ reorged: true }) as object, { state: 'pending' });
    expect(statusFromAttempt(true, inheritedReorg)).toEqual({ status: 'unknown', resolution: 'invalid', reorged: false });
  });
  it('keeps unverified observations apart from verified ones', () => {
    expect(EVIDENCE_STATUS_TO_ACTIVITY['unverified-at-scan']).toBe('unverified');
    expect(EVIDENCE_STATUS_TO_ACTIVITY['unverified-at-scan']).not.toBe(EVIDENCE_STATUS_TO_ACTIVITY['verified-at-scan']);
    expect(promoteFinalized('unverified', true)).toBe('unverified');
  });
});

describe('promoteFinalized', () => {
  it('only an asserted confirmed or observed status becomes finalized', () => {
    expect(promoteFinalized('confirmed', true)).toBe('finalized');
    expect(promoteFinalized('observed', true)).toBe('finalized');
  });
  it('is the identity without an assertion', () => {
    for (const s of ACTIVITY_STATUSES) expect(promoteFinalized(s, false)).toBe(s);
  });
  it('an assertion never lifts any other status', () => {
    for (const s of ACTIVITY_STATUSES) {
      if (s === 'confirmed' || s === 'observed') continue;
      expect(promoteFinalized(s, true)).toBe(s);
    }
  });
});
