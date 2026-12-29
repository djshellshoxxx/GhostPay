import type { Locator, Page } from '@playwright/test';
import { invoiceDigest, parseFragment } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { formatEther, keccak256, toHex, type Address, type Hex } from 'viem';
import { verifyReceipt } from '../../src/lib/receipts';
import { acknowledgeBackupWaiver, openFresh } from '../helpers';
import { createPagesInvoice } from '../devnet/pages';
import { keysView, nav, receiptPanel, reviewToFinalCheck, scanMatches, sweepView } from '../devnet/ui';
import { VAULT_PASS, saveVault } from '../stealthExportFixtures';
import { reviewSweep } from '../sweep-review';
import { ACCOUNTS, FEE, FINALITY, NET, PRICE, expect, openDefect, test, type Chain, type MatrixNetwork, MatrixWallet, type Profile } from './fixtures';

/*
 * R cases: the payment a payer sent is not the transaction that ends up on the chain, or it leaves the chain after it
 * was included. Replacements are real same-nonce mempool replacements; reorgs are anvil_reorg on the case's own node.
 */

const AMOUNT = `${formatEther(NET)} ETH`;
const INCLUDED = 'Included in a canonical block. Waiting for the chain’s configured confirmation depth.';
const CONFIRMED = 'The RPC confirmed execution of this transaction.';
const NONCE_USED = 'Outcome unknown. The account has already used its nonce. Check the original transaction and any replacement in your wallet. Do not send again based on this status.';
const UNKNOWN = 'Outcome unknown. Keep tracking this attempt and check your wallet before retrying.';
const otherCall = (result: string): string => `The linked replacement runs a different call, for example a cancel. ${result} The original action did not run in this transaction; check your wallet before retrying.`;
const sameCall = (result: string): string => `Linked replacement transaction. ${result} Check its details in your wallet before retrying.`;
const PENDING_INVOICE = 'Pending transfer evidence. The payment has yet to reach the required confirmations.';
const LINKED_INVOICE = 'Linked to a verified observation.';
const INVALIDATED_INVOICE = 'Reorg invalidated earlier payment evidence. Verify again before relying on this invoice.';
const INVALIDATED_RECORD = 'Invalidated after a reorg; do not rely on this observation.';
const UNLINKED = 'No eligible linked observations to compare.';
const EQUAL = 'Linked total equals the expected net amount.';
const ONE_ETH = 1_000_000_000_000_000_000n;

// ---- seller side

interface Invoice { readonly link: string; readonly digest: string }

async function registeredInvoice(page: Page, site: string, description: string, register = true): Promise<Invoice> {
  const link = await createPagesInvoice(page, site, { description, register });
  const { invoice } = await parseFragment(new URL(link).hash);
  return { link, digest: `0x${bytesToHex(invoiceDigest(invoice))}` };
}

/** Fresh seller keys, kept in the encrypted browser vault so that a killed seller browser can load them again. */
async function openSeller(profile: Profile): Promise<Page> {
  const page = await profile.seller();
  await saveVault(page);
  return page;
}

/** The seller's browser after a crash: keys from the encrypted vault, then the ledger as it was left on disk. */
async function reopenSeller(profile: Profile): Promise<Page> {
  const page = await profile.tab();
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  await keysView(page).getByLabel('Vault passphrase').fill(VAULT_PASS);
  await keysView(page).getByRole('button', { name: 'Unlock saved vault' }).click();
  await expect(keysView(page).getByText('Encrypted vault unlocked. Seller keys are back in memory.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await acknowledgeBackupWaiver(page);
  await openScan(page);
  await unlockLedger(page);
  return page;
}

async function openScan(page: Page): Promise<void> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
}

async function scan(page: Page, resume: boolean): Promise<void> {
  await openScan(page);
  if (resume) await page.getByLabel('Resume from checkpoint').check();
  else {
    if (await page.getByLabel('Resume from checkpoint').count() > 0) await page.getByLabel('Resume from checkpoint').uncheck();
    await page.getByLabel('Start block').fill('0');
  }
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/^Finished\./)).toBeVisible({ timeout: 60_000 });
}

const ledger = (page: Page): Locator => page.locator('section[aria-labelledby="ledger-heading"]');
const records = (page: Page): Locator => ledger(page).locator('li.card').filter({ hasText: 'Recipient: ' });
const invoiceCard = (page: Page, invoice: Invoice): Locator => ledger(page).locator('li.card')
  .filter({ has: page.getByRole('button', { name: 'Remove registration' }) }).filter({ hasText: invoice.digest });

async function unlockLedger(page: Page): Promise<void> {
  await ledger(page).getByRole('button', { name: 'Unlock encrypted reconciliation vault' }).click();
  await expect(ledger(page).getByRole('button', { name: 'Lock reconciliation vault' })).toBeVisible({ timeout: 30_000 });
}

async function expectPendingRow(page: Page, block: number): Promise<void> {
  await expect(page.getByText(/^Finished\./)).toContainText(' 1 payments found');
  await expect(scanMatches(page)).toHaveCount(1);
  await expect(scanMatches(page)).toContainText(`Claimed, not confirmed: ${AMOUNT} in block ${String(block)} - waiting for enough confirmations.`);
  await expect(receiptPanel(page)).toHaveCount(0);
}

async function expectVerifiedRow(page: Page, block: number, stealth: Address): Promise<void> {
  await expect(page.getByText(/^Finished\./)).toContainText(' 1 payments found');
  await expect(scanMatches(page)).toHaveCount(1);
  await expect(scanMatches(page)).toContainText(`${AMOUNT} in block ${String(block)}`);
  await expect(scanMatches(page)).toContainText(stealth);
  await expect(scanMatches(page)).not.toContainText(/not confirmed|waiting for enough confirmations/);
}

