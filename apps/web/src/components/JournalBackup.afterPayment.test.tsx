// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_TRANSLATOR } from '../i18n/context';
import { attemptTxDigest, beginAttempt, finishAttempt, readAttempts, withAttemptJournal } from '../lib/duplicateAttemptJournal';
import { createBrowserPorts } from '../lib/journalBackup/browserPorts';
import { statusOf } from '../lib/journalBackup/machine';
import { createJournalBackupService, type JournalBackupService } from '../lib/journalBackup/service';
import { connectWallet, sendViaWallet, type TxRequest, type WalletInfo } from '../lib/wallet';
import { MockWallet } from '../test/mockWallet';
import { JournalBackup } from './JournalBackup';

// Real wallet module, real browser journal and real browser ports (real scrypt and AES-GCM) in jsdom. The question is
// what the panel says after a payment starts: a backup taken before payment N cannot contain payment N (F-W2-03).
// jsdom is not Tor Browser: this is not evidence about a browser restart.
const t = SOURCE_TRANSLATOR.t;
const PASS = 'correct horse battery staple 9';
const tx: TxRequest = { to: `0x${'1'.repeat(40)}`, data: '0x', value: 0n };
const info = (provider: WalletInfo['provider']): WalletInfo => ({ id: 'mock', name: 'Mock', kind: 'injected', provider });
const payer = `0x${'3'.repeat(40)}`;

beforeAll(() => { vi.setConfig({ testTimeout: 90_000 }); });
beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const statusText = (): string => screen.getByTestId('journal-backup-status').textContent;

async function mountWithVerifiedBackup(): Promise<JournalBackupService> {
  // One earlier record so the panel is in its populated state, as for a payer who has already paid once.
  await withAttemptJournal((store) => beginAttempt({ key: `0x${'a'.repeat(64)}`, chainId: 84532, account: payer, kind: 'payment', txDigest: attemptTxDigest(84532, payer, tx.to, '0x', 1n) }, store));
  const service = createJournalBackupService(createBrowserPorts());
  render(<JournalBackup service={service} />);
  await waitFor(() => { expect(service.snapshot().health).toBe('readable'); });
  expect((await service.exportBackup(PASS)).ok).toBe(true);
  await waitFor(() => { expect(statusOf(service.snapshot().backup)).toBe('verified'); });
  return service;
}

describe('after a payment starts, the panel never says the earlier backup covers it (F-W2-03)', () => {
  it('turns stale when the payment attempt is recorded, and asks for a new backup now', async () => {
    const service = await mountWithVerifiedBackup();
    expect(statusText()).toContain(t('journalBackup.status.verified', { count: '1', submitted: '0' }));

    const wallet = new MockWallet();
    const session = await connectWallet(info(wallet), 84532);
    const hash = await sendViaWallet(session, tx, undefined, { kind: 'payment', scope: 'invoice' });

    await waitFor(() => { expect(statusOf(service.snapshot().backup)).toBe('stale'); });
    expect(readAttempts()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'payment', status: 'submitted', hash })]));
    expect(statusText()).toBe(t('journalBackup.status.stale'));
    // The prompt names the consequence and the action, in the status line the page announces.
    expect(statusText()).toMatch(/payment you just started/i);
    expect(statusText()).toMatch(/save a new backup now/i);
    // Nothing on the page still describes the old backup as matching or covering the records.
    expect(document.body.textContent).not.toContain(t('journalBackup.status.verified', { count: '1', submitted: '0' }));
    expect(screen.queryByText(t('journalBackup.status.coverage'))).toBeNull();
    expect(screen.getByText(t('journalBackup.warn.keep'))).toBeTruthy();
  });

  it('says what a checked backup holds: records that existed when it was made, not a later payment', async () => {
    await mountWithVerifiedBackup();
    const hint = screen.getByText(t('journalBackup.status.coverage'));
    expect(hint.textContent).toMatch(/only the records that existed when it was made/i);
    expect(hint.textContent).toMatch(/payment you start later is not in it/i);
    expect(hint.textContent).not.toMatch(/latest payment (is|are) (covered|included|protected|safe)/i);
  });

  it('is current again, with the coverage statement, only after a backup created after the payment', async () => {
    const service = await mountWithVerifiedBackup();
    const session = await connectWallet(info(new MockWallet()), 84532);
    await sendViaWallet(session, tx, undefined, { kind: 'payment', scope: 'invoice' });
    await waitFor(() => { expect(statusOf(service.snapshot().backup)).toBe('stale'); });

    expect((await service.exportBackup(PASS)).ok).toBe(true);
    await waitFor(() => { expect(statusOf(service.snapshot().backup)).toBe('verified'); });
    expect(statusText()).toContain(t('journalBackup.status.verified', { count: '2', submitted: '1' }));
    expect(screen.getByText(t('journalBackup.status.coverage'))).toBeTruthy();
    expect(screen.queryByText(t('journalBackup.warn.keep'))).toBeNull();
  });

  it('turns stale again when the returned hash is recorded after a backup taken while the request was pending', async () => {
    const service = await mountWithVerifiedBackup();
    // A backup taken between the attempt record and its returned hash holds the request as unknown; the hash is new evidence.
    const attempt = await withAttemptJournal((store) => beginAttempt({ key: `0x${'c'.repeat(64)}`, chainId: 84532, account: payer, kind: 'payment', txDigest: attemptTxDigest(84532, payer, tx.to, '0x', 2n) }, store));
    await waitFor(() => { expect(statusOf(service.snapshot().backup)).toBe('stale'); });
    expect((await service.exportBackup(PASS)).ok).toBe(true);
    await waitFor(() => { expect(statusOf(service.snapshot().backup)).toBe('verified'); });
    await withAttemptJournal((store) => { finishAttempt(attempt, `0x${'d'.repeat(64)}`, store); });
    await waitFor(() => { expect(statusOf(service.snapshot().backup)).toBe('stale'); });
    expect(statusText()).toBe(t('journalBackup.status.stale'));
  });
});
