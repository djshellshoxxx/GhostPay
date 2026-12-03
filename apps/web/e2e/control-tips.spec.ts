import { expect, test, type Page } from '@playwright/test';
import { configureRpc, mockNetwork, stageVerifiedErc20Payment, type MockNetworkState } from './flowMocks';
import { generateKeys } from './helpers';

async function expectControlHelp(page: Page): Promise<void> {
  const selector = ['button', 'a[href]', 'input:not([type=hidden])', 'select', 'textarea', 'summary',
    'progress', 'output', 'video', '[tabindex="0"]', '[role="img"]', '[role="status"]', '[role="alert"]'].join(',');
  const missing = await page.locator(selector).evaluateAll((nodes) => nodes.filter((node) => {
    if (!node.getClientRects().length || node.closest('[hidden], [inert], [aria-hidden="true"], .sr-only')) return false;
    if (node.getAttribute('aria-description')?.trim()) return false;
    // Full profile only: the GhostID merchant-profile panel is an owner-stopped product (docs/ai/STOP_WORK_20261125.md), so it gets no tips.
    if (node.closest('details')?.querySelector(':scope > summary')?.textContent === 'Merchant profile') return false;
    return !(node.matches('.context-help-button') && document.getElementById(node.getAttribute('aria-describedby') ?? '')?.textContent?.trim());
  }).map((node) => node.tagName + ' ' + (node.getAttribute('type') ?? '') + ' ' + (node.getAttribute('class') ?? '')));
  expect(missing).toEqual([]);
}

test('beta routes and conditionally revealed controls carry instructions', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('button[data-view="home"]')).toBeVisible();
  test.skip(await page.locator('button[data-view="btc"]').count() > 0, 'Inventory covers the nine shipped beta routes.');
  await generateKeys(page);
  for (const view of ['home', 'seller', 'create', 'pay', 'scan', 'sweep', 'registry', 'settings', 'about']) {
    const link = page.locator(`button[data-view="${view}"]`);
    await link.click();
    await expect(link).toHaveAttribute('aria-current', 'page');
    await expectControlHelp(page);
    // Include controls rendered inside collapsed native disclosures.
    for (const summary of await page.locator('main details:not([open]) > summary:visible').all()) {
      await summary.evaluate((element) => { (element.parentElement as HTMLDetailsElement).open = true; });
    }
    await expectControlHelp(page);
  }
});

test('hover, keyboard focus and Escape explain actions without activating them', async ({ page }) => {
  await page.goto('/');
  const settings = page.locator('button[data-view="settings"]');
  const bubble = page.locator('.control-tip-bubble');
  await settings.hover();
  await expect(bubble).toHaveText(/Configure endpoints/);
  await expect(page.locator('[data-view="home"]')).toHaveAttribute('aria-current', 'page');
  await page.mouse.move(0, 0);
  // Programmatic focus (as a dialog does when it opens) must not raise a tip; keyboard navigation does.
  await settings.focus();
  await expect(bubble).toBeHidden();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(settings).toBeFocused();
  await expect(bubble).toBeVisible();
  // The tip closes first: an Escape that dismisses it must not reach handlers that cancel a dialog beneath it.
  await page.evaluate(() => {
    (window as unknown as { escapes: number }).escapes = 0;
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape') (window as unknown as { escapes: number }).escapes += 1; });
  });
  await settings.press('Escape');
  await expect(bubble).toBeHidden();
  expect(await page.evaluate(() => (window as unknown as { escapes: number }).escapes)).toBe(0);
  await settings.press('Escape');
  expect(await page.evaluate(() => (window as unknown as { escapes: number }).escapes)).toBe(1);
  await expect(settings).toBeFocused();
  await settings.press('Enter');
  await expect(settings).toHaveAttribute('aria-current', 'page');
});

