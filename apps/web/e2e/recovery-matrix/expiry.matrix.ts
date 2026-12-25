import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import {
  buildPaymentTx, decodePaymentCalldata, erc5564AnnouncerAbi, findChain, loadDeployment, type Address, type Hex, type PaymentPreview,
} from '@ghostpay/chain-adapters';
import { buildNativeMetadata, deriveStealthPayment } from '@ghostpay/core-crypto';
import { invoiceDigest, parseFragment, type Invoice } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encodeFunctionData, getAddress, keccak256, toHex } from 'viem';
import { verifyReceipt } from '../../src/lib/receipts';
import { createPagesInvoice, readSellerVault } from '../devnet/pages';
import { identityOf, keysView, nav, receiptPanel, reviewToFinalCheck, scanMatches, sweepJournal, sweepView, walletJournal } from '../devnet/ui';
import { acknowledgeBackupWaiver, generateKeys, openFresh } from '../helpers';
import { reviewSweep } from '../sweep-review';
import {
  ACCOUNTS, FEE, FINALITY, NET, PRICE, expect, openDefect, savedDownload, test, type Chain, type Matrix, type MatrixWallet, type Profile,
} from './fixtures';

/*
 * Payment before, exactly at and after invoice expiry, decided by BLOCK time on a real chain. Only the seller's browser
 * clock is moved, when a profile is opened: an invoice created "50 minutes ago" expires 10 real minutes from now, so the
 * payer runs on the real clock and the chain only has to be told the timestamp of the one block that matters.
 */

const VAULT_PASS = 'copper violet river starlight maple';
const BACKUP_PASS = 'harbor lantern quiet meadow falcon';
const HOUR = 3600;
const ON_TIME = 'Verified on-time transfer — invoice link pending.';
const LINKED = 'Linked to a verified observation.';
const LATE_UNDECIDED = 'Verified late transfer — invoice decision pending';
const LATE_ACCEPTED = 'Verified late payment accepted by seller.';
const EXPIRED_UNPAID = 'Expired. No matching observation is recorded for this invoice.';
const PENDING = 'Pending transfer evidence. The payment has yet to reach the required confirmations.';
const TOTAL_EQUAL = 'Linked total equals the expected net amount.';
const ONE_OBSERVATION = 'Distinct linked observations: 1.';
const LATE_RECEIPT_REFUSED = 'This payment settled at or after the invoice expiry.';
const AMBIGUOUS = 'Possible payment. The evidence does not establish a unique invoice match.';
const UNVERIFIED = 'Unverified observation. Scan again before relying on it.';
const REISSUE_WARNING = 'Check this payment evidence before issuing a replacement.';
const REVERTED = 'Status: the transaction reverted. Nothing was paid.';
const LINK_REFUSED = 'This payment no longer has a single exact invoice match.';

const realNow = (): number => Math.floor(Date.now() / 1000);
const ledger = (page: Page): Locator => page.locator('section[aria-labelledby="ledger-heading"]');
const acceptLate = (page: Page): Locator => ledger(page).getByRole('button', { name: 'Accept late payment for this invoice' });
const matchAt = (page: Page, stealth: string): Locator => scanMatches(page).filter({ hasText: stealth });
/** The registry card of one registered invoice. */
const registration = (page: Page, digest: string): Locator => ledger(page).locator('li.card')
  .filter({ has: page.getByRole('button', { name: 'Remove registration', exact: true }) }).filter({ hasText: digest });
/** The ledger's stored observation of one transaction. */
const storedRecord = (page: Page, hash: string): Locator => ledger(page).locator('li.card')
  .filter({ hasText: hash }).filter({ hasText: 'Recipient: ' });

interface SellerInvoice { readonly link: string; readonly digest: string; readonly invoice: Invoice }

/** Starts the profile's browser with its clock at `unixSeconds`; the clock then runs normally. */
async function openAt(profile: Profile, unixSeconds: number): Promise<Page> {
  await profile.open();
  await profile.current.clock.install({ time: new Date(unixSeconds * 1000) });
  return profile.tab();
}

/** New seller keys saved in this browser's encrypted vault, so the seller can close the browser and come back. */
async function newSeller(profile: Profile, unixSeconds: number): Promise<Page> {
  const page = await openAt(profile, unixSeconds);
  await generateKeys(page);
  await keysView(page).getByLabel('New vault passphrase (14+ characters)').fill(VAULT_PASS);
  await keysView(page).getByLabel('Repeat vault passphrase').fill(VAULT_PASS);
  await keysView(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
  await expect(keysView(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true })).toBeVisible({ timeout: 60_000 });
  return page;
}

