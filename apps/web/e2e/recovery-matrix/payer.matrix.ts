import type { Locator, Page } from '@playwright/test';
import { decodeGuards } from '../../src/lib/attemptJournalGuards';
import { openFresh } from '../helpers';
import { createPagesInvoice } from '../devnet/pages';
import { nav, reviewToFinalCheck, scan, scanMatches } from '../devnet/ui';
import { ACCOUNTS, FEE, FINALITY, NET, PRICE, expect, test, type Chain, type ChainPayment, type Matrix, type MatrixNetwork, type MatrixWallet } from './fixtures';

/* The payer's side of an interrupted payment: before the wallet, while it asks, after it broadcast, after inclusion. */

const WALLET_UNKNOWN = 'The wallet request failed with an unknown outcome and may already have been submitted. Check your wallet and the chain before explicitly clearing this attempt; do not send again blindly. ';
const DUPLICATE = 'A previous wallet attempt for this action already exists in this browser profile. Check its outcome. Clearing a payment does not permit a second send.';
const RPC_LOST = 'Your wallet already sent this transaction, but it could not be verified: the RPC check failed. It may still go through. Check your wallet and a block explorer before doing anything else; do not send again. Diagnostic code: RPC_FAILURE.';
const UNKNOWN_ROW = 'Outcome unknown; check your wallet before retrying.';
const UNRESOLVED = 'Outcome unknown. Keep tracking this attempt and check your wallet before retrying.';
const PENDING = 'Pending. The RPC sees the transaction without a verified receipt.';
const INCLUDED = 'Included in a canonical block. Waiting for the chain’s configured confirmation depth.';
const CONFIRMED = 'The RPC confirmed execution of this transaction.';
/** Any wording that would tell the payer the money arrived. */
const PAID_CLAIM = /Status: included|Included in a canonical block|confirmed execution|Independently verified|\bpaid\b/i;

const journalOf = (page: Page): Locator => page.getByRole('region', { name: 'Wallet attempt journal' });
const sendButton = (page: Page): Locator => page.getByRole('button', { name: 'Send payment in my wallet' });

interface JournalRecord { readonly status: string; readonly kind: string; readonly chainId: number; readonly account: string; readonly hash?: string; readonly nonce?: number }

/** The journal copy that survives a kill (IndexedDB), read without creating the database the app has not made yet. */
function journalCopy(page: Page, key: 'snapshot' | 'dismissed-payments'): Promise<unknown> {
  return page.evaluate(async ({ name, key }) => {
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return [];
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onsuccess = () => { resolve(open.result); };
      open.onerror = () => { reject(new Error('Cannot open the journal database')); };
    });
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const read = db.transaction('journal').objectStore('journal').get(key);
        read.onsuccess = () => {
          if (read.result === undefined) { resolve([]); return; }
          if (typeof read.result !== 'string') { reject(new Error('Invalid journal copy')); return; }
          try { resolve(JSON.parse(read.result)); } catch { reject(new Error('Invalid journal JSON')); }
        };
        read.onerror = () => { reject(new Error('Cannot read the journal database')); };
      });
    } finally { db.close(); }
  }, { name: 'ghostpay-wallet-attempt-journal', key });
}

async function committedJournal(page: Page): Promise<JournalRecord[]> {
  const snapshot = await journalCopy(page, 'snapshot');
  if (!Array.isArray(snapshot)) throw new Error('Invalid journal snapshot');
  return snapshot as JournalRecord[];
}

/** Exact native accounting of one payer: balances in wei, nonces and router payments, all read from the chain. */
class Ledger {
  private constructor(private readonly chain: Chain, readonly payer: string, private readonly balance: bigint, private readonly fees: bigint, readonly nonce: number) {}

  static async open(chain: Chain, payer: string): Promise<Ledger> {
    return new Ledger(chain, payer, await chain.balance(payer), await chain.balance(chain.state.feeRecipient), await chain.nonce(payer));
  }

  /** The transaction is only in the mempool: nothing has moved and exactly one nonce is reserved. */
  async expectPending(hash: string): Promise<void> {
    const { chain } = this;
    expect(await chain.tx(hash)).toMatchObject({ from: this.payer.toLowerCase(), blockNumber: null });
    expect(await chain.payments()).toEqual([]);
    expect(await chain.balance(this.payer)).toBe(this.balance);
    expect(await chain.balance(chain.state.feeRecipient)).toBe(this.fees);
    expect([await chain.nonce(this.payer), await chain.pendingNonce(this.payer)]).toEqual([this.nonce, this.nonce + 1]);
  }