test('a hover note never intercepts the click on the stacked field below it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 560 });
  await page.goto('/');
  await page.locator('button[data-view="settings"]').click();
  const first = page.locator('[aria-description*="shortest optional payment delay"]');
  await first.scrollIntoViewIfNeeded();
  await first.hover();
  const bubble = page.locator('.control-tip-bubble');
  await expect(bubble).toBeVisible();
  // Whatever lies under the middle of the bubble must receive the pointer, not the bubble itself.
  const box = await bubble.boundingBox();
  expect(box).not.toBeNull();
  const x = box!.x + box!.width / 2;
  const y = box!.y + box!.height / 2;
  expect(await page.evaluate(([px, py]) => document.elementFromPoint(px!, py!)?.closest('.control-tip-bubble') ?? null, [x, y])).toBeNull();
  const under = await page.evaluate(([px, py]) => document.elementFromPoint(px!, py!)?.tagName ?? '', [x, y]);
  expect(under).not.toBe('');
  await page.mouse.click(x, y);
  await expect(bubble).toBeHidden();
});

test.describe('inline help on touchscreens', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 680 } });
  test('explains a checkbox and a disabled action without changing form state', async ({ page }) => {
    await page.goto('/');
    await page.locator('[data-view="seller"]').tap();
    const details = page.locator('details').filter({ has: page.locator('input[type="file"]') }).first();
    await details.locator('summary').tap();
    const importButton = details.getByRole('button', { name: 'Use pasted text', exact: true });
    await expect(importButton).toBeDisabled();
    const input = details.locator('input[type="password"]');
    const privateText = 'synthetic-passphrase-value-for-help-test';
    await input.fill(privateText);
    const toggle = page.getByRole('switch', { name: 'Show control tips', exact: true });
    await toggle.tap();
    await expect(input).toHaveValue(privateText);
    await expect(importButton.locator('+ .control-tip-inline')).toHaveText(/Read and check the pasted text/);
    await expect(page.locator('.control-tip-inline').filter({ hasText: privateText })).toHaveCount(0);
    await expect(importButton).toBeDisabled();
    const privacy = page.getByRole('switch', { name: 'Privacy mode', exact: true });
    await privacy.locator('+ .control-tip-inline').tap();
    await expect(privacy).not.toBeChecked();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await toggle.tap();
    await expect(page.locator('.control-tip-inline')).toHaveCount(0);
    await expect(input).toHaveValue(privateText);
  });
});

test('explains both sweep radio choices before the seller selects a route or signs', async ({ page, context }) => {
  const state: MockNetworkState = {};
  await mockNetwork(context, state);
  await configureRpc(page);
  await page.goto('/');
  stageVerifiedErc20Payment(state, await generateKeys(page));
  await page.locator('[data-view="scan"]').click();
  await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  const sweep = page.getByRole('button', { name: 'Sweep this payment' });
  await expect(sweep).toBeVisible();
  await expectControlHelp(page);
  await sweep.click();
  const direct = page.getByRole('radio', { name: /Directly/ });
  const relay = page.getByRole('radio', { name: /Through the relayer/ });
  const selected = await direct.isChecked();
  await expect(direct).toHaveAccessibleDescription(/native coin to pay the network fee/);
  await expect(relay).toHaveAccessibleDescription(/quoted fee before signing/);
  await page.getByRole('switch', { name: 'Show control tips' }).check();
  await expect(direct.locator('+ .control-tip-inline')).toBeVisible();
  await expect(relay.locator('+ .control-tip-inline')).toBeVisible();
  expect(await direct.isChecked()).toBe(selected);
  expect(state.sent).toBeUndefined();
  await expectControlHelp(page);
});

test.describe('mobile viewport', () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

  test('control tips are reachable by touch without hover and the switch has a 44px target', async ({ page }) => {
    await page.goto('/');
    const toggle = page.getByRole('switch', { name: 'Show control tips' });
    const box = await toggle.locator('xpath=ancestor::div[contains(@class,"control-tips-switch")]//label').boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    await toggle.tap();
    await expect(toggle).toBeChecked();
    await expect(page.locator('.control-tip-inline:visible').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
});