/** The seller comes back on the same browser profile and unlocks the saved keys. */
async function returnAt(profile: Profile, unixSeconds: number): Promise<Page> {
  const page = await openAt(profile, unixSeconds);
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  await keysView(page).getByLabel('Vault passphrase').fill(VAULT_PASS);
  await keysView(page).getByRole('button', { name: 'Unlock saved vault' }).click();
  await expect(keysView(page).getByText('Encrypted vault unlocked. Seller keys are back in memory.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await acknowledgeBackupWaiver(page);
  return page;
}

/** A registered 0.5 ETH invoice with the shortest validity the form offers, one hour from the seller's clock. */
async function oneHourInvoice(page: Page, matrix: Matrix, description: string): Promise<SellerInvoice> {
  const link = await createPagesInvoice(page, matrix.site, { description, register: true, expiryHours: 1 });
  const { invoice, verification } = await parseFragment(new URL(link).hash);
  expect(verification.signatureValid).toBe(true);
  expect(invoice.expiresAt - invoice.quote.timestamp).toBe(HOUR);
  return { link, digest: `0x${bytesToHex(invoiceDigest(invoice))}`, invoice };
}

interface Funds { readonly payer: bigint; readonly fee: bigint; readonly nonce: number }
const funds = async (chain: Chain, payer: Address): Promise<Funds> => ({
  payer: await chain.balance(payer), fee: await chain.balance(chain.state.feeRecipient), nonce: await chain.nonce(payer),
});

const expectSucceeded = (chain: Chain, hash: Hex): Promise<void> => expect.poll(async () => (await chain.receipt(hash))?.status).toBe('0x1');

/** One successful router payment moved exactly the price, the fee and its gas, and the payer sent nothing else. */
async function expectPaidOnce(chain: Chain, hash: Hex, stealth: Address, payer: Address, before: Funds): Promise<void> {
  await expectSucceeded(chain, hash);
  expect((await chain.payments()).filter((p) => p.from === payer)).toEqual([{ hash, stealth, net: NET, from: payer }]);
  expect(await chain.balance(stealth)).toBe(NET);
  expect(await chain.balance(chain.state.feeRecipient)).toBe(before.fee + FEE);
  expect(await chain.balance(payer)).toBe(before.payer - PRICE - await chain.gasOf(hash));
  expect(await chain.pendingNonce(payer)).toBe(before.nonce + 1);
}

/** The app never builds a call that can succeed at or after expiry, so a late payer uses another client: same call, later deadline. */
async function payWithAnotherClient(chain: Chain, invoice: Invoice, from: Address, deadline: number): Promise<{ readonly hash: Hex; readonly stealth: Address }> {
  const base = findChain(84532);
  if (base === undefined) throw new Error('Base Sepolia is missing from the chain table');
  const deployment = loadDeployment(readFileSync(join(chain.state.deploymentsDir, '84532.json'), 'utf8'), 84532);
  const { tx, preview } = buildPaymentTx({
    chain: base, deployment, invoice, payment: deriveStealthPayment(invoice.metaAddress), grossAmount: PRICE, deadline: BigInt(deadline),
  });
  // Fixed gas: the timestamp of the mined block alone decides the outcome, not an estimate made earlier.
  const hash = await chain.call<Hex>('eth_sendTransaction', [{ from, to: tx.to, value: toHex(tx.value), data: tx.data, gas: toHex(1_000_000) }]);
  return { hash, stealth: preview.stealth };
}

/** Mines everything that is waiting in one block with exactly this timestamp. */
async function mineBlockAt(chain: Chain, unixSeconds: number): Promise<void> {
  await chain.call('evm_setNextBlockTimestamp', [unixSeconds]);
  await chain.call('evm_mine');
  expect(await chain.timestamp()).toBe(unixSeconds);
}

/** Payer: the app's own checkout up to a transaction that waits in the node's pool. */
async function sendAndHold(matrix: Matrix, page: Page, wallet: MatrixWallet, link: string): Promise<{ readonly hash: Hex; readonly call: PaymentPreview }> {
  await openFresh(page, link);
  await reviewToFinalCheck(page, matrix.chain.state.router, wallet.name);
  await matrix.chain.automine(false);
  await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Waiting for inclusion…' })).toBeVisible();
  const hash = wallet.hashes[0];
  const tx = hash === undefined ? null : await matrix.chain.tx(hash);
  if (hash === undefined || tx?.to == null) throw new Error('the payment is not in the pool');
  expect(tx.blockNumber).toBeNull();
  await expect.poll(async () => (await walletJournal(page)).filter((a) => a.hash === hash)).toMatchObject([{ status: 'submitted' }]);
  return { hash, call: decodePaymentCalldata({ to: matrix.chain.state.router, data: tx.input as Hex, value: BigInt(tx.value) }, 84532) };
}

/** The attempt record as IndexedDB committed it: localStorage may still be in memory when the browser is killed. */
function committedJournal(page: Page): Promise<unknown> {
  return page.evaluate(async (name) => {
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return [];
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onsuccess = () => { resolve(open.result); };
      open.onerror = () => { reject(new Error('open failed')); };
    });
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const read = db.transaction('journal').objectStore('journal').get('snapshot');
        read.onsuccess = () => { resolve(JSON.parse(typeof read.result === 'string' ? read.result : '[]')); };
        read.onerror = () => { reject(new Error('read failed')); };
      });
    } finally { db.close(); }
  }, 'ghostpay-wallet-attempt-journal');
}

async function expectIncluded(page: Page, chain: Chain, hash: Hex): Promise<void> {
  const block = String(Number((await chain.mined(hash)).blockNumber));
  await expect(page.getByText(`Status: included in block ${block} (not necessarily final yet).`)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(REVERTED)).toHaveCount(0);
}

async function openLedger(page: Page): Promise<void> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await ledger(page).getByRole('button', { name: 'Unlock encrypted reconciliation vault' }).click();
  await expect(ledger(page).getByRole('button', { name: 'Lock reconciliation vault' })).toBeVisible({ timeout: 30_000 });
}

