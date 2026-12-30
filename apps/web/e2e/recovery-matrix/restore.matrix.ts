import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import type { Address, Hex } from '@ghostpay/chain-adapters';
import { getAddress, keccak256, parseTransaction, recoverTransactionAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { openFresh } from '../helpers';
import { openDetails } from '../stealthExportFixtures';
import { checkKeystore, configureRpc, createPagesInvoice, readSellerVault, storedSettings } from '../devnet/pages';
import { identityOf, keysView, nav, reviewToFinalCheck, scanMatches, sweepJournal, sweepView, walletJournal } from '../devnet/ui';
import { reviewSweep } from '../sweep-review';
import { ACCOUNTS, APP_RPC, FEE, FINALITY, NET, PRICE, expect, openDefect, savedDownload, test, type Chain, type ChainPayment, type Fault, type Matrix, type MatrixNetwork, type MatrixWallet, type Profile } from './fixtures';

/* Backups restored into a brand-new browser profile, and an RPC that serves another chain. Synthetic keys only. */

const KEYSTORE_PASS = 'harbor lantern quiet meadow falcon';
const EXPORT_PASS = 'violet comet maple lantern river';

const ledger = (page: Page): Locator => page.locator('section[aria-labelledby="ledger-heading"]');
const jsonFile = (name: string, text: string) => ({ name, mimeType: 'application/json', buffer: Buffer.from(text, 'utf8') });

interface Paid extends ChainPayment { readonly payer: Address }
interface SellerBackup {
  readonly profile: Profile;
  readonly page: Page;
  readonly identity: { readonly meta: string; readonly signer: string };
  readonly keystore: string;
}

/** A loaded chain state keeps its old clock; the ledger matches a payment only near its invoice's creation time. */
async function catchUpClock(chain: Chain): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  if (now <= await chain.timestamp()) return;
  await chain.call('evm_setNextBlockTimestamp', [now]);
  await chain.mine(1);
}

/** A new seller whose encrypted keystore was downloaded with the normal control. */
async function newSeller(matrix: Matrix): Promise<SellerBackup> {
  await catchUpClock(matrix.chain);
  const profile = matrix.profile('seller');
  const page = await profile.seller();
  const identity = await identityOf(page);
  await keysView(page).getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(KEYSTORE_PASS);
  await keysView(page).getByLabel('Repeat passphrase', { exact: true }).fill(KEYSTORE_PASS);
  const file = await savedDownload(page, () => keysView(page).getByRole('button', { name: 'Download encrypted keystore' }).click());
  expect(file.name).toBe('ghostpay-keystore.json');
  checkKeystore(file.text, identity, KEYSTORE_PASS);
  return { profile, page, identity, keystore: file.text };
}

/** One honest payment of `link`, checked on the chain: the exact split and what it cost the payer. */
async function pay(matrix: Matrix, payer: Profile, wallet: MatrixWallet, link: string): Promise<{ readonly page: Page; readonly paid: Paid }> {
  const { chain } = matrix;
  const known = new Set((await chain.payments()).map((p) => p.hash));
  const before = await chain.balance(wallet.account);
  const feeBefore = await chain.balance(chain.state.feeRecipient);
  const page = await payer.tab(wallet);
  await openFresh(page, link);
  await reviewToFinalCheck(page, chain.state.router, wallet.name);
  await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 30_000 });
  const [payment, ...more] = (await chain.payments()).filter((p) => !known.has(p.hash));
  if (payment === undefined) throw new Error('the payment is not on the chain');
  expect(more).toEqual([]);
  expect(payment.from).toBe(wallet.account);
  expect(await chain.balance(payment.stealth)).toBe(NET);
  expect((await chain.balance(chain.state.feeRecipient)) - feeBefore).toBe(FEE);
  expect(await chain.balance(wallet.account)).toBe(before - PRICE - await chain.gasOf(payment.hash));
  return { page, paid: { ...payment, payer: wallet.account } };
}

async function importKeystore(page: Page, text: string): Promise<void> {
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  await keysView(page).getByText('Import an encrypted keystore', { exact: true }).click();
  await keysView(page).getByLabel('Keystore file', { exact: true }).setInputFiles(jsonFile('ghostpay-keystore.json', text));
  await keysView(page).getByLabel('Passphrase', { exact: true }).fill(KEYSTORE_PASS);
  await keysView(page).getByRole('button', { name: 'Decrypt and load' }).click();
  await expect(keysView(page).getByText('Keystore decrypted; keys are in memory.', { exact: true })).toBeVisible({ timeout: 60_000 });
}

/** A brand-new profile: empty storage, no RPC configured, and nothing sent to the network by opening it. */
async function brandNew(matrix: Matrix, name: string, wallet?: MatrixWallet): Promise<{ readonly profile: Profile; readonly page: Page }> {
  const profile = matrix.profile(name);
  await profile.open({ presetRpc: false });
  const calls = matrix.net.methods.length;
  const page = await profile.tab(wallet);
  expect(await storedSettings(page)).toBeNull();
  expect(await readSellerVault(page)).toBeNull();
  expect(await walletJournal(page)).toEqual([]);
  expect(await sweepJournal(page)).toEqual([]);
  expect(matrix.net.methods.length).toBe(calls);
  return { profile, page };
}

async function openScan(page: Page, chainLabel = 'Base Sepolia'): Promise<void> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: chainLabel });
}

async function startScan(page: Page, resume = false): Promise<void> {
  await openScan(page);
  const start = page.getByRole('button', { name: 'Start scan', exact: true });
  await expect(start).toBeEnabled();
  const box = page.getByLabel('Resume from checkpoint');
  if (await box.count() > 0) await box.setChecked(resume);
  if (!resume) await page.getByLabel('Start block').fill('0');
  await start.click();
}

/** A finished scan that shows exactly these payments, final, each once. */
async function scanFinds(page: Page, payments: readonly ChainPayment[], resume = false): Promise<void> {
  await startScan(page, resume);
  await expect(page.getByText(/^Finished\./)).toContainText(` ${String(payments.length)} payments found`, { timeout: 60_000 });
  await expect(scanMatches(page)).toHaveCount(payments.length);
  for (const p of payments) await expect(matchOf(page, p.stealth)).toHaveCount(1);
  await expect(page.getByText(/waiting for enough confirmations/)).toHaveCount(0);
}

const matchOf = (page: Page, stealth: Address): Locator => scanMatches(page).filter({ has: page.locator('code', { hasText: stealth }) });

async function unlockLedger(page: Page): Promise<Locator> {
  const l = ledger(page);
  await l.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }).click();
  await expect(l.getByRole('button', { name: 'Export encrypted reconciliation backup' })).toBeVisible({ timeout: 30_000 });
  return l;
}

const recordOf = (l: Locator, hash: string): Locator => l.locator('li.card').filter({ hasText: hash.toLowerCase() }).filter({ hasText: 'Block ' });

