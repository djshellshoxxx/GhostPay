// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SOURCE_TRANSLATOR } from '../i18n/context';
import { ATTEMPT_JOURNAL_KEY, beginAttempt } from '../lib/duplicateAttemptJournal';
import { getJournalBackupService } from '../lib/journalBackup';
import { WalletAttempts } from './WalletAttempts';

const t = SOURCE_TRANSLATOR.t;
const account = `0x${'1'.repeat(40)}`;
const key = `0x${'a'.repeat(64)}`;

beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('keeps restore reachable when the journal is empty, as after a browser restart, without the attempts list', async () => {
  render(<WalletAttempts />);
  expect(await screen.findByRole('heading', { name: t('journalBackup.heading') })).toBeTruthy();
  expect(screen.getByRole('form', { name: t('journalBackup.restore.heading') })).toBeTruthy();
  expect(screen.queryByText(t('walletAttempts.heading'))).toBeNull();
  expect(screen.queryByText(t('journalBackup.warn.keep'))).toBeNull();
});

it('shows the backup warning next to the attempts when records exist, without revealing any account or hash', async () => {
  beginAttempt({ key, chainId: 1, account, kind: 'payment' }, window.localStorage);
  expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).not.toBeNull();
  render(<WalletAttempts />);
  expect(await screen.findByText(t('walletAttempts.heading'))).toBeTruthy();
  await waitFor(() => { expect(getJournalBackupService().snapshot().health).toBe('readable'); });
  expect(await screen.findByText(t('journalBackup.warn.keep'))).toBeTruthy();
  expect(document.body.textContent).not.toContain(account);
  expect(document.body.textContent).not.toContain(key);
});