/** The scan found nothing that could be taken for this invoice's payment, now or in the ledger. */
async function expectNoPayment(page: Page): Promise<void> {
  await expect(page.getByText(/^Finished\./)).toContainText(' 0 payments found');
  await expect(scanMatches(page)).toHaveCount(0);
  await expect(page.getByText('No payments found yet.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Sweep this payment/ })).toHaveCount(0);
  await expect(receiptPanel(page)).toHaveCount(0);
}

async function expectOpen(page: Page, invoice: Invoice): Promise<void> {
  await expect(invoiceCard(page, invoice)).toContainText('No linked observation.');
  await expect(invoiceCard(page, invoice)).toContainText(UNLINKED);
}

/** The payment of this record left the chain: the record stays as history and credits nothing. */
async function expectInvalidated(page: Page, record: Locator, invoice: Invoice): Promise<void> {
  await expect(record).toContainText(INVALIDATED_RECORD);
  await expect(record).not.toContainText('Router-verified when scanned');
  await expect(invoiceCard(page, invoice)).toContainText(INVALIDATED_INVOICE);
}

/** Two open invoices of the same amount: GhostPay refuses to guess, the seller names the invoice. */
async function linkByDigest(page: Page, invoice: Invoice, other: Invoice): Promise<void> {
  const ambiguous = 'Possible payment. The evidence does not establish a unique invoice match.';
  for (const each of [invoice, other]) {
    await expect(invoiceCard(page, each)).toContainText(ambiguous);
    await expect(invoiceCard(page, each)).not.toContainText(LINKED_INVOICE);
  }
  await expect(ledger(page).getByRole('button', { name: 'Confirm proposed invoice match' })).toHaveCount(0);
  await ledger(page).getByLabel('Invoice digest (optional, manual link)').fill(invoice.digest);
  await ledger(page).getByRole('button', { name: 'Add verified payment to ledger' }).click();
  await expectLinkedOnce(page, invoice);
  await expect(invoiceCard(page, other)).not.toContainText(LINKED_INVOICE);
  await expect(invoiceCard(page, other)).not.toContainText(EQUAL);
}

/** The seller's own decision; nothing is linked before it. */
async function confirmMatch(page: Page, invoice: Invoice): Promise<void> {
  const card = invoiceCard(page, invoice);
  await expect(card).toContainText('Verified on-time transfer — invoice link pending.');
  await expect(card).not.toContainText(LINKED_INVOICE);
  await ledger(page).getByRole('button', { name: 'Confirm proposed invoice match' }).first().click();
  await expectLinkedOnce(page, invoice);
}

async function expectLinkedOnce(page: Page, invoice: Invoice): Promise<void> {
  const card = invoiceCard(page, invoice);
  await expect(card).toContainText(LINKED_INVOICE, { timeout: 30_000 });
  await expect(card).toContainText(EQUAL);
  await expect(card).toContainText(`Linked observation total: ${String(NET)} of ${String(NET)} base units.`);
  await expect(card).toContainText('Distinct linked observations: 1.');
}

/** Binds the scanned payment to the invoice and signs; the lean build allows nothing else. */
async function signReceipt(page: Page, invoice: Invoice): Promise<unknown> {
  const panel = receiptPanel(page);
  await panel.getByLabel('Signed invoice link or fragment').fill(invoice.link);
  await panel.getByLabel('I consent to opening this invoice locally to bind the receipt.').check();
  await panel.getByRole('button', { name: 'Validate invoice for receipt' }).click();
  await panel.getByLabel('I consent to signing these invoice and payment facts.').check();
  await panel.getByRole('button', { name: /^Sign receipt\b/ }).click();
  const receipt: unknown = JSON.parse(await panel.getByLabel('Signed receipt JSON').inputValue());
  expect(verifyReceipt(receipt)).toBe(true);
  return receipt;
}

/** The scanned payment opened for a direct sweep to the seller's own wallet; nothing is reviewed or signed yet. */
async function openSweep(page: Page): Promise<void> {
  await scanMatches(page).getByRole('button', { name: 'Sweep this payment' }).click();
  await sweepView(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await sweepView(page).getByLabel(/Directly/).check();
  await sweepView(page).getByLabel('Destination address (your own wallet)').fill(ACCOUNTS.destination);
  await sweepView(page).getByLabel('Vault passphrase (required for each sweep action)').fill(VAULT_PASS);
}

/** Sweeps the scanned payment and checks every wei of it on chain. */
async function sweepExactly(chain: Chain, net: MatrixNetwork, page: Page, stealth: Address): Promise<void> {
  const before = await chain.balance(ACCOUNTS.destination);
  await openSweep(page);
  const review = await reviewSweep(sweepView(page), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
  await review.sign.click();
  await expect.poll(() => net.sentRaw.length, { timeout: 60_000 }).toBe(1);
  const hash = keccak256(net.sentRaw[0]!);
  await expect.poll(async () => (await chain.receipt(hash))?.status, { timeout: 30_000 }).toBe('0x1');
  expect(await chain.nonce(stealth)).toBe(1);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(before + review.net);
  expect(await chain.balance(stealth)).toBe(NET - review.net - await chain.gasOf(hash));
  expect(net.withheldRaw).toEqual([]);
}

// ---- payer side

interface JournalEntry { readonly status: string; readonly hash?: string; readonly nonce?: number; readonly replacements?: readonly string[] }

/** The attempt record as IndexedDB committed it: localStorage alone may still be in memory when the process dies. */
function committedJournal(page: Page): Promise<readonly JournalEntry[]> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('ghostpay-wallet-attempt-journal');
      r.onsuccess = () => { resolve(r.result); };
      r.onerror = () => { reject(new Error('open failed')); };
    });
    try {
      return await new Promise<JournalEntry[]>((resolve, reject) => {
        const get = db.transaction('journal', 'readonly').objectStore('journal').get('snapshot');
        get.onsuccess = () => { resolve(JSON.parse(typeof get.result === 'string' ? get.result : '[]') as JournalEntry[]); };
        get.onerror = () => { reject(new Error('read failed')); };
      });
    } finally {
      db.close();
    }
  });
}