  /** Exactly these transactions paid, once each; with none, the payer still has every wei and an unused nonce. */
  async expectPaid(...hashes: readonly string[]): Promise<readonly ChainPayment[]> {
    const { chain } = this;
    const payments = await chain.payments();
    expect(payments.map(({ hash, from, net }) => ({ hash, from, net }))).toEqual(hashes.map((hash) => ({ hash, from: this.payer, net: NET })));
    let gas = 0n;
    for (const { hash, stealth } of payments) {
      expect((await chain.mined(hash)).status).toBe('0x1');
      expect(await chain.balance(stealth)).toBe(NET);
      gas += await chain.gasOf(hash);
    }
    const count = BigInt(hashes.length);
    expect(new Set(payments.map(({ stealth }) => stealth)).size).toBe(hashes.length);
    expect(await chain.balance(this.payer)).toBe(this.balance - count * PRICE - gas);
    expect(await chain.balance(chain.state.feeRecipient)).toBe(this.fees + count * FEE);
    expect(await chain.nonce(this.payer)).toBe(this.nonce + hashes.length);
    expect(await chain.pendingNonce(this.payer)).toBe(this.nonce + hashes.length);
    return payments;
  }
}

async function toFinalCheck(page: Page, link: string, chain: Chain, wallet: MatrixWallet): Promise<void> {
  await openFresh(page, link);
  await reviewToFinalCheck(page, chain.state.router, wallet.name);
}

/** Opens Pay without an invoice, as a payer who lost the tab would, and reveals the connected account's records. */
async function openHistory(page: Page, wallet: MatrixWallet): Promise<Locator> {
  await nav(page).getByRole('button', { name: 'Pay', exact: true }).click();
  const journal = journalOf(page);
  await expect(journal).toContainText('A previous wallet request may already have been submitted. Check your wallet and chain outcome before trying again.');
  await journal.getByLabel('Network for wallet history').selectOption('84532');
  await journal.getByRole('button', { name: 'Find wallet for history' }).click();
  await journal.getByRole('button', { name: `Connect ${wallet.name}`, exact: true }).click();
  await expect(journal.getByText('This browser profile keeps payment addresses and hashes locally.', { exact: false })).toBeVisible();
  return journal;
}

/** Presses Send on the final check: Pay refuses and the wallet is never asked. */
async function expectSendRefused(page: Page, net: MatrixNetwork, chain: Chain, wallet: MatrixWallet, reason: string): Promise<void> {
  const asked = wallet.sends.length;
  // An earlier refusal can still be on screen; a new dry run on the RPC proves that this click was processed.
  const dryRuns = (): number => net.calls.filter(({ method, params }) =>
    method === 'eth_call' && (params[0] as { to?: string }).to?.toLowerCase() === chain.state.router.toLowerCase()).length;
  const before = dryRuns();
  await sendButton(page).click();
  await expect.poll(dryRuns).toBeGreaterThan(before);
  await expect(sendButton(page)).toBeEnabled();
  await expect(page.getByRole('alert').filter({ hasText: DUPLICATE })).toContainText(reason);
  await expect(page.getByRole('heading', { name: /^(Submitted|Payment sent, verifying)$/ })).toHaveCount(0);
  await expect(page.locator('main')).toContainText('Final check before your wallet');
  await expect(page.locator('main')).not.toContainText(PAID_CLAIM);
  expect(wallet.sends).toHaveLength(asked);
}

/** Goes through the whole checkout for `link` again, as a payer who opens the invoice a second time. */
async function expectSecondPaymentRefused(page: Page, link: string, m: Matrix, wallet: MatrixWallet, reason = DUPLICATE): Promise<void> {
  await toFinalCheck(page, link, m.chain, wallet);
  await expectSendRefused(page, m.net, m.chain, wallet, reason);
}

/** Presses "Check status on my RPC" on the record of `hash`: the RPC is asked again and exactly this outcome is shown. */
async function expectStatus(page: Page, net: MatrixNetwork, hash: string, text: string): Promise<void> {
  const row = journalOf(page).getByRole('listitem').filter({ hasText: hash });
  const check = row.getByRole('button', { name: 'Check status on my RPC' });
  const asked = net.calls.length;
  await check.click();
  await expect.poll(() => net.calls.length).toBeGreaterThan(asked);
  // Disabled from the click until the answer, and the previous outcome is removed first.
  await expect(check).toBeEnabled({ timeout: 30_000 });
  await expect(row.getByRole('status').or(row.getByRole('alert'))).toContainText(text);
}

