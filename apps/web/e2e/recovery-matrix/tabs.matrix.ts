import type { Locator, Page } from '@playwright/test';
import { invoiceDigest, parseFragment } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { getAddress, keccak256, parseTransaction, toHex, type Address, type Hex } from 'viem';
import { openFresh } from '../helpers';
import { createPagesInvoice } from '../devnet/pages';
import { keysView, nav, reviewToFinalCheck, scan, scanMatches, sweepView, walletJournal } from '../devnet/ui';
import { reviewSweep } from '../sweep-review';
import { readSweepSnapshot } from '../sweep-network';
import { ACCOUNTS, APP_RPC, FEE, FINALITY, NET, PRICE, expect, openDefect, savedDownload, test, type Chain, type Matrix, type MatrixNetwork, type MatrixWallet } from './fixtures';

/*
 * T cases: more than one tab, or more than one browser profile, acts on the same invoice or the same one-time address.
 * Tabs of one profile share one durable journal. Profiles share nothing but the chain and a backup file the user moves.
 */

const PASS = 'saffron ladder compass orchard velvet';
const ALREADY = 'A previous wallet attempt for this action already exists in this browser profile. Check its outcome. Clearing a payment does not permit a second send.';
const INCLUDED = 'Included in a canonical block. Waiting for the chain’s configured confirmation depth.';
const NO_RECEIPT = 'No receipt found for this hash yet. That does not mean it was not sent; check again later.';
const PENDING = 'A sweep from this address may still be pending. Check its status before signing anything new.';
const RECORD_INVALID = 'The saved sweep attempt record is unavailable or invalid. Signing stays disarmed; a sweep may still be pending. Check every address you swept from on a block explorer before signing again.';
const REREAD = 'Re-read the saved record';
/** Both are true for a tab that was stopped before handoff; the order of the RPC answers decides which check stops it. */
const STOPPED = new RegExp(`^(?:${PENDING.replaceAll('.', '\\.')}|The review changed while signing, before handoff\\. No transaction or order was sent\\. Review and sign again\\.)$`);
const TOO_LOW = 'The balance does not cover the network fee.';

const send = (page: Page): Locator => page.getByRole('button', { name: 'Send payment in my wallet' });
const refused = (page: Page): Locator => page.getByRole('alert').filter({ hasText: ALREADY });
const journal = (page: Page): Locator => page.getByRole('region', { name: 'Wallet attempt journal' });
const ledger = (page: Page): Locator => page.locator('section[aria-labelledby="ledger-heading"]');
const signButton = (page: Page): Locator => sweepView(page).getByRole('button', { name: 'Sign and broadcast directly', exact: true });
const reviewButton = (page: Page): Locator => sweepView(page).getByRole('button', { name: 'Review direct sweep', exact: true });
const checkSweep = (page: Page): Locator => sweepView(page).getByRole('button', { name: 'Check status', exact: true });
/** The Sweep notice for the recorded attempt. */
const attempt = (page: Page, title: 'Submitted' | 'Outcome unknown' | 'Included on chain' | 'Replaced on chain'): Locator =>
  sweepView(page).getByRole('note').filter({ has: page.locator('.notice-title', { hasText: title }) });
/** The text of the Sweep error notice, without its icon and label. */
const sweepError = (page: Page): Locator => sweepView(page).getByRole('alert').locator('div');
/** Any claim that this tab's own profile has a sweep in flight or done. */
const anyAttempt = (page: Page): Locator => sweepView(page).locator('.notice-title', { hasText: /(?:Submitted|Included on chain|Reverted on chain|Replaced on chain|Outcome unknown)/ });

/** Payment records in IndexedDB, the copy that decides; localStorage is only its mirror. Never creates the database. */
function durableAttempts(page: Page): Promise<{ status: string; hash?: string; account: string; kind: string }[]> {
  return page.evaluate(async (name) => {
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return [];
    return new Promise<{ status: string; hash?: string; account: string; kind: string }[]>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => { reject(new Error('open failed')); };
      open.onsuccess = () => {
        const db = open.result;
        const get = db.transaction('journal', 'readonly').objectStore('journal').get('snapshot');
        get.onerror = () => { db.close(); reject(new Error('read failed')); };
        get.onsuccess = () => {
          db.close();
          resolve(typeof get.result === 'string' ? JSON.parse(get.result) as { status: string; hash?: string; account: string; kind: string }[] : []);
        };
      };
    });
  }, 'ghostpay-wallet-attempt-journal');
}

async function openToSend(page: Page, link: string, chain: Chain, wallet: MatrixWallet): Promise<void> {
  await openFresh(page, link);
  await reviewToFinalCheck(page, chain.state.router, wallet.name);
}

/** Pays the invoice through the app and returns the mined payment. */
async function payOnce(page: Page, link: string, chain: Chain, wallet: MatrixWallet): Promise<Hex> {
  await openToSend(page, link, chain, wallet);
  await send(page).click();
  await expect(page.getByText(/^Status: included in block \d+ \(not necessarily final yet\)\.$/)).toBeVisible({ timeout: 30_000 });
  const hash = wallet.hashes.at(-1);
  if (hash === undefined) throw new Error('the wallet sent nothing');
  return hash;
}

const digestOf = async (link: string): Promise<string> => `0x${bytesToHex(invoiceDigest((await parseFragment(new URL(link).hash)).invoice))}`;

/** A payer that never got a success message must not see one of these. */
async function expectNoPaidClaim(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Submitted' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Payment sent, verifying' })).toHaveCount(0);
  await expect(page.getByText(/^Status: included in block/)).toHaveCount(0);
}

async function keystoreOf(page: Page): Promise<string> {
  await keysView(page).getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(PASS);
  await keysView(page).getByLabel('Repeat passphrase', { exact: true }).fill(PASS);
  return (await savedDownload(page, () => keysView(page).getByRole('button', { name: 'Download encrypted keystore' }).click())).text;
}

/** Keys live in one tab's memory, so every other tab or profile loads the seller's own keystore file. */
async function loadKeystore(page: Page, keystore: string): Promise<void> {
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  await keysView(page).getByText('Import an encrypted keystore', { exact: true }).click();
  await keysView(page).getByLabel('Keystore file', { exact: true }).setInputFiles({ name: 'ghostpay-keystore.json', mimeType: 'application/json', buffer: Buffer.from(keystore, 'utf8') });
  await keysView(page).getByLabel('Passphrase', { exact: true }).fill(PASS);
  await keysView(page).getByRole('button', { name: 'Decrypt and load' }).click();
  await expect(keysView(page).getByText('Keystore decrypted; keys are in memory.', { exact: true })).toBeVisible({ timeout: 60_000 });
}

