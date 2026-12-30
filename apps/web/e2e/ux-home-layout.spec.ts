import { expect, test, type Page } from '@playwright/test';
import { auditAccessibility, retainAccessibilityAudit } from './accessibility-audit';
import { generateKeys } from './helpers';

/*
 * Design-system qualification for the shell and the Home task hub (docs/ux/DESIGN_SYSTEM.md#qualification).
 * These tests use Chromium viewport emulation and automated axe checks. Physical devices and assistive technology need separate review.
 */
const WIDTHS = [320, 375, 390, 768, 1024, 1440, 1920] as const;
// CI runs both build profiles. The lean (Pages) shell has 9 destinations; the full shell adds the BTC, Solana and TRON
// views and a merchant-profile prelude in <main>, so its header is taller and only the lean geometry has fixed budgets.
const LEAN = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] === 'lean';
const THEMES = ['dark', 'light'] as const;
test.setTimeout(180_000);

async function openHome(page: Page, theme: typeof THEMES[number], width: number): Promise<void> {
  await page.setViewportSize({ width, height: width < 768 ? 800 : 1000 });
  await page.addInitScript((th) => { localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ theme: th })); }, theme);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 2, name: 'What do you want to do?' })).toBeVisible();
}

async function layout(page: Page): Promise<{ readonly viewport: number; readonly page: number; readonly headingTop: number; readonly navRows: number; readonly navHeight: number; readonly smallTargets: string[] }> {
  return page.evaluate(() => {
    const viewport = document.documentElement.clientWidth;
    const navButtons = [...document.querySelectorAll<HTMLElement>('nav .nav-btn')];
    const rows = new Set(navButtons.map((b) => Math.round(b.getBoundingClientRect().top)));
    // Every visible shell and Home control meets the 44px target used by the design system (WCAG 2.5.8 asks for 24).
    const controls = [...document.querySelectorAll<HTMLElement>('header button, header input, main button, main summary')]
      .filter((e) => e.checkVisibility())
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ e, r }) => !e.classList.contains('link-btn') && r.height < 44 && !(e instanceof HTMLInputElement && e.type === 'checkbox' && r.height >= 22))
      .map(({ e, r }) => `${e.tagName}.${e.className}:${(e.textContent ?? '').trim().slice(0, 24)}:${String(Math.round(r.height))}`);
    return {
      viewport,
      page: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      headingTop: Math.round(document.querySelector('main h2')?.getBoundingClientRect().top ?? -1),
      navRows: rows.size,
      navHeight: Math.round(document.querySelector('nav .nav')?.getBoundingClientRect().height ?? -1),
      smallTargets: controls,
    };
  });
}

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    test(`Home reflows without page scrolling at ${String(width)}px (${theme})`, async ({ page }) => {
      await openHome(page, theme, width);
      const m = await layout(page);
      expect(m.viewport).toBe(width);
      expect(m.page, 'horizontal page scrolling').toBeLessThanOrEqual(width + 1);
      expect(m.smallTargets, 'controls under the 44px target').toEqual([]);
      // Navigation never hides a destination; small screens use three columns so content starts sooner.
      const destinations = await page.getByRole('navigation', { name: 'Main' }).getByRole('button').count();
      if (LEAN) expect(destinations).toBe(9);
      else expect(destinations).toBeGreaterThanOrEqual(12);
      const gridRows = Math.ceil(destinations / 3);
      if (width < 640) expect(m.navRows, 'compact three-column grid on small screens').toBe(gridRows);
      // Every lean grid row stays one 44px target tall, two-line labels included (4px row gap).
      if (LEAN && width < 640) expect(m.navHeight, 'compact grid height').toBeLessThanOrEqual(gridRows * 44 + (gridRows - 1) * 4);
      // Wide screens use a wrapping row, never the phone grid. The lean nav needs at most 862 of 960 px (DejaVu Sans, the
      // Linux default on CI runners; 823 with Inter), so it keeps one row; the full shell's extra views may take two.
      if (width >= 1024) expect(m.navRows, 'desktop navigation rows').toBeLessThanOrEqual(LEAN ? 1 : 2);
      // Before this design system the lean Home heading started at 552px (320px wide) and 289px (desktop).
      if (LEAN) expect(m.headingTop, 'task hub heading position').toBeLessThan(width < 640 ? 520 : 340);
    });
  }

  test(`Home and the setup states pass axe at 320 and 1440px (${theme})`, async ({ page }, info) => {
    for (const width of [320, 1440]) {
      await openHome(page, theme, width);
      await auditAccessibility(page, `home-${theme}-${String(width)}-no-keys`);
    }
    await generateKeys(page);
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Home', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Your payment keys' })).toContainText('Backup required');
    await auditAccessibility(page, `home-${theme}-1440-backup-required`);
    await page.getByRole('main').locator('summary', { hasText: 'Fee recipient and contract addresses by network' }).click();
    await auditAccessibility(page, `home-${theme}-1440-disclosures-open`);
    await retainAccessibilityAudit(page, info);
  });
}