interface SentTx { readonly hash: Hex; readonly from: Address; readonly to: Address; readonly input: Hex; readonly value: Hex; readonly nonce: Hex; readonly gasPrice?: Hex; readonly maxFeePerGas?: Hex; readonly blockNumber: Hex | null }
const txOf = (chain: Chain, hash: Hex): Promise<SentTx | null> => chain.call<SentTx | null>('eth_getTransactionByHash', [hash]);

/** The payer sends through the checkout while no block is mined: broadcast, unconfirmed, and committed in the journal. */
async function sendUnmined(chain: Chain, page: Page, wallet: MatrixWallet, invoice: Invoice): Promise<SentTx> {
  await openFresh(page, invoice.link);
  await reviewToFinalCheck(page, chain.state.router, wallet.name);
  await chain.automine(false);
  await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect.poll(() => wallet.hashes.length).toBe(1);
  await expect(page.getByRole('status').filter({ hasText: 'Waiting for inclusion…' })).toBeVisible();
  const tx = await txOf(chain, wallet.hashes[0]!);
  if (tx === null) throw new Error('Expected the payment in the mempool.');
  expect(tx.blockNumber).toBeNull();
  await expect.poll(() => committedJournal(page)).toMatchObject([{ status: 'submitted', hash: tx.hash, nonce: Number(tx.nonce) }]);
  return tx;
}

/** The payer pays an invoice through the checkout and sees it included. */
async function pay(chain: Chain, page: Page, wallet: MatrixWallet, invoice: Invoice): Promise<{ readonly hash: Hex; readonly block: number }> {
  const sends = wallet.sends.length;
  await openFresh(page, invoice.link);
  await reviewToFinalCheck(page, chain.state.router, wallet.name);
  await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect.poll(() => wallet.hashes.length).toBe(sends + 1);
  if (!await chain.call<boolean>('anvil_getAutomine')) {
    await chain.mine(1);
    await chain.automine(true);
  }
  const hash = wallet.hashes[sends]!;
  await expect.poll(async () => (await chain.receipt(hash))?.status).toBe('0x1');
  const block = Number((await chain.mined(hash)).blockNumber);
  await expect(page.getByText(`Status: included in block ${String(block)} (not necessarily final yet).`, { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await committedJournal(page)).at(-1)).toMatchObject({ status: 'submitted', hash });
  return { hash, block };
}

const attempts = (page: Page): Locator => page.getByRole('region', { name: 'Wallet attempt journal' }).getByRole('listitem');

/** What a wallet's speed-up or cancel button does: another transaction with the same nonce and a higher fee. */
async function replaceInMempool(chain: Chain, original: SentTx, call: { readonly to: Address; readonly data: Hex; readonly value: Hex }): Promise<Hex> {
  const fee = (BigInt(original.maxFeePerGas ?? original.gasPrice ?? '0x0') + 20_000_000_000n) * 2n;
  const hash = await chain.call<Hex>('eth_sendTransaction', [{ ...call, from: original.from, nonce: original.nonce, gasPrice: toHex(fee) }]);
  expect(hash).not.toBe(original.hash);
  await chain.mine(1);
  await chain.automine(true);
  expect((await chain.mined(hash)).status).toBe('0x1');
  expect(await chain.receipt(original.hash)).toBeNull();
  expect(await chain.nonce(original.from)).toBe(Number(original.nonce) + 1);
  expect(await chain.pendingNonce(original.from)).toBe(Number(original.nonce) + 1);
  return hash;
}

/** Wallet history on the Pay view, as a payer finds it after reopening the browser. */
async function openHistory(page: Page, wallet: MatrixWallet, hash: Hex): Promise<Locator> {
  await nav(page).getByRole('button', { name: 'Pay', exact: true }).click();
  const history = page.getByRole('region', { name: 'Wallet attempt journal' });
  await history.getByLabel('Network for wallet history').selectOption('84532');
  await history.getByRole('button', { name: 'Find wallet for history' }).click();
  await history.getByRole('button', { name: `Connect ${wallet.name}`, exact: true }).click();
  await expect(attempts(page)).toHaveCount(1);
  await expect(attempts(page)).toContainText(hash);
  return attempts(page);
}

async function checkStatus(row: Locator, expected: string): Promise<void> {
  await row.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(row.getByRole('status')).toHaveText(expected);
}

async function linkReplacement(row: Locator, hash: Hex): Promise<void> {
  if (!await row.getByLabel('Replacement transaction hash').isVisible()) await row.getByText('Link a replacement transaction', { exact: true }).click();
  await row.getByLabel('Replacement transaction hash').fill(hash);
  await row.getByRole('button', { name: 'Verify and link' }).click();
}

/** The same invoice again from the same profile: refused before the wallet is asked. */
async function expectSecondSendRefused(chain: Chain, page: Page, wallet: MatrixWallet, invoice: Invoice): Promise<void> {
  const sends = wallet.sends.length;
  await openFresh(page, invoice.link);
  await reviewToFinalCheck(page, chain.state.router, wallet.name);
  await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect(page.getByText('A previous wallet attempt for this action already exists in this browser profile. Check its outcome. Clearing a payment does not permit a second send.')).toBeVisible();
  expect(wallet.sends).toHaveLength(sends);
}

/**
 * A node loaded from the saved state continues that state's clock, so its blocks are as old as the state file. Invoice
 * matching compares block time with the invoice's creation time, as on a live chain, so the node gets the real time.
 * anvil_reorg falls back to the time of the last block that stays, hence one block with the real time under every case.
 */
async function syncClock(chain: Chain): Promise<void> {
  await chain.call('evm_setTime', [Math.floor(Date.now() / 1000)]);
  await chain.mine(1);
}

/** Takes the last blocks, from `block` up, off the chain; `include` puts signed transactions into the new ones. */
async function reorgFrom(chain: Chain, block: number, include: readonly (readonly [Hex, number])[] = []): Promise<void> {
  const head = await chain.head();
  const hashAt = async (): Promise<string> => (await chain.call<{ hash: string }>('eth_getBlockByNumber', [toHex(block), false])).hash;
  const orphaned = await hashAt();
  await chain.reorg(head - block + 1, include);
  expect(await chain.head()).toBe(head);
  expect(await hashAt()).not.toBe(orphaned);
}

const balances = async (chain: Chain, addresses: readonly Address[]): Promise<readonly bigint[]> => Promise.all(addresses.map((a) => chain.balance(a)));

test('[R1] speed-up mined while the payer browser was dead: the payer finds it by its new hash, the seller is credited once for the replacement', async ({ matrix }) => {
  const { chain, site } = matrix;
  await syncClock(chain);
  const seller = await openSeller(matrix.profile('seller'));
  const invoice = await registeredInvoice(seller, site, 'speed-up');
  const payer = matrix.profile('payer');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const [payerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient]);

  const original = await sendUnmined(chain, await payer.tab(wallet), wallet, invoice);
  await payer.kill();
  const replacement = await replaceInMempool(chain, original, { to: original.to, data: original.input, value: original.value });
  const block = Number((await chain.mined(replacement)).blockNumber);

  const wallet2 = matrix.wallet(ACCOUNTS.payer);
  const page = await payer.tab(wallet2);
  const row = await openHistory(page, wallet2, original.hash);
  await checkStatus(row, NONCE_USED);
  await linkReplacement(row, replacement);
  await expect(row.getByRole('status')).toHaveText(sameCall(INCLUDED));
  await expect(row.getByText(replacement, { exact: true })).toBeVisible();
  await expect.poll(() => committedJournal(page)).toMatchObject([{ status: 'submitted', hash: original.hash, replacements: [replacement] }]);

  const [payment, ...others] = await chain.payments();
  expect(others).toEqual([]);
  expect(payment).toMatchObject({ hash: replacement, net: NET, from: ACCOUNTS.payer });
  const stealth = payment!.stealth;

  await scan(seller, false);
  await expectPendingRow(seller, block);
  await unlockLedger(seller);
  await expect(records(seller)).toHaveCount(1);
  await expect(records(seller)).toContainText(replacement);
  await expect(invoiceCard(seller, invoice)).toContainText(PENDING_INVOICE);
  await expect(invoiceCard(seller, invoice)).not.toContainText(EQUAL);

  await chain.mine(FINALITY);
  await scan(seller, true);
  await expectVerifiedRow(seller, block, stealth);
  await confirmMatch(seller, invoice);
  await expect(records(seller)).toHaveCount(1);
  await expect(ledger(seller)).not.toContainText(original.hash);
  expect(await signReceipt(seller, invoice)).toMatchObject({ invoiceDigest: invoice.digest, txHash: replacement, stealthAddress: stealth.toLowerCase(), amountMinorUnits: String(NET) });

  await checkStatus(row, sameCall(CONFIRMED));
  await expectSecondSendRefused(chain, page, wallet2, invoice);
  expect(wallet.sends).toHaveLength(1);
  expect(await chain.payments()).toHaveLength(1);
  expect(await balances(chain, [ACCOUNTS.payer, stealth, chain.state.feeRecipient]))
    .toEqual([payerBefore! - PRICE - await chain.gasOf(replacement), NET, feeBefore! + FEE]);
});

