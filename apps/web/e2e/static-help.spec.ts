import { MAX_PAYMENT_REQUEST_FILE_BYTES, PAYMENT_REQUEST_FILE_NAME } from '@ghostpay/invoice-schema';
import type { Request } from '@playwright/test';
import { auditAccessibility, retainAccessibilityAudit } from './accessibility-audit';
import { expect, test } from './no-real-dns';

test.afterEach(async ({ page }, info) => { await retainAccessibilityAudit(page, info); });

for (const guide of [
  { path: '/help.html', heading: 'Invoices, receipts and recovery', title: /GhostPay help/ },
  { path: '/privacy.html', heading: 'Privacy and local data', title: /GhostPay privacy/ },
]) {
  test(`${guide.path} keeps local assets and accessible content at mobile, tablet and desktop widths`, async ({ page }) => {
    const response = await page.goto(guide.path);
    expect(response?.ok()).toBe(true);
    await expect(page).toHaveTitle(guide.title);
    await expect(page.getByRole('heading', { level: 1, name: guide.heading, exact: true })).toBeVisible();
    expect(await page.locator('.brand img').evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    const stylesheets = page.locator('link[rel="stylesheet"]');
    await expect(stylesheets).toHaveCount(2);
    expect(await stylesheets.evaluateAll((links) => links.every((link) => (link as HTMLLinkElement).sheet !== null))).toBe(true);

    for (const viewport of [{ width: 375, height: 667 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport);
      const widths = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        content: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      }));
      expect(widths.content).toBeLessThanOrEqual(widths.viewport + 1);
      await auditAccessibility(page, `${guide.path}-${String(viewport.width)}px`);
    }
    const skip = page.locator('a.skip');
    await skip.focus();
    await expect(skip).toBeInViewport();
    await skip.press('Enter');
    await expect(page.getByRole('main')).toBeFocused();
  });
}