async function expectScanFound(page: Page, payments: number): Promise<void> {
  await expect(page.getByText(new RegExp(`^Finished\\. ${String(payments)} announcements checked, ${String(payments)} payments found\\.`))).toBeVisible({ timeout: 60_000 });
  await expect(scanMatches(page)).toHaveCount(payments);
}

async function openSweep(page: Page, stealth: Address, destination: Address): Promise<void> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await scanMatches(page).filter({ has: page.locator('code').getByText(stealth, { exact: true }) }).getByRole('button', { name: 'Sweep this payment' }).click();
  await sweepView(page).getByLabel(/Directly/).check();
  await sweepView(page).getByLabel('Destination address (your own wallet)').fill(destination);
}

async function readBalance(page: Page): Promise<void> {
  await sweepView(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(sweepView(page).getByText(/^\d+(?:\.\d+)? ETH$/).first()).toBeVisible({ timeout: 30_000 });
}

/** Every different sweep any tab or profile signed and handed to its RPC, whether or not a node ever got it. */
const signedSweeps = (net: MatrixNetwork): Hex[] => [...new Set([...net.sentRaw, ...net.withheldRaw])];

function decodeSweep(raw: Hex): { readonly hash: Hex; readonly to: Address; readonly value: bigint; readonly nonce: number } {
  const tx = parseTransaction(raw);
  return { hash: keccak256(raw), to: getAddress(tx.to ?? '0x'), value: tx.value ?? 0n, nonce: tx.nonce ?? 0 };
}

/**
 * geth estimates gas on the latest block unless asked otherwise, anvil on the pending one, where a waiting sweep already
 * took the funds. Answers with this chain's own estimate at the latest block, so that anvil's default does not refuse a
 * second sweep for a reason that a real node does not have.
 */
async function estimateLikeGeth({ chain, net }: Matrix, from: Address, to: Address, value: bigint): Promise<void> {
  const gas = await chain.call<Hex>('eth_estimateGas', [{ from, to, value: toHex(value) }, 'latest']);
  net.fault = (method) => method === 'eth_estimateGas' ? { kind: 'answer', result: gas } : undefined;
}

/** The seller's address after one sweep: exactly that value left it, and it paid exactly that transaction's gas. */
async function expectSweptOnce(chain: Chain, stealth: Address, raw: Hex): Promise<void> {
  const sweep = decodeSweep(raw);
  // The node answers a broadcast before it mines the block.
  await expect.poll(async () => (await chain.receipt(sweep.hash))?.status).toBe('0x1');
  expect(sweep.nonce).toBe(0);
  expect(await chain.nonce(stealth)).toBe(1);
  expect(await chain.pendingNonce(stealth)).toBe(1);
  expect(await chain.balance(stealth)).toBe(NET - sweep.value - await chain.gasOf(sweep.hash));
}

/** The remaining dust is offered for no further sweep, and nothing is signed for it. */
async function expectNothingLeftToSweep(page: Page, net: MatrixNetwork): Promise<void> {
  const before = signedSweeps(net).length;
  await readBalance(page);
  await reviewButton(page).click();
  await expect(sweepError(page)).toHaveText(TOO_LOW, { timeout: 30_000 });
  await expect(signButton(page)).toBeDisabled();
  expect(signedSweeps(net)).toHaveLength(before);
}

interface Paid { readonly seller: Page; readonly sellerProfile: ReturnType<Matrix['profile']>; readonly keystore: string; readonly link: string; readonly stealth: Address }

/** One seller with a keystore file and one mined 0.5 ETH payment to its one-time address, final unless asked otherwise. */
async function paidSeller(matrix: Matrix, description: string, opts: { readonly register?: boolean; readonly pending?: boolean } = {}): Promise<Paid> {
  const { chain, site } = matrix;
  const sellerProfile = matrix.profile('seller');
  const seller = await sellerProfile.seller();
  const keystore = await keystoreOf(seller);
  const link = await createPagesInvoice(seller, site, { description, register: opts.register === true });
  const payer = matrix.profile('payer');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  await payOnce(await payer.tab(wallet), link, chain, wallet);
  await payer.close();
  if (opts.pending !== true) await chain.mine(FINALITY + 1);
  const [paid] = await chain.payments();
  if (paid === undefined) throw new Error('payment missing');
  expect(await chain.balance(paid.stealth)).toBe(NET);
  return { seller, sellerProfile, keystore, link, stealth: getAddress(paid.stealth) };
}

/**
 * Holds one tab's calls of `method` until `release`, so that the other tab really acts in the middle of this tab's scan
 * or signature. Requests are only delayed: afterwards they take the fixture's normal path to the chain.
 */
async function holdRpc(page: Page, method: 'eth_getLogs' | 'eth_gasPrice' | 'eth_estimateGas'): Promise<{ readonly held: () => number; readonly release: () => void }> {
  let held = 0;
  let release = (): void => undefined;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`${APP_RPC}/**`, async (route) => {
    if (route.request().postData()?.includes(`"${method}"`) === true) {
      held += 1;
      await opened;
    }
    await route.fallback();
  });
  return { held: () => held, release: () => { release(); } };
}

/** Starts a scan from block 0 (or the saved checkpoint) without waiting for its end. */
async function startScan(page: Page): Promise<void> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
}

// A node that loads the saved chain continues that chain's old clock. The ledger compares block time with invoice time.
test.beforeEach(async ({ matrix }) => {
  await matrix.chain.call('evm_setTime', [Math.floor(Date.now() / 1000)]);
});

