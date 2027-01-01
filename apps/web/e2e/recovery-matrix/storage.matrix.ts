import type { Locator, Page } from '@playwright/test';
import type { Address, Hex } from '@ghostpay/chain-adapters';
import { keccak256 } from 'viem';
import { openFresh } from '../helpers';
import { createPagesInvoice, tamperCiphertext } from '../devnet/pages';
import { identityOf, keysView, nav, reviewToFinalCheck, scanMatches, sweepJournal, sweepView, walletJournal } from '../devnet/ui';
import { ledger } from '../devnet/erc20Ui';
import { reviewSweep } from '../sweep-review';
import { ACCOUNTS, FEE, FINALITY, NET, PRICE, expect, savedDownload, test, type Matrix, type MatrixWallet, type Profile } from './fixtures';

/*
 * C cases: browser storage that comes back damaged. Bytes are changed while the app is not running: the profile is
 * reopened on a static file of the same site, which shares the origin's storage but runs no GhostPay code.
 */

interface Row { readonly db: string; readonly store: string; readonly key: string }
const PAY_KEY = 'ghostpay.wallet-attempts.v1';
const PAY_ROW: Row = { db: 'ghostpay-wallet-attempt-journal', store: 'journal', key: 'snapshot' };
const SWEEP_KEY = 'ghostpay.sweep-attempts.v1';
const SWEEP_ROW: Row = { ...PAY_ROW, key: 'sweep-attempts' };
const KEYSTORE_PASS = 'harbor lantern quiet meadow falcon';
const BACKUP_PASS = 'cobalt meadow lantern orbit thistle';

/** Reads one IndexedDB value, or replaces it with `next`. No version number: the app may have upgraded the database. */
function rawValue(page: Page, at: Row, next?: string | number): Promise<unknown> {
  return page.evaluate(async ({ at, next }) => {
    if (!(await indexedDB.databases()).some((d) => d.name === at.db)) return null;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(at.db);
      r.onsuccess = () => { resolve(r.result); };
      r.onerror = () => { reject(new Error('open failed')); };
    });
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const tx = db.transaction(at.store, next === undefined ? 'readonly' : 'readwrite');
        const get = tx.objectStore(at.store).get(at.key);
        if (next !== undefined) tx.objectStore(at.store).put(next, at.key);
        tx.oncomplete = () => { resolve(get.result ?? null); };
        tx.onabort = () => { reject(new Error('transaction failed')); };
      });
    } finally {
      db.close();
    }
  }, { at, next });
}

/** The same for the text rows the app writes; anything else than text fails the case. */
async function row(page: Page, at: Row, next?: string): Promise<string | null> {
  const value = await rawValue(page, at, next);
  if (value !== null && typeof value !== 'string') throw new Error(`${at.key} does not hold text`);
  return value;
}

const local = (page: Page, key: string): Promise<string | null> => page.evaluate((k) => localStorage.getItem(k), key);
const setLocal = (page: Page, key: string, value: string | null): Promise<void> => page.evaluate(([k, v]) => {
  if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
}, [key, value] as const);

/** Reopens a closed profile and changes its stored bytes before any app code runs. */
async function offline<T>(profile: Profile, change: (page: Page) => Promise<T>): Promise<T> {
  const page = await (await profile.open()).newPage();
  await page.goto('./build-info.json');
  const result = await change(page);
  await page.close();
  return result;
}

const journalPanel = (page: Page) => page.getByRole('region', { name: 'Wallet attempt journal' });
const cut = (text: string | null): string => (text ?? '').slice(0, -7);

interface Paid { readonly hash: Hex; readonly stealth: Address; readonly payerAfter: bigint; readonly feeAfter: bigint }

/** One real payment through the checkout, included on chain, with every wei accounted for. */
async function payOnce(matrix: Matrix, page: Page, wallet: MatrixWallet, link: string, beforeSend?: (send: Locator) => Promise<void>): Promise<Paid> {
  const { chain } = matrix;
  const payerBefore = await chain.balance(wallet.account);
  const feeBefore = await chain.balance(chain.state.feeRecipient);
  await openFresh(page, link);
  await reviewToFinalCheck(page, chain.state.router, wallet.name);
  const send = page.getByRole('button', { name: 'Send payment in my wallet' });
  await beforeSend?.(send);
  await send.click();
  await expect(page.getByText(/^Status: included in block/)).toBeVisible({ timeout: 30_000 });
  const [payment] = await chain.payments();
  if (payment === undefined) throw new Error('the payment is not on chain');
  const paid = { ...payment, payerAfter: payerBefore - PRICE - await chain.gasOf(payment.hash), feeAfter: feeBefore + FEE };
  await expectPaidOnce(matrix, paid);
  return paid;
}

/** The chain still holds exactly this one payment and nobody spent anything since. */
async function expectPaidOnce({ chain }: Matrix, paid: Paid, stealthBalance = NET): Promise<void> {
  expect((await chain.payments()).map((p) => p.hash)).toEqual([paid.hash]);
  expect(await chain.balance(paid.stealth)).toBe(stealthBalance);
  expect(await chain.balance(ACCOUNTS.payer)).toBe(paid.payerAfter);
  expect(await chain.balance(chain.state.feeRecipient)).toBe(paid.feeAfter);
  expect(await chain.pendingNonce(ACCOUNTS.payer)).toBe(1);
}

/** Opens the invoice again and tries to pay it; the wallet must never be asked. */
async function expectSendRefused(matrix: Matrix, page: Page, wallet: MatrixWallet, link: string, reason: string): Promise<void> {
  await openFresh(page, link);
  await reviewToFinalCheck(page, matrix.chain.state.router, wallet.name);
  const main = page.getByRole('main');
  const refusals = await main.getByText(reason, { exact: false }).count();
  const send = page.getByRole('button', { name: 'Send payment in my wallet' });
  await send.click();
  await expect(main.getByText(reason, { exact: false })).toHaveCount(refusals + 1);
  await expect(page.getByText(/^Status: /)).toHaveCount(0);
  await expect(page.getByText('Submitted', { exact: true })).toHaveCount(0);
  expect(wallet.sends).toHaveLength(0);
  expect(wallet.requests).not.toContain('eth_sendTransaction');
}

