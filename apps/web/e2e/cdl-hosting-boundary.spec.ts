import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { BrowserContext, Request } from '@playwright/test';
import type { AxeResults } from 'axe-core';
import { expect, test } from './no-real-dns';

// The CDL brand link must keep working where the site is really hosted. GitHub Pages serves this project at
// /GhostPay/ and the CDL site at /circuitdriftlabs/ from ONE origin, so a "same origin is app traffic" rule would
// hide the outbound request. Every request is classified with the CDL destination first, then the mounted app
// directory; everything else is unexpected. Nothing is ever sent to a real host: the build is served from the
// local preview server and the destination is a synthetic local fixture.
const CDL = 'https://djshellshoxxx.github.io/circuitdriftlabs/';
const MARKER = 'cdl-synthetic-marker';
const DRAFT = 'synthetic unsaved invoice draft for the CDL navigation test';
const FIXTURE = '<!doctype html><html><head><title>Local CDL navigation fixture</title><link rel="icon" href="data:,"></head><body>CDL destination fixture</body></html>';
const AXE_SOURCE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const LANDMARK_RULES = ['landmark-no-duplicate-contentinfo', 'landmark-unique', 'landmark-contentinfo-is-top-level'];

interface Observed { url: string; kind: 'app' | 'cdl' | 'unexpected'; request: Request }

async function mount(context: BrowserContext, baseURL: string, appRoot: string): Promise<Observed[]> {
  const root = new URL(appRoot);
  const cdl = new URL(CDL);
  const observed: Observed[] = [];
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // Destination first: a same-origin sibling must never be absorbed by the app allowance below.
    if (url.origin === cdl.origin && url.pathname.startsWith(cdl.pathname.replace(/\/$/, ''))) {
      observed.push({ url: request.url(), kind: 'cdl', request });
      if (request.isNavigationRequest() && request.url() === CDL) {
        await route.fulfill({ status: 200, contentType: 'text/html', body: FIXTURE });
      } else await route.abort();
      return;
    }
    if (url.origin === root.origin && url.pathname.startsWith(root.pathname)) {
      observed.push({ url: request.url(), kind: 'app', request });
      const local = new URL('/' + url.pathname.slice(root.pathname.length) + url.search, baseURL);
      const headers = { ...request.headers() };
      delete headers['host'];
      await route.fulfill({ response: await route.fetch({ url: local.href, headers }) });
      return;
    }
    observed.push({ url: request.url(), kind: 'unexpected', request });
    await route.abort();
  });
  return observed;
}

const urls = (observed: Observed[], ...kinds: Observed['kind'][]): string[] =>
  observed.filter((entry) => kinds.includes(entry.kind)).map((entry) => entry.url);

