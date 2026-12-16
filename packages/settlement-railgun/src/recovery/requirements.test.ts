import { describe, expect, it } from 'vitest';
import { assertNoForbiddenClaims, checkRecoveryInventory, validateRequirements } from '@ghostpay/settlement-provider';
import { RAILGUN_DEPLOYMENT_BLOCKS, RAILGUN_RECOVERY_REQUIREMENTS, RAILGUN_REQUIREMENT_IDS } from './requirements.js';

describe('RAILGUN recovery requirements', () => {
  it('pass the provider-neutral validator and are frozen', () => {
    expect(validateRequirements(RAILGUN_RECOVERY_REQUIREMENTS)).toEqual(RAILGUN_RECOVERY_REQUIREMENTS);
    expect(Object.isFrozen(RAILGUN_RECOVERY_REQUIREMENTS) && RAILGUN_RECOVERY_REQUIREMENTS.every((r) => Object.isFrozen(r))).toBe(true);
    expect(RAILGUN_RECOVERY_REQUIREMENTS.map((r) => r.id)).toEqual(Object.values(RAILGUN_REQUIREMENT_IDS));
  });

  it('only items that need no chain, RPC, indexer or POI node are offline-capable', () => {
    const all = Object.fromEntries(RAILGUN_RECOVERY_REQUIREMENTS.map((r) => [r.id, 'verified' as const]));
    const c = checkRecoveryInventory(RAILGUN_RECOVERY_REQUIREMENTS, all);
    expect(c.offline).toEqual(['wallet-seed-backup', 'recovery-inventory', 'intent-journal', 'wallet-creation-blocks', 'engine-db-encryption-key']);
    expect(c.needsNetwork).toEqual(['utxo-merkletree', 'wallet-notes', 'nullifier-status', 'txid-merkletree', 'poi-status']);
    for (const r of RAILGUN_RECOVERY_REQUIREMENTS) {
      if (r.kind === 'chain-state' || r.kind === 'external-service') expect(r.offlineCapable, r.id).toBe(false);
    }
  });

  it('mandatory set: seed backup, inventory, journal and rebuilt chain state; optimisations and POI (eligibility gate) are not', () => {
    expect(RAILGUN_RECOVERY_REQUIREMENTS.filter((r) => r.mandatory).map((r) => r.id)).toEqual([
      'wallet-seed-backup', 'recovery-inventory', 'intent-journal', 'utxo-merkletree', 'wallet-notes', 'nullifier-status',
    ]);
  });

  it('descriptions make no anonymity or untraceability claims', () => {
    for (const r of RAILGUN_RECOVERY_REQUIREMENTS) expect(() => assertNoForbiddenClaims(r.description)).not.toThrow();
  });

  it('deployment blocks come from shared-models 8.2.3 NETWORK_CONFIG (local 31337 = 0, Sepolia = 5784866)', () => {
    expect(RAILGUN_DEPLOYMENT_BLOCKS).toEqual({ 31337: 0, 11155111: 5_784_866 });
    expect(Object.isFrozen(RAILGUN_DEPLOYMENT_BLOCKS)).toBe(true);
  });
});