test('[T1a] two tabs of one payer press Send together: one payment is made and the refused tab can follow it', async ({ matrix }) => {
  const { chain, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'two payer tabs' });
  const profile = matrix.profile('payer');
  // One wallet extension serves every tab of a profile, so its counters cover both.
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const tabs = [await profile.tab(wallet), await profile.tab(wallet)] as const;
  for (const tab of tabs) await openToSend(tab, link, chain, wallet);
  const payerBefore = await chain.balance(ACCOUNTS.payer);
  const feeBefore = await chain.balance(chain.state.feeRecipient);
  const nonce = await chain.nonce(ACCOUNTS.payer);

  await chain.automine(false);
  await Promise.all(tabs.map((tab) => send(tab).click()));
  await expect.poll(async () => await refused(tabs[0]).count() + await refused(tabs[1]).count()).toBe(1);
  await expect.poll(() => wallet.hashes.length).toBe(1);
  const [winner, loser] = await refused(tabs[0]).count() === 0 ? tabs : [tabs[1], tabs[0]];
  const hash = wallet.hashes[0]!;
  await expect(winner.getByRole('status').filter({ hasText: 'Waiting for inclusion…' })).toBeVisible();
  await expect(loser.getByText('Waiting for inclusion…')).toHaveCount(0);
  await expectNoPaidClaim(loser);

  // The refused tab learns the other tab's hash from the shared journal and asks the chain about it itself.
  const row = journal(loser).getByRole('listitem').filter({ hasText: hash });
  await row.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(row.getByRole('status')).toHaveText('Pending. The RPC sees the transaction without a verified receipt.');
  await chain.mine(1);
  await chain.automine(true);
  const block = Number(BigInt((await chain.mined(hash)).blockNumber));
  await expect(winner.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 30_000 });
  await expect(winner.getByText(`Status: included in block ${String(block)} (not necessarily final yet).`, { exact: true })).toBeVisible();
  await row.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(row.getByRole('status')).toHaveText(INCLUDED);
  await expectNoPaidClaim(loser);

  // A new browser process on the same profile still refuses the invoice.
  const record = { status: 'submitted', hash, account: ACCOUNTS.payer.toLowerCase(), kind: 'payment' };
  expect(await durableAttempts(loser)).toMatchObject([record]);
  await profile.close();
  const again = await profile.tab(wallet);
  await openToSend(again, link, chain, wallet);
  await send(again).click();
  await expect(refused(again)).toBeVisible();
  await expectNoPaidClaim(again);
  const durable = await durableAttempts(again);
  expect(durable).toHaveLength(1);
  expect(durable).toMatchObject([record]);
  expect(await walletJournal(again)).toMatchObject([record]);

  expect(wallet.sends).toHaveLength(1);
  const payments = await chain.payments();
  expect(payments).toHaveLength(1);
  expect(payments[0]).toMatchObject({ hash, net: NET, from: ACCOUNTS.payer });
  expect(await chain.pendingNonce(ACCOUNTS.payer)).toBe(nonce + 1);
  expect(await chain.balance(payments[0]!.stealth)).toBe(NET);
  expect(await chain.balance(chain.state.feeRecipient)).toBe(feeBefore + FEE);
  expect(await chain.balance(ACCOUNTS.payer)).toBe(payerBefore - PRICE - await chain.gasOf(hash));
});

test('[T1b] the paying tab is closed while its wallet still asks: the other tab keeps refusing, the late approval is the only payment', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'closed paying tab' });
  const profile = matrix.profile('payer');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const tabs = [await profile.tab(wallet), await profile.tab(wallet)] as const;
  for (const tab of tabs) await openToSend(tab, link, chain, wallet);
  const payerBefore = await chain.balance(ACCOUNTS.payer);
  const feeBefore = await chain.balance(chain.state.feeRecipient);

  wallet.mode = 'hold';
  await Promise.all(tabs.map((tab) => send(tab).click()));
  await expect.poll(async () => await refused(tabs[0]).count() + await refused(tabs[1]).count()).toBe(1);
  await expect.poll(() => wallet.held.length).toBe(1);
  const [asking, other] = await refused(tabs[0]).count() === 0 ? tabs : [tabs[1], tabs[0]];
  await asking.close();
  expect(await chain.payments()).toHaveLength(0);

  // Nothing is on chain yet, but the wallet can still approve, so a second request must not be made.
  await openToSend(other, link, chain, wallet);
  await send(other).click();
  await expect(refused(other)).toBeVisible();
  expect(wallet.sends).toHaveLength(1);
  const hash = await wallet.approveHeld();
  await expect.poll(async () => (await chain.receipt(hash))?.status).toBe('0x1');

  await openToSend(other, link, chain, wallet);
  await send(other).click();
  await expect(refused(other)).toBeVisible();
  // No page ever received the hash: the app must say "unknown", not paid and not unpaid.
  await expect(journal(other).getByRole('listitem')).toHaveCount(1);
  await expect(journal(other).getByRole('listitem')).toContainText('Outcome unknown; check your wallet before retrying.');
  await expectNoPaidClaim(other);
  const durable = await durableAttempts(other);
  expect(durable).toHaveLength(1);
  expect(durable[0]).toMatchObject({ status: 'unknown', account: ACCOUNTS.payer.toLowerCase(), kind: 'payment' });
  expect(durable[0]).not.toHaveProperty('hash');
  expect(wallet.sends).toHaveLength(1);
  const payments = await chain.payments();
  expect(payments).toHaveLength(1);
  const stealth = getAddress(payments[0]!.stealth);
  expect(await chain.balance(stealth)).toBe(NET);
  expect(await chain.balance(chain.state.feeRecipient)).toBe(feeBefore + FEE);
  expect(await chain.balance(ACCOUNTS.payer)).toBe(payerBefore - PRICE - await chain.gasOf(hash));

  // The seller settles the payer's doubt: the payment is found and can be moved.
  await chain.mine(FINALITY + 1);
  await scan(seller);
  await expectScanFound(seller, 1);
  const destinationBefore = await chain.balance(ACCOUNTS.destination);
  await openSweep(seller, stealth, ACCOUNTS.destination);
  await readBalance(seller);
  await (await reviewSweep(sweepView(seller), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination })).sign.click();
  await expect(attempt(seller, 'Submitted')).toBeVisible({ timeout: 30_000 });
  const raws = signedSweeps(net);
  expect(raws).toHaveLength(1);
  await expectSweptOnce(chain, stealth, raws[0]!);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(destinationBefore + decodeSweep(raws[0]!).value);
});

