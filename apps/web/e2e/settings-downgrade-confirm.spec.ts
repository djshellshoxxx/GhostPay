import { expect, test, type Page } from '@playwright/test';
import { mockNetwork } from './flowMocks';

// Shared core (AGENTS.md): qualified privacy settings with no silent downgrades. Runs under both build profiles:
//   GHOSTPAY_LOCAL_BUILD_PROFILE=lean npx playwright test e2e/settings-downgrade-confirm.spec.ts --project=desktop
// A direct Settings save that lowers a protection names what changes and saves only after an explicit confirmation,
// by mouse or keyboard; Cancel (the default focus) and Escape keep the saved value.
const PROFILE = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] ?? 'full';
const SETTINGS = 'ghostpay.settings.v1';
const SCAN_PRIVACY = 'ghostpay.scanPrivacy.v1';
const URL = 'https://rpc.e2e.test/v1';
const CONFIRM_TITLE = 'Confirm weaker privacy settings';

const stored = (page: Page, key: string): Promise<string | null> => page.evaluate((k) => window.localStorage.getItem(k), key);

async function openSettings(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Settings' }).click();
}

test(`keyboard only: unticking a session-only RPC is asked, Enter on the default focus cancels, an explicit confirm saves (${PROFILE})`, async ({ page, context }) => {
  await mockNetwork(context, {});
  await openSettings(page);
  const field = page.getByLabel('Base Sepolia RPC URL', { exact: true });
  const tick = page.getByLabel(/Keep the Base Sepolia endpoint for this session only/);
  await field.fill(URL);
  await tick.check();
  await field.press('Enter');
  await expect(page.getByText('Settings saved.', { exact: true })).toBeVisible();
  const before = await stored(page, SETTINGS);
  expect(before ?? '').not.toContain('rpc.e2e.test');

  await tick.focus();
  await page.keyboard.press('Space');
  await expect(tick).not.toBeChecked();
  await field.press('Enter');
  const dialog = page.getByRole('alertdialog', { name: CONFIRM_TITLE });
  await expect(dialog).toContainText('The Base Sepolia endpoint would be saved to this browser instead of kept for this session only.');
  const cancel = dialog.getByRole('button', { name: 'Cancel and keep the current settings' });
  await expect(cancel).toBeFocused();
  // Submitting again from the field while asking never saves.
  await field.press('Enter');
  expect(await stored(page, SETTINGS)).toBe(before);
  await cancel.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(tick).toBeChecked();
  expect(await stored(page, SETTINGS)).toBe(before);

  await tick.focus();
  await page.keyboard.press('Space');
  await field.press('Enter');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Save the weaker settings' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Settings saved.', { exact: true })).toBeVisible();
  expect(await stored(page, SETTINGS) ?? '').toContain('rpc.e2e.test');
});

test(`scan privacy: Tor Browser to Direct is asked, Escape keeps the saved transport, nothing is stored (${PROFILE})`, async ({ page, context }) => {
  await mockNetwork(context, {});
  await page.addInitScript((key: string) => {
    if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, JSON.stringify({ transport: 'tor-browser', requireProxy: true }));
  }, SCAN_PRIVACY);
  await openSettings(page);
  const before = await stored(page, SCAN_PRIVACY);
  const transport = page.getByLabel('Scan transport', { exact: true });
  await expect(transport).toHaveValue('tor-browser');
  await transport.selectOption('direct');
  await page.getByLabel(/Require the private path/).uncheck();
  await page.getByRole('button', { name: 'Save scan privacy', exact: true }).click();
  const dialog = page.getByRole('alertdialog', { name: CONFIRM_TITLE });
  await expect(dialog.getByRole('listitem')).toHaveText([
    'Scan transport: from Tor Browser (you run it) to Direct. Scan providers would see your IP address.',
    'Require the private path: off. A scan could contact providers directly instead of being blocked.',
  ]);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(transport).toHaveValue('tor-browser');
  await expect(page.getByLabel(/Require the private path/)).toBeChecked();
  expect(await stored(page, SCAN_PRIVACY)).toBe(before);
  await expect(page.getByText('Nothing was saved. The lowered options show their saved values again.', { exact: true })).toBeVisible();
});
