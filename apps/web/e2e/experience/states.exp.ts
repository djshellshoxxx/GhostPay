import { writeFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { APP_RPC } from '../devnet/chain';
import { configureRpc, createPagesInvoice } from '../devnet/pages';
import { keysView, nav, reviewToFinalCheck, scanMatches, sweepView } from '../devnet/ui';
import { acknowledgeBackupWaiver } from '../helpers';
import { PASSPHRASE, connectWallet, expect, fundedAccount, layoutProblems, newVisitor, openSite, test, watch, type Site } from './fixtures';
import { heldDefect } from './known-defects';

/*
 * Everything around the good path of journey.exp.ts: what a first-time seller or payer sees when a step is refused,
 * interrupted or not possible. Each test states the correct behaviour: a message that says what happened, on screen
 * where the person is, with the next action reachable.
 */
/** For a state that is already reached: the page needs no further work, only the assertion's own polling. */
const SETTLED = 2_000;
const button = (page: Page, name: string | RegExp): Locator => page.getByRole('button', { name });
const problem = (scope: Page | Locator): Locator => scope.locator('.notice-error');
/** At 320 px the header fills the first screen (known-defects.ts). */
const small = (page: Page): boolean => page.viewportSize()?.width === 320;
const goTo = (page: Page, view: string): Promise<void> => nav(page).getByRole('button', { name: view, exact: true }).click();

async function loadKeys(page: Page): Promise<void> {
  await openSite(page);
  await goTo(page, 'Seller keys');
  await button(page, 'Generate new keys').click();
  await acknowledgeBackupWaiver(page);
}

/** An invoice link by a seller with new keys; the seller page stays open. */
async function invoiceLink(page: Page, baseURL: string | undefined, description = 'Consulting work December'): Promise<string> {
  await loadKeys(page);
  return createPagesInvoice(page, baseURL ?? '', { description });
}

/** Lines the element's own text is painted on. */
const textLines = (cell: Locator): Promise<number> => cell.evaluate((e) => {
  const range = document.createRange();
  range.selectNodeContents(e);
  return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
});

async function payAs(page: Page, site: Site, link: string): Promise<{ hash: string; account: string }> {
  const buyer = await newVisitor(page, site);
  const wallet = await connectWallet(buyer.page, site.anvil);
  await buyer.page.goto(link);
  await reviewToFinalCheck(buyer.page, site.devnet.router, wallet.name);
  await button(buyer.page, 'Send payment in my wallet').click();
  await expect(buyer.page.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 30_000 });
  await buyer.context.close();
  return { hash: wallet.hashes[0] ?? '', account: wallet.account };
}

