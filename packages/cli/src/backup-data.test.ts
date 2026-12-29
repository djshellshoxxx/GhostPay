import { describe, expect, it } from 'vitest';
import { VaultError, backupToText, createBackup, defaultCryptoDeps, MAX_BACKUP_TEXT_CHARS } from '@ghostpay/ux-vault';
import { PortableVaultError } from '@ghostpay/ux-vault/portable';
import { inspectBackup, keystoreApi, withBackupErrors } from './backup-data.js';
import { G, G2, KEY_HEX, SIGNER, makeIo } from './fixtures.testutil.js';
import { CliError, MAX_BINARY_BYTES } from './io.js';
import { run } from './run.js';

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

const PASS = 'birch-velvet-otter-copper-archer-quartz';
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const refusal = (task: () => unknown): CliError => {
  try { task(); } catch (error) { expect(error).toBeInstanceOf(CliError); return error as CliError; }
  throw new Error('expected a CliError');
};

describe('inspectBackup classifies a damaged seller keystore as invalid, never as a scope or version problem', () => {
  const damaged = async (change: (file: Record<string, unknown>) => void): Promise<string> => {
    const text = await keystoreApi.encryptKeystore(
      { spendingKey: Uint8Array.from(Buffer.from(`${'00'.repeat(31)}01`, 'hex')), viewingKey: Uint8Array.from(Buffer.from(`${'00'.repeat(31)}02`, 'hex')), signingKey: Uint8Array.from(Buffer.from(KEY_HEX, 'hex')) },
      { metaAddress: `st:eth:0x${G}${G2}`, signer: SIGNER }, PASS, { N: 16384 });
    const file = JSON.parse(text) as Record<string, unknown>;
    change(file);
    return JSON.stringify(file);
  };
  it.each([
    ['a cipher typo', (f: Record<string, unknown>) => { f['cipher'] = 'AES-256-GCN'; }],
    ['a short iv', (f: Record<string, unknown>) => { f['iv'] = 'cd'.repeat(11); }],
    ['a non power-of-two scrypt cost', (f: Record<string, unknown>) => { (f['kdfParams'] as Record<string, unknown>)['N'] = 16385; }],
    ['a missing ciphertext', (f: Record<string, unknown>) => { delete f['ciphertext']; }],
  ] as const)('maps %s to BACKUP_INVALID', async (_name, change) => {
    const text = await damaged(change);
    const io = makeIo({ backup: text });
    expect(await run(['backup', 'inspect', '--in', 'backup', '--json'], io)).toBe(1);
    expect(JSON.parse(io.err.join(''))).toMatchObject({ error: { code: 'BACKUP_INVALID' } });
    expect(refusal(() => inspectBackup(bytesOf(text)))).toMatchObject({ kind: 'fail', code: 'BACKUP_INVALID' });
  });

  it('maps an oversized keystore envelope to BACKUP_TOO_LARGE', () => {
    const text = JSON.stringify({ v: 1, kdf: 'scrypt', pad: 'x'.repeat(keystoreApi.MAX_KEYSTORE_BYTES + 1) });
    expect(refusal(() => inspectBackup(bytesOf(text)))).toMatchObject({ kind: 'fail', code: 'BACKUP_TOO_LARGE' });
  });
});

describe('inspectBackup bounds GPVB1 address-book text by its own format limit, not the reconciliation cap', () => {
  /** A real GPVT header followed by opaque ciphertext padding; inspection only validates the header. */
  const paddedBlob = async (bytes: number): Promise<Uint8Array> => {
    const real = await createBackup(defaultCryptoDeps(), { contacts: [] }, 'ab'.repeat(16), PASS, 10);
    const blob = new Uint8Array(bytes); blob.set(real); return blob;
  };
  it.each([[6_100_000], [6_975_000]])('accepts a %i-byte blob whose GPVB1 text is above 8,000,000 characters', async (size) => {
    const text = backupToText(await paddedBlob(size));
    expect(text.length).toBeGreaterThan(8_000_000);
    expect(inspectBackup(bytesOf(text)).format).toBe('address-book');
    const io = Object.assign(makeIo(), { readBinaryFile: () => Promise.resolve(bytesOf(text)) });
    expect(await run(['backup', 'inspect', '--in', 'book', '--json'], io)).toBe(0);
    expect(JSON.parse(io.out.join(''))).toMatchObject({ ok: true, format: 'address-book', authenticated: false });
  });

  it('refuses GPVB1 text beyond the format limit as BACKUP_TOO_LARGE, not as a validation failure', () => {
    expect(refusal(() => inspectBackup(bytesOf(`GPVB1.${'A'.repeat(MAX_BACKUP_TEXT_CHARS)}`)))).toMatchObject({ kind: 'fail', code: 'BACKUP_TOO_LARGE' });
  });

  it('still refuses other oversized text with the reconciliation cap', () => {
    expect(refusal(() => inspectBackup(bytesOf('x'.repeat(8_000_001))))).toMatchObject({ kind: 'fail', code: 'BACKUP_TOO_LARGE' });
    expect(refusal(() => inspectBackup(bytesOf(`GPVB2.${'A'.repeat(8_000_001)}`)))).toMatchObject({ kind: 'fail', code: 'BACKUP_TOO_LARGE' });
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
