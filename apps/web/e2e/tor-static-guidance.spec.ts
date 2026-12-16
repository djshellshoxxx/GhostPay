import { expect, test } from './no-real-dns';

// Chromium with JavaScript switched off. This is NOT Tor Browser evidence: it shows the static pages are linked
// and readable without script, which is what Tor Browser's Safest level leaves available. Native Tor Browser
// behaviour is qualified separately.
test.describe('Tor Browser guidance without JavaScript (Chromium, not Tor evidence)', () => {
  test.use({ javaScriptEnabled: false });

  test('the no-JavaScript entry reaches the Tor Browser section of the help guide', async ({ page }) => {
    await page.goto('/');
    // A regular expression on purpose: with a plain string, Playwright's text engine skips <noscript> content, which is
    // all that exists here with JavaScript off (found by running the string form: 0 matches against 1 for the pattern).
    await expect(page.getByText(/Safest level, JavaScript is off by default/)).toBeVisible();
    await page.getByRole('navigation', { name: 'Help without JavaScript' }).getByRole('link', { name: /^Tor Browser:/ }).click();
    await expect(page).toHaveURL(/\/help\.html#tor-browser$/);
    await expect(page.getByRole('heading', { level: 3, name: 'Using GhostPay in Tor Browser', exact: true })).toBeVisible();
    await expect(page.getByRole('table', { name: 'What to expect at each Tor Browser security level' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'recover-stealth-payment-keys.md' })).toBeVisible();
  });

  test('the privacy page states the shared origin and where the sweep record lives', async ({ page }) => {
    await page.goto('/privacy.html#shared-origin');
    await expect(page.getByRole('heading', { level: 2, name: 'Shared web origin on GitHub Pages', exact: true })).toBeVisible();
    const sweepRow = page.getByRole('row', { name: /^Sweep, direct/ });
    await expect(sweepRow).toContainText('localStorage');
    await expect(sweepRow).not.toContainText('ends with the tab session');
  });
});
