import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { buildPaymentTx, findChain, loadDeployment, type Address, type Hex } from '@ghostpay/chain-adapters';
import { deriveStealthPayment } from '@ghostpay/core-crypto';
import { parseFragment } from '@ghostpay/invoice-schema';
import { formatEther, getAddress, keccak256, parseTransaction, recoverTransactionAddress, toHex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { createPagesInvoice } from '../devnet/pages';
import { keysView, nav, scanMatches, sweepJournal, sweepView } from '../devnet/ui';
import { VAULT_PASS, openDetails, saveVault, useVault } from '../stealthExportFixtures';
import { readSweepSnapshot } from '../sweep-network';
import { reviewSweep } from '../sweep-review';
import { ACCOUNTS, FINALITY, NET, PRICE, expect, openDefect, savedDownload, test, type Chain, type FaultRule, type Matrix, type Profile } from './fixtures';

/*
 * S: the seller's own sweep (a transfer signed in the browser by the one-time key) interrupted at each boundary. Each
 * case proves from the chain which single transaction moved the funds and what the address, both wallets and gas are.
 */

const SEND = 'eth_sendRawTransaction';
const PENDING_NOTE = 'No receipt found for this hash yet. That does not mean it was not sent; check again later.';
const FORGOTTEN_NOTE = 'The configured RPC no longer reports any recorded transaction. This does not prove they were dropped everywhere. When available below, a replacement uses the same nonce; a new sweep stays locked.';
const LOST_REPLY = 'The RPC request failed after the signed transaction was handed to it, so it may already have been broadcast. Check the expected transaction hash shown below before doing anything else.';

/**
 * eth_estimateGas without a block tag runs on the pending block in anvil and on the latest one in geth. With a sweep in
 * the pool anvil therefore answers "insufficient funds"; this is the other answer, a plain transfer at the latest block.
 */
const LATEST_ESTIMATE: FaultRule = (method) => (method === 'eth_estimateGas' ? { kind: 'answer', result: '0x5208' } : undefined);

interface Seller { readonly profile: Profile; readonly page: Page; readonly owners: readonly Address[] }
interface SignedSweep { readonly raw: Hex; readonly hash: Hex; readonly value: bigint; readonly nonce: number }

/** An outside payer settles the invoice through the real router; the payer's browser is not part of these cases. */
async function payInvoice(chain: Chain, link: string): Promise<Address> {
  const { invoice } = await parseFragment(new URL(link).hash);
  const config = findChain(84532);
  if (config === undefined) throw new Error('Missing Base Sepolia chain config');
  const { tx } = buildPaymentTx({
    chain: config, deployment: loadDeployment(readFileSync(join(chain.state.deploymentsDir, '84532.json'), 'utf8'), 84532),
    invoice, payment: deriveStealthPayment(invoice.metaAddress), grossAmount: PRICE, deadline: BigInt(invoice.expiresAt),
  });
  const hash = await chain.call<Hex>('eth_sendTransaction', [{ from: ACCOUNTS.payer, to: tx.to, value: toHex(tx.value), data: tx.data }]);
  await expect.poll(async () => (await chain.receipt(hash))?.status).toBe('0x1');
  const paid = (await chain.payments()).find((p) => p.hash === hash);
  if (paid === undefined) throw new Error('The invoice payment is not on chain');
  expect(paid.net).toBe(NET);
  expect(await chain.balance(paid.stealth)).toBe(NET);
  return paid.stealth;
}

async function findPayments(page: Page, count: number): Promise<void> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/^Finished\./)).toBeVisible({ timeout: 60_000 });
  await expect(scanMatches(page)).toHaveCount(count);
  await expect(page.getByText(/waiting for enough confirmations/)).toHaveCount(0);
}

/** A seller whose keys are in the encrypted browser vault, with `count` final payments of NET found by the scan. */
async function sellerWithPayments({ chain, site, profile: newProfile }: Matrix, count = 1): Promise<Seller> {
  const profile = newProfile('seller');
  const page = await profile.seller();
  await saveVault(page);
  const owners: Address[] = [];
  for (let i = 0; i < count; i += 1) {
    owners.push(await payInvoice(chain, await createPagesInvoice(page, site, { description: `Sweep case ${String(i + 1)}` })));
  }
  await chain.mine(FINALITY + 1);
  await findPayments(page, count);
  return { profile, page, owners };
}

