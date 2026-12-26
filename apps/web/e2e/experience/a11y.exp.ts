import type { Locator, Page } from '@playwright/test';
import { PagesWallet, createPagesInvoice } from '../devnet/pages';
import { keysView, nav, scanMatches, sweepView } from '../devnet/ui';
import { acknowledgeBackupWaiver } from '../helpers';
import { reviewSweep } from '../sweep-review';
import { TEXT_SPACING, VIEWS, addStyles, axe, axeClean, clippedText, focusStop, hasFocus, injectManualWallet, liveLog, openDisclosures, openView, recordLive, reorderedTokens, repeatedNames, setLanguage, tabProblems, tabThrough, unreachedControls } from './a11y-tools';
import { PASSPHRASE, connectWallet, expect, freshAddress, fundedAccount, layoutProblems, newVisitor, openSite, test, type Site } from './fixtures';
import { heldDefect, type KnownDefect } from './known-defects';

const FINALITY = 100;
const PRICE = 500_000_000_000_000_000n;

/** The state as it is on screen, in English and in Arabic: axe, layout and the order of addresses and hashes. */
async function check(page: Page, state: string): Promise<void> {
  // Button colours fade; axe must not measure a colour halfway.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const language of ['en', 'ar'] as const) {
    await setLanguage(page, language);
    await axeClean(page, `${state} (${language})`);
    expect.soft(await layoutProblems(page), `${state} (${language}): layout`).toEqual([]);
    expect.soft(await reorderedTokens(page), `${state} (${language}): reordered addresses or hashes`).toEqual([]);
  }
  await setLanguage(page, 'en');
  // The app starts dark; the light theme is the same attribute Settings writes.
  await page.evaluate(() => { document.documentElement.dataset['theme'] = 'light'; });
  await axeClean(page, `${state} (en, light theme)`);
  await page.evaluate(() => { document.documentElement.dataset['theme'] = 'dark'; });
}

async function sweepRoutes(page: Page, state: string): Promise<void> {
  for (const view of VIEWS) {
    await openView(page, view);
    await check(page, `${view}, ${state}`);
    await openDisclosures(page);
    await check(page, `${view}, ${state}, disclosures open`);
  }
}

async function newKeys(page: Page): Promise<void> {
  await openView(page, 'seller');
  await keysView(page).getByRole('button', { name: 'Generate new keys' }).click();
  await expect(page.getByText('Back up these seller keys first')).toBeVisible();
}

async function downloadKeystore(page: Page, file: string): Promise<void> {
  await keysView(page).getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(PASSPHRASE);
  await keysView(page).getByLabel('Repeat passphrase', { exact: true }).fill(PASSPHRASE);
  const pending = page.waitForEvent('download', { timeout: 60_000 });
  await keysView(page).getByRole('button', { name: 'Download encrypted keystore' }).click();
  await (await pending).saveAs(file);
}

async function verifyKeystore(page: Page, file: string, passphrase: string): Promise<void> {
  await keysView(page).getByLabel('Downloaded keystore file', { exact: true }).setInputFiles(file);
  await keysView(page).getByLabel('Keystore passphrase', { exact: true }).fill(passphrase);
  await keysView(page).getByRole('button', { name: 'Verify backup' }).click();
}

/** Seller with waived backup and one invoice link: the shortest way to the payer states. */
async function sellerWithInvoice(page: Page, baseURL: string): Promise<string> {
  await openSite(page);
  await newKeys(page);
  await acknowledgeBackupWaiver(page);
  return createPagesInvoice(page, baseURL, { description: 'Accessibility run' });
}

