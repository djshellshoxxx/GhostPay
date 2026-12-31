import { describe, expect, it } from 'vitest';
import type { RuntimeSupportView, SettlementErrorView } from '@ghostpay/settlement-railgun';
import { PHASE_KEYS, type FlowEvent, type Phase, type PhaseKey } from '../contract';
import { reduce } from './machine';

const VIEW = { supported: false } as RuntimeSupportView;
const FINE = { supported: true } as RuntimeSupportView;
const FAULT = { title: 'fault' } as unknown as SettlementErrorView;
const ID = `sha256:${'ab'.repeat(32)}`;
const COMPOSE: Phase = { k: 'compose', op: 'withdrawal', from: 'form' };
const READY: Phase = { k: 'ready' };
const NOT_SENT: Phase = { k: 'not-sent', index: 1, total: 2, step: 'settlement' };
const AGAIN: Phase = { k: 'needs-recovery', why: 'restore-required' };

/** Every phase in the form that allows the most. */
const PHASE: { readonly [K in PhaseKey]: Extract<Phase, { k: K }> } = {
  checking: { k: 'checking' }, unsupported: { k: 'unsupported', view: VIEW }, unavailable: { k: 'unavailable', why: 'no-config' }, elsewhere: { k: 'elsewhere' },
  'no-vault': { k: 'no-vault', error: 'quota' }, locked: { k: 'locked', error: 'corrupt' }, unlocking: { k: 'unlocking', doing: 'open' }, 'seed-show': { k: 'seed-show' },
  'seed-confirm': { k: 'seed-confirm', purpose: 'recheck', attemptsLeft: 3, canShowAgain: true }, 'needs-recovery': { k: 'needs-recovery', why: 'unresolved' },
  restoring: { k: 'restoring', pass: 2, phase: 'restore-required', block: null }, 'loss-review': { k: 'loss-review' }, 'possibly-paid-review': { k: 'possibly-paid-review', intentDigest: ID }, ready: READY,
  compose: { k: 'compose', op: 'deposit', from: 'form' }, quoting: { k: 'quoting' }, review: { k: 'review', repeat: false }, authorizing: { k: 'authorizing', step: 'prepare', fraction: 0 },
  wallet: { k: 'wallet', index: 0, total: 2, step: 'approval', stage: 'confirming' }, 'not-sent': NOT_SENT, submitted: { k: 'submitted' }, reconciling: { k: 'reconciling' },
  result: { k: 'result', status: 'failed' }, 'abandon-review': { k: 'abandon-review' }, wiping: { k: 'wiping' }, 'wipe-failed': { k: 'wipe-failed' }, failed: { k: 'failed', view: FAULT },
};

