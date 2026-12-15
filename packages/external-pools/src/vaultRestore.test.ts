import { beforeAll, describe, expect, it } from 'vitest';
import { MemoryVaultStorage, Vault } from './vault.js';
import {
  DEFAULT_VAULT_RESTORE_LIMITS, restoreVaultSnapshot,
  type AtomicVaultRestoreTarget, type VaultRestoreLimits, type VaultRestoreView,
} from './vaultRestore.js';

const PASS = 'synthetic isolated restore passphrase';
let bundle: string;

beforeAll(async () => {
  const source = await Vault.create(new MemoryVaultStorage(), PASS, { N: 1 << 14, r: 1, p: 1 });
  await source.setScope('mock-pool:31337', 'incomplete', 'reconciliation required');
  bundle = await source.exportBundle();
  source.lock();
});

function target(): AtomicVaultRestoreTarget & { value: string | undefined; writes: number } {
  return {
    value: undefined,
    writes: 0,
    read() { return Promise.resolve(this.value); },
    compareAndSwap(expected, next) {
      if (this.value !== expected) return Promise.resolve(false);
      this.value = next;
      this.writes++;
      return Promise.resolve(true);
    },
  };
}

describe('isolated encrypted vault restoration', () => {
  it('validates in private staging, locks it and publishes the exact ciphertext once', async () => {
    const destination = target();
    let retained: VaultRestoreView | undefined;
    const result = await restoreVaultSnapshot(destination, bundle, PASS, (view) => {
      retained = view;
      expect(destination.writes).toBe(0);
      expect(Object.isFrozen(view)).toBe(true);
      expect(Object.keys(view).sort()).toEqual(['assertDepositAllowed', 'getCache', 'getNote', 'getSignerRef', 'listNotes']);
      expect(() => view.assertDepositAllowed('mock-pool:31337')).toThrow(expect.objectContaining({ code: 'SCOPE_INCOMPLETE' }));
    });
    expect(destination.value).toBe(bundle);
    expect(destination.writes).toBe(1);
    expect(result).toEqual({ version: 1, status: 'published', canSpend: false, requiresReconciliation: true });
    expect(Object.isFrozen(result)).toBe(true);
    await expect(retained!.listNotes()).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
  });

  it('refuses oversized input before invoking the validator or touching the destination', async () => {
    const destination = target();
    let validated = false;
    await expect(restoreVaultSnapshot(destination, bundle, PASS, () => { validated = true; }, {
      maxBundleChars: bundle.length - 1,
      maxRecords: 4096,
      maxScryptN: 1 << 17,
      maxScryptR: 8,
      maxScryptP: 1,
    })).rejects.toMatchObject({ code: 'RESTORE_RESOURCE_LIMIT' });
    expect(validated).toBe(false);
    expect(destination.writes).toBe(0);
  });

  it('does not interpret a predicate-style false return as successful validation', async () => {
    const destination = target();
    await expect(restoreVaultSnapshot(destination, bundle, PASS, (() => false) as unknown as (view: VaultRestoreView) => void))
      .rejects.toMatchObject({ code: 'RESTORE_VALIDATION_FAILED' });
    expect(destination.writes).toBe(0);
  });

  it.each([
    ['maxBundleChars', 0], ['maxRecords', -1], ['maxRecords', 1.5],
    ['maxScryptN', Number.NaN], ['maxScryptN', Number.POSITIVE_INFINITY],
    ['maxScryptN', (1 << 20) + 1], ['maxScryptR', 17], ['maxScryptP', 5],
  ] as const)('rejects invalid configured bound %s=%s', async (name, value) => {
    const destination = target();
    await expect(restoreVaultSnapshot(destination, bundle, PASS, () => undefined, {
      ...DEFAULT_VAULT_RESTORE_LIMITS, [name]: value,
    })).rejects.toMatchObject({ code: 'RESTORE_INVALID_LIMITS' });
    expect(destination.writes).toBe(0);
  });

  it('rejects null limits rather than silently substituting a budget', async () => {
    await expect(restoreVaultSnapshot(target(), bundle, PASS, () => undefined, null as unknown as VaultRestoreLimits))
      .rejects.toMatchObject({ code: 'RESTORE_INVALID_LIMITS' });
  });

  it('checks record count before attempting cryptography', async () => {
    await expect(restoreVaultSnapshot(target(), bundle, PASS, () => undefined, {
      ...DEFAULT_VAULT_RESTORE_LIMITS, maxRecords: 1,
    })).rejects.toMatchObject({ code: 'RESTORE_RESOURCE_LIMIT' });
  });

  it.each([['N', (1 << 17) + 1], ['r', 9], ['p', 2]] as const)('checks the declared scrypt %s budget before validating the encrypted header', async (field, value) => {
      const outer = JSON.parse(bundle) as { v: number; entries: Record<string, string> };
      const header = JSON.parse(outer.entries['hdr']!) as Record<string, unknown>;
      header[field] = value;
      outer.entries['hdr'] = JSON.stringify(header);
      await expect(restoreVaultSnapshot(target(), JSON.stringify(outer), PASS, () => undefined))
        .rejects.toMatchObject({ code: 'RESTORE_RESOURCE_LIMIT' });
    });

  it.each([
    'not JSON', 'null', '{"v":1,"entries":[]}',
    '{"v":1,"entries":{"hdr":"null"}}', '{"v":1,"entries":{"hdr":"{"}}',
  ])('rejects malformed budget inputs without publishing (%s)', async (input) => {
    const destination = target();
    await expect(restoreVaultSnapshot(destination, input, PASS, () => undefined))
      .rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    expect(destination.writes).toBe(0);
  });

  it('retains the strict duplicate-key parser after the budget preflight', async () => {
    const duplicate = bundle.replace('{"v":1,', '{"v":1,"v":1,');
    await expect(restoreVaultSnapshot(target(), duplicate, PASS, () => undefined))
      .rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
  });

  it('accepts a stronger existing backup only when the host deliberately permits its work', async () => {
    const source = await Vault.create(new MemoryVaultStorage(), PASS, { N: 1 << 14, r: 1, p: 2 });
    const stronger = await source.exportBundle();
    source.lock();
    const destination = target();
    await expect(restoreVaultSnapshot(destination, stronger, PASS, () => undefined))
      .rejects.toMatchObject({ code: 'RESTORE_RESOURCE_LIMIT' });
    expect(destination.writes).toBe(0);
    await expect(restoreVaultSnapshot(destination, stronger, PASS, () => undefined, {
      ...DEFAULT_VAULT_RESTORE_LIMITS, maxScryptP: 2,
    })).resolves.toMatchObject({ status: 'published', canSpend: false });
    expect(destination.value).toBe(stronger);
  });
});
