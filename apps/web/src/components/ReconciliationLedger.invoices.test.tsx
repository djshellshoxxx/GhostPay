// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanMatch } from '../lib/scanClient';
import { recordFromVerifiedMatch } from '../lib/reconciliationLedger';
import type { RegisteredInvoice } from '../lib/reconciliationMatch';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { UserFacingError } from '../lib/errors';
import { receiptDigest, signReceipt, type ReceiptPayload, type SignedReceipt } from '../lib/receipts';
import { clearSession, generateSession } from '../lib/session';
import { checkpointKeyId } from '../lib/scanClient';
import { ReconciliationVault, type ReconciliationVaultStore } from '../lib/reconciliationVault';
import { ReconciliationLedger } from './ReconciliationLedger';

const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../lib/reconciliationVault', async (original) => ({
  ...(await original<typeof import('../lib/reconciliationVault')>()),
  createCurrentReconciliationVault: factory.create,
}));
const BLOCK = `0x${'c'.repeat(64)}`;
const ADDRESS = `0x${'d'.repeat(40)}`;
function match(n = 1, amount = 2500000n): ScanMatch {
  const tx = `0x${n.toString(16).padStart(64, '0')}`;
  return {
    chainId: 84532,
    announcement: {
      id: `${BLOCK}:${n}`,
      transactionHash: tx,
      blockNumber: 120n,
      blockHash: BLOCK,
      blockTimestamp: nowSeconds.toString(),
      logIndex: n,
      schemeId: 1n,
      caller: `0x${'1'.repeat(40)}`,
      stealthAddress: ADDRESS,
      ephemeralPublicKey: `0x02${'2'.repeat(64)}`,
      metadata: '0x',
    },
    stealthAddress: ADDRESS,
    metadata: { kind: 'native', token: '0x', netAmount: amount, viewTag: 5 },
    viaRouter: true,
    tagMatches: true,
    receipt: 'verified',
  } as unknown as ScanMatch;
}
const nowSeconds = Math.floor(Date.now() / 1000);
function invoice(n: number, net = '2500000'): RegisteredInvoice {
  return {
    version: 1,
    invoiceDigest: `0x${n.toString(16).padStart(64, '0')}`,
    nonce: n.toString(16).padStart(32, '0'),
    chainId: 84532,
    asset: 'native',
    expectedNetMinorUnits: net,
    createdAt: nowSeconds - 60,
    expiresAt: nowSeconds + 3600,
    registeredAt: Date.now(),
  };
}
let keyId: string;
let vault: ReconciliationVault;
let beforeWrite: (() => Promise<void>) | undefined;
function panel(overrides: Partial<React.ComponentProps<typeof ReconciliationLedger>> = {}) {
  return <ReconciliationLedger chainId={84532} sellerKeyId={keyId} matches={[match()]} scanMatchesCurrentScope {...overrides} />;
}
async function open(overrides: Partial<React.ComponentProps<typeof ReconciliationLedger>> = {}) {
  const user = userEvent.setup();
  render(panel(overrides));
  await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
  await screen.findByRole('button', { name: 'Lock reconciliation vault' });
  return user;
}
beforeEach(async () => {
  beforeWrite = undefined;
  clearSession();
  const session = generateSession();
  keyId = checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey);
  const data = new Map<string, string>();
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: async (key, expected, next, guard) => {
      await beforeWrite?.();
      guard();
      if ((data.get(key) ?? null) !== expected) return false;
      data.set(key, next);
      return true;
    },
  };
  vault = new ReconciliationVault(store, { chainId: 84532, sellerKeyId: keyId }, () => undefined);
  await vault.unlock(new Uint8Array(32).fill(7));
  factory.create.mockResolvedValue(vault);
});
afterEach(() => {
  cleanup();
  clearSession();
  vi.restoreAllMocks();
});

