import { describe, expect, it } from 'vitest';
import {
  readReconciliationRecords,
  RECONCILIATION_LEDGER_DATA_KEY,
  setReconciliationLedgerEnabled,
} from './reconciliationLedger';
import {
  IdbReconciliationVaultStore,
  MAX_VAULT_BYTES,
  subscribeReconciliationChanges,
} from './reconciliationVault';
import { UserFacingError } from './errors';

class TrackingStorage {
  readonly data = new Map<string, string>();
  removed = false;
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.removed = true;
    this.data.delete(key);
  }
}

describe('C09 web reconciliation vault & legacy storage hardening', () => {
  it('IdbReconciliationVaultStore fails closed when indexedDB is unavailable or key is empty', async () => {
    const store = new IdbReconciliationVaultStore();
    await expect(store.read('valid-key')).rejects.toBeInstanceOf(UserFacingError);
    await expect(store.read('')).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.encryptedReconciliationStorageCouldNotBeRead' },
    });
  });

  it('IdbReconciliationVaultStore enforces MAX_VAULT_BYTES on UTF-8 byte length', async () => {
    const store = new IdbReconciliationVaultStore();
    const multiByteCharLengthOk = 'é'.repeat(Math.floor(MAX_VAULT_BYTES / 2) + 1);
    expect(multiByteCharLengthOk.length).toBeLessThanOrEqual(MAX_VAULT_BYTES);
    await expect(store.compareAndSwap('k', null, multiByteCharLengthOk, () => undefined)).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit' },
    });
  });

  it('subscribeReconciliationChanges returns safe noop when window/document unavailable or refresh invalid', () => {
    const off = subscribeReconciliationChanges('not-a-fn' as unknown as () => void);
    expect(() => off()).not.toThrow();
  });

  it('legacy ledger blocks non-false enablement without deleting data and rejects prototype pollution', () => {
    const storage = new TrackingStorage();
    expect(() => setReconciliationLedgerEnabled(undefined as unknown as boolean, storage)).toThrow(UserFacingError);
    expect(storage.removed).toBe(false);

    storage.setItem(
      RECONCILIATION_LEDGER_DATA_KEY,
      '{"version":1,"records":[],"__proto__":{"polluted":true}}',
    );
    expect(() => readReconciliationRecords(storage)).toThrow(UserFacingError);

    const hugeUtf8 = `{"version":1,"records":[],"note":"${'é'.repeat(1_000_001)}"}`;
    storage.setItem(RECONCILIATION_LEDGER_DATA_KEY, hugeUtf8);
    expect(() => readReconciliationRecords(storage)).toThrow(UserFacingError);
  });
});
