// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_TRANSLATOR } from '../i18n/context';
import { ATTEMPT_JOURNAL_KEY } from '../lib/duplicateAttemptJournal';
import { createJournalBackupService } from '../lib/journalBackup/service';
import { harness, type Harness } from '../test/journalBackupHarness';
import { submittedAttempt, unknownAttempt } from '../test/journalFixtures';
import { JournalBackup } from './JournalBackup';

const t = SOURCE_TRANSLATOR.t;
const PASS = 'a long enough passphrase';
const FILE_NAME = 'ghostpay-payment-journal.txt';

let blobs: Blob[] = [];
let urls: string[] = [];
let revoked: string[] = [];
let logs: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  blobs = [];
  urls = [];
  revoked = [];
  URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => { blobs.push(blob as Blob); const url = `blob:ghostpay-test-${urls.length + 1}`; urls.push(url); return url; });
  URL.revokeObjectURL = vi.fn((url: string) => { revoked.push(url); });
  logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const records = () => [unknownAttempt(1), submittedAttempt(2, { nonce: 4 })];
const readBlob = (blob: Blob): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => { resolve(reader.result as string); };
  reader.onerror = () => { reject(new Error('read failed')); };
  reader.readAsText(blob);
});

async function mount(h: Harness, gateEnforced = false): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  render(<JournalBackup service={h.service} gateEnforced={gateEnforced} />);
  await waitFor(() => { expect(h.service.snapshot().health).not.toBe('unknown'); });
  return user;
}

const exportForm = () => screen.getByRole('form', { name: t('journalBackup.export.heading') });
async function createBackup(user: ReturnType<typeof userEvent.setup>, passphrase = PASS): Promise<void> {
  await user.type(within(exportForm()).getByLabelText(t('journalBackup.export.passphrase')), passphrase);
  await user.click(within(exportForm()).getByRole('button', { name: t('journalBackup.export.button') }));
}

describe('visibility and status', () => {
  it('stays collapsed and quiet while the journal is empty, but keeps restore reachable', async () => {
    const h = harness();
    await mount(h);
    expect(screen.queryByText(t('journalBackup.warn.keep'))).toBeNull();
    const summary = screen.getByText(t('journalBackup.summary'));
    expect(summary.closest('details')?.hasAttribute('open')).toBe(false);
    expect(screen.getByRole('form', { name: t('journalBackup.restore.heading') })).toBeTruthy();
  });

  it('warns, opens and cannot be dismissed while records exist without a checked backup', async () => {
    const h = harness({ live: records() });
    await mount(h);
    expect(screen.getByText(t('journalBackup.warn.keep'))).toBeTruthy();
    expect(screen.getByText(t('journalBackup.records', { count: '2' }))).toBeTruthy();
    expect(screen.getByTestId('journal-backup-status').textContent).toBe(t('journalBackup.status.none'));
    expect(screen.getByText(t('journalBackup.summary')).closest('details')?.hasAttribute('open')).toBe(true);
    expect(screen.queryByRole('button', { name: /dismiss|close|hide/i })).toBeNull();
  });

  it.each([
    ['unavailable', 'journalBackup.error.unavailable'],
    ['unreadable', 'journalBackup.error.unreadable'],
  ] as const)('shows an error and offers no backup forms when the journal is %s', async (health, key) => {
    const h = harness({ live: records() });
    h.health = health;
    await mount(h);
    expect(screen.getByRole('alert').textContent).toContain(t(key));
    expect(screen.queryByRole('form', { name: t('journalBackup.export.heading') })).toBeNull();
    expect(screen.queryByRole('form', { name: t('journalBackup.restore.heading') })).toBeNull();
  });

  it('turns stale and warns again as soon as the journal changes after a checked backup', async () => {
    const h = harness({ live: records() });
    const user = await mount(h);
    await createBackup(user);
    await waitFor(() => { expect(screen.getByTestId('journal-backup-status').textContent).toContain(t('journalBackup.status.verified', { count: '2', submitted: '1' })); });
    expect(screen.queryByText(t('journalBackup.warn.keep'))).toBeNull();
    h.live = [...h.live, unknownAttempt(3)];
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: ATTEMPT_JOURNAL_KEY })); });
    await waitFor(() => { expect(screen.getByTestId('journal-backup-status').textContent).toBe(t('journalBackup.status.stale')); });
    expect(screen.getByText(t('journalBackup.warn.keep'))).toBeTruthy();
    expect(screen.queryByRole('link', { name: t('journalBackup.export.download') })).toBeNull();
  });
});

