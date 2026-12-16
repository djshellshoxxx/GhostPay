import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { auditAccessibility, retainAccessibilityAudit } from './accessibility-audit';

/*
 * Code splitting for mobile LCP (src/viewLoader.tsx, src/shellViews.tsx; docs/ux/QUALIFICATION.md). Home ships in the
 * entry script; the other core views arrive with same-origin dynamic import() right after start. These checks run the
 * production build in Chromium: the entry stays small, every visit requests the same view files in the same waves
 * whatever the URL, loaded views keep working offline, and a view whose file fails offers "Try again".
 */
const LEAN = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] === 'lean';
const NAV = ['Seller keys', 'Create invoice', 'Pay', 'Scan and receive', 'Sweep', 'Public registry', 'Settings', 'About and privacy'] as const;
const VIEW_CHUNK = /\/assets\/(Pay|SellerKeys|CreateInvoice|Scan|Sweep|RegistryView|Settings|About)-[^/]+\.js$/;
const PAY_CHUNK = /\/assets\/Pay-[^/]+\.js$/;
// Lean (the Pages build) measured 1,007,173 B before this check was written; the budget leaves room for small changes
// and fails if a core view is pulled back into the entry (each adds 20 to 90 kB).
const LEAN_INITIAL_JS_BUDGET = 1_100_000;

async function initialScripts(request: APIRequestContext): Promise<string[]> {
  const html = await (await request.get('/')).text();
  return [...html.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="\.\/(assets\/[^"]+\.js)"/g)].map((m) => `/${m[1] ?? ''}`);
}

/** Every script file one visit requests, split at the moment the Pay view's file finished downloading. */
async function visitScripts(page: Page, url: string): Promise<{ readonly beforePay: string[]; readonly all: string[] }> {
  const all: string[] = [];
  let payDone = false;
  const beforePay: string[] = [];
  page.on('request', (r) => {
    if (r.resourceType() !== 'script') return;
    const path = new URL(r.url()).pathname;
    all.push(path);
    if (!payDone) beforePay.push(path);
  });
  page.on('requestfinished', (r) => { if (PAY_CHUNK.test(new URL(r.url()).pathname)) payDone = true; });
  await page.goto(url);
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect.poll(() => payDone).toBe(true);
  return { beforePay, all: [...new Set(all)].sort() };
}

test('the entry carries Home but no other core view', async ({ request }) => {
  const initial = await initialScripts(request);
  expect(initial.length).toBeGreaterThan(0);
  expect(initial.filter((path) => VIEW_CHUNK.test(path))).toEqual([]);
  let bytes = 0;
  for (const path of initial) bytes += (await (await request.get(path)).body()).byteLength;
  console.log(`GHOSTPAY_INITIAL_JS ${LEAN ? 'lean' : 'full'} ${String(bytes)} B in ${String(initial.length)} files`);
  if (LEAN) expect(bytes).toBeLessThanOrEqual(LEAN_INITIAL_JS_BUDGET);
});

test('Home and an invoice link request the same view files, Pay alone first', async ({ browser }) => {
  const visits = [];
  for (const url of ['/', '/#gpi=v1.x']) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    visits.push(await visitScripts(page, url));
    await context.close();
  }
  const [home, invoice] = visits;
  for (const visit of [home, invoice]) {
    expect(visit?.beforePay.filter((path) => VIEW_CHUNK.test(path) && !PAY_CHUNK.test(path))).toEqual([]);
    // Full also imports Seller keys statically from the policy view, so its code stays in a shared initial file there.
    expect(visit?.all.filter((path) => VIEW_CHUNK.test(path)).length).toBe(LEAN ? 8 : 7);
  }
  expect(invoice?.all.filter((path) => VIEW_CHUNK.test(path))).toEqual(home?.all.filter((path) => VIEW_CHUNK.test(path)));
});

test('every core view opens offline once the views have loaded', async ({ context, page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 2, name: 'What do you want to do?' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  await context.setOffline(true);
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const name of NAV) {
    await nav.getByRole('button', { name, exact: true }).click();
    await expect(nav.getByRole('button', { name, exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('main h2').first()).toBeVisible();
    await expect(page.getByText('Loading this page…')).toHaveCount(0);
    await expect(page.getByText('This page could not be loaded')).toHaveCount(0);
  }
  await context.setOffline(false);
});

test('a view whose file fails says so without details and loads on "Try again"', async ({ page }, info) => {
  let block = true;
  await page.route(/\/assets\/Settings-[^/]+\.js$/, (route) => (block ? route.abort('internetdisconnected') : route.continue()));
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 2, name: 'What do you want to do?' })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Main' });
  await nav.getByRole('button', { name: 'Settings', exact: true }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('This page could not be loaded');
  await expect(alert).toContainText('did not change the keys or work kept in this tab');
  await expect(page.locator('main')).not.toContainText('/assets/');
  await auditAccessibility(page, 'view-load-failed');
  block = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'This page could not be loaded' })).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 2, name: 'Settings' })).toBeVisible();
  // Focus followed the retry to the main landmark, as navigation does, instead of falling to <body>.
  await expect(page.locator('main#main')).toBeFocused();
  // The other views loaded normally and are unaffected.
  await nav.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.locator('main h2').first()).toBeVisible();
  await expect(page.getByText('Loading this page…')).toHaveCount(0);
  await expect(page.getByText('This page could not be loaded')).toHaveCount(0);
  await retainAccessibilityAudit(page, info);
});
