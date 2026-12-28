import { describe, expect, it } from 'vitest';
import { VaultError } from '@ghostpay/ux-vault';
import { PortableVaultError } from '@ghostpay/ux-vault/portable';
import { inspectBackup, withBackupErrors } from './backup-data.js';
import { CliError, MAX_BINARY_BYTES } from './io.js';

describe('withBackupErrors PortableVaultError byte-limit mappings (BL-03 residual)', () => {
  it.each([
    [
      'error.reconciliationLedger.theLocalReconciliationLedgerReachedItsStorageLimit',
      'RECONCILIATION_STORAGE_LIMIT',
      'storage',
    ],
    [
      'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit',
      'RECONCILIATION_SIZE_LIMIT',
      'safety',
    ],
  ] as const)('maps %s to %s instead of BACKUP_INVALID', async (vaultCode, expectedCliCode, keyword) => {
    const err = await withBackupErrors(() =>
      Promise.reject(new PortableVaultError({ key: vaultCode })),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    const cliErr = err as CliError;
    expect(cliErr.kind).toBe('fail');
    expect(cliErr.code).toBe(expectedCliCode);
    expect(cliErr.code).not.toBe('BACKUP_INVALID');
    expect(cliErr.message.toLowerCase()).toContain(keyword);
  });

  it('preserves existing archive and record limit mappings', async () => {
    await expect(
      withBackupErrors(() =>
        Promise.reject(
          new PortableVaultError({
            key: 'error.reconciliationVault.thisBackupWouldExceedTheInvoiceRegistrationOrReceiptArchive',
          }),
        ),
      ),
    ).rejects.toMatchObject({ name: 'CliError', kind: 'fail', code: 'RECONCILIATION_ARCHIVE_LIMIT' });

    await expect(
      withBackupErrors(() =>
        Promise.reject(
          new PortableVaultError({
            key: 'error.reconciliationVault.thisBackupWouldExceedTheReconciliationRecordLimit',
          }),
        ),
      ),
    ).rejects.toMatchObject({ name: 'CliError', kind: 'fail', code: 'RECONCILIATION_RECORD_LIMIT' });
  });

  it('still maps unknown PortableVaultError codes to BACKUP_INVALID', async () => {
    const err = await withBackupErrors(() =>
      Promise.reject(new PortableVaultError({ key: 'error.keystore.invalidFile' })),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    const cliErr = err as CliError;
    expect(cliErr.kind).toBe('fail');
    expect(cliErr.code).toBe('BACKUP_INVALID');
  });
});

describe('withBackupErrors VaultError mappings', () => {
  it('maps WEAK_PASSWORD to usage BAD_PASSPHRASE instead of BACKUP_INVALID', async () => {
    const err = await withBackupErrors(() =>
      Promise.reject(new VaultError('WEAK_PASSWORD', 'password must be at least 10 characters')),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    const cliErr = err as CliError;
    expect(cliErr.kind).toBe('usage');
    expect(cliErr.exitCode).toBe(2);
    expect(cliErr.code).toBe('BAD_PASSPHRASE');
    expect(cliErr.message).toBe('the passphrase does not satisfy the existing backup strength policy.');
  });
});

describe('inspectBackup direct-caller MAX_BINARY_BYTES cap', () => {
  it('rejects oversized GPVT, GPA1, and future GPA blobs with BACKUP_TOO_LARGE', () => {
    const oversized = new Uint8Array(MAX_BINARY_BYTES + 1);
    const encoder = new TextEncoder();
    for (const magic of ['GPVT', 'GPA1', 'GPA2']) {
      oversized.set(encoder.encode(magic), 0);
      let caught: unknown;
      try {
        inspectBackup(oversized);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CliError);
      const cliErr = caught as CliError;
      expect(cliErr.kind).toBe('fail');
      expect(cliErr.code).toBe('BACKUP_TOO_LARGE');
      expect(cliErr.message).toContain('exceeds the format limit');
    }
  });
});