/** A complete scan from block 0 that must find exactly `found` payments. */
async function scanAll(page: Page, found: number): Promise<void> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  const resume = page.getByRole('checkbox', { name: 'Resume from checkpoint', exact: true });
  if (await resume.count() > 0) await resume.uncheck();
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/^Finished\./)).toContainText(` ${String(found)} payments found`, { timeout: 60_000 });
  await expect(scanMatches(page)).toHaveCount(found);
}

/** Removes one invoice from local matching, confirming the browser's own question. */
async function withdraw(page: Page, digest: string): Promise<void> {
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await registration(page, digest).getByRole('button', { name: 'Remove registration' }).click();
}

/** Nothing in the ledger may call this payment on time, linked or credited before the seller decides. */
async function expectUndecided(page: Page, digest: string, state: string): Promise<void> {
  await expect(registration(page, digest)).toContainText(state);
  await expect(ledger(page).getByText(ON_TIME)).toHaveCount(0);
  await expect(ledger(page).getByText(LINKED)).toHaveCount(0);
  await expect(ledger(page).getByText(LATE_ACCEPTED)).toHaveCount(0);
  await expect(ledger(page).getByText(TOTAL_EQUAL)).toHaveCount(0);
  await expect(ledger(page).getByRole('button', { name: 'Confirm proposed invoice match' })).toHaveCount(0);
}

async function expectAcceptedOnce(page: Page, digest: string): Promise<void> {
  const card = registration(page, digest);
  await expect(card.getByText(LATE_ACCEPTED, { exact: true })).toBeVisible();
  await expect(card.getByText(TOTAL_EQUAL, { exact: true })).toBeVisible();
  await expect(card.getByText(ONE_OBSERVATION, { exact: true })).toBeVisible();
  await expect(ledger(page).getByText(ON_TIME)).toHaveCount(0);
  await expect(ledger(page).getByText(LINKED)).toHaveCount(0);
}

/** What the ambiguity notice tells the seller to do for the only match: name the invoice that was paid. */
async function linkByHand(page: Page, digest: string): Promise<void> {
  await ledger(page).getByLabel('Invoice digest (optional, manual link)').fill(digest);
  await ledger(page).getByRole('button', { name: 'Add verified payment to ledger' }).click();
}

/** "Seller accepted this late payment at <time>": the decision, as the ledger stores it for this transaction. */
async function decisionOf(page: Page, hash: string): Promise<string> {
  const line = storedRecord(page, hash).getByText(/^Seller accepted this late payment at /);
  await expect(line).toHaveCount(1);
  return line.innerText();
}

/** Asks the receipt panel to bind the only match to this invoice. */
async function validateForReceipt(page: Page, link: string): Promise<Locator> {
  const panel = receiptPanel(page);
  await panel.getByLabel('Signed invoice link or fragment').fill(link);
  await panel.getByLabel('I consent to opening this invoice locally to bind the receipt.').check();
  await panel.getByRole('button', { name: 'Validate invoice for receipt' }).click();
  return panel;
}

async function prepareSweep(page: Page, stealth: Address): Promise<Locator> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await matchAt(page, stealth).getByRole('button', { name: 'Sweep this payment' }).click();
  const view = sweepView(page);
  await view.getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await view.getByLabel(/Directly/).check();
  await view.getByLabel('Destination address (your own wallet)').fill(ACCOUNTS.destination);
  return view;
}

/** Sweeps one found payment to the seller's own wallet and proves every wei: nothing lost, one transaction. */
async function sweepExactly(matrix: Matrix, page: Page, stealth: Address, balance: bigint): Promise<void> {
  const { chain, net } = matrix;
  const before = await chain.balance(ACCOUNTS.destination);
  const nonce = await chain.nonce(stealth);
  const sent = net.sentRaw.length;
  expect(await chain.balance(stealth)).toBe(balance);
  const view = await prepareSweep(page, stealth);
  await view.getByLabel('Vault passphrase (required for each sweep action)').fill(VAULT_PASS);
  const review = await reviewSweep(view, { asset: 'ETH', balance, destination: ACCOUNTS.destination });
  await review.sign.click();
  await expect.poll(() => net.sentRaw.length, { timeout: 60_000 }).toBe(sent + 1);
  const hash = keccak256(net.sentRaw[sent]!);
  await expect.poll(async () => (await chain.receipt(hash))?.status, { timeout: 30_000 }).toBe('0x1');
  await view.getByRole('button', { name: 'Check status', exact: true }).click();
  await expect(view.getByRole('note').filter({ has: page.locator('.notice-title', { hasText: 'Included on chain' }) })).toHaveCount(1);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(before + review.net);
  expect(await chain.balance(stealth)).toBe(balance - review.net - await chain.gasOf(hash));
  expect(await chain.nonce(stealth)).toBe(nonce + 1);
  expect(net.sentRaw).toHaveLength(sent + 1);
  expect(net.withheldRaw).toEqual([]);
  expect((await sweepJournal(page)).filter((s) => s.expectedHash === hash)).toHaveLength(1);
}

// The saved chain's clock resumes at the time it was saved. A real node's clock is the real one, and expiry is about nothing else.
test.beforeEach(async ({ matrix }) => { await mineBlockAt(matrix.chain, realNow()); });