test.describe('seller', () => {
  test('views that need keys or a payment say so', async ({ page, browserName }) => {
    await openSite(page);
    await goTo(page, 'Create invoice');
    await expect(page.getByText('You need seller keys first.')).toBeInViewport();
    await goTo(page, 'Scan and receive');
    await heldDefect('first-screen-320', () => expect(page.getByText('Load or generate seller keys first.')).toBeInViewport({ timeout: SETTLED }), small(page) && browserName === 'firefox');
    await goTo(page, 'Sweep');
    await heldDefect('first-screen-320', () => expect(page.getByText('Choose a payment to sweep from Scan and receive.')).toBeInViewport({ timeout: SETTLED }), small(page) && browserName === 'firefox');
    await goTo(page, 'Create invoice');
    await page.getByRole('main').getByRole('button').first().click();
    await expect(button(page, 'Generate new keys')).toBeVisible();
  });

  test('a refused backup download is explained where the button is', async ({ page }) => {
    await openSite(page);
    await goTo(page, 'Seller keys');
    await button(page, 'Generate new keys').click();
    await keysView(page).getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(PASSPHRASE);
    await keysView(page).getByLabel('Repeat passphrase', { exact: true }).fill('something else');
    await button(page, 'Download encrypted keystore').click();
    await expect(page.getByText('The two passphrases differ.')).toBeVisible();
    await expect(page.getByText('The two passphrases differ.')).toBeInViewport({ timeout: SETTLED });
  });

  test('a file that is not a keystore is explained where the button is', async ({ page }, info) => {
    const file = info.outputPath('photo.json');
    writeFileSync(file, 'not a keystore');
    await openSite(page);
    await goTo(page, 'Seller keys');
    await keysView(page).getByText('Import an encrypted keystore').click();
    const form = keysView(page).locator('form', { has: button(page, 'Decrypt and load') });
    await form.locator('input[type=file]').setInputFiles(file);
    await form.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE);
    await button(page, 'Decrypt and load').click();
    await expect(problem(page).filter({ hasText: 'keystore' })).toBeVisible();
    await expect(problem(page).filter({ hasText: 'keystore' })).toBeInViewport({ timeout: SETTLED });
  });

  test('leaving with keys that have no backup asks first', async ({ page }) => {
    await loadKeys(page);
    const asked = page.waitForEvent('dialog');
    const reloading = page.reload();
    const dialog = await asked;
    expect(dialog.type()).toBe('beforeunload');
    await dialog.accept();
    await reloading;
    await expect(page.getByText('Not set up in this tab')).toBeVisible();
  });

  test('a new invoice starts on a network where it can be paid', async ({ page }) => {
    await loadKeys(page);
    await goTo(page, 'Create invoice');
    await expect(page.getByLabel('Chain')).toBeVisible();
    // Only Base Sepolia has a deployment in this build. The warning is right for the others; the default must not need it.
    await heldDefect('create-chain', async () => {
      await expect(page.getByLabel('Chain').locator('option:checked')).toHaveText('Base Sepolia', { timeout: SETTLED });
      await expect(page.getByText('Payments disabled on this chain')).toHaveCount(0);
    });
  });

  test('refused invoice values are named next to the button and stay in the form', async ({ page }) => {
    await loadKeys(page);
    await goTo(page, 'Create invoice');
    await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
    await page.getByLabel('Token amount').fill('0.5');
    await page.getByLabel('Item 1 description').fill('Consulting');
    await page.getByLabel('Item 1 unit price').fill('50');
    const cases = [
      ['Token amount', ['0', '-1', '0,5', '0.1234567890123456789', '9'.repeat(90)], 'positive token amount'],
      ['Item 1 unit price', ['', '50,00', '1.234'], 'Line 1: price'],
      ['Item 1 quantity', ['0', '1.5'], 'Line 1: quantity'],
      ['Tax rate (%)', ['7,5', '101'], 'Tax rate'],
      ['Invoice valid for (hours)', ['0', '99999'], 'Expiry must be between'],
      ['Currency (ISO code)', ['zz'], 'Currency must be'],
    ] as const;
    for (const [field, values, message] of cases) {
      const input = page.getByLabel(field);
      const good = await input.inputValue();
      for (const value of values) {
        await input.fill(value);
        await button(page, 'Create invoice link').click();
        await expect(problem(page), `${field}: ${value}`).toContainText(message);
        await expect.soft(problem(page), `${field}: ${value}`).toBeInViewport({ timeout: SETTLED });
        await expect(input).toHaveValue(value);
      }
      await input.fill(good);
    }
    await button(page, 'Create invoice link').click();
    await expect(page.getByRole('textbox', { name: 'Link', exact: true })).toBeVisible();
    // A copy the browser refuses says so on the button itself.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) } });
    });
    await button(page, 'Copy link').click();
    await expect(button(page, 'Copy failed: select the text manually')).toBeInViewport();
    expect(await layoutProblems(page)).toEqual([]);
  });

  test('a refused line description names the line', async ({ page }) => {
    await loadKeys(page);
    await goTo(page, 'Create invoice');
    await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
    await page.getByLabel('Token amount').fill('0.5');
    await page.getByLabel('Item 1 unit price').fill('50');
    // Empty, a joined emoji (U+200D) and ordinary Persian spelling (U+200C): all refused by the invoice schema.
    for (const value of ['', 'Photos \u{1f468}\u200d\u{1f469}\u200d\u{1f467}', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645']) {
      await page.getByLabel('Item 1 description').fill(value);
      await button(page, 'Create invoice link').click();
      await expect(problem(page), JSON.stringify(value)).toBeVisible();
      await heldDefect('create-line-name', () => expect(problem(page), JSON.stringify(value)).toContainText(/Line 1|description/, { timeout: SETTLED }));
    }
  });

  test('scan: nothing found, provider down, cancelled and resumed', async ({ page, site }) => {
    await loadKeys(page);
    await goTo(page, 'Scan and receive');
    await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
    await button(page, 'Start scan').click();
    await expect(page.getByText(/^Finished\./)).toContainText(' 0 payments found', { timeout: 60_000 });
    await expect(page.getByText('No payments found yet.')).toBeVisible();

    site.net.rpcDown = true;
    await button(page, 'Start scan').click();
    await expect(problem(page)).toBeInViewport({ timeout: 30_000 });
    site.net.rpcDown = false;

    // Hold the provider's answers so that the scan is still running when it is cancelled.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`${APP_RPC}/**`, async (route) => { await held; await route.fallback(); });
    await button(page, 'Start scan').click();
    await expect(page.getByLabel('Start block')).toBeDisabled();
    await button(page, 'Cancel').click();
    release();
    await expect(button(page, 'Start scan')).toBeEnabled({ timeout: 30_000 });
    await expect(page.locator('.notice').filter({ hasText: /Cancelled\./ })).toBeVisible();
    await button(page, 'Start scan').click();
    await expect(page.getByText(/^Finished\./)).toBeVisible({ timeout: 60_000 });
  });

  test('sweep: says why it cannot go on yet, and refuses bad destinations', async ({ page, site, baseURL }) => {
    const link = await invoiceLink(page, baseURL);
    const { hash } = await payAs(page, site, link);
    const paid = await site.anvil.receipt(hash);
    await site.anvil.mine(101);
    await goTo(page, 'Scan and receive');
    await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
    await page.getByLabel('Start block').fill(String(Number(BigInt(paid?.blockNumber ?? '0x0')) - 1));
    await button(page, 'Start scan').click();
    await expect(scanMatches(page)).toHaveCount(1, { timeout: 60_000 });
    await scanMatches(page).getByRole('button', { name: /^Sweep this payment\b/ }).click();

    const sweep = sweepView(page);
    const review = sweep.getByRole('button', { name: 'Review direct sweep' });
    const destination = sweep.getByLabel('Destination address (your own wallet)');
    await sweep.getByLabel(/Directly/).check();
    await destination.fill(await fundedAccount(site.anvil));
    await expect(review).toBeDisabled();
    const near = await review.evaluate((e) => {
      const described = (e.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
      return `${described} ${e.closest('.stack')?.textContent ?? ''}`;
    });
    await heldDefect('sweep-reason', () => { expect(near, 'the disabled button says that the balance has to be read first').toMatch(/balance/i); });

    await sweep.getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
    await expect(review).toBeEnabled();
    const own = (await sweep.locator('.details code').first().innerText()).trim();
    for (const [value, message] of [['', 'valid destination address'], ['0x123', 'valid destination address'], [own, 'must differ from the stealth address']] as const) {
      await destination.fill(value);
      await review.evaluate((e) => { e.scrollIntoView({ block: 'center' }); });
      await review.click();
      await expect(problem(sweep), value).toContainText(message);
      await expect(problem(sweep), value).toBeInViewport();
    }

    await site.anvil.call('anvil_setBalance', [own, '0x0']);
    await sweep.getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
    await expect(sweep.locator('.details')).toContainText('0 ETH');
    await expect(review).toBeDisabled();
  });
});