test.describe('help without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('the backup guide separates the master keys, signer and attempt history', async ({ page }) => {
    await page.goto('/help.html');
    const master = page.getByRole('row').filter({ hasText: 'Master stealth backup (Seller keys)' });
    await expect(master).toContainText('new invoice-signing key');
    await expect(master).toContainText('Keep the encrypted keystore');
    await expect(master).toContainText('Implemented');
    await expect(master.getByRole('cell').nth(0)).toContainText('Spending and viewing keys. Loading the file generates a new invoice-signing key');
    await expect(master.getByRole('cell').nth(1)).toContainText('Your previous invoice-signing key');
    await expect(master.getByRole('cell').nth(2)).toHaveText('Implemented both builds');
    const section = page.locator('#keys-backups').locator('..');
    await expect(section).toContainText('Recover from a file');
    await expect(section).toContainText('Only a seller keystore restores your original invoice-signing key');
    await expect(section).toContainText('A public payment record needs no passphrase');
    await expect(section).toContainText('tools/offline-recovery/README.md');
    await expect(section).toContainText('tools/payment-journal-reader/README.md');
    await expect(section).toContainText('Restore the file in Pay');
    await expect(section).toContainText('keep both copies');
    await expect(section).toContainText('only when a verified external copy exists');
    await expect(section).toContainText('A saved browser vault is not an external backup');
    await page.getByRole('link', { name: 'how idle lock protects your only copy' }).press('Enter');
    await expect(page.locator('#idle-lock')).toBeFocused();
    await expect(page.locator('#idle-lock')).toContainText('keys stay in memory for recovery');
    await expect(page.locator('#idle-lock')).toContainText('Without a verified external copy, your keys stay in memory for recovery');
  });

  test('the Pay file guide matches the request picker and file limit', async ({ page }) => {
    await page.goto('/help.html');
    const requestFile = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Payment request (Pay)' }) });
    await expect(requestFile).toContainText('Scan an invoice QR or open a request file');
    await expect(requestFile).toContainText('Payment request file');
    await expect(requestFile).toContainText(`${PAYMENT_REQUEST_FILE_NAME} (up to ${String(MAX_PAYMENT_REQUEST_FILE_BYTES / 1024)} KiB)`);
    await expect(requestFile).toContainText('Open request file');
    await expect(requestFile).toContainText('does not connect a wallet or submit a payment');
  });

  test('walkthrough and privacy summary links focus their destinations with the keyboard', async ({ page }) => {
    await page.goto('/help.html');
    const walkthrough = page.getByRole('region', { name: '1. How a payment works', exact: true });
    for (const [label, target] of [
      ['Keys and backups', 'keys-backups'],
      ['wallet connection steps', 'wallet'],
      ['What counts as evidence', 'evidence'],
    ] as const) {
      await walkthrough.getByRole('link', { name: label, exact: true }).press('Enter');
      await expect(page.locator(`#${target}`)).toBeFocused();
    }

    await page.goto('/privacy.html');
    const topics = page.getByRole('navigation', { name: 'Privacy topics', exact: true });
    for (const label of ['What stays in this browser', 'Who receives requests', 'Links, QR codes and backups']) {
      await topics.getByRole('link', { name: label, exact: true }).press('Enter');
      await expect(page.getByRole('heading', { name: label, exact: true })).toBeFocused();
    }
  });

  test('the seller can reach sweep and retry guidance without scripts', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/help.html');
    const link = page.getByRole('region', { name: 'Seller', exact: true }).getByRole('link', { name: 'direct sweep' });
    await link.focus();
    await link.press('Enter');
    const heading = page.getByRole('heading', { name: 'Move a received payment' });
    await expect(heading).toBeInViewport();
    const steps = page.getByRole('region', { name: 'Move a received payment' });
    await expect(steps).toContainText('native coin at the one-time address');
    await expect(steps).toContainText('An unknown outcome');
    await expect(steps).toContainText('Check every recorded hash');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });

  for (const path of ['/help.html', '/privacy.html']) {
    test(`${path} returns keyboard focus to the heading from the footer`, async ({ page }) => {
      await page.goto(path);
      const guide = page.getByRole('main');
      await expect(guide).toContainText('Never send the key to the original payer.');
      await expect(guide).toContainText('recover your master spending key without your viewing key');
      if (path === '/privacy.html') {
        await expect(guide).toContainText('direct sweep attempt record can survive a browser restart');
        await expect(guide).not.toContainText('ends with the tab session');
      }
      const backToTop = page.getByRole('contentinfo').getByRole('link', { name: 'Back to top', exact: true });
      await backToTop.press('Enter');
      const heading = page.getByRole('heading', { level: 1 });
      await expect(heading).toBeFocused();
      await expect(heading).toBeInViewport();
      await page.keyboard.press('Tab');
      await expect(page.getByRole('navigation', { name: 'Site' }).getByRole('link', { name: 'Open app', exact: true })).toBeFocused();
    });
  }

  test('the no-JavaScript entry links to usable local help and privacy pages', async ({ page }) => {
    await page.goto('/');
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Skip to main content', exact: true });
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('main')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('main').getByRole('link', { name: 'help guide', exact: true })).toBeFocused();
    await expect(page.getByRole('heading', { name: 'This app needs JavaScript', exact: true })).toBeVisible();
    await page.getByRole('navigation', { name: 'Help without JavaScript' }).getByRole('link', { name: /^Help:/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Invoices, receipts and recovery', exact: true })).toBeVisible();
    await page.getByRole('navigation', { name: 'Site' }).getByRole('link', { name: 'Privacy', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Privacy and local data', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'What stays in this browser', exact: true })).toBeVisible();
  });
});

for (const javaScriptEnabled of [true, false]) {
  test.describe(`CDL navigation with JavaScript ${javaScriptEnabled ? 'enabled' : 'disabled'}`, () => {
    test.use({ javaScriptEnabled });

    test('keeps the app open and contacts CDL only after explicit guide navigation', async ({ context, page, baseURL }) => {
      if (baseURL === undefined) throw new Error('The CDL navigation test requires a local baseURL');
      const origin = new URL(baseURL).origin;
      const destination = 'https://djshellshoxxx.github.io/circuitdriftlabs/';
      const external: Request[] = [];
      await context.route('**/*', async (route) => {
        const request = route.request();
        if (new URL(request.url()).origin === origin) await route.continue();
        else {
          external.push(request);
          if (request.isNavigationRequest() && request.url() === destination) {
            // Observe the outbound request without contacting the real CDL website.
            await route.fulfill({
              status: 200,
              contentType: 'text/html',
              body: '<!doctype html><html><head><title>Local CDL navigation fixture</title><link rel="icon" href="data:,"></head><body>CDL destination fixture</body></html>',
            });
          } else await route.abort();
        }
      });

      await page.goto('/?cdl-local-marker=1#cdl-local-fragment');
      const appURL = page.url();
      // One page footer in both modes: the shared app footer, or the script-free fallback inside <noscript>.
      await expect(page.getByRole('contentinfo')).toHaveCount(1);
      const brand = page.getByRole('contentinfo').getByRole('link', { name: 'Circuit Drift Labs (opens in a new tab)', exact: true });
      await expect(brand).toBeVisible();
      // With JavaScript the footer is rendered after load, so the local logo may still be decoding here.
      await expect.poll(() => brand.locator('img').evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await page.waitForLoadState('networkidle');
      expect(external).toEqual([]);

      const opened = context.waitForEvent('page');
      await brand.click();
      const guide = await opened;
      await expect(guide).toHaveURL(new URL('./help.html#circuit-drift-labs', appURL).href);
      await expect(guide.getByRole('heading', { level: 3, name: 'Circuit Drift Labs', exact: true })).toBeVisible();
      await expect(guide.locator('script')).toHaveCount(0);
      expect(await guide.evaluate(() => window.opener === null)).toBe(true);
      await guide.waitForLoadState('networkidle');
      await expect(page).toHaveURL(appURL);
      expect(external).toEqual([]);

      await guide.getByRole('link', { name: 'Visit Circuit Drift Labs', exact: true }).click();
      await expect(guide).toHaveURL(destination);
      await expect(guide).toHaveTitle('Local CDL navigation fixture');
      expect(external).toHaveLength(1);
      const request = external[0];
      if (request === undefined) throw new Error('The deliberate CDL navigation was not observed');
      expect(request.isNavigationRequest()).toBe(true);
      expect(request.resourceType()).toBe('document');
      expect(request.method()).toBe('GET');
      expect(request.url()).toBe(destination);
      expect(new URL(request.url()).search).toBe('');
      expect(new URL(request.url()).hash).toBe('');
      expect(request.postData()).toBeNull();
      expect((await request.allHeaders())['referer']).toBeUndefined();
      await expect(page).toHaveURL(appURL);
      await guide.close();
    });
  });
}

test.describe('help guide coverage', () => {
  test('the guide covers every required topic and has no inline styles or scripts', async ({ page }) => {
    await page.goto('/help.html');
    for (const heading of [
      'Start here (plain language)',
      'How a payment works',
      'Keys and backups',
      'Connect a wallet',
      'Create an invoice',
      'Pay an invoice',
      'What counts as evidence',
      'Receipts and QR codes',
      'RPC and network configuration',
      'Privacy in brief',
      'Merchant guidance',
      'Contextual help in the app',
      'Technical glossary',
      'Accessibility and layout',
    ]) {
      // Numbered headings ("1. How a payment works") match as substrings.
      await expect(page.getByRole('heading', { name: heading })).toBeVisible();
    }
    await expect(page.locator('[style]')).toHaveCount(0);
    await expect(page.locator('script')).toHaveCount(0);
    await expect(page.locator('.flow-lanes .flow > li')).toHaveCount(10);
  });

  test('merchant help preserves ordinary reconciliation without promising excluded products', async ({ page }) => {
    await page.goto('/help.html');
    const merchant = page.getByRole('table', { name: 'Merchant capabilities and their status' });
    for (const [name, notes] of [
      ['Aggregate merchant dashboard (totals and records)', 'Archived indefinitely; ordinary invoice status and reconciliation remain available'],
      ['Subscriptions and installments', 'Outside the browser payment and recovery scope'],
      ['Point-of-sale terminal and NFC', 'Terminal product archived; ordinary invoice QR exchange remains available'],
    ] as const) {
      const row = merchant.getByRole('row').filter({
        has: page.getByRole('rowheader', { name, exact: true }),
      });
      await expect(row).toHaveCount(1);
      await expect(row).toBeVisible();
      await expect(row.getByRole('cell').first()).toHaveText('Unsupported beta and v1.0');
      await expect(row.getByRole('cell').last()).toHaveText(notes);
    }
    const ledger = merchant.getByRole('row').filter({
      has: page.getByRole('rowheader', { name: 'Per-invoice payment summary in the scan ledger', exact: true }),
    });
    await expect(ledger.getByRole('cell').first()).toHaveText('Implemented Both builds');
    await expect(page.getByText('Keep aggregate bookkeeping outside the app.', { exact: false })).toContainText('excluded products have no scheduled restart.');
  });

  test('the privacy matrix uses only the status labels defined by the guide legend', async ({ page }) => {
    await page.goto('/help.html');
    const legend = (await page.locator('.legend .status').allTextContents()).map((s) => s.trim()).sort();
    expect(legend).toEqual(['Experimental', 'Implemented', 'Planned', 'Unsupported']);
    await page.goto('/privacy.html');
    await expect(page.getByRole('table', { name: 'What each feature stores, exposes and leaves unprotected' })).toBeVisible();
    const used = new Set((await page.locator('.matrix .status').allTextContents()).map((s) => s.trim()));
    expect(used.size).toBeGreaterThan(1);
    for (const status of used) expect(legend).toContain(status);
  });
});

test.describe('static privacy guidance', () => {
  test.use({ javaScriptEnabled: false });

  test('the privacy page explains when idle lock keeps the seller keys loaded', async ({ page }) => {
    await page.goto('/privacy.html');
    const keys = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /Generate a seller key set/ }) });
    await expect(keys).toContainText('only when a verified external copy exists');
    await expect(keys).toContainText('A saved browser vault does not count');
    await expect(keys).toContainText('Otherwise the keys stay loaded and protected operations are locked');

    const local = page.getByRole('region', { name: 'What stays in this browser', exact: true }).getByRole('listitem').filter({ hasText: 'Seller private keys' });
    await expect(local).toContainText('all three keys imported, or a downloaded keystore you verified');
    await expect(local).toContainText('A saved browser vault is not an external backup');
    await expect(local).toContainText('Without a verified external copy, the keys stay loaded and protected operations are locked');
    await expect(local).toContainText('Closing the tab then loses the copy in memory');
  });
});