test('keyboard reaches the Home tasks in reading order and moves focus to the new view', async ({ page }) => {
  await openHome(page, 'dark', 1440);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  await page.keyboard.press('Tab');
  if (!LEAN) {
    // The full shell's merchant-profile disclosure precedes the view in <main>.
    await expect(page.getByRole('main').locator('summary').first()).toBeFocused();
    await page.keyboard.press('Tab');
  }
  await expect(page.getByRole('button', { name: 'Set up payment keys' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('main').getByRole('button', { name: 'Pay an invoice' })).toBeFocused();
  // A visible focus indicator: the theme focus colour at 3px.
  const outline = await page.getByRole('main').getByRole('button', { name: 'Pay an invoice' }).evaluate((e) => getComputedStyle(e).outlineWidth);
  expect(outline).toBe('3px');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 2, name: 'Pay an invoice' })).toBeVisible();
  await expect(page.getByRole('main')).toBeFocused();
});

test('reduced motion removes transitions and the pressed offset', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openHome(page, 'dark', 1024);
  const durations = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.btn, .nav-btn, summary')]
    .flatMap((e) => [getComputedStyle(e).transitionDuration, ...(e.tagName === 'SUMMARY' ? [getComputedStyle(e, '::before').transitionDuration] : [])]));
  expect(durations.length).toBeGreaterThan(0);
  expect(new Set(durations)).toEqual(new Set(['0s']));
});

test('scheme colours survive the build, chevrons add nothing to names and the testnet badge is in the banner', async ({ page }) => {
  // Remove button hover fade timing flake (notably in WebKit) without altering the computed light-dark() colour tokens.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openHome(page, 'light', 1024);
  const badge = page.getByRole('banner').getByText('Testnet only', { exact: true });
  await expect(badge).toBeVisible();
  // Scheme colours must survive the production CSS build (a bundled light-dark() once resolved to nothing).
  await expect.poll(() => badge.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgb(255, 244, 214)');
  const primary = page.getByRole('main').getByRole('button', { name: 'Set up payment keys' });
  await primary.hover();
  await expect.poll(() => primary.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgb(0, 74, 93)');
  const names = await page.evaluate(() => [...document.querySelectorAll('main summary')].map((s) => getComputedStyle(s, '::before').content));
  expect(new Set(names)).toEqual(new Set(['""']));
  // The chevron uses physical right and bottom borders, so the same rotations point the right way in RTL.
  await page.evaluate(() => { document.documentElement.setAttribute('dir', 'rtl'); });
  const rtl = await page.evaluate(() => {
    const s = getComputedStyle(document.querySelector('main summary') as Element, '::before');
    return { right: s.borderRightWidth, left: s.borderLeftWidth, bottom: s.borderBottomWidth };
  });
  expect(rtl).toEqual({ right: '2px', left: '0px', bottom: '2px' });
});