/** The original seller records the payment, links it to its registered invoice and saves the ledger backup. */
async function recordAndBackUpLedger(page: Page, paid: Paid): Promise<string> {
  const l = await unlockLedger(page);
  await l.getByRole('button', { name: 'Add verified payment to ledger' }).click();
  await l.getByRole('button', { name: 'Confirm proposed invoice match' }).first().click();
  await expect(l.getByText('Linked to a verified observation.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(recordOf(l, paid.hash)).toHaveCount(1);
  const file = await savedDownload(page, () => l.getByRole('button', { name: 'Export encrypted reconciliation backup' }).click());
  expect(file.name).toBe('ghostpay-reconciliation-encrypted.json');
  expect(file.text).not.toContain(paid.hash.toLowerCase());
  return file.text;
}

async function previewLedgerBackup(l: Locator, text: string): Promise<void> {
  await l.getByLabel('Encrypted reconciliation backup file', { exact: true }).and(l.locator('input[type="file"]')).setInputFiles(jsonFile('ghostpay-reconciliation-encrypted.json', text));
  await l.getByRole('button', { name: 'Preview encrypted backup' }).click();
}

/** Imports the ledger backup: the payment is history only, and neither its row nor its invoice may read as verified. */
async function importLedgerAsHistory(page: Page, l: Locator, text: string, paid: Paid): Promise<void> {
  await expect(l.getByText('No records saved.')).toBeVisible({ timeout: 30_000 });
  await previewLedgerBackup(l, text);
  await expect(l.getByText(/^1 historical observation; 1 registered invoice; 0 archived receipts/)).toBeVisible({ timeout: 30_000 });
  await l.getByRole('button', { name: 'Activate previewed historical records' }).click();
  await expect(recordOf(l, paid.hash)).toHaveCount(1, { timeout: 30_000 });
  await expect(recordOf(l, paid.hash)).toContainText('Imported historical observation — untrusted until independently rescanned.');
  await expect(l.getByText('Linked to a verified observation.', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Linked total equals the expected net amount.', { exact: true })).toHaveCount(0);
}

/** The rescanned payment upgrades the imported row: still one record, now verified and linked to the one invoice. */
async function verifyLedgerRow(l: Locator, paid: Paid): Promise<void> {
  await l.getByRole('button', { name: 'Add verified payment to ledger' }).click();
  await expect(recordOf(l, paid.hash)).toContainText('Router-verified when scanned; historical observation, not current payment proof.', { timeout: 30_000 });
  await expect(recordOf(l, paid.hash)).toHaveCount(1);
  await expect(l.getByText('1 stored record in the current seller and chain scope.')).toBeVisible();
  await expect(l.getByText('Linked to a verified observation.', { exact: true })).toHaveCount(1);
  await expect(l.getByText('Linked total equals the expected net amount.', { exact: true })).toHaveCount(1);
}

async function openSweep(page: Page, stealth: Address): Promise<Locator> {
  await openScan(page);
  await matchOf(page, stealth).getByRole('button', { name: 'Sweep this payment' }).click();
  const sweep = sweepView(page);
  await expect(sweep.locator('code', { hasText: stealth })).toBeVisible();
  return sweep;
}

async function prepareSweep(sweep: Locator, destination: Address, balance: string): Promise<void> {
  await sweep.getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(balanceShown(sweep)).toHaveText(balance, { timeout: 30_000 });
  await sweep.getByLabel(/Directly/).check();
  await sweep.getByLabel('Destination address (your own wallet)').fill(destination);
}

const balanceShown = (sweep: Locator): Locator => sweep.locator('dl.details').first().getByText('Balance on chain', { exact: true }).locator('xpath=following-sibling::dd[1]');
const sweepLock = (sweep: Locator, title: string): Locator => sweep.getByRole('note').filter({ has: sweep.page().locator('.notice-title', { hasText: title }) });
const NET_TEXT = '0.49875 ETH';

/** The signed bytes are a transfer from `owner` to `destination` for exactly `value` on 84532. */
async function checkSignedSweep(raw: Hex, o: { readonly owner: Address; readonly destination: Address; readonly value: bigint; readonly nonce: number }): Promise<Hex> {
  const signed = raw as `0x02${string}`;
  const tx = parseTransaction(signed);
  expect(tx).toMatchObject({ chainId: 84532, value: o.value });
  expect(tx.nonce ?? 0).toBe(o.nonce);
  expect(getAddress(tx.to ?? '0x')).toBe(o.destination);
  expect(await recoverTransactionAddress({ serializedTransaction: signed })).toBe(o.owner);
  return keccak256(raw);
}

/** Exact money after the one sweep of `stealth`: everything but the gas arrived, and the address signed once. */
async function expectSweptOnce(chain: Chain, o: { readonly stealth: Address; readonly destination: Address; readonly destinationBefore: bigint; readonly hash: Hex; readonly value: bigint }): Promise<void> {
  expect((await chain.mined(o.hash)).status).toBe('0x1');
  expect((await chain.balance(o.destination)) - o.destinationBefore).toBe(o.value);
  expect(await chain.balance(o.stealth)).toBe(NET - o.value - await chain.gasOf(o.hash));
  expect(await chain.pendingNonce(o.stealth)).toBe(1);
}

/** Sweeps the whole payment in the UI with one signature, waits for "Included on chain" and checks the chain. */
async function sweepOnce(page: Page, matrix: Matrix, paid: Paid, destination: Address): Promise<{ readonly sweep: Locator; readonly hash: Hex }> {
  const { chain, net } = matrix;
  const destinationBefore = await chain.balance(destination);
  const sent = net.sentRaw.length;
  const sweep = await openSweep(page, paid.stealth);
  await prepareSweep(sweep, destination, NET_TEXT);
  const review = await reviewSweep(sweep, { asset: 'ETH', balance: NET, destination });
  expect(net.sentRaw).toHaveLength(sent);
  await review.sign.click();
  await expect.poll(() => net.sentRaw.length, { timeout: 60_000 }).toBe(sent + 1);
  const hash = await checkSignedSweep(net.sentRaw[sent] ?? '0x', { owner: paid.stealth, destination, value: review.net, nonce: 0 });
  await expect(sweep.getByRole('note').filter({ hasText: hash })).toHaveCount(1);
  await sweep.getByRole('button', { name: 'Check status', exact: true }).click();
  await expect(sweepLock(sweep, 'Included on chain')).toHaveCount(1, { timeout: 30_000 });
  await expectSweptOnce(chain, { stealth: paid.stealth, destination, destinationBefore, hash, value: review.net });
  return { sweep, hash };
}

/** A new visit to Sweep finds only gas dust: refused before signing, nothing broadcast, nothing moved. */
async function secondSweepRefused(page: Page, matrix: Matrix, paid: Paid, destination: Address): Promise<void> {
  const { chain, net } = matrix;
  const sent = net.sentRaw.length;
  const before = [await chain.balance(paid.stealth), await chain.balance(destination), await chain.pendingNonce(paid.stealth)];
  const sweep = await openSweep(page, paid.stealth);
  await sweep.getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(balanceShown(sweep)).not.toHaveText(/not read yet|unknown/);
  await sweep.getByLabel(/Directly/).check();
  await sweep.getByLabel('Destination address (your own wallet)').fill(destination);
  await sweep.getByRole('button', { name: 'Review direct sweep', exact: true }).click();
  await expect(sweep.getByText('The balance does not cover the network fee.', { exact: false })).toBeVisible({ timeout: 30_000 });
  await expect(sweep.getByRole('button', { name: 'Sign and broadcast directly', exact: true })).toBeDisabled();
  expect(net.sentRaw).toHaveLength(sent);
  expect([await chain.balance(paid.stealth), await chain.balance(destination), await chain.pendingNonce(paid.stealth)]).toEqual(before);
}

/** Seller, registered invoice, one final payment, scanned and recorded, ledger backed up; NOT swept. */
async function sellerWithRecordedPayment(matrix: Matrix, description: string): Promise<SellerBackup & { readonly paid: Paid; readonly link: string; readonly ledgerBackup: string }> {
  const seller = await newSeller(matrix);
  const link = await createPagesInvoice(seller.page, matrix.site, { description, register: true });
  const payer = matrix.profile('payer');
  const { paid } = await pay(matrix, payer, matrix.wallet(ACCOUNTS.payer), link);
  await payer.close();
  await matrix.chain.mine(FINALITY + 1);
  await scanFinds(seller.page, [paid]);
  const ledgerBackup = await recordAndBackUpLedger(seller.page, paid);
  return { ...seller, paid, link, ledgerBackup };
}

async function compareInventory(page: Page, inventory: string, files: readonly ReturnType<typeof jsonFile>[]): Promise<void> {
  const keys = keysView(page);
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  await keys.getByText('Encrypted backup inventory', { exact: true }).click();
  await keys.getByRole('button', { name: 'Check saved inventory' }).click();
  await keys.getByLabel('Encrypted inventory file').setInputFiles(jsonFile('ghostpay-backup-inventory.json', inventory));
  await keys.getByLabel('Saved backup files', { exact: true }).setInputFiles([...files]);
  await keys.getByLabel('Inventory passphrase', { exact: true }).fill(EXPORT_PASS);
  await keys.getByRole('button', { name: 'Compare saved files' }).click();
  await expect(keys.getByText(/^All selected files match the inventory\./)).toBeVisible({ timeout: 60_000 });
}

test('[B1] the seller browser is gone: keystore and ledger backup in a new profile find the unswept payment, verify it once and sweep it once', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithRecordedPayment(matrix, 'seller restore');
  const { paid, ledgerBackup } = seller;
  // The inventory names both saved files, so the new profile can check them before any key is loaded.
  const saved = [jsonFile('ghostpay-keystore.json', seller.keystore), jsonFile('ghostpay-reconciliation-encrypted.json', ledgerBackup)];
  const keys = keysView(seller.page);
  await nav(seller.page).getByRole('button', { name: 'Seller keys' }).click();
  await keys.getByText('Encrypted backup inventory', { exact: true }).click();
  await keys.getByLabel('Saved backup files', { exact: true }).setInputFiles(saved);
  await keys.getByLabel('Inventory passphrase', { exact: true }).fill(EXPORT_PASS);
  await keys.getByLabel('Repeat inventory passphrase', { exact: true }).fill(EXPORT_PASS);
  const inventory = await savedDownload(seller.page, () => keys.getByRole('button', { name: 'Download encrypted inventory' }).click());
  await seller.profile.kill();

  const { page } = await brandNew(matrix, 'restored');
  const calls = net.methods.length;
  await compareInventory(page, inventory.text, saved);
  await importKeystore(page, seller.keystore);
  expect(await identityOf(page)).toEqual(seller.identity);
  expect(net.methods).toHaveLength(calls);

  await configureRpc(page, APP_RPC);
  await scanFinds(page, [paid]);
  const l = await unlockLedger(page);
  await importLedgerAsHistory(page, l, ledgerBackup, paid);
  await verifyLedgerRow(l, paid);

  await sweepOnce(page, matrix, paid, ACCOUNTS.destination);
  await secondSweepRefused(page, matrix, paid, ACCOUNTS.destination);
  expect(net.sentRaw).toHaveLength(1);
  expect(await chain.payments()).toHaveLength(1);
});

/** Proves possession of the loaded keys with the downloaded keystore and sets the new file's passphrase. */
async function authorizeExport(panel: Locator, keystore: string): Promise<void> {
  await panel.getByRole('radio', { name: 'Use my keystore backup file' }).check();
  await panel.getByLabel('Keystore backup file of the loaded keys').setInputFiles(jsonFile('ghostpay-keystore.json', keystore));
  await panel.getByLabel('Passphrase of the keystore backup file').fill(KEYSTORE_PASS);
  await panel.getByLabel('New passphrase for the export file (at least 14 characters)').fill(EXPORT_PASS);
  await panel.getByLabel('Repeat the export file passphrase').fill(EXPORT_PASS);
}

/** Opens a stealth export in Seller keys > "Recover from a file". */
async function openExportFile(page: Page, name: string, text: string): Promise<Locator> {
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  const open = page.getByTestId('stealth-export-open');
  await open.getByLabel('Recovery file').setInputFiles(jsonFile(name, text));
  await open.getByLabel('Export file passphrase').fill(EXPORT_PASS);
  await open.getByTestId('stealth-export-open-submit').click();
  return open;
}

test('[B1b] only the master backup is left: a new profile loads it with a new invoice signer, finds the real payment and sweeps it once', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await newSeller(matrix);
  const link = await createPagesInvoice(seller.page, matrix.site, { description: 'master only' });
  const { paid } = await pay(matrix, matrix.profile('payer'), matrix.wallet(ACCOUNTS.payer), link);
  await chain.mine(FINALITY + 1);
  await nav(seller.page).getByRole('button', { name: 'Seller keys' }).click();
  const panel = seller.page.getByTestId('stealth-master-backup');
  await authorizeExport(panel, seller.keystore);
  const master = await savedDownload(seller.page, () => panel.getByTestId('stealth-master-download').click());
  expect(master.name).toBe('ghostpay-stealth-master.json');
  await seller.profile.kill();

  const { page } = await brandNew(matrix, 'restored');
  const open = await openExportFile(page, master.name, master.text);
  await expect(open.getByTestId('stealth-export-open-master')).toBeVisible({ timeout: 60_000 });
  await open.getByRole('button', { name: 'Load these spending and viewing keys' }).click();
  await expect(open).toContainText('Spending and viewing keys loaded from the master backup, with a new invoice-signing key.');
  const identity = await identityOf(page);
  expect(identity.meta).toBe(seller.identity.meta);
  expect(identity.signer).not.toBe(seller.identity.signer);

  await configureRpc(page, APP_RPC);
  await scanFinds(page, [paid]);
  await sweepOnce(page, matrix, paid, ACCOUNTS.destination);
  await secondSweepRefused(page, matrix, paid, ACCOUNTS.destination);
  expect(net.sentRaw).toHaveLength(1);
  expect(await chain.payments()).toHaveLength(1);
});

test('[B1c] a sweep is still pending when the browser dies: the restored profile must not sign a second one, and the first one alone moves the money', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithRecordedPayment(matrix, 'sweep still pending');
  const { paid } = seller;
  const destinationBefore = await chain.balance(ACCOUNTS.destination);
  const otherBefore = await chain.balance(ACCOUNTS.otherDestination);
  await chain.automine(false);
  const first = await openSweep(seller.page, paid.stealth);
  await prepareSweep(first, ACCOUNTS.destination, NET_TEXT);
  const review = await reviewSweep(first, { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
  await review.sign.click();
  await expect.poll(() => sweepJournal(seller.page)).toMatchObject([{ owner: paid.stealth, nonce: 0, status: 'submitted' }]);
  const hash = await checkSignedSweep(net.sentRaw[0] ?? '0x', { owner: paid.stealth, destination: ACCOUNTS.destination, value: review.net, nonce: 0 });
  await seller.profile.kill();

  // This restore brings no sweep records file, so only the chain can tell the new profile about the pending sweep.
  const { page } = await brandNew(matrix, 'restored');
  await importKeystore(page, seller.keystore);
  await configureRpc(page, APP_RPC);
  await scanFinds(page, [paid]);
  const l = await unlockLedger(page);
  await importLedgerAsHistory(page, l, seller.ledgerBackup, paid);
  await verifyLedgerRow(l, paid);
  // geth estimates on the latest block. anvil uses the pending one, which would refuse here for another reason.
  net.fault = (method) => (method === 'eth_estimateGas' ? { kind: 'answer', result: '0x5208' } : undefined);
  const sweep = await openSweep(page, paid.stealth);
  await prepareSweep(sweep, ACCOUNTS.otherDestination, NET_TEXT);
  await sweep.getByRole('button', { name: 'Review direct sweep', exact: true }).click();
  const refusal = sweep.getByRole('alert').filter({ hasText: 'A sweep from this address may still be pending.' });
  const sign = sweep.getByRole('button', { name: 'Sign and broadcast directly', exact: true });
  await expect.poll(async () => await refusal.count() > 0 || await sign.isEnabled(), { timeout: 30_000 }).toBe(true);
  await expect(sign, 'a second sweep behind the pending one is ready to sign').toBeDisabled();
  await expect(refusal).toHaveCount(1);
  expect(await sweepJournal(page)).toEqual([]);
  expect(net.sentRaw).toHaveLength(1);
  net.fault = undefined;

  await chain.mine(1);
  await chain.automine(true);
  await expectSweptOnce(chain, { stealth: paid.stealth, destination: ACCOUNTS.destination, destinationBefore, hash, value: review.net });
  await secondSweepRefused(page, matrix, paid, ACCOUNTS.otherDestination);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(otherBefore);
  expect(net.sentRaw).toHaveLength(1);
});

test('[B1d] a signed sweep never reached the network before the browser died: the restored profile sweeps once and the old signature is worthless', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithRecordedPayment(matrix, 'sweep never sent');
  const { paid } = seller;
  const otherBefore = await chain.balance(ACCOUNTS.otherDestination);
  const first = await openSweep(seller.page, paid.stealth);
  await prepareSweep(first, ACCOUNTS.otherDestination, NET_TEXT);
  const review = await reviewSweep(first, { asset: 'ETH', balance: NET, destination: ACCOUNTS.otherDestination });
  net.fault = (method) => (method === 'eth_sendRawTransaction' ? { kind: 'drop' } : undefined);
  await review.sign.click();
  await expect(sweepLock(first, 'Outcome unknown')).toHaveCount(1, { timeout: 60_000 });
  await expect.poll(() => sweepJournal(seller.page)).toMatchObject([{ owner: paid.stealth, nonce: 0, status: 'unknown-after-handoff' }]);
  await seller.profile.kill();
  net.fault = undefined;
  expect(net.withheldRaw).toHaveLength(1);
  expect(net.sentRaw).toHaveLength(0);

  const { page } = await brandNew(matrix, 'restored');
  await importKeystore(page, seller.keystore);
  await configureRpc(page, APP_RPC);
  await scanFinds(page, [paid]);
  const l = await unlockLedger(page);
  await importLedgerAsHistory(page, l, seller.ledgerBackup, paid);
  await verifyLedgerRow(l, paid);
  await sweepOnce(page, matrix, paid, ACCOUNTS.destination);

  // Whoever still holds the first signed transaction cannot use it: its nonce is spent.
  await expect(chain.call('eth_sendRawTransaction', [net.withheldRaw[0]])).rejects.toThrow(/nonce too low/);
  await secondSweepRefused(page, matrix, paid, ACCOUNTS.otherDestination);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(otherBefore);
  expect(net.sentRaw).toHaveLength(1);
});

const attempts = (page: Page): Locator => page.getByRole('region', { name: 'Wallet attempt journal' });

async function backUpAttempts(page: Page, hash?: string): Promise<string> {
  await page.getByRole('button', { name: 'Back up wallet attempts' }).click();
  await page.getByLabel('Wallet attempts passphrase', { exact: true }).fill(EXPORT_PASS);
  await page.getByLabel('Repeat wallet attempts passphrase').fill(EXPORT_PASS);
  const file = await savedDownload(page, () => page.getByRole('button', { name: 'Download encrypted attempts' }).click());
  expect(file.name).toBe('ghostpay-wallet-attempts.txt');
  if (hash !== undefined) expect(file.text).not.toContain(hash);
  return file.text;
}

async function submitAttemptsBackup(page: Page, text: string, passphrase: string, merge = true): Promise<void> {
  await page.getByLabel('Encrypted wallet attempts file').setInputFiles({ name: 'ghostpay-wallet-attempts.txt', mimeType: 'text/plain', buffer: Buffer.from(text, 'utf8') });
  await page.getByLabel('Wallet attempts passphrase', { exact: true }).fill(passphrase);
  await page.getByRole('button', { name: 'Check this file' }).click();
  if (merge) await page.getByRole('button', { name: 'Restore and merge attempts' }).click({ timeout: 60_000 });
}

/** Restores the attempts file before any wallet or RPC is used in this profile. */
async function restoreAttempts(page: Page, net: MatrixNetwork, text: string): Promise<void> {
  const calls = net.methods.length;
  await nav(page).getByRole('button', { name: 'Pay', exact: true }).click();
  await page.getByRole('button', { name: 'Restore wallet attempts' }).click();
  await submitAttemptsBackup(page, text, EXPORT_PASS);
  await expect(page.getByText('Wallet attempts restored. Check your wallet and the chain for the outcome of each payment.')).toBeVisible({ timeout: 60_000 });
  await expect(attempts(page)).toContainText('Connect the relevant wallet account and chain to reveal its attempts.');
  expect(net.methods).toHaveLength(calls);
}

/** Goes all the way to the send button for the paid invoice; the app must refuse before the wallet is asked. */
async function retryRefused(page: Page, matrix: Matrix, wallet: MatrixWallet, link: string): Promise<void> {
  const { chain } = matrix;
  const sends = wallet.sends.length;
  const before = [await chain.balance(wallet.account), await chain.pendingNonce(wallet.account), (await chain.payments()).length];
  await openFresh(page, link);
  await reviewToFinalCheck(page, chain.state.router, wallet.name);
  await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect(page.getByText('A previous wallet attempt for this action already exists in this browser profile.', { exact: false })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Submitted' })).toHaveCount(0);
  expect(wallet.sends).toHaveLength(sends);
  expect([await chain.balance(wallet.account), await chain.pendingNonce(wallet.account), (await chain.payments()).length]).toEqual(before);
}

async function openWalletHistory(page: Page, walletName: string): Promise<Locator> {
  await nav(page).getByRole('button', { name: 'Pay', exact: true }).click();
  const panel = attempts(page);
  await panel.getByLabel('Network for wallet history').selectOption('84532');
  await panel.getByRole('button', { name: 'Find wallet for history' }).click();
  await panel.getByRole('button', { name: `Connect ${walletName}`, exact: true }).click();
  return panel;
}

const CONFIRMED = 'The RPC confirmed execution of this transaction.';
const UNRESOLVED = 'Outcome unknown. Keep tracking this attempt and check your wallet before retrying.';
const INCLUDED = 'Included in a canonical block. Waiting for the chain’s configured confirmation depth.';

test('[B2] the payer browser is gone: the restored attempts file refuses the paid invoice for every wallet account, resolves its outcome, and still lets another invoice be paid', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await newSeller(matrix);
  const link = await createPagesInvoice(seller.page, matrix.site, { description: 'payer restore' });
  const nextLink = await createPagesInvoice(seller.page, matrix.site, { description: 'the next bill' });
  const payer = matrix.profile('payer');
  const original = matrix.wallet(ACCOUNTS.payer);
  const { page: paidPage, paid } = await pay(matrix, payer, original, link);
  const backup = await backUpAttempts(paidPage, paid.hash);
  await payer.kill();

  const { profile, page } = await brandNew(matrix, 'payer-restored');
  await nav(page).getByRole('button', { name: 'Pay', exact: true }).click();
  await page.getByRole('button', { name: 'Restore wallet attempts' }).click();
  await submitAttemptsBackup(page, backup, KEYSTORE_PASS, false);
  await expect(page.getByRole('alert').filter({ hasText: 'Could not confirm the restore.' })).toContainText('A failed restore cannot show that a payment failed. Check your wallet before paying.', { timeout: 60_000 });
  expect(await walletJournal(page)).toEqual([]);
  await page.reload();
  await restoreAttempts(page, net, backup);
  expect(await walletJournal(page)).toMatchObject([{ status: 'submitted', hash: paid.hash, chainId: 84532, kind: 'payment' }]);
  await expect(attempts(page)).not.toContainText(paid.hash);
  await configureRpc(page, APP_RPC);
  await page.close();

  const same = matrix.wallet(ACCOUNTS.payer);
  const samePage = await profile.tab(same);
  await retryRefused(samePage, matrix, same, link);
  const other = matrix.wallet(ACCOUNTS.secondPayer);
  const otherPage = await profile.tab(other);
  await retryRefused(otherPage, matrix, other, link);
  await otherPage.close();

  const history = await profile.tab(same).then((p) => openWalletHistory(p, same.name));
  const row = history.getByRole('listitem').filter({ hasText: paid.hash });
  await row.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(row.getByRole('status')).toHaveText(INCLUDED, { timeout: 30_000 });
  await chain.mine(FINALITY);
  await row.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(row.getByRole('status')).toHaveText(CONFIRMED, { timeout: 30_000 });
  expect((await chain.payments()).map((p) => p.hash)).toEqual([paid.hash]);
  expect(await chain.balance(paid.stealth)).toBe(NET);

  // The guard is for the paid invoice only.
  const { paid: next } = await pay(matrix, profile, matrix.wallet(ACCOUNTS.payer), nextLink);
  expect((await chain.payments()).map((p) => p.hash)).toEqual([paid.hash, next.hash]);
  expect(original.sends).toHaveLength(1);
  expect([...same.sends, ...other.sends]).toEqual([]);
  expect(net.sentRaw).toEqual([]);
});

test('[B2b] the wallet broadcast but never answered: the restored file still blocks the invoice, says the outcome is unknown, and the seller finds the one payment', async ({ matrix }) => {
  const { chain } = matrix;
  const seller = await newSeller(matrix);
  const link = await createPagesInvoice(seller.page, matrix.site, { description: 'no wallet answer' });
  const payer = matrix.profile('payer');
  const silent = matrix.wallet(ACCOUNTS.payer);
  silent.mode = 'broadcast-no-reply';
  const before = await chain.balance(ACCOUNTS.payer);
  const feeBefore = await chain.balance(chain.state.feeRecipient);
  const page = await payer.tab(silent);
  await openFresh(page, link);
  await reviewToFinalCheck(page, chain.state.router, silent.name);
  await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect.poll(() => silent.unreported.length).toBe(1);
  await expect.poll(() => walletJournal(page)).toMatchObject([{ status: 'unknown', chainId: 84532, kind: 'payment' }]);
  await page.reload();
  await openWalletHistory(page, silent.name);
  const backup = await backUpAttempts(page, silent.unreported[0]);
  await payer.kill();

  const { profile, page: restored } = await brandNew(matrix, 'payer-restored');
  await restoreAttempts(restored, matrix.net, backup);
  const [record, ...more] = await walletJournal(restored);
  expect(more).toEqual([]);
  expect(record).toMatchObject({ status: 'unknown', chainId: 84532, kind: 'payment' });
  expect(record?.hash).toBeUndefined();
  await configureRpc(restored, APP_RPC);
  await restored.close();

  const same = matrix.wallet(ACCOUNTS.payer);
  const samePage = await profile.tab(same);
  const history = await openWalletHistory(samePage, same.name);
  await expect(history.getByRole('listitem')).toHaveCount(1);
  await expect(history).toContainText('Outcome unknown; check your wallet before retrying.');
  for (const wrong of [CONFIRMED, INCLUDED, 'Returned hash:', 'reverted']) await expect(history).not.toContainText(wrong);
  await retryRefused(samePage, matrix, same, link);
  const other = matrix.wallet(ACCOUNTS.secondPayer);
  await retryRefused(await profile.tab(other), matrix, other, link);

  const [paid, ...extra] = await chain.payments();
  if (paid === undefined) throw new Error('the payment is not on the chain');
  expect(extra).toEqual([]);
  expect(paid.hash).toBe(silent.unreported[0]);
  expect(await chain.balance(paid.stealth)).toBe(NET);
  expect((await chain.balance(chain.state.feeRecipient)) - feeBefore).toBe(FEE);
  expect(await chain.balance(ACCOUNTS.payer)).toBe(before - PRICE - await chain.gasOf(paid.hash));
  expect([...same.sends, ...other.sends]).toEqual([]);
  // The payer cannot resolve this alone; asking the seller is the way forward, and the seller's scan does answer it.
  await chain.mine(FINALITY + 1);
  await scanFinds(seller.page, [paid]);
});

/** The repository's standalone decoder (node:crypto and noble only), run as its own process with the passphrase on stdin. */
function decodeKeypairFile(text: string, chainId: number): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ghostpay-matrix-keypair-'));
  try {
    const file = join(dir, 'ghostpay-stealth-keypair.json');
    writeFileSync(file, text);
    const script = resolve('../../scripts/recovery/stealth-export-recover.mjs');
    return spawnSync(process.execPath, [script, file, '--expected-chain', String(chainId), '--reveal-private-keys'], { input: `${EXPORT_PASS}\n`, encoding: 'utf8', timeout: 60_000 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('[B3] one payment\'s key file works without GhostPay: it opens only that address, another signer empties it, and the app then refuses to sweep it again', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await newSeller(matrix);
  const firstLink = await createPagesInvoice(seller.page, matrix.site, { description: 'exported payment' });
  const secondLink = await createPagesInvoice(seller.page, matrix.site, { description: 'kept payment' });
  const { paid: exported } = await pay(matrix, matrix.profile('payer'), matrix.wallet(ACCOUNTS.payer), firstLink);
  const { paid: kept } = await pay(matrix, matrix.profile('second-payer'), matrix.wallet(ACCOUNTS.secondPayer), secondLink);
  await chain.mine(FINALITY + 1);
  await scanFinds(seller.page, [exported, kept]);
  const details = await openDetails(matchOf(seller.page, exported.stealth));
  await authorizeExport(details, seller.keystore);
  const file = await savedDownload(seller.page, () => details.getByTestId('stealth-export-encrypted').click());
  expect(file.name).toBe('ghostpay-stealth-keypair.json');
  await seller.profile.kill();

  const refused = decodeKeypairFile(file.text, 1);
  expect([refused.status, refused.stdout]).toEqual([1, '']);
  expect(refused.stderr).toContain('the file is for a different chain');
  const opened = decodeKeypairFile(file.text, 84532);
  expect(opened.status, opened.stderr).toBe(0);
  const { chainId, count, payments } = JSON.parse(opened.stdout) as { chainId: number; count: number; payments: { stealthAddress: Address; privateKey: string }[] };
  expect({ chainId, count, addresses: payments.map((p) => p.stealthAddress) }).toEqual({ chainId: 84532, count: 1, addresses: [exported.stealth] });
  const privateKey = `0x${(payments[0]?.privateKey ?? '').replace(/^0x/, '')}` as const;

  // Any signer can spend it. No GhostPay code and no browser takes part here.
  const signer = privateKeyToAccount(privateKey);
  expect(signer.address).toBe(exported.stealth);
  const destinationBefore = await chain.balance(ACCOUNTS.destination);
  const gasPrice = 2n * BigInt(await chain.call<Hex>('eth_gasPrice'));
  const value = NET - 21_000n * gasPrice;
  const raw = await signer.signTransaction({ type: 'legacy', chainId: 84532, nonce: 0, to: ACCOUNTS.destination, value, gas: 21_000n, gasPrice });
  const spend = await chain.call<Hex>('eth_sendRawTransaction', [raw]);
  await expect.poll(async () => (await chain.receipt(spend))?.status).toBe('0x1');
  expect(await chain.gasOf(spend)).toBe(21_000n * gasPrice);
  expect((await chain.balance(ACCOUNTS.destination)) - destinationBefore).toBe(value);
  expect(await chain.balance(exported.stealth)).toBe(0n);
  expect(await chain.balance(kept.stealth)).toBe(NET);

  // The same file in a profile without seller keys gives the same key, without any RPC.
  const { page: keyless } = await brandNew(matrix, 'keyless');
  const calls = net.methods.length;
  const open = await openExportFile(keyless, file.name, file.text);
  const result = open.getByTestId('stealth-export-open-keypair');
  await expect(result).toContainText('1 payment key on Base Sepolia (chain ID 84532), scope: single payment', { timeout: 60_000 });
  await result.getByRole('button', { name: `Download private key for ${exported.stealth}` }).click();
  const plain = await savedDownload(keyless, () => result.getByRole('button', { name: 'Download the private key' }).click());
  expect(plain.text).toContain(exported.stealth);
  expect(plain.text.includes(privateKey), 'the plain file holds the same key').toBe(true);
  expect(net.methods).toHaveLength(calls);

  // The restored seller still finds both payments. The emptied one cannot be swept again, the other one can.
  const { page } = await brandNew(matrix, 'restored');
  await importKeystore(page, seller.keystore);
  await configureRpc(page, APP_RPC);
  await scanFinds(page, [exported, kept]);
  const emptied = await openSweep(page, exported.stealth);
  await prepareSweep(emptied, ACCOUNTS.destination, '0 ETH');
  await expect(emptied.getByRole('button', { name: 'Review direct sweep', exact: true })).toBeDisabled();
  await expect(emptied.getByRole('button', { name: 'Sign and broadcast directly', exact: true })).toBeDisabled();
  expect(net.sentRaw).toEqual([]);
  await sweepOnce(page, matrix, kept, ACCOUNTS.otherDestination);
  expect(await chain.balance(exported.stealth)).toBe(0n);
  expect(await chain.nonce(exported.stealth)).toBe(1);
  expect(net.sentRaw).toHaveLength(1);
  expect(await chain.payments()).toHaveLength(2);
});

const WRONG_ID = '0xaa36a7'; // 11155111, Ethereum Sepolia
const wrongChainId = (method: string): Fault | undefined => (method === 'eth_chainId' ? { kind: 'answer', result: WRONG_ID } : undefined);

/** Saves an RPC that serves another chain: the test says so, saving is still the user's choice. */
async function saveWrongRpc(page: Page): Promise<void> {
  await nav(page).getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Base Sepolia RPC URL', { exact: true }).fill(APP_RPC);
  await page.getByRole('button', { name: 'Test primary RPC for Base Sepolia' }).click();
  await expect(page.getByText('Failed: the endpoint is unreachable or reports a different chain.')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Connected. The endpoint reports the expected chain id.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved.', { exact: true })).toBeVisible();
}

test('[W1] the restored seller profile gets an RPC of another chain: nothing is scanned, the ledger refuses the wrong network, and the right RPC finishes the restore', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithRecordedPayment(matrix, 'wrong chain restore');
  const { paid } = seller;
  await seller.profile.kill();

  net.fault = wrongChainId;
  const { page } = await brandNew(matrix, 'restored');
  await importKeystore(page, seller.keystore);
  expect(await identityOf(page)).toEqual(seller.identity);
  await saveWrongRpc(page);
  const calls = net.methods.length;
  await startScan(page);
  await expect(page.getByRole('alert').filter({ hasText: 'Blocked by a safety check (CHAIN_MISMATCH).' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/^Finished\./)).toHaveCount(0);
  await expect(page.getByText(/\d+ payments found/)).toHaveCount(0);
  await expect(scanMatches(page)).toHaveCount(0);
  expect([...new Set(net.methods.slice(calls))]).toEqual(['eth_chainId']);
  await expect(page.getByLabel('Resume from checkpoint')).toHaveCount(0);

  await openScan(page, 'Ethereum Sepolia');
  let l = await unlockLedger(page);
  await previewLedgerBackup(l, seller.ledgerBackup);
  await expect(l.getByRole('alert').filter({ hasText: 'Encrypted reconciliation data belongs to another seller or chain scope.' })).toBeVisible({ timeout: 30_000 });
  await expect(l.getByRole('button', { name: 'Activate previewed historical records' })).toHaveCount(0);
  await expect(l.getByText('No records saved.')).toBeVisible();
  await openScan(page);
  l = await unlockLedger(page);
  await importLedgerAsHistory(page, l, seller.ledgerBackup, paid);

  net.fault = undefined;
  await configureRpc(page, APP_RPC);
  await scanFinds(page, [paid]);
  l = await unlockLedger(page);
  await verifyLedgerRow(l, paid);
  await sweepOnce(page, matrix, paid, ACCOUNTS.destination);
  await secondSweepRefused(page, matrix, paid, ACCOUNTS.destination);
  expect(net.sentRaw).toHaveLength(1);
  expect(await chain.payments()).toHaveLength(1);
});

test('[W1b] the restored payer profile gets an RPC of another chain: the paid invoice stays "outcome unknown" and blocked until the right RPC confirms it', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await newSeller(matrix);
  const link = await createPagesInvoice(seller.page, matrix.site, { description: 'wrong chain payer' });
  const payer = matrix.profile('payer');
  const { page: paidPage, paid } = await pay(matrix, payer, matrix.wallet(ACCOUNTS.payer), link);
  const backup = await backUpAttempts(paidPage, paid.hash);
  await payer.kill();
  await chain.mine(FINALITY);
  const before = await chain.balance(ACCOUNTS.payer);

  net.fault = wrongChainId;
  const same = matrix.wallet(ACCOUNTS.payer);
  const { page } = await brandNew(matrix, 'payer-restored', same);
  await restoreAttempts(page, net, backup);
  await saveWrongRpc(page);
  const history = await openWalletHistory(page, same.name);
  const row = history.getByRole('listitem').filter({ hasText: paid.hash });
  await row.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(row.getByRole('alert')).toContainText(UNRESOLVED, { timeout: 30_000 });
  await expect(row.getByRole('status')).toHaveCount(0);
  for (const wrong of [CONFIRMED, INCLUDED, 'reverted']) await expect(history).not.toContainText(wrong);
  expect(await walletJournal(page)).toMatchObject([{ hash: paid.hash, status: 'submitted' }]);
  await openFresh(page, link);
  await expect(page.getByRole('alert').filter({ hasText: 'Blocked by a safety check (CHAIN_MISMATCH).' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Send payment in my wallet' })).toHaveCount(0);

  net.fault = undefined;
  await configureRpc(page, APP_RPC);
  const again = await openWalletHistory(page, same.name);
  const settled = again.getByRole('listitem').filter({ hasText: paid.hash });
  await settled.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(settled.getByRole('status')).toHaveText(CONFIRMED, { timeout: 30_000 });
  await retryRefused(page, matrix, same, link);
  expect(same.sends).toEqual([]);
  expect(await chain.balance(ACCOUNTS.payer)).toBe(before);
  expect(await chain.balance(paid.stealth)).toBe(NET);
  expect((await chain.payments()).map((p) => p.hash)).toEqual([paid.hash]);
});

/** The encrypted ledger and scan history rows as stored, read without creating or upgrading the database. */
function storedLedgerRows(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const name = 'ghostpay-reconciliation-encrypted';
    if (!(await indexedDB.databases()).some((d) => d.name === name)) throw new Error('no encrypted ledger database');
    const done = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolveResult, reject) => {
      request.onsuccess = () => { resolveResult(request.result); };
      request.onerror = () => { reject(new Error('IndexedDB read failed')); };
    });
    const db = await done(indexedDB.open(name));
    try {
      const rows: unknown[] = [];
      for (const store of Array.from(db.objectStoreNames)) {
        const source = db.transaction(store, 'readonly').objectStore(store);
        const [keys, values] = await Promise.all([done(source.getAllKeys()), done(source.getAll())]);
        rows.push([store, keys, values]);
      }
      return JSON.stringify(rows);
    } finally { db.close(); }
  });
}

const scanIdle = async (page: Page): Promise<void> => { await expect(page.getByRole('button', { name: 'Start scan', exact: true })).toBeEnabled({ timeout: 60_000 }); };

/** Everything after the scan's opening checks goes to another chain that is as long as this one, as after a provider switch. */
async function switchDuringScan(matrix: Matrix): Promise<{ readonly forwarded: () => number }> {
  const foreign = await matrix.foreignChain(11155111);
  await foreign.mine(await matrix.chain.head() + 20);
  let opened = false;
  let forwarded = 0;
  matrix.net.fault = (method) => {
    if (method === 'eth_getCode') opened = true;
    if (!opened || (forwarded === 0 && method !== 'eth_getBlockByNumber')) return undefined;
    forwarded += 1;
    return { kind: 'forward', to: foreign };
  };
  return { forwarded: () => forwarded };
}

test('[W2a] the RPC serves another chain when a saved scan resumes: nothing is read or changed, and the right RPC continues from the same checkpoint', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { page, paid } = await sellerWithRecordedPayment(matrix, 'wrong chain at resume');
  await chain.mine(5);
  const l = ledger(page);
  const checkpoint = page.getByText(/^Last durably completed block: \d+$/);
  const saved = await checkpoint.innerText();
  const rows = await storedLedgerRows(page);
  const calls = net.methods.length;
  net.fault = (method) => wrongChainId(method);
  await startScan(page, true);
  await expect(page.getByRole('alert').filter({ hasText: 'Blocked by a safety check (CHAIN_MISMATCH).' })).toBeVisible({ timeout: 30_000 });
  await scanIdle(page);
  await expect(page.getByText(/^Finished\./)).toHaveCount(0);
  await expect(page.getByText(/\d+ payments found/)).toHaveCount(0);
  expect([...new Set(net.methods.slice(calls))]).toEqual(['eth_chainId']);
  await expect(checkpoint).toHaveText(saved);
  expect(await storedLedgerRows(page)).toBe(rows);
  await expect(recordOf(l, paid.hash)).toContainText('Router-verified when scanned; historical observation, not current payment proof.');

  net.fault = undefined;
  await scanFinds(page, [paid], true);
  await expect(checkpoint).not.toHaveText(saved);
  await expect(l.getByText('Linked total equals the expected net amount.', { exact: true })).toHaveCount(1);
  await sweepOnce(page, matrix, paid, ACCOUNTS.destination);
  expect(net.sentRaw).toHaveLength(1);
  expect(await chain.payments()).toHaveLength(1);
});

test('[W2b] the RPC switches to another chain in the middle of a resumed scan: money and keys survive, the right RPC finds the payment, and only the earlier ledger backup is sure to verify it again', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithRecordedPayment(matrix, 'switch while resuming');
  const { page, paid } = seller;
  await chain.mine(5);
  const wrong = await switchDuringScan(matrix);
  await startScan(page, true);
  await expect.poll(wrong.forwarded).toBeGreaterThan(0);
  await scanIdle(page);
  net.fault = undefined;
  expect(net.sentRaw).toEqual([]);
  expect(await chain.balance(paid.stealth)).toBe(NET);
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  expect(await identityOf(page)).toEqual(seller.identity);
  await openScan(page);
  const own = await unlockLedger(page);
  await expect(recordOf(own, paid.hash)).toHaveCount(1);

  await scanFinds(page, [paid]);
  await expect(recordOf(own, paid.hash)).toContainText(/Router-verified when scanned|Invalidated after a reorg/);
  openDefect('HD-1', 'an RPC that switches chain during a scan invalidates a recorded payment for good, as if it was reorged out',
    (await recordOf(own, paid.hash).innerText()).includes('Invalidated after a reorg'));
  // The backup saved before the switch still restores a verified, linked record in another profile.
  const { page: restored } = await brandNew(matrix, 'restored');
  await importKeystore(restored, seller.keystore);
  await configureRpc(restored, APP_RPC);
  await scanFinds(restored, [paid]);
  const l = await unlockLedger(restored);
  await importLedgerAsHistory(restored, l, seller.ledgerBackup, paid);
  await verifyLedgerRow(l, paid);
  await sweepOnce(page, matrix, paid, ACCOUNTS.destination);
  await secondSweepRefused(restored, matrix, paid, ACCOUNTS.destination);
  expect(net.sentRaw).toHaveLength(1);
  expect(await chain.payments()).toHaveLength(1);
});

test('[W2c] the RPC switches to another chain during the first scan: nothing foreign is shown as a payment, and resuming on the right RPC still finds and sweeps the real one', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { page } = await newSeller(matrix);
  const link = await createPagesInvoice(page, matrix.site, { description: 'switch on first scan' });
  const { paid } = await pay(matrix, matrix.profile('payer'), matrix.wallet(ACCOUNTS.payer), link);
  await chain.mine(FINALITY + 1);
  const wrong = await switchDuringScan(matrix);
  await startScan(page);
  await expect.poll(wrong.forwarded).toBeGreaterThan(0);
  await scanIdle(page);
  await expect(scanMatches(page)).toHaveCount(0);
  openDefect('HD-2', 'a scan that ended on another chain says "Finished. 0 payments" instead of naming the switched RPC',
    await page.getByText(/^Finished\./).count() > 0);
  net.fault = undefined;
  expect(await chain.balance(paid.stealth)).toBe(NET);

  await scanFinds(page, [paid], true);
  await sweepOnce(page, matrix, paid, ACCOUNTS.destination);
  await secondSweepRefused(page, matrix, paid, ACCOUNTS.destination);
  expect(net.sentRaw).toHaveLength(1);
  expect(await chain.payments()).toHaveLength(1);
});

