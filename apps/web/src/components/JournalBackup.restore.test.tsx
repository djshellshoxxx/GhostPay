// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageKey } from '../i18n/catalog';
import { SOURCE_TRANSLATOR } from '../i18n/context';
import { UserFacingError } from '../lib/errors';
import { ACK_KEY } from '../lib/journalBackup/marker';
import { createJournalBackupService } from '../lib/journalBackup/service';
import { harness, type Harness } from '../test/journalBackupHarness';
import { submittedAttempt, unknownAttempt } from '../test/journalFixtures';
import { JournalBackup } from './JournalBackup';

const t = SOURCE_TRANSLATOR.t;
const PASS = 'a long enough passphrase';
let logs: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:ghostpay-test');
  URL.revokeObjectURL = vi.fn();
  logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const records = () => [unknownAttempt(1), submittedAttempt(2, { nonce: 4 })];

/** The text of a real checked backup of `records()`, made by a different browser profile. */
async function backupText(): Promise<string> {
  const source = harness({ live: records() });
  await source.service.start();
  const out = await source.service.exportBackup(PASS);
  if (!out.ok) throw new Error('fixture export failed');
  return out.text;
}
const fileOf = (text: string, name = 'ghostpay-payment-journal.txt'): File => new File([text], name, { type: 'text/plain' });

const restoreForm = () => screen.getByRole('form', { name: t('journalBackup.restore.heading') });
async function mountRestore(h: Harness, gateEnforced = false): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  render(<JournalBackup service={h.service} gateEnforced={gateEnforced} />);
  await waitFor(() => { expect(h.service.snapshot().health).not.toBe('unknown'); });
  return user;
}
async function check(user: ReturnType<typeof userEvent.setup>, file: File, passphrase = PASS): Promise<void> {
  await user.upload(within(restoreForm()).getByLabelText(t('journalBackup.restore.file')), file);
  await user.type(within(restoreForm()).getByLabelText(t('journalBackup.restore.passphrase')), passphrase);
  await user.click(within(restoreForm()).getByRole('button', { name: t('journalBackup.restore.check') }));
}
const passphraseValue = (): string => within(restoreForm()).getByLabelText<HTMLInputElement>(t('journalBackup.restore.passphrase')).value;
const preview = (count: number, added: number, updated: number, unchanged: number): string =>
  t('journalBackup.restore.preview', { count: String(count), added: String(added), updated: String(updated), unchanged: String(unchanged) });