describe('export', () => {
  it('offers the download only after the file was built and read back, and never claims more than it checked', async () => {
    const h = harness({ live: records() });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const service = createJournalBackupService({ ...h.ports, open: async (text, pass) => { await gate; return h.ports.open(text, pass); } });
    render(<JournalBackup service={service} gateEnforced={false} />);
    await waitFor(() => { expect(service.snapshot().health).toBe('readable'); });
    const user = userEvent.setup();
    await createBackup(user);
    await waitFor(() => { expect(screen.getByTestId('journal-backup-status').textContent).toBe(t('journalBackup.status.checking')); });
    expect(screen.queryByRole('link', { name: t('journalBackup.export.download') })).toBeNull();
    expect(screen.queryByText(t('journalBackup.warn.keep'))).not.toBeNull();
    release?.();
    expect(await screen.findByRole('link', { name: t('journalBackup.export.download') })).toBeTruthy();
  });

  it('builds the exact checked text into one file with a descriptive name, and clears the passphrase', async () => {
    const h = harness({ live: records() });
    const user = await mount(h);
    await createBackup(user);
    const link = await screen.findByRole('link', { name: t('journalBackup.export.download') });
    expect(link.getAttribute('href')).toBe(urls[0]);
    expect(link.getAttribute('download')).toBe(FILE_NAME);
    expect(blobs).toHaveLength(1);
    expect(await readBlob(blobs[0] as Blob)).toMatch(/^GhostPay\.wallet-attempts\.v1\./);
    expect(within(exportForm()).getByLabelText<HTMLInputElement>(t('journalBackup.export.passphrase')).value).toBe('');
    expect(screen.getByTestId('journal-backup-status').textContent).toContain(t('journalBackup.status.verified', { count: '2', submitted: '1' }));
    expect(screen.getByText(t('journalBackup.export.downloadNote'))).toBeTruthy();
  });

  // F-W2-06: the default check re-reads the bytes this page produced. It cannot see whether the browser saved the file,
  // so the status says "checked in memory" and asks for the file to be confirmed, never an unqualified "verified".
  it('words the default check as "checked in memory" and asks the person to confirm the file is saved', async () => {
    const h = harness({ live: records() });
    const user = await mount(h);
    await createBackup(user);
    await screen.findByRole('link', { name: t('journalBackup.export.download') });
    const text = screen.getByTestId('journal-backup-status').textContent;
    expect(text).toContain(t('journalBackup.status.verified', { count: '2', submitted: '1' }));
    expect(text).toMatch(/^Backup checked in memory; confirm the file is saved\./);
    expect(text).toMatch(/cannot see whether your browser saved the download/i);
    expect(text).toMatch(/choose it under Restore from a backup file/i);
    expect(text).not.toMatch(/\b(verified|secure|safe|protected|guaranteed)\b/i);
  });

  it('keeps the download link alive for minutes and never revokes it on a timer', async () => {
    const h = harness({ live: records() });
    // Installed before the export, so a timer scheduled while exporting is the one that fires below.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = await mount(h);
    await createBackup(user);
    await screen.findByRole('link', { name: t('journalBackup.export.download') });
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
    expect(revoked).toEqual([]);
    expect(screen.getByRole('link', { name: t('journalBackup.export.download') }).getAttribute('href')).toBe(urls[0]);
  });

  it('does not change any state when the download link is clicked, even if the browser cancels the save', async () => {
    const h = harness({ live: records() });
    const user = await mount(h);
    await createBackup(user);
    const link = await screen.findByRole('link', { name: t('journalBackup.export.download') });
    const before = h.service.snapshot();
    const stop = (event: Event): void => { event.preventDefault(); };
    document.addEventListener('click', stop);
    await user.click(link);
    document.removeEventListener('click', stop);
    expect(h.service.snapshot()).toBe(before);
    expect(revoked).toEqual([]);
    expect(screen.getByTestId('journal-backup-status').textContent).toContain(t('journalBackup.status.verified', { count: '2', submitted: '1' }));
  });

  it('revokes only the replaced link on a new export, and the current one on unmount', async () => {
    const h = harness({ live: records() });
    const user = await mount(h);
    await createBackup(user);
    await screen.findByRole('link', { name: t('journalBackup.export.download') });
    await createBackup(user);
    await waitFor(() => { expect(urls).toHaveLength(2); });
    expect(revoked).toEqual([urls[0]]);
    cleanup();
    expect(revoked).toEqual([urls[0], urls[1]]);
  });

  it('shows the passphrase rule, clears the field and offers nothing when the passphrase is rejected', async () => {
    const h = harness({ live: records() });
    const user = await mount(h);
    await createBackup(user, 'short');
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toContain(t('error.keystore.passphraseShort', { minimum: '8' }));
    expect(screen.queryByRole('link', { name: t('journalBackup.export.download') })).toBeNull();
    expect(within(exportForm()).getByLabelText<HTMLInputElement>(t('journalBackup.export.passphrase')).value).toBe('');
    expect(h.calls.seal).toBe(0);
  });

  it('offers no download and says why when the journal changed while the backup was being made', async () => {
    const h = harness({ live: records() });
    h.onSeal = () => { h.live = [...h.live, unknownAttempt(9)]; };
    const user = await mount(h);
    await createBackup(user);
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toContain(t('journalBackup.status.changedDuring'));
    expect(screen.queryByRole('link', { name: t('journalBackup.export.download') })).toBeNull();
    expect(urls).toEqual([]);
    expect(screen.getByText(t('journalBackup.warn.keep'))).toBeTruthy();
  });

  it('says so when the browser would not keep the checked marker', async () => {
    const h = harness({ live: records() });
    Object.assign(h.local, { setItem: () => { throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); } });
    const user = await mount(h);
    await createBackup(user);
    await waitFor(() => { expect(screen.getByTestId('journal-backup-status').textContent).toContain(t('journalBackup.status.notRemembered')); });
  });

  it('never prints or renders the passphrase', async () => {
    const h = harness({ live: records() });
    const user = await mount(h);
    await createBackup(user);
    await screen.findByRole('link', { name: t('journalBackup.export.download') });
    expect(document.body.textContent).not.toContain(PASS);
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
  });
});

describe('accessibility', () => {
  it('passes axe-core in the warning state, the checked state and the error state', async () => {
    const h = harness({ live: records() });
    const user = await mount(h);
    const options = { rules: { 'color-contrast': { enabled: false } } };
    expect((await axe.run(document.body, options)).violations).toEqual([]);
    await createBackup(user);
    await screen.findByRole('link', { name: t('journalBackup.export.download') });
    expect((await axe.run(document.body, options)).violations).toEqual([]);
    cleanup();
    const broken = harness({ live: records() });
    broken.health = 'unreadable';
    await mount(broken);
    expect((await axe.run(document.body, options)).violations).toEqual([]);
  });
});