test.describe('axe', () => {
  test('every route without keys', async ({ page, site }) => {
    void site;
    await openSite(page);
    await sweepRoutes(page, 'no keys');
  });

  test('every route with unsaved keys', async ({ page, site }) => {
    void site;
    await openSite(page);
    await newKeys(page);
    await sweepRoutes(page, 'keys not backed up');
  });

  test('every route with a verified backup', async ({ page, site }, info) => {
    void site;
    await openSite(page);
    await newKeys(page);
    const file = info.outputPath('ghostpay-keystore.json');
    await downloadKeystore(page, file);
    await check(page, 'seller, keystore downloaded, not verified');
    await verifyKeystore(page, file, `${PASSPHRASE} wrong`);
    await expect(keysView(page).getByRole('alert')).toBeVisible({ timeout: 60_000 });
    await check(page, 'seller, backup verification failed');
    await verifyKeystore(page, file, PASSPHRASE);
    await expect(keysView(page).getByText(/^Backup verified:/)).toBeVisible({ timeout: 60_000 });
    await sweepRoutes(page, 'backup verified');
  });

  test('seller keys: errors, confirmations and the lock', async ({ page, site }) => {
    void site;
    await openSite(page);
    await newKeys(page);
    await keysView(page).getByLabel('Repeat passphrase', { exact: true }).fill('not the same words');
    await keysView(page).getByRole('button', { name: 'Download encrypted keystore' }).click();
    await expect(keysView(page).getByRole('alert')).toBeVisible();
    await check(page, 'seller, passphrases differ');
    await keysView(page).getByRole('button', { name: 'Wipe keys from memory' }).click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await check(page, 'seller, wipe confirmation');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Lock now' }).click();
    await expect(nav(page).getByRole('button', { name: 'Home' })).toBeDisabled();
    await check(page, 'seller, locked and suspended');
  });

  test('create invoice: error and result', async ({ page, site, baseURL }) => {
    void site;
    await openSite(page);
    await newKeys(page);
    await acknowledgeBackupWaiver(page);
    await openView(page, 'create');
    await page.getByRole('button', { name: 'Create invoice link' }).click();
    await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
    await page.getByLabel('Protect the entire invoice with a passphrase').check();
    await check(page, 'create, rejected form');
    await page.getByLabel('Protect the entire invoice with a passphrase').uncheck();
    await createPagesInvoice(page, baseURL ?? '', { description: 'Accessibility run', register: true });
    await openDisclosures(page);
    await check(page, 'create, invoice created and registered');
  });

  test('payer: review, wallet disclosure, final check, sent', async ({ page, site, baseURL }) => {
    const link = await sellerWithInvoice(page, baseURL ?? '');
    const buyer = await newVisitor(page, site);
    const wallet = new PagesWallet(site.anvil, await fundedAccount(site.anvil));
    await injectManualWallet(buyer.page, wallet);
    const p = buyer.page;
    await p.goto(link);
    await expect(p.getByText(site.devnet.router).first()).toBeVisible();
    await check(p, 'pay, review');
    await openDisclosures(p);
    await check(p, 'pay, review, disclosures open');
    await p.getByRole('button', { name: 'Continue' }).click();
    await expect(p.getByRole('button', { name: `Connect ${wallet.name}` })).toBeVisible();
    await check(p, 'pay, choose a wallet');
    await p.getByRole('button', { name: `Connect ${wallet.name}` }).click();
    const dialog = p.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await check(p, 'pay, account disclosure dialog');
    await dialog.locator('.primary').click();
    await p.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(p.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible({ timeout: 30_000 });
    await check(p, 'pay, final check');
    wallet.rejectSends = true;
    await p.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(dialog).toBeVisible();
    await dialog.locator('summary').click();
    await check(p, 'pay, payment disclosure dialog, details open');
    await dialog.locator('.primary').click();
    await expect(p.getByRole('main').getByRole('alert').first()).toBeVisible({ timeout: 30_000 });
    await check(p, 'pay, rejected in the wallet');
    await buyer.context.close();
  });

  test('payer: unreadable invoice', async ({ page, site }) => {
    void site;
    await openSite(page);
    await openView(page, 'pay');
    await page.locator('#paste').fill('not an invoice');
    await page.getByRole('main').locator('form button[type="submit"]').last().click();
    await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
    await check(page, 'pay, rejected input');
  });

  test('scan with a payment and sweep', async ({ page, site, baseURL }) => {
    test.slow();
    await payAndScan(page, site, baseURL ?? '');
    await check(page, 'scan, one payment found');
    await openDisclosures(page);
    await check(page, 'scan, one payment found, disclosures open');
    const { destination } = await openSweep(page);
    await check(page, 'sweep, form');
    const review = await reviewSweep(sweepView(page), { asset: 'ETH', balance: PRICE - (PRICE * 25n) / 10_000n, destination });
    await check(page, 'sweep, review');
    await review.sign.click();
    await expect.poll(() => site.anvil.balance(destination), { timeout: 60_000 }).toBe(review.net);
    await check(page, 'sweep, sent');
  });
});

/** One real payment by another visitor, final on the chain. Returns its block. */
async function pay(page: Page, site: Site, baseURL: string): Promise<number> {
  const link = await sellerWithInvoice(page, baseURL);
  const buyer = await newVisitor(page, site);
  const wallet = await connectWallet(buyer.page, site.anvil);
  await buyer.page.goto(link);
  await buyer.page.getByRole('button', { name: 'Continue' }).click();
  await buyer.page.getByRole('button', { name: `Connect ${wallet.name}` }).click();
  await buyer.page.getByRole('button', { name: 'Prepare payment' }).click();
  await buyer.page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect(buyer.page.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 30_000 });
  const block = Number(BigInt((await site.anvil.receipt(wallet.hashes[0] ?? ''))?.blockNumber ?? '0x0'));
  await check(buyer.page, 'pay, submitted');
  await buyer.context.close();
  await site.anvil.mine(FINALITY + 1);
  return block;
}

