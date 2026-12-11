import { expect, test, type Page } from '@playwright/test';
import { generateKeys } from './helpers';

// #286 item 3 browser acceptance on the real build: two pages of one browser context share localStorage and
// BroadcastChannel like two tabs of one profile. A frozen tab is modelled by writing the signal while no event
// reaches the page and then dispatching `resume`; physical freezing and the back/forward cache are not exercised.

const SIGNAL_KEY = 'ghostpay.app-lock.signal.v1';
const seller = (page: Page) => page.locator('section[aria-labelledby="keys-h"]');
const header = (page: Page) => page.locator('header.site-header');
const metaAddress = (page: Page) => seller(page).locator('code', { hasText: /^st:eth:0x/ });
const lockNow = (page: Page) => header(page).getByRole('button', { name: 'Lock now', exact: true });

async function importKnownKeys(page: Page): Promise<void> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys', exact: true }).click();
  await page.getByText('Import existing keys (hex)', { exact: true }).click();
  // Public deterministic TEST-ONLY scalars, matching the unit-test fixtures; they never hold funds.
  await seller(page).getByLabel('Spending private key (64 hex characters)').fill('11'.repeat(32));
  await seller(page).getByLabel('Viewing private key (64 hex characters)').fill('22'.repeat(32));
  await seller(page).getByLabel('Invoice-signing private key (optional)', { exact: true }).fill('33'.repeat(32));
  await seller(page).getByRole('button', { name: 'Load keys', exact: true }).click();
  await expect(metaAddress(page)).toBeVisible();
}

async function expectLockedAndWiped(page: Page): Promise<void> {
  await expect(page.getByText(/Seller keys were wiped from memory when GhostPay was locked/)).toBeVisible();
  await expect(metaAddress(page)).toHaveCount(0);
  await expect(lockNow(page)).toHaveCount(0);
}

test('Lock now in one tab wipes recoverable keys in every tab', async ({ context }) => {
  const first = await context.newPage();
  const second = await context.newPage();
  await first.goto('/');
  await second.goto('/');
  await importKnownKeys(first);
  await importKnownKeys(second);
  await lockNow(first).click();
  await expectLockedAndWiped(first);
  await expectLockedAndWiped(second);
  await expect(first.locator('#main')).toBeFocused();
});

test('a lock from another tab keeps a sole copy loaded and suspended', async ({ context }) => {
  const locker = await context.newPage();
  const holder = await context.newPage();
  await locker.goto('/');
  await holder.goto('/');
  await importKnownKeys(locker);
  await generateKeys(holder);
  await lockNow(locker).click();
  await expectLockedAndWiped(locker);
  // A Notice title is rendered as "<icon> <title><sr-only colon>", so match the whole title element, not exact text.
  await expect(holder.locator('.notice-title').filter({ hasText: /Session locked:$/ })).toBeVisible();
  await expect(holder.locator('.notice-title').filter({ hasText: /Session locked after inactivity/ })).toHaveCount(0);
  // Suspended authority hides the meta-address (SellerKeys), but the sole copy stays loaded: it was not wiped, and the
  // encrypted-backup form that only renders for loaded keys is still offered.
  await expect(metaAddress(holder)).toHaveCount(0);
  await expect(holder.getByText(/Seller keys were wiped from memory/)).toHaveCount(0);
  await expect(holder.getByRole('heading', { name: 'Back up (encrypted)' })).toBeVisible();
  await expect(lockNow(holder)).toHaveCount(0);
  await expect(holder.getByText('These seller keys have no backup')).toBeVisible();
});

test('a tab that missed the request while frozen locks when it resumes', async ({ page }) => {
  await page.goto('/');
  await importKnownKeys(page);
  // Written in this page's own storage: no storage event reaches this page, as for a frozen tab.
  await page.evaluate((key) => { localStorage.setItem(key, 'request-while-frozen-01'); }, SIGNAL_KEY);
  await expect(metaAddress(page)).toBeVisible();
  await page.evaluate(() => { document.dispatchEvent(new Event('resume')); });
  await expectLockedAndWiped(page);
});

test('Lock now stays reachable outside the privacy mask and on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/');
  await importKnownKeys(page);
  await header(page).getByRole('switch', { name: 'Privacy mode' }).check();
  await expect(metaAddress(page)).toHaveCount(0);
  await expect(lockNow(page)).toBeVisible();
  const box = await lockNow(page).boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(360);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await lockNow(page).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText(/Seller keys were wiped from memory when GhostPay was locked/)).toBeVisible();
  await expect(lockNow(page)).toHaveCount(0);
});