async function exportAttempts(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Back up wallet attempts' }).click();
  await page.getByLabel('Wallet attempts passphrase', { exact: true }).fill(BACKUP_PASS);
  await page.getByLabel('Repeat wallet attempts passphrase', { exact: true }).fill(BACKUP_PASS);
  const file = await savedDownload(page, () => page.getByRole('button', { name: 'Download encrypted attempts' }).click());
  expect(file.name).toBe('ghostpay-wallet-attempts.txt');
  return file.text;
}

async function restoreAttempts(page: Page, text: string, outcome: string): Promise<void> {
  const file = page.getByLabel('Encrypted wallet attempts file');
  if (!(await file.isVisible())) await page.getByRole('button', { name: 'Restore wallet attempts' }).click();
  await file.setInputFiles({ name: 'ghostpay-wallet-attempts.txt', mimeType: 'text/plain', buffer: Buffer.from(text, 'utf8') });
  await page.getByLabel('Wallet attempts passphrase', { exact: true }).fill(BACKUP_PASS);
  await page.getByRole('button', { name: 'Check this file' }).click();
  // A file that is refused never offers the merge.
  if (outcome.startsWith('Wallet attempts restored')) await page.getByRole('button', { name: 'Restore and merge attempts' }).click({ timeout: 60_000 });
  await expect(page.getByText(outcome)).toBeVisible({ timeout: 60_000 });
}

/** Reveals the recorded attempts to the payer's wallet, without opening an invoice. */
async function connectHistory(page: Page, wallet: MatrixWallet): Promise<void> {
  const panel = journalPanel(page);
  await panel.getByLabel('Network for wallet history').selectOption({ label: 'Base Sepolia' });
  await panel.getByRole('button', { name: 'Find wallet for history' }).click();
  await panel.getByRole('button', { name: `Connect ${wallet.name}`, exact: true }).click();
}

/** The one recorded attempt names `hash`; checking it on the RPC says included, and nothing stronger. */
async function expectAttemptIncluded(page: Page, hash: string): Promise<void> {
  const entry = journalPanel(page).getByRole('listitem');
  await expect(entry).toHaveCount(1);
  await expect(entry).toContainText(hash);
  await entry.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(entry.getByRole('status')).toHaveText('Included in a canonical block. Waiting for the chain’s configured confirmation depth.');
}

/** Scans from block 0 and opens the only payment found in Sweep, with its balance read from the RPC. */
async function openSweep(page: Page, stealth: string): Promise<void> {
  await scanFromZero(page);
  await expect(page.getByText(/^Finished\./)).toContainText(' 1 payments found');
  await expect(scanMatches(page)).toHaveCount(1);
  await expect(scanMatches(page)).toContainText(stealth);
  await scanMatches(page).getByRole('button', { name: 'Sweep this payment' }).click();
  await sweepView(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await sweepView(page).getByLabel(/Directly/).check();
  await sweepView(page).getByLabel('Destination address (your own wallet)').fill(ACCOUNTS.destination);
}

async function startScanFromZero(page: Page): Promise<void> {
  await openScan(page);
  await expect(page.getByRole('button', { name: 'Start scan' })).toBeEnabled();
  const resume = page.getByLabel('Resume from checkpoint');
  if (await resume.count() > 0) await resume.uncheck();
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
}

async function scanFromZero(page: Page): Promise<void> {
  await startScanFromZero(page);
  await expect(page.getByText(/^Finished\./)).toBeVisible({ timeout: 60_000 });
}

const sweepNote = (page: Page, title: string) => sweepView(page).getByRole('note').filter({ has: page.locator('.notice-title', { hasText: title }) });

interface Swept { readonly hash: Hex; readonly value: bigint; readonly destinationBefore: bigint }

/** Reviews and signs one direct sweep of the whole payment. Exactly one new raw transaction leaves the page. */
async function signSweep({ chain, net }: Matrix, page: Page, { replacement = false } = {}): Promise<Swept> {
  const raws = net.sentRaw.length;
  const destinationBefore = await chain.balance(ACCOUNTS.destination);
  const review = await reviewSweep(sweepView(page), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination, replacement });
  expect(net.sentRaw).toHaveLength(raws);
  await review.sign.click();
  await expect.poll(() => net.sentRaw.length, { timeout: 60_000 }).toBe(raws + 1);
  const hash = keccak256(net.sentRaw.at(-1) ?? '0x');
  await expect(sweepNote(page, 'Submitted').getByText(hash)).toBeVisible();
  return { hash, value: review.net, destinationBefore };
}

/** The sweep is on chain, moved everything but its own fee remainder, and is the address's only transaction. */
async function expectSwept({ chain, net }: Matrix, page: Page, stealth: Address, swept: Swept): Promise<void> {
  await expect.poll(async () => (await chain.receipt(swept.hash))?.status).toBe('0x1');
  await sweepView(page).getByRole('button', { name: 'Check status', exact: true }).click();
  await expect(sweepNote(page, 'Included on chain').getByText(swept.hash)).toBeVisible();
  expect(await chain.balance(ACCOUNTS.destination)).toBe(swept.destinationBefore + swept.value);
  expect(await chain.balance(stealth)).toBe(NET - swept.value - await chain.gasOf(swept.hash));
  expect(await chain.pendingNonce(stealth)).toBe(1);
  expect(net.sentRaw.map((raw) => keccak256(raw))).toEqual([swept.hash]);
  expect(net.withheldRaw).toEqual([]);
}

async function sweepAll(matrix: Matrix, page: Page, stealth: Address): Promise<void> {
  await expectSwept(matrix, page, stealth, await signSweep(matrix, page));
}

