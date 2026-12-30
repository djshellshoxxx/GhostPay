// @vitest-environment jsdom
// GP-1230-RECONRESTORE: after a restore, a second payment for a linked invoice gets an explanation and no confirm
// action. Late acceptance is the seller's explicit decision, and a confirmed replaced block releases the hold.
// Synthetic data only.
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordFromVerifiedMatch } from '../lib/reconciliationLedger';
import type { RegisteredInvoice } from '../lib/reconciliationMatch';
import { ReconciliationVault, type ReconciliationVaultStore } from '../lib/reconciliationVault';
import { checkpointKeyId, type ScanMatch } from '../lib/scanClient';
import { clearSession, generateSession } from '../lib/session';
import { SECURITY_KEYS } from '../i18n/securityKeys';
import ar from '../../locales/ar.json';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import ja from '../../locales/ja.json';
import { ReconciliationLedger } from './ReconciliationLedger';

const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../lib/reconciliationVault', async (original) => ({
  ...(await original<typeof import('../lib/reconciliationVault')>()),
  createCurrentReconciliationVault: factory.create,
}));

const MESSAGE = 'A restored backup already links each candidate invoice to another payment that this vault has not verified. Scan the block of each linked payment again before matching.';
const LATE_MESSAGE = 'A restored backup links this invoice to a different payment that this vault has not verified, and this payment arrived at or after invoice expiry. Scan the other payment\'s block again before accepting this one.';
const CONFIRM = 'Confirm proposed invoice match';
const ADD = 'Add verified payment to ledger';
const MANUAL_DIGEST = 'Invoice digest (optional, manual link)';
// Activating a backup decrypts, merges and re-proposes; on a busy runner that can pass the 1 s default.
const AFTER_RESTORE = { timeout: 5_000 };
const BLOCK = `0x${'c'.repeat(64)}`;
const ADDRESS = `0x${'d'.repeat(40)}`;
const now = Math.floor(Date.now() / 1000);
const invoice: RegisteredInvoice = {
  version: 1, invoiceDigest: `0x${'1'.padStart(64, '0')}`, nonce: '1'.padStart(32, '0'), chainId: 84532, asset: 'native',
  expectedNetMinorUnits: '2500000', createdAt: now - 3600, expiresAt: now + 3600, registeredAt: Date.now(),
};

function match(n: number, blockTimestamp = now): ScanMatch {
  return {
    chainId: 84532,
    announcement: {
      id: `${BLOCK}:${n}`, transactionHash: `0x${n.toString(16).padStart(64, '0')}`, blockNumber: 120n, blockHash: BLOCK,
      blockTimestamp: String(blockTimestamp), logIndex: n, schemeId: 1n, caller: `0x${'1'.repeat(40)}`,
      stealthAddress: ADDRESS, ephemeralPublicKey: `0x02${'2'.repeat(64)}`, metadata: '0x',
    },
    stealthAddress: ADDRESS,
    metadata: { kind: 'native', token: '0x', netAmount: 2500000n, viewTag: 5 },
    viaRouter: true,
    tagMatches: true,
    receipt: 'verified',
  } as unknown as ScanMatch;
}

let keyId: string;
let vault: ReconciliationVault;
let backup: string;

async function emptyVault(data = new Map<string, string>(), clock?: () => number): Promise<ReconciliationVault> {
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
      data.set(key, next);
      return Promise.resolve(true);
    },
  };
  const made = new ReconciliationVault(store, { chainId: 84532, sellerKeyId: keyId }, () => undefined, clock);
  await made.unlock(new Uint8Array(32).fill(7));
  return made;
}
beforeEach(async () => {
  clearSession();
  const session = generateSession();
  keyId = checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey);
  const source = await emptyVault();
  await source.registerInvoice(invoice);
  await source.save(recordFromVerifiedMatch(match(1), keyId, invoice.invoiceDigest));
  backup = await source.exportEncrypted();
  vault = await emptyVault();
  factory.create.mockResolvedValue(vault);
});
afterEach(() => {
  cleanup();
  clearSession();
  vi.restoreAllMocks();
});