test('[R1b] speed-up mined while the checkout tab stays open: the tab never calls the lost original included, and the new hash can be linked in that same tab', async ({ matrix }) => {
  const { chain, site } = matrix;
  await syncClock(chain);
  const invoice = await registeredInvoice(await matrix.profile('seller').seller(), site, 'speed-up in an open tab');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const page = await matrix.profile('payer').tab(wallet);
  const [payerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient]);

  const original = await sendUnmined(chain, page, wallet, invoice);
  const replacement = await replaceInMempool(chain, original, { to: original.to, data: original.input, value: original.value });
  await expect(page.getByText('Status: not yet confirmed (included is not the same as final).', { exact: true })).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText(/^Status: included in block/)).toHaveCount(0);

  await checkStatus(attempts(page), NONCE_USED);
  await linkReplacement(attempts(page), replacement);
  await expect(attempts(page).getByRole('status')).toHaveText(sameCall(INCLUDED));
  await expect(page.getByText(/^Status: included in block/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send payment in my wallet' })).toHaveCount(0);
  await expect.poll(() => committedJournal(page)).toMatchObject([{ status: 'submitted', hash: original.hash, replacements: [replacement] }]);

  expect(wallet.sends).toHaveLength(1);
  const payments = await chain.payments();
  expect(payments).toMatchObject([{ hash: replacement, net: NET, from: ACCOUNTS.payer }]);
  expect(await balances(chain, [ACCOUNTS.payer, payments[0]!.stealth, chain.state.feeRecipient]))
    .toEqual([payerBefore! - PRICE - await chain.gasOf(replacement), NET, feeBefore! + FEE]);
});

test('[R2] cancellation mined while the payer browser was dead: nobody sees a payment, and the same browser then pays a new invoice exactly once', async ({ matrix }) => {
  const { chain, site } = matrix;
  await syncClock(chain);
  const seller = await matrix.profile('seller').seller();
  const cancelled = await registeredInvoice(seller, site, 'cancelled payment');
  const payer = matrix.profile('payer');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const [payerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient]);

  const original = await sendUnmined(chain, await payer.tab(wallet), wallet, cancelled);
  await payer.kill();
  const cancel = await replaceInMempool(chain, original, { to: ACCOUNTS.payer, data: '0x', value: '0x0' });

  const wallet2 = matrix.wallet(ACCOUNTS.payer);
  const page = await payer.tab(wallet2);
  const row = await openHistory(page, wallet2, original.hash);
  await checkStatus(row, NONCE_USED);
  await linkReplacement(row, cancel);
  await expect(row.getByRole('status')).toHaveText(otherCall(INCLUDED));

  await scan(seller, false);
  await expectNoPayment(seller);
  await unlockLedger(seller);
  await expect(records(seller)).toHaveCount(0);
  await expectOpen(seller, cancelled);
  await chain.mine(FINALITY);
  await checkStatus(row, otherCall(CONFIRMED));
  await scan(seller, false);
  await expectNoPayment(seller);
  await expectOpen(seller, cancelled);
  expect(await chain.payments()).toEqual([]);
  expect(await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient])).toEqual([payerBefore! - await chain.gasOf(cancel), feeBefore]);
  await expectSecondSendRefused(chain, page, wallet2, cancelled);

  const fresh = await registeredInvoice(seller, site, 'invoice after the cancellation');
  const { hash, block } = await pay(chain, page, wallet2, fresh);
  await chain.mine(FINALITY);
  const payments = await chain.payments();
  expect(payments).toMatchObject([{ hash, net: NET, from: ACCOUNTS.payer }]);
  const stealth = payments[0]!.stealth;
  await scan(seller, false);
  await expectVerifiedRow(seller, block, stealth);
  await unlockLedger(seller);
  await linkByDigest(seller, fresh, cancelled);

  expect(wallet.sends).toHaveLength(1);
  expect(wallet2.sends).toHaveLength(1);
  expect(await balances(chain, [ACCOUNTS.payer, stealth, chain.state.feeRecipient]))
    .toEqual([payerBefore! - await chain.gasOf(cancel) - PRICE - await chain.gasOf(hash), NET, feeBefore! + FEE]);
});

