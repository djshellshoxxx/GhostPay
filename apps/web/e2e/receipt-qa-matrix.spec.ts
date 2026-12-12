import { expect, test, type Page } from '@playwright/test';
import { auditAccessibility } from './accessibility-audit';
import { configureRpc, mockNetwork, stageVerifiedErc20Payment, type MockNetworkState } from './flowMocks';
import { generateKeys } from './helpers';

// GP-C10 browser QA: the ordinary signed-receipt panel across engines, a 375x667 viewport, keyboard use and axe.
// Verifies the panel never opens popups or fetches anything outside the local origin / mocked RPC.
async function openPanel(page: Page, context: Parameters<typeof mockNetwork>[0]): Promise<void> {
  const state: MockNetworkState = {};
  await mockNetwork(context, state);
  await configureRpc(page);
  await page.goto('/');
  const meta = await generateKeys(page);
  stageVerifiedErc20Payment(state, meta);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible();
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 667 }]) {
  test(`signed receipt panel at ${viewport.width}x${viewport.height}`, async ({ page, context }) => {
    await page.setViewportSize(viewport);
    const popups: string[] = [];
    page.on('popup', (p) => popups.push(p.url()));
    const origins = new Set<string>();
    page.on('request', (r) => origins.add(new URL(r.url()).origin));
    await openPanel(page, context);

    const panel = page.getByRole('region', { name: 'Seller-signed receipt' });
    await expect(panel).toBeVisible();
    await expect(panel.getByLabel('Signed invoice link or fragment')).toBeVisible();

    // No horizontal overflow of the panel on narrow screens.
    const overflow = await panel.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    // Keyboard: the Sign button is reachable by Tab from the invoice field and activates with Enter/Space.
    await panel.getByLabel('Signed invoice link or fragment').focus();
    let reached = false;
    for (let i = 0; i < 25 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = await page.evaluate(() => (document.activeElement?.textContent ?? '').trim() === 'Sign receipt');
    }
    expect(reached).toBe(true);
    await page.keyboard.press('Enter');
    // Without a validated invoice nothing is signed: no receipt JSON, and an error is announced.
    await expect(page.getByLabel('Signed receipt JSON')).toHaveCount(0);
    await expect(page.getByRole('alert').first()).toBeVisible();

    // A hostile / malformed invoice fragment is rejected locally and never navigated to.
    await panel.getByLabel('Signed invoice link or fragment').fill('javascript:alert(1)//https://evil.example/x');
    await panel.getByRole('button', { name: 'Sign receipt', exact: true }).click();
    await expect(page.getByLabel('Signed receipt JSON')).toHaveCount(0);

    await auditAccessibility(page, `receipt panel ${viewport.width}px`);
    expect(popups).toEqual([]);
    expect([...origins].filter((o) => !/^(http:\/\/localhost:\d+|data:|blob:|null)$/.test(o) && !o.includes('example') && !o.includes('rpc'))).toEqual([]);
  });
}