/** The reopened profile knows only that the wallet was asked: no hash, no status control, and no claim either way. */
async function expectUnknownRow(journal: Locator): Promise<void> {
  const row = journal.getByRole('listitem');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(UNKNOWN_ROW);
  await expect(row).not.toContainText(/Returned hash|Pending\.|Included|confirmed/);
  await expect(row.getByRole('button')).toHaveText(['Clear this attempt after checking my wallet']);
}

/** Sends with a wallet that shows its prompt and waits, then kills the browser while the prompt is still open. */
async function killDuringPrompt(page: Page, link: string, chain: Chain, wallet: MatrixWallet, kill: () => Promise<void>): Promise<JournalRecord> {
  await toFinalCheck(page, link, chain, wallet);
  wallet.mode = 'hold';
  await sendButton(page).click();
  await expect.poll(() => wallet.held.length).toBe(1);
  await expect(page.getByRole('status').filter({ hasText: 'Waiting for wallet confirmation…' })).toBeVisible();
  const records = await committedJournal(page);
  expect(records).toMatchObject([{ status: 'unknown', kind: 'payment', chainId: 84532, account: wallet.account.toLowerCase() }]);
  expect(records[0]).not.toHaveProperty('hash');
  await kill();
  return records[0]!;
}

/** The seller's own scan: what the payer can rely on when their browser does not know the outcome. */
async function expectSellerFinds(seller: Page, payments: readonly ChainPayment[]): Promise<void> {
  await scan(seller);
  await expect(seller.getByText(/^Finished\./)).toContainText(` ${String(payments.length)} payments found`);
  await expect(scanMatches(seller)).toHaveCount(payments.length);
  for (const { stealth } of payments) await expect(scanMatches(seller).filter({ hasText: stealth })).toContainText('0.49875 ETH');
  if (payments.length === 0) await expect(seller.getByText('No payments found yet.', { exact: true })).toBeVisible();
}

test('[P1] a crash before the wallet is asked sends nothing and records nothing; the reopened profile pays exactly once', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'P1' });
  const ledger = await Ledger.open(chain, ACCOUNTS.payer);
  const profile = matrix.profile('payer');

  const crash = async (hang: (wallet: MatrixWallet) => () => boolean): Promise<void> => {
    const wallet = matrix.wallet(ACCOUNTS.payer);
    const page = await profile.tab(wallet);
    await toFinalCheck(page, link, chain, wallet);
    const reached = hang(wallet);
    await sendButton(page).click();
    await expect.poll(reached).toBe(true);
    await expect(sendButton(page)).toBeDisabled();
    await expect(journalOf(page)).toHaveCount(0);
    expect(await committedJournal(page)).toEqual([]);
    await profile.kill();
    net.fault = undefined;
    expect(wallet.sends).toEqual([]);
    expect(wallet.requests).not.toContain('eth_sendTransaction');
    await ledger.expectPaid();
  };
  // The dry run on the RPC, then both halves of the wallet recheck, are the last steps before the record and the request.
  await crash(() => {
    let hit = false;
    net.fault = (method, params) => {
      const to = (params[0] as { to?: string } | undefined)?.to;
      if (method !== 'eth_call' || to?.toLowerCase() !== chain.state.router.toLowerCase()) return undefined;
      hit = true;
      return { kind: 'hang' };
    };
    return () => hit;
  });
  for (const method of ['eth_accounts', 'eth_chainId']) {
    await crash((wallet) => {
      const seen = wallet.requests.length;
      wallet.silent.add(method);
      return () => wallet.requests.slice(seen).includes(method);
    });
  }

  const wallet = matrix.wallet(ACCOUNTS.payer);
  const page = await profile.tab(wallet);
  await nav(page).getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Pay an invoice' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restore wallet attempts' })).toBeVisible();
  // No false warning that an earlier request may have been submitted.
  await expect(journalOf(page)).toHaveCount(0);
  expect(await committedJournal(page)).toEqual([]);

  await toFinalCheck(page, link, chain, wallet);
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 30_000 });
  const hash = wallet.hashes[0] ?? '';
  const block = BigInt((await chain.mined(hash)).blockNumber).toString();
  await expect(page.getByText(`Status: included in block ${block} (not necessarily final yet).`)).toBeVisible();
  await ledger.expectPaid(hash);
  await expect.poll(() => committedJournal(page)).toMatchObject([{ status: 'submitted', kind: 'payment', hash }]);
  await expectSecondPaymentRefused(page, link, matrix, wallet);
  expect(wallet.sends).toHaveLength(1);
  await expectSellerFinds(seller, await ledger.expectPaid(hash));
});