async function payAndScan(page: Page, site: Site, baseURL: string): Promise<void> {
  const block = await pay(page, site, baseURL);
  await openView(page, 'scan');
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block').fill(String(block - 1));
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/^Finished\./)).toContainText(' 1 payments found', { timeout: 60_000 });
  await expect(scanMatches(page)).toHaveCount(1);
}

async function openSweep(page: Page): Promise<{ destination: `0x${string}` }> {
  const destination = freshAddress();
  await scanMatches(page).getByRole('button', { name: /^Sweep this payment\b/ }).click();
  await sweepView(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await sweepView(page).getByLabel(/Directly/).check();
  await sweepView(page).getByLabel('Destination address (your own wallet)').fill(destination);
  return { destination };
}

test('landmarks: all content is inside a landmark', async ({ page, site }) => {
  void site;
  await openSite(page);
  const { violations } = await axe(page, 'home, landmarks');
  await heldDefect('pages-banner', () => { expect(violations).toEqual([]); });
});

/** Moves with Tab, or Shift+Tab when the control is behind, from wherever focus is, until the control has focus. */
async function tabTo(page: Page, target: Locator, label: string): Promise<void> {
  await expect(target, label).toBeVisible();
  for (let i = 0; i < 160; i += 1) {
    const where = await target.evaluate((e) => {
      const active = document.activeElement;
      if (active === e) return 'here';
      return active !== null && active !== document.body && (e.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 ? 'behind' : 'ahead';
    });
    if (where === 'here') return;
    await page.keyboard.press(where === 'behind' ? 'Shift+Tab' : 'Tab');
  }
  throw new Error(`Tab never reached: ${label}`);
}

/** Activates a control with the keyboard and checks that focus did not fall back to the document. */
async function press(page: Page, target: Locator, label: string, key = 'Enter', after?: () => Promise<void>, held?: KnownDefect): Promise<void> {
  await tabTo(page, target, label);
  const stop = await focusStop(page);
  expect.soft(stop.outline, `${label}: visible focus`).not.toBe('none');
  await page.keyboard.press(key);
  await after?.();
  const kept = await hasFocus(page);
  if (!kept) await page.keyboard.press('Tab');
  const lost = `focus is lost after "${label}"; the next Tab goes to ${(await focusStop(page)).name}`;
  if (held === undefined) expect.soft(kept, lost).toBe(true);
  else await heldDefect(held, () => { expect(kept, lost).toBe(true); });
}

/** Every expected message reached a live region, in any order. */
async function announced(page: Page, what: string, texts: readonly RegExp[], held?: KnownDefect): Promise<void> {
  const told = await liveLog(page);
  // Project policy (#286): live regions never carry addresses, hashes or amounts.
  expect.soft(told.filter((l) => /0x[0-9a-f]{40,}/i.test(l) || /\d+(?:[.,]\d+)?\s*(?:ETH|USDC|USD)\b/.test(l)), `${what}: no address, hash or amount is spoken`).toEqual([]);
  for (const text of texts) {
    const spoken = told.some((l) => text.test(l));
    const silent = `${what} is announced (${String(text)}); live regions said ${JSON.stringify(told)}`;
    if (held === undefined) expect.soft(spoken, silent).toBe(true);
    else await heldDefect(held, () => { expect(spoken, silent).toBe(true); });
  }
  await recordLive(page);
}

test.describe('keyboard', () => {
  test('Tab reaches every control in reading order with visible focus', async ({ page, site }) => {
    void site;
    test.slow();
    await openSite(page);
    const viewport = page.viewportSize() ?? { width: 0, height: 0 };
    const all = async (state: string): Promise<void> => {
      for (const view of VIEWS) {
        await openView(page, view);
        await openDisclosures(page);
        const stops = await tabThrough(page);
        expect.soft(tabProblems(stops, viewport), `${view}, ${state}`).toEqual([]);
        expect.soft(await unreachedControls(page), `${view}, ${state}: controls Tab never reaches`).toEqual([]);
        expect.soft(await repeatedNames(page), `${view}, ${state}: different controls with one name`).toEqual([]);
      }
    };
    await all('no keys');
    await newKeys(page);
    await acknowledgeBackupWaiver(page);
    await all('keys waived');
  });

  test('seller path', async ({ page, site }, info) => {
    void site;
    await openSite(page);
    await recordLive(page);
    await press(page, page.getByRole('main').getByRole('button', { name: 'Set up payment keys' }), 'Set up payment keys');
    await press(page, keysView(page).getByRole('button', { name: 'Generate new keys' }), 'Generate new keys');
    await expect(page.getByText('Back up these seller keys first')).toBeVisible();
    await announced(page, 'new keys', [/Keys generated|generated/i]);
    await press(page, page.locator('.checklist button'), 'go to the download step');
    await tabTo(page, keysView(page).getByLabel('Passphrase (at least 14 characters)', { exact: true }), 'passphrase');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(PASSPHRASE);
    await tabTo(page, keysView(page).getByLabel('Repeat passphrase', { exact: true }), 'repeat passphrase');
    await page.keyboard.type(PASSPHRASE);
    const pending = page.waitForEvent('download', { timeout: 60_000 });
    const file = info.outputPath('ghostpay-keystore.json');
    await press(page, keysView(page).getByRole('button', { name: 'Download encrypted keystore' }), 'Download encrypted keystore', 'Enter', async () => { await (await pending).saveAs(file); });
    await announced(page, 'keystore download', [/keystore downloaded/i]);
    await press(page, page.locator('.checklist button'), 'go to the verify step');
    const chooser = page.waitForEvent('filechooser');
    await tabTo(page, keysView(page).getByLabel('Downloaded keystore file', { exact: true }), 'keystore file');
    await page.keyboard.press('Enter');
    await (await chooser).setFiles(file);
    await tabTo(page, keysView(page).getByLabel('Keystore passphrase', { exact: true }), 'keystore passphrase');
    await page.keyboard.type(PASSPHRASE);
    await press(page, keysView(page).getByRole('button', { name: 'Verify backup' }), 'Verify backup', 'Enter', async () => {
      await expect(keysView(page).getByText(/^Backup verified:/)).toBeVisible({ timeout: 60_000 });
    });
    await announced(page, 'verification', [/Backup verified/]);
    await press(page, nav(page).getByRole('button', { name: 'Create invoice' }), 'open Create invoice');
    await tabTo(page, page.getByLabel('Chain'), 'chain');
    await page.keyboard.type('Base');
    await expect(page.getByLabel('Chain').locator('option:checked')).toHaveText('Base Sepolia');
    for (const [label, value] of [['Token amount', '0.5'], ['Item 1 description', 'Keyboard run'], ['Item 1 unit price', '50.00']] as const) {
      await tabTo(page, page.getByLabel(label), label);
      await page.keyboard.type(value);
    }
    await press(page, page.getByRole('button', { name: 'Create invoice link' }), 'Create invoice link', 'Enter', async () => {
      await expect(page.getByRole('textbox', { name: 'Link', exact: true })).toBeVisible();
    });
    await announced(page, 'invoice', [/Invoice link created/]);
  });

  test('payer path', async ({ page, site, baseURL }) => {
    const link = await sellerWithInvoice(page, baseURL ?? '');
    const buyer = await newVisitor(page, site);
    const wallet = new PagesWallet(site.anvil, await fundedAccount(site.anvil));
    await injectManualWallet(buyer.page, wallet);
    const p = buyer.page;
    await p.goto(link);
    await expect(p.getByText(site.devnet.router).first()).toBeVisible();
    await recordLive(p);
    await press(p, p.getByRole('button', { name: 'Continue' }), 'Continue', 'Enter', async () => { await expect(p.getByRole('button', { name: `Connect ${wallet.name}` })).toBeVisible(); }, 'pay-focus');
    const dialog = p.getByRole('dialog');
    const answer = async (label: string): Promise<void> => {
      await expect(dialog).toBeVisible();
      expect.soft(await dialog.evaluate((d) => d.contains(document.activeElement)), `${label}: focus is in the dialog`).toBe(true);
      // Focus stays in the dialog all the way round.
      for (let i = 0; i < 8; i += 1) { await p.keyboard.press('Tab'); expect.soft(await dialog.evaluate((d) => d.contains(document.activeElement)), `${label}: focus trapped`).toBe(true); }
      await tabTo(p, dialog.locator('.primary'), label);
      await p.keyboard.press('Enter');
      await expect(dialog).toHaveCount(0);
    };
    await press(p, p.getByRole('button', { name: `Connect ${wallet.name}` }), 'Connect wallet', 'Enter', async () => {
      await answer('account disclosure');
      await expect(p.getByRole('button', { name: 'Prepare payment' })).toBeVisible();
    }, 'pay-focus');
    await press(p, p.getByRole('button', { name: 'Prepare payment' }), 'Prepare payment', 'Enter', async () => {
      await expect(p.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible({ timeout: 30_000 });
    }, 'pay-focus');
    await announced(p, 'payer step', [/^Wallet connected/, /Payment prepared/]);
    await press(p, p.getByRole('button', { name: 'Send payment in my wallet' }), 'Send payment', 'Enter', async () => {
      await answer('payment disclosure');
      await expect(p.getByRole('heading', { name: 'Submitted' })).toBeVisible({ timeout: 30_000 });
    });
    await announced(p, 'submission', [/submitted/i]);
    await buyer.context.close();
  });

  test('scan and sweep path', async ({ page, site, baseURL }) => {
    test.slow();
    const block = await pay(page, site, baseURL ?? '');
    await openView(page, 'scan');
    await recordLive(page);
    await tabTo(page, page.getByLabel('Chain', { exact: true }), 'chain');
    await page.keyboard.type('Base');
    await tabTo(page, page.getByLabel('Start block'), 'start block');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(String(block - 1));
    await press(page, page.getByRole('button', { name: 'Start scan' }), 'Start scan', 'Enter', async () => {
      await expect(page.getByText(/^Finished\./)).toBeVisible({ timeout: 60_000 });
    }, 'scan-focus');
    await announced(page, 'scan result', [/1 payments found/, /Scan finished/]);
    await press(page, scanMatches(page).getByRole('button', { name: /^Sweep this payment\b/ }), 'Sweep this payment');
    const sweep = sweepView(page);
    await press(page, sweep.getByRole('button', { name: 'Read balance from the Settings RPC' }), 'Read balance', 'Enter', async () => { await expect(sweep.getByText('0.49875 ETH').first()).toBeVisible(); });
    // It has to say that the balance was read, not how much it is.
    await announced(page, 'balance', [/balance/i], 'sweep-silent');
    const direct = sweep.getByLabel(/Directly/);
    if (!await direct.isChecked()) {
      await tabTo(page, sweep.locator('input[type=radio]:checked, input[type=radio]').first(), 'sweep method');
      for (let i = 0; i < 4 && !await direct.isChecked(); i += 1) await page.keyboard.press('ArrowDown');
    }
    await expect(direct).toBeChecked();
    const destination = freshAddress();
    await tabTo(page, sweep.getByLabel('Destination address (your own wallet)'), 'destination');
    await page.keyboard.type(destination);
    await press(page, sweep.getByRole('button', { name: 'Review direct sweep' }), 'Review direct sweep', 'Enter', async () => {
      await expect(sweep.getByRole('region', { name: 'Review direct sweep' })).toBeVisible();
    }, 'sweep-focus');
    await announced(page, 'sweep review', [/review/i], 'sweep-silent');
    await press(page, sweep.getByRole('button', { name: 'Sign and broadcast directly' }), 'Sign and broadcast directly', 'Enter', async () => {
      await expect.poll(() => site.anvil.balance(destination), { timeout: 60_000 }).toBeGreaterThan(0n);
    }, 'sweep-focus');
    await page.waitForTimeout(1500);
    await announced(page, 'sweep result', [/sent|broadcast|submitted/i]);
  });
});

/** The states with the most content, for the layout checks below. Seller keys are loaded and an invoice exists. */
async function forEachState(page: Page, site: Site, baseURL: string, run: (p: Page, state: string) => Promise<void>): Promise<void> {
  const link = await sellerWithInvoice(page, baseURL);
  await run(page, 'create, invoice created');
  for (const view of VIEWS) {
    await openView(page, view);
    await openDisclosures(page);
    await run(page, view);
  }
  const buyer = await newVisitor(page, site);
  const wallet = new PagesWallet(site.anvil, await fundedAccount(site.anvil));
  await injectManualWallet(buyer.page, wallet);
  const p = buyer.page;
  await p.goto(link);
  await expect(p.getByText(site.devnet.router).first()).toBeVisible();
  await run(p, 'pay, review');
  await p.getByRole('button', { name: 'Continue' }).click();
  await p.getByRole('button', { name: `Connect ${wallet.name}` }).click();
  await expect(p.getByRole('dialog')).toBeVisible();
  await run(p, 'pay, disclosure dialog');
  await p.getByRole('dialog').locator('.primary').click();
  await p.getByRole('button', { name: 'Prepare payment' }).click();
  await expect(p.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible({ timeout: 30_000 });
  await run(p, 'pay, final check');
  await buyer.context.close();
}

test.describe('zoom and text', () => {
  test('400% zoom: 320 x 256 CSS pixels', async ({ page, site, baseURL }) => {
    test.slow();
    const size = { width: 320, height: 256 };
    await page.setViewportSize(size);
    await forEachState(page, site, baseURL ?? '', async (p, state) => {
      expect.soft(await layoutProblems(p), `${state}: layout`).toEqual([]);
      expect.soft(await clippedText(p), `${state}: clipped text`).toEqual([]);
      if (await p.getByRole('dialog').count() > 0) return;
      const stops = await tabThrough(p);
      expect.soft(tabProblems(stops, size), `${state}: focus`).toEqual([]);
    });
  });

  test('200% text size', async ({ page, site, baseURL }) => {
    await forEachState(page, site, baseURL ?? '', async (p, state) => {
      await addStyles(p, 'html { font-size: 200% !important; }');
      expect.soft(await layoutProblems(p), `${state}: layout`).toEqual([]);
      expect.soft(await clippedText(p), `${state}: clipped text`).toEqual([]);
    });
  });

  test('WCAG 1.4.12 text spacing', async ({ page, site, baseURL }) => {
    await forEachState(page, site, baseURL ?? '', async (p, state) => {
      await addStyles(p, TEXT_SPACING);
      for (const language of ['en', 'ar'] as const) {
        await setLanguage(p, language);
        expect.soft(await layoutProblems(p), `${state} (${language}): layout`).toEqual([]);
        expect.soft(await clippedText(p), `${state} (${language}): clipped text`).toEqual([]);
      }
      await setLanguage(p, 'en');
    });
  });
});

test('reduced motion removes every transition and animation', async ({ page, site }) => {
  void site;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openSite(page);
  for (const view of VIEWS) {
    await openView(page, view);
    const moving = await page.evaluate(() => [...document.querySelectorAll('*')].flatMap((e) => ['', '::before', '::after'].flatMap((pseudo) => {
      const s = getComputedStyle(e, pseudo === '' ? undefined : pseudo);
      const seconds = (v: string): number => Math.max(0, ...v.split(',').map((x) => Number.parseFloat(x)));
      return seconds(s.transitionDuration) > 0 && s.transitionProperty !== 'none' || (seconds(s.animationDuration) > 0 && s.animationName !== 'none') ? [`${e.tagName}${pseudo}`] : [];
    })));
    expect.soft(moving, view).toEqual([]);
  }
});

test('an error is on screen, or has focus, right after the action that caused it', async ({ page, site, browserName }, info) => {
  void site;
  await openSite(page);
  await newKeys(page);
  const small = (page.viewportSize()?.width ?? 0) === 320;
  const errorInView = async (what: string, held = false): Promise<void> => {
    const alert = page.getByRole('main').getByRole('alert').first();
    await expect(alert).toBeVisible();
    const visible = (): Promise<void> => expect(alert, `${what}: the error is in the viewport`).toBeInViewport({ timeout: 2_000 });
    if (held) await heldDefect('first-screen-320', visible);
    else await visible();
  };
  await keysView(page).getByLabel('Repeat passphrase', { exact: true }).fill('not the same words');
  await keysView(page).getByRole('button', { name: 'Download encrypted keystore' }).click();
  await errorInView('export, passphrases differ');
  await downloadKeystore(page, info.outputPath('ghostpay-keystore.json'));
  await expect.soft(keysView(page).getByText(/^Encrypted keystore downloaded/), 'export, done: the outcome is in the viewport').toBeInViewport();
  await acknowledgeBackupWaiver(page);
  await openView(page, 'create');
  await page.getByRole('button', { name: 'Create invoice link' }).click();
  await errorInView('create, empty form');
  await openView(page, 'pay');
  await page.locator('#paste').fill('not an invoice');
  await page.getByRole('main').locator('form button[type="submit"]').last().click();
  await errorInView('pay, unreadable invoice', small && browserName !== 'webkit');
});

test('seller key outcomes reach a live region', async ({ page, site, baseURL }) => {
  void site;
  await openSite(page);
  await openView(page, 'seller');
  await recordLive(page);
  await newKeys(page);
  await page.waitForTimeout(300);
  await announced(page, 'new keys', [/generated/i]);
  await keysView(page).getByRole('button', { name: 'Wipe keys from memory' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: /wipe/i }).click();
  await expect(keysView(page).getByRole('button', { name: 'Generate new keys' })).toBeVisible();
  await page.waitForTimeout(300);
  await announced(page, 'wiped keys', [/wiped/i]);
  await newKeys(page);
  await acknowledgeBackupWaiver(page);
  await recordLive(page);
  await createPagesInvoice(page, baseURL ?? '', { description: 'Accessibility run', register: true });
  await page.waitForTimeout(300);
  await announced(page, 'invoice registration', [/registered in your encrypted reconciliation vault/]);
});

test('forced colors keep every state visible', async ({ page, site, browserName }) => {
  void site;
  await page.emulateMedia({ forcedColors: 'active' });
  await openSite(page);
  expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches), `${browserName} emulates forced colors`).toBe(true);
  // Tint and inset shadow are gone, and every tab gets the same border: the current one needs a cue besides weight.
  const border = (view: string): Promise<string> => page.locator(`nav button[data-view="${view}"]`).evaluate((e) => {
    const s = getComputedStyle(e);
    return [s.borderBlockEndWidth, s.borderBlockEndStyle, s.borderBlockEndColor, s.textDecorationLine].join(' ');
  });
  expect.soft(await border('home'), 'current page tab differs from the others').not.toBe(await border('pay'));
  for (const view of VIEWS) {
    await openView(page, view);
    await openDisclosures(page);
    const stops = await tabThrough(page);
    expect.soft(stops.filter((s) => s.outline === 'none').map((s) => s.name), `${view}: visible focus`).toEqual([]);
  }
  await newKeys(page);
  await acknowledgeBackupWaiver(page);
  const icon = await page.locator('.qr-frame .qr-frame-head svg').first().evaluate((e) => {
    const probe = document.createElement('span');
    probe.className = 'sr-only';
    probe.style.color = 'CanvasText';
    document.body.append(probe);
    const text = getComputedStyle(probe).color;
    probe.remove();
    return { icon: getComputedStyle(e).color, text };
  });
  expect.soft(icon.icon, 'QR kind icon uses the system text colour').toBe(icon.text);
});

test('Arabic: text that stays English is marked as English', async ({ page, site }) => {
  void site;
  await openSite(page);
  await setLanguage(page, 'ar');
  const unmarked = await page.evaluate(() => {
    const out: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = (node.textContent ?? '').trim();
      const parent = node.parentElement;
      if (parent?.checkVisibility() !== true || !/(?:[a-z]+ ){4}[a-z]+/i.test(text) || /[\u0600-\u06ff]/.test(text)) continue;
      if (parent.closest('[lang]')?.getAttribute('lang') !== 'en') out.push(text.slice(0, 60));
    }
    return out;
  });
  await heldDefect('arabic-english', () => { expect(unmarked).toEqual([]); });
});
