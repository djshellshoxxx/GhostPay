import { expect, test, type Page } from '@playwright/test';
import { auditAccessibility, retainAccessibilityAudit } from './accessibility-audit';
import { generateKeys } from './helpers';
import { installSweepNetwork, SWEEP_RPC } from './sweep-network';

const ROUTES = [
  'Home', 'Seller keys', 'Create invoice', 'Pay', 'Scan and receive',
  'Sweep', 'Public registry', 'Settings', 'About and privacy',
] as const;

test.setTimeout(180_000);

test.beforeEach(async ({ context, page }) => {
  await installSweepNetwork(context, page, 'success');
  await page.addInitScript((rpc) => {
    localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
  }, SWEEP_RPC);
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Skip to content', exact: true })).toBeAttached();
});

test.afterEach(async ({ page }, info) => {
  await retainAccessibilityAudit(page, info);
});

async function openByKeyboard(page: Page, route: (typeof ROUTES)[number]) {
  const nav = page.getByRole('navigation', { name: 'Main' });
  const target = nav.getByRole('button', { name: route, exact: true });
  const wasCurrent = await target.getAttribute('aria-current') === 'page';
  await target.focus();
  await expect(target).toBeFocused();
  await target.press('Enter');
  await expect(target).toHaveAttribute('aria-current', 'page');
  await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
  if (!wasCurrent) await expect(page.getByRole('main')).toBeFocused();
  await expect(page.getByRole('main').getByRole('heading', { level: 2 })).toBeVisible();
}

async function assertVisibleFormControlsNamed(page: Page, label: string): Promise<void> {
  const unlabeled = await page.locator('main').evaluate((main) => {
    const inputs = [...main.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      'input:not([type="hidden"]), select, textarea',
    )];
    return inputs.flatMap((input, index) => {
      if (!input.checkVisibility() || input.disabled) return [];
      const labelIds = (input.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
      const referenced = labelIds
        .map((id) => input.ownerDocument.getElementById(id)?.textContent?.trim() ?? '')
        .join(' ').trim();
      const named = Boolean(
        input.getAttribute('aria-label')?.trim()
        || referenced
        || [...input.labels ?? []].some((el) => Boolean(el.textContent?.trim()))
        || (input instanceof HTMLInputElement && input.type === 'image' && input.alt.trim()),
      );
      // Do not retain input values, text, addresses, labels, or other private data.
      return named ? [] : [`${input.tagName.toLowerCase()}:${index}`];
    });
  });
  expect(unlabeled, `${label}: visible enabled form controls require an accessible label`).toEqual([]);
}

test('QA-A11Y: every supported route exposes named visible form controls', async ({ page }) => {
  for (const route of ROUTES) {
    await openByKeyboard(page, route);
    await assertVisibleFormControlsNamed(page, route);
    await auditAccessibility(page, `targeted-form-labels-${route}`);
    if (route === 'Seller keys') {
      await generateKeys(page);
      await assertVisibleFormControlsNamed(page, `${route} (unlocked)`);
      await auditAccessibility(page, `targeted-form-labels-${route}-unlocked`);
    }
  }
});

test('QA-A11Y: keyboard navigation leaves one current route and no positive tab stops', async ({ page }) => {
  await generateKeys(page);
  for (const route of ROUTES) {
    await openByKeyboard(page, route);
    const positiveTabStops = await page.locator('main').evaluate((main) =>
      [...main.querySelectorAll<HTMLElement>('[tabindex]')]
        .filter((el) => el.checkVisibility() && el.tabIndex > 0)
        .map((el, index) => `${el.tagName.toLowerCase()}:${index}`),
    );
    expect(positiveTabStops, `${route}: positive tabindex reorders keyboard navigation`).toEqual([]);
  }
});

test('QA-A11Y: accessible error announcements do not expose payment actions', async ({ page }) => {
  await generateKeys(page);
  await openByKeyboard(page, 'Scan and receive');
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block', { exact: true }).fill('not-a-block');
  await page.getByRole('button', { name: 'Start scan', exact: true }).click();
  const scan = page.getByRole('region', { name: 'Scan and receive', exact: true });
  await expect(scan.getByRole('alert')).toContainText('Enter the block number to start scanning from.');
  await expect(scan.getByRole('button', { name: 'Sweep this payment', exact: true })).toHaveCount(0);
  await auditAccessibility(page, 'targeted-invalid-scan-alert');
});