/** At least one event of every type. The text is its name in the table below. */
const EVENTS: Readonly<Record<string, FlowEvent>> = {
  recheck: { t: 'recheck' }, 'probed bad': { t: 'probed', view: VIEW }, 'probed good': { t: 'probed', view: FINE }, gate: { t: 'gate', why: 'not-approved' },
  'lock elsewhere': { t: 'lock-state', vault: 'elsewhere' }, 'no vault': { t: 'lock-state', vault: 'none' }, 'vault there': { t: 'lock-state', vault: 'present' },
  'start create': { t: 'unlock-start', doing: 'create' }, 'start import': { t: 'unlock-start', doing: 'import' }, 'start open': { t: 'unlock-start', doing: 'open' },
  'failed, vault left': { t: 'unlock-failed', error: 'wrong-passphrase', vault: 'present' }, 'failed, no vault': { t: 'unlock-failed', error: 'quota', vault: 'none' },
  created: { t: 'created' }, unlocked: { t: 'unlocked' }, 'recovery-needed': { t: 'recovery-needed', why: 'engine-empty' },
  'seed-needed': { t: 'seed-needed', purpose: 'recheck', canShowAgain: false, attemptsLeft: 4 }, 'seed-seen': { t: 'seed-seen', attemptsLeft: 2 }, 'seed-again': { t: 'seed-again' }, 'seed-wrong': { t: 'seed-wrong' }, 'seed-confirmed': { t: 'seed-confirmed' },
  'restore-start': { t: 'restore-start', pass: 2 }, 'restore-progress': { t: 'restore-progress', phase: 'balances-unverified', block: 7 }, restored: { t: 'restored' }, 'loss-found': { t: 'loss-found' },
  'possibly-paid': { t: 'possibly-paid', intentDigest: ID }, 'view-only': { t: 'view-only' }, compose: { t: 'compose', op: 'withdrawal', from: 'form' }, quote: { t: 'quote' }, quoted: { t: 'quoted', repeat: true },
  'terms-changed': { t: 'terms-changed', to: COMPOSE }, 'back to ready': { t: 'back', to: READY }, 'back to compose': { t: 'back', to: COMPOSE }, 'back to not-sent': { t: 'back', to: NOT_SENT }, 'back to locked': { t: 'back', to: { k: 'locked', error: null } },
  'back to loss-review': { t: 'back', to: { k: 'loss-review' } }, 'repeat-required': { t: 'repeat-required' }, authorize: { t: 'authorize' }, progress: { t: 'progress', step: 'prove', fraction: 0.5 },
  'cancel to compose': { t: 'cancel-work', to: COMPOSE }, 'cancel to recovery': { t: 'cancel-work', to: AGAIN }, authorized: { t: 'authorized', total: 2, step: 'approval' },
  'wallet-step': { t: 'wallet-step', index: 1, step: 'settlement', stage: 'ask' }, 'all-sent': { t: 'all-sent' }, 'wallet-rejected': { t: 'wallet-rejected' }, 'wallet-unknown': { t: 'wallet-unknown' }, 'retry-send': { t: 'retry-send' },
  'open final': { t: 'open-payment', status: 'confirmed', final: true }, 'open pending': { t: 'open-payment', status: 'pending', final: false }, reconcile: { t: 'reconcile' },
  'reconciled final': { t: 'reconciled', status: 'confirmed', final: true }, 'reconciled pending': { t: 'reconciled', status: 'pending', final: false }, abandon: { t: 'abandon' },
  'wipe-start': { t: 'wipe-start' }, 'wipe-failed': { t: 'wipe-failed' }, wiped: { t: 'wiped' }, fatal: { t: 'fatal', view: FAULT }, lock: { t: 'lock', error: 'tab-lock-lost' },
};

const LOCKED: Phase = { k: 'locked', error: 'tab-lock-lost' };
const FAILED: Phase = { k: 'failed', view: FAULT };
const WIPING: Phase = { k: 'wiping' };
const RESTORING: Phase = { k: 'restoring', pass: 2, phase: 'restore-required', block: null };
const RECOVER: Phase = { k: 'needs-recovery', why: 'engine-empty' };
const PAID: Phase = { k: 'possibly-paid-review', intentDigest: ID };
const DONE: Phase = { k: 'result', status: 'confirmed' };
const REPEAT: Phase = { k: 'review', repeat: true };
/** What every phase with an open vault allows. */
const open = { lock: LOCKED, fatal: FAILED } as const;

