// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryIndexedDb } from '../../test/memoryIndexedDb';
import { attemptTxDigest, beginAttempt, DUPLICATE_ATTEMPT_MESSAGE, finishAttempt, readAttempts, withAttemptJournal, assertAttemptAdmission, type AttemptInput, type WalletAttempt } from '../duplicateAttemptJournal';
import type { UserFacingError } from '../errors';
import { statusOf } from './machine';
import { MARKER_KEY } from './marker';
import { createBrowserPorts } from './browserPorts';
import { createJournalBackupService } from './service';

// Real journal, real IndexedDB adapter (in memory), real scrypt + AES-GCM. Chromium/jsdom only: not Tor Browser evidence.
const PASS = 'correct horse battery staple 9';
const payer = `0x${'1'.repeat(40)}`;
const input = (n: number): AttemptInput => ({
  key: `0x${n.toString(16).padStart(64, '0')}`, chainId: 11155111, account: payer, kind: 'payment',
  txDigest: attemptTxDigest(11155111, payer, `0x${'2'.repeat(40)}`, '0x', BigInt(n)),
});
const record = (n: number): Promise<WalletAttempt> => withAttemptJournal((store) => beginAttempt(input(n), store));
const submit = (attempt: WalletAttempt, n: number): Promise<void> => withAttemptJournal((store) => { finishAttempt(attempt, `0x${(n + 500).toString(16).padStart(64, '0')}`, store); });
const newPage = (): ReturnType<typeof createJournalBackupService> => createJournalBackupService(createBrowserPorts());
/** Tor Browser restart or New Identity: every storage area is gone. */
function wipeStorage(): void {
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
}

beforeAll(() => { vi.setConfig({ testTimeout: 90_000 }); });
beforeEach(() => { wipeStorage(); });