test('[T2a] a second tab of one seller is already signing when the first tab broadcasts its sweep: it stops, and both tabs can confirm the one sweep', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { seller, sellerProfile, keystore, stealth } = await paidSeller(matrix, 'two seller tabs');
  const second = await sellerProfile.tab();
  await loadKeystore(second, keystore);
  const before = [await chain.balance(ACCOUNTS.destination), await chain.balance(ACCOUNTS.otherDestination)] as const;
  const tabs = [{ page: seller, destination: ACCOUNTS.destination }, { page: second, destination: ACCOUNTS.otherDestination }] as const;
  const reviewed: bigint[] = [];
  for (const { page, destination } of tabs) {
    await scan(page);
    await expectScanFound(page, 1);
    await openSweep(page, stealth, destination);
    await readBalance(page);
    reviewed.push((await reviewSweep(sweepView(page), { asset: 'ETH', balance: NET, destination })).net);
  }
  expect(signedSweeps(net)).toHaveLength(0);

  await chain.automine(false);
  // The second tab is held after it read the address's nonce (none pending) and balance, so the chain can no longer tell
  // it about the first sweep: only what the two tabs share in this profile can still stop it.
  const [winner, loser] = tabs;
  const gate = await holdRpc(loser.page, 'eth_estimateGas');
  const asked = net.methods.length;
  await signButton(loser.page).click();
  await expect.poll(gate.held).toBe(1);
  expect(net.methods.slice(asked).filter((method) => method === 'eth_getTransactionCount')).toHaveLength(2);
  expect(await chain.pendingNonce(stealth)).toBe(0);
  await signButton(winner.page).click();
  await expect(attempt(winner.page, 'Submitted')).toBeVisible({ timeout: 30_000 });
  await expect(attempt(loser.page, 'Submitted')).toBeVisible();
  await estimateLikeGeth(matrix, stealth, loser.destination, reviewed[1]!);
  const released = net.methods.length;
  gate.release();
  await expect(sweepError(loser.page)).toHaveText(STOPPED, { timeout: 30_000 });
  expect(net.methods.slice(released)).not.toContain('eth_getTransactionCount');
  await expect(sweepView(winner.page).getByRole('alert')).toHaveCount(0);
  const raws = signedSweeps(net);
  expect(raws).toHaveLength(1);
  const sweep = decodeSweep(raws[0]!);
  expect(sweep.to).toBe(winner.destination);
  await expect(attempt(loser.page, 'Submitted').locator('code')).toHaveText(sweep.hash);
  await expect(reviewButton(loser.page)).toBeDisabled();
  await expect(signButton(loser.page)).toBeDisabled();
  await checkSweep(loser.page).click();
  await expect(attempt(loser.page, 'Submitted')).toContainText(NO_RECEIPT);
  await expect(attempt(loser.page, 'Included on chain')).toHaveCount(0);

  net.fault = undefined;
  await chain.mine(1);
  await chain.automine(true);
  await checkSweep(loser.page).click();
  await expect(attempt(loser.page, 'Included on chain').locator('code')).toHaveText(sweep.hash);
  await expect(attempt(winner.page, 'Included on chain').locator('code')).toHaveText(sweep.hash);
  expect(await readSweepSnapshot(loser.page)).toEqual([{ chainId: 84532, owner: stealth, nonce: 0, expectedHash: sweep.hash, status: 'included' }]);
  for (const { page } of tabs) await expectNothingLeftToSweep(page, net);

  expect(signedSweeps(net)).toHaveLength(1);
  await expectSweptOnce(chain, stealth, raws[0]!);
  expect(await chain.balance(winner.destination)).toBe(before[0] + sweep.value);
  expect(await chain.balance(loser.destination)).toBe(before[1]);
});

test('[T2b] a second seller profile signs a sweep it reviewed before the first profile swept: nothing is sent', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { seller, keystore, stealth } = await paidSeller(matrix, 'stale sweep review');
  const other = await matrix.profile('seller-copy').tab();
  await loadKeystore(other, keystore);
  const before = [await chain.balance(ACCOUNTS.destination), await chain.balance(ACCOUNTS.otherDestination)] as const;
  for (const page of [seller, other]) {
    await scan(page);
    await expectScanFound(page, 1);
  }
  await openSweep(other, stealth, ACCOUNTS.otherDestination);
  await readBalance(other);
  const stale = await reviewSweep(sweepView(other), { asset: 'ETH', balance: NET, destination: ACCOUNTS.otherDestination });

  await openSweep(seller, stealth, ACCOUNTS.destination);
  await readBalance(seller);
  await (await reviewSweep(sweepView(seller), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination })).sign.click();
  await expect(attempt(seller, 'Submitted')).toBeVisible({ timeout: 30_000 });
  await checkSweep(seller).click();
  await expect(attempt(seller, 'Included on chain')).toBeVisible();

  await stale.sign.click();
  await expect(sweepError(other)).toHaveText(
    'Your RPC returned an unexpected balance.This attempt sent nothing. Review the sweep again before signing. If the balance has changed, read it again first.',
    { timeout: 30_000 },
  );
  await expect(anyAttempt(other)).toHaveCount(0);
  expect(await readSweepSnapshot(other)).toEqual([]);
  await expectNothingLeftToSweep(other, net);

  const raws = signedSweeps(net);
  expect(raws).toHaveLength(1);
  await expectSweptOnce(chain, stealth, raws[0]!);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(before[0] + decodeSweep(raws[0]!).value);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(before[1]);
});