async function open(props: Partial<React.ComponentProps<typeof ReconciliationLedger>>) {
  const user = userEvent.setup();
  render(<ReconciliationLedger chainId={84532} sellerKeyId={keyId} matches={[match(2)]} scanMatchesCurrentScope {...props} />);
  await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
  await screen.findByRole('button', { name: 'Lock reconciliation vault' });
  return user;
}

async function restoreThroughLedger(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('textbox', { name: 'Encrypted reconciliation backup' }));
  await user.paste(backup);
  await user.click(screen.getByRole('button', { name: 'Preview encrypted backup' }));
  await user.click(await screen.findByRole('button', { name: 'Activate previewed historical records' }));
}

describe('restored-link proposal in the ledger', () => {
  it('replaces the exact proposal as soon as the backup is activated, with no confirm action', async () => {
    await vault.registerInvoice(invoice);
    const user = await open({});
    expect(await screen.findByRole('button', { name: 'Confirm proposed invoice match' })).toBeTruthy();
    await restoreThroughLedger(user);
    expect((await screen.findByText((text) => text.includes(MESSAGE), undefined, AFTER_RESTORE)).textContent)
      .toContain(invoice.invoiceDigest);
    expect(screen.queryByRole('button', { name: 'Confirm proposed invoice match' })).toBeNull();
    expect(screen.queryByText(/Exact local match proposed/)).toBeNull();
  });

  it('offers a late second payment only as an explicit decision that names the restored hold', async () => {
    await vault.activateImport(await vault.previewImport(backup));
    const lateMatch = match(2, invoice.expiresAt + 10);
    await open({
      matches: [lateMatch], freshLateMatches: [lateMatch], verifyLateEvidence: () => Promise.resolve(true),
    });
    expect(await screen.findByText((text) => text.includes(LATE_MESSAGE))).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Accept late payment for this invoice' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm proposed invoice match' })).toBeNull();
    expect((await vault.readState()).records.filter((record) => record.provenance === 'live-scan')).toEqual([]);
    // A manual link cannot stand in for the late decision.
    expect(screen.queryByRole('button', { name: ADD })).toBeNull();
    expect(screen.queryByRole('textbox', { name: MANUAL_DIGEST })).toBeNull();
    const registered = within(screen.getByRole('button', { name: 'Remove registration' }).closest('li')!);
    expect(registered.getByText('Verified late transfer — invoice decision pending')).toBeTruthy();
    expect(registered.queryByText('Possible payment. The evidence does not establish a unique invoice match.')).toBeNull();
  });

  it.each([
    ['with a fresh scan of the payment', true],
    ['from the saved list alone', false],
  ])('keeps a restored link on a payment that proves late %s', async (_name, scanned) => {
    const lateMatch = match(1, invoice.expiresAt + 10);
    // Linked before the invoice was registered, so its expiry was unknown.
    const source = await emptyVault();
    await source.save(recordFromVerifiedMatch(lateMatch, keyId, invoice.invoiceDigest));
    await source.registerInvoice(invoice);
    await vault.activateImport(await vault.previewImport(await source.exportEncrypted()));
    await vault.observeInvoicePayments([recordFromVerifiedMatch(lateMatch, keyId)]);
    const user = await open(scanned
      ? { matches: [lateMatch], freshLateMatches: [lateMatch], verifyLateEvidence: () => Promise.resolve(true) }
      : { matches: [] });
    expect((await vault.readState()).records)
      .toMatchObject([{ provenance: 'live-scan', invoiceDigest: invoice.invoiceDigest }]);
    const registered = within((await screen.findByRole('button', { name: 'Remove registration' })).closest('li')!);
    expect(registered.getByText('Verified late transfer — invoice decision pending')).toBeTruthy();
    const accept = screen.queryByRole('button', { name: 'Accept late payment for this invoice' });
    if (!scanned) {
      expect(accept).toBeNull();
      expect(screen.getByText('Scan this payment again with complete verification to make a decision.')).toBeTruthy();
      return;
    }
    expect(screen.queryByRole('button', { name: ADD })).toBeNull();
    await user.click(accept!);
    expect(await registered.findByText('Verified late payment accepted by seller.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Accept late payment for this invoice' })).toBeNull();
    const [record] = (await vault.readState()).records;
    expect(record?.lateAcceptedAt).toBeGreaterThan(0);
  });

  it('releases the hold on screen once a fresh scan finds the restored payment\'s block replaced', async () => {
    await vault.activateImport(await vault.previewImport(backup));
    // The second payment sits in a later block than the restored one.
    const second = match(2);
    const later = {
      ...second, announcement: { ...second.announcement, blockNumber: 130n, blockHash: `0x${'e'.repeat(64)}` },
    } as ScanMatch;
    const user = await open({ matches: [later] });
    expect(await screen.findByText((text) => text.includes(MESSAGE))).toBeTruthy();
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull();
    // A restored link that is not late keeps the manual link (the late decision above removes both controls).
    expect(screen.getByRole('button', { name: ADD })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: MANUAL_DIGEST })).toBeTruthy();

    await act(() => vault.observeInvoicePayments([], undefined, {
      from: 120n, through: 120n, canonicalHash: () => Promise.resolve(`0x${'f'.repeat(64)}`),
    }));
    const confirm = await screen.findByRole('button', { name: CONFIRM });
    expect(screen.queryByText((text) => text.includes(MESSAGE))).toBeNull();
    await user.click(confirm);
    expect(await screen.findByText('Linked to a verified observation.')).toBeTruthy();
    expect((await vault.readState()).records.filter((record) => record.provenance === 'live-scan'))
      .toMatchObject([{ transactionHash: later.announcement.transactionHash, invoiceDigest: invoice.invoiceDigest }]);
  });

  it('still holds the invoice when the backup is restored after an unreadable vault was discarded', async () => {
    const data = new Map<string, string>();
    // The discard is strictly later than the backup's records, so its cutoff marks the restored copy invalidated.
    const damaged = await emptyVault(data, () => Date.now() + 1_000);
    await damaged.registerInvoice(invoice);
    const corrupt = '{"synthetic":"unreadable"}';
    for (const key of data.keys()) data.set(key, corrupt);
    await damaged.discardUnreadable(corrupt);
    factory.create.mockResolvedValue(damaged);
    const user = await open({});
    await restoreThroughLedger(user);
    expect((await screen.findByText((text) => text.includes(MESSAGE), undefined, AFTER_RESTORE)).textContent)
      .toContain(invoice.invoiceDigest);
    expect(screen.getByText('Invalidated after a reorg; do not rely on this observation.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept late payment for this invoice' })).toBeNull();
    expect(screen.queryByText(/Exact local match proposed/)).toBeNull();
    const state = await damaged.readState();
    // A precaution, not a confirmed replaced block: no tombstone releases the link.
    expect(state.records).toMatchObject([{
      provenance: 'imported-history', evidenceStatus: 'invalidated-after-reorg', invoiceDigest: invoice.invoiceDigest,
    }]);
    expect(state.tombstones).toBeUndefined();
  });

  it.each([
    ['ledger.ambiguity.restoredLink', MESSAGE], ['ledger.ambiguity.restoredLinkLate', LATE_MESSAGE],
  ])('keeps %s in every catalog as a reviewed-English security disclosure', (key, message) => {
    expect([en, ar, es, ja].map((catalog) => typeof (catalog.messages as Record<string, unknown>)[key]))
      .toEqual(['string', 'string', 'string', 'string']);
    expect((en.messages as Record<string, unknown>)[key]).toBe(message);
    expect((SECURITY_KEYS as ReadonlySet<string>).has(key)).toBe(true);
  });
});
