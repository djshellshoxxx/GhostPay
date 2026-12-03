import { describe, expect, it } from 'vitest';
import { findForbiddenWording } from '../../copy.js';
import fc from 'fast-check';
import { qualAssert, qualRuns } from '../../qual.testutil.js';
import { P13_COPY, copyText, isKnownCopyKey } from './copy.js';
import { P13_GATE_DEFAULT } from './gate.js';
import {
  PRIVACY_MODE_IDS,
  isPrivacyModeId,
  modeDisclosureDigest,
  privacyModes,
  selectableModes,
  type PrivacyModeDescriptor,
} from './modes.js';

const LIST_FIELDS = ['protects', 'remainsPublic', 'technology', 'externalParties', 'recoveryDependencies', 'feesAndPerformance', 'details'] as const;

function allText(d: PrivacyModeDescriptor): string[] {
  return [d.title, d.summary, d.whenUnavailable, ...LIST_FIELDS.flatMap((f) => d[f])];
}

describe('privacy modes: catalogue', () => {
  it('has exactly three modes and no hybrid', () => {
    expect(PRIVACY_MODE_IDS).toEqual(['standard', 'confidential-fhe', 'shielded-zk']);
    expect(privacyModes().map((m) => m.id)).toEqual(['standard', 'confidential-fhe', 'shielded-zk']);
    expect(JSON.stringify(privacyModes()).toLowerCase()).not.toContain('hybrid');
    expect(isPrivacyModeId('standard')).toBe(true);
    expect(isPrivacyModeId('hybrid')).toBe(false);
    expect(isPrivacyModeId('toString')).toBe(false);
    expect(isPrivacyModeId(3)).toBe(false);
  });

  it('every descriptor is complete, frozen and non-empty', () => {
    for (const d of privacyModes()) {
      expect(Object.isFrozen(d)).toBe(true);
      expect(Object.isFrozen(d.availability)).toBe(true);
      for (const f of LIST_FIELDS) {
        expect(Object.isFrozen(d[f]), `${d.id}.${f}`).toBe(true);
        expect(d[f].length, `${d.id}.${f}`).toBeGreaterThan(0);
      }
      expect(d.title.length).toBeGreaterThan(0);
      expect(d.summary.split(/[.!?]\s/).length, `${d.id} summary is one sentence`).toBe(1);
      expect(d.whenUnavailable.length).toBeGreaterThan(0);
      expect(['available', 'unavailable']).toContain(d.availability.state);
      expect(isKnownCopyKey(d.availability.reasonKey)).toBe(true);
      expect(Object.keys(d).sort()).toEqual(
        ['availability', 'copyKeys', 'details', 'externalParties', 'feesAndPerformance', 'id', 'protects', 'recoveryDependencies', 'remainsPublic', 'summary', 'technology', 'title', 'whenUnavailable'].sort(),
      );
    }
  });

  it('returns fresh frozen results that callers cannot use to change the catalogue', () => {
    const a = privacyModes();
    expect(Object.isFrozen(a)).toBe(true);
    expect(() => (a as PrivacyModeDescriptor[]).push(a[0] as PrivacyModeDescriptor)).toThrow(TypeError);
    expect(privacyModes()).toEqual(a);
  });

  it('every displayed string passes the forbidden-wording check and claims no review or deployment', () => {
    for (const d of privacyModes()) {
      for (const text of allText(d)) {
        expect(findForbiddenWording(text), `${d.id}: ${text}`).toBeNull();
        expect(text).not.toMatch(/\baudited\b|\bdeployed\b|\bmainnet[- ]ready\b|\bsecure\b|\bhybrid\b/i);
      }
    }
  });

  it('every displayed string comes from a known copy key, and every mode key is a checked P13 copy entry', () => {
    for (const d of privacyModes()) {
      expect(d.copyKeys.length).toBeGreaterThan(5);
      expect(new Set(d.copyKeys).size).toBe(d.copyKeys.length);
      for (const key of d.copyKeys) {
        expect(isKnownCopyKey(key), key).toBe(true);
        expect(findForbiddenWording(copyText(key) ?? ''), key).toBeNull();
      }
      for (const text of allText(d)) expect(d.copyKeys.map((k) => copyText(k))).toContain(text);
    }
    for (const key of Object.keys(P13_COPY).filter((k) => k.startsWith('P13_MODE_'))) {
      expect(privacyModes().some((d) => d.copyKeys.includes(key)), `${key} unused`).toBe(true);
    }
  });
});