/** A seller with one final, scanned payment and nothing swept yet. */
async function sellerReadyToSweep(matrix: Matrix, description: string): Promise<SellerBackup & { readonly paid: Paid }> {
  const seller = await newSeller(matrix);
  const link = await createPagesInvoice(seller.page, matrix.site, { description });
  const payer = matrix.profile('payer');
  const { paid } = await pay(matrix, payer, matrix.wallet(ACCOUNTS.payer), link);
  await payer.close();
  await matrix.chain.mine(FINALITY + 1);
  await scanFinds(seller.page, [paid]);
  return { ...seller, paid };
}

/** Another chain where the same one-time address holds `amount`, so only the chain itself can stop a sweep there. */
async function foreignWithFunds(matrix: Matrix, owner: Address, amount: bigint): Promise<Awaited<ReturnType<Matrix['foreignChain']>>> {
  const foreign = await matrix.foreignChain(11155111);
  await foreign.mine(await matrix.chain.head() + 20);
  await foreign.call('anvil_setBalance', [owner, `0x${amount.toString(16)}`]);
  return foreign;
}

test('[W3a] the RPC serves another chain at the balance read or at the review: nothing is signed, and the right RPC sweeps the exact balance once', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { page, paid } = await sellerReadyToSweep(matrix, 'wrong chain before signing');
  const foreign = await foreignWithFunds(matrix, paid.stealth, 3n * PRICE);
  const sweep = await openSweep(page, paid.stealth);

  // The connection drops once and comes back on another chain: the client asks for the chain id again.
  let dropped = false;
  net.fault = (method) => {
    if (!dropped) { dropped = true; return { kind: 'drop' }; }
    return wrongChainId(method);
  };
  await sweep.getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(sweep.getByRole('alert').filter({ hasText: 'Blocked by a safety check (CHAIN_MISMATCH).' })).toBeVisible({ timeout: 30_000 });
  await expect(balanceShown(sweep)).toHaveText('unknown (an RPC for this chain is required)');
  net.fault = undefined;

  // The provider switches between the balance read and the review, without any connection error.
  await prepareSweep(sweep, ACCOUNTS.destination, NET_TEXT);
  net.fault = () => ({ kind: 'forward', to: foreign });
  await sweep.getByRole('button', { name: 'Review direct sweep', exact: true }).click();
  await expect(sweep.getByRole('alert').filter({ hasText: 'The contracts on-chain do not match the deployment manifest.' })).toBeVisible({ timeout: 30_000 });
  await expect(sweep.getByRole('button', { name: 'Sign and broadcast directly', exact: true })).toBeDisabled();
  net.fault = undefined;
  expect([...net.sentRaw, ...net.withheldRaw]).toEqual([]);
  expect(await sweepJournal(page)).toEqual([]);
  expect(await chain.balance(paid.stealth)).toBe(NET);
  expect(await foreign.balance(paid.stealth)).toBe(3n * PRICE);

  await sweepOnce(page, matrix, paid, ACCOUNTS.destination);
  expect(await foreign.nonce(paid.stealth)).toBe(0);
  expect(net.sentRaw).toHaveLength(1);
});

