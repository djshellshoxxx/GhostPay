import { expect, test, type Page } from '@playwright/test';

/*
 * Laboratory performance for the shell and Home (docs/ux/QUALIFICATION.md). Local Chromium against `vite preview` only:
 * these are synthetic lab numbers, not field data, and the app collects no telemetry. Budgets follow Core Web Vitals
 * "good" thresholds (LCP <= 2.5 s, CLS <= 0.1, INP <= 200 ms); the interaction figure is the longest Event Timing entry
 * for real clicks, a lab proxy for INP. The throttled run is printed for the record and gated only on CLS.
 */
test.setTimeout(120_000);

interface Lab { readonly lcp: number; readonly cls: number; readonly longestInteraction: number; readonly transferKb: number }

async function measure(page: Page): Promise<Lab> {
  await page.addInitScript(() => {
    const w = window as unknown as { __lab: { lcp: number; cls: number; events: number[] } };
    w.__lab = { lcp: 0, cls: 0, events: [] };
    new PerformanceObserver((list) => { for (const e of list.getEntries()) w.__lab.lcp = Math.max(w.__lab.lcp, e.startTime); }).observe({ type: 'largest-contentful-paint', buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) w.__lab.cls += e.value;
    }).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver((list) => { for (const e of list.getEntries()) w.__lab.events.push(e.duration); }).observe({ type: 'event', buffered: true, durationThreshold: 16 } as PerformanceObserverInit);
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 2, name: 'What do you want to do?' })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const route of ['Pay', 'Seller keys', 'Scan and receive', 'Settings', 'Home']) {
    await nav.getByRole('button', { name: route, exact: true }).click();
    await expect(nav.getByRole('button', { name: route, exact: true })).toHaveAttribute('aria-current', 'page');
  }
  await page.waitForTimeout(300);
  return page.evaluate(() => {
    const w = window as unknown as { __lab: { lcp: number; cls: number; events: number[] } };
    const transfer = performance.getEntriesByType('resource').reduce((sum, r) => sum + ((r as PerformanceResourceTiming).transferSize || 0), 0)
      + ((performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.transferSize ?? 0);
    return { lcp: Math.round(w.__lab.lcp), cls: Number(w.__lab.cls.toFixed(4)), longestInteraction: Math.round(Math.max(0, ...w.__lab.events)), transferKb: Math.round(transfer / 1024) };
  });
}

test('Home meets lab Core Web Vitals budgets on an unthrottled desktop profile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const lab = await measure(page);
  console.log(`GHOSTPAY_LAB_PERF desktop ${JSON.stringify(lab)}`);
  expect(lab.lcp).toBeGreaterThan(0);
  expect(lab.lcp).toBeLessThanOrEqual(2500);
  expect(lab.cls).toBeLessThanOrEqual(0.1);
  expect(lab.longestInteraction).toBeLessThanOrEqual(200);
});

test('Home layout stays stable on a throttled mobile profile (recorded, CLS gated)', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const cdp = await context.newCDPSession(page);
  // Roughly "Slow 4G" with a 4x slower CPU; local server, so this approximates bandwidth and CPU, not real RTT variance.
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const lab = await measure(page);
  console.log(`GHOSTPAY_LAB_PERF mobile-throttled ${JSON.stringify(lab)}`);
  expect(lab.cls).toBeLessThanOrEqual(0.1);
});
