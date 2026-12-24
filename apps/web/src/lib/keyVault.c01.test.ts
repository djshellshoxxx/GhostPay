import { afterEach, describe, expect, it } from 'vitest';
import {
  clearSession,
  generateSession,
  getSessionBackup,
  getSessionPublic,
  importSession,
  isSessionSuspended,
  sessionVaultRecord,
  sessionHasStoredVault,
  suspendSession,
} from './session';
import {
  authorizeKeyExport,
  MemoryKeyVaultStore,
  saveEncryptedVault,
  VaultSavedForPreviousKeysError,
  type KeyVaultStore,
} from './keyVault';

const PASS = 'violet comet maple lantern';
const SPEND = '11'.repeat(32);
const VIEW = '22'.repeat(32);
const SIGN = '33'.repeat(32);

afterEach(() => {
  clearSession();
});

describe('keyVault C01 fail-closed authorization and idle-lock save recovery', () => {
  it('authorizeKeyExport fails closed when sessionVaultRecord is absent and store.get rejects', async () => {
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    expect(sessionVaultRecord()).toBeUndefined();

    const failingStore: KeyVaultStore = {
      get: () => Promise.reject(new Error('IndexedDB read blocked')),
      putIfEmpty: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };

    await expect(authorizeKeyExport('', failingStore)).rejects.toThrow('IndexedDB read blocked');
    await expect(authorizeKeyExport(PASS, failingStore)).rejects.toThrow('IndexedDB read blocked');
    // If this profile cannot store a vault, never strand a freshly generated key or its sole signer.
    generateSession();
    await expect(authorizeKeyExport('', failingStore)).resolves.toBeTypeOf('function');
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW });
    await expect(authorizeKeyExport('', failingStore)).resolves.toBeTypeOf('function');
  });

  it('saveEncryptedVault arms sessionVaultRecord when idle lock suspends the same session keys after durable commit', async () => {
    const loaded = generateSession();
    let stored: string | undefined;
    const store: KeyVaultStore = {
      get: () => Promise.resolve(stored),
      putIfEmpty: (ciphertext, stillCurrent) => {
        stillCurrent();
        stored = ciphertext;
        // Idle lock suspends these exact retained keys right after IDB commit finishes.
        suspendSession();
        return Promise.resolve();
      },
      delete: () => Promise.resolve(),
    };

    await expect(saveEncryptedVault(PASS, { N: 1 << 14 }, store)).resolves.toBeUndefined();
    expect(stored).toBeDefined();
    expect(isSessionSuspended()).toBe(true);
    expect(getSessionPublic()).toBe(loaded);
    expect(sessionVaultRecord()).toBe(stored);
    expect(sessionHasStoredVault()).toBe(true);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, verified: false, vaultStepUp: true });
  });

  it('saveEncryptedVault still throws VaultSavedForPreviousKeysError when session is cleared or replaced after commit', async () => {
    for (const mutate of [
      () => clearSession(),
      () => generateSession(),
      () => importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN }),
    ]) {
      clearSession();
      importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
      const base = new MemoryKeyVaultStore();
      const store: KeyVaultStore = {
        get: () => base.get(),
        putIfEmpty: async (ciphertext, stillCurrent) => {
          await base.putIfEmpty(ciphertext, stillCurrent);
          mutate();
        },
        delete: (expected) => base.delete(expected),
      };
      await expect(saveEncryptedVault(PASS, { N: 1 << 14 }, store)).rejects.toBeInstanceOf(VaultSavedForPreviousKeysError);
    }
  });
});
