import { describe, expect, it } from 'vitest';
import { PortableVaultError } from '@ghostpay/ux-vault/portable';
import { withBackupErrors } from './backup-data.js';
import { CliError } from './io.js';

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