test('[P2a] a payment approved in the wallet after the tab was killed stays "unknown", is never paid twice and is found by the seller', async ({ matrix }) => {
  const { chain, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'P2a' });
  const ledger = await Ledger.open(chain, ACCOUNTS.payer);
  const profile = matrix.profile('payer');
  const asking = matrix.wallet(ACCOUNTS.payer);
  const record = await killDuringPrompt(await profile.tab(asking), link, chain, asking, () => profile.kill());
  await ledger.expectPaid();
  const hash = await asking.approveHeld();
  await expect.poll(() => chain.receipt(hash)).not.toBeNull();
  await ledger.expectPaid(hash);

  const wallet = matrix.wallet(ACCOUNTS.payer);
  const page = await profile.tab(wallet);
  await expectUnknownRow(await openHistory(page, wallet));
  await expect(page.locator('main')).not.toContainText(hash);
  expect(await committedJournal(page)).toEqual([record]);
  await expectSecondPaymentRefused(page, link, matrix, wallet, WALLET_UNKNOWN + DUPLICATE);
  // The guard belongs to the invoice, so switching to another account does not pay it a second time either.
  const other = matrix.wallet(ACCOUNTS.secondPayer);
  const otherBalance = await chain.balance(other.account);
  await expectSecondPaymentRefused(await profile.tab(other), link, matrix, other, WALLET_UNKNOWN + DUPLICATE);
  expect([...wallet.sends, ...other.sends]).toEqual([]);
  expect(await committedJournal(page)).toEqual([record]);
  expect(await chain.balance(other.account)).toBe(otherBalance);

  await chain.mine(FINALITY);
  await expectSellerFinds(seller, await ledger.expectPaid(hash));
  await expect(scanMatches(seller)).not.toContainText('waiting for enough confirmations');
});

test('[P2b] a wallet request that died with the tab sends nothing; the invoice stays guarded and a new invoice is paid once', async ({ matrix }) => {
  const { chain, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'P2b' });
  const ledger = await Ledger.open(chain, ACCOUNTS.payer);
  const profile = matrix.profile('payer');
  const asking = matrix.wallet(ACCOUNTS.payer);
  const record = await killDuringPrompt(await profile.tab(asking), link, chain, asking, () => profile.kill());
  await chain.mine(3);
  await ledger.expectPaid();

  const wallet = matrix.wallet(ACCOUNTS.payer);
  let page = await profile.tab(wallet);
  const journal = await openHistory(page, wallet);
  await expectUnknownRow(journal);
  await expectSecondPaymentRefused(page, link, matrix, wallet, WALLET_UNKNOWN + DUPLICATE);
  await expect(page.getByRole('alert').filter({ hasText: DUPLICATE })).toContainText('If you still need to pay, ask the seller for a new invoice.');
  // The payer checked the wallet and clears the attempt: that hides it but does not reopen the invoice.
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await journal.getByRole('button', { name: 'Clear this attempt after checking my wallet' }).click();
  // Dismissal hides all active entries. Keep the connected recovery panel and the exact guard for backup.
  await expect.poll(() => committedJournal(page)).toEqual([]);
  expect(decodeGuards(await journalCopy(page, 'dismissed-payments'))).toEqual([record]);
  await expect(journal).toBeVisible();
  await expect(journal.getByRole('listitem')).toHaveCount(0);
  await expect(journal.getByRole('button', { name: 'Clear this attempt after checking my wallet' })).toHaveCount(0);
  await expect(journal.getByRole('alert')).toHaveCount(0);
  await expect(journal).not.toContainText('No recorded attempts for this connected account and chain.');
  await expect(page.getByRole('button', { name: 'Back up wallet attempts' })).toBeEnabled();
  expect(await committedJournal(page)).toEqual([]);
  await expectSendRefused(page, matrix.net, chain, wallet, WALLET_UNKNOWN + DUPLICATE);
  await expectSecondPaymentRefused(page, link, matrix, wallet, WALLET_UNKNOWN + DUPLICATE);
  await profile.kill();
  page = await profile.tab(wallet);
  await expectSecondPaymentRefused(page, link, matrix, wallet, WALLET_UNKNOWN + DUPLICATE);
  await expect.poll(() => committedJournal(page)).toEqual([record]);
  await ledger.expectPaid();
  await expectSellerFinds(seller, []);

  const next = await createPagesInvoice(seller, site, { description: 'P2b replacement' });
  await toFinalCheck(page, next, chain, wallet);
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 30_000 });
  const hash = wallet.hashes[0] ?? '';
  expect(wallet.sends).toHaveLength(1);
  await expect.poll(() => committedJournal(page)).toMatchObject([record, { status: 'submitted', kind: 'payment', hash }]);
  await expectSellerFinds(seller, await ledger.expectPaid(hash));
});