test('[R3] an unrelated transfer took the nonce of the payment: only the real replacement can be linked, the invoice stays open and is then paid once', async ({ matrix }) => {
  const { chain, site } = matrix;
  await syncClock(chain);
  const seller = await matrix.profile('seller').seller();
  const invoice = await registeredInvoice(seller, site, 'displaced payment');
  const payer = matrix.profile('payer');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const [payerBefore, strangerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, ACCOUNTS.stranger, chain.state.feeRecipient]);

  const original = await sendUnmined(chain, await payer.tab(wallet), wallet, invoice);
  await payer.kill();
  const transfer = await replaceInMempool(chain, original, { to: ACCOUNTS.stranger, data: '0x', value: toHex(ONE_ETH) });
  const next = await chain.call<Hex>('eth_sendTransaction', [{ from: ACCOUNTS.payer, to: ACCOUNTS.stranger, value: '0x1' }]);
  await expect.poll(async () => (await chain.receipt(next))?.status).toBe('0x1');

  const wallet2 = matrix.wallet(ACCOUNTS.payer);
  const page = await payer.tab(wallet2);
  const row = await openHistory(page, wallet2, original.hash);
  await checkStatus(row, NONCE_USED);
  await linkReplacement(row, next);
  await expect(row).toContainText('This transaction is not a replacement of the recorded one: a replacement comes from the same account, with the same nonce, on the same network. It was not linked.');
  await expect(row.getByRole('status')).toHaveCount(0);
  expect((await committedJournal(page))[0]).not.toHaveProperty('replacements');
  await linkReplacement(row, transfer);
  await expect(row.getByRole('status')).toHaveText(otherCall(INCLUDED));
  await expect.poll(() => committedJournal(page)).toMatchObject([{ status: 'submitted', hash: original.hash, replacements: [transfer] }]);
  await expectSecondSendRefused(chain, page, wallet2, invoice);

  await scan(seller, false);
  await expectNoPayment(seller);
  await unlockLedger(seller);
  await expect(records(seller)).toHaveCount(0);
  await expectOpen(seller, invoice);
  expect(await chain.payments()).toEqual([]);
  const spent = ONE_ETH + 1n + await chain.gasOf(transfer) + await chain.gasOf(next);
  expect(await balances(chain, [ACCOUNTS.payer, ACCOUNTS.stranger, chain.state.feeRecipient])).toEqual([payerBefore! - spent, strangerBefore! + ONE_ETH + 1n, feeBefore]);

  // The original can never be mined now, so the invoice is safe to pay from a browser without this record.
  const wallet3 = matrix.wallet(ACCOUNTS.payer);
  const { hash, block } = await pay(chain, await matrix.profile('payer-other-browser').tab(wallet3), wallet3, invoice);
  await chain.mine(FINALITY);
  const payments = await chain.payments();
  expect(payments).toMatchObject([{ hash, net: NET, from: ACCOUNTS.payer }]);
  const stealth = payments[0]!.stealth;
  await scan(seller, false);
  await expectVerifiedRow(seller, block, stealth);
  await confirmMatch(seller, invoice);
  expect([wallet.sends.length, wallet2.sends.length, wallet3.sends.length]).toEqual([1, 0, 1]);
  expect(await balances(chain, [ACCOUNTS.payer, stealth, chain.state.feeRecipient])).toEqual([payerBefore! - spent - PRICE - await chain.gasOf(hash), NET, feeBefore! + FEE]);
});

/** A wallet that reuses the nonce of a stuck transaction with a higher fee, as its "replace" option does. */
class ReplacingWallet extends MatrixWallet {
  replacing: { readonly nonce: Hex; readonly gasPrice: Hex } | undefined;
  override handle(method: string, params: unknown[]): ReturnType<MatrixWallet['handle']> {
    if (method !== 'eth_sendTransaction' || this.replacing === undefined) return super.handle(method, params);
    return super.handle(method, [{ ...(params[0] as object), ...this.replacing }]);
  }
}