/** The whole table. A pair that is not here must change nothing. */
const NEXT: Readonly<Record<PhaseKey, Readonly<Record<string, Phase>>>> = {
  checking: { 'probed bad': { k: 'unsupported', view: VIEW }, gate: { k: 'unavailable', why: 'not-approved' }, 'lock elsewhere': { k: 'elsewhere' }, 'no vault': { k: 'no-vault', error: null }, 'vault there': { k: 'locked', error: null } },
  unsupported: { recheck: { k: 'checking' }, 'wipe-start': WIPING }, unavailable: { recheck: { k: 'checking' }, 'wipe-start': WIPING }, elsewhere: { recheck: { k: 'checking' } },
  'no-vault': { 'start create': { k: 'unlocking', doing: 'create' }, 'start import': { k: 'unlocking', doing: 'import' }, 'lock elsewhere': { k: 'elsewhere' } },
  locked: { 'start open': { k: 'unlocking', doing: 'open' }, 'wipe-start': WIPING, 'lock elsewhere': { k: 'elsewhere' } },
  unlocking: {
    ...open, 'failed, vault left': { k: 'locked', error: 'wrong-passphrase' }, 'failed, no vault': { k: 'no-vault', error: 'quota' }, 'no vault': { k: 'no-vault', error: null }, created: { k: 'seed-show' }, unlocked: READY,
    'lock elsewhere': { k: 'elsewhere' }, 'recovery-needed': RECOVER, 'seed-needed': { k: 'seed-confirm', purpose: 'recheck', attemptsLeft: 4, canShowAgain: false }, 'restore-start': RESTORING,
  },
  'seed-show': { ...open, 'seed-seen': { k: 'seed-confirm', purpose: 'first', attemptsLeft: 2, canShowAgain: true }, 'wipe-start': WIPING },
  'seed-confirm': { ...open, 'seed-again': { k: 'seed-show' }, 'seed-wrong': { k: 'seed-confirm', purpose: 'recheck', attemptsLeft: 2, canShowAgain: true }, 'seed-confirmed': READY, 'back to ready': READY, 'wipe-start': WIPING },
  'needs-recovery': { ...open, 'restore-start': RESTORING, 'possibly-paid': PAID, 'view-only': READY, 'recovery-needed': RECOVER, 'wipe-start': WIPING },
  restoring: {
    ...open, 'restore-progress': { k: 'restoring', pass: 2, phase: 'balances-unverified', block: 7 }, restored: READY, 'loss-found': { k: 'loss-review' }, 'recovery-needed': RECOVER, 'cancel to recovery': AGAIN,
  },
  'loss-review': { ...open, 'restore-start': RESTORING, 'possibly-paid': PAID, 'view-only': READY, 'wipe-start': WIPING },
  'possibly-paid-review': { ...open, 'back to loss-review': { k: 'loss-review' }, 'loss-found': { k: 'loss-review' }, 'restore-start': RESTORING },
  ready: {
    ...open, 'seed-needed': { k: 'seed-confirm', purpose: 'recheck', attemptsLeft: 4, canShowAgain: false }, 'restore-start': RESTORING, compose: COMPOSE, 'open final': DONE, 'open pending': { k: 'submitted' }, 'wipe-start': WIPING,
  },
  compose: { ...open, quote: { k: 'quoting' }, 'back to ready': READY },
  quoting: { ...open, quoted: REPEAT, 'terms-changed': COMPOSE, 'cancel to compose': COMPOSE },
  review: { ...open, quote: { k: 'quoting' }, 'terms-changed': COMPOSE, 'back to compose': COMPOSE, 'repeat-required': REPEAT, authorize: { k: 'authorizing', step: 'prepare', fraction: 0 } },
  authorizing: {
    ...open, progress: { k: 'authorizing', step: 'prove', fraction: 0.5 }, 'terms-changed': COMPOSE, 'cancel to compose': COMPOSE, 'repeat-required': REPEAT,
    authorized: { k: 'wallet', index: 0, total: 2, step: 'approval', stage: 'ask' }, 'wallet-unknown': { k: 'submitted' },
  },
  wallet: {
    ...open, 'wallet-step': { k: 'wallet', index: 1, total: 2, step: 'settlement', stage: 'ask' }, 'all-sent': { k: 'submitted' }, 'wallet-rejected': { k: 'not-sent', index: 0, total: 2, step: 'approval' }, 'wallet-unknown': { k: 'submitted' },
  },
  'not-sent': { ...open, 'retry-send': { k: 'wallet', index: 1, total: 2, step: 'settlement', stage: 'ask' }, reconcile: { k: 'reconciling' }, abandon: { k: 'abandon-review' }, 'back to ready': READY },
  submitted: { ...open, reconcile: { k: 'reconciling' }, 'reconciled final': DONE, abandon: { k: 'abandon-review' }, 'back to ready': READY, 'back to not-sent': NOT_SENT },
  reconciling: { ...open, 'reconciled final': DONE, 'reconciled pending': { k: 'submitted' } },
  result: { ...open, reconcile: { k: 'reconciling' }, abandon: { k: 'abandon-review' }, 'back to ready': READY },
  'abandon-review': { ...open, 'reconciled final': DONE, 'back to not-sent': NOT_SENT },
  // W4-KEYS-2: a wipe behind a closed gate ends with the start checks and not with `no-vault`.
  wiping: { recheck: { k: 'checking' }, wiped: { k: 'no-vault', error: null }, 'wipe-failed': { k: 'wipe-failed' } },
  'wipe-failed': { 'wipe-start': WIPING, 'lock elsewhere': { k: 'elsewhere' } },
  failed: { lock: LOCKED, 'back to locked': { k: 'locked', error: null } },
};