test('[P3a] a browser killed while the payment is pending shows it as pending, never as paid, until the chain includes and confirms it', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'P3a' });
  const ledger = await Ledger.open(chain, ACCOUNTS.payer);
  const profile = matrix.profile('payer');
  const sending = matrix.wallet(ACCOUNTS.payer);
  let page = await profile.tab(sending);
  await toFinalCheck(page, link, chain, sending);
  await chain.automine(false);
  await sendButton(page).click();
  await expect.poll(() => sending.hashes.length).toBe(1);
  const hash = sending.hashes[0] ?? '';
  const record = { status: 'submitted', kind: 'payment', hash, nonce: ledger.nonce };
  await expect.poll(() => committedJournal(page)).toMatchObject([record]);
  await profile.kill();

  const wallet = matrix.wallet(ACCOUNTS.payer);
  page = await profile.tab(wallet);
  const journal = await openHistory(page, wallet);
  await expect(journal.getByRole('listitem')).toContainText(`Returned hash: ${hash}`);
  await expectStatus(page, net, hash, PENDING);
  await expect(page.locator('main')).not.toContainText(PAID_CLAIM);
  await expectSecondPaymentRefused(page, link, matrix, wallet);
  expect(await committedJournal(page)).toMatchObject([record]);
  await ledger.expectPending(hash);
  await expectSellerFinds(seller, []);

  await chain.mine(1);
  await expectStatus(page, net, hash, INCLUDED);
  await chain.mine(FINALITY - 2);
  await expectStatus(page, net, hash, INCLUDED);
  await chain.mine(1);
  await expectStatus(page, net, hash, CONFIRMED);
  expect(wallet.sends).toEqual([]);
  await expectSellerFinds(seller, await ledger.expectPaid(hash));
});

test('[P3b] a browser killed after inclusion keeps the hash; the reopened profile re-checks it on the chain and refuses to pay again', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'P3b' });
  const ledger = await Ledger.open(chain, ACCOUNTS.payer);
  const profile = matrix.profile('payer');
  const sending = matrix.wallet(ACCOUNTS.payer);
  let page = await profile.tab(sending);
  await toFinalCheck(page, link, chain, sending);
  await sendButton(page).click();
  await expect(page.getByText(/^Status: included in block \d+ \(not necessarily final yet\)\.$/)).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('main')).toContainText(PAID_CLAIM);
  const hash = sending.hashes[0] ?? '';
  await ledger.expectPaid(hash);
  await profile.kill();

  const wallet = matrix.wallet(ACCOUNTS.payer);
  page = await profile.tab(wallet);
  const journal = await openHistory(page, wallet);
  await expect(journal.getByRole('listitem')).toContainText(`Returned hash: ${hash}`);
  // A stored hash alone proves nothing: no outcome is shown until the RPC is asked again.
  await expect(page.locator('main')).not.toContainText(PAID_CLAIM);
  await expectStatus(page, net, hash, INCLUDED);
  await chain.mine(FINALITY - 1);
  await expectStatus(page, net, hash, CONFIRMED);
  await expectSecondPaymentRefused(page, link, matrix, wallet);
  expect(wallet.sends).toEqual([]);
  expect(await committedJournal(page)).toMatchObject([{ status: 'submitted', kind: 'payment', hash, nonce: ledger.nonce }]);
  await expectSellerFinds(seller, await ledger.expectPaid(hash));
});