test('[R3b] the payment of another invoice took the nonce: only that invoice is credited, the displaced one stays open for both sides', async ({ matrix }) => {
  const { chain, site } = matrix;
  await syncClock(chain);
  const seller = await matrix.profile('seller').seller();
  const displaced = await registeredInvoice(seller, site, 'displaced invoice');
  const paid = await registeredInvoice(seller, site, 'invoice that was paid');
  const wallet = new ReplacingWallet(chain, ACCOUNTS.payer);
  const page = await matrix.profile('payer').tab(wallet);
  const [payerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient]);

  const original = await sendUnmined(chain, page, wallet, displaced);
  wallet.replacing = { nonce: original.nonce, gasPrice: toHex((BigInt(original.maxFeePerGas ?? original.gasPrice ?? '0x0') + 20_000_000_000n) * 2n) };
  const { hash, block } = await pay(chain, page, wallet, paid);
  expect(await chain.receipt(original.hash)).toBeNull();
  expect(await chain.nonce(ACCOUNTS.payer)).toBe(Number(original.nonce) + 1);

  await expect(attempts(page)).toHaveCount(2);
  const lost = attempts(page).filter({ hasText: original.hash });
  await checkStatus(attempts(page).filter({ hasText: hash }), INCLUDED);
  await checkStatus(lost, NONCE_USED);
  await linkReplacement(lost, hash);
  await expect(lost.getByRole('status')).toHaveText(otherCall(INCLUDED));

  await chain.mine(FINALITY);
  await checkStatus(lost, otherCall(CONFIRMED));
  const payments = await chain.payments();
  expect(payments).toMatchObject([{ hash, net: NET, from: ACCOUNTS.payer }]);
  const stealth = payments[0]!.stealth;
  await scan(seller, false);
  await expectVerifiedRow(seller, block, stealth);
  await unlockLedger(seller);
  // Both invoices ask for the same amount, so only the signed link or the seller can tell them apart.
  await linkByDigest(seller, paid, displaced);
  await expectOpen(seller, displaced);
  await expect(records(seller)).toHaveCount(1);
  await expectSecondSendRefused(chain, page, wallet, displaced);
  expect(wallet.sends).toHaveLength(2);
  expect(await balances(chain, [ACCOUNTS.payer, stealth, chain.state.feeRecipient])).toEqual([payerBefore! - PRICE - await chain.gasOf(hash), NET, feeBefore! + FEE]);
});

/** The checkout tab that sent the payment stays open: does it still say "included" after its own status check found nothing? */
async function reportStaleCheckout(page: Page): Promise<void> {
  openDefect('HD-6', 'the open checkout tab still says that a reorged payment is included in its old block',
    await page.getByText(/^Status: included in block/).count() > 0);
}

test('[R4a] payment reorged out before it was final: the saved attempt and the seller ledger withdraw it, and a new invoice paid with the freed nonce makes the old payment impossible', async ({ matrix }) => {
  const { chain, site } = matrix;
  await syncClock(chain);
  const sellerProfile = matrix.profile('seller');
  let seller = await openSeller(sellerProfile);
  const invoice = await registeredInvoice(seller, site, 'reorged before final');
  const payer = matrix.profile('payer');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  let page = await payer.tab(wallet);
  const [payerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient]);
  const nonce = await chain.nonce(ACCOUNTS.payer);

  const { hash, block } = await pay(chain, page, wallet, invoice);
  const stealth = (await chain.payments())[0]!.stealth;
  await checkStatus(attempts(page), INCLUDED);
  await scan(seller, false);
  await expectPendingRow(seller, block);
  await unlockLedger(seller);
  await expect(records(seller)).toHaveCount(1);
  await expect(invoiceCard(seller, invoice)).toContainText(PENDING_INVOICE);

  const raw = await chain.rawTx(hash);
  await chain.mine(2);
  await reorgFrom(chain, block);
  // anvil drops an orphaned transaction: it is in no block and not in the pool, and later blocks do not bring it back.
  expect(await chain.receipt(hash)).toBeNull();
  expect(await chain.tx(hash)).toBeNull();
  expect(await chain.call('txpool_status')).toEqual({ pending: '0x0', queued: '0x0' });
  await chain.mine(1);
  expect(await chain.payments()).toEqual([]);
  expect(await chain.pendingNonce(ACCOUNTS.payer)).toBe(nonce);
  expect(await balances(chain, [ACCOUNTS.payer, stealth, chain.state.feeRecipient])).toEqual([payerBefore, 0n, feeBefore]);

  await checkStatus(attempts(page), UNKNOWN);
  await reportStaleCheckout(page);
  const journal = await committedJournal(page);
  await payer.kill();
  const wallet2 = matrix.wallet(ACCOUNTS.payer);
  page = await payer.tab(wallet2);
  expect(await committedJournal(page)).toEqual(journal);
  await checkStatus(await openHistory(page, wallet2, hash), UNKNOWN);
  await expectSecondSendRefused(chain, page, wallet2, invoice);

  for (const resume of [true, false]) {
    await scan(seller, resume);
    await expectNoPayment(seller);
    await expect(records(seller)).toHaveCount(1);
    await expectInvalidated(seller, records(seller), invoice);
  }
  await sellerProfile.kill();
  seller = await reopenSeller(sellerProfile);
  await expectInvalidated(seller, records(seller), invoice);
  await scan(seller, true);
  await expectNoPayment(seller);
  await expect(invoiceCard(seller, invoice)).not.toContainText(EQUAL);

  const fresh = await registeredInvoice(seller, site, 'invoice after the reorg');
  const second = await pay(chain, page, wallet2, fresh);
  expect(await chain.nonce(ACCOUNTS.payer)).toBe(nonce + 1);
  await expect(chain.call('eth_sendRawTransaction', [raw])).rejects.toThrow(/nonce too low/);
  await checkStatus(attempts(page).filter({ hasText: hash }), NONCE_USED);
  await chain.mine(FINALITY);
  const payments = await chain.payments();
  expect(payments).toMatchObject([{ hash: second.hash, net: NET, from: ACCOUNTS.payer }]);
  await scan(seller, true);
  await expectVerifiedRow(seller, second.block, payments[0]!.stealth);
  await unlockLedger(seller);
  await linkByDigest(seller, fresh, invoice);
  expect([wallet.sends.length, wallet2.sends.length]).toEqual([1, 1]);
  expect(await balances(chain, [ACCOUNTS.payer, stealth, payments[0]!.stealth, chain.state.feeRecipient]))
    .toEqual([payerBefore! - PRICE - await chain.gasOf(second.hash), 0n, NET, feeBefore! + FEE]);
});

