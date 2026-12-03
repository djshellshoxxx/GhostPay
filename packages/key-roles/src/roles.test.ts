import { describe, expect, it } from 'vitest';
import {
  isKeyRole,
  isPurposeAllowed,
  isSecretRole,
  KEY_ROLES,
  LIMITS,
  ROLE_PURPOSES,
  ROLE_SECRET_NEEDS,
  roleForPurpose,
  SECRET_ROLES,
  SINGLE_USE_ROLES,
  SPEND_HANDLE_MAX_TTL_MS,
} from './roles.js';

const RESERVED = KEY_ROLES.filter((r) => !(SECRET_ROLES as readonly string[]).includes(r));
const ODD = ['SPEND', 'Spend', ' spend', 'spend ', 'spend\n', '', 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];
const NON_STRINGS = [undefined, null, 0, 1, true, {}, [], ['spend'], Symbol('spend'), 10n, () => 'spend'];

describe('role tables', () => {
  it('lists six roles of which three are secret roles', () => {
    expect([...KEY_ROLES]).toEqual(['spend', 'view', 'invoice-sign', 'identity-sign', 'device-auth', 'service-authorize']);
    expect([...SECRET_ROLES]).toEqual(['spend', 'view', 'invoice-sign']);
    expect(RESERVED).toEqual(['identity-sign', 'device-auth', 'service-authorize']);
  });

  it('every purpose maps to exactly one role', () => {
    const owners = new Map<string, string[]>();
    for (const role of KEY_ROLES) {
      for (const p of ROLE_PURPOSES[role]) owners.set(p, [...(owners.get(p) ?? []), role]);
    }
    expect(owners.size).toBeGreaterThan(0);
    for (const [purpose, roles] of owners) {
      expect(roles, purpose).toHaveLength(1);
      expect(roleForPurpose(purpose)).toBe(roles[0]);
    }
  });

  it('reserved roles have empty allowlists', () => {
    for (const r of RESERVED) expect(ROLE_PURPOSES[r]).toHaveLength(0);
  });

  it('secret roles have non-empty allowlists', () => {
    for (const r of SECRET_ROLES) expect(ROLE_PURPOSES[r].length).toBeGreaterThan(0);
  });

  it('tables are frozen', () => {
    expect(Object.isFrozen(KEY_ROLES)).toBe(true);
    expect(Object.isFrozen(SECRET_ROLES)).toBe(true);
    expect(Object.isFrozen(ROLE_PURPOSES)).toBe(true);
    expect(Object.isFrozen(ROLE_SECRET_NEEDS)).toBe(true);
    expect(Object.isFrozen(LIMITS)).toBe(true);
    for (const r of KEY_ROLES) expect(Object.isFrozen(ROLE_PURPOSES[r])).toBe(true);
    for (const r of SECRET_ROLES) expect(Object.isFrozen(ROLE_SECRET_NEEDS[r])).toBe(true);
  });
});

describe('ROLE_SECRET_NEEDS', () => {
  it('view needs only view, invoice-sign only invoice-sign, spend needs spend+view', () => {
    expect([...ROLE_SECRET_NEEDS.view]).toEqual(['view']);
    expect([...ROLE_SECRET_NEEDS['invoice-sign']]).toEqual(['invoice-sign']);
    expect([...ROLE_SECRET_NEEDS.spend].sort()).toEqual(['spend', 'view']);
  });

  it('covers exactly the secret roles and nothing reserved', () => {
    expect(Object.keys(ROLE_SECRET_NEEDS).sort()).toEqual([...SECRET_ROLES].sort());
    for (const r of SECRET_ROLES) for (const need of ROLE_SECRET_NEEDS[r]) expect(SECRET_ROLES).toContain(need);
  });

  it('invoice-sign and view operations can never reach the spend secret', () => {
    expect(ROLE_SECRET_NEEDS.view).not.toContain('spend');
    expect(ROLE_SECRET_NEEDS['invoice-sign']).not.toContain('spend');
  });
});

describe('limits and single-use', () => {
  it('spend is the only single-use role and its TTL cap is below the generic cap', () => {
    expect([...SINGLE_USE_ROLES]).toEqual(['spend']);
    expect(SPEND_HANDLE_MAX_TTL_MS).toBe(LIMITS.spendHandleMaxTtlMs);
    expect(SPEND_HANDLE_MAX_TTL_MS).toBeLessThan(LIMITS.maxHandleTtlMs);
  });
});

describe('isKeyRole / isSecretRole', () => {
  it('accepts exact names only', () => {
    for (const r of KEY_ROLES) expect(isKeyRole(r)).toBe(true);
    for (const r of SECRET_ROLES) expect(isSecretRole(r)).toBe(true);
    for (const r of RESERVED) expect(isSecretRole(r)).toBe(false);
  });

  it('rejects case variants, whitespace, prototype names and non-strings', () => {
    for (const v of [...ODD, ...NON_STRINGS]) {
      expect(isKeyRole(v), typeof v).toBe(false);
      expect(isSecretRole(v)).toBe(false);
    }
  });
});

describe('isPurposeAllowed / roleForPurpose', () => {
  it('allows exactly the role allowlist', () => {
    for (const role of KEY_ROLES) {
      for (const p of ROLE_PURPOSES[role]) {
        expect(isPurposeAllowed(role, p)).toBe(true);
        for (const other of KEY_ROLES) if (other !== role) expect(isPurposeAllowed(other, p)).toBe(false);
      }
    }
  });

  it('refuses unknown roles, case variants, prototype names and non-strings', () => {
    const p = ROLE_PURPOSES.spend[0];
    for (const v of [...ODD, ...NON_STRINGS]) {
      expect(isPurposeAllowed(v, p)).toBe(false);
      expect(isPurposeAllowed('spend', v)).toBe(false);
      expect(roleForPurpose(v)).toBeUndefined();
    }
  });

  it('refuses purpose case variants and reserved-role purposes', () => {
    expect(isPurposeAllowed('spend', 'SWEEP.VERIFY-CONTROL')).toBe(false);
    expect(isPurposeAllowed('spend', ' sweep.verify-control')).toBe(false);
    for (const r of RESERVED) expect(isPurposeAllowed(r, 'sweep.verify-control')).toBe(false);
    expect(roleForPurpose('unknown.purpose')).toBeUndefined();
  });

  it('maps known purposes to their roles', () => {
    expect(roleForPurpose('scan.check-announcement')).toBe('view');
    expect(roleForPurpose('sweep.verify-control')).toBe('spend');
    expect(roleForPurpose('invoice.sign')).toBe('invoice-sign');
    expect(roleForPurpose('receipt.sign')).toBe('invoice-sign');
  });
});