describe('state machine', () => {
  it('RT-F01: every pair of a phase and an event gives what the table says, and every other pair returns the same object', () => {
    expect(Object.keys(PHASE).sort()).toEqual([...PHASE_KEYS].sort());
    let allowed = 0;
    let pairs = 0;
    for (const [k, p] of Object.entries(PHASE) as [PhaseKey, Phase][]) {
      Object.freeze(p);
      for (const name of Object.keys(NEXT[k])) expect(EVENTS, `${k}: ${name}`).toHaveProperty([name]);
      for (const [name, e] of Object.entries(EVENTS)) {
        const want = NEXT[k][name];
        pairs += 1;
        if (want === undefined) expect(reduce(p, e), `${k} + ${name}`).toBe(p);
        else { allowed += 1; expect(reduce(p, e), `${k} + ${name}`).toEqual(want); }
      }
    }
    expect([allowed, pairs]).toEqual([Object.values(NEXT).reduce((n, r) => n + Object.keys(r).length, 0), PHASE_KEYS.length * Object.keys(EVENTS).length]);
  });

  it('RT-F01: covers every event type', () => {
    const types: Record<FlowEvent['t'], true> = {
      recheck: true, probed: true, gate: true, 'lock-state': true, 'unlock-start': true, 'unlock-failed': true, created: true, unlocked: true, 'recovery-needed': true, 'seed-needed': true, 'seed-seen': true, 'seed-again': true,
      'seed-wrong': true, 'seed-confirmed': true, 'restore-start': true, 'restore-progress': true, restored: true, 'loss-found': true, 'possibly-paid': true, 'view-only': true, compose: true, quote: true, quoted: true, 'terms-changed': true,
      back: true, 'repeat-required': true, authorize: true, progress: true, 'cancel-work': true, authorized: true, 'wallet-step': true, 'all-sent': true, 'wallet-rejected': true, 'wallet-unknown': true, 'retry-send': true, 'open-payment': true,
      reconcile: true, reconciled: true, abandon: true, 'wipe-start': true, 'wipe-failed': true, wiped: true, fatal: true, lock: true,
    };
    expect(new Set(Object.values(EVENTS).map((e) => e.t))).toEqual(new Set(Object.keys(types)));
  });

  it('RT-F02: a lock leads from every phase with an open vault to locked, and changes no other phase', () => {
    const closed: readonly PhaseKey[] = ['checking', 'unsupported', 'unavailable', 'elsewhere', 'no-vault', 'locked', 'wiping', 'wipe-failed'];
    for (const k of PHASE_KEYS) {
      const next = reduce(PHASE[k], { t: 'lock', error: null });
      if (closed.includes(k)) expect(next, k).toBe(PHASE[k]);
      else expect(next, k).toEqual({ k: 'locked', error: null });
    }
  });

  it('locks at the last wrong attempt at the words', () => {
    let p: Phase = { k: 'seed-confirm', purpose: 'first', attemptsLeft: 5, canShowAgain: false };
    for (const left of [4, 3, 2, 1]) { p = reduce(p, { t: 'seed-wrong' }); expect(p).toMatchObject({ k: 'seed-confirm', attemptsLeft: left }); }
    expect(reduce(p, { t: 'seed-wrong' })).toEqual({ k: 'locked', error: 'too-many-word-attempts' });
  });

  it('guards the narrow cases', () => {
    const first: Phase = { k: 'seed-confirm', purpose: 'first', attemptsLeft: 5, canShowAgain: false };
    expect(reduce(first, { t: 'seed-again' })).toBe(first); // the words cannot be read back
    expect(reduce(first, { t: 'back', to: READY })).toBe(first); // no way around the first confirmation
    expect(reduce(AGAIN, { t: 'view-only' })).toBe(AGAIN);
    expect(reduce({ k: 'no-vault', error: null }, { t: 'unlock-start', doing: 'open' })).toEqual({ k: 'no-vault', error: null });
    const restoring: Phase = { k: 'restoring', pass: 1, phase: 'restore-required', block: 3 };
    expect(reduce(restoring, { t: 'cancel-work', to: COMPOSE })).toBe(restoring);
    expect(reduce({ k: 'ready' }, { t: 'open-payment', status: 'not-submitted', final: false })).toEqual({ k: 'result', status: 'not-submitted' });
    expect(reduce({ k: 'reconciling' }, { t: 'reconciled', status: 'not-submitted', final: false })).toEqual({ k: 'result', status: 'not-submitted' });
  });
});