/** What is left at the address cannot pay a fee: a further sweep is refused at review and nothing is signed. */
async function expectDustRefused({ net }: Matrix, page: Page): Promise<void> {
  const raws = net.sentRaw.length;
  await sweepView(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  const review = sweepView(page).getByRole('button', { name: 'Review direct sweep', exact: true });
  await expect(review).toBeEnabled();
  await review.click();
  await expect(sweepView(page).getByText('The balance does not cover the network fee.', { exact: false })).toBeVisible();
  await expect(sweepView(page).getByRole('button', { name: 'Sign and broadcast directly', exact: true })).toBeDisabled();
  expect(net.sentRaw).toHaveLength(raws);
}

async function openKeys(page: Page): Promise<Page> {
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  return page;
}

async function downloadKeystore(page: Page): Promise<string> {
  await openKeys(page);
  await keysView(page).getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(KEYSTORE_PASS);
  await keysView(page).getByLabel('Repeat passphrase', { exact: true }).fill(KEYSTORE_PASS);
  return (await savedDownload(page, () => keysView(page).getByRole('button', { name: 'Download encrypted keystore' }).click())).text;
}

async function importKeystore(page: Page, text: string): Promise<void> {
  await openKeys(page);
  const file = keysView(page).getByLabel('Keystore file', { exact: true });
  if (!(await file.isVisible())) await keysView(page).getByText('Import an encrypted keystore', { exact: true }).click();
  await file.setInputFiles({ name: 'ghostpay-keystore.json', mimeType: 'application/json', buffer: Buffer.from(text, 'utf8') });
  await keysView(page).getByLabel('Passphrase', { exact: true }).fill(KEYSTORE_PASS);
  await keysView(page).getByRole('button', { name: 'Decrypt and load' }).click();
  await expect(keysView(page).getByText('Keystore decrypted; keys are in memory.', { exact: true })).toBeVisible({ timeout: 60_000 });
}

/** A seller tab with keys and an invoice that a separate payer profile paid once; the payment is final. */
async function paidSeller(matrix: Matrix, profile: Profile, description: string, setUp?: (page: Page) => Promise<void>, register = false): Promise<{ page: Page; keystore: string; paid: Paid }> {
  if (register) {
    // A node started from the saved chain state keeps that state's clock. The ledger compares block time with invoice time.
    await matrix.chain.call('evm_setNextBlockTimestamp', [Math.floor(Date.now() / 1000)]);
    await matrix.chain.mine(1);
  }
  const page = await profile.seller();
  const keystore = await downloadKeystore(page);
  await setUp?.(page);
  const link = await createPagesInvoice(page, matrix.site, { description, register });
  const payer = matrix.profile('payer');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const paid = await payOnce(matrix, await payer.tab(wallet), wallet, link);
  await payer.close();
  await matrix.chain.mine(FINALITY + 1);
  return { page, keystore, paid };
}

const NO_NEW_REQUEST = 'The wallet attempt journal is unavailable or invalid. No new wallet request was started.';
const DUPLICATE = 'A previous wallet attempt for this action already exists in this browser profile.';

const damagedJournals = [
  { id: 'C1a', what: 'a truncated browser copy', mirror: cut, snapshot: undefined, seen: ['unreadable', 'readable'] },
  { id: 'C1b', what: 'a truncated database copy', mirror: undefined, snapshot: cut, seen: ['readable', 'unreadable'] },
  { id: 'C1c', what: 'damage to both copies', mirror: () => '{"corrupt":', snapshot: cut, seen: ['unreadable', 'unreadable'] },
] as const;

for (const { id, what, mirror, snapshot, seen } of damagedJournals) {
  test(`[${id}] ${what} of the payment journal blocks a second payment and is kept; the payer backup recovers the hash in a new profile`, async ({ matrix }) => {
    const { chain, site } = matrix;
    const seller = await matrix.profile('seller').seller();
    const link = await createPagesInvoice(seller, site, { description: `storage ${id}` });
    const profile = matrix.profile('payer');
    const first = matrix.wallet(ACCOUNTS.payer);
    const page = await profile.tab(first);
    const paid = await payOnce(matrix, page, first, link);
    await expect.poll(() => walletJournal(page)).toMatchObject([{ status: 'submitted', hash: paid.hash, nonce: 0 }]);
    const backup = await exportAttempts(page);
    await profile.close();

    const damaged = await offline(profile, async (p) => {
      const [text, saved] = [await local(p, PAY_KEY), await row(p, PAY_ROW)];
      expect(saved).toBe(text);
      if (mirror !== undefined) await setLocal(p, PAY_KEY, mirror(text));
      if (snapshot !== undefined) await row(p, PAY_ROW, snapshot(saved));
      return { mirror: await local(p, PAY_KEY), snapshot: await row(p, PAY_ROW) };
    });
    const second = matrix.wallet(ACCOUNTS.payer);
    const again = await profile.tab(second);
    await expectSendRefused(matrix, again, second, link, mirror === undefined ? DUPLICATE : NO_NEW_REQUEST);
    // A readable browser copy still names the payment, so this profile can follow it although it may not pay.
    if (mirror === undefined) await expectAttemptIncluded(again, paid.hash);
    else await expect(journalPanel(again)).not.toContainText(paid.hash);
    const panel = journalPanel(again);
    await expect(panel).toContainText('New transactions are blocked because this browser cannot read the full wallet attempt journal. An earlier transaction may have gone through even if it is missing here.');
    await panel.getByRole('button', { name: 'Check journal copies without changing them' }).click();
    await expect(panel.getByRole('status').filter({ hasText: 'Browser copy is' })).toHaveText(
      `Browser copy is ${seen[0]}. Database copy is ${seen[1]}. Older tab copy is absent. Can the copies be combined? No. No data changed.`);
    // Restoring into the damaged profile must not turn the unreadable record into an apparently clean one.
    await restoreAttempts(again, backup, 'Wallet history is incomplete or unavailable. Keep your backup and this tab open. Check browser storage before trying again.');
    expect({ mirror: await local(again, PAY_KEY), snapshot: await row(again, PAY_ROW) }).toEqual(damaged);
    await expectPaidOnce(matrix, paid);

    const third = matrix.wallet(ACCOUNTS.payer);
    const fresh = await matrix.profile('payer-new').tab(third);
    await nav(fresh).getByRole('button', { name: 'Pay', exact: true }).click();
    await restoreAttempts(fresh, cut(backup), 'Could not confirm the restore. Keep all copies.');
    expect(await walletJournal(fresh)).toEqual([]);
    await restoreAttempts(fresh, backup, 'Wallet attempts restored. Check your wallet and the chain for the outcome of each payment.');
    await connectHistory(fresh, third);
    await expectAttemptIncluded(fresh, paid.hash);
    await expectSendRefused(matrix, fresh, third, link, DUPLICATE);
    await expectPaidOnce(matrix, paid);

    await chain.mine(FINALITY + 1);
    await openSweep(seller, paid.stealth);
    await sweepAll(matrix, seller, paid.stealth);
    await expectDustRefused(matrix, seller);
  });
}

/** Copies the app must repair by itself: the committed database copy still holds the payment. */
const staleMirrors = [
  { id: 'C1d', what: 'a lost browser copy', mirror: null },
  { id: 'C1e', what: 'an outdated browser copy, from before the payment,', mirror: '[]' },
] as const;

for (const { id, what, mirror } of staleMirrors) {
  test(`[${id}] ${what} of the payment journal is rebuilt from the database copy and still blocks a second payment`, async ({ matrix }) => {
    const { chain, site } = matrix;
    const seller = await matrix.profile('seller').seller();
    const link = await createPagesInvoice(seller, site, { description: `storage ${id}` });
    const profile = matrix.profile('payer');
    const first = matrix.wallet(ACCOUNTS.payer);
    const page = await profile.tab(first);
    const paid = await payOnce(matrix, page, first, link);
    await expect.poll(() => walletJournal(page)).toMatchObject([{ status: 'submitted', hash: paid.hash, nonce: 0 }]);
    await profile.close();
    const saved = await offline(profile, async (p) => {
      await setLocal(p, PAY_KEY, mirror);
      return row(p, PAY_ROW);
    });

    const second = matrix.wallet(ACCOUNTS.payer);
    const again = await profile.tab(second);
    await nav(again).getByRole('button', { name: 'Pay', exact: true }).click();
    await expect.poll(() => local(again, PAY_KEY)).toBe(saved);
    await connectHistory(again, second);
    await expectAttemptIncluded(again, paid.hash);
    await expect(again.getByText('New transactions are blocked', { exact: false })).toHaveCount(0);
    await expectSendRefused(matrix, again, second, link, DUPLICATE);
    expect(await row(again, PAY_ROW)).toBe(saved);
    expect(await local(again, PAY_KEY)).toBe(saved);
    await expectPaidOnce(matrix, paid);

    await chain.mine(FINALITY + 1);
    await openSweep(seller, paid.stealth);
    await sweepAll(matrix, seller, paid.stealth);
    await expectDustRefused(matrix, seller);
  });
}

const BROKEN = 'Signing disabled until the sweep record is reviewed';
const sweepCopies = async (page: Page) => ({ mirror: await local(page, SWEEP_KEY), snapshot: await row(page, SWEEP_ROW) });
const reviewButton = (page: Page) => sweepView(page).getByRole('button', { name: 'Review direct sweep', exact: true });

/** Presses the two-step recovery; the first press must change nothing yet. */
async function discardSweepRecords(page: Page, damaged: Awaited<ReturnType<typeof sweepCopies>>): Promise<void> {
  await sweepView(page).getByRole('button', { name: 'Review and discard conflicting or unreadable records' }).click();
  const confirm = sweepView(page).getByRole('button', { name: 'I checked every address. Discard the conflicting or unreadable records.' });
  await expect(confirm).toBeVisible();
  expect(await sweepCopies(page)).toEqual(damaged);
  await confirm.click();
  await expect(sweepNote(page, BROKEN)).toHaveCount(0);
}

/** A sweep handed to the node and still in its mempool, then the seller's browser closed and one or both copies damaged. */
async function pendingSweepThenDamage(matrix: Matrix, id: string, change: (copies: { mirror: string; snapshot: string }) => { mirror?: string; snapshot?: string }) {
  const { chain, net } = matrix;
  const profile = matrix.profile('seller');
  const { page, keystore, paid } = await paidSeller(matrix, profile, `storage ${id}`);
  await openSweep(page, paid.stealth);
  await chain.automine(false);
  const swept = await signSweep(matrix, page);
  await expect.poll(async () => (await row(page, SWEEP_ROW)) ?? '').toContain('"status":"submitted"');
  await profile.close();
  const damaged = await offline(profile, async (p) => {
    const { mirror, snapshot } = await sweepCopies(p);
    expect(mirror).toBe(snapshot);
    expect(JSON.parse(snapshot ?? '')).toMatchObject([{ chainId: 84532, owner: paid.stealth, nonce: 0, expectedHash: swept.hash, status: 'submitted' }]);
    const next = change({ mirror: mirror ?? '', snapshot: snapshot ?? '' });
    if (next.mirror !== undefined) await setLocal(p, SWEEP_KEY, next.mirror);
    if (next.snapshot !== undefined) await row(p, SWEEP_ROW, next.snapshot);
    return sweepCopies(p);
  });

  const again = await profile.tab();
  await importKeystore(again, keystore);
  await openSweep(again, paid.stealth);
  await expect(sweepView(again).getByText('0.49875 ETH')).toBeVisible();
  await expect(sweepNote(again, BROKEN)).toHaveCount(1);
  await expect(reviewButton(again)).toBeDisabled();
  await expect(sweepView(again).getByRole('button', { name: 'Sign and broadcast directly', exact: true })).toBeDisabled();
  await expect(sweepNote(again, 'Included on chain')).toHaveCount(0);
  expect(await sweepCopies(again)).toEqual(damaged);
  await discardSweepRecords(again, damaged);
  expect(net.sentRaw).toHaveLength(1);
  expect(await chain.receipt(swept.hash)).toBeNull();
  return { page: again, paid, swept };
}

const oneDamagedCopy = [
  { id: 'C2a', what: 'browser copy', change: ({ mirror }: { mirror: string }) => ({ mirror: cut(mirror) }) },
  { id: 'C2b', what: 'database copy', change: ({ snapshot }: { snapshot: string }) => ({ snapshot: cut(snapshot) }) },
] as const;

for (const { id, what, change } of oneDamagedCopy) {
  test(`[${id}] a truncated ${what} of the sweep journal keeps signing off; the reviewed recovery brings the pending sweep back and it settles once`, async ({ matrix }) => {
    const { chain, net } = matrix;
    const { page, paid, swept } = await pendingSweepThenDamage(matrix, id, change);
    await expect(sweepNote(page, 'Submitted').getByText(swept.hash)).toBeVisible();
    await expect(reviewButton(page)).toBeDisabled();
    await expect.poll(async () => JSON.stringify(await sweepCopies(page))).toContain(swept.hash);
    const { mirror, snapshot } = await sweepCopies(page);
    expect(mirror).toBe(snapshot);
    await sweepView(page).getByRole('button', { name: 'Check status', exact: true }).click();
    await expect(sweepView(page).getByText('No receipt found for this hash yet. That does not mean it was not sent; check again later.')).toBeVisible();
    await expect(sweepNote(page, 'Included on chain')).toHaveCount(0);
    expect(net.sentRaw).toHaveLength(1);

    await chain.mine(1);
    await expectSwept(matrix, page, paid.stealth, swept);
    await expectPaidOnce(matrix, paid, NET - swept.value - await chain.gasOf(swept.hash));
    await expectDustRefused(matrix, page);
  });
}

test('[C2c] with both copies of the sweep journal truncated, recovery cannot bring the lock back, and a second sweep is still refused while the first is pending', async ({ matrix }) => {
  const { chain, net } = matrix;
  const broken = (text: string): string => `${text.slice(0, -1)},{"chainId":84`;
  const { page, paid, swept } = await pendingSweepThenDamage(matrix, 'C2c', ({ mirror, snapshot }) => ({ mirror: broken(mirror), snapshot: broken(snapshot) }));
  // The node still holds the first sweep at nonce 0, so the chain, not the lost record, must stop a second one.
  await reviewButton(page).click();
  await expect(sweepView(page).getByText('A sweep from this address may still be pending. Check its status before signing anything new.')).toBeVisible();
  await expect(sweepView(page).getByRole('button', { name: 'Sign and broadcast directly', exact: true })).toBeDisabled();
  expect(net.sentRaw).toHaveLength(1);
  expect(await chain.pendingNonce(paid.stealth)).toBe(1);

  await chain.mine(1);
  expect((await chain.receipt(swept.hash))?.status).toBe('0x1');
  expect(await chain.balance(ACCOUNTS.destination)).toBe(swept.destinationBefore + swept.value);
  await expectPaidOnce(matrix, paid, NET - swept.value - await chain.gasOf(swept.hash));
  await expectDustRefused(matrix, page);
  expect(net.sentRaw).toHaveLength(1);
});

const VAULT_ROW: Row = { db: 'ghostpay-encrypted-seller-vault', store: 'vault', key: 'current' };
const VAULT_PASS = 'copper violet river starlight maple';
const VAULT_FIELD = 'Vault passphrase (required for each sweep action)';

async function saveVault(page: Page): Promise<void> {
  await keysView(page).getByLabel('New vault passphrase (14+ characters)').fill(VAULT_PASS);
  await keysView(page).getByLabel('Repeat vault passphrase').fill(VAULT_PASS);
  await keysView(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
  await expect(keysView(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true })).toBeVisible({ timeout: 60_000 });
}

const damagedVaults = [
  { id: 'C3a', what: 'a truncated', change: (text: string) => text.slice(0, text.length >> 1), refusal: 'This is not a valid GhostPay keystore file.', namesLoadedKeys: false },
  { id: 'C3b', what: 'an altered', change: tamperCiphertext, refusal: 'Wrong passphrase, or the keystore was modified.', namesLoadedKeys: true },
] as const;

for (const { id, what, change, refusal, namesLoadedKeys } of damagedVaults) {
  test(`[${id}] ${what} seller vault is refused and kept; the keystore file finds the payment and sweeps it exactly after the seller deletes that vault`, async ({ matrix }) => {
    const { chain, net } = matrix;
    const profile = matrix.profile('seller');
    const { page, keystore, paid } = await paidSeller(matrix, profile, `storage ${id}`, saveVault);
    const identity = await identityOf(await openKeys(page));
    await profile.close();
    const damaged = await offline(profile, async (p) => {
      const next = change(await row(p, VAULT_ROW) ?? '');
      await row(p, VAULT_ROW, next);
      return next;
    });

    const again = await openKeys(await profile.tab());
    const keys = keysView(again);
    await keys.getByLabel('Vault passphrase').fill(VAULT_PASS);
    await keys.getByRole('button', { name: 'Unlock saved vault' }).click();
    await expect(keys.getByText(refusal, { exact: false })).toBeVisible({ timeout: 60_000 });
    await expect(keys.getByRole('button', { name: 'Generate new keys' })).toBeVisible();
    await expect(keys.locator('code', { hasText: /^st:eth:0x/ })).toHaveCount(0);
    expect(await row(again, VAULT_ROW)).toBe(damaged);

    // The keystore file loads the same keys while the damaged record stays saved; no passphrase can satisfy that record.
    await importKeystore(again, keystore);
    expect(await identityOf(again)).toEqual(identity);
    await openSweep(again, paid.stealth);
    const review = await reviewSweep(sweepView(again), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
    await sweepView(again).getByLabel(VAULT_FIELD).fill(VAULT_PASS);
    await review.sign.click();
    await expect(sweepView(again).getByText(refusal, { exact: false })).toBeVisible({ timeout: 60_000 });
    // HD-12: name the recovery action where the sweep failed and again before deletion.
    const refusalAlert = sweepView(again).getByRole('alert').filter({ hasText: refusal });
    await expect(refusalAlert).toContainText('Verify backup', { useInnerText: true });
    expect(net.sentRaw).toEqual([]);
    expect(await sweepJournal(again)).toEqual([]);
    expect(await row(again, VAULT_ROW)).toBe(damaged);
    await expectPaidOnce(matrix, paid);

    await openKeys(again);
    await keys.getByRole('button', { name: 'Delete encrypted vault' }).click();
    const dialog = keys.getByRole('alertdialog', { name: 'Confirm delete encrypted vault' });
    await expect(dialog).toContainText('Verify backup', { useInnerText: true });
    if (namesLoadedKeys) {
      // The record still names the loaded keys, so deleting it needs a passphrase that no longer opens it (audit L1-02).
      await keys.getByLabel('Passphrase of this vault').fill(VAULT_PASS);
      await keys.getByRole('button', { name: 'Confirm delete encrypted vault' }).click();
      await expect(keys.getByText(refusal, { exact: false })).toBeVisible({ timeout: 60_000 });
      expect(await row(again, VAULT_ROW)).toBe(damaged);
      // Without keys in memory the typed phrase is enough. The keystore file then loads them again.
      await keys.getByRole('button', { name: 'Wipe keys from memory' }).click();
      await expect(keys.getByRole('button', { name: 'Generate new keys' })).toBeVisible();
      await keys.getByRole('button', { name: 'Delete encrypted vault' }).click();
    } else await expect(keys.getByText('This record is not a valid keystore, so its meta-address cannot be shown.')).toBeVisible();
    await expect(keys.getByRole('button', { name: 'Confirm delete encrypted vault' })).toBeDisabled();
    await keys.getByLabel(/This vault may be the only copy/).fill('Confirm delete encrypted vault');
    await keys.getByRole('button', { name: 'Confirm delete encrypted vault' }).click();
    await expect(keys.getByText('Encrypted vault deleted from this browser.', { exact: true })).toBeVisible();
    expect(await row(again, VAULT_ROW)).toBeNull();
    if (namesLoadedKeys) await importKeystore(again, keystore);
    await openSweep(again, paid.stealth);
    await expect(sweepView(again).getByLabel(VAULT_FIELD)).toHaveCount(0);
    await sweepAll(matrix, again, paid.stealth);
    await expectDustRefused(matrix, again);
    await expectPaidOnce(matrix, paid, await chain.balance(paid.stealth));
  });
}

test('[C3c] a saved vault record that is not even text turns sweeping off in that profile, and the keystore file sweeps the exact amount in a new one', async ({ matrix }) => {
  const { net, chain } = matrix;
  const profile = matrix.profile('seller');
  const { page, keystore, paid } = await paidSeller(matrix, profile, 'storage C3c', saveVault);
  const identity = await identityOf(await openKeys(page));
  await profile.close();
  await offline(profile, (p) => rawValue(p, VAULT_ROW, 7));

  const again = await openKeys(await profile.tab());
  await expect(keysView(again).getByText('Encrypted browser storage is unavailable', { exact: false }).first()).toBeVisible();
  await expect(keysView(again).getByRole('button', { name: 'Unlock saved vault' })).toHaveCount(0);
  await importKeystore(again, keystore);
  expect(await identityOf(again)).toEqual(identity);
  await openSweep(again, paid.stealth);
  await expect(sweepView(again).getByText('Could not check encrypted vault storage, so sweep signing is disabled until storage is available.')).toBeVisible();
  const review = await reviewSweep(sweepView(again), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
  await review.sign.click();
  await expect(sweepView(again).getByRole('alert').filter({ hasText: 'The saved encrypted vault record is invalid.' })).toBeVisible();
  expect(net.sentRaw).toEqual([]);
  expect(await sweepJournal(again)).toEqual([]);
  expect(await rawValue(again, VAULT_ROW)).toBe(7);
  await expectPaidOnce(matrix, paid);

  const fresh = await matrix.profile('seller-new').tab();
  await importKeystore(fresh, keystore);
  expect(await identityOf(fresh)).toEqual(identity);
  await openSweep(fresh, paid.stealth);
  await sweepAll(matrix, fresh, paid.stealth);
  await expectDustRefused(matrix, fresh);
  await expectPaidOnce(matrix, paid, await chain.balance(paid.stealth));
});

const VAULTS = { db: 'ghostpay-reconciliation-encrypted', store: 'vaults' } as const;
const SCAN_SLOT = /^ghostpay\.scan\.checkpoint\.v5\.[0-9a-f]{64}$/;
const LEDGER_SLOT = /^[0-9a-f]{64}:84532$/;

/** The one encrypted row whose key matches. Scan slots without a ciphertext are empty markers. */
async function encryptedRow(page: Page, key: RegExp): Promise<{ at: Row; text: string }> {
  const keys = await page.evaluate(async ({ db, store }) => {
    const open = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(db);
      r.onsuccess = () => { resolve(r.result); };
      r.onerror = () => { reject(new Error('open failed')); };
    });
    try {
      return await new Promise<string[]>((resolve) => {
        const r = open.transaction(store).objectStore(store).getAllKeys();
        r.onsuccess = () => { resolve(r.result.map(String)); };
      });
    } finally {
      open.close();
    }
  }, VAULTS);
  const found: { at: Row; text: string }[] = [];
  for (const k of keys.filter((name) => key.test(name))) {
    const at = { ...VAULTS, key: k };
    const text = await row(page, at) ?? '';
    if (text.includes('"ciphertext"')) found.push({ at, text });
  }
  if (found.length !== 1) throw new Error(`expected one encrypted row, found ${String(found.length)} in ${keys.join()}`);
  return found[0]!;
}

const LEDGER_FAILED = 'Payment observations could not be saved';
const RECORD_LINKED = 'Linked to a verified observation.';
const ONE_RECORD = '1 stored record in the current seller and chain scope.';
const scanState = (page: Page) => page.getByTestId('private-scan-state');

async function openScan(page: Page): Promise<void> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
}

