import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ACK_TTL_MS, DEFAULT_POLICY, acknowledgementState, evaluateSafeguards,
  type AckState, type BackupSafeguardState, type JournalStoreState, type SafeguardInput, type SafeguardPolicy,
} from './policy';

const base: SafeguardInput = { kind: 'payment', store: 'readable', backup: 'verified-fresh', backupVia: 'export', ack: 'absent' };
const decide = (input: Partial<SafeguardInput> = {}, policy: SafeguardPolicy = DEFAULT_POLICY) => evaluateSafeguards({ ...base, ...input }, policy);

describe('payment safeguard policy: journal store (hard block)', () => {
  it.each<JournalStoreState>(['unavailable', 'unreadable'])('blocks a payment when the journal store is %s, whatever backup or acknowledgement exists', (store) => {
    for (const backup of ['verified-fresh', 'verified-stale', 'exported-unverified', 'none'] as const) {
      for (const ack of ['valid', 'expired', 'absent', 'unavailable'] as const) {
        expect(decide({ store, backup, ack })).toEqual({
          allow: false, reason: store === 'unavailable' ? 'journal-unavailable' : 'journal-unreadable', waivable: false,
        });
      }
    }
  });
});

describe('payment safeguard policy: backup', () => {
  it('allows when a verified fresh backup exists', () => {
    expect(decide()).toEqual({ allow: true, via: 'verified-backup' });
  });

  it.each<[BackupSafeguardState, string]>([
    ['none', 'backup-required'],
    ['exported-unverified', 'backup-unverified'],
    ['verified-stale', 'backup-stale'],
  ])('blocks a %s backup without a valid acknowledgement', (backup, reason) => {
    expect(decide({ backup })).toEqual({ allow: false, reason, waivable: true });
  });

  it.each<AckState>(['absent', 'expired'])('does not treat a %s acknowledgement as consent', (ack) => {
    expect(decide({ backup: 'none', ack })).toMatchObject({ allow: false, waivable: true });
  });

  it('cannot be waived when the acknowledgement cannot be recorded', () => {
    expect(decide({ backup: 'none', ack: 'unavailable' })).toEqual({ allow: false, reason: 'backup-required', waivable: false });
  });

  it('allows an informed acknowledgement, never silently: the decision says it was used', () => {
    for (const backup of ['none', 'exported-unverified', 'verified-stale'] as const) {
      expect(decide({ backup, ack: 'valid' })).toEqual({ allow: true, via: 'acknowledged' });
    }
  });

  it('a verified fresh backup wins over an acknowledgement', () => {
    expect(decide({ ack: 'valid' })).toEqual({ allow: true, via: 'verified-backup' });
  });

  it('owner decision: waiver off makes every non-fresh state a hard block', () => {
    const strict = { ...DEFAULT_POLICY, allowAcknowledgement: false };
    expect(decide({ backup: 'none', ack: 'valid' }, strict)).toEqual({ allow: false, reason: 'backup-required', waivable: false });
    expect(decide({}, strict)).toEqual({ allow: true, via: 'verified-backup' });
  });

  it('owner decision: file confirmation can be required instead of the in-memory check', () => {
    const strict = { ...DEFAULT_POLICY, requireFileConfirmation: true };
    expect(decide({ backupVia: 'export' }, strict)).toEqual({ allow: false, reason: 'backup-unverified', waivable: true });
    expect(decide({ backupVia: 'file' }, strict)).toEqual({ allow: true, via: 'verified-backup' });
  });
});

describe('payment safeguard policy: scope', () => {
  it('gates payments by default and leaves other transaction kinds to the journal itself', () => {
    expect(DEFAULT_POLICY.gatedKinds).toEqual(['payment']);
    expect(decide({ kind: 'registry', backup: 'none', store: 'unreadable' })).toEqual({ allow: true, via: 'not-gated' });
    expect(decide({ kind: 'approval', backup: 'none' })).toEqual({ allow: true, via: 'not-gated' });
  });

  it('can gate approvals too', () => {
    expect(decide({ kind: 'approval', backup: 'none' }, { ...DEFAULT_POLICY, gatedKinds: ['payment', 'approval'] })).toMatchObject({ allow: false });
  });
});

describe('acknowledgementState', () => {
  const now = 1_000_000;
  it('is valid only inside its lifetime', () => {
    expect(acknowledgementState(undefined, now)).toBe('absent');
    expect(acknowledgementState({ at: now }, now)).toBe('valid');
    expect(acknowledgementState({ at: now - ACK_TTL_MS + 1 }, now)).toBe('valid');
    expect(acknowledgementState({ at: now - ACK_TTL_MS }, now)).toBe('expired');
  });
  it('treats an acknowledgement from the future as invalid rather than as consent', () => {
    expect(acknowledgementState({ at: now + 1 }, now)).toBe('expired');
    expect(acknowledgementState({ at: Number.NaN }, now)).toBe('expired');
  });
});

describe('payment safeguard policy: invariants over every state', () => {
  const stores = fc.constantFrom<JournalStoreState>('readable', 'unreadable', 'unavailable');
  const backups = fc.constantFrom<BackupSafeguardState>('verified-fresh', 'verified-stale', 'exported-unverified', 'none');
  const acks = fc.constantFrom<AckState>('valid', 'expired', 'absent', 'unavailable');
  const vias = fc.constantFrom<'export' | 'file'>('export', 'file');
  const kinds = fc.constantFrom<SafeguardInput['kind']>('payment', 'approval', 'registry', 'transaction');
  const policies = fc.record({
    gatedKinds: fc.subarray<SafeguardInput['kind']>(['payment', 'approval', 'registry', 'transaction']),
    allowAcknowledgement: fc.boolean(),
    requireFileConfirmation: fc.boolean(),
  });

  it('never allows a gated payment without a readable store and either a verified fresh backup or an explicit valid acknowledgement', () => {
    fc.assert(fc.property(kinds, stores, backups, vias, acks, policies, (kind, store, backup, backupVia, ack, policy) => {
      const input: SafeguardInput = { kind, store, backup, backupVia, ack };
      const frozen = JSON.stringify(input);
      const decision = evaluateSafeguards(input, policy);
      expect(JSON.stringify(input)).toBe(frozen);
      expect(evaluateSafeguards(input, policy)).toEqual(decision);
      if (!policy.gatedKinds.includes(kind)) { expect(decision).toEqual({ allow: true, via: 'not-gated' }); return; }
      if (decision.allow) {
        expect(store).toBe('readable');
        if (decision.via === 'verified-backup') {
          expect(backup).toBe('verified-fresh');
          if (policy.requireFileConfirmation) expect(backupVia).toBe('file');
        } else {
          expect(decision.via).toBe('acknowledged');
          expect(ack).toBe('valid');
          expect(policy.allowAcknowledgement).toBe(true);
          // An acknowledgement is only ever the way through when the backup safeguard itself is not satisfied.
          if (backup === 'verified-fresh') expect(policy.requireFileConfirmation && backupVia !== 'file').toBe(true);
        }
      } else if (store !== 'readable') {
        expect(decision.waivable).toBe(false);
      } else {
        // A waivable block can only be waived by an acknowledgement the policy accepts and the browser can record.
        expect(decision.waivable).toBe(policy.allowAcknowledgement && ack !== 'unavailable');
      }
    }), { numRuns: 2000 });
  });
});