test('[W3b] the signed sweep is handed to another chain: it cannot be used there, the outcome stays unknown across a restart, and one same-nonce replacement moves the money', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { page, paid, keystore } = await sellerReadyToSweep(matrix, 'broadcast to the wrong chain');
  const foreign = await foreignWithFunds(matrix, paid.stealth, NET);
  const destinationBefore = await chain.balance(ACCOUNTS.destination);
  const first = await openSweep(page, paid.stealth);
  await prepareSweep(first, ACCOUNTS.destination, NET_TEXT);
  const review = await reviewSweep(first, { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
  net.fault = (method) => (method === 'eth_sendRawTransaction' ? { kind: 'forward', to: foreign } : undefined);
  await review.sign.click();
  await expect(sweepLock(first, 'Outcome unknown')).toHaveCount(1, { timeout: 60_000 });
  await expect(sweepLock(first, 'Included on chain')).toHaveCount(0);
  net.fault = undefined;
  expect(net.sentRaw).toEqual([]);
  expect(net.withheldRaw).toHaveLength(1);
  const misplaced = await checkSignedSweep(net.withheldRaw[0] ?? '0x', { owner: paid.stealth, destination: ACCOUNTS.destination, value: review.net, nonce: 0 });
  // The address could pay for it there: only the chain id inside the signature stops it.
  expect(await foreign.balance(paid.stealth)).toBe(NET);
  expect(await foreign.nonce(paid.stealth)).toBe(0);
  expect(await chain.pendingNonce(paid.stealth)).toBe(0);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(destinationBefore);

  await expect.poll(() => sweepJournal(page)).toMatchObject([{ owner: paid.stealth, nonce: 0, status: 'unknown-after-handoff', expectedHash: misplaced }]);
  await page.reload();
  await importKeystore(page, keystore);
  await scanFinds(page, [paid]);
  const sweep = await openSweep(page, paid.stealth);
  await expect(sweepLock(sweep, 'Outcome unknown')).toHaveCount(1);
  await prepareSweep(sweep, ACCOUNTS.destination, NET_TEXT);
  await expect(sweep.getByRole('button', { name: 'Review direct sweep', exact: true })).toBeDisabled();
  await sweep.getByRole('button', { name: 'Check status', exact: true }).click();
  await expect(sweep.getByText('No receipt found for this hash yet. That does not mean it was not sent; check again later.')).toBeVisible({ timeout: 30_000 });
  await expect(sweepLock(sweep, 'Outcome unknown')).toHaveCount(1);

  const again = await reviewSweep(sweep, { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination, replacement: true });
  await again.sign.click();
  await expect.poll(() => net.sentRaw.length, { timeout: 60_000 }).toBe(1);
  const hash = await checkSignedSweep(net.sentRaw[0] ?? '0x', { owner: paid.stealth, destination: ACCOUNTS.destination, value: again.net, nonce: 0 });
  await sweep.getByRole('button', { name: 'Check status', exact: true }).click();
  await expect(sweepLock(sweep, 'Included on chain')).toHaveCount(1, { timeout: 30_000 });
  await expectSweptOnce(chain, { stealth: paid.stealth, destination: ACCOUNTS.destination, destinationBefore, hash, value: again.net });
  expect(await foreign.nonce(paid.stealth)).toBe(0);
  await secondSweepRefused(page, matrix, paid, ACCOUNTS.destination);
});

test('[W3c] the status of a mined sweep is asked on another chain: it stays unresolved and blocks a new sweep, then the right RPC reports it included', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { page, paid } = await sellerReadyToSweep(matrix, 'status on the wrong chain');
  const foreign = await foreignWithFunds(matrix, paid.stealth, NET);
  const destinationBefore = await chain.balance(ACCOUNTS.destination);
  const sweep = await openSweep(page, paid.stealth);
  await prepareSweep(sweep, ACCOUNTS.destination, NET_TEXT);
  const review = await reviewSweep(sweep, { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
  await review.sign.click();
  await expect.poll(() => net.sentRaw.length, { timeout: 60_000 }).toBe(1);
  const hash = await checkSignedSweep(net.sentRaw[0] ?? '0x', { owner: paid.stealth, destination: ACCOUNTS.destination, value: review.net, nonce: 0 });
  const check = sweep.getByRole('button', { name: 'Check status', exact: true });
  await expect(check).toBeEnabled();
  net.fault = () => ({ kind: 'forward', to: foreign });
  const calls = net.methods.length;
  await check.click();
  await expect.poll(() => net.methods.length).toBeGreaterThan(calls);
  await expect(check).toBeEnabled({ timeout: 30_000 });
  for (const settled of ['Included on chain', 'Replaced', 'reverted', 'expired']) await expect(sweepLock(sweep, settled)).toHaveCount(0);
  expect(await sweepJournal(page)).toMatchObject([{ owner: paid.stealth, nonce: 0, expectedHash: hash }]);
  await expect(sweep.getByRole('button', { name: 'Review direct sweep', exact: true })).toBeDisabled();
  net.fault = undefined;

  await check.click();
  await expect(sweepLock(sweep, 'Included on chain')).toHaveCount(1, { timeout: 30_000 });
  await expectSweptOnce(chain, { stealth: paid.stealth, destination: ACCOUNTS.destination, destinationBefore, hash, value: review.net });
  expect(net.sentRaw).toHaveLength(1);
  expect(await foreign.nonce(paid.stealth)).toBe(0);
});