/** A registered invoice paid once, scanned and saved: one ledger record and one scan checkpoint, both encrypted. */
async function recordedPayment(matrix: Matrix, profile: Profile, description: string) {
  const seller = await paidSeller(matrix, profile, description, undefined, true);
  const { page } = seller;
  await scanFromZero(page);
  await expect(page.getByText(/^Finished\./)).toContainText(' 1 payments found');
  const book = ledger(page);
  await book.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }).click();
  await book.getByRole('button', { name: 'Add verified payment to ledger' }).click();
  await expect(book.getByText(ONE_RECORD)).toBeVisible({ timeout: 30_000 });
  await book.getByRole('button', { name: 'Confirm proposed invoice match' }).first().click();
  await expect(book.getByText(RECORD_LINKED)).toBeVisible({ timeout: 30_000 });
  const backup = await savedDownload(page, () => book.getByRole('button', { name: 'Export encrypted reconciliation backup' }).click());
  await profile.close();
  return { ...seller, backup: backup.text };
}

test('[C4a] a damaged scan checkpoint stops scanning until the seller clears it; the stored ledger stays byte for byte, and a new scan finds, credits and sweeps the one payment', async ({ matrix }) => {
  const { chain, net } = matrix;
  const profile = matrix.profile('seller');
  const { keystore, paid } = await recordedPayment(matrix, profile, 'storage C4a');
  const damaged = await offline(profile, async (p) => {
    const { at, text } = await encryptedRow(p, SCAN_SLOT);
    await row(p, at, text.slice(0, text.length >> 1));
    return { at, text: await row(p, at), book: await encryptedRow(p, LEDGER_SLOT) };
  });

  const page = await profile.tab();
  await importKeystore(page, keystore);
  await openScan(page);
  await expect(scanState(page)).toContainText('Checkpoint invalidated. Clear saved scan history and rescan from an appropriate earlier block.');
  await expect(page.getByRole('alert').filter({ hasText: 'Saved scan history could not be authenticated or has an incompatible format. Clear it and rescan.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start scan' })).toBeDisabled();
  await expect(page.getByText(/^Finished\./)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sweep this payment' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Reload saved scan history' }).click();
  await expect(scanState(page)).toContainText('Checkpoint invalidated.');
  expect(await row(page, damaged.at)).toBe(damaged.text);
  expect(await row(page, damaged.book.at)).toBe(damaged.book.text);

  await page.getByRole('button', { name: 'Clear saved scan history' }).click();
  await expect(page.getByRole('button', { name: 'Start scan' })).toBeEnabled();
  await expect(page.getByLabel('Start block')).toHaveValue('0');
  expect(await row(page, damaged.at)).not.toBe(damaged.text);
  expect(await row(page, damaged.book.at)).toBe(damaged.book.text);
  await openSweep(page, paid.stealth);
  await sweepAll(matrix, page, paid.stealth);
  await expectDustRefused(matrix, page);
  await expectPaidOnce(matrix, paid, await chain.balance(paid.stealth));
  expect(net.sentRaw).toHaveLength(1);
  await openScan(page);
  const book = ledger(page);
  await book.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }).click();
  await expect(book.getByText(ONE_RECORD)).toBeVisible({ timeout: 30_000 });
  const record = book.locator('li.card').filter({ hasText: paid.hash.toLowerCase() }).filter({ hasText: 'Block ' });
  await expect(record).toHaveCount(1);
  await expect(record).toContainText('Router-verified when scanned');
  await expect(book.getByText(RECORD_LINKED)).toBeVisible();
});