describe('privacy modes: content is accurate to this repository', () => {
  const byId = (id: string): PrivacyModeDescriptor => privacyModes().find((m) => m.id === id) as PrivacyModeDescriptor;
  const joined = (id: string): string => allText(byId(id)).join('\n');

  it('standard: stealth destinations, public amount, router fee', () => {
    const t = joined('standard');
    expect(t).toMatch(/stealth/i);
    expect(t).toMatch(/amount/i);
    expect(t).toMatch(/0\.25%/);
    expect(byId('standard').remainsPublic.join(' ')).toMatch(/amount/i);
    expect(byId('standard').availability.state).toBe('available');
  });

  it('confidential-fhe: Zama fhEVM, ERC-7984, Sepolia, attestation honesty, trust, relayer, key size, fee, recovery', () => {
    const d = byId('confidential-fhe');
    const t = joined('confidential-fhe');
    expect(t).toMatch(/fhEVM/);
    expect(t).toMatch(/ERC-7984/);
    expect(t).toMatch(/Sepolia/);
    expect(t).toMatch(/zero-knowledge proof of knowledge/i);
    expect(t).toMatch(/threshold signature/i);
    expect(t).toMatch(/coprocessors?/i);
    expect(t).toMatch(/honest majority/i);
    expect(t).toMatch(/threshold/i);
    expect(t).toMatch(/key.management/i);
    expect(d.externalParties.join(' ')).toMatch(/relayer.*stealth address.*handle.*network address/i);
    expect(d.feesAndPerformance.join(' ')).toMatch(/50 MB/);
    expect(d.feesAndPerformance.join(' ')).toMatch(/0\.25%/);
    expect(d.feesAndPerformance.join(' ')).toMatch(/no extra/i);
    expect(d.remainsPublic.join(' ')).toMatch(/wrap/i);
    expect(d.remainsPublic.join(' ')).toMatch(/handles/i);
    expect(d.recoveryDependencies.join(' ')).toMatch(/stealth keys/i);
    expect(d.recoveryDependencies.join(' ')).toMatch(/rescan/i);
    expect(d.recoveryDependencies.join(' ')).toMatch(/Zama decryption/i);
    expect(d.availability).toEqual({ state: 'unavailable', reasonKey: 'P13_MODE_FHE_UNAVAILABLE' });
    expect(copyText('P13_MODE_FHE_UNAVAILABLE')).toMatch(/preparation is turned off/i);
    // The on-chain check is an attestation, never described as an on-chain proof verification.
    expect(t).not.toMatch(/verified on-chain by the contract|proof is verified on-chain/i);
  });

  it('shielded-zk: Groth16 pool facts, public values, test crowd, insecure ceremony, seed and note backup, dormant', () => {
    const d = byId('shielded-zk');
    const t = joined('shielded-zk');
    expect(t).toMatch(/Groth16/);
    expect(t).toMatch(/BN254/);
    expect(t).toMatch(/circom 2\.2\.3/);
    expect(t).toMatch(/snarkjs 0\.7\.6/);
    expect(t).toMatch(/0xbow/);
    expect(t).toMatch(/shielded settlement state transitions/);
    for (const field of ['deposit value', 'depositor', 'withdrawn value', 'recipient', 'relayer fee', 'timing']) {
      expect(d.remainsPublic.join(' ').toLowerCase(), field).toContain(field);
    }
    expect(d.protects.join(' ')).toMatch(/link between a deposit and a later withdrawal/);
    expect(t).toMatch(/small test crowd/);
    expect(t).toMatch(/insecure development ceremony/);
    expect(d.recoveryDependencies.join(' ')).toMatch(/seed/i);
    expect(d.recoveryDependencies.join(' ')).toMatch(/note backup/i);
    expect(d.availability.state).toBe('unavailable');
    expect(copyText(d.availability.reasonKey)).toMatch(/dormant/i);
    // It does not hide amounts: the protection list never says so.
    expect(d.protects.join(' ')).not.toMatch(/amount/i);
  });

  it('only the standard mode makes no claim to hide the amount', () => {
    expect(byId('standard').protects.join(' ')).not.toMatch(/encrypt/i);
  });
});

describe('selectableModes', () => {
  it('returns only the standard mode in the shipped default', () => {
    const modes = selectableModes(P13_GATE_DEFAULT);
    expect(modes.map((m) => m.id)).toEqual(['standard']);
    expect(modes.every((m) => m.availability.state === 'available')).toBe(true);
    expect(Object.isFrozen(modes)).toBe(true);
  });

  it('cannot be widened by any gate configuration in this phase, including malformed and hostile ones', () => {
    const configs: unknown[] = [
      { enabled: true },
      { enabled: true, protocolId: 'ct1-zama' },
      { enabled: true, protocolId: 'ct1-zama', allowFixture: true },
      { enabled: true, protocolId: 'shielded-pool' },
      { enabled: true, protocolId: 'ctm-cleartext', allowFixture: true },
      { enabled: 'yes', junk: 1 },
      null,
      undefined,
      'on',
      [],
      Object.create({ enabled: true }) as unknown,
    ];
    for (const c of configs) expect(selectableModes(c).map((m) => m.id), JSON.stringify(c)).toEqual(['standard']);
  });

  it('never lists an unavailable experimental mode for display', () => {
    const ids = selectableModes({ enabled: true, protocolId: 'ct1-zama' }).map((m) => m.id);
    expect(ids).not.toContain('confidential-fhe');
    expect(ids).not.toContain('shielded-zk');
  });
});

