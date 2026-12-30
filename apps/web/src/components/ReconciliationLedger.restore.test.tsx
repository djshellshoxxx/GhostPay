// @vitest-environment jsdom
// GP-1230-RECONRESTORE: after a restore, a second payment for a linked invoice gets an explanation and no confirm or
// late-acceptance action. Synthetic data only.
import { cleanup, render, screen } from '@testing-library/react';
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

const MESSAGE = 'A restored backup links this invoice to a different payment that this vault has not verified. Scan that payment\'s block again before matching.';
const LATE_MESSAGE = 'A restored backup links this invoice to a different payment that this vault has not verified, and this payment arrived at or after invoice expiry. Scan the other payment\'s block again before accepting this one.';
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

async function emptyVault(): Promise<ReconciliationVault> {
  const data = new Map<string, string>();
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
      data.set(key, next);
      return Promise.resolve(true);
    },
  };
  const made = new ReconciliationVault(store, { chainId: 84532, sellerKeyId: keyId }, () => undefined);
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

describe('restored-link proposal in the ledger', () => {
  it('replaces the exact proposal as soon as the backup is activated, with no confirm action', async () => {
    await vault.registerInvoice(invoice);
    const user = await open({});
    expect(await screen.findByRole('button', { name: 'Confirm proposed invoice match' })).toBeTruthy();
    await user.click(screen.getByRole('textbox', { name: 'Encrypted reconciliation backup' }));
    await user.paste(backup);
    await user.click(screen.getByRole('button', { name: 'Preview encrypted backup' }));
    await user.click(await screen.findByRole('button', { name: 'Activate previewed historical records' }));
    expect((await screen.findByText((text) => text.includes(MESSAGE))).textContent).toContain(invoice.invoiceDigest);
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