/** The same profile in a new browser process: keys come back from the vault and payments from the chain. */
async function reopen(profile: Profile, payments: number): Promise<Page> {
  const page = await profile.tab();
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  await keysView(page).getByLabel('Vault passphrase').fill(VAULT_PASS);
  await keysView(page).getByRole('button', { name: 'Unlock saved vault' }).click();
  await expect(keysView(page).getByText('Encrypted vault unlocked. Seller keys are back in memory.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await findPayments(page, payments);
  return page;
}

/** The same keys in another browser profile, restored from the encrypted keystore file. It has no sweep records. */
async function secondBrowser({ profile: newProfile }: Matrix, seller: Seller): Promise<Page> {
  const from = keysView(seller.page);
  await nav(seller.page).getByRole('button', { name: 'Seller keys' }).click();
  await from.getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(VAULT_PASS);
  await from.getByLabel('Repeat passphrase', { exact: true }).fill(VAULT_PASS);
  await from.getByLabel('Passphrase of the vault these keys are tied to').first().fill(VAULT_PASS);
  const file = await savedDownload(seller.page, () => from.getByRole('button', { name: 'Download encrypted keystore' }).click());
  const page = await newProfile('second-browser').tab();
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  await keysView(page).getByText('Import an encrypted keystore', { exact: true }).click();
  await keysView(page).getByLabel('Keystore file', { exact: true }).setInputFiles({ name: file.name, mimeType: 'application/json', buffer: Buffer.from(file.text) });
  await keysView(page).getByLabel('Passphrase', { exact: true }).fill(VAULT_PASS);
  await keysView(page).getByRole('button', { name: 'Decrypt and load' }).click();
  await expect(keysView(page).getByText('Keystore decrypted; keys are in memory.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await findPayments(page, seller.owners.length);
  return page;
}

/** The one-time address in another wallet, from the plain private key file the user downloads in "Payment details". */
async function exportToOtherWallet(page: Page, owner: Address): Promise<PrivateKeyAccount> {
  await findPayments(page, 1); // key export is offered only for payments this visit to the scan verified
  const details = await openDetails(scanMatches(page).filter({ hasText: owner }));
  await useVault(details);
  await details.getByTestId('stealth-export-raw').click();
  const confirm = details.getByRole('group', { name: 'Download a plain-text private key?' });
  const file = await savedDownload(page, () => confirm.getByTestId('stealth-export-raw-confirm').click());
  const key = /^Private key: (0x[0-9a-f]{64})$/m.exec(file.text)?.[1];
  if (key === undefined) throw new Error('No private key in the downloaded file');
  const account = privateKeyToAccount(key as Hex);
  expect(account.address).toBe(owner);
  return account;
}

/** The other wallet uses the pending sweep's nonce 0 with a higher fee, so the node drops the sweep for this one. */
async function outbid(chain: Chain, account: PrivateKeyAccount, sweep: SignedSweep, to: Address, amount: (fee: bigint) => bigint): Promise<{ readonly hash: Hex; readonly value: bigint }> {
  const gasPrice = (parseTransaction(sweep.raw as `0x02${string}`).maxFeePerGas ?? 0n) * 3n;
  const value = amount(21_000n * gasPrice);
  const raw = await account.signTransaction({ type: 'legacy', chainId: 84532, nonce: sweep.nonce, to, value, gas: 21_000n, gasPrice });
  const hash = await chain.call<Hex>(SEND, [raw]);
  expect(await chain.tx(sweep.hash)).toBeNull();
  await chain.mine(1);
  await waitMined(chain, hash);
  return { hash, value };
}

async function selectSweep(page: Page, owner: Address): Promise<Locator> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await scanMatches(page).filter({ hasText: owner }).getByRole('button', { name: 'Sweep this payment' }).click();
  await expect(sweepView(page).locator('code', { hasText: owner }).first()).toBeVisible();
  return sweepView(page);
}

async function readBalance(sweep: Locator, balance: bigint): Promise<void> {
  await sweep.getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(sweep.getByText(`${formatEther(balance)} ETH`, { exact: true }).first()).toBeVisible();
}

async function review(sweep: Locator, balance: bigint, destination: Address, replacement = false): ReturnType<typeof reviewSweep> {
  await readBalance(sweep, balance);
  await sweep.getByLabel('Destination address (your own wallet)').fill(destination);
  return reviewSweep(sweep, { asset: 'ETH', balance, destination, replacement });
}

/** Signs the review on screen and returns the exact transaction the page handed to the RPC (delivered or not). */
async function signAndCapture({ net }: Matrix, sweep: Locator, reviewed: Awaited<ReturnType<typeof reviewSweep>>, owner: Address, to: Address): Promise<SignedSweep> {
  const delivered = net.sentRaw.length;
  const withheld = net.withheldRaw.length;
  const vaultPass = sweep.getByLabel('Vault passphrase (required for each sweep action)');
  if (await vaultPass.count() > 0) await vaultPass.fill(VAULT_PASS);
  await reviewed.sign.click();
  await expect.poll(() => net.sentRaw.length + net.withheldRaw.length, { timeout: 60_000 }).toBe(delivered + withheld + 1);
  const raw = net.sentRaw[delivered] ?? net.withheldRaw[withheld];
  if (raw === undefined || !raw.startsWith('0x02')) throw new Error('Expected one new EIP-1559 sweep');
  const tx = parseTransaction(raw as `0x02${string}`);
  expect(getAddress(await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` }))).toBe(owner);
  expect(getAddress(tx.to ?? '0x')).toBe(to);
  expect(tx.chainId).toBe(84532);
  expect(tx.value).toBe(reviewed.net);
  return { raw, hash: keccak256(raw), value: reviewed.net, nonce: tx.nonce ?? -1 };
}

const title = (sweep: Locator, text: string): Locator => sweep.locator('.notice-title').filter({ hasText: text });
const attemptCard = (sweep: Locator): Locator => sweep.getByRole('note').filter({ has: sweep.page().getByRole('button', { name: 'Copy hash' }) });
const signNew = (sweep: Locator): Locator => sweep.getByRole('button', { name: 'Sign and broadcast directly', exact: true });
const reviewNew = (sweep: Locator): Locator => sweep.getByRole('button', { name: 'Review direct sweep', exact: true });
const checkStatus = (sweep: Locator): Locator => sweep.getByRole('button', { name: 'Check status', exact: true });

const TITLES = ['Outcome unknown', 'Submitted', 'Included on chain', 'Reverted on chain', 'Replaced on chain'] as const;

/** One attempt card with exactly this outcome and hash; every other outcome is absent from the whole view. */
async function expectOutcome(sweep: Locator, outcome: (typeof TITLES)[number], hash: Hex): Promise<void> {
  await expect(title(sweep, outcome)).toHaveCount(1);
  for (const other of TITLES) if (other !== outcome) await expect(title(sweep, other)).toHaveCount(0);
  await expect(attemptCard(sweep)).toHaveCount(1);
  await expect(attemptCard(sweep).locator('code').first()).toHaveText(hash);
}

/** The durable lock is the same in the IndexedDB authority and in its localStorage mirror. */
async function expectLocks(page: Page, locks: readonly Record<string, unknown>[]): Promise<void> {
  await expect.poll(() => readSweepSnapshot(page)).toEqual(locks);
  await expect.poll(() => sweepJournal(page)).toEqual(locks);
}

const waitMined = (chain: Chain, hash: Hex): Promise<void> => expect.poll(async () => (await chain.receipt(hash))?.status).toBe('0x1');

/** Chain truth after one sweep: it is the address's last transaction, none is waiting, and every wei is accounted for. */
async function expectSwept(chain: Chain, owner: Address, sweep: SignedSweep, balanceBefore = NET): Promise<void> {
  expect((await chain.mined(sweep.hash)).status).toBe('0x1');
  expect(await chain.nonce(owner)).toBe(sweep.nonce + 1);
  expect(await chain.pendingNonce(owner)).toBe(sweep.nonce + 1);
  expect(await chain.balance(owner)).toBe(balanceBefore - sweep.value - await chain.gasOf(sweep.hash));
}

/** The remaining dust cannot be swept: a second sweep of the same funds stops at review, before any signature. */
async function expectNothingLeft({ chain, net }: Matrix, sweep: Locator, owner: Address, destination: Address): Promise<void> {
  const handed = net.sentRaw.length + net.withheldRaw.length;
  await readBalance(sweep, await chain.balance(owner));
  await sweep.getByLabel('Destination address (your own wallet)').fill(destination);
  await reviewNew(sweep).click();
  await expect(sweep.getByRole('alert').filter({ hasText: 'The balance does not cover the network fee.' })).toBeVisible();
  await expect(signNew(sweep)).toBeDisabled();
  expect(net.sentRaw.length + net.withheldRaw.length).toBe(handed);
}

test('[S1] a sweep reviewed but not signed leaves nothing behind after a crash, and one new sweep moves the funds', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithPayments(matrix);
  const owner = seller.owners[0]!;
  const first = await chain.balance(ACCOUNTS.destination);
  const second = await chain.balance(ACCOUNTS.otherDestination);
  let sweep = await selectSweep(seller.page, owner);
  await review(sweep, NET, ACCOUNTS.destination);
  await expectLocks(seller.page, []);
  await seller.profile.kill();

  expect(net.sentRaw).toHaveLength(0);
  expect(net.withheldRaw).toHaveLength(0);
  expect(await chain.pendingNonce(owner)).toBe(0);
  expect(await chain.balance(owner)).toBe(NET);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);

  const page = await reopen(seller.profile, 1);
  sweep = await selectSweep(page, owner);
  // Neither an attempt nor the old review came back: signing needs a new balance read and a new review.
  await expect(attemptCard(sweep)).toHaveCount(0);
  for (const outcome of TITLES) await expect(title(sweep, outcome)).toHaveCount(0);
  await expect(sweep.getByRole('region', { name: 'Review direct sweep' })).toHaveCount(0);
  await expect(reviewNew(sweep)).toBeDisabled();
  await expect(signNew(sweep)).toBeDisabled();
  await expectLocks(page, []);

  const sent = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.otherDestination), owner, ACCOUNTS.otherDestination);
  expect(sent.nonce).toBe(0);
  await expectOutcome(sweep, 'Submitted', sent.hash);
  await waitMined(chain, sent.hash);
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Included on chain', sent.hash);
  await expectLocks(page, [{ chainId: 84532, owner, nonce: 0, expectedHash: sent.hash, status: 'included' }]);
  await expectSwept(chain, owner, sent);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(second + sent.value);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);
  await expectNothingLeft(matrix, sweep, owner, ACCOUNTS.destination);
  expect(net.sentRaw).toEqual([sent.raw]);
  expect(await chain.payments()).toHaveLength(1);
});

test('[S2] a signed sweep that never reached the network survives a crash as unknown, and one replacement at the same nonce moves the funds', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithPayments(matrix);
  const owner = seller.owners[0]!;
  const first = await chain.balance(ACCOUNTS.destination);
  const second = await chain.balance(ACCOUNTS.otherDestination);
  let sweep = await selectSweep(seller.page, owner);
  const reviewed = await review(sweep, NET, ACCOUNTS.destination);
  net.fault = (method) => (method === SEND ? { kind: 'drop' } : undefined);
  const lost = await signAndCapture(matrix, sweep, reviewed, owner, ACCOUNTS.destination);
  expect(lost.nonce).toBe(0);
  await expect(sweep.getByRole('alert')).toContainText(LOST_REPLY);
  await expectOutcome(sweep, 'Outcome unknown', lost.hash);
  const lock = { chainId: 84532, owner, nonce: 0, expectedHash: lost.hash };
  await expectLocks(seller.page, [{ ...lock, status: 'unknown-after-handoff' }]);
  await seller.profile.kill();
  net.fault = undefined;
  expect(net.withheldRaw).toEqual([lost.raw]);
  expect(net.sentRaw).toHaveLength(0);
  expect(await chain.tx(lost.hash)).toBeNull();
  expect(await chain.pendingNonce(owner)).toBe(0);

  const page = await reopen(seller.profile, 1);
  sweep = await selectSweep(page, owner);
  await expectOutcome(sweep, 'Outcome unknown', lost.hash);
  await expectLocks(page, [{ ...lock, status: 'unknown-after-handoff' }]);
  await checkStatus(sweep).click();
  await expect(attemptCard(sweep)).toContainText(PENDING_NOTE);
  await expectOutcome(sweep, 'Outcome unknown', lost.hash);
  expect(await chain.balance(owner)).toBe(NET);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);

  // The funds are still there, but the only way to sign is a replacement that cannot be mined beside the first one.
  const replacement = await review(sweep, NET, ACCOUNTS.otherDestination, true);
  await expect(reviewNew(sweep)).toBeDisabled();
  await expect(signNew(sweep)).toBeDisabled();
  const sent = await signAndCapture(matrix, sweep, replacement, owner, ACCOUNTS.otherDestination);
  expect(sent.nonce).toBe(0);
  await expectOutcome(sweep, 'Submitted', sent.hash);
  await waitMined(chain, sent.hash);
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Included on chain', sent.hash);
  await expectLocks(page, [{ ...lock, expectedHash: sent.hash, otherHashes: [lost.hash], status: 'included' }]);

  // Even if the first signed bytes surface now, the chain refuses them.
  await expect(chain.call(SEND, [lost.raw])).rejects.toThrow(/nonce too low/i);
  await expectSwept(chain, owner, sent);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(second + sent.value);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);
  await expectNothingLeft(matrix, sweep, owner, ACCOUNTS.destination);
  expect(net.sentRaw).toEqual([sent.raw]);
  expect(await chain.payments()).toHaveLength(1);
});

test('[S3] sweeps pending when the browser crashes stay locked, and each is mined once and settled by a status check', async ({ matrix }) => {
  const { chain, net } = matrix;
  // One sweep whose reply the page processed, and one whose reply had not arrived when the browser died.
  const seller = await sellerWithPayments(matrix, 2);
  const [answered, waiting] = [seller.owners[0]!, seller.owners[1]!];
  const first = await chain.balance(ACCOUNTS.destination);
  const second = await chain.balance(ACCOUNTS.otherDestination);
  await chain.automine(false);
  let sweep = await selectSweep(seller.page, answered);
  const submitted = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.destination), answered, ACCOUNTS.destination);
  await expectOutcome(sweep, 'Submitted', submitted.hash);
  const submittedLock = { chainId: 84532, owner: answered, nonce: 0, expectedHash: submitted.hash, status: 'submitted' };
  await expectLocks(seller.page, [submittedLock]);

  sweep = await selectSweep(seller.page, waiting);
  const reviewed = await review(sweep, NET, ACCOUNTS.otherDestination);
  net.fault = (method) => (method === SEND ? { kind: 'hang' } : undefined);
  const unanswered = await signAndCapture(matrix, sweep, reviewed, waiting, ACCOUNTS.otherDestination);
  const waitingLock = { chainId: 84532, owner: waiting, nonce: 0, expectedHash: unanswered.hash, status: 'unknown-after-handoff' };
  await expectLocks(seller.page, [submittedLock, waitingLock]);
  await expect.poll(async () => (await chain.tx(unanswered.hash))?.blockNumber).toBeNull();
  await seller.profile.kill();
  net.fault = undefined;

  const page = await reopen(seller.profile, 2);
  await selectSweep(page, answered);
  await expectLocks(page, [submittedLock, waitingLock]);
  for (const [owner, sent, outcome] of [[answered, submitted, 'Submitted'], [waiting, unanswered, 'Outcome unknown']] as const) {
    sweep = await selectSweep(page, owner);
    await expectOutcome(sweep, outcome, sent.hash);
    await checkStatus(sweep).click();
    await expect(attemptCard(sweep)).toContainText(PENDING_NOTE);
    await expectOutcome(sweep, outcome, sent.hash);
    // The balance is still whole, yet no new sweep can be reviewed or signed.
    await readBalance(sweep, NET);
    await expect(reviewNew(sweep)).toBeDisabled();
    await expect(signNew(sweep)).toBeDisabled();
    expect((await chain.tx(sent.hash))?.blockNumber).toBeNull();
  }
  // The node holds the "submitted" one, so it offers no replacement.
  await expect((await selectSweep(page, answered)).getByRole('button', { name: 'Review replacement' })).toHaveCount(0);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(second);

  await chain.mine(1);
  await chain.automine(true);
  for (const [owner, sent] of [[answered, submitted], [waiting, unanswered]] as const) {
    sweep = await selectSweep(page, owner);
    await checkStatus(sweep).click();
    await expectOutcome(sweep, 'Included on chain', sent.hash);
    await expectSwept(chain, owner, sent);
    await expectNothingLeft(matrix, sweep, owner, ACCOUNTS.destination);
  }
  await expectLocks(page, [{ ...submittedLock, status: 'included' }, { ...waitingLock, status: 'included' }]);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first + submitted.value);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(second + unanswered.value);
  expect(net.sentRaw).toEqual([submitted.raw, unanswered.raw]);
  expect(await chain.payments()).toHaveLength(2);
});

test('[S3b] while a sweep is pending, another browser with the same keys refuses to sign a second one', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithPayments(matrix);
  const owner = seller.owners[0]!;
  const first = await chain.balance(ACCOUNTS.destination);
  const second = await chain.balance(ACCOUNTS.otherDestination);
  const page = await secondBrowser(matrix, seller);
  await chain.automine(false);
  let sweep = await selectSweep(seller.page, owner);
  const sent = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.destination), owner, ACCOUNTS.destination);
  await expectOutcome(sweep, 'Submitted', sent.hash);
  expect((await chain.tx(sent.hash))?.blockNumber).toBeNull();
  expect(await chain.pendingNonce(owner)).toBe(1);

  // This browser has no record of the first sweep and the balance still reads whole; only the chain can tell it.
  net.fault = LATEST_ESTIMATE;
  const other = await selectSweep(page, owner);
  await readBalance(other, NET);
  await other.getByLabel('Destination address (your own wallet)').fill(ACCOUNTS.otherDestination);
  await reviewNew(other).click();
  await expect(other.getByRole('status').filter({ hasText: 'Working…' })).toHaveCount(0);
  await expect(other.getByRole('alert')).toBeVisible();
  await expect(other.getByRole('region', { name: 'Review direct sweep' })).toHaveCount(0);
  await expect(signNew(other)).toBeDisabled();
  expect(net.sentRaw).toEqual([sent.raw]);

  net.fault = undefined;
  await chain.mine(1);
  await chain.automine(true);
  await expectSwept(chain, owner, sent);
  await expectNothingLeft(matrix, other, owner, ACCOUNTS.otherDestination);
  sweep = await selectSweep(seller.page, owner);
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Included on chain', sent.hash);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first + sent.value);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(second);
  expect(net.sentRaw).toEqual([sent.raw]);
  expect(await chain.payments()).toHaveLength(1);
});

test('[S4] when the RPC runs the sweep but its reply is lost, an error or never comes, the outcome stays unknown until a status check finds it', async ({ matrix }) => {
  const { chain, net } = matrix;
  const faults = [{ kind: 'lose' }, { kind: 'error', code: -32603, message: 'upstream timed out' }, { kind: 'hang' }] as const;
  const { page, owners } = await sellerWithPayments(matrix, faults.length);
  let expected = await chain.balance(ACCOUNTS.destination);
  const swept: SignedSweep[] = [];
  for (const [i, fault] of faults.entries()) {
    const owner = owners[i]!;
    const sweep = await selectSweep(page, owner);
    const reviewed = await review(sweep, NET, ACCOUNTS.destination);
    net.fault = (method) => (method === SEND ? fault : undefined);
    const sent = await signAndCapture(matrix, sweep, reviewed, owner, ACCOUNTS.destination);
    swept.push(sent);
    await expect(sweep.getByRole('alert')).toContainText(LOST_REPLY);
    net.fault = undefined;
    // The node has already moved the funds; the page must say neither that it did nor that it failed.
    await waitMined(chain, sent.hash);
    await expectOutcome(sweep, 'Outcome unknown', sent.hash);
    const lock = { chainId: 84532, owner, nonce: 0, expectedHash: sent.hash };
    await expect.poll(async () => (await readSweepSnapshot(page)).at(-1)).toEqual({ ...lock, status: 'unknown-after-handoff' });
    await expect(reviewNew(sweep)).toBeDisabled();
    await expect(signNew(sweep)).toBeDisabled();

    await checkStatus(sweep).click();
    await expectOutcome(sweep, 'Included on chain', sent.hash);
    openDefect('HD-7', 'the alert about an unknown outcome stays next to "Included on chain"', await sweep.getByRole('alert').filter({ hasText: LOST_REPLY }).count() > 0);
    await expect.poll(async () => (await sweepJournal(page)).at(-1)).toEqual({ ...lock, status: 'included' });
    await expectSwept(chain, owner, sent);
    expected += sent.value;
    expect(await chain.balance(ACCOUNTS.destination)).toBe(expected);
    await expectNothingLeft(matrix, sweep, owner, ACCOUNTS.otherDestination);
  }
  expect(net.sentRaw).toEqual(swept.map(({ raw }) => raw));
  expect(net.withheldRaw).toHaveLength(0);
  expect(await chain.payments()).toHaveLength(faults.length);
});

test('[S4b] a replacement to another wallet is refused while the node holds the first sweep, and the first one settles', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithPayments(matrix);
  const { page } = seller;
  const owner = seller.owners[0]!;
  const first = await chain.balance(ACCOUNTS.destination);
  const second = await chain.balance(ACCOUNTS.otherDestination);
  await chain.automine(false);
  const sweep = await selectSweep(page, owner);
  const reviewed = await review(sweep, NET, ACCOUNTS.destination);
  net.fault = (method) => (method === SEND ? { kind: 'lose' } : undefined);
  const original = await signAndCapture(matrix, sweep, reviewed, owner, ACCOUNTS.destination);
  await expect(sweep.getByRole('alert')).toContainText(LOST_REPLY);
  net.fault = undefined;
  await checkStatus(sweep).click();
  await expect(attemptCard(sweep)).toContainText(PENDING_NOTE);
  await expectOutcome(sweep, 'Outcome unknown', original.hash);

  net.fault = LATEST_ESTIMATE;
  const refused = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.otherDestination, true), owner, ACCOUNTS.otherDestination);
  expect(refused.nonce).toBe(original.nonce);
  await expect(sweep.getByRole('alert')).toContainText(LOST_REPLY);
  await expectOutcome(sweep, 'Outcome unknown', refused.hash);
  expect(await chain.tx(refused.hash)).toBeNull();
  expect((await chain.tx(original.hash))?.blockNumber).toBeNull();
  const lock = { chainId: 84532, owner, nonce: 0 };
  await expectLocks(page, [{ ...lock, expectedHash: refused.hash, otherHashes: [original.hash], status: 'unknown-after-handoff' }]);
  net.fault = undefined;

  await chain.mine(1);
  await chain.automine(true);
  await checkStatus(sweep).click();
  // The card names the transaction that was mined, not the last one signed.
  await expectOutcome(sweep, 'Included on chain', original.hash);
  await expectLocks(page, [{ ...lock, expectedHash: original.hash, otherHashes: [refused.hash], status: 'included' }]);
  await expect(chain.call(SEND, [refused.raw])).rejects.toThrow(/nonce too low/i);
  await expectSwept(chain, owner, original);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first + original.value);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(second);
  await expectNothingLeft(matrix, sweep, owner, ACCOUNTS.otherDestination);
  expect(net.sentRaw).toEqual([original.raw, refused.raw]);
  expect(await chain.payments()).toHaveLength(1);
});

test('[S5a] a pending sweep that drops out of the network is replaced at the same nonce, and only the replacement moves the funds', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithPayments(matrix);
  const { page } = seller;
  const owner = seller.owners[0]!;
  const first = await chain.balance(ACCOUNTS.destination);
  const second = await chain.balance(ACCOUNTS.otherDestination);
  await chain.automine(false);
  const sweep = await selectSweep(page, owner);
  const dropped = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.destination), owner, ACCOUNTS.destination);
  await expectOutcome(sweep, 'Submitted', dropped.hash);
  await chain.call('anvil_dropTransaction', [dropped.hash]);
  expect(await chain.tx(dropped.hash)).toBeNull();
  expect(await chain.pendingNonce(owner)).toBe(0);

  await checkStatus(sweep).click();
  await expect(attemptCard(sweep)).toContainText(FORGOTTEN_NOTE);
  await expectOutcome(sweep, 'Outcome unknown', dropped.hash);
  const lock = { chainId: 84532, owner, nonce: 0 };
  await expectLocks(page, [{ ...lock, expectedHash: dropped.hash, status: 'unknown-after-handoff' }]);
  const sent = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.otherDestination, true), owner, ACCOUNTS.otherDestination);
  expect(sent.nonce).toBe(0);
  await expectOutcome(sweep, 'Submitted', sent.hash);
  expect((await chain.tx(sent.hash))?.blockNumber).toBeNull();
  openDefect('HD-8', 'after a replacement is accepted the card still says that the RPC reports no recorded transaction',
    (await attemptCard(sweep).innerText()).includes(FORGOTTEN_NOTE));
  await chain.mine(1);
  await chain.automine(true);
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Included on chain', sent.hash);
  await expect(attemptCard(sweep)).not.toContainText(FORGOTTEN_NOTE);
  await expectLocks(page, [{ ...lock, expectedHash: sent.hash, otherHashes: [dropped.hash], status: 'included' }]);

  // Another node may have kept the dropped sweep; it can no longer be mined.
  await expect(chain.call(SEND, [dropped.raw])).rejects.toThrow(/nonce too low/i);
  await expectSwept(chain, owner, sent);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(second + sent.value);
  await expectNothingLeft(matrix, sweep, owner, ACCOUNTS.destination);
  expect(net.sentRaw).toEqual([dropped.raw, sent.raw]);
  expect(await chain.payments()).toHaveLength(1);
});

test('[S5b] a pending sweep cancelled from another wallet is never shown as included, and after finality one new sweep moves the funds', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithPayments(matrix);
  const owner = seller.owners[0]!;
  const first = await chain.balance(ACCOUNTS.destination);
  const second = await chain.balance(ACCOUNTS.otherDestination);
  await chain.automine(false);
  let sweep = await selectSweep(seller.page, owner);
  const cancelled = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.destination), owner, ACCOUNTS.destination);
  await expectOutcome(sweep, 'Submitted', cancelled.hash);
  const lock = { chainId: 84532, owner, nonce: 0, expectedHash: cancelled.hash };
  await expectLocks(seller.page, [{ ...lock, status: 'submitted' }]);
  const otherWallet = await exportToOtherWallet(seller.page, owner);
  await seller.profile.kill();
  const cancellation = await outbid(chain, otherWallet, cancelled, owner, () => 0n);
  await chain.automine(true);
  const left = NET - await chain.gasOf(cancellation.hash);
  expect(await chain.balance(owner)).toBe(left);

  const page = await reopen(seller.profile, 1);
  sweep = await selectSweep(page, owner);
  await expectOutcome(sweep, 'Submitted', cancelled.hash);
  await checkStatus(sweep).click();
  // Included but not final: the page knows only that its own transaction is gone, so it keeps the lock.
  await expect(attemptCard(sweep)).toContainText(FORGOTTEN_NOTE);
  await expectOutcome(sweep, 'Outcome unknown', cancelled.hash);
  await expectLocks(page, [{ ...lock, status: 'unknown-after-handoff' }]);
  await readBalance(sweep, left);
  await expect(reviewNew(sweep)).toBeDisabled();
  await sweep.getByLabel('Destination address (your own wallet)').fill(ACCOUNTS.otherDestination);
  await sweep.getByRole('button', { name: 'Review replacement', exact: true }).click();
  await expect(sweep.getByRole('alert')).toContainText('A transaction with this nonce is already on chain, so a replacement could never be included. Check the status of the pending sweep.');
  await expect(sweep.getByRole('button', { name: 'Sign a replacement with the same nonce' })).toBeDisabled();
  expect(net.sentRaw).toEqual([cancelled.raw]);

  await chain.mine(70); // anvil reports the block 64 below its head as finalized
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Replaced on chain', cancelled.hash);
  await expect(attemptCard(sweep)).toContainText('so this transaction can never be included');
  await expectLocks(page, [{ ...lock, status: 'replaced' }]);
  const sent = await signAndCapture(matrix, sweep, await review(sweep, left, ACCOUNTS.otherDestination), owner, ACCOUNTS.otherDestination);
  expect(sent.nonce).toBe(1);
  await expectOutcome(sweep, 'Submitted', sent.hash);
  await waitMined(chain, sent.hash);
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Included on chain', sent.hash);
  await expectLocks(page, [{ chainId: 84532, owner, nonce: 1, expectedHash: sent.hash, status: 'included' }]);
  await expectSwept(chain, owner, sent, left);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(second + sent.value);
  await expectNothingLeft(matrix, sweep, owner, ACCOUNTS.destination);
  expect(net.sentRaw).toEqual([cancelled.raw, sent.raw]);
  expect(await chain.payments()).toHaveLength(1);
});

test('[S5c] when the exported key moves the funds elsewhere, the pending sweep ends as replaced and nothing more is signed', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithPayments(matrix);
  const { page } = seller;
  const owner = seller.owners[0]!;
  const first = await chain.balance(ACCOUNTS.destination);
  const elsewhere = await chain.balance(ACCOUNTS.stranger);
  await chain.automine(false);
  const pending = await selectSweep(page, owner);
  const outrun = await signAndCapture(matrix, pending, await review(pending, NET, ACCOUNTS.destination), owner, ACCOUNTS.destination);
  await expectOutcome(pending, 'Submitted', outrun.hash);
  const moved = await outbid(chain, await exportToOtherWallet(page, owner), outrun, ACCOUNTS.stranger, (fee) => NET - fee);
  await chain.automine(true);
  expect(moved.value + await chain.gasOf(moved.hash)).toBe(NET);

  const sweep = await selectSweep(page, owner);
  await expectOutcome(sweep, 'Submitted', outrun.hash);
  await checkStatus(sweep).click();
  await expect(attemptCard(sweep)).toContainText(FORGOTTEN_NOTE);
  await expectOutcome(sweep, 'Outcome unknown', outrun.hash);
  await chain.mine(70); // anvil reports the block 64 below its head as finalized
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Replaced on chain', outrun.hash);
  await expect(attemptCard(sweep)).toContainText('Another transaction with that nonce (for example one signed in another tab) was included instead. Check the address on a block explorer.');
  await expectLocks(page, [{ chainId: 84532, owner, nonce: 0, expectedHash: outrun.hash, status: 'replaced' }]);

  // The balance read shows why there is nothing to sweep, and neither review nor signature is offered.
  await readBalance(sweep, 0n);
  await sweep.getByLabel('Destination address (your own wallet)').fill(ACCOUNTS.destination);
  await expect(reviewNew(sweep)).toBeDisabled();
  await expect(signNew(sweep)).toBeDisabled();
  await expect(chain.call(SEND, [outrun.raw])).rejects.toThrow(/nonce too low/i);
  expect(await chain.balance(owner)).toBe(0n);
  expect(await chain.nonce(owner)).toBe(1);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);
  expect(await chain.balance(ACCOUNTS.stranger)).toBe(elsewhere + moved.value);
  expect(net.sentRaw).toEqual([outrun.raw]);
  expect(await chain.payments()).toHaveLength(1);
});

test('[S6a] a sweep reorged out before its status was checked stays locked as unknown, and settles once when it is mined again', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithPayments(matrix);
  const owner = seller.owners[0]!;
  const first = await chain.balance(ACCOUNTS.destination);
  let sweep = await selectSweep(seller.page, owner);
  const sent = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.destination), owner, ACCOUNTS.destination);
  await expectOutcome(sweep, 'Submitted', sent.hash);
  await waitMined(chain, sent.hash);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first + sent.value);
  const lock = { chainId: 84532, owner, nonce: 0, expectedHash: sent.hash };
  await expectLocks(seller.page, [{ ...lock, status: 'submitted' }]);

  await chain.reorg(1);
  await seller.profile.kill();
  expect(await chain.tx(sent.hash)).toBeNull();
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);
  expect(await chain.balance(owner)).toBe(NET);
  expect(await chain.pendingNonce(owner)).toBe(0);
  const page = await reopen(seller.profile, 1);
  sweep = await selectSweep(page, owner);
  await expectOutcome(sweep, 'Submitted', sent.hash);
  await checkStatus(sweep).click();
  await expect(attemptCard(sweep)).toContainText(FORGOTTEN_NOTE);
  await expectOutcome(sweep, 'Outcome unknown', sent.hash);
  await expectLocks(page, [{ ...lock, status: 'unknown-after-handoff' }]);
  await readBalance(sweep, NET);
  await expect(reviewNew(sweep)).toBeDisabled();
  await expect(signNew(sweep)).toBeDisabled();
  await expect(sweep.getByRole('button', { name: 'Review replacement', exact: true })).toBeEnabled();

  // Another node still had the transaction and it is mined on the new branch.
  await chain.call(SEND, [sent.raw]);
  await waitMined(chain, sent.hash);
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Included on chain', sent.hash);
  await expectLocks(page, [{ ...lock, status: 'included' }]);
  await expectSwept(chain, owner, sent);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first + sent.value);
  await expectNothingLeft(matrix, sweep, owner, ACCOUNTS.otherDestination);
  expect(net.sentRaw).toEqual([sent.raw]);
  expect(await chain.payments()).toHaveLength(1);
});

test('[S6b] a sweep reorged out after it was seen on chain is still on record after a crash, and the returned funds are swept again exactly once', async ({ matrix }) => {
  const { chain, net } = matrix;
  const seller = await sellerWithPayments(matrix);
  const owner = seller.owners[0]!;
  const first = await chain.balance(ACCOUNTS.destination);
  const second = await chain.balance(ACCOUNTS.otherDestination);
  let sweep = await selectSweep(seller.page, owner);
  const orphan = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.destination), owner, ACCOUNTS.destination);
  await waitMined(chain, orphan.hash);
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Included on chain', orphan.hash);
  await expectLocks(seller.page, [{ chainId: 84532, owner, nonce: 0, expectedHash: orphan.hash, status: 'included' }]);

  await chain.reorg(1);
  await seller.profile.kill();
  expect(await chain.tx(orphan.hash)).toBeNull();
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);
  expect(await chain.balance(owner)).toBe(NET);
  const page = await reopen(seller.profile, 1);
  sweep = await selectSweep(page, owner);
  await expect(attemptCard(sweep)).toContainText(orphan.hash);
  openDefect('HD-3', 'a sweep that was reorged out is still shown as "Included on chain", without a status check',
    (await attemptCard(sweep).innerText()).includes('Included on chain') && await checkStatus(sweep).count() === 0);
  await expect(attemptCard(sweep)).toContainText('Check it on your RPC or a block explorer you trust before relying on it.');
  await expect.poll(() => readSweepSnapshot(page)).toMatchObject([{ owner, nonce: 0, expectedHash: orphan.hash }]);

  // A balance read shows the funds are back; the next signature takes the same nonce, so only one of the two can count.
  await readBalance(sweep, NET);
  const sent = await signAndCapture(matrix, sweep, await review(sweep, NET, ACCOUNTS.otherDestination), owner, ACCOUNTS.otherDestination);
  expect(sent.nonce).toBe(orphan.nonce);
  await waitMined(chain, sent.hash);
  await checkStatus(sweep).click();
  await expectOutcome(sweep, 'Included on chain', sent.hash);
  openDefect('HD-4', 'the new sweep replaces the saved record of the reorged one at the same nonce and drops its hash',
    !JSON.stringify(await readSweepSnapshot(page)).includes(orphan.hash));
  await expect(chain.call(SEND, [orphan.raw])).rejects.toThrow(/nonce too low/i);
  await expectSwept(chain, owner, sent);
  expect(await chain.balance(ACCOUNTS.destination)).toBe(first);
  expect(await chain.balance(ACCOUNTS.otherDestination)).toBe(second + sent.value);
  await expectNothingLeft(matrix, sweep, owner, ACCOUNTS.destination);
  expect(net.sentRaw).toEqual([orphan.raw, sent.raw]);
  expect(await chain.payments()).toHaveLength(1);
});