test('[P4a] a wallet that broadcasts but answers with an error leaves the payment "unknown", not failed and not paid; no retry pays twice', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'P4a' });
  const ledger = await Ledger.open(chain, ACCOUNTS.payer);
  const profile = matrix.profile('payer');
  const sending = matrix.wallet(ACCOUNTS.payer);
  let page = await profile.tab(sending);
  await toFinalCheck(page, link, chain, sending);
  sending.mode = 'broadcast-then-error';
  await sendButton(page).click();
  await expect(page.getByRole('alert')).toContainText(`${WALLET_UNKNOWN}Diagnostic code: -32603.`);
  const hash = sending.unreported[0] ?? '';
  await expect.poll(() => chain.receipt(hash)).not.toBeNull();
  await expect(page.getByRole('heading', { name: /^(Submitted|Payment sent, verifying)$/ })).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(/nothing was (sent|paid)/i);
  await expect(page.locator('main')).not.toContainText(PAID_CLAIM);
  await expectUnknownRow(journalOf(page));
  const [record] = await committedJournal(page);
  expect(record).toMatchObject({ status: 'unknown', kind: 'payment', account: ACCOUNTS.payer.toLowerCase() });
  expect(record).not.toHaveProperty('hash');
  await expectSendRefused(page, net, chain, sending, WALLET_UNKNOWN + DUPLICATE);
  expect(sending.sends).toHaveLength(1);
  await profile.close();

  const wallet = matrix.wallet(ACCOUNTS.payer);
  page = await profile.tab(wallet);
  await expectUnknownRow(await openHistory(page, wallet));
  await expectSecondPaymentRefused(page, link, matrix, wallet, WALLET_UNKNOWN + DUPLICATE);
  expect(wallet.sends).toEqual([]);
  expect(await committedJournal(page)).toEqual([record]);
  await expectSellerFinds(seller, await ledger.expectPaid(hash));
});

test('[P4b] an RPC lost right after broadcast keeps the hash and claims nothing; once it is back the same payment is confirmed, not repeated', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'P4b' });
  const ledger = await Ledger.open(chain, ACCOUNTS.payer);
  const profile = matrix.profile('payer');
  const sending = matrix.wallet(ACCOUNTS.payer);
  let page = await profile.tab(sending);
  await toFinalCheck(page, link, chain, sending);
  net.fault = () => (sending.sends.length > 0 ? { kind: 'lose' } : undefined);
  await sendButton(page).click();
  await expect(page.getByRole('alert')).toContainText(RPC_LOST, { timeout: 45_000 });
  const hash = sending.hashes[0] ?? '';
  await expect(page.getByRole('heading', { name: 'Payment sent, verifying' })).toBeVisible();
  await expect(page.getByText(`Your wallet already broadcast this payment. Do not repeat it. Transaction hash: ${hash}`)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Submitted' })).toHaveCount(0);
  await expect(sendButton(page)).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(PAID_CLAIM);
  const [record] = await committedJournal(page);
  expect(record).toMatchObject({ status: 'submitted', kind: 'payment', hash });
  // The RPC never showed the transaction, so there is no observed nonce yet.
  expect(record).not.toHaveProperty('nonce');
  await expectStatus(page, net, hash, UNRESOLVED);
  await profile.kill();

  const wallet = matrix.wallet(ACCOUNTS.payer);
  page = await profile.tab(wallet);
  await expect((await openHistory(page, wallet)).getByRole('listitem')).toContainText(`Returned hash: ${hash}`);
  await expectStatus(page, net, hash, UNRESOLVED);
  expect(await committedJournal(page)).toEqual([record]);
  net.fault = undefined;
  await expectStatus(page, net, hash, INCLUDED);
  await expect.poll(() => committedJournal(page)).toEqual([{ ...record, nonce: ledger.nonce }]);
  await expectSecondPaymentRefused(page, link, matrix, wallet);
  await chain.mine(FINALITY - 1);
  await expectStatus(page, net, hash, CONFIRMED);
  expect([sending.sends.length, wallet.sends.length]).toEqual([1, 0]);
  await expectSellerFinds(seller, await ledger.expectPaid(hash));
});