test('[T2c] two seller profiles both signed nonce 0: only one sweep can land, the other profile ends at "Replaced on chain" and can sweep again', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { seller, keystore, stealth } = await paidSeller(matrix, 'two signed sweeps');
  const otherProfile = matrix.profile('seller-copy');
  let other = await otherProfile.tab();
  await loadKeystore(other, keystore);
  const before = [await chain.balance(ACCOUNTS.destination), await chain.balance(ACCOUNTS.otherDestination)] as const;
  for (const page of [seller, other]) {
    await scan(page);
    await expectScanFound(page, 1);
  }

  // The copy signs first, but its RPC connection breaks before the node gets the bytes.
  await openSweep(other, stealth, ACCOUNTS.otherDestination);
  await readBalance(other);
  const lost = await reviewSweep(sweepView(other), { asset: 'ETH', balance: NET, destination: ACCOUNTS.otherDestination });
  net.fault = (method) => method === 'eth_sendRawTransaction' ? { kind: 'drop' } : undefined;
  await lost.sign.click();
  await expect(attempt(other, 'Outcome unknown')).toBeVisible({ timeout: 60_000 });
  net.fault = undefined;
  expect(new Set(net.withheldRaw).size).toBe(1);
  const lostRaw = net.withheldRaw[0]!;
  expect(decodeSweep(lostRaw)).toMatchObject({ to: ACCOUNTS.otherDestination, nonce: 0 });
  await expect(attempt(other, 'Outcome unknown').locator('code').first()).toHaveText(keccak256(lostRaw));

  await openSweep(seller, stealth, ACCOUNTS.destination);
  await readBalance(seller);
  await (await reviewSweep(sweepView(seller), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination })).sign.click();
  await expect(attempt(seller, 'Submitted')).toBeVisible({ timeout: 30_000 });
  expect(net.sentRaw).toHaveLength(1);
  const landedRaw = net.sentRaw[0]!;
  await expectSweptOnce(chain, stealth, landedRaw);
  const landed = decodeSweep(landedRaw);

  // The lost bytes surface later: the node refuses them, and neither tab may call them sent or included.
  await expect(chain.call('eth_sendRawTransaction', [lostRaw])).rejects.toThrow(/nonce too low/i);
  await checkSweep(other).click();
  await expect(attempt(other, 'Outcome unknown')).toContainText(NO_RECEIPT);
  await sweepView(other).getByRole('button', { name: 'Review replacement', exact: true }).click();
  await expect(sweepError(other)).toHaveText('A transaction with this nonce is already on chain, so a replacement could never be included. Check the status of the pending sweep.');
  await expect(sweepView(other).getByRole('button', { name: 'Sign a replacement with the same nonce', exact: true })).toBeDisabled();
  await expect(signButton(other)).toBeDisabled();

  // The uncertain sweep survives a restart of that profile and resolves once the used nonce is final.
  await otherProfile.close();
  await chain.mine(FINALITY + 1);
  other = await otherProfile.tab();
  await loadKeystore(other, keystore);
  await scan(other);
  await expectScanFound(other, 1);
  await openSweep(other, stealth, ACCOUNTS.otherDestination);
  await expect(attempt(other, 'Outcome unknown').locator('code').first()).toHaveText(keccak256(lostRaw));
  await checkSweep(other).click();
  await expect(attempt(other, 'Replaced on chain')).toContainText('that nonce is already used in a finalized block, so this transaction can never be included.');
  await expect(attempt(other, 'Included on chain')).toHaveCount(0);
  await expectNothingLeftToSweep(other, net);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(before[0] + landed.value);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(before[1]);

  // "You can sign again" is true: new money at the same address leaves once, with the next nonce.
  const dust = await chain.balance(stealth);
  await chain.call('eth_sendTransaction', [{ from: ACCOUNTS.stranger, to: stealth, value: toHex(PRICE) }]);
  await readBalance(other);
  await (await reviewSweep(sweepView(other), { asset: 'ETH', balance: dust + PRICE, destination: ACCOUNTS.otherDestination })).sign.click();
  await expect(attempt(other, 'Submitted')).toBeVisible({ timeout: 30_000 });
  await checkSweep(other).click();
  await expect(attempt(other, 'Included on chain')).toBeVisible();
  expect(net.sentRaw).toHaveLength(2);
  const next = decodeSweep(net.sentRaw[1]!);
  expect(next).toMatchObject({ nonce: 1, to: ACCOUNTS.otherDestination });
  expect(await chain.nonce(stealth)).toBe(2);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(before[1] + next.value);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(before[0] + landed.value);
  expect(await chain.balance(stealth)).toBe(dust + PRICE - next.value - await chain.gasOf(next.hash));
});

test('[T2d] a second seller profile acts while the first sweep is still pending: no second sweep is broadcast', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { seller, keystore, stealth } = await paidSeller(matrix, 'pending sweep in another profile');
  const other = await matrix.profile('seller-copy').tab();
  await loadKeystore(other, keystore);
  const before = [await chain.balance(ACCOUNTS.destination), await chain.balance(ACCOUNTS.otherDestination)] as const;
  for (const page of [seller, other]) {
    await scan(page);
    await expectScanFound(page, 1);
  }
  await openSweep(seller, stealth, ACCOUNTS.destination);
  await readBalance(seller);
  const first = await reviewSweep(sweepView(seller), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
  await chain.automine(false);
  await first.sign.click();
  await expect(attempt(seller, 'Submitted')).toBeVisible({ timeout: 30_000 });
  expect(await chain.pendingNonce(stealth)).toBe(1);
  expect(await chain.nonce(stealth)).toBe(0);

  await estimateLikeGeth(matrix, stealth, ACCOUNTS.otherDestination, first.net);
  // The copy has no record of that sweep and still reads the full mined balance; only the pending nonce tells it.
  await openSweep(other, stealth, ACCOUNTS.otherDestination);
  await readBalance(other);
  await reviewButton(other).click();
  const alert = sweepView(other).getByRole('alert');
  await expect.poll(async () => await signButton(other).isEnabled() || await alert.count() > 0, { timeout: 30_000 }).toBe(true);
  if (await signButton(other).isEnabled()) {
    await signButton(other).click();
    await expect.poll(async () => await alert.count() + await checkSweep(other).count(), { timeout: 30_000 }).toBeGreaterThan(0);
  }
  const raws = signedSweeps(net);
  expect(raws.map((raw) => decodeSweep(raw).nonce)).toEqual([0]);
  await expect(sweepError(other)).toHaveText(PENDING);
  await expect(anyAttempt(other)).toHaveCount(0);

  net.fault = undefined;
  await chain.mine(1);
  await chain.automine(true);
  await checkSweep(seller).click();
  await expect(attempt(seller, 'Included on chain')).toBeVisible();
  await expectNothingLeftToSweep(other, net);
  await expectSweptOnce(chain, stealth, raws[0]!);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(before[0] + decodeSweep(raws[0]!).value);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(before[1]);
});