test('[R4b] final payment, linked and with a signed receipt, reorged out for good: nothing credits it any more, it cannot be swept, and a new payment of the same invoice counts once', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  await syncClock(chain);
  const sellerProfile = matrix.profile('seller');
  let seller = await openSeller(sellerProfile);
  const invoice = await registeredInvoice(seller, site, 'reorged after final');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const page = await matrix.profile('payer').tab(wallet);
  const [payerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient]);

  const { hash, block } = await pay(chain, page, wallet, invoice);
  await chain.mine(FINALITY + 5);
  const lost = (await chain.payments())[0]!.stealth;
  await checkStatus(attempts(page), CONFIRMED);
  await scan(seller, false);
  await expectVerifiedRow(seller, block, lost);
  await unlockLedger(seller);
  await confirmMatch(seller, invoice);
  const receipt = await signReceipt(seller, invoice);
  expect(receipt).toMatchObject({ invoiceDigest: invoice.digest, txHash: hash });
  await receiptPanel(seller).getByRole('button', { name: 'Archive in encrypted vault' }).click();
  await expect(receiptPanel(seller).getByRole('button', { name: 'Receipt archived' })).toBeVisible({ timeout: 30_000 });
  await openSweep(seller);
  await expect(sweepView(seller)).toContainText(AMOUNT);

  const raw = await chain.rawTx(hash);
  await reorgFrom(chain, block);
  expect(await chain.payments()).toEqual([]);
  expect(await balances(chain, [ACCOUNTS.payer, lost, chain.state.feeRecipient])).toEqual([payerBefore, 0n, feeBefore]);

  // The sweep view still shows the payment it was opened for; preparing the transfer reads the chain again and stops.
  await sweepView(seller).getByRole('button', { name: 'Review direct sweep', exact: true }).click();
  await expect(sweepView(seller).getByText('Your RPC returned an unexpected balance.', { exact: false })).toBeVisible({ timeout: 30_000 });
  await expect(sweepView(seller).getByRole('button', { name: 'Sign and broadcast directly', exact: true })).toBeDisabled();
  await sweepView(seller).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(sweepView(seller).getByText('0 ETH', { exact: true })).toBeVisible();
  await expect(sweepView(seller).getByRole('button', { name: 'Review direct sweep', exact: true })).toBeDisabled();
  expect([net.sentRaw, net.withheldRaw]).toEqual([[], []]);
  await checkStatus(attempts(page), UNKNOWN);
  await reportStaleCheckout(page);
  await expectSecondSendRefused(chain, page, wallet, invoice);

  await scan(seller, true);
  await expectNoPayment(seller);
  await unlockLedger(seller);
  const expectWithdrawn = async (): Promise<void> => {
    await expect(records(seller)).toHaveCount(1);
    await expectInvalidated(seller, records(seller), invoice);
    await expect(invoiceCard(seller, invoice)).not.toContainText(LINKED_INVOICE);
    await expect(invoiceCard(seller, invoice)).not.toContainText(EQUAL);
  };
  await expectWithdrawn();
  await sellerProfile.kill();
  seller = await reopenSeller(sellerProfile);
  await expectWithdrawn();
  for (const resume of [true, false]) {
    await scan(seller, resume);
    await expectNoPayment(seller);
    await expectWithdrawn();
  }

  const wallet2 = matrix.wallet(ACCOUNTS.payer);
  const second = await pay(chain, await matrix.profile('payer-other-browser').tab(wallet2), wallet2, invoice);
  // Same account, same freed nonce: the orphaned payment can no longer come back next to this one.
  await expect(chain.call('eth_sendRawTransaction', [raw])).rejects.toThrow(/nonce too low/);
  await chain.mine(FINALITY);
  const payments = await chain.payments();
  expect(payments).toMatchObject([{ hash: second.hash, net: NET, from: ACCOUNTS.payer }]);
  const stealth = payments[0]!.stealth;
  await scan(seller, true);
  await expectVerifiedRow(seller, second.block, stealth);
  await confirmMatch(seller, invoice);
  await expect(records(seller)).toHaveCount(2);
  await expectInvalidated(seller, records(seller).filter({ hasText: hash }), invoice);
  expect([wallet.sends.length, wallet2.sends.length]).toEqual([1, 1]);
  expect([net.sentRaw, net.withheldRaw]).toEqual([[], []]);
  expect(await balances(chain, [ACCOUNTS.payer, lost, stealth, chain.state.feeRecipient]))
    .toEqual([payerBefore! - PRICE - await chain.gasOf(second.hash), 0n, NET, feeBefore! + FEE]);
});

test('[R4c] payment saved to the ledger without a registered invoice, then reorged out at exactly the final depth: the rescan marks the saved record invalid', async ({ matrix }) => {
  const { chain, site } = matrix;
  await syncClock(chain);
  const seller = await matrix.profile('seller').seller();
  const invoice = await registeredInvoice(seller, site, 'not registered', false);
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const page = await matrix.profile('payer').tab(wallet);
  const [payerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient]);

  const { hash, block } = await pay(chain, page, wallet, invoice);
  await chain.mine(FINALITY - 1);
  expect(await chain.head() - block + 1).toBe(FINALITY);
  const stealth = (await chain.payments())[0]!.stealth;
  await scan(seller, false);
  await expectVerifiedRow(seller, block, stealth);
  await unlockLedger(seller);
  await ledger(seller).getByRole('button', { name: 'Add verified payment to ledger' }).click();
  await expect(records(seller)).toHaveCount(1);
  await expect(records(seller)).toContainText(hash);

  await reorgFrom(chain, block);
  expect(await chain.payments()).toEqual([]);
  expect(await balances(chain, [ACCOUNTS.payer, stealth, chain.state.feeRecipient])).toEqual([payerBefore, 0n, feeBefore]);
  await scan(seller, true);
  await expectNoPayment(seller);
  await expect(records(seller)).toHaveCount(1);
  await expect(records(seller)).toContainText(INVALIDATED_RECORD);
  await expect(records(seller)).not.toContainText('Router-verified when scanned');
});