test('[E1] a payment mined in the last payable second is on time, and the seller who returns after expiry can link, receipt and sweep it', async ({ matrix }) => {
  const { chain } = matrix;
  const sellerProfile = matrix.profile('seller');
  const first = await newSeller(sellerProfile, realNow() - 50 * 60);
  const identity = await identityOf(first);
  const { link, digest, invoice } = await oneHourInvoice(first, matrix, 'paid in the last second');
  const vault = await readSellerVault(first);
  expect(vault).not.toBeNull();
  await sellerProfile.close();

  const wallet = matrix.wallet(ACCOUNTS.payer);
  const payer = await matrix.profile('payer').tab(wallet);
  const before = await funds(chain, ACCOUNTS.payer);
  const { hash, call } = await sendAndHold(matrix, payer, wallet, link);
  // The last second the app itself allows the router to accept.
  expect(call.deadline).toBe(BigInt(invoice.expiresAt - 1));
  await mineBlockAt(chain, invoice.expiresAt - 1);
  await chain.automine(true);
  await expectPaidOnce(chain, hash, call.stealth, ACCOUNTS.payer, before);
  await expectIncluded(payer, chain, hash);
  expect(wallet.sends).toHaveLength(1);

  // The seller sees the payment for the first time one hour after the invoice expired.
  await chain.mine(FINALITY + 1);
  const seller = await returnAt(sellerProfile, invoice.expiresAt + HOUR);
  expect(await identityOf(seller)).toEqual(identity);
  expect(await readSellerVault(seller)).toBe(vault);
  await openLedger(seller);
  const card = registration(seller, digest);
  await expect(card.getByText(EXPIRED_UNPAID)).toBeVisible();
  await scanAll(seller, 1);
  await expect(card.getByText(ON_TIME, { exact: true })).toBeVisible();
  await expect(card.getByText(EXPIRED_UNPAID)).toHaveCount(0);
  await expect(ledger(seller).getByText(LATE_UNDECIDED)).toHaveCount(0);
  await expect(acceptLate(seller)).toHaveCount(0);
  await expect(card.getByText(LINKED, { exact: true })).toHaveCount(0);

  await ledger(seller).getByRole('button', { name: 'Confirm proposed invoice match' }).first().click();
  await expect(card.getByText(LINKED, { exact: true })).toBeVisible();
  await expect(card.getByText(TOTAL_EQUAL, { exact: true })).toBeVisible();
  await expect(card.getByText(ONE_OBSERVATION, { exact: true })).toBeVisible();
  await expect(card.getByText(LATE_ACCEPTED)).toHaveCount(0);

  const panel = await validateForReceipt(seller, link);
  await expect(panel.getByText(/Validated invoice matches this scan/)).toBeVisible();
  await panel.getByLabel('I consent to signing these invoice and payment facts.').check();
  await panel.getByRole('button', { name: /^Sign receipt\b/ }).click();
  const receipt: unknown = JSON.parse(await panel.getByLabel('Signed receipt JSON').inputValue());
  expect(verifyReceipt(receipt)).toBe(true);
  expect(receipt).toMatchObject({ invoiceDigest: digest, txHash: hash, amountMinorUnits: NET.toString(), stealthAddress: call.stealth.toLowerCase() });

  await sweepExactly(matrix, seller, call.stealth, NET);
  expect(await chain.payments()).toHaveLength(1);
});

test('[E1b] a replacement paid on time can be linked by hand although an older invoice for the same amount expired unpaid', async ({ matrix }) => {
  const { chain } = matrix;
  const sellerProfile = matrix.profile('seller');
  const expired = await oneHourInvoice(await newSeller(sellerProfile, realNow() - 2 * HOUR), matrix, 'never paid');
  await sellerProfile.close();
  const seller = await returnAt(sellerProfile, realNow());
  await openLedger(seller);
  await expect(registration(seller, expired.digest).getByText(EXPIRED_UNPAID)).toBeVisible();
  const replacement = await oneHourInvoice(seller, matrix, 'the replacement');

  const wallet = matrix.wallet(ACCOUNTS.payer);
  const payer = await matrix.profile('payer').tab(wallet);
  const before = await funds(chain, ACCOUNTS.payer);
  const { hash, call } = await sendAndHold(matrix, payer, wallet, replacement.link);
  await chain.mine();
  await chain.automine(true);
  await expectPaidOnce(chain, hash, call.stealth, ACCOUNTS.payer, before);
  await expectIncluded(payer, chain, hash);
  await chain.mine(FINALITY + 1);

  // The money does not wait for the bookkeeping.
  await scanAll(seller, 1);
  await sweepExactly(matrix, seller, call.stealth, NET);

  await openLedger(seller);
  await scanAll(seller, 1);
  await expectUndecided(seller, replacement.digest, AMBIGUOUS);
  await expect(ledger(seller).getByText('Several registered invoices have this chain, asset and amount.', { exact: false }).first()).toContainText('Link one manually only if you know which invoice was paid.');
  await linkByHand(seller, replacement.digest);
  const card = registration(seller, replacement.digest);
  await expect(card.getByText(LINKED, { exact: true }).or(ledger(seller).getByText(LINK_REFUSED))).toHaveText(LINKED);
  await expect(card.getByText(TOTAL_EQUAL, { exact: true })).toBeVisible();
  await expect(card.getByText(ONE_OBSERVATION, { exact: true })).toBeVisible();
  await expect(registration(seller, expired.digest).getByText(EXPIRED_UNPAID)).toBeVisible();
  await expect(ledger(seller).getByText(LATE_ACCEPTED)).toHaveCount(0);
  expect(await chain.payments()).toHaveLength(1);
  expect(wallet.sends).toHaveLength(1);
});