test('[T2e] two tabs of one seller hand over their sweeps in the same moment: one sweep is broadcast, and the refused tab points at that one', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { seller, sellerProfile, keystore, stealth } = await paidSeller(matrix, 'sweeps in the same moment');
  const second = await sellerProfile.tab();
  await loadKeystore(second, keystore);
  const before = [await chain.balance(ACCOUNTS.destination), await chain.balance(ACCOUNTS.otherDestination)] as const;
  const tabs = [{ page: seller, destination: ACCOUNTS.destination, before: before[0] }, { page: second, destination: ACCOUNTS.otherDestination, before: before[1] }] as const;
  for (const { page, destination } of tabs) {
    await scan(page);
    await expectScanFound(page, 1);
    await openSweep(page, stealth, destination);
    await readBalance(page);
    await reviewSweep(sweepView(page), { asset: 'ETH', balance: NET, destination });
  }
  await chain.automine(false);
  const gates = [await holdRpc(seller, 'eth_gasPrice'), await holdRpc(second, 'eth_gasPrice')] as const;
  for (const { page } of tabs) await signButton(page).click();
  for (const gate of gates) await expect.poll(gate.held).toBe(1);
  for (const gate of gates) gate.release();
  for (const { page } of tabs) {
    await expect(sweepView(page).getByText('Working…', { exact: true })).toHaveCount(0, { timeout: 30_000 });
    await expect(attempt(page, 'Submitted')).toBeVisible();
  }
  const raws = signedSweeps(net);
  expect(raws).toHaveLength(1);
  const sweep = decodeSweep(raws[0]!);
  const [winner, loser] = sweep.to === tabs[0].destination ? tabs : [tabs[1], tabs[0]];
  expect(sweep.to).toBe(winner.destination);
  await expect(sweepView(winner.page).getByRole('alert')).toHaveCount(0);
  // When the refused tab sees the other one's localStorage write late, the app calls the intact saved record invalid. One
  // press on its own recovery button clears that; the record itself is right either way.
  await expect(sweepError(loser.page)).toHaveText(new RegExp(`${STOPPED.source}|^${RECORD_INVALID.replaceAll('.', '\\.')}$`));
  const calledInvalid = await sweepError(loser.page).innerText() === RECORD_INVALID;
  openDefect('HD-5', 'the tab refused in a simultaneous sweep can call the intact saved sweep record invalid', calledInvalid, 'timing');
  const reread = sweepView(loser.page).getByRole('button', { name: REREAD });
  if (calledInvalid) await reread.click();
  await expect(reread).toHaveCount(0);
  await expect(attempt(loser.page, 'Submitted').locator('code')).toHaveText(sweep.hash);
  await expect(attempt(loser.page, 'Included on chain')).toHaveCount(0);
  await expect(signButton(loser.page)).toBeDisabled();
  expect(await readSweepSnapshot(loser.page)).toEqual([{ chainId: 84532, owner: stealth, nonce: 0, expectedHash: sweep.hash, status: 'submitted' }]);

  // Reopened, the refused tab follows the one sweep to its end.
  await loser.page.close();
  await chain.mine(1);
  await chain.automine(true);
  const reopened = await sellerProfile.tab();
  await loadKeystore(reopened, keystore);
  await scan(reopened);
  await expectScanFound(reopened, 1);
  await openSweep(reopened, stealth, loser.destination);
  await expect(attempt(reopened, 'Submitted').locator('code')).toHaveText(sweep.hash);
  await checkSweep(reopened).click();
  await expect(attempt(reopened, 'Included on chain').locator('code')).toHaveText(sweep.hash);
  await expectNothingLeftToSweep(reopened, net);
  await expectSweptOnce(chain, stealth, raws[0]!);
  expect(await chain.balance(winner.destination)).toBe(winner.before + sweep.value);
  expect(await chain.balance(loser.destination)).toBe(loser.before);
});

test('[T3a] one tab sweeps while the other is still scanning: the scan completes and cannot start a second sweep', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { seller: scanning, sellerProfile, keystore, stealth } = await paidSeller(matrix, 'sweep during a scan');
  const sweeping = await sellerProfile.tab();
  await loadKeystore(sweeping, keystore);
  await scan(sweeping);
  await expectScanFound(sweeping, 1);
  await openSweep(sweeping, stealth, ACCOUNTS.destination);
  await readBalance(sweeping);
  const review = await reviewSweep(sweepView(sweeping), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination });
  const before = await chain.balance(ACCOUNTS.destination);

  const gate = await holdRpc(scanning, 'eth_getLogs');
  await startScan(scanning);
  await expect.poll(gate.held).toBeGreaterThan(0);
  await review.sign.click();
  await expect(attempt(sweeping, 'Submitted')).toBeVisible({ timeout: 30_000 });
  await expect(scanning.getByText(/^Finished\./)).toHaveCount(0);
  gate.release();
  await expectScanFound(scanning, 1);

  // The scan still lists the payment, which is true; its sweep button leads to the recorded sweep, not to a new one.
  const raws = signedSweeps(net);
  expect(raws).toHaveLength(1);
  const sweep = decodeSweep(raws[0]!);
  await openSweep(scanning, stealth, ACCOUNTS.otherDestination);
  await expect(attempt(scanning, 'Submitted').locator('code')).toHaveText(sweep.hash);
  await expect(signButton(scanning)).toBeDisabled();
  await checkSweep(scanning).click();
  await expect(attempt(scanning, 'Included on chain').locator('code')).toHaveText(sweep.hash);
  await expect(attempt(sweeping, 'Included on chain').locator('code')).toHaveText(sweep.hash);
  await expectNothingLeftToSweep(scanning, net);
  await expectSweptOnce(chain, stealth, raws[0]!);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(before + sweep.value);
});

