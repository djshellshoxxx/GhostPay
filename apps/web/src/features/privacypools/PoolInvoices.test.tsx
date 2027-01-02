// @vitest-environment jsdom
/** The invoice label comes from the real local ledger of the loaded seller keys, not a stand-in. */
import { routerNet } from '@ghostpay/chain-adapters';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordFromObservedMatch, type ReconciliationRecord } from '../../lib/reconciliationLedger';
import { registrationFromInvoice } from '../../lib/reconciliationMatch';
import { NOW, testInvoice } from '../../lib/reconciliationMatch.testutil';
import { ReconciliationVault, createCurrentReconciliationVault, type ReconciliationVaultStore } from '../../lib/reconciliationVault';
import { getSessionPublic, revealViewingKey } from '../../lib/session';
import { checkpointKeyId } from '../../lib/scanClient';
import { shortHex } from '../../lib/format';
import { ExternalPoolError } from '@ghostpay/external-pools';
import { PrivacyPoolsSession } from '@ghostpay/external-pools-privacypools';
import { poolPayments, withLedgerInvoices } from './invoices';
import * as invoicesModule from './invoices';
import { SEPOLIA } from './review';
import { setup } from './view.testutil';
import { PASS, createVault, deposit, enabled, fileText, find, installBrowser, passBackup, removeBrowser, restore, reviewDeposit, signReview, wipe, type User } from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);

const evidence = { netAmount: routerNet(1_000_000n), blockTimestamp: String(NOW + 60) };

const sellerKeyId = (): string => {
  const session = getSessionPublic()!;
  return checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey);
};
const ledger = () => createCurrentReconciliationVault(SEPOLIA, sellerKeyId());

/** Registers one invoice with the ledger of the keys `setup` loaded. */
async function registerInvoice(): Promise<`0x${string}`> {
  const vault = await ledger();
  const registration = registrationFromInvoice(testInvoice({ chainId: SEPOLIA }), 1);
  await vault.registerInvoice(registration);
  vault.lock();
  return registration.invoiceDigest as `0x${string}`;
}

/** An encrypted ledger backup, made elsewhere, in which `record` holds a new invoice. */
async function backupLinking(record: ReconciliationRecord): Promise<{ backup: string; digest: `0x${string}` }> {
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
  const source = new ReconciliationVault(store, { chainId: SEPOLIA, sellerKeyId: sellerKeyId() }, () => undefined);
  await source.unlock(revealViewingKey());
  const registration = registrationFromInvoice(testInvoice({ chainId: SEPOLIA }), 1);
  await source.registerInvoice(registration);
  await source.confirmProposal(record, registration.invoiceDigest, { current: [record] });
  return { backup: await source.exportEncrypted(), digest: registration.invoiceDigest as `0x${string}` };
}

/** Saves another pool backup and returns the file's text. */
async function saveBackup(user: User): Promise<string> {
  const saved = vi.spyOn(URL, 'createObjectURL');
  saved.mockClear();
  await user.type(screen.getByLabelText('Backup password'), PASS);
  await user.click(await enabled('Save encrypted backup'));
  await waitFor(() => { expect(saved).toHaveBeenCalled(); }, { timeout: 10_000 });
  return fileText(saved.mock.lastCall![0] as Blob);
}