function contrast(a: string, b: string): number {
  const luminance = (rgb: string): number => {
    const channels = /^rgba?\((\d+), (\d+), (\d+)/.exec(rgb)?.slice(1).map(Number);
    if (channels?.length !== 3) throw new Error(`unexpected colour ${rgb}`);
    const [r = 0, g = 0, b = 0] = channels.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

test('the CDL link keeps a 3:1 keyboard focus ring against the page in light and dark themes', async ({ page }) => {
  await page.goto('/');
  const brand = page.getByRole('contentinfo').getByRole('link', { name: 'Circuit Drift Labs (opens in a new tab)', exact: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await brand.focus();
    const ring = await brand.evaluate((link) => {
      const style = getComputedStyle(link);
      return { visible: link.matches(':focus-visible'), style: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor, page: getComputedStyle(document.body).backgroundColor };
    });
    expect([ring.visible, ring.style, ring.width]).toEqual([true, 'solid', '3px']);
    expect(contrast(ring.color, ring.page), `${theme}: ${ring.color} on ${ring.page}`).toBeGreaterThanOrEqual(3);
  }
});

for (const javaScriptEnabled of [true, false]) {
  const mode = javaScriptEnabled ? 'enabled' : 'disabled';

  test.describe(`CDL footer landmark with JavaScript ${mode}`, () => {
    test.use({ javaScriptEnabled });

    test('renders exactly one top-level contentinfo landmark', async ({ page }) => {
      await page.goto('/');
      const footer = page.getByRole('contentinfo');
      await expect(footer).toHaveCount(1);
      await expect(footer.getByRole('link', { name: 'Circuit Drift Labs (opens in a new tab)', exact: true })).toBeVisible();
      await page.waitForLoadState('networkidle');
      await expect(footer).toHaveCount(1);
      expect(await footer.evaluate((element) => element.tagName === 'FOOTER' && element.parentElement?.closest('main, nav, aside, section, article, header, footer') === null)).toBe(true);
      // axe schedules its work on page timers, which never fire while JavaScript is disabled. The duplicate
      // landmark existed only with JavaScript (the AppShell footer is not rendered without it).
      if (!javaScriptEnabled) return;
      await page.evaluate(AXE_SOURCE);
      const result = await page.evaluate(async (rules) => {
        const axe = (window as unknown as { axe?: { run: (context: Document, options: object) => Promise<AxeResults> } }).axe;
        if (axe === undefined) throw new Error('axe-core was not injected into the page');
        const run = await axe.run(document, { runOnly: { type: 'rule', values: rules } });
        return { violations: run.violations.map((v) => `${v.id}:${String(v.impact)}`), evaluated: run.passes.length + run.violations.length + run.incomplete.length + run.inapplicable.length };
      }, LANDMARK_RULES);
      expect(result.evaluated).toBe(LANDMARK_RULES.length);
      expect(result.violations).toEqual([]);
    });
  });

  for (const host of [
    { name: 'GitHub Pages project path beside the CDL site', root: 'https://djshellshoxxx.github.io/GhostPay/' },
    { name: 'self-hosted directory on another origin', root: 'https://ghostpay.example/tools/ghostpay/' },
  ]) {
    test.describe(`CDL navigation from a ${host.name}, JavaScript ${mode}`, () => {
      test.use({ javaScriptEnabled });

      test('resolves local assets and contacts CDL only after the deliberate guide link', async ({ context, page, baseURL }) => {
        if (baseURL === undefined) throw new Error('The hosting-boundary test requires the local preview baseURL');
        const observed = await mount(context, baseURL, host.root);
        const response = await page.goto(`${host.root}?${MARKER}=1#${MARKER}-fragment`);
        expect(response?.ok()).toBe(true);
        const footer = page.getByRole('contentinfo');
        await expect(footer).toHaveCount(1);
        const brand = footer.getByRole('link', { name: 'Circuit Drift Labs (opens in a new tab)', exact: true });
        await expect(brand).toBeVisible();
        const logo = brand.locator('img');
        await expect.poll(() => logo.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
        expect(await logo.evaluate((image) => (image as HTMLImageElement).currentSrc)).toBe(new URL('cdl-mark.svg', host.root).href);
        expect(await brand.evaluate((link) => (link as HTMLAnchorElement).href)).toBe(new URL('help.html#circuit-drift-labs', host.root).href);

        if (javaScriptEnabled) {
          // One synthetic unsaved draft must survive opening and closing the guide in another tab.
          const nav = page.getByRole('navigation', { name: 'Main' });
          await nav.getByRole('button', { name: 'Pay', exact: true }).click();
          await page.getByLabel('Paste an invoice link', { exact: true }).fill(DRAFT);
        }
        await page.waitForLoadState('networkidle');
        const appURL = page.url();

        // Before any click: only the mounted app directory, no speculative or remote hints, and the synthetic
        // query/fragment only on the top-level document request.
        expect(urls(observed, 'cdl', 'unexpected')).toEqual([]);
        const documents = observed.filter((entry) => entry.request.isNavigationRequest() && entry.request.frame() === page.mainFrame());
        expect(documents.map((entry) => entry.url)).toEqual([`${host.root}?${MARKER}=1`]);
        expect(observed.filter((entry) => !documents.includes(entry) && entry.url.includes(MARKER)).map((entry) => entry.url)).toEqual([]);
        expect(observed.map((entry) => entry.request.resourceType())).not.toContain('ping');
        expect(await page.evaluate(() => [...document.querySelectorAll('link[rel~="preconnect"], link[rel~="dns-prefetch"], link[rel~="prerender"], script[type="speculationrules"]')].length)).toBe(0);
        expect(await page.evaluate((root) => [...document.querySelectorAll<HTMLLinkElement>('link[rel~="prefetch"], link[rel~="preload"], link[rel~="modulepreload"]')]
          .map((link) => link.href).filter((href) => !href.startsWith(root)), host.root)).toEqual([]);

        const opened = context.waitForEvent('page');
        await brand.click();
        const guide = await opened;
        await expect(guide).toHaveURL(new URL('help.html#circuit-drift-labs', host.root).href);
        await expect(guide.getByRole('heading', { level: 3, name: 'Circuit Drift Labs', exact: true })).toBeVisible();
        await expect(guide.locator('script')).toHaveCount(0);
        expect(await guide.evaluate(() => window.opener === null)).toBe(true);
        await guide.waitForLoadState('networkidle');
        expect(urls(observed, 'cdl', 'unexpected')).toEqual([]);
        await expect(page).toHaveURL(appURL);

        const visit = guide.getByRole('link', { name: 'Visit Circuit Drift Labs', exact: true });
        await expect(visit).toHaveAttribute('href', CDL);
        await visit.click();
        await expect(guide).toHaveURL(CDL);
        await expect(guide).toHaveTitle('Local CDL navigation fixture');
        expect(urls(observed, 'unexpected')).toEqual([]);
        const outbound = observed.filter((entry) => entry.kind === 'cdl');
        expect(outbound.map((entry) => entry.url)).toEqual([CDL]);
        const request = outbound[0]?.request;
        if (request === undefined) throw new Error('The deliberate CDL navigation was not observed');
        expect(request.isNavigationRequest()).toBe(true);
        expect(request.resourceType()).toBe('document');
        expect(request.method()).toBe('GET');
        expect(request.postData()).toBeNull();
        expect(new URL(request.url()).search).toBe('');
        expect(new URL(request.url()).hash).toBe('');
        expect((await request.allHeaders())['referer']).toBeUndefined();
        await expect(page).toHaveURL(appURL);
        await guide.close();

        await expect(page).toHaveURL(appURL);
        if (javaScriptEnabled) {
          await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Pay', exact: true })).toHaveAttribute('aria-current', 'page');
          await expect(page.getByLabel('Paste an invoice link', { exact: true })).toHaveValue(DRAFT);
        }
      });
    });
  }
}