test('[T3b] one tab registers invoices while the other saves its scan: every invoice and the payment are kept', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const { seller: scanning, sellerProfile, keystore, link, stealth } = await paidSeller(matrix, 'paid invoice', { register: true, pending: true });
  const creating = await sellerProfile.tab();
  await loadKeystore(creating, keystore);

  const gate = await holdRpc(scanning, 'eth_getLogs');
  await startScan(scanning);
  await expect.poll(gate.held).toBeGreaterThan(0);
  const during = await createPagesInvoice(creating, site, { description: 'registered during the scan', register: true });
  await expect(scanning.getByText(/^Finished\./)).toHaveCount(0);
  await nav(creating).getByRole('button', { name: 'Seller keys' }).click();
  // Both tabs now rewrite the same encrypted record: the scan its pending payment, the other tab one more invoice.
  gate.release();
  const [, atTheEnd] = await Promise.all([
    expect(scanMatches(scanning)).toContainText('waiting for enough confirmations.', { timeout: 60_000 }),
    createPagesInvoice(creating, site, { description: 'registered while the scan saves', register: true }),
  ]);
  await expect(scanning.getByText(/^Finished\./)).toBeVisible({ timeout: 60_000 });
  await expect(scanning.getByRole('alert')).toHaveCount(0);
  const [paid, second, third] = await Promise.all([link, during, atTheEnd].map(digestOf));

  // A new browser process reads the same record back from disk.
  await sellerProfile.close();
  const page = await sellerProfile.tab();
  await loadKeystore(page, keystore);
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await ledger(page).getByRole('button', { name: 'Unlock encrypted reconciliation vault' }).click();
  await expect(ledger(page).getByText('1 stored record in the current seller and chain scope.', { exact: true })).toBeVisible({ timeout: 30_000 });
  const invoices = ledger(page).locator('li.card').filter({ has: page.getByRole('button', { name: 'Remove registration', exact: true }) });
  await expect(invoices).toHaveCount(3);
  for (const digest of [paid, second, third]) await expect(invoices.filter({ hasText: digest! })).toHaveCount(1);
  await expect(ledger(page).getByText('Linked total equals the expected net amount.', { exact: true })).toHaveCount(0);

  // Three open invoices ask for the same amount, so the app must not pick one once the payment is final.
  await chain.mine(FINALITY + 1);
  await scan(page);
  await expectScanFound(page, 1);
  await expect(ledger(page).getByText('Several registered invoices have this chain, asset and amount.', { exact: false }).first()).toBeVisible();
  await expect(ledger(page).getByRole('button', { name: 'Confirm proposed invoice match' })).toHaveCount(0);
  await expect(ledger(page).getByText('Linked total equals the expected net amount.', { exact: true })).toHaveCount(0);

  // The seller knows which link was paid and links it; the other two stay open.
  await ledger(page).getByLabel('Invoice digest (optional, manual link)').fill(paid!);
  await ledger(page).getByRole('button', { name: 'Add verified payment to ledger' }).click();
  await expect(invoices.filter({ hasText: paid! })).toContainText('Linked total equals the expected net amount.', { timeout: 30_000 });
  for (const digest of [second, third]) {
    await expect(invoices.filter({ hasText: digest! })).toContainText('No linked observation.');
    await expect(invoices.filter({ hasText: digest! })).not.toContainText('Linked total');
  }
  expect(signedSweeps(net)).toHaveLength(0);
  expect(await chain.payments()).toHaveLength(1);
  expect(await chain.balance(stealth)).toBe(NET);
});

test('[T3c] two tabs scan at the same time: one keeps its result, the other says so and continues from the saved work', async ({ matrix }) => {
  const { chain, net } = matrix;
  const { seller, sellerProfile, keystore, stealth } = await paidSeller(matrix, 'two scans');
  const second = await sellerProfile.tab();
  await loadKeystore(second, keystore);
  const tabs = [seller, second] as const;
  const gates = [await holdRpc(seller, 'eth_getLogs'), await holdRpc(second, 'eth_getLogs')] as const;
  for (const tab of tabs) await startScan(tab);
  for (const gate of gates) await expect.poll(gate.held).toBeGreaterThan(0);
  for (const gate of gates) gate.release();

  const conflict = (page: Page): Locator => page.getByRole('alert').filter({ hasText: 'Scan history changed in another tab. Resume again to load its completed work.' });
  const finished = (page: Page): Locator => page.getByText(/^Finished\. 1 announcements checked, 1 payments found\./);
  await expect.poll(async () => await finished(seller).count() + await finished(second).count(), { timeout: 60_000 }).toBe(1);
  await expect.poll(async () => await conflict(seller).count() + await conflict(second).count(), { timeout: 60_000 }).toBe(1);
  const [winner, loser] = await conflict(seller).count() === 0 ? tabs : [second, seller];
  await expect(finished(winner)).toBeVisible();
  // The refused scan may not offer a payment it could not save, nor claim to be complete.
  await expect(scanMatches(loser)).toHaveCount(0);
  await expect(loser.getByTestId('private-scan-state')).not.toContainText('Completed through block');

  await loser.getByRole('button', { name: 'Reload saved scan history' }).click();
  await expect(loser.getByTestId('private-scan-state')).toContainText('1 saved payment observations.');
  await scan(loser);
  await expectScanFound(loser, 1);
  await expect(conflict(loser)).toHaveCount(0);
  await expect(loser.getByTestId('private-scan-state')).toContainText(`Completed through block ${String(Number(await chain.head()) - FINALITY)}.`);

  // The payment is not lost or doubled: the tab that was refused can sweep it.
  const before = await chain.balance(ACCOUNTS.destination);
  await openSweep(loser, stealth, ACCOUNTS.destination);
  await readBalance(loser);
  await (await reviewSweep(sweepView(loser), { asset: 'ETH', balance: NET, destination: ACCOUNTS.destination })).sign.click();
  await expect(attempt(loser, 'Submitted')).toBeVisible({ timeout: 30_000 });
  const raws = signedSweeps(net);
  expect(raws).toHaveLength(1);
  await expectSweptOnce(chain, stealth, raws[0]!);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(before + decodeSweep(raws[0]!).value);
});