test('[E2] a payment mined exactly at expiry is late: no receipt, no credit before the seller accepts it, exactly one credit after', async ({ matrix }) => {
  const { chain } = matrix;
  // This clock stays before expiry for the whole first session: only the block time can make the payment late.
  const sellerProfile = matrix.profile('seller');
  const seller = await newSeller(sellerProfile, realNow() - 50 * 60);
  const { link, digest, invoice } = await oneHourInvoice(seller, matrix, 'paid at the expiry second');
  const before = await funds(chain, ACCOUNTS.stranger);
  await chain.automine(false);
  const { hash, stealth } = await payWithAnotherClient(chain, invoice, ACCOUNTS.stranger, invoice.expiresAt + 60);
  await mineBlockAt(chain, invoice.expiresAt);
  await chain.automine(true);
  await expectPaidOnce(chain, hash, stealth, ACCOUNTS.stranger, before);

  await openLedger(seller);
  await scanAll(seller, 1);
  await expect(scanMatches(seller)).toContainText('waiting for enough confirmations');
  await expectUndecided(seller, digest, PENDING);
  await expect(acceptLate(seller)).toHaveCount(0);
  await expect(receiptPanel(seller)).toHaveCount(0);

  await chain.mine(FINALITY + 1);
  await scanAll(seller, 1);
  await expectUndecided(seller, digest, LATE_UNDECIDED);
  openDefect('HD-9', 'the stored record of a payment that can be accepted now still asks for another scan first',
    (await storedRecord(seller, hash).innerText()).includes('Scan this payment again with complete verification to make a decision.'));
  await expect((await validateForReceipt(seller, link)).getByText(LATE_RECEIPT_REFUSED)).toBeVisible();

  await acceptLate(seller).click();
  await expectAcceptedOnce(seller, digest);
  const decision = await decisionOf(seller, hash);
  // By design the seller's acceptance is a local decision: it never turns into an on-time receipt (receipts.window.test.ts).
  await expect((await validateForReceipt(seller, link)).getByText(LATE_RECEIPT_REFUSED)).toBeVisible();
  await expect(receiptPanel(seller).getByText(/Validated invoice matches this scan/)).toHaveCount(0);

  await scanAll(seller, 1);
  await expectAcceptedOnce(seller, digest);
  expect(await decisionOf(seller, hash)).toBe(decision);
  await expect(storedRecord(seller, hash)).toHaveCount(1);

  await sellerProfile.kill();
  const again = await returnAt(sellerProfile, invoice.expiresAt + HOUR);
  await openLedger(again);
  await expectAcceptedOnce(again, digest);
  expect(await decisionOf(again, hash)).toBe(decision);
  await scanAll(again, 1);
  await expectAcceptedOnce(again, digest);
  await sweepExactly(matrix, again, stealth, NET);
  expect(await chain.payments()).toHaveLength(1);
});