describe('local invoice matching UI', () => {
  it('compares partial amounts only after the seller explicitly links each observation', async () => {
    await vault.registerInvoice(invoice(1, '100'));
    const user = await open({ matches: [match(1, 40n), match(2, 60n)] });
    expect(await screen.findByText('No eligible linked observations to compare.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm proposed invoice match' })).toBeNull();
    const fields = screen.getAllByRole('textbox', { name: 'Invoice digest (optional, manual link)' });
    fireEvent.change(fields[0]!, { target: { value: invoice(1).invoiceDigest } });
    await user.click(screen.getAllByRole('button', { name: 'Add verified payment to ledger' })[0]!);
    expect(await screen.findByText('Linked total is below the expected net amount.')).toBeTruthy();
    expect(screen.getByText('Linked observation total: 40 of 100 base units.')).toBeTruthy();
    expect((await vault.read()).map((record) => record.invoiceDigest)).toEqual([invoice(1).invoiceDigest]);
    fireEvent.change(fields[1]!, { target: { value: invoice(1).invoiceDigest } });
    await user.click(screen.getAllByRole('button', { name: 'Add verified payment to ledger' })[1]!);
    expect(await screen.findByText('Linked total equals the expected net amount.')).toBeTruthy();
    expect(screen.getByText('Distinct linked observations: 2.')).toBeTruthy();
    expect(screen.getByText('Multiple linked observations; review possible duplicate payments.')).toBeTruthy();
    expect(screen.getByText(/do not prove attribution or current settlement/)).toBeTruthy();
    expect((await vault.read()).map((record) => record.invoiceDigest)).toEqual([invoice(1).invoiceDigest, invoice(1).invoiceDigest]);
    expect(screen.queryByRole('button', { name: 'Confirm proposed invoice match' })).toBeNull();
  });

  it('proposes an exact match for a current scan result and confirms it into the vault', async () => {
    await vault.registerInvoice(invoice(1));
    const onAnnounce = vi.fn();
    const user = await open({ onAnnounce });
    expect(await screen.findByText(/Exact local match proposed/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Confirm proposed invoice match' }));
    await waitFor(async () => expect((await vault.read())[0]?.invoiceDigest).toBe(invoice(1).invoiceDigest));
    expect(onAnnounce).toHaveBeenCalledWith('Invoice match confirmed in the encrypted reconciliation vault.');
    expect(await screen.findByText(/Linked to a verified observation/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm proposed invoice match' })).toBeNull();
  });

  it('keeps an observation without canonical block time ambiguous despite a recent local scan', async () => {
    await vault.registerInvoice(invoice(1));
    const payment = match();
    const { blockTimestamp, ...announcement } = payment.announcement;
    expect(blockTimestamp).toBe(nowSeconds.toString());
    await open({ matches: [{ ...payment, announcement }] });
    expect(await screen.findByText(/This record has no verified block time/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm proposed invoice match' })).toBeNull();
  });

  it('shows ambiguous candidates without a confirm action', async () => {
    await vault.registerInvoice(invoice(1));
    await vault.registerInvoice(invoice(2));
    await open();
    expect(await screen.findByText(/Several registered invoices have this chain/)).toBeTruthy();
    expect(screen.getByText(/never confirmed automatically/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm proposed invoice match' })).toBeNull();
  });

  it('flags two current payments for one invoice as ambiguous', async () => {
    await vault.registerInvoice(invoice(1));
    await open({ matches: [match(1), match(2)] });
    expect((await screen.findAllByText(/Several unlinked payments match/)).length).toBe(2);
  });

  it('shows an expired invoice observation as ambiguous without a confirmation action', async () => {
    await vault.registerInvoice({ ...invoice(1), expiresAt: nowSeconds - 1 });
    await open();
    expect(await screen.findByText(/verified block timestamp is at or after invoice expiry/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm proposed invoice match' })).toBeNull();
  });

  it.each(['Add verified payment to ledger', 'Confirm proposed invoice match'])(
    'refuses %s if scan results change before the encrypted write', async (action) => {
      await vault.registerInvoice(invoice(1));
      const user = userEvent.setup();
      const matches = [match()];
      const view = render(panel({ matches }));
      await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
      await screen.findByText(/Exact local match proposed/);
      let release!: () => void;
      const delayed = new Promise<void>((resolve) => { release = resolve; });
      const pending = vi.fn(() => delayed);
      beforeWrite = pending;
      await user.click(screen.getByRole('button', { name: action }));
      await waitFor(() => expect(pending).toHaveBeenCalledOnce());
      // A competing payment becomes visible while the old confirmation is in flight.
      view.rerender(panel({ matches: [...matches, match(2)] }));
      release();
      expect(await screen.findByText(/Scan evidence is no longer current/)).toBeTruthy();
      expect((await vault.readState()).records).toEqual([]);
    },
  );

  it('reports no match and ignores matches from stale scans', async () => {
    await vault.registerInvoice(invoice(1, '7'));
    await open();
    expect(await screen.findByText('No registered invoice matches this payment.')).toBeTruthy();
  });

  it('skips matches without a transaction hash', async () => {
    await vault.registerInvoice(invoice(1));
    const hashless = { ...match(4), announcement: { ...match(4).announcement, transactionHash: undefined } } as unknown as ScanMatch;
    await open({ matches: [hashless] });
    expect(screen.queryByText(/Exact local match proposed/)).toBeNull();
    expect(screen.queryByText('No registered invoice matches this payment.')).toBeNull();
  });

  it('never proposes matches from a stale scan', async () => {
    await vault.registerInvoice(invoice(1));
    await open({ scanMatchesCurrentScope: false });
    expect(screen.queryByText(/Exact local match proposed/)).toBeNull();
  });

  it('proposes and confirms stored observations, and refuses stale scan evidence', async () => {
    await vault.save(recordFromVerifiedMatch(match(3), keyId));
    await vault.registerInvoice(invoice(1));
    const user = await open({ matches: [] });
    await user.click(await screen.findByRole('button', { name: 'Confirm proposed invoice match' }));
    await waitFor(async () => expect((await vault.read())[0]?.invoiceDigest).toBe(invoice(1).invoiceDigest));
  });

  it('surfaces a refused confirmation when the vault no longer sees an exact pair', async () => {
    await vault.registerInvoice(invoice(1));
    const user = await open();
    await screen.findByText(/Exact local match proposed/);
    vi.spyOn(vault, 'confirmProposal').mockRejectedValueOnce(new UserFacingError({ key: 'error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch' }));
    await user.click(screen.getByRole('button', { name: 'Confirm proposed invoice match' }));
    expect(await screen.findByText(/no longer has a single exact/)).toBeTruthy();
  });

  it('lists, removes and clears invoice registrations', async () => {
    await vault.registerInvoice(invoice(1, '9'));
    await vault.registerInvoice(invoice(2, '8'));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const user = await open({ matches: [] });
    expect(await screen.findByText(invoice(1).invoiceDigest)).toBeTruthy();
    await user.click(screen.getAllByRole('button', { name: 'Remove registration' })[0]!);
    await user.click(screen.getByRole('button', { name: 'Remove all invoice registrations' }));
    expect((await vault.readState()).invoices).toHaveLength(2);
    confirm.mockReturnValue(true);
    await user.click(screen.getAllByRole('button', { name: 'Remove registration' })[0]!);
    await waitFor(() => expect(screen.queryByText(invoice(1).invoiceDigest)).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Remove all invoice registrations' }));
    expect(await screen.findByText('No invoices registered.')).toBeTruthy();
  });
});

describe('receipt archive UI', () => {
  const signingKey = new Uint8Array(32).fill(9);
  const receipt = (n: number) =>
    signReceipt({ invoiceDigest: invoice(n).invoiceDigest, chainId: 84532, txHash: `0x${(n + 0x100).toString(16).padStart(64, '0')}`, stealthAddress: ADDRESS, asset: 'native', amountMinorUnits: '2500000', issuedAt: nowSeconds }, signingKey);

  it('lists, exports with consent and deletes archived receipts', async () => {
    await vault.archiveReceipt(receipt(1), Date.now());
    await vault.archiveReceipt(receipt(2), Date.now());
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:receipts');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const user = await open({ matches: [] });
    expect(await screen.findByText(receipt(1).txHash)).toBeTruthy();
    expect(screen.getByText(/never counts as payment evidence/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Export archived receipts' }));
    await user.click(screen.getAllByRole('button', { name: 'Delete archived receipt' })[0]!);
    await user.click(screen.getByRole('button', { name: 'Delete all archived receipts' }));
    expect(click).not.toHaveBeenCalled();
    expect((await vault.readState()).receipts).toHaveLength(2);
    confirm.mockReturnValue(true);
    await user.click(screen.getByRole('button', { name: 'Export archived receipts' }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    await user.click(screen.getAllByRole('button', { name: 'Delete archived receipt' })[0]!);
    await waitFor(() => expect(screen.queryByText(receipt(1).txHash)).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Delete all archived receipts' }));
    expect(await screen.findByText('No receipts archived.')).toBeTruthy();
  });

  it('renders an archived receipt whose issuedAt is outside the Date range without taking down the ledger (P12F-019)', async () => {
    // A signer can pick any safe integer for issuedAt; 9e12 s is past the Date limit, so toISOString would throw on render.
    // Sign the archived fixture directly because signReceipt refuses timestamps past 9999-12-31T23:59:59Z.
    const hostileFields = {
      invoiceDigest: invoice(3).invoiceDigest,
      chainId: 84532,
      txHash: `0x${(0x203).toString(16).padStart(64, '0')}`,
      stealthAddress: ADDRESS,
      asset: 'native',
      amountMinorUnits: '2500000',
      issuedAt: 9_000_000_000_000,
    };
    expect(() => signReceipt(hostileFields, signingKey)).toThrow('Receipt issue time is invalid.');
    const hostilePayload: ReceiptPayload = {
      ...hostileFields,
      version: 1,
      signerPublicKey: bytesToHex(secp256k1.getPublicKey(signingKey, true)),
    };
    const hostile: SignedReceipt = {
      ...hostilePayload,
      signature: bytesToHex(secp256k1.sign(receiptDigest(hostilePayload), signingKey, { prehash: false, lowS: true })),
    };
    await vault.archiveReceipt(hostile, Date.now());
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const user = await open({ matches: [] });
    expect(await screen.findByText(hostile.txHash)).toBeTruthy();
    expect(screen.getByText(/invalid time/)).toBeTruthy();
    // The rest of the ledger stays usable: the hostile receipt can still be deleted.
    await user.click(screen.getByRole('button', { name: 'Delete archived receipt' }));
    await waitFor(() => expect(screen.queryByText(hostile.txHash)).toBeNull());
    expect(confirm).toHaveBeenCalled();
  });

  it('previews registration and receipt counts in encrypted backups', async () => {
    await vault.registerInvoice(invoice(1, '9'));
    await vault.archiveReceipt(receipt(1), Date.now());
    const backup = await vault.exportEncrypted();
    await vault.clearInvoices();
    await vault.clearReceipts();
    const user = await open({ matches: [] });
    fireEvent.change(screen.getByLabelText('Encrypted reconciliation backup'), { target: { value: backup } });
    await user.click(screen.getByRole('button', { name: 'Preview encrypted backup' }));
    expect(await screen.findByText(/1 registered invoice;/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Activate previewed historical records' }));
    expect(await screen.findByRole('button', { name: 'Remove registration' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete archived receipt' })).toBeTruthy();
  });
});

describe('late transfer status and decisions', () => {
  it('labels an invoice past its expiry with no observation as expired, and a valid one as not yet linked (REC-P1-04)', async () => {
    // Display state only: the label follows the local clock; it never proves that no payment arrived or reverses one.
    await vault.registerInvoice({ ...invoice(1), expiresAt: nowSeconds - 1 });
    await vault.registerInvoice(invoice(2));
    await open({ matches: [] });
    const card = (digest: string): HTMLElement => screen.getAllByText(digest).map((node) => node.closest('li.card'))
      .find((li): li is HTMLLIElement => li !== null && li.textContent?.includes('base units of') === true)!;
    await waitFor(() => expect(card(invoice(1).invoiceDigest).textContent).toContain('Expired. No matching observation is recorded for this invoice.'));
    expect(card(invoice(1).invoiceDigest).textContent).not.toContain('No linked observation');
    expect(card(invoice(2).invoiceDigest).textContent).toContain('No linked observation');
    expect(card(invoice(2).invoiceDigest).textContent).not.toContain('Expired.');
    expect(screen.queryByRole('button', { name: 'Accept late payment for this invoice' })).toBeNull();
  });

  it('shows pending and unresolved candidates with a replacement warning and no accept action', async () => {
    const registered = { ...invoice(1), expiresAt: nowSeconds - 1 };
    await vault.registerInvoice(registered);
    const pending = { ...match(), receipt: 'pending' } as const;
    await open({ matches: [pending, { ...match(2), receipt: 'claimed' }] });
    expect(await screen.findByText(/Pending transfer evidence/)).toBeTruthy();
    expect(screen.getByText(/Unverified observation/)).toBeTruthy();
    expect(screen.getByText(/Check this payment evidence before issuing a replacement/)).toBeTruthy();
    expect(screen.queryByText(/No linked observation/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept late payment for this invoice' })).toBeNull();
  });

  it('shows a payment proposed for another invoice only on that invoice', async () => {
    const [claimed, open2] = [invoice(1), invoice(2)];
    await vault.registerInvoice(claimed);
    await vault.registerInvoice(open2);
    await vault.save({ ...recordFromVerifiedMatch(match(1), keyId), invoiceDigest: claimed.invoiceDigest });
    await open({ matches: [match(2)] });
    const card = (digest: string): HTMLElement => screen.getAllByText(digest).map((node) => node.closest('li.card'))
      .find((li): li is HTMLLIElement => li !== null && li.textContent?.includes('base units of') === true)!;
    await waitFor(() => expect(card(open2.invoiceDigest).textContent).toContain('Verified on-time transfer'));
    expect(card(claimed.invoiceDigest).textContent).toContain('Linked to a verified observation');
    expect(card(claimed.invoiceDigest).textContent).not.toContain('Verified on-time transfer');
  });

  it('refuses a previously final transfer when its evidence no longer rechecks', async () => {
    const payment = match();
    await vault.registerInvoice({ ...invoice(1), expiresAt: nowSeconds - 1 });
    await vault.observeInvoicePayments([recordFromVerifiedMatch(payment, keyId)]);
    const verifyLateEvidence = vi.fn(() => Promise.resolve(false));
    const user = await open({ matches: [payment], freshLateMatches: [payment], verifyLateEvidence });
    await user.click(screen.getByRole('button', { name: 'Accept late payment for this invoice' }));
    expect(await screen.findByText(/The RPC could not reverify this payment/)).toBeTruthy();
    expect(verifyLateEvidence).toHaveBeenCalledWith(payment);
    expect(screen.queryByRole('button', { name: 'Accept late payment for this invoice' })).toBeNull();
    expect(await vault.read()).toMatchObject([{ evidenceStatus: 'unverified-at-scan' }]);
    expect((await vault.read())[0]).not.toHaveProperty('invoiceDigest');
  });

  it('requires current complete scan evidence and keeps late acceptance distinct from reorg history', async () => {
    const registered = { ...invoice(1), expiresAt: nowSeconds - 1 };
    const payment = match();
    await vault.registerInvoice(registered);
    const user = await open({ matches: [payment], freshLateMatches: [payment], verifyLateEvidence: () => Promise.resolve(true) });
    expect((await screen.findAllByText('Verified late transfer — invoice decision pending')).length).toBeGreaterThan(0);
    expect((await vault.read()).length).toBe(0);
    await user.click(screen.getByRole('button', { name: 'Accept late payment for this invoice' }));
    expect(await screen.findByText('Verified late payment accepted by seller.')).toBeTruthy();
    await vault.invalidateFrom(payment.announcement.blockNumber, [], () => Promise.resolve(`0x${'f'.repeat(64)}`));
    expect(await screen.findByText(/Reorg invalidated earlier payment evidence/)).toBeTruthy();
    expect(screen.getByText(/Seller accepted this late payment at/)).toBeTruthy();
    expect(screen.queryByText('Verified late payment accepted by seller.')).toBeNull();
  });

  it('suppresses the scan-again prompt on a stored late record when acceptance is already offered (HD-9)', async () => {
    const payment = match();
    await vault.registerInvoice({ ...invoice(1), expiresAt: nowSeconds - 1 });
    await vault.observeInvoicePayments([recordFromVerifiedMatch(payment, keyId)]);
    await open({ matches: [payment], freshLateMatches: [payment], verifyLateEvidence: () => Promise.resolve(true) });
    expect(await screen.findAllByRole('button', { name: 'Accept late payment for this invoice' })).toHaveLength(1);
    expect(screen.queryByText('Scan this payment again with complete verification to make a decision.')).toBeNull();
  });

  it('keeps the scan-again prompt on a stored late record when no fresh late decision is offered (HD-9)', async () => {
    const payment = match();
    await vault.registerInvoice({ ...invoice(1), expiresAt: nowSeconds - 1 });
    await vault.observeInvoicePayments([recordFromVerifiedMatch(payment, keyId)]);
    await open({ matches: [], freshLateMatches: [], verifyLateEvidence: () => Promise.resolve(true) });
    expect(screen.queryByRole('button', { name: 'Accept late payment for this invoice' })).toBeNull();
    expect(await screen.findByText('Scan this payment again with complete verification to make a decision.')).toBeTruthy();
  });
});
