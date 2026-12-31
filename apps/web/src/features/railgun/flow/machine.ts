import type { Phase, PhaseKey, Reduce } from '../contract';

/** Where `back` may lead from each phase. */
const BACK: Partial<Record<PhaseKey, readonly PhaseKey[]>> = {
  compose: ['ready'], review: ['compose'], submitted: ['ready', 'not-sent'], result: ['ready'], 'not-sent': ['ready'], 'seed-confirm': ['ready'],
  'abandon-review': ['not-sent', 'submitted', 'result'], 'possibly-paid-review': ['needs-recovery', 'loss-review'], failed: ['locked'],
};
/** Phases in which `lock` and `fatal` change nothing: no vault is open, or it is being deleted. */
const CLOSED: readonly PhaseKey[] = ['checking', 'unsupported', 'unavailable', 'elsewhere', 'no-vault', 'locked', 'wiping', 'wipe-failed'];

const READY: Phase = { k: 'ready' };
const SUBMITTED: Phase = { k: 'submitted' };

/** The state machine of the RAILGUN view: pure, no clock and no I/O. An event that a phase does not allow returns the same object. */
export const reduce: Reduce = (p, e) => {
  const at = (...keys: readonly PhaseKey[]): boolean => keys.includes(p.k);
  switch (e.t) {
    case 'recheck': return at('unsupported', 'unavailable', 'elsewhere', 'wiping') ? { k: 'checking' } : p;
    case 'probed': return p.k === 'checking' && !e.view.supported ? { k: 'unsupported', view: e.view } : p;
    case 'gate': return p.k === 'checking' ? { k: 'unavailable', why: e.why } : p;
    case 'lock-state':
      if (e.vault === 'elsewhere') return at('checking', 'no-vault', 'locked', 'unlocking', 'wipe-failed') ? { k: 'elsewhere' } : p;
      if (e.vault === 'none') return at('checking', 'unlocking') ? { k: 'no-vault', error: null } : p;
      return p.k === 'checking' ? { k: 'locked', error: null } : p;
    case 'unlock-start': return p.k === (e.doing === 'open' ? 'locked' : 'no-vault') ? { k: 'unlocking', doing: e.doing } : p;
    case 'unlock-failed': return p.k === 'unlocking' ? { k: e.vault === 'none' ? 'no-vault' : 'locked', error: e.error } : p;
    case 'created': return p.k === 'unlocking' ? { k: 'seed-show' } : p;
    case 'unlocked': return p.k === 'unlocking' ? READY : p;
    case 'recovery-needed': return at('unlocking', 'needs-recovery', 'restoring') ? { k: 'needs-recovery', why: e.why } : p;
    case 'seed-needed': return at('unlocking', 'ready') ? { k: 'seed-confirm', purpose: e.purpose, attemptsLeft: e.attemptsLeft, canShowAgain: e.canShowAgain } : p;
    case 'seed-seen': return p.k === 'seed-show' ? { k: 'seed-confirm', purpose: 'first', attemptsLeft: e.attemptsLeft, canShowAgain: true } : p;
    case 'seed-again': return p.k === 'seed-confirm' && p.canShowAgain ? { k: 'seed-show' } : p;
    case 'seed-wrong':
      if (p.k !== 'seed-confirm') return p;
      return p.attemptsLeft <= 1 ? { k: 'locked', error: 'too-many-word-attempts' } : { ...p, attemptsLeft: p.attemptsLeft - 1 };
    case 'seed-confirmed': return p.k === 'seed-confirm' ? READY : p;
    case 'restore-start':
      return at('unlocking', 'needs-recovery', 'loss-review', 'possibly-paid-review', 'ready') ? { k: 'restoring', pass: e.pass, phase: 'restore-required', block: null } : p;
    case 'restore-progress': return p.k === 'restoring' ? { ...p, phase: e.phase, block: e.block } : p;
    case 'restored': return p.k === 'restoring' ? READY : p;
    case 'loss-found': return at('restoring', 'possibly-paid-review') ? { k: 'loss-review' } : p;
    case 'possibly-paid': return at('needs-recovery', 'loss-review') ? { k: 'possibly-paid-review', intentDigest: e.intentDigest } : p;
    case 'view-only': return p.k === 'loss-review' || (p.k === 'needs-recovery' && p.why === 'unresolved') ? READY : p;
    case 'compose': return p.k === 'ready' ? { k: 'compose', op: e.op, from: e.from } : p;
    case 'quote': return at('compose', 'review') ? { k: 'quoting' } : p;
    case 'quoted': return p.k === 'quoting' ? { k: 'review', repeat: e.repeat } : p;
    case 'terms-changed': return at('quoting', 'review', 'authorizing') && e.to.k === 'compose' ? e.to : p;
    case 'back': {
      if (BACK[p.k]?.includes(e.to.k) !== true || (p.k === 'seed-confirm' && p.purpose === 'first')) return p;
      return e.to;
    }
    case 'repeat-required': return at('review', 'authorizing') ? { k: 'review', repeat: true } : p;
    case 'authorize': return p.k === 'review' ? { k: 'authorizing', step: 'prepare', fraction: 0 } : p;
    case 'progress': return p.k === 'authorizing' ? { k: 'authorizing', step: e.step, fraction: e.fraction } : p;
    case 'cancel-work':
      if (p.k === 'restoring') return e.to.k === 'needs-recovery' ? e.to : p;
      return at('quoting', 'authorizing') && e.to.k === 'compose' ? e.to : p;
    case 'authorized': return p.k === 'authorizing' ? { k: 'wallet', index: 0, total: e.total, step: e.step, stage: 'ask' } : p;
    case 'wallet-step': return p.k === 'wallet' ? { k: 'wallet', index: e.index, total: p.total, step: e.step, stage: e.stage } : p;
    case 'all-sent': return p.k === 'wallet' ? SUBMITTED : p;
    case 'wallet-rejected': return p.k === 'wallet' ? { k: 'not-sent', index: p.index, total: p.total, step: p.step } : p;
    // After a hand-off nothing is ever called failed or not sent: only the chain can say so.
    case 'wallet-unknown': return at('wallet', 'authorizing') ? SUBMITTED : p;
    case 'retry-send': return p.k === 'not-sent' ? { k: 'wallet', index: p.index, total: p.total, step: p.step, stage: 'ask' } : p;
    case 'open-payment':
      if (p.k !== 'ready') return p;
      return e.final || e.status === 'not-submitted' ? { k: 'result', status: e.status } : SUBMITTED;
    case 'reconcile': return at('not-sent', 'submitted', 'result') ? { k: 'reconciling' } : p;
    case 'reconciled':
      if (!at('submitted', 'reconciling', 'abandon-review')) return p;
      if (e.final || e.status === 'not-submitted') return { k: 'result', status: e.status };
      return p.k === 'reconciling' ? SUBMITTED : p;
    case 'abandon': return at('not-sent', 'submitted', 'result') ? { k: 'abandon-review' } : p;
    case 'wipe-start': return at('unsupported', 'unavailable', 'locked', 'seed-show', 'seed-confirm', 'needs-recovery', 'loss-review', 'ready', 'wipe-failed') ? { k: 'wiping' } : p;
    case 'wipe-failed': return p.k === 'wiping' ? { k: 'wipe-failed' } : p;
    case 'wiped': return p.k === 'wiping' ? { k: 'no-vault', error: null } : p;
    case 'fatal': return p.k === 'failed' || CLOSED.includes(p.k) ? p : { k: 'failed', view: e.view };
    case 'lock': return CLOSED.includes(p.k) ? p : { k: 'locked', error: e.error };
  }
};