test('[R5a] payment moved to a later block by a reorg before it was final: one payment, confirmations count from the new block, and it is swept once', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  await syncClock(chain);
  const sellerProfile = matrix.profile('seller');
  let seller = await openSeller(sellerProfile);
  const invoice = await registeredInvoice(seller, site, 'moved by a reorg');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const page = await matrix.profile('payer').tab(wallet);
  const [payerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient]);

  const { hash, block } = await pay(chain, page, wallet, invoice);
  const [first] = await chain.payments();
  await chain.mine(3);
  await checkStatus(attempts(page), INCLUDED);
  await scan(seller, false);
  await expectPendingRow(seller, block);
  await unlockLedger(seller);
  const journal = await committedJournal(page);

  await reorgFrom(chain, block, [[await chain.rawTx(hash), 2]]);
  const moved = block + 2;
  expect(Number((await chain.mined(hash)).blockNumber)).toBe(moved);
  expect(await chain.payments()).toEqual([first]);

  await checkStatus(attempts(page), INCLUDED);
  await scan(seller, true);
  await expectPendingRow(seller, moved);
  await expect(records(seller)).toHaveCount(2);
  await expectInvalidated(seller, records(seller).filter({ hasText: `Block ${String(block)}, log` }), invoice);
  await expect(records(seller).filter({ hasText: `Block ${String(moved)}, log` })).toContainText(PENDING_INVOICE);
  await expect(invoiceCard(seller, invoice)).toContainText(PENDING_INVOICE);

  // The orphaned block alone would be final here; the new one is one confirmation short.
  await chain.mine(moved + FINALITY - 2 - await chain.head());
  await scan(seller, true);
  await expectPendingRow(seller, moved);
  await checkStatus(attempts(page), INCLUDED);
  await chain.mine(1);
  await scan(seller, true);
  await expectVerifiedRow(seller, moved, first!.stealth);
  await checkStatus(attempts(page), CONFIRMED);
  await confirmMatch(seller, invoice);
  expect(await signReceipt(seller, invoice)).toMatchObject({ invoiceDigest: invoice.digest, txHash: hash, stealthAddress: first!.stealth.toLowerCase() });

  await sellerProfile.kill();
  seller = await reopenSeller(sellerProfile);
  await expectLinkedOnce(seller, invoice);
  await scan(seller, true);
  await expectVerifiedRow(seller, moved, first!.stealth);
  await expectLinkedOnce(seller, invoice);
  await expect(records(seller)).toHaveCount(2);

  expect(await committedJournal(page)).toEqual(journal);
  await expectSecondSendRefused(chain, page, wallet, invoice);
  expect(wallet.sends).toHaveLength(1);
  expect(await chain.payments()).toEqual([first]);
  expect(await balances(chain, [ACCOUNTS.payer, first!.stealth, chain.state.feeRecipient])).toEqual([payerBefore! - PRICE - await chain.gasOf(hash), NET, feeBefore! + FEE]);
  await sweepExactly(chain, net, seller, first!.stealth);
});

test('[R5b] final linked payment reorged out, then broadcast again: unknown while it is out, credited once after the new block is final and the seller confirms again', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  await syncClock(chain);
  const seller = await openSeller(matrix.profile('seller'));
  const invoice = await registeredInvoice(seller, site, 'out and back in');
  const payer = matrix.profile('payer');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  let page = await payer.tab(wallet);
  const [payerBefore, feeBefore] = await balances(chain, [ACCOUNTS.payer, chain.state.feeRecipient]);

  const { hash, block } = await pay(chain, page, wallet, invoice);
  const [first] = await chain.payments();
  const stealth = first!.stealth;
  await chain.mine(FINALITY + 5);
  await checkStatus(attempts(page), CONFIRMED);
  await scan(seller, false);
  await expectVerifiedRow(seller, block, stealth);
  await unlockLedger(seller);
  await confirmMatch(seller, invoice);

  const raw = await chain.rawTx(hash);
  await reorgFrom(chain, block);
  expect(await chain.payments()).toEqual([]);
  expect(await balances(chain, [ACCOUNTS.payer, stealth, chain.state.feeRecipient])).toEqual([payerBefore, 0n, feeBefore]);
  await checkStatus(attempts(page), UNKNOWN);
  await reportStaleCheckout(page);
  await scan(seller, true);
  await expectNoPayment(seller);
  await expectInvalidated(seller, records(seller), invoice);
  await expect(invoiceCard(seller, invoice)).not.toContainText(LINKED_INVOICE);
  await payer.kill();

  // The payer's wallet, or any node that kept it, sends the same signed transaction again.
  expect(await chain.call('eth_sendRawTransaction', [raw])).toBe(hash);
  await expect.poll(async () => (await chain.receipt(hash))?.status).toBe('0x1');
  const back = Number((await chain.mined(hash)).blockNumber);
  expect(back).toBeGreaterThan(block);
  expect(await chain.payments()).toEqual([first]);

  const wallet2 = matrix.wallet(ACCOUNTS.payer);
  page = await payer.tab(wallet2);
  const row = await openHistory(page, wallet2, hash);
  await checkStatus(row, INCLUDED);
  await scan(seller, true);
  await expectPendingRow(seller, back);
  await expect(invoiceCard(seller, invoice)).toContainText(PENDING_INVOICE);
  await expect(invoiceCard(seller, invoice)).not.toContainText(LINKED_INVOICE);
  await expect(invoiceCard(seller, invoice)).not.toContainText(EQUAL);

  await chain.mine(FINALITY - 1);
  await checkStatus(row, CONFIRMED);
  await scan(seller, true);
  await expectVerifiedRow(seller, back, stealth);
  await confirmMatch(seller, invoice);
  await expect(records(seller)).toHaveCount(2);
  await expectInvalidated(seller, records(seller).filter({ hasText: `Block ${String(block)}, log` }), invoice);
  await expectSecondSendRefused(chain, page, wallet2, invoice);
  expect([wallet.sends.length, wallet2.sends.length]).toEqual([1, 0]);
  expect(await chain.payments()).toEqual([first]);
  expect(await balances(chain, [ACCOUNTS.payer, stealth, chain.state.feeRecipient])).toEqual([payerBefore! - PRICE - await chain.gasOf(hash), NET, feeBefore! + FEE]);
  await sweepExactly(chain, net, seller, stealth);
});