describe('restore', () => {
  it('after a storage wipe: checks the file, previews counts without writing, then restores and records a checked backup', async () => {
    const text = await backupText();
    const h = harness(); // a fresh profile: nothing in the journal, no marker
    const user = await mountRestore(h);
    await check(user, fileOf(text));
    expect(await screen.findByText(preview(2, 2, 0, 0))).toBeTruthy();
    expect(h.calls.merge).toBe(0);
    expect(h.live).toHaveLength(0);
    await user.click(within(restoreForm()).getByRole('button', { name: t('journalBackup.restore.button') }));
    expect(await screen.findByText(t('journalBackup.restore.done'))).toBeTruthy();
    expect(h.live.map((record) => record.id).sort()).toEqual(records().map((record) => record.id).sort());
    expect(screen.getByTestId('journal-backup-status').textContent).toContain(t('journalBackup.status.verifiedFile', { count: '2' }));
    expect(screen.queryByText(t('journalBackup.warn.keep'))).toBeNull();
    expect(passphraseValue()).toBe('');
  });

  it('adds only what is missing and never replaces newer records with older ones', async () => {
    const text = await backupText();
    const h = harness({ live: [submittedAttempt(1), unknownAttempt(3)] }); // record 1 already has its hash here
    const user = await mountRestore(h);
    await check(user, fileOf(text));
    expect(await screen.findByText(preview(2, 1, 0, 1))).toBeTruthy();
    await user.click(within(restoreForm()).getByRole('button', { name: t('journalBackup.restore.button') }));
    expect(await screen.findByText(t('journalBackup.restore.doneNotCurrent'))).toBeTruthy();
    expect(h.live.find((record) => record.id === unknownAttempt(1).id)?.status).toBe('submitted');
    expect(h.live).toHaveLength(3);
    expect(screen.getByTestId('journal-backup-status').textContent).toBe(t('journalBackup.status.none'));
  });

  it('offers to record a file that already equals the journal as the current backup instead of restoring', async () => {
    const text = await backupText();
    const h = harness({ live: records() });
    const user = await mountRestore(h);
    await check(user, fileOf(text));
    expect(await screen.findByText(t('journalBackup.restore.matches'))).toBeTruthy();
    expect(within(restoreForm()).queryByRole('button', { name: t('journalBackup.restore.button') })).toBeNull();
    await user.click(within(restoreForm()).getByRole('button', { name: t('journalBackup.restore.confirm') }));
    expect(await screen.findByText(t('journalBackup.restore.confirmed'))).toBeTruthy();
    expect(screen.getByTestId('journal-backup-status').textContent).toContain(t('journalBackup.status.verifiedFile', { count: '2' }));
    // Only a saved file the person chose is "confirmed"; it is not the in-memory check of the page's own export (F-W2-06).
    expect(screen.getByTestId('journal-backup-status').textContent).toMatch(/^Backup file confirmed\./);
    expect(screen.getByTestId('journal-backup-status').textContent).not.toMatch(/in memory/i);
    expect(h.calls.merge).toBe(0);
  });

  it('refuses a restore that conflicts with a record in this browser and changes nothing', async () => {
    const text = await backupText();
    const h = harness({ live: [submittedAttempt(2, { nonce: 5 })] });
    const user = await mountRestore(h);
    await check(user, fileOf(text));
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toContain(t('journalBackup.failure.mergeConflict'));
    expect(within(restoreForm()).queryByRole('button', { name: t('journalBackup.restore.button') })).toBeNull();
    expect(h.calls.merge).toBe(0);
    expect(h.live).toHaveLength(1);
  });

  it('says the passphrase is wrong or the file changed, without telling which, and clears the field', async () => {
    const text = await backupText();
    const h = harness();
    const user = await mountRestore(h);
    await check(user, fileOf(text), 'another long passphrase');
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toContain(t('journalBackup.failure.wrongPassphraseOrModified'));
    expect(within(restoreForm()).queryByRole('button', { name: t('journalBackup.restore.button') })).toBeNull();
    expect(passphraseValue()).toBe('');
    expect(h.calls.merge).toBe(0);
  });

  const rejected: ReadonlyArray<readonly [string, () => string | Promise<string>, MessageKey]> = [
    ['not a backup at all', () => 'hello', 'journalBackup.failure.notAJournal'],
    ['another format version', () => 'GhostPay.wallet-attempts.v2.scrypt.aes.00', 'journalBackup.failure.unsupportedVersion'],
    ['cut short', async () => (await backupText()).slice(0, -3), 'journalBackup.failure.incompleteOrDamaged'],
    ['a different file type', () => '{"json":true}', 'journalBackup.failure.notAJournal'],
  ];
  it.each(rejected)('rejects %s before any decryption is attempted', async (_name, make, key) => {
    const h = harness();
    const user = await mountRestore(h);
    await check(user, fileOf(await make()));
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toContain(t(key));
    expect(h.calls.open).toBe(0);
    expect(h.calls.merge).toBe(0);
  });

  it('rejects an oversized file by its size, without reading it', async () => {
    const h = harness();
    const user = await mountRestore(h);
    const big = fileOf('a'.repeat(450_000));
    const read = vi.spyOn(big, 'text');
    await check(user, big);
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toContain(t('journalBackup.failure.tooLarge'));
    expect(read).not.toHaveBeenCalled();
    expect(h.calls.open).toBe(0);
  });

  it('discards the preview when the passphrase is edited, so a restore never runs on stale input', async () => {
    const text = await backupText();
    const h = harness();
    const user = await mountRestore(h);
    await check(user, fileOf(text));
    await screen.findByText(preview(2, 2, 0, 0));
    await user.type(within(restoreForm()).getByLabelText(t('journalBackup.restore.passphrase')), 'x');
    expect(screen.queryByText(preview(2, 2, 0, 0))).toBeNull();
    expect(within(restoreForm()).queryByRole('button', { name: t('journalBackup.restore.button') })).toBeNull();
  });

  it('reports a journal that rejects the restore, without claiming anything was restored', async () => {
    const text = await backupText();
    const h = harness();
    const service = createJournalBackupService({ ...h.ports, merge: () => Promise.reject(new UserFacingError('journal said no')) });
    render(<JournalBackup service={service} gateEnforced={false} />);
    await waitFor(() => { expect(service.snapshot().health).toBe('readable'); });
    const user = userEvent.setup();
    await check(user, fileOf(text));
    await screen.findByText(preview(2, 2, 0, 0));
    await user.click(within(restoreForm()).getByRole('button', { name: t('journalBackup.restore.button') }));
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toContain(t('journalBackup.failure.journalRejected'));
    expect(screen.queryByText(t('journalBackup.restore.done'))).toBeNull();
    expect(h.live).toHaveLength(0);
  });

  it('never prints or renders the passphrase, and never prints a record', async () => {
    const text = await backupText();
    const h = harness();
    const user = await mountRestore(h);
    await check(user, fileOf(text));
    await user.click(await within(restoreForm()).findByRole('button', { name: t('journalBackup.restore.button') }));
    await screen.findByText(t('journalBackup.restore.done'));
    expect(document.body.textContent).not.toContain(PASS);
    expect(document.body.textContent).not.toContain(unknownAttempt(1).id);
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
  });
});