test('[P4c] a wallet that broadcasts and never answers, or answers with a bad hash, blocks only that invoice; each invoice is paid once', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const first = await createPagesInvoice(seller, site, { description: 'P4c no answer' });
  const second = await createPagesInvoice(seller, site, { description: 'P4c bad hash' });
  const ledger = await Ledger.open(chain, ACCOUNTS.payer);
  const profile = matrix.profile('payer');
  const silent = matrix.wallet(ACCOUNTS.payer);
  const waiting = await profile.tab(silent);
  await toFinalCheck(waiting, first, chain, silent);
  silent.mode = 'broadcast-no-reply';
  await sendButton(waiting).click();
  await expect.poll(() => silent.unreported.length).toBe(1);
  const unanswered = silent.unreported[0] ?? '';
  await expect.poll(() => chain.receipt(unanswered)).not.toBeNull();

  // The open prompt holds no lock: another tab is refused for this invoice and free for the next one.
  const garbled = matrix.wallet(ACCOUNTS.payer);
  const tab = await profile.tab(garbled);
  await expectSecondPaymentRefused(tab, first, matrix, garbled, WALLET_UNKNOWN + DUPLICATE);
  await expect(waiting.getByRole('status').filter({ hasText: 'Waiting for wallet confirmation…' })).toBeVisible();
  await expect(sendButton(waiting)).toBeDisabled();
  await expect(waiting.locator('main')).not.toContainText(PAID_CLAIM);
  await toFinalCheck(tab, second, chain, garbled);
  garbled.mode = 'broadcast-bad-hash';
  await sendButton(tab).click();
  await expect(tab.getByRole('alert')).toContainText('The wallet did not return a valid transaction hash. The outcome is unknown; check your wallet before another attempt.');
  const misreported = garbled.unreported[0] ?? '';
  await expect.poll(() => chain.receipt(misreported)).not.toBeNull();
  await expectSendRefused(tab, net, chain, garbled, WALLET_UNKNOWN + DUPLICATE);
  await expect(tab.locator('main')).not.toContainText(PAID_CLAIM);
  const records = await committedJournal(tab);
  expect(records).toMatchObject([{ status: 'unknown', kind: 'payment' }, { status: 'unknown', kind: 'payment' }]);
  for (const record of records) expect(record).not.toHaveProperty('hash');
  expect([silent.sends.length, garbled.sends.length]).toEqual([1, 1]);
  await profile.kill();

  const wallet = matrix.wallet(ACCOUNTS.payer);
  const page = await profile.tab(wallet);
  const rows = (await openHistory(page, wallet)).getByRole('listitem');
  await expect(rows).toHaveCount(2);
  for (const row of await rows.all()) await expect(row).toContainText(UNKNOWN_ROW);
  for (const link of [first, second]) await expectSecondPaymentRefused(page, link, matrix, wallet, WALLET_UNKNOWN + DUPLICATE);
  expect(wallet.sends).toEqual([]);
  expect(await committedJournal(page)).toEqual(records);
  await expectSellerFinds(seller, await ledger.expectPaid(unanswered, misreported));
});

test('[P4d] an RPC that does not know the mined payment yet never reports it as included; it shows as included once the RPC catches up', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'P4d' });
  const ledger = await Ledger.open(chain, ACCOUNTS.payer);
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const page = await matrix.profile('payer').tab(wallet);
  await toFinalCheck(page, link, chain, wallet);
  net.fault = (method) => (method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt' ? { kind: 'answer', result: null } : undefined);
  await sendButton(page).click();
  // The app looks for the transaction and then for its receipt for about 40 seconds before it reports.
  await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 90_000 });
  const hash = wallet.hashes[0] ?? '';
  await expect(page.getByText('Your RPC does not show the transaction yet, so it could not be checked against the preview. Check it in your wallet.')).toBeVisible();
  await expect(page.getByText('Status: not yet confirmed (included is not the same as final).')).toBeVisible();
  await expect(page.locator('main')).not.toContainText(PAID_CLAIM);
  await expect(sendButton(page)).toHaveCount(0);
  await expectStatus(page, net, hash, UNRESOLVED);
  net.fault = undefined;
  await expectStatus(page, net, hash, INCLUDED);
  await expect.poll(() => committedJournal(page)).toMatchObject([{ status: 'submitted', kind: 'payment', hash, nonce: ledger.nonce }]);
  await expectSecondPaymentRefused(page, link, matrix, wallet);
  expect(wallet.sends).toHaveLength(1);
  await expectSellerFinds(seller, await ledger.expectPaid(hash));
});