test('[T4a] two payer profiles without a shared backup both pay one invoice: the seller finds both, never as one equal payment, and can sweep both', async ({ matrix }) => {
  const { chain, net, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'paid from two devices', register: true });
  const feeBefore = await chain.balance(chain.state.feeRecipient);

  // By design neither the router nor the app can see the other device's attempt; only the backup carries it (T4b).
  const paid: Hex[] = [];
  for (const [name, account] of [['laptop', ACCOUNTS.payer], ['phone', ACCOUNTS.secondPayer]] as const) {
    const profile = matrix.profile(name);
    const wallet = matrix.wallet(account);
    const page = await profile.tab(wallet);
    expect(await walletJournal(page)).toEqual([]);
    const before = await chain.balance(account);
    const hash = await payOnce(page, link, chain, wallet);
    expect(await chain.balance(account)).toBe(before - PRICE - await chain.gasOf(hash));
    expect(wallet.sends).toHaveLength(1);
    paid.push(hash);
    await profile.close();
  }
  const payments = await chain.payments();
  expect(payments.map((p) => p.hash)).toEqual(paid);
  expect(new Set(payments.map((p) => p.stealth)).size).toBe(2);
  for (const p of payments) expect(await chain.balance(p.stealth)).toBe(NET);
  expect(await chain.balance(chain.state.feeRecipient)).toBe(feeBefore + 2n * FEE);

  await chain.mine(FINALITY + 1);
  await scan(seller);
  await expectScanFound(seller, 2);
  const book = ledger(seller);
  await book.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }).click();
  // Final payments are only proposed; nothing is saved or linked until the seller says so.
  await expect(book.getByText('0 stored records in the current seller and chain scope.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(book.getByText('Several unlinked payments match the same registered invoice.', { exact: false }).first()).toBeVisible();
  await expect(book.getByRole('button', { name: 'Confirm proposed invoice match' })).toHaveCount(0);
  await expect(book.getByText('Linked to a verified observation.', { exact: true })).toHaveCount(0);
  await expect(book.getByText('Linked total equals the expected net amount.', { exact: true })).toHaveCount(0);

  // The seller attributes both to the invoice: the total is reported as too much, not as one settled payment.
  const digest = await digestOf(link);
  const entries = book.locator('.ledger-save');
  await expect(entries).toHaveCount(2);
  for (const i of [0, 1]) {
    await entries.nth(i).getByLabel('Invoice digest (optional, manual link)').fill(digest);
    await entries.nth(i).getByRole('button', { name: 'Add verified payment to ledger' }).click();
    await expect(book.getByText(`Distinct linked observations: ${String(i + 1)}.`, { exact: true })).toBeVisible({ timeout: 30_000 });
  }
  const amounts = book.getByRole('region', { name: 'Linked invoice amounts' });
  await expect(amounts).toHaveCount(1);
  await expect(amounts).toContainText('Linked total is above the expected net amount.');
  await expect(amounts).toContainText(`Linked observation total: ${String(2n * NET)} of ${String(NET)} base units.`);
  await expect(amounts).toContainText('Multiple linked observations; review possible duplicate payments.');
  await expect(amounts).not.toContainText('Linked total equals');

  const destinations = [ACCOUNTS.destination, ACCOUNTS.otherDestination] as const;
  for (const [i, payment] of payments.entries()) {
    const stealth = getAddress(payment.stealth);
    const destination = destinations[i]!;
    const before = await chain.balance(destination);
    await openSweep(seller, stealth, destination);
    await readBalance(seller);
    await (await reviewSweep(sweepView(seller), { asset: 'ETH', balance: NET, destination })).sign.click();
    await expect(attempt(seller, 'Submitted')).toBeVisible({ timeout: 30_000 });
    const raws = signedSweeps(net);
    expect(raws).toHaveLength(i + 1);
    await expectSweptOnce(chain, stealth, raws[i]!);
    expect(await chain.balance(destination)).toBe(before + decodeSweep(raws[i]!).value);
  }
});

test('[T4b] a second payer profile that restored the payer backup first refuses the paid invoice, for any account and after a restart', async ({ matrix }) => {
  const { chain, site } = matrix;
  const seller = await matrix.profile('seller').seller();
  const link = await createPagesInvoice(seller, site, { description: 'backup moved to a second device' });
  const laptop = matrix.profile('laptop');
  const wallet = matrix.wallet(ACCOUNTS.payer);
  const first = await laptop.tab(wallet);
  const payerBefore = await chain.balance(ACCOUNTS.payer);
  const feeBefore = await chain.balance(chain.state.feeRecipient);
  const hash = await payOnce(first, link, chain, wallet);
  await first.getByRole('button', { name: 'Back up wallet attempts' }).click();
  await first.getByLabel('Wallet attempts passphrase', { exact: true }).fill(PASS);
  await first.getByLabel('Repeat wallet attempts passphrase').fill(PASS);
  const backup = await savedDownload(first, () => first.getByRole('button', { name: 'Download encrypted attempts' }).click());
  expect(backup.text).not.toContain(hash);
  await laptop.close();

  const phone = matrix.profile('phone');
  const sameWallet = matrix.wallet(ACCOUNTS.payer);
  const page = await phone.tab(sameWallet);
  await nav(page).getByRole('button', { name: 'Pay', exact: true }).click();
  expect(await walletJournal(page)).toEqual([]);
  await page.getByRole('button', { name: 'Restore wallet attempts' }).click();
  await page.getByLabel('Encrypted wallet attempts file').setInputFiles({ name: backup.name, mimeType: 'text/plain', buffer: Buffer.from(backup.text, 'utf8') });
  await page.getByLabel('Wallet attempts passphrase', { exact: true }).fill(PASS);
  await page.getByRole('button', { name: 'Check this file' }).click();
  await page.getByRole('button', { name: 'Restore and merge attempts' }).click({ timeout: 60_000 });
  await expect(page.getByText('Wallet attempts restored. Check your wallet and the chain for the outcome of each payment.', { exact: true })).toBeVisible({ timeout: 60_000 });
  const record = { status: 'submitted', hash, account: ACCOUNTS.payer.toLowerCase(), kind: 'payment' };
  await openToSend(page, link, chain, sameWallet);
  await send(page).click();
  await expect(refused(page)).toBeVisible();
  await expectNoPaidClaim(page);
  // The restored record answers the question the payer now has: the first device's payment went through.
  const row = journal(page).getByRole('listitem').filter({ hasText: hash });
  await row.getByRole('button', { name: 'Check status on my RPC' }).click();
  await expect(row.getByRole('status')).toHaveText(INCLUDED);

  // The guard belongs to the invoice, not to the account, and is on disk.
  await phone.close();
  const otherWallet = matrix.wallet(ACCOUNTS.secondPayer);
  const again = await phone.tab(otherWallet);
  await openToSend(again, link, chain, otherWallet);
  await send(again).click();
  await expect(refused(again)).toBeVisible();
  await expect(journal(again)).not.toContainText(hash);
  const durable = await durableAttempts(again);
  expect(durable).toHaveLength(1);
  expect(durable).toMatchObject([record]);

  expect([wallet, sameWallet, otherWallet].map((w) => w.sends.length)).toEqual([1, 0, 0]);
  const payments = await chain.payments();
  expect(payments).toHaveLength(1);
  expect(payments[0]).toMatchObject({ hash, net: NET, from: ACCOUNTS.payer });
  expect(await chain.balance(payments[0]!.stealth)).toBe(NET);
  expect(await chain.balance(chain.state.feeRecipient)).toBe(feeBefore + FEE);
  expect(await chain.balance(ACCOUNTS.payer)).toBe(payerBefore - PRICE - await chain.gasOf(hash));
});