describe('acknowledgement when payments are gated', () => {
  const section = () => screen.getByRole('group', { name: t('journalBackup.ack.heading') });

  it('is absent unless the build enforces the gate', async () => {
    const h = harness({ live: records() });
    await mountRestore(h, false);
    expect(screen.queryByRole('group', { name: t('journalBackup.ack.heading') })).toBeNull();
  });

  it('needs an explicit tick, then records one expiring choice for this browser session', async () => {
    const h = harness({ live: records() });
    const user = await mountRestore(h, true);
    const button = within(section()).getByRole('button', { name: t('journalBackup.ack.button') });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(h.session.data.has(ACK_KEY)).toBe(false);
    await user.click(within(section()).getByRole('checkbox', { name: t('journalBackup.ack.checkbox') }));
    await user.click(button);
    expect(await screen.findByText(t('journalBackup.ack.recorded'))).toBeTruthy();
    expect(h.session.data.has(ACK_KEY)).toBe(true);
    expect(screen.getByText(t('journalBackup.warn.keep'))).toBeTruthy();
  });

  it('says so when this browser would not keep the choice', async () => {
    const h = harness({ live: records() });
    Object.assign(h.session, { setItem: () => { throw new Error('denied'); } });
    const user = await mountRestore(h, true);
    await user.click(within(section()).getByRole('checkbox', { name: t('journalBackup.ack.checkbox') }));
    await user.click(within(section()).getByRole('button', { name: t('journalBackup.ack.button') }));
    expect(await screen.findByText(t('journalBackup.ack.unavailable'))).toBeTruthy();
  });

  it('is not offered while a checked backup of the current records exists', async () => {
    const h = harness({ live: records() });
    const user = await mountRestore(h, true);
    await user.type(within(screen.getByRole('form', { name: t('journalBackup.export.heading') })).getByLabelText(t('journalBackup.export.passphrase')), PASS);
    await user.click(within(screen.getByRole('form', { name: t('journalBackup.export.heading') })).getByRole('button', { name: t('journalBackup.export.button') }));
    await screen.findByRole('link', { name: t('journalBackup.export.download') });
    expect(screen.queryByRole('group', { name: t('journalBackup.ack.heading') })).toBeNull();
  });
});

describe('accessibility', () => {
  it('passes axe-core with a restore preview and the acknowledgement showing', async () => {
    const text = await backupText();
    const h = harness({ live: [unknownAttempt(7)] });
    const user = await mountRestore(h, true);
    await check(user, fileOf(text));
    await screen.findByText(preview(2, 2, 0, 0));
    expect((await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } })).violations).toEqual([]);
  });
});