test.describe('payer', () => {
  test('damaged links and pasted text are refused with a reason', async ({ page, site, baseURL }) => {
    const link = await invoiceLink(page, baseURL);
    const { page: payer, context } = await newVisitor(page, site);
    for (const bad of [`${baseURL ?? ''}#gpi=v1.zzzz`, link.slice(0, -40)]) {
      await payer.goto('about:blank');
      await payer.goto(bad);
      await expect(problem(payer)).toContainText('Invoice rejected');
      await heldDefect('first-screen-320', () => expect(problem(payer), 'the refusal is on the first screen').toBeInViewport({ timeout: SETTLED }), small(payer));
    }
    // Well formed, but the text was changed after the seller signed it.
    const at = link.indexOf('#gpi=v1.') + '#gpi=v1.'.length;
    const body = Buffer.from(link.slice(at), 'base64url').toString('utf8');
    expect(body).toContain('Consulting work');
    await payer.goto('about:blank');
    await payer.goto(`${link.slice(0, at)}${Buffer.from(body.replace('Consulting work', 'Consulting fork'), 'utf8').toString('base64url')}`);
    await expect(problem(payer).first()).toContainText(/signature/i);
    await heldDefect('first-screen-320', () => expect(problem(payer).first(), 'the signature problem is on the first screen').toBeInViewport({ timeout: SETTLED }), small(payer));
    await expect(button(payer, 'Continue')).toBeDisabled();
    await button(payer, 'Forget this invoice').click();

    await payer.getByLabel(/Paste/).last().fill('hello https://example.com');
    await button(payer, 'Read invoice').click();
    await expect(problem(payer)).toContainText('That is not a GhostPay v1 invoice link.');
    // The way out is on the same page: a good link opens the review.
    await payer.getByLabel(/Paste/).last().fill(link);
    await button(payer, 'Read invoice').click();
    await expect(payer.getByRole('heading', { name: 'Review payment' })).toBeVisible();
    await context.close();
  });

  test('a passphrase-protected invoice: wrong, then right', async ({ page, site }) => {
    await loadKeys(page);
    await goTo(page, 'Create invoice');
    await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
    await page.getByLabel('Token amount').fill('0.5');
    await page.getByLabel('Item 1 description').fill('Consulting');
    await page.getByLabel('Item 1 unit price').fill('50');
    await page.getByLabel('Protect the entire invoice with a passphrase').check();
    await page.getByLabel('Invoice passphrase (at least 14 characters)').fill(PASSPHRASE);
    await page.getByLabel('Repeat invoice passphrase').fill(PASSPHRASE);
    await button(page, 'Create invoice link').click();
    const box = page.getByRole('textbox', { name: 'Link', exact: true });
    await expect(box).toBeVisible({ timeout: 60_000 });
    const { page: payer, context } = await newVisitor(page, site);
    await payer.goto(await box.inputValue());
    const input = payer.locator('form', { has: button(payer, 'Open invoice') }).locator('input[type=password]');
    await expect(input).toBeVisible();
    // It waits for the person now; nothing is being read.
    await heldDefect('pay-unlock-reading', () => expect(payer.getByText('Reading invoice…')).toHaveCount(0, { timeout: SETTLED }));
    await input.fill('another lantern quiet meadow');
    await button(payer, 'Open invoice').click();
    await expect(problem(payer)).toContainText(/passphrase/i, { timeout: 60_000 });
    await heldDefect('first-screen-320', () => expect(problem(payer)).toBeInViewport({ timeout: SETTLED }), small(payer));
    await input.fill(PASSPHRASE);
    await button(payer, 'Open invoice').click();
    await expect(payer.getByRole('heading', { name: 'Review payment' })).toBeVisible({ timeout: 60_000 });
    await context.close();
  });

  test('expired, offline and provider down: the reason is on screen and paying stays closed', async ({ page, site, baseURL }) => {
    const link = await invoiceLink(page, baseURL);
    const late = await newVisitor(page, site);
    await late.page.clock.setFixedTime(Date.now() + 26 * 3_600_000);
    await late.page.goto(link);
    await expect(problem(late.page)).toContainText('This invoice has expired.');
    await expect(button(late.page, 'Continue')).toBeDisabled();
    await late.context.close();

    const { page: payer, context } = await newVisitor(page, site);
    await payer.goto(link);
    await expect(button(payer, 'Continue')).toBeEnabled({ timeout: 30_000 });
    await context.setOffline(true);
    await expect(payer.getByText('Your browser is offline.')).toBeVisible();
    await expect(button(payer, 'Continue')).toBeDisabled();
    await context.setOffline(false);
    await button(payer, 'Retry chain verification').click();
    await expect(button(payer, 'Continue')).toBeEnabled({ timeout: 30_000 });
    await context.close();

    site.net.rpcDown = true;
    const down = await newVisitor(page, site);
    await down.page.goto(link);
    await expect(button(down.page, 'Retry chain verification')).toBeVisible({ timeout: 30_000 });
    const told = await problem(down.page).innerText();
    await heldDefect('pay-rpc-text', () => { expect(told, 'names the provider or the connection, not only a code').toMatch(/Settings|connection|reach/i); });
    site.net.rpcDown = false;
    await button(down.page, 'Retry chain verification').click();
    await expect(button(down.page, 'Continue')).toBeEnabled({ timeout: 30_000 });
    await down.context.close();
  });

  test('a payer without an RPC sets one up and finds the invoice again', async ({ page, site, baseURL }) => {
    const link = await invoiceLink(page, baseURL);
    const browser = page.context().browser();
    if (browser === null) throw new Error('browser required');
    const context = await browser.newContext({ baseURL: baseURL ?? '', viewport: page.viewportSize(), serviceWorkers: 'block' });
    watch(context, site.problems);
    await site.net.install(context, { presetRpc: false });
    const payer = await context.newPage();
    await payer.goto(link);
    await expect(problem(payer)).toContainText('An RPC for this chain is needed');
    await button(payer, 'Open Settings').click();
    await configureRpc(payer, APP_RPC);
    await goTo(payer, 'Pay');
    await expect(payer.getByRole('heading', { name: 'Review payment' })).toBeInViewport();
    await expect(button(payer, 'Continue')).toBeEnabled({ timeout: 30_000 });
    await context.close();
  });

  test('no wallet: following the instruction does not lose the invoice', async ({ page, site, baseURL }) => {
    const link = await invoiceLink(page, baseURL);
    const { page: payer, context } = await newVisitor(page, site);
    await payer.goto(link);
    await button(payer, 'Continue').click();
    const notice = payer.locator('.notice', { hasText: 'No browser wallet found.' });
    await expect(notice).toBeInViewport();
    // A reload drops the invoice on purpose (the link is cleared from the address bar), so the message must say to
    // open the invoice link again and not only to reload.
    await payer.reload();
    await expect(payer.getByRole('heading', { name: 'What do you want to do?' })).toBeVisible();
    await payer.goto('about:blank');
    await payer.goto(link);
    await button(payer, 'Continue').click();
    await expect(notice).toBeVisible();
    await heldDefect('pay-no-wallet', () => expect(notice).toContainText(/invoice link/i, { timeout: SETTLED }));
    await context.close();
  });

  test('wallet on another network: says which one is needed', async ({ page, site, baseURL }) => {
    const link = await invoiceLink(page, baseURL);
    const { page: payer, context } = await newVisitor(page, site);
    const wallet = await connectWallet(payer, site.anvil);
    wallet.chainOverride = '0x1';
    await payer.goto(link);
    await button(payer, 'Continue').click();
    await button(payer, `Connect ${wallet.name}`).click();
    await expect(problem(payer)).toContainText('does not know the network Base Sepolia (chain ID 84532)');
    await expect(problem(payer)).toBeInViewport();
    wallet.chainOverride = undefined;
    await button(payer, `Connect ${wallet.name}`).click();
    await expect(button(payer, 'Prepare payment')).toBeEnabled();
    expect(wallet.sends).toEqual([]);
    await context.close();
  });

  test('after rejecting in the wallet the answer is on screen', async ({ page, site, baseURL }) => {
    const link = await invoiceLink(page, baseURL);
    const { page: payer, context } = await newVisitor(page, site);
    const wallet = await connectWallet(payer, site.anvil);
    wallet.rejectSends = true;
    await payer.goto(link);
    await reviewToFinalCheck(payer, site.devnet.router, wallet.name);
    await button(payer, 'Send payment in my wallet').click();
    const answer = payer.getByText('You rejected the request in your wallet.');
    await expect(answer).toBeVisible({ timeout: 30_000 });
    expect(wallet.hashes).toEqual([]);
    await heldDefect('pay-result-view', () => expect(answer).toBeInViewport({ timeout: SETTLED }));
    await context.close();
  });

  // docs/user/review-and-pay-an-invoice.md tells the payer this: the refused invoice stays blocked, a new one is not.
  test('after rejecting, the same invoice stays blocked and a new one can be paid', async ({ page, site, baseURL }) => {
    const refused = await invoiceLink(page, baseURL);
    const fresh = await createPagesInvoice(page, baseURL ?? '', { description: 'Consulting work December, again' });
    const { page: payer, context } = await newVisitor(page, site);
    const wallet = await connectWallet(payer, site.anvil);
    wallet.rejectSends = true;
    const send = async (link: string): Promise<void> => {
      await payer.goto('about:blank');
      await payer.goto(link);
      await reviewToFinalCheck(payer, site.devnet.router, wallet.name);
      await button(payer, 'Send payment in my wallet').click();
    };
    await send(refused);
    await expect(payer.getByText('You rejected the request in your wallet.')).toBeVisible({ timeout: 30_000 });
    wallet.rejectSends = false;
    await send(refused);
    await expect(problem(payer).filter({ hasText: 'already exists' })).toBeVisible({ timeout: 30_000 });
    expect(wallet.hashes).toEqual([]);
    await send(fresh);
    await expect(payer.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 30_000 });
    expect(wallet.hashes).toHaveLength(1);
    await context.close();
  });

  test('after paying the result is on screen, and the paid link does not pay twice', async ({ page, site, baseURL }) => {
    const link = await invoiceLink(page, baseURL);
    const { page: payer, context } = await newVisitor(page, site);
    const wallet = await connectWallet(payer, site.anvil);
    await payer.goto(link);
    await reviewToFinalCheck(payer, site.devnet.router, wallet.name);
    await button(payer, 'Send payment in my wallet').click();
    const submitted = payer.getByRole('heading', { name: 'Submitted' });
    await expect(submitted).toBeVisible({ timeout: 30_000 });
    await heldDefect('pay-result-view', () => expect(submitted).toBeInViewport({ timeout: SETTLED }));
    await payer.goto('about:blank');
    await payer.goto(link);
    await reviewToFinalCheck(payer, site.devnet.router, wallet.name);
    await button(payer, 'Send payment in my wallet').click();
    await expect(problem(payer).filter({ hasText: 'already exists' })).toBeInViewport({ timeout: 30_000 });
    expect(wallet.sends).toHaveLength(1);
    await context.close();
  });

  test('camera refused: the other ways stay open, and each label sits with its own control', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => Promise.reject(new DOMException('denied', 'NotAllowedError')), enumerateDevices: () => Promise.resolve([]) } });
    });
    await openSite(page);
    await goTo(page, 'Pay');
    await page.getByRole('main').locator('details > summary').first().click();
    await button(page, 'Scan with camera').click();
    await expect(page.getByText('Camera access was denied.')).toBeVisible();
    await expect.soft(page.getByText('Camera access was denied.')).toBeInViewport({ timeout: SETTLED });
    const importer = page.locator('section.panel', { has: button(page, 'Scan with camera') });
    // The label text must not run on from the previous button on the same line.
    const shared = await importer.evaluate((root) => [...root.querySelectorAll('label')].flatMap((label) => {
      const before = label.previousElementSibling?.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(label.firstChild ?? label);
      const text = range.getClientRects()[0];
      return before !== undefined && text !== undefined && text.top < before.bottom - 1 ? [label.textContent] : [];
    }));
    expect(shared).toEqual([]);
  });

  test('long and right-to-left text keeps the bill readable on screen and on paper', async ({ page, site, baseURL }) => {
    const link = await invoiceLink(page, baseURL, `${'Supercalifragilistic'.repeat(6)} \u0634\u0627\u064a \u{1f375}`);
    const { page: payer, context } = await newVisitor(page, site);
    await payer.goto(link);
    const table = payer.getByRole('table', { name: 'Line items' });
    await expect(table).toBeVisible();
    expect(await layoutProblems(payer)).toEqual([]);
    expect.soft(await textLines(table.getByRole('columnheader', { name: 'Qty' })), 'Qty heading').toBe(1);
    expect.soft(await textLines(table.getByRole('cell', { name: 'USD 50.00' })), 'unit price').toBe(1);
    await payer.evaluate(() => { window.print = () => { document.body.dataset['printed'] = String(document.querySelectorAll('.bill-sheet').length); }; });
    await button(payer, 'Print bill').click();
    await expect(payer.locator('body')).toHaveAttribute('data-printed', '1');
    await context.close();
  });

  test('blocked browser storage is stated and paying is not attempted', async ({ page, guard, browserName }) => {
    // Firefox also reports a rejection inside a Web Locks callback as uncaught when the caller handles it, as the app does.
    if (browserName === 'firefox') guard.expected.push(/^pageerror: The wallet attempt journal is unavailable or invalid\./);
    await page.addInitScript(() => { IDBFactory.prototype.open = () => { throw new DOMException('blocked', 'SecurityError'); }; });
    await openSite(page);
    await goTo(page, 'Seller keys');
    await expect(page.getByText('Encrypted browser storage is unavailable')).toBeVisible();
    await expect(button(page, 'Generate new keys')).toBeEnabled();
    await goTo(page, 'Pay');
    await expect(problem(page)).toContainText('No new wallet request was started.');
  });
});