test('[E3a] a payment sent in time but mined at expiry reverts: the payer keeps the money, sees that, and pays the replacement once', async ({ matrix }) => {
  const { chain } = matrix;
  const sellerProfile = matrix.profile('seller');
  const expired = await oneHourInvoice(await newSeller(sellerProfile, realNow() - 50 * 60), matrix, 'mined too late');
  await sellerProfile.close();
  const { expiresAt } = expired.invoice;

  const payerProfile = matrix.profile('payer');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const payer = await payerProfile.tab(wallet);
  const before = await funds(chain, ACCOUNTS.payer);
  const { hash, call } = await sendAndHold(matrix, payer, wallet, expired.link);
  expect(call.deadline).toBe(BigInt(expiresAt - 1));
  await mineBlockAt(chain, expiresAt);
  await chain.automine(true);
  const lost = await chain.gasOf(hash);
  expect((await chain.mined(hash)).status).toBe('0x0');
  expect(await chain.payments()).toEqual([]);
  expect(await chain.balance(call.stealth)).toBe(0n);
  expect(await chain.balance(chain.state.router)).toBe(0n);
  expect(await chain.balance(chain.state.feeRecipient)).toBe(before.fee);
  expect(await chain.balance(ACCOUNTS.payer)).toBe(before.payer - lost);
  expect(await chain.pendingNonce(ACCOUNTS.payer)).toBe(before.nonce + 1);
  await expect(payer.getByText(REVERTED)).toBeVisible({ timeout: 30_000 });
  await expect(payer.getByText(/included in block/)).toHaveCount(0);

  // The browser dies and comes back after expiry: the attempt is still known, and the RPC says what happened to it.
  const attempted = [{ status: 'submitted', hash, chainId: 84532, kind: 'payment', account: ACCOUNTS.payer.toLowerCase() }];
  await expect.poll(() => committedJournal(payer)).toMatchObject(attempted);
  await payerProfile.kill();
  await payerProfile.open();
  await payerProfile.current.clock.install({ time: new Date((expiresAt + 60) * 1000) });
  const later = matrix.wallet(ACCOUNTS.payer);
  const returned = await payerProfile.tab(later);
  expect(await committedJournal(returned)).toMatchObject(attempted);
  await nav(returned).getByRole('button', { name: 'Pay', exact: true }).click();
  const history = returned.getByRole('region', { name: 'Wallet attempt journal' });
  await history.getByLabel('Network for wallet history').selectOption('84532');
  await history.getByRole('button', { name: 'Find wallet for history' }).click();
  await history.getByRole('button', { name: `Connect ${later.name}`, exact: true }).click();
  const attempt = history.getByRole('listitem').filter({ hasText: hash });
  await attempt.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(attempt.getByRole('status')).toHaveText('The RPC reports that this transaction reverted in the current chain. Recheck its status before retrying.');

  await openFresh(returned, expired.link);
  await expect(returned.getByText('This invoice has expired.', { exact: true })).toBeVisible();
  await expect(returned.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await expect(returned.getByRole('button', { name: 'Send payment in my wallet' })).toHaveCount(0);

  await chain.mine(FINALITY + 1);
  const seller = await returnAt(sellerProfile, expiresAt + 60);
  await openLedger(seller);
  await scanAll(seller, 0);
  await expectUndecided(seller, expired.digest, EXPIRED_UNPAID);
  await expect(ledger(seller).getByText(LATE_UNDECIDED)).toHaveCount(0);
  await expect(ledger(seller).getByText('No records saved.')).toBeVisible();

  // Next step for both: the seller retires the dead invoice and issues a new one, and the payer pays that one, once.
  await withdraw(seller, expired.digest);
  await expect(ledger(seller).getByText('No invoices registered.')).toBeVisible();
  const replacement = await oneHourInvoice(seller, matrix, 'the replacement');
  const retry = await funds(chain, ACCOUNTS.payer);
  const paid = await sendAndHold(matrix, returned, later, replacement.link);
  await chain.mine();
  await chain.automine(true);
  await expectPaidOnce(chain, paid.hash, paid.call.stealth, ACCOUNTS.payer, retry);
  await expectIncluded(returned, chain, paid.hash);
  expect(await chain.balance(ACCOUNTS.payer)).toBe(before.payer - lost - PRICE - await chain.gasOf(paid.hash));
  expect([...wallet.sends, ...later.sends]).toHaveLength(2);
  expect(await chain.payments()).toHaveLength(1);

  await chain.mine(FINALITY + 1);
  await openLedger(seller);
  await scanAll(seller, 1);
  const card = registration(seller, replacement.digest);
  await expect(card.getByText(ON_TIME, { exact: true })).toBeVisible();
  await ledger(seller).getByRole('button', { name: 'Confirm proposed invoice match' }).first().click();
  await expect(card.getByText(LINKED, { exact: true })).toBeVisible();
  await expect(card.getByText(ONE_OBSERVATION, { exact: true })).toBeVisible();
});

test('[E3b] money sent after expiry around the app is never on time: a router call waits for a decision, extra ETH adds no credit, a bare transfer is a claim at most, and all of it can be swept', async ({ matrix }) => {
  const { chain } = matrix;
  const sellerProfile = matrix.profile('seller');
  const late = await oneHourInvoice(await newSeller(sellerProfile, realNow() - 2 * HOUR), matrix, 'paid an hour late');
  await sellerProfile.close();
  const before = await funds(chain, ACCOUNTS.stranger);
  const { hash, stealth } = await payWithAnotherClient(chain, late.invoice, ACCOUNTS.stranger, realNow() + HOUR);
  await expectPaidOnce(chain, hash, stealth, ACCOUNTS.stranger, before);
  expect(await chain.timestamp()).toBeGreaterThanOrEqual(late.invoice.expiresAt + HOUR);
  await chain.mine(FINALITY + 1);

  const seller = await returnAt(sellerProfile, realNow());
  await openLedger(seller);
  await scanAll(seller, 1);
  await expectUndecided(seller, late.digest, LATE_UNDECIDED);
  await acceptLate(seller).click();
  await expectAcceptedOnce(seller, late.digest);

  // The payer tops up the same one-time address with a plain transfer: more to sweep, nothing more to credit.
  const extra = 100_000_000_000_000_000n;
  const topUp = await chain.call<Hex>('eth_sendTransaction', [{ from: ACCOUNTS.stranger, to: stealth, value: toHex(extra) }]);
  await expectSucceeded(chain, topUp);
  await chain.mine(FINALITY + 1);
  await scanAll(seller, 1);
  await expectAcceptedOnce(seller, late.digest);
  await expect(storedRecord(seller, topUp)).toHaveCount(0);
  await sweepExactly(matrix, seller, stealth, NET + extra);
  await sellerProfile.close();

  // Another seller's expired invoice is paid by a bare transfer that nothing announces.
  const otherProfile = matrix.profile('other-seller');
  const bare = await oneHourInvoice(await newSeller(otherProfile, realNow() - 2 * HOUR), matrix, 'paid by a bare transfer');
  await otherProfile.close();
  const derived = deriveStealthPayment(bare.invoice.metaAddress);
  const hidden = getAddress(derived.stealthAddress);
  const transfer = await chain.call<Hex>('eth_sendTransaction', [{ from: ACCOUNTS.secondPayer, to: hidden, value: toHex(NET) }]);
  await expectSucceeded(chain, transfer);
  await chain.mine(FINALITY + 1);
  const other = await returnAt(otherProfile, realNow());
  await openLedger(other);
  // A stated limit, not a loss: only the payer holds the ephemeral key, so nobody can find this money until it is announced.
  await scanAll(other, 0);
  await expectUndecided(other, bare.digest, EXPIRED_UNPAID);

  const announced = await chain.call<Hex>('eth_sendTransaction', [{
    from: ACCOUNTS.secondPayer, to: chain.state.announcer,
    data: encodeFunctionData({
      abi: erc5564AnnouncerAbi, functionName: 'announce',
      args: [1n, hidden, toHex(derived.ephemeralPublicKey), toHex(buildNativeMetadata(derived.viewTag, NET))],
    }),
  }]);
  await expectSucceeded(chain, announced);
  await chain.mine(FINALITY + 1);
  await scanAll(other, 1);
  await expect(matchAt(other, hidden)).toContainText('Claimed, not confirmed: 0.49875 ETH');
  await expect(matchAt(other, hidden)).toContainText('an existing balance does not prove this payment occurred');
  await expectUndecided(other, bare.digest, EXPIRED_UNPAID);
  await expect(acceptLate(other)).toHaveCount(0);
  await expect(receiptPanel(other)).toHaveCount(0);
  await expect(ledger(other).getByText('No records saved.')).toBeVisible();
  await sweepExactly(matrix, other, hidden, NET);
  expect(await chain.payments()).toHaveLength(1);
});

test('[E4] a seller who was offline until after expiry finds the late payment, can sweep it before deciding, and the decision survives a restore without a second credit or sweep', async ({ matrix }) => {
  const { chain, net } = matrix;
  const sellerProfile = matrix.profile('seller');
  const { link, digest, invoice } = await oneHourInvoice(await newSeller(sellerProfile, realNow() - 2 * HOUR), matrix, 'paid while offline');
  await sellerProfile.close();
  const before = await funds(chain, ACCOUNTS.stranger);
  const { hash, stealth } = await payWithAnotherClient(chain, invoice, ACCOUNTS.stranger, realNow() + HOUR);
  await expectPaidOnce(chain, hash, stealth, ACCOUNTS.stranger, before);
  await chain.mine(FINALITY + 1);

  const seller = await returnAt(sellerProfile, realNow());
  const identity = await identityOf(seller);
  await openLedger(seller);
  await expectUndecided(seller, digest, EXPIRED_UNPAID);
  await scanAll(seller, 1);
  await expectUndecided(seller, digest, LATE_UNDECIDED);
  await expect(registration(seller, digest).getByText(REISSUE_WARNING, { exact: false })).toBeVisible();
  await expect((await validateForReceipt(seller, link)).getByText(LATE_RECEIPT_REFUSED)).toBeVisible();
  await sweepExactly(matrix, seller, stealth, NET);
  const swept = await chain.balance(ACCOUNTS.destination);

  await openLedger(seller);
  await expectUndecided(seller, digest, LATE_UNDECIDED);
  // The scan that found it belongs to the view the seller left: accepting needs fresh evidence.
  await expect(acceptLate(seller)).toHaveCount(0);
  await scanAll(seller, 1);
  await acceptLate(seller).click();
  await expectAcceptedOnce(seller, digest);
  const decision = await decisionOf(seller, hash);
  const observations = await savedDownload(seller, () => ledger(seller).getByRole('button', { name: 'Export encrypted reconciliation backup' }).click());
  await nav(seller).getByRole('button', { name: 'Seller keys' }).click();
  await keysView(seller).getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(BACKUP_PASS);
  await keysView(seller).getByLabel('Repeat passphrase', { exact: true }).fill(BACKUP_PASS);
  await keysView(seller).locator('input[name="ghostpay-step-up-export"]').fill(VAULT_PASS);
  const keystore = await savedDownload(seller, () => keysView(seller).getByRole('button', { name: 'Download encrypted keystore' }).click());
  await sellerProfile.close();

  const restored = await matrix.profile('new-device').tab();
  await nav(restored).getByRole('button', { name: 'Seller keys' }).click();
  await keysView(restored).getByText('Import an encrypted keystore', { exact: true }).click();
  await keysView(restored).getByLabel('Keystore file', { exact: true }).setInputFiles({ name: keystore.name, mimeType: 'application/json', buffer: Buffer.from(keystore.text, 'utf8') });
  await keysView(restored).getByLabel('Passphrase', { exact: true }).fill(BACKUP_PASS);
  await keysView(restored).getByRole('button', { name: 'Decrypt and load' }).click();
  await expect(keysView(restored).getByText('Keystore decrypted; keys are in memory.', { exact: true })).toBeVisible({ timeout: 60_000 });
  expect(await identityOf(restored)).toEqual(identity);
  await openLedger(restored);
  await expect(ledger(restored).getByText('No records saved.')).toBeVisible();
  await ledger(restored).locator('input[type="file"]').setInputFiles({ name: observations.name, mimeType: 'application/json', buffer: Buffer.from(observations.text, 'utf8') });
  await ledger(restored).getByRole('button', { name: 'Preview encrypted backup' }).click();
  await ledger(restored).getByRole('button', { name: 'Activate previewed historical records' }).click();
  // History keeps the decision and gives no credit until this device has seen the payment on chain itself.
  await expectUndecided(restored, digest, UNVERIFIED);
  await expect(storedRecord(restored, hash)).toContainText('Imported historical observation');
  expect(await decisionOf(restored, hash)).toBe(decision);
  await scanAll(restored, 1);
  await expectUndecided(restored, digest, UNVERIFIED);
  await ledger(restored).getByRole('button', { name: 'Add verified payment to ledger' }).click();
  await expectAcceptedOnce(restored, digest);
  expect(await decisionOf(restored, hash)).toBe(decision);
  await expect(storedRecord(restored, hash)).toHaveCount(1);

  const sent = net.sentRaw.length;
  const view = await prepareSweep(restored, stealth);
  await view.getByRole('button', { name: 'Review direct sweep', exact: true }).click();
  await expect(view.getByText('The balance does not cover the network fee.', { exact: false })).toBeVisible({ timeout: 30_000 });
  await expect(view.getByRole('button', { name: 'Sign and broadcast directly', exact: true })).toBeDisabled();
  expect(net.sentRaw).toHaveLength(sent);
  expect(net.withheldRaw).toEqual([]);
  expect(await chain.nonce(stealth)).toBe(1);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(swept);
  expect(await chain.payments()).toHaveLength(1);
});

test('[E4b] an expired invoice paid twice shows both payments, credits neither as on time, and the seller can accept one of them', async ({ matrix }) => {
  const { chain } = matrix;
  const sellerProfile = matrix.profile('seller');
  const { digest, invoice } = await oneHourInvoice(await newSeller(sellerProfile, realNow() - 2 * HOUR), matrix, 'paid twice after expiry');
  await sellerProfile.close();
  const one = await funds(chain, ACCOUNTS.payer);
  const first = await payWithAnotherClient(chain, invoice, ACCOUNTS.payer, realNow() + HOUR);
  await expectPaidOnce(chain, first.hash, first.stealth, ACCOUNTS.payer, one);
  const two = await funds(chain, ACCOUNTS.secondPayer);
  const second = await payWithAnotherClient(chain, invoice, ACCOUNTS.secondPayer, realNow() + HOUR);
  await expectPaidOnce(chain, second.hash, second.stealth, ACCOUNTS.secondPayer, two);
  await chain.mine(FINALITY + 1);

  const seller = await returnAt(sellerProfile, realNow());
  await scanAll(seller, 2);
  await sweepExactly(matrix, seller, first.stealth, NET);
  await sweepExactly(matrix, seller, second.stealth, NET);

  await openLedger(seller);
  await scanAll(seller, 2);
  await expect(matchAt(seller, first.stealth)).toHaveCount(1);
  await expect(matchAt(seller, second.stealth)).toHaveCount(1);
  await expectUndecided(seller, digest, REISSUE_WARNING);
  await expect(storedRecord(seller, first.hash)).toHaveCount(1);
  await expect(storedRecord(seller, second.hash)).toHaveCount(1);

  await expect(acceptLate(seller)).toHaveCount(2);
  await acceptLate(seller).first().click();
  await expectAcceptedOnce(seller, digest);
  await expect(acceptLate(seller)).toHaveCount(0);
  await expect(ledger(seller).getByText(/^Seller accepted this late payment at /)).toHaveCount(1);
  await expect(storedRecord(seller, first.hash)).toHaveCount(1);
  await expect(storedRecord(seller, second.hash)).toHaveCount(1);
  await scanAll(seller, 2);
  await expectAcceptedOnce(seller, digest);
});

test('[E4c] a late payment for an expired invoice is credited to neither that invoice nor its unpaid replacement until the seller withdraws the replacement and accepts it', async ({ matrix }) => {
  const { chain } = matrix;
  const sellerProfile = matrix.profile('seller');
  const expired = await oneHourInvoice(await newSeller(sellerProfile, realNow() - 2 * HOUR), matrix, 'paid after it expired');
  await sellerProfile.close();
  const seller = await returnAt(sellerProfile, realNow());
  const replacement = await oneHourInvoice(seller, matrix, 'the unpaid replacement');
  const before = await funds(chain, ACCOUNTS.stranger);
  const { hash, stealth } = await payWithAnotherClient(chain, expired.invoice, ACCOUNTS.stranger, realNow() + HOUR);
  await expectPaidOnce(chain, hash, stealth, ACCOUNTS.stranger, before);
  await chain.mine(FINALITY + 1);
  await scanAll(seller, 1);
  await sweepExactly(matrix, seller, stealth, NET);

  await openLedger(seller);
  await scanAll(seller, 1);
  await expectUndecided(seller, expired.digest, AMBIGUOUS);
  await expectUndecided(seller, replacement.digest, AMBIGUOUS);
  openDefect('HD-10', 'the notice about two open invoices for one late payment does not say that withdrawing one registration resolves it',
    !(await ledger(seller).locator('.notice').filter({ hasText: expired.digest }).filter({ hasText: replacement.digest }).first().innerText()).includes('Remove registration'));
  await expect(storedRecord(seller, hash)).toHaveCount(1);

  await withdraw(seller, replacement.digest);
  await expect(registration(seller, replacement.digest)).toHaveCount(0);
  await expectUndecided(seller, expired.digest, LATE_UNDECIDED);
  await acceptLate(seller).click();
  await expectAcceptedOnce(seller, expired.digest);
  await expect(storedRecord(seller, hash)).toHaveCount(1);
  expect(await chain.payments()).toHaveLength(1);
});