describe('journal backup against the real journal', () => {
  it('exports, verifies by decrypting the produced bytes, and is stale after the next attempt', async () => {
    const first = await record(1);
    await submit(first, 1);
    await record(2);
    const service = newPage();
    await service.start();
    expect(statusOf(service.snapshot().backup)).toBe('none');
    const result = await service.exportBackup(PASS);
    expect(result).toMatchObject({ ok: true, matchesJournal: true, counts: { count: 2, submitted: 1 } });
    expect(statusOf(service.snapshot().backup)).toBe('verified');
    expect(window.localStorage.getItem(MARKER_KEY)).not.toBeNull();
    await record(3);
    await service.refresh();
    expect(statusOf(service.snapshot().backup)).toBe('stale');
    expect(await service.evaluate('payment')).toMatchObject({ allow: false, reason: 'backup-stale' });
  });

  it('survives a simulated storage wipe: restoring brings back duplicate-submission refusal and a verified backup', async () => {
    const attempt = await record(1);
    await submit(attempt, 1);
    await record(2);
    const exported = await newPage().exportBackup(PASS);
    if (!exported.ok) throw new Error('export failed');

    wipeStorage();
    // Duplicate protection is gone: the same payment would be admitted again.
    expect(readAttempts()).toEqual([]);
    expect(() => { assertAttemptAdmission(input(1)); }).not.toThrow();
    const fresh = newPage();
    await fresh.start();
    expect(statusOf(fresh.snapshot().backup)).toBe('none');
    expect(await fresh.evaluate('payment')).toMatchObject({ allow: false, reason: 'backup-required', waivable: true });

    const preview = await fresh.previewRestore(exported.text, PASS);
    if (!preview.ok) throw new Error('preview failed');
    expect(preview.plan.merge).toMatchObject({ incoming: 2, added: 2, conflicts: 0, withinLimits: true });
    expect(readAttempts()).toEqual([]);
    expect(await fresh.restore(preview.plan, PASS)).toMatchObject({ ok: true, journalCoversBackup: true, backupIsCurrent: true });

    // Duplicate protection is back, for both the submitted and the unknown record.
    for (const n of [1, 2]) {
      expect(() => { assertAttemptAdmission(input(n)); }).toThrow(expect.objectContaining({ translation: { key: DUPLICATE_ATTEMPT_MESSAGE } }) as UserFacingError);
      await expect(withAttemptJournal((store) => beginAttempt(input(n), store))).rejects.toMatchObject({ translation: { key: DUPLICATE_ATTEMPT_MESSAGE } });
    }
    expect(readAttempts().find((a) => a.status === 'submitted')?.hash).toBe(`0x${(501).toString(16).padStart(64, '0')}`);
    expect(statusOf(fresh.snapshot().backup)).toBe('verified');
    expect(await fresh.evaluate('payment')).toEqual({ allow: true, via: 'verified-backup' });
    // An unrelated payment is still admitted.
    await expect(record(3)).resolves.toMatchObject({ status: 'unknown' });
  });

  it('restoring twice is idempotent and an older backup never downgrades newer state', async () => {
    const attempt = await record(1);
    const older = await newPage().exportBackup(PASS);
    if (!older.ok) throw new Error('export failed');
    await submit(attempt, 1);
    const service = newPage();
    const preview = await service.previewRestore(older.text, PASS);
    if (!preview.ok) throw new Error('preview failed');
    expect(preview.plan.merge).toMatchObject({ keptExisting: 1, added: 0, conflicts: 0 });
    expect(await service.restore(preview.plan, PASS)).toMatchObject({ ok: true, journalCoversBackup: true, backupIsCurrent: false });
    expect(readAttempts()).toHaveLength(1);
    expect(readAttempts()[0]).toMatchObject({ status: 'submitted' });
    expect(statusOf(service.snapshot().backup)).toBe('none');
    expect(await service.restore(preview.plan, PASS)).toMatchObject({ ok: true });
    expect(readAttempts()).toHaveLength(1);
  });

  it('rejects a damaged file, a wrong passphrase and a version mismatch before any write', async () => {
    await record(1);
    const exported = await newPage().exportBackup(PASS);
    if (!exported.ok) throw new Error('export failed');
    wipeStorage();
    const service = newPage();
    const body = exported.text.lastIndexOf('.') + 1;
    const flipped = `${exported.text.slice(0, body + 40)}${exported.text[body + 40] === '0' ? '1' : '0'}${exported.text.slice(body + 41)}`;
    expect(await service.previewRestore(flipped, PASS)).toEqual({ ok: false, code: 'wrong-passphrase-or-modified' });
    expect(await service.previewRestore(exported.text.slice(0, -2), PASS)).toEqual({ ok: false, code: 'wrong-passphrase-or-modified' });
    expect(await service.previewRestore(exported.text.slice(0, -1), PASS)).toEqual({ ok: false, code: 'incomplete-or-damaged' });
    expect(await service.previewRestore(exported.text, `${PASS}!`)).toEqual({ ok: false, code: 'wrong-passphrase-or-modified' });
    expect(await service.previewRestore(exported.text.replace('.v1.', '.v2.'), PASS)).toEqual({ ok: false, code: 'unsupported-version' });
    expect(readAttempts()).toEqual([]);
  });

  it('fails closed when the journal store is unavailable: no export, no restore, no payment', async () => {
    await record(1);
    const exported = await newPage().exportBackup(PASS);
    if (!exported.ok) throw new Error('export failed');
    vi.stubGlobal('indexedDB', undefined);
    const service = newPage();
    expect(await service.exportBackup(PASS)).toEqual({ ok: false, code: 'journal-unavailable' });
    expect(await service.previewRestore(exported.text, PASS)).toEqual({ ok: false, code: 'journal-unavailable' });
    expect(await service.evaluate('payment')).toEqual({ allow: false, reason: 'journal-unavailable', waivable: false });
    await service.acknowledge();
    expect(await service.evaluate('payment')).toEqual({ allow: false, reason: 'journal-unavailable', waivable: false });
  });

  it('re-checks synchronously under the real journal lock: a new attempt written after a backup makes the locked answer stale', async () => {
    await record(1);
    const service = newPage();
    expect((await service.exportBackup(PASS)).ok).toBe(true);
    // The service has not been told: only a read of the journal under the lock can know the backup is now behind it.
    let inside: unknown;
    await withAttemptJournal((store) => {
      inside = service.evaluateLocked('payment', store);
      beginAttempt(input(2), store);
    });
    expect(inside).toEqual({ allow: true, via: 'verified-backup' });
    let after: unknown;
    await withAttemptJournal((store) => { after = service.evaluateLocked('payment', store); });
    expect(after).toEqual({ allow: false, reason: 'backup-stale', waivable: true });
  });

  it('fails closed when the journal copy is corrupt', async () => {
    await record(1);
    window.localStorage.setItem('ghostpay.wallet-attempts.v1', '{"corrupt"');
    const service = newPage();
    expect(await service.exportBackup(PASS)).toEqual({ ok: false, code: 'journal-unreadable' });
    expect(await service.evaluate('payment')).toEqual({ allow: false, reason: 'journal-unreadable', waivable: false });
  });
});
