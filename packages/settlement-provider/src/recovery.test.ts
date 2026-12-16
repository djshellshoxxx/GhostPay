import { describe, expect, it } from 'vitest';
import { SettlementError } from './errors.js';
import { assertRecoverySafeguards, checkRecoveryInventory, validateRequirements, type RecoveryRequirement } from './recovery.js';

const REQS: readonly RecoveryRequirement[] = [
  { id: 'seed-phrase', kind: 'secret-material', description: 'Wallet seed phrase backed up offline', mandatory: true, offlineCapable: true },
  { id: 'intent-journal', kind: 'local-record', description: 'Encrypted intent journal export', mandatory: true, offlineCapable: true },
  { id: 'creation-block', kind: 'local-record', description: 'Wallet creation block (scan start hint)', mandatory: false, offlineCapable: true },
  { id: 'note-set', kind: 'chain-state', description: 'Notes rebuilt by scanning contract events', mandatory: true, offlineCapable: false },
  { id: 'eligibility-status', kind: 'external-service', description: 'Eligibility status from the provider service', mandatory: true, offlineCapable: false },
];
const ALL_VERIFIED = Object.fromEntries(REQS.map((r) => [r.id, 'verified' as const]));
const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

describe('recovery requirements', () => {
  it('separates offline-recoverable items from those that need chain or external services', () => {
    const c = checkRecoveryInventory(REQS, ALL_VERIFIED);
    expect(c.complete).toBe(true);
    expect(c.offline).toEqual(['seed-phrase', 'intent-journal', 'creation-block']);
    expect(c.needsNetwork).toEqual(['note-set', 'eligibility-status']);
  });

  it('chain state and external-service state can never be declared offline-capable', () => {
    expect(code(() => validateRequirements([{ ...REQS[3]!, offlineCapable: true }]))).toBe('INVALID_INPUT');
    expect(code(() => validateRequirements([{ ...REQS[4]!, offlineCapable: true }]))).toBe('INVALID_INPUT');
  });

  it('rejects malformed or duplicate requirements', () => {
    for (const bad of [null, [null], [{ ...REQS[0], id: 'Bad Id' }], [{ ...REQS[0], kind: 'vibes' }], [{ ...REQS[0], mandatory: 'yes' }],
      [{ ...REQS[0], offlineCapable: 1 }], [{ ...REQS[0], description: '' }], [REQS[0], REQS[0]], []]) {
      expect(code(() => validateRequirements(bad as never))).toBe('INVALID_INPUT');
    }
  });

  it('blocks spend while a mandatory safeguard is missing or unverified; optional gaps do not block', () => {
    expect(() => assertRecoverySafeguards(REQS, { ...ALL_VERIFIED, 'creation-block': 'missing' })).not.toThrow();
    const noSeed = Object.fromEntries(Object.entries(ALL_VERIFIED).filter(([k]) => k !== 'seed-phrase'));
    const c = checkRecoveryInventory(REQS, noSeed);
    expect(c).toMatchObject({ complete: false, missing: ['seed-phrase'], unverified: [] });
    try {
      assertRecoverySafeguards(REQS, { ...ALL_VERIFIED, 'seed-phrase': 'present-unverified', 'note-set': 'missing' });
      expect.unreachable();
    } catch (e) {
      expect((e as SettlementError).code).toBe('RECOVERY_SAFEGUARD_UNMET');
      expect((e as SettlementError).message).toBe('recovery safeguards unmet: missing note-set; unverified seed-phrase');
    }
  });

  it('refuses unknown inventory ids and statuses (typos must not hide a gap)', () => {
    expect(code(() => checkRecoveryInventory(REQS, { ...ALL_VERIFIED, 'seed-phrse': 'verified' }))).toBe('INVALID_INPUT');
    expect(code(() => checkRecoveryInventory(REQS, { ...ALL_VERIFIED, 'seed-phrase': 'ok' as never }))).toBe('INVALID_INPUT');
    expect(code(() => checkRecoveryInventory(REQS, null as never))).toBe('INVALID_INPUT');
  });
});