test('[C4b] a damaged payment ledger blocks the scan result, is exported unchanged and discarded by the seller, then the payment is found and swept once', async ({ matrix }) => {
  const { chain, net } = matrix;
  const profile = matrix.profile('seller');
  const { keystore, paid, backup } = await recordedPayment(matrix, profile, 'storage C4b');
  const damaged = await offline(profile, async (p) => {
    const { at, text } = await encryptedRow(p, LEDGER_SLOT);
    const next = tamperCiphertext(text);
    await row(p, at, next);
    return { at, text: next, checkpoint: await encryptedRow(p, SCAN_SLOT) };
  });

  const page = await profile.tab();
  await importKeystore(page, keystore);
  await startScanFromZero(page);
  const failure = page.getByRole('alert').filter({ hasText: LEDGER_FAILED });
  await expect(failure).toBeVisible({ timeout: 30_000 });
  // HD-13: name the actual recovery button in the scan alert.
  const unlock = 'Unlock encrypted reconciliation vault';
  await expect(failure).toContainText(unlock, { useInnerText: true });
  await expect(scanState(page)).toContainText('Interrupted by a recoverable error. The last committed checkpoint is unchanged.');
  await expect(page.getByText(/^Finished\./)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sweep this payment' })).toHaveCount(0);
  expect(await row(page, damaged.at)).toBe(damaged.text);
  expect(await row(page, damaged.checkpoint.at)).toBe(damaged.checkpoint.text);

  const book = ledger(page);
  await book.getByRole('button', { name: unlock, exact: true }).click();
  const recovery = book.getByRole('group', { name: 'Encrypted reconciliation data cannot be opened' });
  await expect(recovery).toBeVisible({ timeout: 30_000 });
  const discard = recovery.getByRole('button', { name: 'Discard the unreadable data' });
  await expect(discard).toBeDisabled();
  const saved = await savedDownload(page, () => recovery.getByRole('button', { name: 'Export the stored text unchanged' }).click());
  expect(saved.text).toBe(damaged.text);
  await recovery.getByLabel('Check the saved copy').setInputFiles({ name: saved.name, mimeType: 'application/json', buffer: Buffer.from(saved.text, 'utf8') });
  await expect(recovery.getByText('The saved file matches the exported data.', { exact: false })).toBeVisible();
  expect(await row(page, damaged.at)).toBe(damaged.text);
  await discard.click();
  await book.getByRole('group', { name: 'Discard the unreadable data?' }).getByRole('button', { name: 'Discard and start an empty ledger' }).click();
  await expect(recovery).toHaveCount(0);
  await expect(book.getByText('No records saved.')).toBeVisible({ timeout: 30_000 });

  // A backup made before the discard comes back as history only: it does not vouch for the payment.
  await book.getByLabel('Encrypted reconciliation backup file', { exact: true }).and(book.locator('input[type="file"]')).setInputFiles({ name: 'ghostpay-reconciliation-encrypted.json', mimeType: 'application/json', buffer: Buffer.from(backup, 'utf8') });
  await book.getByRole('button', { name: 'Preview encrypted backup' }).click();
  await book.getByRole('button', { name: 'Activate previewed historical records' }).click();
  await expect(book.getByText(ONE_RECORD)).toBeVisible({ timeout: 30_000 });
  const record = book.locator('li.card').filter({ hasText: paid.hash.toLowerCase() }).filter({ hasText: 'Block ' });
  await expect(record).toContainText('Invalidated after a reorg; do not rely on this observation.');
  await expect(book.getByText(RECORD_LINKED)).toHaveCount(0);
  await expect(book.getByRole('button', { name: 'Add verified payment to ledger' })).toHaveCount(0);

  await scanFromZero(page);
  await expect(page.getByText(/^Finished\./)).toContainText(' 1 payments found');
  await book.getByRole('button', { name: 'Add verified payment to ledger' }).click();
  await expect(record).toContainText('Router-verified when scanned', { timeout: 30_000 });
  await expect(book.getByText(RECORD_LINKED)).toBeVisible();
  await expect(book.getByText('Distinct linked observations: 1.', { exact: false })).toBeVisible();
  await expect(book.getByText(ONE_RECORD)).toBeVisible();
  expect(net.sentRaw).toEqual([]);

  await openSweep(page, paid.stealth);
  await sweepAll(matrix, page, paid.stealth);
  await expectDustRefused(matrix, page);
  await expectPaidOnce(matrix, paid, await chain.balance(paid.stealth));
});

type StorageFault = typeof PAY_KEY | typeof SWEEP_KEY | 'indexedDB';

/**
 * Makes this open tab's writes to one localStorage key, or every new IndexedDB connection, fail like a full or refused
 * store. It is a fault inside the page: the disk itself is not full. Resolves to a function that ends the fault.
 */
async function refuseStorage(page: Page, fault: StorageFault): Promise<() => Promise<void>> {
  await page.evaluate((target) => {
    const w = window as unknown as { endStorageFault: () => void };
    const storage = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')!;
    const factory = Object.getOwnPropertyDescriptor(IDBFactory.prototype, 'open')!;
    const refuse = (): never => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
    if (target === 'indexedDB') Object.defineProperty(IDBFactory.prototype, 'open', { ...factory, value: refuse });
    else Object.defineProperty(Storage.prototype, 'setItem', { ...storage, value(this: Storage, key: string, value: string) {
      if (key === target) refuse();
      (storage.value as Storage['setItem']).call(this, key, value);
    } });
    w.endStorageFault = () => {
      Object.defineProperty(Storage.prototype, 'setItem', storage);
      Object.defineProperty(IDBFactory.prototype, 'open', factory);
    };
  }, fault);
  return () => page.evaluate(() => { (window as unknown as { endStorageFault: () => void }).endStorageFault(); });
}

for (const [id, fault, what] of [['C5a', PAY_KEY, 'browser storage is full'], ['C5b', 'indexedDB', 'the browser refuses its database']] as const) {
  test(`[${id}] when ${what} at Send, the wallet is never asked; after storage works again the same Send pays exactly once`, async ({ matrix }) => {
    const { chain } = matrix;
    const sellerPage = await matrix.profile('seller').seller();
    const link = await createPagesInvoice(sellerPage, matrix.site, { description: `storage ${id}` });
    const wallet = matrix.wallet(ACCOUNTS.payer);
    const page = await matrix.profile('payer').tab(wallet);
    const before = await chain.balance(ACCOUNTS.payer);
    const paid = await payOnce(matrix, page, wallet, link, async (send) => {
      const end = await refuseStorage(page, fault);
      await send.click();
      await expect(page.getByRole('alert').filter({ hasText: NO_NEW_REQUEST })).toBeVisible();
      await expect(page.getByText(/^Status: /)).toHaveCount(0);
      await expect(page.getByText('Submitted', { exact: true })).toHaveCount(0);
      expect(wallet.sends).toHaveLength(0);
      expect(wallet.requests).not.toContain('eth_sendTransaction');
      await end();
      expect(await walletJournal(page)).toEqual([]);
      expect(JSON.parse(await row(page, PAY_ROW) ?? '[]')).toEqual([]);
      expect(await chain.payments()).toEqual([]);
      expect(await chain.balance(ACCOUNTS.payer)).toBe(before);
      expect(await chain.pendingNonce(ACCOUNTS.payer)).toBe(0);
    });
    expect(wallet.sends).toHaveLength(1);
    expect(await walletJournal(page)).toMatchObject([{ status: 'submitted', hash: paid.hash }]);
  });
}

test('[C5c] when browser storage is full as a sweep is signed, nothing leaves the page and the lock stays; the seller re-reads it and signs that same nonce once', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { page, paid } = await paidSeller(matrix, matrix.profile('seller'), 'storage C5c');
  await openSweep(page, paid.stealth);
  const review = await reviewSweep(sweepView(page), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
  const end = await refuseStorage(page, SWEEP_KEY);
  await review.sign.click();
  await expect(sweepNote(page, BROKEN)).toContainText('This browser could not update every copy of the sweep record. A sweep may still be pending.');
  await expect(sweepNote(page, 'Submitted')).toHaveCount(0);
  await expect(reviewButton(page)).toBeDisabled();
  expect(await sweepJournal(page)).toEqual([]);
  await expectPaidOnce(matrix, paid);
  await end();

  await sweepView(page).getByRole('button', { name: 'Re-read the saved record' }).click();
  await expect(sweepNote(page, BROKEN)).toHaveCount(0);
  await expect(sweepNote(page, 'Outcome unknown')).toBeVisible();
  const [lock, ...others] = await sweepJournal(page);
  expect(others).toEqual([]);
  expect(lock).toMatchObject({ chainId: 84532, owner: paid.stealth, nonce: 0, status: 'unknown-after-handoff' });
  await sweepView(page).getByRole('button', { name: 'Check status', exact: true }).click();
  await expect(sweepView(page).getByText('No receipt found for this hash yet. That does not mean it was not sent; check again later.')).toBeVisible();
  await expect(reviewButton(page)).toBeDisabled();
  expect(net.sentRaw).toEqual([]);
  expect(await chain.pendingNonce(paid.stealth)).toBe(0);

  await expectSwept(matrix, page, paid.stealth, await signSweep(matrix, page, { replacement: true }));
  await expectDustRefused(matrix, page);
  await expectPaidOnce(matrix, paid, await chain.balance(paid.stealth));
});

test('[C5d] when the browser refuses its database as a sweep is signed, nothing is signed or recorded, and the same sweep works once the database is back', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { page, paid } = await paidSeller(matrix, matrix.profile('seller'), 'storage C5d');
  await openSweep(page, paid.stealth);
  const review = await reviewSweep(sweepView(page), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
  const end = await refuseStorage(page, 'indexedDB');
  await review.sign.click();
  await expect(sweepView(page).getByRole('alert').filter({ hasText: 'nothing was sent' })).toBeVisible();
  await expect(sweepNote(page, 'Submitted')).toHaveCount(0);
  await end();
  expect(net.sentRaw).toEqual([]);
  expect(await sweepJournal(page)).toEqual([]);
  expect(JSON.parse(await row(page, SWEEP_ROW) ?? '[]')).toEqual([]);
  await expectPaidOnce(matrix, paid);

  await openSweep(page, paid.stealth);
  await sweepAll(matrix, page, paid.stealth);
  await expectDustRefused(matrix, page);
  await expectPaidOnce(matrix, paid, await chain.balance(paid.stealth));
});