describe('invoice lookup in the local ledger', () => {
  it('adds the invoice a router payment matches, and nothing to a direct transfer', async () => {
    const s = setup({ ledger: evidence });
    const digest = await registerInvoice();
    const [payment] = poolPayments(s.app.matches, 'native');
    await expect(withLedgerInvoices([payment!])).resolves.toEqual([{ ...payment, invoice: digest }]);
    const direct = { ...payment!, match: { ...payment!.match, viaRouter: false } };
    await expect(withLedgerInvoices([direct])).resolves.toEqual([direct]);
  });

  it('gives the invoice to the replacement of a restored payment that a reorg invalidated', async () => {
    const s = setup({ ledger: evidence });
    const [payment] = poolPayments(s.app.matches, 'native');
    // The payment that held the invoice, in a block the chain has since replaced.
    const { announcement } = payment!.match;
    const old = recordFromObservedMatch({
      ...payment!.match, announcement: { ...announcement, transactionHash: `0x${'9'.repeat(64)}`, blockHash: `0x${'ee'.repeat(32)}` },
    }, sellerKeyId());
    const { backup, digest } = await backupLinking(old);
    const vault = await ledger();
    await vault.activateImport(await vault.previewImport(backup));
    // Restored and not checked yet: the old payment still holds its invoice.
    await expect(withLedgerInvoices([payment!])).resolves.toEqual([payment]);
    await vault.observeInvoicePayments([], undefined, { from: 1n, through: 1n, canonicalHash: () => Promise.resolve(announcement.blockHash) });
    expect((await vault.readState()).tombstones).toEqual([old.id]);
    vault.lock();
    await expect(withLedgerInvoices([payment!])).resolves.toEqual([{ ...payment, invoice: digest }]);
  });

  it('reports the invoice of a deposit made before the seller matched it', async () => {
    const user = userEvent.setup();
    const s = setup({ ledger: evidence });
    // No invoice is registered yet, so the link is stored without one.
    await deposit(user, s);
    await find(/No invoice record/);
    const digest = await registerInvoice();
    const vault = await ledger();
    const record = recordFromObservedMatch(s.app.matches[0]!, sellerKeyId());
    await vault.confirmProposal(record, digest, { current: [record] });
    vault.lock();
    await user.click(await enabled('Check the chain again'));
    await find(`Invoice ${shortHex(digest)}: In the pool`);
    // The note card does not keep saying there is none.
    expect(screen.queryByText(/No invoice record/)).toBeNull();
  }, 60_000);

  it('keeps the invoice stored with a deposit through a pool backup and restore', async () => {
    const user = userEvent.setup();
    const s = setup({ ledger: evidence });
    const label = `Invoice ${shortHex(await registerInvoice())}`;
    await deposit(user, s);
    await find(`${label}: In the pool`);
    const backup = await saveBackup(user);
    await wipe(s);
    // Without scan results nothing but the restored vault can name the invoice.
    (s.app as { matches: readonly unknown[] }).matches = [];
    s.view();
    await restore(user, backup);
    await find(`${label}: In the pool`);
    expect(screen.getByText(label)).toBeTruthy();
  }, 60_000);

  it('keeps the invoice with the note and its status in the view', async () => {
    const user = userEvent.setup();
    const s = setup({ ledger: evidence });
    const label = `Invoice ${shortHex(await registerInvoice())}`;
    await deposit(user, s);
    await find(`${label}: In the pool`);
  }, 60_000);

  it('does not write an invoice link when deposit fails before broadcast', async () => {
    const user = userEvent.setup();
    const s = setup({ ledger: evidence });
    await registerInvoice();
    const linkSpy = vi.spyOn(invoicesModule, 'linkInvoice');
    const depSpy = vi.spyOn(PrivacyPoolsSession.prototype, 'deposit').mockRejectedValueOnce(new ExternalPoolError('INVALID_INPUT', 'stale plan'));
    try {
      s.view();
      await createVault(user);
      await passBackup(user);
      await signReview(user, await reviewDeposit(user, s));
      await find('This review is out of date and nothing was sent. Review the deposit again.');
      expect(depSpy).toHaveBeenCalledTimes(1);
      expect(linkSpy).not.toHaveBeenCalled();
    } finally {
      depSpy.mockRestore();
      linkSpy.mockRestore();
    }
  }, 60_000);

  it('preserves the invoice link when a deposit broadcast ends in an unknown outcome', async () => {
    const user = userEvent.setup();
    const s = setup({ ledger: evidence });
    await registerInvoice();
    const linkSpy = vi.spyOn(invoicesModule, 'linkInvoice');
    try {
      s.view();
      await createVault(user);
      await passBackup(user);
      const region = await reviewDeposit(user, s);
      s.faults.fail = (method) => method === 'eth_sendRawTransaction';
      await signReview(user, region);
      await find('It is not known whether the transaction was sent. Do not send it again. Check the chain first.');
      expect(linkSpy).toHaveBeenCalledTimes(1);
    } finally {
      delete s.faults.fail;
      linkSpy.mockRestore();
    }
  }, 60_000);

  it('retries a failed invoice link write after deposit and omits the warning when retry succeeds', async () => {
    const user = userEvent.setup();
    const s = setup({ ledger: evidence });
    await registerInvoice();
    const linkSpy = vi.spyOn(invoicesModule, 'linkInvoice').mockRejectedValueOnce(new Error('quota'));
    try {
      s.view();
      await createVault(user);
      await passBackup(user);
      await signReview(user, await reviewDeposit(user, s));
      await find('Deposit sent. Save a new encrypted backup.');
      await find('In the pool');
      expect(screen.queryByText('The invoice link could not be saved in this browser. Check your storage space; the note can still be found with Recover notes.')).toBeNull();
      expect(linkSpy).toHaveBeenCalledTimes(2);
    } finally {
      linkSpy.mockRestore();
    }
  }, 60_000);

  it('warns when the invoice link cannot be saved on either attempt after deposit', async () => {
    const user = userEvent.setup();
    const s = setup({ ledger: evidence });
    await registerInvoice();
    const linkSpy = vi.spyOn(invoicesModule, 'linkInvoice')
      .mockRejectedValueOnce(new Error('quota'))
      .mockRejectedValueOnce(new Error('quota'));
    try {
      s.view();
      await createVault(user);
      await passBackup(user);
      await signReview(user, await reviewDeposit(user, s));
      await find('Deposit sent. Save a new encrypted backup.');
      await find('The invoice link could not be saved in this browser. Check your storage space; the note can still be found with Recover notes.');
      expect(linkSpy).toHaveBeenCalledTimes(2);
    } finally {
      linkSpy.mockRestore();
    }
  }, 60_000);
});
