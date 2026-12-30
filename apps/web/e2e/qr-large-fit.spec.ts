import { expect, test } from '@playwright/test';

// Opening the large QR moves focus to Close, its last control. While the column was taller than a 1280x800 screen, the
// browser scrolled to Close and pushed the kind label off the top, and the brightness note's box was squeezed below its
// text. The code now gives up height instead, so the whole view fits.
test('large QR shows its kind label, note and Close without scrolling on a 1280x800 screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await page.getByRole('navigation').locator('button[data-view="settings"]').click();
  await page.getByRole('button', { name: 'Show settings QR', exact: true }).click();
  await page.locator('.qr-frame[data-qr-kind="device"]').getByRole('button', { name: 'Show larger', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const close = dialog.getByRole('button', { name: 'Close', exact: true });
  await expect(close).toBeFocused();

  expect(await dialog.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(dialog.locator('.qr-large-label')).toBeInViewport({ ratio: 1 });
  await expect(dialog.locator('.qr-note')).toBeInViewport({ ratio: 1 });
  await expect(close).toBeInViewport({ ratio: 1 });
  const squeezed = await dialog.evaluate((el) => [...el.children].filter((c) => c.scrollHeight > c.clientHeight + 1).map((c) => c.className));
  expect(squeezed).toEqual([]);

  // The code stays square and large enough to scan from a phone.
  const code = await dialog.locator('svg.qr-svg').boundingBox();
  expect(code?.width).toBeGreaterThanOrEqual(400);
  expect(Math.abs((code?.width ?? 0) - (code?.height ?? 1))).toBeLessThanOrEqual(1);
});