describe('modeDisclosureDigest', () => {
  it('is a stable sha256 digest per mode, distinct across modes', () => {
    const digests = privacyModes().map((m) => modeDisclosureDigest(m));
    for (const d of digests) expect(d).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(new Set(digests).size).toBe(3);
    expect(privacyModes().map((m) => modeDisclosureDigest(m))).toEqual(digests);
  });

  it('accepts a mode id and equals the digest of its descriptor', () => {
    for (const m of privacyModes()) expect(modeDisclosureDigest(m.id)).toBe(modeDisclosureDigest(m));
  });

  it('covers the displayed wording, not only the keys', () => {
    const copy = P13_COPY as Record<string, string>;
    const before = modeDisclosureDigest('standard');
    const original = copy['P13_MODE_STANDARD_SUMMARY'] ?? '';
    expect(original.length).toBeGreaterThan(0);
    try {
      copy['P13_MODE_STANDARD_SUMMARY'] = `${original} Edited.`;
      expect(modeDisclosureDigest('standard')).not.toBe(before);
    } finally {
      copy['P13_MODE_STANDARD_SUMMARY'] = original;
    }
    expect(modeDisclosureDigest('standard')).toBe(before);
  });

  it('changes when any field changes and refuses unknown modes', () => {
    const d = privacyModes()[1] as PrivacyModeDescriptor;
    expect(modeDisclosureDigest({ ...d, protects: [...d.protects, 'x'] })).not.toBe(modeDisclosureDigest(d));
    expect(modeDisclosureDigest({ ...d, availability: { state: 'available', reasonKey: d.availability.reasonKey } })).not.toBe(modeDisclosureDigest(d));
    expect(() => modeDisclosureDigest('hybrid' as never)).toThrow(expect.objectContaining({ code: 'P13_UNSUPPORTED' }));
  });

  it('refuses a descriptor that carries an unknown copy key or is not an object', () => {
    const d = privacyModes()[0] as PrivacyModeDescriptor;
    expect(() => modeDisclosureDigest({ ...d, copyKeys: [...d.copyKeys, 'NOPE'] })).toThrow(expect.objectContaining({ code: 'P13_UNSUPPORTED' }));
    expect(() => modeDisclosureDigest({ ...d, copyKeys: 'x' as never })).toThrow(expect.objectContaining({ code: 'P13_UNSUPPORTED' }));
    expect(() => modeDisclosureDigest(null as never)).toThrow(expect.objectContaining({ code: 'P13_UNSUPPORTED' }));
    expect(() => modeDisclosureDigest({ ...d, id: 'hybrid' as never })).toThrow(expect.objectContaining({ code: 'P13_UNSUPPORTED' }));
  });
});

describe('copy regressions cannot ship', () => {
  it('privacyModes refuses a line that makes a forbidden claim, then recovers', () => {
    const copy = P13_COPY as Record<string, string>;
    const original = copy['P13_MODE_ZK_PROTECTS_1'] ?? '';
    try {
      copy['P13_MODE_ZK_PROTECTS_1'] = 'Hides who pays: fully anonymous.';
      expect(() => privacyModes()).toThrow(expect.objectContaining({ code: 'P13_UNSUPPORTED' }));
      expect(() => selectableModes(undefined)).toThrow(expect.objectContaining({ code: 'P13_UNSUPPORTED' }));
    } finally {
      copy['P13_MODE_ZK_PROTECTS_1'] = original;
    }
    expect(privacyModes()).toHaveLength(3);
  });
});

describe('selectableModes qualification property', () => {
  it('property: no gate configuration, however hostile, makes an unavailable mode selectable', () => {
    qualAssert(
      'modes.selectable-fail-closed',
      fc.property(
        fc.oneof(
          fc.anything({ withBigInt: true, withNullPrototype: true, withObjectString: true, withSparseArray: true }),
          fc.record({ enabled: fc.boolean(), protocolId: fc.string(), allowFixture: fc.boolean(), consentDigest: fc.string(), modes: fc.array(fc.string()) }, { requiredKeys: [] }),
        ),
        (cfg) => {
          expect(selectableModes(cfg).map((m) => m.id)).toEqual(['standard']);
        },
      ),
      { seed: 20261203, numRuns: qualRuns(200) },
    );
  });
});
