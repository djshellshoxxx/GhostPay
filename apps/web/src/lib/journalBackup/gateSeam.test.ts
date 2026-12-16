import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from '../errors';
import { checkPaymentSafeguards, installPaymentSafeguard } from './gateSeam';
import type { BlockReason, SafeguardDecision } from './policy';

let uninstall: (() => void) | undefined;
afterEach(() => { uninstall?.(); uninstall = undefined; });

const request = { kind: 'payment', lockHeld: false } as const;
const block = (reason: BlockReason): SafeguardDecision => ({ allow: false, reason, waivable: false });
const keyOf = async (): Promise<string | undefined> => {
  try { await checkPaymentSafeguards(request); } catch (error) {
    expect(error).toBeInstanceOf(UserFacingError);
    return (error as UserFacingError).translation?.key;
  }
  return undefined;
};

describe('payment safeguard seam', () => {
  it('does nothing until a check is installed, so the default behaviour of every payment path is unchanged', () => {
    expect(checkPaymentSafeguards(request)).toBeUndefined();
    expect(checkPaymentSafeguards({ kind: 'transaction', lockHeld: true })).toBeUndefined();
  });

  it('answers synchronously when nothing is installed, because callers rely on no extra tick before the wallet prompt', () => {
    // A Promise here, even a resolved one, would delay the disclosure prompt by a microtask and break that timing.
    expect(checkPaymentSafeguards(request)).not.toBeInstanceOf(Promise);
    uninstall = installPaymentSafeguard(() => Promise.resolve({ allow: true, via: 'not-gated' }));
    expect(checkPaymentSafeguards(request)).toBeInstanceOf(Promise);
  });

  it('lets a payment through only on an explicit allow, and hands the check the kind and lock state', async () => {
    const check = vi.fn(() => Promise.resolve<SafeguardDecision>({ allow: true, via: 'verified-backup' }));
    uninstall = installPaymentSafeguard(check);
    await expect(checkPaymentSafeguards({ kind: 'approval', lockHeld: true })).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledWith({ kind: 'approval', lockHeld: true });
  });

  it.each([
    ['backup-required', 'journalBackup.gate.backupRequired'],
    ['backup-stale', 'journalBackup.gate.backupStale'],
    ['backup-unverified', 'journalBackup.gate.backupUnverified'],
    ['journal-unavailable', 'journalBackup.error.unavailable'],
    ['journal-unreadable', 'journalBackup.error.unreadable'],
  ] as const)('refuses with a translatable message when the policy says %s', async (reason, key) => {
    uninstall = installPaymentSafeguard(() => Promise.resolve(block(reason)));
    expect(await keyOf()).toBe(key);
  });

  it('fails closed when the check throws, rejects or answers with something that is not an allow', async () => {
    for (const check of [
      () => Promise.reject(new Error('boom')),
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a check may reject with anything
      () => Promise.reject('not an error'),
      () => { throw new Error('sync boom'); },
      () => Promise.resolve(undefined),
      () => Promise.resolve({}),
      () => Promise.resolve({ allow: 'true' }),
      () => Promise.resolve({ allow: 1 }),
      () => Promise.resolve(null),
    ]) {
      uninstall?.();
      uninstall = installPaymentSafeguard(check);
      expect(await keyOf()).toBe('journalBackup.gate.failed');
    }
  });

  it('never allows anything but a decision whose allow is exactly true', async () => {
    await fc.assert(fc.asyncProperty(fc.anything(), async (value) => {
      uninstall?.();
      uninstall = installPaymentSafeguard(() => Promise.resolve(value));
      const allowed = typeof value === 'object' && value !== null && (value as { allow?: unknown }).allow === true;
      expect(await keyOf() === undefined).toBe(allowed);
    }), { numRuns: 300 });
  });

  it('is inert again after uninstalling, and an older uninstall cannot remove a newer check', async () => {
    const first = installPaymentSafeguard(() => Promise.resolve(block('backup-required')));
    const second = installPaymentSafeguard(() => Promise.resolve(block('backup-stale')));
    first();
    expect(await keyOf()).toBe('journalBackup.gate.backupStale');
    second();
    expect(checkPaymentSafeguards(request)).toBeUndefined();
  });
});
